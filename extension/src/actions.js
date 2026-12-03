// Agent Bridge — command executors.
// Action names, parameters and the result fields callers read (ok/data/result/
// tabId/text/outline/base64/filled) are a stable contract: hundreds of scripts
// depend on them. New behaviour is added through new actions and optional
// parameters.

// CLI names people POST by mistake -> action names
const ACTION_ALIASES = {
  tabs: "list_tabs",
  "new-tab": "new_tab",
  activate: "activate_tab",
  close: "close_tab",
  read: "read_text",
  key: "press_key",
  type: "type_text",
  clickxy: "click_xy",
  mousemove: "mouse_move",
  mouseclick: "mouse_click",
  shot: "screenshot",
  upload: "upload_file",
  context: "tabs_context",
  claim: "claim_tab",
  release: "release_tab",
  dialog: "handle_dialog",
  eval: "eval_js",
  "reload-ext": "reload_extension",
  wait: "wait_for",
  back: "go_back",
  forward: "go_forward",
  config: "get_config",
  info: "page_info",
};

async function executeCommand(action, params, ctx) {
  const name = EXECUTORS[action] ? action : ACTION_ALIASES[action];
  const fn = name && EXECUTORS[name];
  if (!fn) throw new Error(`Unknown action: ${action}. Actions: ${Object.keys(EXECUTORS).join(", ")}`);
  const p = { ...(params || {}) };
  const timeoutMs = clampInt(p.timeoutMs, 1000, 600000, ctx.timeoutMs);
  delete p.session;
  delete p.timeoutMs;
  ctx.timeoutMs = timeoutMs;
  // The timeout only stops WAITING for the executor. Loops that keep acting on the
  // page (typing key by key, repeating a key, dragging) check ctx.gone() so they do
  // not go on after the caller was told "timed out" — and probably retried.
  let timedOut = false;
  ctx.gone = () => timedOut;
  markBusy(ctx.session);
  try {
    return await withTimeout(fn(p, ctx), timeoutMs, () => {
      timedOut = true;
      return commandTimeoutMessage(name, timeoutMs, p);
    });
  } finally {
    markIdle(ctx.session);
  }
}

function commandTimeoutMessage(action, timeoutMs, p) {
  const st = Number.isInteger(p.tabId) ? dbgTabs.get(p.tabId) : null;
  if (st && st.dialog) return `${action} timed out after ${timeoutMs}ms: page is blocked by a JavaScript ${st.dialog.type} dialog ("${st.dialog.message.slice(0, 120)}") — run handle_dialog`;
  return `${action} timed out after ${timeoutMs}ms`;
}

// The one way API commands enter (native host messages and tests).
function runApiCommand(action, params, timeoutMs) {
  const p = params || {};
  return executeCommand(action, p, {
    source: "api",
    session: sanitizeSession(p.session, "api"),
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : CMD_TIMEOUT_API_MS,
  });
}

function checkUrl(url) {
  if (typeof url !== "string" || !/^(https?|chrome-extension|chrome|file|about):/i.test(url)) {
    throw new Error("url must start with http://, https://, chrome-extension://, chrome://, file:// or about:");
  }
}

function needTarget(target, what = "target") {
  if (typeof target !== "string" || !target.trim()) throw new Error(`${what} is required (ref number, 'css=...', 'text=...' or 'xpath=...')`);
  return target.trim();
}

// Run a command on a tab while holding a debugger lease (awake mode).
// debug: "required" (fail without the debugger), "prefer" (attach even when
// awake is off, carry on without if refused), "awake" (only when awake is on).
async function withTab(tab, opts, fn) {
  const { debug = "awake", blockOnDialog = true, race = true, onDialog = null, settle = true, keepFocus = false, url = null } = opts || {};
  // sign-in pages: no debugger just for keeping the tab awake (config noAwakeHosts)
  const cfg = await getConfig();
  const passive = debug === "awake" && !dbgTabs.has(tab.id) && (isNoAwakeUrl(tab.url || tab.pendingUrl, cfg) || isNoAwakeUrl(url, cfg));
  const lease = passive ? dummyLease(tab.id, "awake mode is not used on sign-in pages") : await acquire(tab.id, { required: debug === "required", force: debug === "prefer", settle });
  // see leaseSend: only commands that type into the focused field must keep its focus
  lease.blurOnRecover = !keepFocus;
  try {
    await syncPump(lease, tab.windowId);
    const st = lease.st;
    if (st && st.dialog && blockOnDialog) throw dialogBlockedError(st.dialog);
    const mark = st ? st.handledCount : 0;
    const work = Promise.resolve().then(() => fn(tab, lease));
    const result = st && race ? await raceDialog(lease, work, onDialog) : await work;
    const cur = lease.st;
    if (cur && result && typeof result === "object" && !Array.isArray(result) && cur.handledCount > mark) {
      result.dialogsHandled = cur.handled.slice(-(cur.handledCount - mark)).map(({ type, message, accepted, by }) => ({ type, message, accepted, by }));
    }
    return result;
  } finally {
    lease.release();
  }
}

async function onTab(p, ctx, opts, fn) {
  const tab = await resolveTab({ tabId: p.tabId }, ctx);
  return withTab(tab, opts, fn);
}

/* ---------------- closing tabs ---------------- */

function tabGoneWatcher(tabIds) {
  const left = new Set(tabIds);
  let wake = () => {};
  const on = (id) => {
    if (left.delete(id) && left.size === 0) wake();
  };
  chrome.tabs.onRemoved.addListener(on);
  const wait = (ms) =>
    left.size === 0
      ? Promise.resolve(true)
      : new Promise((resolve) => {
          const t = setTimeout(() => resolve(left.size === 0), ms);
          wake = () => {
            clearTimeout(t);
            resolve(true);
          };
        });
  wait.left = left;
  wait.dispose = () => chrome.tabs.onRemoved.removeListener(on);
  return wait;
}

// Closing the last tab of the last window quits the browser — and the bridge with it.
async function keepBrowserAlive(closing) {
  const wins = await chrome.windows.getAll({ populate: true });
  const all = wins.flatMap((w) => w.tabs || []);
  if (all.some((t) => !closing.has(t.id))) return null;
  const any = all[0];
  if (!any) return null;
  await openTabQuietly(any.windowId, undefined, true);
  return "these were the browser's last tabs: a blank tab was opened so the browser (and the bridge) stays up";
}

async function closeTabsSafely(tabIds) {
  const ids = [...new Set(tabIds)];
  const tabs = [];
  for (const id of ids) {
    try {
      tabs.push(await chrome.tabs.get(id));
    } catch {
      throw new Error(`No tab with id: ${id}.`);
    }
  }
  const note = await keepBrowserAlive(new Set(ids));
  // A page with a beforeunload handler answers chrome.tabs.remove with a "Leave
  // site?" prompt and the tab stays open (the old close_tab then timed out after
  // 29 s, every day, on a composer with unsent text). With the debugger attached
  // and the Page domain on, that prompt arrives as an event and is accepted.
  const leases = [];
  for (const tab of tabs) {
    if (!/^(https?|file):/i.test(tab.url || "")) continue;
    const lease = await acquire(tab.id, { force: true, settle: false });
    leases.push(lease);
    if (lease.st) {
      lease.st.beforeUnloadUntil = Date.now() + 20000;
      if (lease.st.dialog) await lease.cdp("Page.handleJavaScriptDialog", { accept: lease.st.dialog.type === "beforeunload" }, 2000).catch(() => {});
      await lease.cdp("Page.enable", {}, 1500).catch(() => {});
    }
  }
  const gone = tabGoneWatcher(ids);
  try {
    for (const id of ids) retryTabEdit(() => chrome.tabs.remove(id)).catch(() => {}); // not awaited: pending while a prompt is up
    if (!(await gone(6000))) {
      // a prompt that opened before we were attached is invisible to CDP events; try blind
      for (const lease of leases) {
        if (lease.attached && gone.left.has(lease.tabId)) await lease.cdp("Page.handleJavaScriptDialog", { accept: true }, 2000).catch(() => {});
      }
      if (!(await gone(3000))) {
        const still = [];
        for (const id of gone.left) if (await chrome.tabs.get(id).then(() => true, () => false)) still.push(id);
        if (still.length) throw new Error(`Tab ${still.join(", ")} did not close: a "Leave site?" prompt or another dialog is holding it open`);
      }
    }
  } finally {
    gone.dispose();
    for (const lease of leases) lease.release();
  }
  return note;
}

/* ---------------- navigation ---------------- */

function sameDocumentUrl(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    ua.hash = "";
    ub.hash = "";
    return ua.href === ub.href;
  } catch {
    return false;
  }
}

function loadOptions(p, dflt) {
  const until = p.waitUntil === undefined ? "load" : String(p.waitUntil).toLowerCase();
  const map = { load: "load", complete: "load", domcontentloaded: "domcontentloaded", dom: "domcontentloaded", interactive: "domcontentloaded", none: "none", commit: "none" };
  if (!map[until]) throw new Error("waitUntil must be load, domcontentloaded or none");
  return { until: map[until], timeoutMs: clampInt(p.waitMs, 0, 120000, dflt) };
}

// the navigation may not have started when tabs.update / goBack returns: do not
// mistake the old page for the loaded one
async function waitNavigationStart(tabId, beforeUrl, ms = 300) {
  for (let waited = 0; waited < ms; waited += 25) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t || t.status === "loading" || (t.url && t.url !== beforeUrl)) return;
    await sleep(25);
  }
}

async function historyNav(p, ctx, how) {
  const opts = loadOptions(p, 12000);
  const tab = await resolveTab({ tabId: p.tabId }, ctx);
  return withTab(tab, { debug: "prefer", blockOnDialog: false, onDialog: () => ({ tabId: tab.id }) }, async (_t, lease) => {
    if (lease.st) lease.st.beforeUnloadUntil = Date.now() + 15000;
    if (how === "reload") await chrome.tabs.reload(tab.id, { bypassCache: !!p.bypassCache });
    else {
      let done = false;
      if (lease.attached) {
        // chrome.tabs.goBack follows the Back-button rule that skips pages the user
        // never interacted with — which is every page an agent opened ("Cannot find
        // a next page in history"). Walk the tab's history directly instead.
        const hist = await lease.cdp("Page.getNavigationHistory", {}, 5000).catch(() => null);
        if (hist && Array.isArray(hist.entries)) {
          const entry = hist.entries[hist.currentIndex + (how === "back" ? -1 : 1)];
          if (!entry) throw new Error(`Cannot go ${how}: there is no ${how === "back" ? "previous" : "next"} page in this tab's history`);
          await lease.cdp("Page.navigateToHistoryEntry", { entryId: entry.id }, 5000);
          done = true;
        }
      }
      if (!done) {
        try {
          if (how === "back") await chrome.tabs.goBack(tab.id);
          else await chrome.tabs.goForward(tab.id);
        } catch (e) {
          throw new Error(`Cannot go ${how}: ${errMsg(e)}`);
        }
      }
    }
    await waitNavigationStart(tab.id, tab.url || "");
    const load = await waitForLoad(tab.id, opts);
    const now = await chrome.tabs.get(tab.id);
    return { tabId: tab.id, url: now.url, title: now.title || "", status: load.status };
  });
}

/* ---------------- eval ---------------- */

const NAVIGATED_RE = /Inspected target navigated or closed|Execution context was destroyed|Detached while handling command|Target closed|No target with given id/i;

async function resolveRemoteValue(lease, result, ms) {
  if (!result) return undefined;
  if (result.subtype === "promise" && result.objectId) {
    const r = await lease.cdp("Runtime.awaitPromise", { promiseObjectId: result.objectId, returnByValue: true }, ms);
    if (r.exceptionDetails) throw new Error(`Eval error: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result ? r.result.value : undefined;
  }
  if (result.objectId) {
    const r = await lease.cdp("Runtime.callFunctionOn", { objectId: result.objectId, functionDeclaration: "function(){return this}", returnByValue: true }, ms).catch(() => null);
    return r && r.result ? r.result.value : undefined;
  }
  return result.value;
}

async function evalViaCdp(lease, code, ms) {
  const base = { returnByValue: true, awaitPromise: true, includeCommandLineAPI: true };
  const send = (params) => lease.cdp("Runtime.evaluate", params, ms);
  let resp;
  try {
    try {
      resp = await send({ expression: code, ...base });
    } catch (e) {
      // right after a navigation the new document has no context for a moment
      if (!/Cannot find default execution context|Cannot find context with specified id/i.test(errMsg(e))) throw e;
      await sleep(400);
      resp = await send({ expression: code, ...base });
    }
    let desc = resp.exceptionDetails ? String(resp.exceptionDetails.exception?.description || resp.exceptionDetails.text || "") : "";
    // Both are parse errors: nothing ran yet, so trying another form is safe.
    let src = code;
    if (/^SyntaxError: Identifier '.*' has already been declared/.test(desc)) {
      // `const x = …` from an earlier eval: evaluate in a block of its own
      src = `{\n${code}\n}`;
      resp = await send({ expression: src, ...base });
      desc = resp.exceptionDetails ? String(resp.exceptionDetails.exception?.description || resp.exceptionDetails.text || "") : "";
    }
    if (/^SyntaxError: await is only valid/.test(desc)) {
      // top-level await: REPL mode allows it (but does not await the final value itself)
      const r = await send({ expression: src, replMode: true, awaitPromise: true, returnByValue: false, includeCommandLineAPI: true });
      if (r.exceptionDetails) throw new Error(`Eval error: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      return { result: await resolveRemoteValue(lease, r.result, ms) };
    }
    if (resp.exceptionDetails) throw new Error(`Eval error: ${desc}`);
    return { result: resp.result ? resp.result.value : undefined };
  } catch (e) {
    if (NAVIGATED_RE.test(errMsg(e))) return { result: null, navigated: true, note: "the page navigated or closed while the code ran; its return value is lost" };
    throw e;
  }
}

/* ---------------- uploads ---------------- */

const FIND_MARKED_SRC = (nonce) =>
  `(function(n){var q='[data-ab-upload="'+n+'"]';function f(r){var e=r.querySelector(q);if(e)return e;var a=r.querySelectorAll('*');for(var i=0;i<a.length;i++){var h=a[i];` +
  `if(h.shadowRoot){var s=f(h.shadowRoot);if(s)return s}if(h.tagName==='IFRAME'){try{if(h.contentDocument){var d=f(h.contentDocument);if(d)return d}}catch(_){}}}return null}return f(document)})(${JSON.stringify(nonce)})`;

// kept from 0.2: Play Console's .aab inputs needed explicit events on top of the native ones
const LEGACY_AAB_EVENTS =
  "(() => { const inputs = document.querySelectorAll('input[type=file][accept*=\"aab\"]'); let n=0; for (const i of inputs) { if (!i.files || !i.files.length) continue; n++; ['input','change'].forEach(t => i.dispatchEvent(new Event(t, { bubbles: true }))); const root = i.closest('form'); if (root) root.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); const host = i.getRootNode().host; if (host) host.dispatchEvent(new Event('change', { bubbles: true })); } return n; })()";

function zeroByteWarning(files) {
  const empty = (files || []).filter((f) => f.size === 0).map((f) => f.name);
  if (!empty.length) return {};
  return { warning: `${empty.join(", ")}: 0 bytes in the page — the path does not exist or cannot be read by the browser. Use an absolute Windows path (C:\\dir\\file), not /c/dir/file or a relative one.` };
}

/* ---------------- real click on an element ---------------- */

async function locateForInput(tabId, target, lease) {
  let loc = await callPage(tabId, "locate", [target, { scroll: true }], { lease });
  if (loc.moved) {
    // the page scrolled: let scroll handlers / virtual lists settle, then read the final position
    await sleep(60);
    loc = await callPage(tabId, "locate", [target, { scroll: false }], { lease });
  }
  return loc;
}

function whyNotClickable(loc) {
  if (!loc.visible) return "it is not visible (display:none, zero size, or inside a hidden container)";
  if (!loc.inViewport) return "it is outside the viewport even after scrolling it into view";
  if (loc.obscuredBy) return `it is covered by <${loc.obscuredBy.tag}> "${(loc.obscuredBy.text || "").slice(0, 40)}"`;
  return "no point of it can be clicked";
}

async function waitForTarget(tabId, target, ms, lease) {
  const deadline = Date.now() + clampInt(ms, 0, 120000, 0);
  for (;;) {
    const r = await callPage(tabId, "check", [{ target, state: "visible" }], { lease, timeoutMs: 5000 }).catch((e) => {
      if (/^Invalid (CSS|XPath)/.test(errMsg(e))) throw e;
      return { ok: false };
    });
    if (r.ok || Date.now() >= deadline) return r.ok;
    await sleep(100);
  }
}

async function clickPoint(p, ctx) {
  const x = Number(p.x);
  const y = Number(p.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("x and y (numbers) are required");
  const mods = modifierBits(p.modifiers);
  const count = p.double ? 2 : clampInt(p.clickCount, 1, 3, 1);
  return onTab(p, ctx, { debug: "required", onDialog: () => ({ clicked: true, x, y }) }, async (tab, lease) => {
    const prep = await prepareInputTab(tab.id, lease);
    let info = null;
    try {
      info = await callPage(tab.id, "pointInfo", [x, y], { lease, timeoutMs: 4000 });
    } catch {
      /* page cannot be inspected: click blind, as before 0.3 */
    }
    if (info && !info.inside) {
      throw new Error(
        `Point (${x}, ${y}) is outside the viewport (${info.viewport.w}x${info.viewport.h}): nothing would be clicked. ` +
          `Scroll the element into view first (scroll {target}) or click it with mode "real".`
      );
    }
    const r = await withLock(`input:${tab.id}`, () =>
      mouseClickAt(lease.cdp, x, y, { button: p.button || "left", clickCount: count, modifiers: mods, move: !!(lease.st && lease.st.emu) })
    );
    return { clicked: true, x, y, tabId: tab.id, ...(info && info.hit ? { hit: info.hit } : {}), ...r, ...prep };
  });
}

/* ---------------- the commands ---------------- */

const EXECUTORS = {
  async list_tabs({ scope = "all" }, ctx) {
    const byGroup = await sessionByGroupMap();
    let tabs;
    if (scope === "session") tabs = (await sessionTabs(ctx)).tabs;
    else tabs = await chrome.tabs.query({});
    return tabs.filter((t) => !(t.url || "").startsWith("chrome-extension://")).map((t) => tabInfo(t, byGroup));
  },

  // Agent's own workspace: the session tab group (like Claude's tabs_context_mcp).
  async tabs_context({ createIfEmpty = false }, ctx) {
    let { sess, group, tabs } = await sessionTabs(ctx);
    if (!tabs.length && createIfEmpty) {
      await createAgentTab(ctx, { url: "about:blank", active: true });
      ({ sess, group, tabs } = await sessionTabs(ctx));
    }
    const byGroup = await sessionByGroupMap();
    const out = {
      session: ctx.session,
      groupId: group ? group.id : null,
      groupTitle: group ? group.title : null,
      windowId: group ? group.windowId : null,
      currentTabId: sess && tabs.some((t) => t.id === sess.currentTabId) ? sess.currentTabId : tabs[0] ? tabs[0].id : null,
      tabs: tabs.map((t) => tabInfo(t, byGroup)),
    };
    if (group) {
      const w = await chrome.windows.get(group.windowId).catch(() => null);
      if (w) out.window = { state: w.state, width: w.width, height: w.height, left: w.left, top: w.top, focused: w.focused };
    }
    return out;
  },

  async sessions() {
    const state = await loadState();
    const byGroup = await sessionByGroupMap();
    const out = [];
    for (const [gid, name] of byGroup) {
      const tabs = await chrome.tabs.query({ groupId: gid }).catch(() => []);
      if (!tabs.length) continue;
      const sess = state.sessions[name];
      out.push({
        session: name,
        groupId: gid,
        windowId: tabs[0].windowId,
        tabs: tabs.length,
        currentTabId: sess && tabs.some((t) => t.id === sess.currentTabId) ? sess.currentTabId : tabs[0].id,
        awakeTabs: tabs.filter((t) => dbgTabs.has(t.id)).map((t) => t.id),
        busy: !!(busy.get(name) && busy.get(name).count > 0),
      });
    }
    return out;
  },

  async claim_tab({ tabId }, ctx) {
    if (!Number.isInteger(tabId)) throw new Error("tabId is required");
    const tab = await claimTab(ctx, tabId);
    return { claimed: true, tabId: tab.id, groupId: tab.groupId, session: ctx.session };
  },

  async release_tab({ tabId }, ctx) {
    if (!Number.isInteger(tabId)) throw new Error("tabId is required");
    const tab = await chrome.tabs.get(tabId);
    if (tab.groupId !== NONE_GROUP) await retryTabEdit(() => chrome.tabs.ungroup(tabId));
    const state = await loadState();
    const sess = state.sessions[ctx.session];
    if (sess && sess.currentTabId === tabId) {
      sess.currentTabId = null;
      await saveState();
    }
    return { released: true, tabId };
  },

  async new_tab(p, ctx) {
    checkUrl(p.url);
    const opts = loadOptions(p, 10000);
    const tab = await createAgentTab(ctx, { url: p.url, active: !p.background });
    const placed = await chrome.tabs.get(tab.id).catch(() => tab); // with its group
    // a page that alerts while loading: answer with every field callers read, plus the dialog
    const onDialog = () => ({ tabId: tab.id, url: p.url, windowId: placed.windowId, groupId: placed.groupId, session: ctx.session, status: "loading" });
    // attach before the page loads, so it loads as a visible page even in a covered or minimized window
    return withTab(tab, { url: p.url, blockOnDialog: false, settle: false, onDialog }, async () => {
      const load = await waitForLoad(tab.id, opts).catch(() => ({ status: "unknown" }));
      const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
      return { tabId: tab.id, url: fresh.url || p.url, windowId: fresh.windowId, groupId: fresh.groupId, session: ctx.session, status: load.status };
    });
  },

  // Only switches the tab inside its window; focusWindow:true also raises the window.
  async activate_tab({ tabId, focusWindow = false }, ctx) {
    if (!Number.isInteger(tabId)) throw new Error("tabId is required");
    const tab = await retryTabEdit(() => chrome.tabs.update(tabId, { active: true }));
    if (focusWindow) {
      const w = await chrome.windows.get(tab.windowId).catch(() => null);
      if (w && w.state === "minimized") await chrome.windows.update(tab.windowId, { state: "normal" }).catch(() => {});
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    await rememberCurrent(ctx, tab);
    return { activated: true, tabId };
  },

  async close_tab({ tabId, tabIds }) {
    const ids = Array.isArray(tabIds) && tabIds.length ? tabIds : [tabId];
    if (!ids.every((id) => Number.isInteger(id))) throw new Error("tabId is required");
    const note = await closeTabsSafely(ids);
    return { closed: true, tabId: ids[0], ...(ids.length > 1 ? { tabIds: ids } : {}), ...(note ? { note } : {}) };
  },

  // Close every tab of this session's group (end of a job).
  async close_session(_p, ctx) {
    const { tabs } = await sessionTabs(ctx);
    if (!tabs.length) return { closed: 0, session: ctx.session };
    const note = await closeTabsSafely(tabs.map((t) => t.id));
    return { closed: tabs.length, session: ctx.session, ...(note ? { note } : {}) };
  },

  async navigate(p, ctx) {
    checkUrl(p.url);
    const opts = loadOptions(p, 12000);
    let tab = await resolveTab({ tabId: p.tabId }, ctx, { allowMissing: true });
    let created = false;
    if (!tab) {
      tab = await createAgentTab(ctx, { url: p.url, active: true });
      tab = await chrome.tabs.get(tab.id).catch(() => tab); // with its group
      created = true;
    }
    // a page that alerts while loading: answer with every field callers read, plus the dialog
    const onDialog = () => ({ tabId: tab.id, url: p.url, title: "", groupId: tab.groupId, status: "loading" });
    return withTab(tab, { url: p.url, blockOnDialog: false, settle: !created, onDialog }, async (_t, lease) => {
      if (!created) {
        // leaving a page with unsaved changes asks "Leave site?": the agent asked to leave
        if (lease.st) lease.st.beforeUnloadUntil = Date.now() + 15000;
        const before = tab.url || "";
        const upd = await retryTabEdit(() => chrome.tabs.update(tab.id, { url: p.url }));
        if (upd && upd.status !== "loading" && !sameDocumentUrl(before, p.url)) await waitNavigationStart(tab.id, before);
      }
      const load = await waitForLoad(tab.id, opts).catch(() => ({ status: "unknown" }));
      const updated = await chrome.tabs.get(tab.id);
      return { tabId: tab.id, url: updated.url, title: updated.title || "", groupId: updated.groupId, status: load.status };
    });
  },

  go_back: (p, ctx) => historyNav(p, ctx, "back"),
  go_forward: (p, ctx) => historyNav(p, ctx, "forward"),
  reload: (p, ctx) => historyNav(p, ctx, "reload"),

  // elements:true also returns the outline's elements as data (no regex needed).
  async snapshot({ tabId, maxElements = 400, selector, viewportOnly = false, elements = false }, ctx) {
    return onTab({ tabId }, ctx, { onDialog: "throw" }, async (tab, lease) => {
      const n = clampInt(maxElements, 20, 2000, 400);
      const opts = { maxElements: n, viewportOnly: !!viewportOnly, elements: !!elements };
      if (typeof selector === "string" && selector.trim()) opts.selector = selector.trim();
      const out = await callPage(tab.id, "snapshot", [opts], { lease });
      const now = await chrome.tabs.get(tab.id).catch(() => tab);
      const res = { tabId: tab.id, url: now.url, title: now.title || "", outline: out.outline, viewport: out.viewport };
      // more elements than maxElements: say so here, the outline itself keeps its old shape
      if (out.omitted) res.omitted = out.omitted;
      if (out.elements) res.elements = out.elements;
      return res;
    });
  },

  // mode "dom" (default): element.click(). "events": full synthetic pointer/mouse
  // sequence. "real": scroll into view, check nothing covers it, real mouse click.
  // "smart": real when possible, else dom.
  async click(p, ctx) {
    const target = needTarget(p.target);
    const mode = p.real === true ? "real" : p.mode === undefined ? "dom" : String(p.mode);
    if (!["dom", "events", "real", "smart"].includes(mode)) throw new Error("mode must be dom, events, real or smart");
    const mods = modifierBits(p.modifiers);
    const count = p.double ? 2 : clampInt(p.clickCount, 1, 3, 1);
    return onTab(p, ctx, { debug: mode === "real" ? "required" : mode === "smart" ? "prefer" : "awake", onDialog: () => ({ clicked: true }) }, async (tab, lease) => {
      if (p.wait) await waitForTarget(tab.id, target, p.wait, lease);
      if (mode === "dom" || mode === "events") return { ...(await callPage(tab.id, "click", [target, { mode }], { lease })), mode };
      const loc = await locateForInput(tab.id, target, lease);
      const usable = lease.attached && loc.visible && loc.hit;
      if (!usable && !(p.force && lease.attached && loc.inViewport)) {
        const why = lease.attached ? whyNotClickable(loc) : `the debugger is not available (${lease.attachError})`;
        if (mode === "smart") return { ...(await callPage(tab.id, "click", [target, { mode: "dom" }], { lease })), mode: "dom", fallback: why };
        throw new Error(`Cannot click ${target} with the mouse: ${why}. Use mode "dom" (programmatic click), close what covers it, or pass force:true.`);
      }
      try {
        const prep = await prepareInputTab(tab.id, lease);
        const r = await withLock(`input:${tab.id}`, () =>
          mouseClickAt(lease.cdp, loc.x, loc.y, { button: p.button || "left", clickCount: count, modifiers: mods, move: !!(lease.st && lease.st.emu) })
        );
        return { clicked: true, tag: loc.tag, text: loc.text, ref: loc.ref, mode: "real", x: loc.x, y: loc.y, ...r, ...prep };
      } catch (e) {
        if (mode !== "smart" || !e || !e.debuggerLost) throw e;
        return { ...(await callPage(tab.id, "click", [target, { mode: "dom" }], { lease })), mode: "dom", fallback: errMsg(e).slice(0, 200) };
      }
    });
  },

  // mode "auto" (default): type the value like a user (trusted input events — the
  // page's own form model sees it), checked afterwards, programmatic fallback.
  // "dom": programmatic only (pre-0.3 behaviour). "type": typed, no fallback.
  async fill(p, ctx) {
    const target = needTarget(p.target);
    const value = p.value;
    if (typeof value !== "string") throw new Error("value must be a string");
    const mode = p.mode === undefined ? "auto" : String(p.mode);
    if (!["auto", "dom", "type"].includes(mode)) throw new Error("mode must be auto, dom or type");
    // The whole body holds the tab's input lock: focusing, typing and the check
    // are one step for any other input command on this tab.
    const body = async (tab, lease) => {
      const dom = async (why) => {
        const res = await callPage(tab.id, "fillDom", [target, value], { lease });
        return why ? { ...res, fallback: why } : res;
      };
      if (mode === "dom") return dom();
      const canType = lease.attached && lease.st && (lease.st.emu || mode === "type");
      if (!canType) return dom(lease.attached ? undefined : lease.attachError);
      const prep = await callPage(tab.id, "prepareType", [target, { select: true }], { lease });
      if (prep.kind !== "text" && prep.kind !== "contenteditable") return dom();
      if (!prep.focused || prep.disabled || prep.readOnly) {
        if (mode === "type") throw new Error(`Cannot type into ${target}: ${!prep.focused ? "it does not take focus" : prep.disabled ? "it is disabled" : "it is read-only"}`);
        return dom(!prep.focused ? "element does not take focus" : prep.disabled ? "element is disabled" : "element is read-only");
      }
      let inputPrep = {};
      try {
        inputPrep = await prepareInputTab(tab.id, lease);
        if (value === "") {
          if (!prep.empty) await pressKeyCombo(lease.cdp, "Delete");
        } else await sendInput(lease.cdp, "Input.insertText", { text: value });
      } catch (e) {
        if (mode === "type") throw e;
        return dom(errMsg(e));
      }
      const after = await callPage(tab.id, "readValue", [target, { fireChange: true }], { lease });
      const out = { filled: true, mode: "typed", ...inputPrep };
      if (value !== "" && after.length === 0) {
        // nothing arrived: the widget ignores typing or focus moved away
        if (mode === "type") throw new Error(`Typed into ${target} but its value is still empty`);
        return dom("typing left the field empty");
      }
      if (prep.kind === "text" && !prep.password && after.value !== value) {
        if (!prep.empty && after.value.length > value.length && after.value.includes(value) && mode !== "type") {
          return dom("old text was not replaced"); // selecting the old content failed
        }
        out.value = after.value; // a masked / formatted field rewrote the text
      }
      return out;
    };
    return onTab(p, ctx, { debug: mode === "type" ? "required" : "awake", keepFocus: true, onDialog: () => ({ filled: true }) }, (tab, lease) =>
      withLock(`input:${tab.id}`, () => body(tab, lease))
    );
  },

  // key: "Enter", "a", "F5", "Control+A", "Shift+Tab"... keys: [..] presses several in order.
  async press_key(p, ctx) {
    const list = Array.isArray(p.keys) && p.keys.length ? p.keys : [p.key];
    for (const k of list) {
      if (typeof k !== "string" || !k) throw new Error("key is required (e.g. 'Enter', 'Tab', 'a', 'Control+A')");
      parseKeyCombo(k.length > 1 ? k.trim() : k); // fail before touching the page
    }
    const repeat = clampInt(p.repeat, 1, 200, 1);
    const delayMs = clampInt(p.delayMs, 0, 2000, 0);
    return onTab(p, ctx, { debug: "required", keepFocus: true, onDialog: () => ({ sent: true }) }, async (tab, lease) => {
      const prep = await prepareInputTab(tab.id, lease);
      let last = "";
      let n = 0;
      await withLock(`input:${tab.id}`, async () => {
        for (let r = 0; r < repeat; r++) {
          for (const k of list) {
            if (ctx.gone()) return; // the command timed out: stop pressing
            last = await pressKeyCombo(lease.cdp, k.length > 1 ? k.trim() : k);
            n++;
            if (delayMs) await sleep(delayMs);
          }
        }
      });
      return { sent: true, key: last, tabId: tab.id, ...(n > 1 ? { count: n } : {}), ...prep };
    });
  },

  // Type text like a real paste (Input.insertText): real line breaks in
  // contenteditable (Gmail compose). clear: replace what is there. keys: send
  // key events per character. pressEnter: Enter afterwards.
  async type_text(p, ctx) {
    const text = p.text;
    if (typeof text !== "string" || (!text && !p.clear)) throw new Error("text is required");
    const target = p.target && String(p.target).trim() ? String(p.target).trim() : null;
    const delayMs = clampInt(p.delayMs, 0, 2000, 0);
    // The whole body holds the tab's input lock: focusing the target and typing
    // belong together (no nested withLock on that key inside).
    const body = async (tab, lease) => {
      const out = { typed: true, length: text.length, tabId: tab.id };
      const awake = !!(lease.attached && lease.st && lease.st.emu);
      // No debugger (refused, or another extension's overlay keeps dropping it):
      // the page's own editing command types into the focused element.
      const viaDom = async (why) => {
        const r = await callPage(tab.id, "typeDom", [text], { lease });
        if (!r.typed) throw new Error(`Cannot type: ${why}. Fallback failed too: ${r.reason}`);
        out.mode = "dom";
        out.note = `typed without the debugger (${String(why).slice(0, 160)})`;
        if (p.pressEnter) out.warning = "pressEnter was not sent: keys need the debugger";
        return out;
      };
      // awake off: bring the tab to the front of its agent window first (pre-0.3 behaviour)
      if (lease.attached && !awake) Object.assign(out, await prepareInputTab(tab.id, lease));
      let prep = null;
      if (target) prep = await callPage(tab.id, "prepareType", [target, { select: !!p.clear, caret: p.caret === "end" ? "end" : null }], { lease });
      if (!lease.attached) {
        if (prep && !prep.focused) out.warning = "target did not take focus; the text went to whichever element has focus";
        return viaDom(lease.attachError);
      }
      try {
        if (awake) await prepareInputTab(tab.id, lease); // wait for the document's first paint
        if (prep && !prep.focused && awake) {
          // a wrapper was targeted: click it like a user would, the real field inside takes focus
          await mouseClickAt(lease.cdp, prep.x, prep.y, {}).catch(() => {});
          await sleep(60);
          const now = await callPage(tab.id, "readValue", [target], { lease }).catch(() => null);
          if (now && now.focused) {
            prep = { ...prep, focused: true };
            if (p.clear) await pressKeyCombo(lease.cdp, "Control+A");
          }
        }
        if (prep && !prep.focused) out.warning = "target did not take focus; the text went to whichever element has focus";
        if (!target && p.clear) await pressKeyCombo(lease.cdp, "Control+A");
        if (!text) await pressKeyCombo(lease.cdp, "Delete");
        else if (p.keys) {
          if (!(await typeKeys(lease.cdp, text, delayMs, ctx.gone))) out.warning = "stopped early: the command timed out while typing";
        } else await sendInput(lease.cdp, "Input.insertText", { text });
        if (p.pressEnter && !ctx.gone()) await pressKeyCombo(lease.cdp, "Enter");
      } catch (e) {
        if (!e || !e.debuggerLost) throw e;
        return viaDom(errMsg(e));
      }
      return out;
    };
    return onTab(p, ctx, { debug: "prefer", keepFocus: true, onDialog: () => ({ typed: true }) }, (tab, lease) =>
      withLock(`input:${tab.id}`, () => body(tab, lease))
    );
  },

  // Real mouse click at viewport coordinates (CDP Input.dispatchMouseEvent) — for
  // widgets that ignore el.click() (Gmail dropdowns and the like).
  click_xy: (p, ctx) => clickPoint(p, ctx),
  mouse_click: (p, ctx) => clickPoint(p, ctx),

  async mouse_move(p, ctx) {
    const x = Number(p.x);
    const y = Number(p.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("x and y (numbers) are required");
    return onTab(p, ctx, { debug: "required" }, async (tab, lease) => {
      const prep = await prepareInputTab(tab.id, lease);
      await withLock(`input:${tab.id}`, () => mouseMoveTo(lease.cdp, x, y, modifierBits(p.modifiers)));
      return { moved: true, x, y, tabId: tab.id, ...prep };
    });
  },

  // Move the mouse over an element (menus and row controls that appear on hover).
  // reenter: leave first, so the element gets a fresh mouseenter.
  async hover(p, ctx) {
    const hasPoint = p.x != null && p.y != null && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y));
    const target = hasPoint ? null : needTarget(p.target);
    return onTab(p, ctx, { debug: "required" }, async (tab, lease) => {
      const prep = await prepareInputTab(tab.id, lease);
      let x = Number(p.x);
      let y = Number(p.y);
      let loc = null;
      if (target) {
        if (p.wait) await waitForTarget(tab.id, target, p.wait, lease);
        loc = await locateForInput(tab.id, target, lease);
        if (!loc.visible || !loc.inViewport) throw new Error(`Cannot hover ${target}: ${whyNotClickable(loc)}`);
        x = loc.x;
        y = loc.y;
      }
      await withLock(`input:${tab.id}`, async () => {
        if (p.reenter) {
          await mouseMoveTo(lease.cdp, 1, 1);
          await sleep(40);
        }
        await mouseMoveTo(lease.cdp, x, y);
      });
      return { hovered: true, x, y, tabId: tab.id, ...(loc ? { tag: loc.tag, text: loc.text, ref: loc.ref } : {}), ...prep };
    });
  },

  // Press at one point, move, release at another (sliders, sortable lists, canvas).
  async drag(p, ctx) {
    return onTab(p, ctx, { debug: "required" }, async (tab, lease) => {
      const prep = await prepareInputTab(tab.id, lease);
      const point = async (t, px, py, what) => {
        if (t) {
          const loc = await locateForInput(tab.id, String(t).trim(), lease);
          if (!loc.visible || !loc.inViewport) throw new Error(`Cannot drag ${what} ${t}: ${whyNotClickable(loc)}`);
          return [loc.x, loc.y];
        }
        if (!Number.isFinite(Number(px)) || !Number.isFinite(Number(py))) throw new Error(`drag needs ${what} (target) or ${what}X/${what}Y`);
        return [Number(px), Number(py)];
      };
      const [x1, y1] = await point(p.from, p.fromX, p.fromY, "from");
      const [x2, y2] = await point(p.to, p.toX, p.toY, "to");
      const steps = clampInt(p.steps, 1, 100, 12);
      await withLock(`input:${tab.id}`, async () => {
        const ev = (type, x, y, extra) => sendInput(lease.cdp, "Input.dispatchMouseEvent", { type, x, y, pointerType: "mouse", ...extra });
        await ev("mouseMoved", x1, y1, { button: "none", buttons: 0 });
        await ev("mousePressed", x1, y1, { button: "left", buttons: 1, clickCount: 1 });
        await sleep(clampInt(p.holdMs, 0, 2000, 80));
        for (let i = 1; i <= steps && !ctx.gone(); i++) {
          await ev("mouseMoved", x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps, { button: "left", buttons: 1 });
          await sleep(12);
        }
        await ev("mouseReleased", x2, y2, { button: "left", buttons: 0, clickCount: 1 });
      });
      return { dragged: true, from: [x1, y1], to: [x2, y2], tabId: tab.id, ...prep };
    });
  },

  // Accept/dismiss a JS alert/confirm/prompt that blocks the page.
  // arm:true with no dialog open: answer the NEXT dialog on this tab automatically.
  async handle_dialog({ accept = true, promptText, tabId, arm = false, armMs }, ctx) {
    const tab = await resolveTab({ tabId }, ctx);
    return withTab(tab, { debug: "required", blockOnDialog: false, race: false, settle: false }, async (_t, lease) => {
      const st = lease.st;
      const known = st ? st.dialog : null;
      const params = { accept: !!accept };
      if (typeof promptText === "string") params.promptText = promptText;
      // make sure the Page domain is on (the renderer may stay silent while a dialog is up)
      await lease.cdp("Page.enable", {}, 1500).catch(() => {});
      try {
        await lease.cdp("Page.handleJavaScriptDialog", params, 5000);
      } catch (e) {
        if (arm && st) {
          const ms = clampInt(armMs, 1000, 300000, 30000);
          st.armed = { accept: !!accept, promptText: typeof promptText === "string" ? promptText : undefined, until: Date.now() + ms };
          st.holdUntil = Math.max(st.holdUntil, st.armed.until);
          return { handled: false, armed: true, accepted: !!accept, tabId: tab.id, note: `no dialog is open; the next one on this tab within ${Math.round(ms / 1000)}s will be ${accept ? "accepted" : "dismissed"} automatically` };
        }
        throw new Error(`No dialog handled: ${errMsg(e)}`);
      }
      if (st) st.dialog = null;
      return { handled: true, accepted: !!accept, tabId: tab.id, ...(known ? { type: known.type, message: known.message } : {}) };
    });
  },

  async reload_extension() {
    setTimeout(() => chrome.runtime.reload(), 100);
    return { reloading: true };
  },

  async get_config() {
    return { ...(await getConfig()) };
  },

  async set_config(patch) {
    const cfg = await setConfig(patch);
    if (patch && patch.awake === false) for (const tabId of [...dbgTabs.keys()]) if (dbgTabs.get(tabId).users === 0) dbgDetachNow(tabId);
    return { ...cfg };
  },

  // Extension-side status (the host adds its own part when asked through /cmd).
  async status() {
    const m = chrome.runtime.getManifest();
    return {
      connected: true,
      extension: { version: m.version, id: chrome.runtime.id },
      browser: browserBrand(),
      config: { ...(await getConfig()) },
      awakeTabs: [...dbgTabs.keys()],
      host: { connected: hostState.connected, version: hostState.hostVersion },
    };
  },

  // path / paths: absolute file path(s). target: the input[type=file] (or an
  // element containing it); omitted = first file input on the page. trigger: a
  // control that opens the file chooser (for pages that create the input on click).
  async upload_file(p, ctx) {
    const files = Array.isArray(p.paths) && p.paths.length ? p.paths : [p.path];
    if (!files.every((f) => typeof f === "string" && f.trim())) throw new Error("path is required (absolute file path)");
    const target = p.target && String(p.target).trim() ? String(p.target).trim() : null;
    const trigger = p.trigger && String(p.trigger).trim() ? String(p.trigger).trim() : null;
    return onTab(p, ctx, { debug: "required" }, async (tab, lease) => {
      if (trigger) {
        const st = lease.st;
        await lease.cdp("Page.setInterceptFileChooserDialog", { enabled: true }, 3000);
        try {
          const opened = new Promise((resolve) => {
            st.chooserSink = resolve;
          });
          const loc = await locateForInput(tab.id, trigger, lease);
          if (loc.visible && loc.hit) {
            await prepareInputTab(tab.id, lease);
            await withLock(`input:${tab.id}`, () => mouseClickAt(lease.cdp, loc.x, loc.y, { move: !!(st && st.emu) }));
          } else await callPage(tab.id, "click", [trigger, { mode: "dom" }], { lease });
          const ev = await withTimeout(opened, 8000, `no file chooser opened after clicking ${trigger}`);
          if (ev.mode === "selectSingle" && files.length > 1) throw new Error("This file chooser accepts one file; upload them one at a time");
          await lease.cdp("DOM.setFileInputFiles", { files, backendNodeId: ev.backendNodeId }, 20000);
          return { uploaded: true, via: "chooser", path: files[0], paths: files, tabId: tab.id };
        } finally {
          st.chooserSink = null;
          await lease.cdp("Page.setInterceptFileChooserDialog", { enabled: false }, 3000).catch(() => {});
        }
      }
      const nonce = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const mark = await callPage(tab.id, "markUpload", [target, nonce], { lease });
      try {
        if (files.length > 1 && !mark.multiple) throw new Error("This file input accepts one file (no `multiple` attribute); upload them one at a time");
        const found = await lease.cdp("Runtime.evaluate", { expression: FIND_MARKED_SRC(nonce), returnByValue: false }, 5000);
        const objectId = found.result && found.result.objectId;
        if (!objectId) throw new Error("file input not reachable from the page (inside a closed shadow root?) — use upload_file with trigger");
        await lease.cdp("DOM.setFileInputFiles", { files, objectId }, 20000);
        await lease.cdp("Runtime.evaluate", { expression: LEGACY_AAB_EVENTS, returnByValue: true }, 5000).catch(() => {});
        const check = await lease
          .cdp("Runtime.callFunctionOn", { objectId, functionDeclaration: "function(){return Array.from(this.files||[]).map(function(f){return{name:f.name,size:f.size}})}", returnByValue: true }, 5000)
          .catch(() => null);
        const info = check && check.result ? check.result.value : null;
        return { uploaded: true, path: files[0], ...(files.length > 1 ? { paths: files } : {}), ...(info ? { files: info } : {}), tabId: tab.id, ...zeroByteWarning(info) };
      } finally {
        await callPage(tab.id, "unmarkUpload", [nonce], { lease }).catch(() => {});
      }
    });
  },

  // direction/amount: scroll the page (or its main scrollable pane when the
  // window itself does not scroll). target: scroll that element into view, or
  // with a direction scroll inside its container. to: "top" | "bottom".
  async scroll(p, ctx) {
    if (p.direction !== undefined && !["up", "down", "left", "right"].includes(p.direction)) throw new Error("direction must be up|down|left|right");
    if (p.to !== undefined && !["top", "bottom"].includes(p.to)) throw new Error("to must be top or bottom");
    const opts = { amount: Math.max(1, Math.min(Number(p.amount) || 600, 100000)) };
    if (p.direction !== undefined) opts.direction = p.direction;
    if (p.to !== undefined) opts.to = p.to;
    if (p.target && String(p.target).trim()) opts.target = String(p.target).trim();
    else if (!opts.direction && !opts.to) opts.direction = "down";
    return onTab(p, ctx, { onDialog: "throw" }, (tab, lease) => callPage(tab.id, "scroll", [opts], { lease }));
  },

  async read_text({ tabId, maxChars = 20000, selector, offset, links = false, deep = false }, ctx) {
    return onTab({ tabId }, ctx, { onDialog: "throw" }, async (tab, lease) => {
      const opts = { maxChars: Math.min(Math.max(maxChars | 0, 500), 2000000), links: !!links, deep: !!deep };
      if (typeof selector === "string" && selector.trim()) opts.selector = selector.trim();
      if (offset) opts.offset = Math.max(0, offset | 0);
      const r = await callPage(tab.id, "readText", [opts], { lease });
      const out = { tabId: tab.id, url: r.url || tab.url, chars: r.chars, text: r.text || "", total: r.total, truncated: r.truncated, title: r.title };
      if (r.offset) out.offset = r.offset;
      if (r.links) out.links = r.links;
      return out;
    });
  },

  // Elements matching a target, with refs and click coordinates.
  async find(p, ctx) {
    const target = needTarget(p.target || p.selector);
    return onTab(p, ctx, { onDialog: "throw" }, async (tab, lease) => {
      if (p.wait) await waitForTarget(tab.id, target, p.wait, lease);
      const r = await callPage(tab.id, "find", [target, { max: p.max, visibleOnly: !!p.visibleOnly }], { lease });
      return { tabId: tab.id, ...r };
    });
  },

  // Wait until a condition holds instead of sleeping and polling from outside:
  // target/selector (+ state visible|attached|enabled|hidden|detached), text,
  // textGone, url (substring or /regex/), js (truthy expression). The command
  // timeout (timeoutMs) is the limit.
  async wait_for(p, ctx) {
    const target = (p.target || p.selector || "").toString().trim() || null;
    const hasCond = target || p.text != null || p.textGone != null || p.url || p.js;
    if (!hasCond) throw new Error("wait_for needs a condition: target/selector (+ state), text, textGone, url or js");
    let urlTest = null;
    if (p.url) {
      const m = /^\/(.+)\/([a-z]*)$/.exec(String(p.url));
      if (m) {
        const re = new RegExp(m[1], m[2]);
        urlTest = (u) => re.test(u);
      } else urlTest = (u) => u.includes(String(p.url));
    }
    const pollMs = clampInt(p.pollMs, 50, 5000, 150);
    const tab = await resolveTab({ tabId: p.tabId }, ctx);
    const t0 = Date.now();
    const deadline = t0 + ctx.timeoutMs - 700;
    return withTab(tab, { debug: p.js ? "required" : "awake", race: false }, async (_t, lease) => {
      let waiting = "the condition";
      for (let polls = 1; ; polls++) {
        if (lease.st && lease.st.dialog) throw dialogBlockedError(lease.st.dialog);
        const cur = await chrome.tabs.get(tab.id).catch(() => null);
        if (!cur) throw new Error("Tab closed while waiting");
        let ok = true;
        let match = null;
        if (urlTest && !urlTest(cur.url || "")) {
          ok = false;
          waiting = `url to match ${p.url} (now ${String(cur.url).slice(0, 120)})`;
        }
        if (ok && (target || p.text != null || p.textGone != null)) {
          const cond = {};
          if (target) cond.target = target;
          if (p.state) cond.state = String(p.state);
          if (p.text != null) cond.text = String(p.text);
          if (p.textGone != null) cond.textGone = String(p.textGone);
          if (typeof p.count === "number") cond.count = p.count;
          try {
            const r = await callPage(tab.id, "check", [cond], { lease, timeoutMs: 5000 });
            ok = !!r.ok;
            if (!ok) waiting = r.waiting || waiting;
            else match = r.match || null;
          } catch (e) {
            const msg = errMsg(e);
            if (/^(Invalid (CSS|XPath)|Unknown state)/.test(msg)) throw e;
            ok = false; // navigating: the document is not there yet
            waiting = `the page (${msg.slice(0, 100)})`;
          }
        }
        if (ok && p.js) {
          const r = await lease.cdp("Runtime.evaluate", { expression: String(p.js), returnByValue: true, awaitPromise: true }, 5000).catch((e) => ({ err: errMsg(e) }));
          if (r.err || r.exceptionDetails) {
            ok = false;
            waiting = `js condition (${String(r.err || r.exceptionDetails.exception?.description || r.exceptionDetails.text).slice(0, 100)})`;
          } else if (!(r.result && r.result.value)) {
            ok = false;
            waiting = "js condition to be truthy";
          }
        }
        if (ok) return { ok: true, waitedMs: Date.now() - t0, polls, tabId: tab.id, url: cur.url, ...(match ? { match } : {}) };
        if (Date.now() + pollMs > deadline) throw new Error(`wait_for timed out after ${Date.now() - t0}ms: still waiting for ${waiting}`);
        await sleep(pollMs);
      }
    });
  },

  // toHost (sent by host >= 0.2.1): return the image to the host, which writes the
  // file itself. format: png | jpeg. fullPage: the whole page. target/selector:
  // just that element.
  async screenshot({ filename, tabId, returnBase64 = false, toHost = false, format, quality, fullPage = false, target, selector }, ctx) {
    const tab = await resolveTab({ tabId }, ctx);
    for (let i = 0; i < 15 && !tab.url; i++) {
      await sleep(200);
      tab.url = (await chrome.tabs.get(tab.id).catch(() => null))?.url || "";
    }
    if (!tab.url || !/^(https?|file|about|data|blob):/.test(tab.url)) throw new Error(`Tab ${tab.id} has no capturable URL yet (url="${tab.url}")`);
    const el = (target || selector || "").toString().trim();
    return withTab(tab, { debug: "prefer", blockOnDialog: false, race: false }, async (_t, lease) => {
      let clip = null;
      if (el) {
        const loc = await callPage(tab.id, "locate", [el, { scroll: true }], { lease });
        if (!loc.visible) throw new Error(`Cannot screenshot ${el}: it is not visible`);
        const info = await callPage(tab.id, "info", [], { lease });
        clip = { x: Math.max(0, loc.left + info.scroll.x), y: Math.max(0, loc.top + info.scroll.y), width: Math.max(1, loc.w), height: Math.max(1, loc.h) };
      }
      const shot = await captureTab(tab, lease, { format, quality, fullPage: !!fullPage, clip });
      const ext = shot.format === "jpeg" ? "jpg" : "png";
      const extra = { format: shot.format, mode: shot.mode, ...(shot.warning ? { warning: shot.warning } : {}) };
      if (returnBase64 || toHost) {
        // extension -> host messages may be up to 64 MiB (only host -> extension is capped at 1 MB)
        const limit = ctx.source === "api" ? 48 * 1024 * 1024 : 900000;
        if (shot.data.length > limit) throw new Error("Screenshot too large for inline return; use filename mode instead");
        return toHost ? { base64: shot.data, tabId: tab.id, ...extra } : { base64: shot.data, ...extra };
      }
      const name = sanitizeFilename(filename || `shot-${timestamp()}.${ext}`);
      const finalName = /\.(png|jpe?g)$/i.test(name) ? name : `${name}.${ext}`;
      await chrome.downloads.download({
        url: `data:image/${shot.format};base64,${shot.data}`,
        filename: `AgentBridge/${finalName}`,
        conflictAction: "uniquify",
        saveAs: false,
      });
      return { saved: true, path: `Downloads/AgentBridge/${finalName}`, ...extra };
    });
  },

  // Code supplied at run time (by the user's agent) runs ONLY through the
  // chrome.debugger API (Runtime.evaluate), the documented way for an extension
  // to execute such code. There is deliberately no other path: no string is
  // ever evaluated in an extension or scripting context. When the debugger
  // cannot attach to the tab, the command fails and says why.
  async eval_js({ code, tabId }, ctx) {
    if (typeof code !== "string" || !code.trim()) throw new Error("code is required");
    const tab = await resolveTab({ tabId }, ctx);
    let lease;
    try {
      lease = await acquire(tab.id, { required: true });
    } catch (e) {
      if (!/^Cannot attach debugger/.test(errMsg(e))) throw e;
      throw new Error(`eval_js needs the debugger on this tab and it could not attach: ${errMsg(e).replace(/^Cannot attach debugger[^:]*:\s*/, "")}`);
    }
    lease.blurOnRecover = true;
    try {
      if (lease.st && lease.st.dialog) throw dialogBlockedError(lease.st.dialog);
      return await raceDialog(lease, evalViaCdp(lease, code, Math.max(2000, ctx.timeoutMs - 1000)), () => ({ result: null }));
    } finally {
      lease.release();
    }
  },

  // What the page itself reports (visibility, focus, viewport) plus the bridge's view of it.
  async page_info({ tabId }, ctx) {
    const tab = await resolveTab({ tabId }, ctx);
    return withTab(tab, { blockOnDialog: false, race: false }, async (_t, lease) => {
      const st = lease.st;
      const out = { tabId: tab.id, url: tab.url, title: tab.title || "", active: tab.active, windowId: tab.windowId, status: tab.status };
      const w = await chrome.windows.get(tab.windowId).catch(() => null);
      if (w) out.window = { state: w.state, width: w.width, height: w.height, left: w.left, top: w.top, focused: w.focused };
      out.debugger = { attached: lease.attached, awake: !!(st && st.emu), ...(lease.attached ? {} : { reason: lease.attachError }) };
      if (st && st.dialog) out.dialog = publicDialog(st.dialog);
      else {
        try {
          out.page = await callPage(tab.id, "info", [], { lease, timeoutMs: 5000 });
        } catch (e) {
          out.pageError = errMsg(e);
        }
      }
      return out;
    });
  },

  // Keep a tab awake (rendering, timers unthrottled) for a long-running page job
  // even when no command touches it. seconds: 0 releases.
  async keep_awake({ tabId, seconds = 300 }, ctx) {
    const tab = await resolveTab({ tabId }, ctx);
    const secs = clampInt(seconds, 0, 7200, 300);
    return withTab(tab, { debug: "required", blockOnDialog: false, race: false }, async (_t, lease) => {
      lease.st.holdUntil = secs ? Date.now() + secs * 1000 : 0;
      return { tabId: tab.id, awake: !!lease.st.emu, seconds: secs, until: secs ? new Date(lease.st.holdUntil).toISOString() : null };
    });
  },

  // Size / state of a browser window (default: the window of this session's tab,
  // else the agent window). Sizes apply to the restored window; a minimized one
  // stays minimized.
  async window(p, ctx) {
    let wid = p.windowId;
    if (!Number.isInteger(wid)) {
      const tab = await resolveTab({ tabId: p.tabId }, ctx, { allowMissing: true });
      wid = tab ? tab.windowId : (await loadState()).agentWindowId;
    }
    if (wid == null) throw new Error("No agent window yet (open a tab first), or pass windowId");
    if (p.state !== undefined && !["normal", "minimized", "maximized", "fullscreen"].includes(p.state)) throw new Error("state must be normal, minimized, maximized or fullscreen");
    let win = await chrome.windows.get(wid);
    const bounds = {};
    for (const k of ["left", "top", "width", "height"]) {
      if (p[k] !== undefined) {
        if (!Number.isFinite(Number(p[k]))) throw new Error(`${k} must be a number`);
        bounds[k] = Math.trunc(Number(p[k]));
      }
    }
    if (Object.keys(bounds).length) {
      const wasMin = win.state === "minimized";
      // the size of a minimized / maximized window cannot be set: restore it (without focus) first
      if (win.state !== "normal") await chrome.windows.update(wid, { state: "normal", focused: false });
      await chrome.windows.update(wid, bounds);
      if (wasMin && p.state === undefined) await chrome.windows.update(wid, { state: "minimized" });
    }
    if (p.state !== undefined) await chrome.windows.update(wid, p.state === "normal" ? { state: "normal", focused: !!p.focus } : { state: p.state });
    else if (p.focus) await chrome.windows.update(wid, { focused: true });
    win = await chrome.windows.get(wid);
    const state = await loadState();
    return { windowId: wid, state: win.state, left: win.left, top: win.top, width: win.width, height: win.height, focused: win.focused, agentWindow: wid === state.agentWindowId };
  },

  // Several commands in one round trip: steps: [{action, params}]. Stops at the
  // first failure unless stopOnError:false.
  async batch({ steps, stopOnError = true }, ctx) {
    if (!Array.isArray(steps) || !steps.length) throw new Error("steps must be a non-empty array of {action, params}");
    if (steps.length > 100) throw new Error("batch is limited to 100 steps");
    const results = [];
    let failedAt = null;
    const deadline = Date.now() + ctx.timeoutMs - 300;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i] || {};
      const t0 = Date.now();
      try {
        if (typeof step.action !== "string") throw new Error("step.action is required");
        if (step.action === "batch" || step.action === "reload_extension" || step.action === "reload-ext") throw new Error(`${step.action} is not allowed inside a batch`);
        const left = deadline - Date.now();
        if (left < 500) throw new Error("batch ran out of time (raise the command timeout)");
        // a step may set its own limit, but never beyond what the batch has left —
        // otherwise the batch itself times out and every finished step's result is lost
        const sp = { ...(step.params || {}) };
        const own = Number(sp.timeoutMs);
        const limit = Math.min(left, Number.isFinite(own) && own > 0 ? own : CMD_TIMEOUT_API_MS);
        delete sp.timeoutMs;
        const data = await executeCommand(step.action, sp, { ...ctx, timeoutMs: limit });
        results.push({ ok: true, data, ms: Date.now() - t0 });
      } catch (e) {
        results.push({ ok: false, error: errMsg(e), ms: Date.now() - t0 });
        if (failedAt === null) failedAt = i;
        if (stopOnError) break;
      }
    }
    return { completed: results.filter((r) => r.ok).length, total: steps.length, failedAt, results };
  },
};
