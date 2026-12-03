// Agent Bridge — debugger manager.
//
// One chrome.debugger attachment per tab, shared by all commands and kept for a
// while after the last one (config idleDetachMs). While attached:
//   * focus emulation is on ("awake"): the page reports visible + focused, runs
//     requestAnimationFrame and takes mouse/keyboard input even as a background
//     tab or in a covered / minimized window — without raising anything;
//   * JS dialogs are tracked, so a blocked page is reported at once instead of
//     timing out, and can be answered automatically;
//   * frames of OTHER extensions (password-manager menus) that make Chrome refuse
//     the debugger are removed and the command is retried.
//
// Commands hold a lease while they run; only attaching is serialized, so
// handle_dialog works while another command is blocked by that dialog.

const FOREIGN_FRAME_RE = /chrome-extension:\/\/ URL of different extension/i;
const NOT_ATTACHED_RE = /Debugger is not attached/i;
const PAGE_LIB = "page/lib.js";

const dbgTabs = new Map(); // tabId -> state
const attachFailUntil = new Map(); // tabId -> { until, error } (so optional attaches do not retry on every command)

function newDbgState() {
  return {
    users: 0,
    timer: null,
    holdUntil: 0,
    emu: false,
    attachedAt: Date.now(),
    dialog: null, // { type, message, url, defaultPrompt, openedAt } while a dialog blocks the page
    dialogWaiters: new Set(),
    armed: null, // { accept, promptText, until } — answer for the next dialog
    beforeUnloadUntil: 0, // agent-initiated navigate/close: accept "Leave site?" until then
    handled: [], // dialogs answered automatically (newest last)
    handledCount: 0,
    castSink: null,
    chooserSink: null,
    inputReady: false, // the current document has painted: Chrome no longer drops key / mouse-press events
    pump: false, // tiny screencast that keeps a minimized window rendering at full rate
    signIn: false, // the tab shows a sign-in page: detach soon after the last command
  };
}

function dbgForget(tabId) {
  const st = dbgTabs.get(tabId);
  if (st) {
    clearTimeout(st.timer);
    st.dialog = null;
  }
  dbgTabs.delete(tabId);
  attachFailUntil.delete(tabId);
}

function hostLog(msg) {
  try {
    if (typeof postToHost === "function") postToHost({ kind: "log", msg: String(msg).slice(0, 500) });
  } catch {
    /* host not connected */
  }
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId == null) return;
  if (dbgTabs.has(source.tabId) && reason && reason !== "target_closed") hostLog(`debugger detached from tab ${source.tabId}: ${reason}`);
  dbgForget(source.tabId);
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId == null) return;
  const st = dbgTabs.get(tabId);
  if (!st) return;
  if (method === "Page.javascriptDialogOpening") onDialogOpening(tabId, st, params || {});
  else if (method === "Page.javascriptDialogClosed") st.dialog = null;
  else if (method === "Page.frameNavigated") {
    if (params && params.frame && !params.frame.parentId) {
      // a new main document: input is dropped again until it has painted
      st.inputReady = false;
      // landed on a sign-in page (config noAwakeHosts): do not stay attached longer than needed
      st.signIn = isNoAwakeUrl(params.frame.url, configCache || CONFIG_DEFAULTS);
      if (st.signIn && st.users === 0) dbgScheduleDetach(tabId);
    }
  }
  else if (method === "Page.screencastFrame") {
    if (st.castSink) st.castSink(params);
    else chrome.debugger.sendCommand({ tabId }, "Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
  } else if (method === "Page.fileChooserOpened") {
    if (st.chooserSink) st.chooserSink(params);
  }
});

function onDialogOpening(tabId, st, p) {
  const now = Date.now();
  const d = { type: p.type || "alert", message: String(p.message || "").slice(0, 500), url: p.url || "", openedAt: now };
  if (p.defaultPrompt) d.defaultPrompt = String(p.defaultPrompt).slice(0, 200);
  let decision = null;
  if (d.type === "beforeunload" && st.beforeUnloadUntil > now) decision = { accept: true, by: "leave-page" };
  else if (st.armed && st.armed.until > now) {
    decision = { accept: st.armed.accept, promptText: st.armed.promptText, by: "armed" };
    st.armed = null;
  } else {
    const mode = (configCache || CONFIG_DEFAULTS).autoDialog;
    if (mode === "accept" || mode === "dismiss") decision = { accept: mode === "accept", by: "autoDialog" };
  }
  if (decision) {
    const params = { accept: !!decision.accept };
    if (typeof decision.promptText === "string") params.promptText = decision.promptText;
    st.handled.push({ type: d.type, message: d.message, accepted: params.accept, by: decision.by, at: now });
    st.handledCount += 1;
    if (st.handled.length > 20) st.handled.shift();
    chrome.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", params).catch(() => {
      st.dialog = d;
      for (const w of [...st.dialogWaiters]) w(d);
    });
    return;
  }
  st.dialog = d;
  for (const w of [...st.dialogWaiters]) w(d);
}

function publicDialog(d) {
  const out = { type: d.type, message: d.message };
  if (d.defaultPrompt) out.defaultPrompt = d.defaultPrompt;
  return out;
}

function dialogBlockedError(d) {
  return new Error(`Page is blocked by a JavaScript ${d.type} dialog: "${d.message.slice(0, 200)}" — run handle_dialog (accept or dismiss) first`);
}

/* ---------------- other extensions' frames ---------------- */

async function stripForeignFrames(tabId) {
  let total = 0;
  const from = new Set();
  const run = async (allFrames) => {
    await chrome.scripting.executeScript({ target: { tabId, allFrames }, files: [PAGE_LIB], injectImmediately: true });
    const res = await chrome.scripting.executeScript({
      target: { tabId, allFrames },
      injectImmediately: true,
      func: (id) => (window.__ab && window.__ab.stripForeignFrames ? window.__ab.stripForeignFrames(id) : { removed: 0, from: [] }),
      args: [chrome.runtime.id],
    });
    for (const r of res || []) {
      if (!r || !r.result) continue;
      total += r.result.removed || 0;
      for (const f of r.result.from || []) from.add(f);
    }
  };
  try {
    await withTimeout(run(false), 4000, "strip timed out");
    if (!total) await withTimeout(run(true), 4000, "strip timed out");
  } catch {
    /* page cannot be scripted */
  }
  if (total) hostLog(`removed ${total} frame(s) of another extension from tab ${tabId} (${[...from].join(", ")}) so the debugger can attach`);
  return total;
}

async function blurActiveElement(tabId) {
  try {
    await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        injectImmediately: true,
        func: () => {
          let a = document.activeElement;
          while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
          if (a && a !== document.body && typeof a.blur === "function") a.blur();
        },
      }),
      3000,
      "blur timed out"
    );
  } catch {
    /* page cannot be scripted */
  }
}

const FOREIGN_FRAME_HINT =
  "another extension's frame is embedded in this page (e.g. a password manager's inline menu) and Chrome refuses the debugger while it is there. " +
  "Close that popup / blur the field, or use click and fill (DOM), which need no debugger";

/* ---------------- attach / detach ---------------- */

async function attachRaw(tabId) {
  const debuggee = { tabId };
  let lastMsg = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await withTimeout(chrome.debugger.attach(debuggee, "1.3"), 5000, "debugger attach timed out");
      return;
    } catch (e) {
      lastMsg = errMsg(e);
      if (/already attached/i.test(lastMsg) && attempt < 2) {
        // our own stale attachment from a previous service worker life
        await chrome.debugger.detach(debuggee).catch(() => {});
        continue;
      }
      if (FOREIGN_FRAME_RE.test(lastMsg)) {
        if (attempt < 3 && (await stripForeignFrames(tabId)) > 0) {
          await sleep(50);
          continue;
        }
        throw new Error(`Cannot attach debugger to tab ${tabId}: ${FOREIGN_FRAME_HINT}. [${lastMsg}]`);
      }
      throw new Error(`Cannot attach debugger to tab ${tabId}: ${lastMsg}`);
    }
  }
  throw new Error(`Cannot attach debugger to tab ${tabId} (DevTools or another extension attached?): ${lastMsg}`);
}

// Attach if needed. hold=true also takes a lease (inside the attach lock, so the
// idle timer cannot detach between attaching and the command's first call).
function dbgEnsure(tabId, hold) {
  return withLock(`dbgattach:${tabId}`, async () => {
    let st = dbgTabs.get(tabId);
    let fresh = false;
    if (st) {
      clearTimeout(st.timer);
      st.timer = null;
    } else {
      await attachRaw(tabId);
      st = newDbgState();
      dbgTabs.set(tabId, st);
      fresh = true;
      // Page.handleJavaScriptDialog only knows dialogs that opened while the Page
      // domain was enabled. Not awaited: with a dialog already up the renderer
      // may not answer.
      chrome.debugger.sendCommand({ tabId }, "Page.enable").catch(() => {});
      const cfg = await getConfig();
      if (cfg.awake) {
        try {
          await withTimeout(chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }), 2000, "focus emulation timed out");
          st.emu = true;
        } catch {
          st.emu = false;
        }
      }
    }
    if (hold) st.users += 1;
    return { st, fresh };
  });
}

function dbgScheduleDetach(tabId) {
  const st = dbgTabs.get(tabId);
  if (!st || st.users > 0) return;
  clearTimeout(st.timer);
  const base = (configCache || CONFIG_DEFAULTS).idleDetachMs;
  const idle = st.signIn ? Math.min(base, 3000) : base;
  const delay = Math.max(idle, st.holdUntil - Date.now(), 1000);
  st.timer = setTimeout(() => dbgIdle(tabId, st), delay);
}

function dbgIdle(tabId, st) {
  withLock(`dbgattach:${tabId}`, async () => {
    if (dbgTabs.get(tabId) !== st || st.users > 0) return;
    if (st.holdUntil > Date.now() + 500) {
      dbgScheduleDetach(tabId);
      return;
    }
    // Detaching would leave an open dialog blocking the page with no way to answer it.
    if (st.dialog && Date.now() - st.dialog.openedAt < 10 * 60000) {
      st.timer = setTimeout(() => dbgIdle(tabId, st), 15000);
      return;
    }
    dbgTabs.delete(tabId);
    clearTimeout(st.timer);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  });
}

async function dbgDetachNow(tabId) {
  return withLock(`dbgattach:${tabId}`, async () => {
    const st = dbgTabs.get(tabId);
    if (!st) return false;
    dbgForget(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
    return true;
  });
}

// Attachments left over from a previous service worker life keep the infobar up
// and the tab awake forever: drop them when the worker starts.
async function dbgCleanupStale() {
  try {
    const targets = await chrome.debugger.getTargets();
    for (const t of targets) {
      if (t.attached && t.tabId != null && !dbgTabs.has(t.tabId)) chrome.debugger.detach({ tabId: t.tabId }).catch(() => {});
    }
  } catch {
    /* ignore */
  }
}

/* ---------------- leases ---------------- */

function cdpTimeoutMessage(tabId, method, ms) {
  const st = dbgTabs.get(tabId);
  if (st && st.dialog) return `CDP ${method} timed out after ${ms}ms: page is blocked by a JavaScript ${st.dialog.type} dialog ("${st.dialog.message.slice(0, 120)}") — run handle_dialog`;
  return `CDP ${method} timed out after ${ms}ms (page busy or frozen, or blocked by an alert/confirm dialog — try handle_dialog)`;
}

// Get a working attachment again after the browser dropped ours. Chrome does
// that when a frame of another extension shows up in the tab (a password
// manager's inline menu on a focused field), and when the user presses Cancel on
// the infobar. attachRaw removes such frames before it retries.
async function reattach(lease) {
  const tabId = lease.tabId;
  dbgForget(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => {});
  const r = await dbgEnsure(tabId, true);
  if (lease.released) {
    // the command finished while we were recovering: nobody will give this hold back
    r.st.users = Math.max(0, r.st.users - 1);
    if (r.st.users === 0) dbgScheduleDetach(tabId);
    return;
  }
  lease.st = r.st;
}

async function leaseSend(lease, method, params, ms) {
  const tabId = lease.tabId;
  const limit = ms || CDP_TIMEOUT_MS;
  for (let recovered = 0; ; ) {
    try {
      return await withTimeout(chrome.debugger.sendCommand({ tabId }, method, params || {}), limit, () => cdpTimeoutMessage(tabId, method, limit));
    } catch (e) {
      const msg = errMsg(e);
      const foreign = FOREIGN_FRAME_RE.test(msg);
      const lost = foreign || NOT_ATTACHED_RE.test(msg);
      // Both mean the call was refused before it ran, so repeating it is safe.
      if (lost && recovered < 2 && !lease.released) {
        recovered++;
        // Re-attaching gives the page focus again (focus emulation), the focused
        // field gets a focus event, and a password manager answers with its overlay
        // once more — which drops the new session too. Commands that do not need
        // that field focused (clicks, eval, screenshots) take the focus off it.
        if (recovered === 2 && lease.blurOnRecover) await blurActiveElement(tabId);
        await stripForeignFrames(tabId);
        await reattach(lease); // throws with a hint when the tab cannot be attached at all
        continue;
      }
      if (lost) {
        const err = new Error(`${method} could not be sent: the browser keeps dropping the debugger from this tab — ${FOREIGN_FRAME_HINT}. [${msg}]`);
        err.debuggerLost = true;
        throw err;
      }
      if (/Detached while handling command/i.test(msg) && !lease.released) {
        // the session went away WHILE the command ran (often its own effect: a click
        // focused a field and the overlay appeared). Whether it ran is unknown, so it
        // is not repeated — but make the lease usable for what follows.
        await reattach(lease).catch(() => {});
        const err = new Error(msg);
        err.detachedDuring = true;
        throw err;
      }
      throw e instanceof Error ? e : new Error(msg);
    }
  }
}

function makeLease(tabId, st, fresh) {
  const lease = { tabId, st, fresh, attached: true, released: false };
  lease.cdp = (method, params, ms) => leaseSend(lease, method, params, ms);
  lease.release = () => {
    if (lease.released) return;
    lease.released = true;
    const cur = dbgTabs.get(tabId);
    if (cur && cur === lease.st) {
      cur.users = Math.max(0, cur.users - 1);
      if (cur.users === 0) dbgScheduleDetach(tabId);
    }
  };
  return lease;
}

function dummyLease(tabId, reason) {
  return {
    tabId,
    st: null,
    fresh: false,
    attached: false,
    released: false,
    attachError: reason,
    cdp: async () => {
      throw new Error(reason || `Debugger not attached to tab ${tabId}`);
    },
    release() {},
  };
}

// required: fail when the debugger cannot attach. force: attach even with awake
// mode off, but carry on without it if refused. Neither: only when awake is on
// (keeps the tab rendering for scripting commands), best effort.
async function acquire(tabId, { required = false, force = false, settle = true } = {}) {
  const cfg = await getConfig();
  if (!required && !force && !cfg.awake) return dummyLease(tabId, "awake mode is off");
  if (!required && !dbgTabs.has(tabId)) {
    const f = attachFailUntil.get(tabId);
    if (f && f.until > Date.now()) return dummyLease(tabId, f.error);
  }
  try {
    const { st, fresh } = await dbgEnsure(tabId, true);
    attachFailUntil.delete(tabId);
    const lease = makeLease(tabId, st, fresh);
    if (fresh && st.emu && settle) await settleAfterWake(lease);
    return lease;
  } catch (e) {
    const msg = errMsg(e);
    attachFailUntil.set(tabId, { until: Date.now() + 8000, error: msg });
    if (required) throw e;
    return dummyLease(tabId, msg);
  }
}

// The page may have been hidden until a moment ago (no frames, throttled
// timers). Give it one frame so lazily rendered content exists before the
// command reads or clicks it. Costs ~16 ms on a visible page, up to ~1 s on one
// that was hidden.
async function settleAfterWake(lease) {
  try {
    await withTimeout(
      chrome.debugger.sendCommand({ tabId: lease.tabId }, "Runtime.evaluate", {
        expression: "new Promise(r => requestAnimationFrame(() => r(1)))",
        awaitPromise: true,
        returnByValue: true,
      }),
      1500,
      "settle"
    );
  } catch {
    /* blocked by a dialog, still loading, about:blank... the command itself will tell */
  }
}

// Run `work` (a promise) but return early if a dialog opens and blocks the page.
async function raceDialog(lease, work, onDialog) {
  const st = lease.st;
  if (!st) return work;
  let off = () => {};
  const dialogP = new Promise((resolve) => {
    const w = (d) => resolve(d);
    st.dialogWaiters.add(w);
    off = () => st.dialogWaiters.delete(w);
  });
  const settled = work.then(
    (v) => ({ v }),
    (e) => ({ e })
  );
  try {
    const first = await Promise.race([settled, dialogP.then((d) => ({ d }))]);
    if (first.d) {
      // the dialog may have been opened by a timer right when the command finished
      const late = await Promise.race([settled, sleep(250).then(() => null)]);
      if (late && "v" in late) {
        if (late.v && typeof late.v === "object" && !Array.isArray(late.v)) late.v.dialog = publicDialog(first.d);
        return late.v;
      }
      if (onDialog === "throw") throw dialogBlockedError(first.d);
      return {
        ...(onDialog ? onDialog() : {}),
        blocked: true,
        dialog: publicDialog(first.d),
        note: "A JavaScript dialog opened and blocks the page. Run handle_dialog (accept/dismiss) to continue; this command's own result is not available.",
      };
    }
    if (first.e) throw first.e;
    return first.v;
  } finally {
    off();
  }
}

/* ---------------- input readiness ---------------- */

// Chrome's renderer silently drops key and mouse-press events until a new
// document has painted for the first time ("we don't want users interacting with
// stuff they can't see"); CDP still answers success. That window is a few
// milliseconds on a visible page but can be a second or more on a page that was
// just woken, or that waits for a stylesheet. So wait for the first paint once
// per document before sending real input. Paint timing is not recorded in a
// minimized window: a few frames there mean the same.
const INPUT_READY_EXPR = `new Promise((resolve) => {
  const painted = () => performance.getEntriesByType("paint").length > 0;
  if (painted()) return resolve("painted");
  let frames = 0;
  const t0 = performance.now();
  const tick = () => {
    frames++;
    if (painted()) return resolve("painted");
    if (frames >= 4 && performance.now() - t0 > 150) return resolve("frames");
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})`;

async function ensureInputReady(lease) {
  const st = lease.st;
  if (!st || !st.emu || st.inputReady) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await leaseSend(lease, "Runtime.evaluate", { expression: INPUT_READY_EXPR, awaitPromise: true, returnByValue: true }, 3000);
      if (lease.st) lease.st.inputReady = true;
      return;
    } catch (e) {
      // the document was replaced while we waited: check the new one
      if (!/context was destroyed|navigated or closed|Cannot find (default execution )?context/i.test(errMsg(e))) return;
      await sleep(120);
    }
  }
}

/* ---------------- minimized windows ---------------- */

// Focus emulation keeps a page in a minimized window "visible", but its frames
// then come at about 1 per second. While any screencast runs the compositor
// works at full rate again, so keep a postage-stamp one going (one 16x16 JPEG
// every 120 frames).
const PUMP_PARAMS = { format: "jpeg", quality: 5, maxWidth: 16, maxHeight: 16, everyNthFrame: 120 };

async function syncPump(lease, windowId) {
  const st = lease.st;
  if (!st || !st.emu) return;
  let minimized = false;
  try {
    minimized = (await chrome.windows.get(windowId)).state === "minimized";
  } catch {
    return;
  }
  if (minimized && !st.pump) {
    st.pump = true;
    if (!st.castSink) await leaseSend(lease, "Page.startScreencast", PUMP_PARAMS, 2000).catch(() => {
      st.pump = false;
    });
  } else if (!minimized && st.pump) {
    st.pump = false;
    if (!st.castSink) leaseSend(lease, "Page.stopScreencast", {}, 2000).catch(() => {});
  }
}

dbgCleanupStale();
