// Agent Bridge — calling the page library (page/lib.js) inside a tab.

const PAGE_LIB_VERSION = 3;
let pageLibSource = null;

async function ensureTabLoaded(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.discarded) {
    // Memory Saver unloaded the tab; scripting would hang/fail until it reloads.
    await chrome.tabs.reload(tabId);
    await waitForLoad(tabId, { timeoutMs: 15000 }).catch(() => {});
  }
  return tab;
}

const UNSCRIPTABLE_RE = /Cannot access contents of (the page|url)|showing error page|Cannot access a chrome|extensions gallery cannot be scripted|Cannot access "about:blank"|must request permission to access/i;

function scriptTimeoutMessage(tabId) {
  const st = dbgTabs.get(tabId);
  if (st && st.dialog) return `script execution in tab ${tabId} timed out: page is blocked by a JavaScript ${st.dialog.type} dialog ("${st.dialog.message.slice(0, 120)}") — run handle_dialog`;
  return `script execution in tab ${tabId} timed out — page still loading, frozen, or blocked by an alert/confirm dialog (try handle_dialog)`;
}

// Call window.__ab[name](...args) in the tab's isolated world; injects the
// library on first use in a document. Throws the page function's error.
async function callPage(tabId, name, rawArgs = [], { timeoutMs = 20000, lease = null } = {}) {
  await ensureTabLoaded(tabId);
  const args = JSON.parse(JSON.stringify(rawArgs)); // undefined is not serializable for chrome.scripting
  const stub = (fn, a, ver) => {
    const ab = window.__ab;
    if (!ab || ab.v !== ver) return { __ab: "missing" };
    try {
      return { ok: true, value: ab[fn](...a) };
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) };
    }
  };
  // injectImmediately: do not wait for document_idle — a page that is still loading (or never finishes) can be read and clicked
  const run = () => chrome.scripting.executeScript({ target: { tabId }, func: stub, args: [name, args, PAGE_LIB_VERSION], injectImmediately: true });
  let out;
  try {
    let res = await withTimeout(run(), timeoutMs, () => scriptTimeoutMessage(tabId));
    out = res && res[0] ? res[0].result : null;
    if (out && out.__ab === "missing") {
      await withTimeout(chrome.scripting.executeScript({ target: { tabId }, files: [PAGE_LIB], injectImmediately: true }), timeoutMs, () => scriptTimeoutMessage(tabId));
      res = await withTimeout(run(), timeoutMs, () => scriptTimeoutMessage(tabId));
      out = res && res[0] ? res[0].result : null;
    }
  } catch (e) {
    const msg = errMsg(e);
    if (!UNSCRIPTABLE_RE.test(msg)) throw e instanceof Error ? e : new Error(msg);
    out = await callPageViaCdp(tabId, name, args, lease, msg);
  }
  if (!out) throw new Error(`Page call ${name} returned nothing (the page navigated or the frame went away)`);
  if (out.__ab === "missing") throw new Error("Agent Bridge page library could not be loaded in this tab");
  if (!out.ok) throw new Error(out.error || `Page call ${name} failed`);
  return out.value;
}

// about:blank and browser error pages cannot be reached by chrome.scripting,
// but the debugger can evaluate there.
async function callPageViaCdp(tabId, name, args, lease, reason) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const url = tab ? tab.url || tab.pendingUrl || "" : "";
  if (/^(chrome|edge|brave|devtools|chrome-search|chrome-untrusted):/i.test(url) || /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url)) {
    throw new Error(`This page cannot be scripted (browser-internal page: ${url.slice(0, 80)}). Only navigate / tabs commands work here.`);
  }
  if (!pageLibSource) pageLibSource = await (await fetch(chrome.runtime.getURL(PAGE_LIB))).text();
  const own = lease && lease.attached ? null : await acquire(tabId, { required: true }).catch(() => null);
  const use = lease && lease.attached ? lease : own;
  if (!use) throw new Error(`This page cannot be scripted (${reason})`);
  try {
    const expression =
      `(() => { ${pageLibSource}\n; try { return { ok: true, value: window.__ab[${JSON.stringify(name)}](...${JSON.stringify(args)}) }; } ` +
      `catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; } })()`;
    const r = await use.cdp("Runtime.evaluate", { expression, returnByValue: true }, 10000);
    if (r.exceptionDetails) throw new Error(`This page cannot be scripted (${reason})`);
    return r.result ? r.result.value : null;
  } finally {
    if (own) own.release();
  }
}

/* ---------------- page load ---------------- */

// until: "load" (tab status complete), "domcontentloaded" (document parsed), "none"
async function waitForLoad(tabId, { timeoutMs = 12000, until = "load" } = {}) {
  if (until === "none") return { status: "skipped" };
  const start = Date.now();
  let wake = () => {};
  const onUpdated = (id, info) => {
    if (id === tabId && (info.status || info.url)) wake();
  };
  chrome.tabs.onUpdated.addListener(onUpdated);
  try {
    for (;;) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) throw new Error("Tab disappeared during load");
      if (tab.status === "complete") return { status: "complete" };
      if (until === "domcontentloaded" && tab.url && !/^about:blank$/.test(tab.url)) {
        const rs = await withTimeout(
          chrome.scripting.executeScript({ target: { tabId }, func: () => document.readyState, injectImmediately: true }),
          1500,
          "readyState"
        )
          .then((r) => (r && r[0] ? r[0].result : null))
          .catch(() => null);
        if (rs === "interactive" || rs === "complete") return { status: "interactive" };
      }
      const left = timeoutMs - (Date.now() - start);
      if (left <= 0) return { status: tab.status || "loading" };
      // woken by tabs.onUpdated; the timer is only a safety net
      await new Promise((resolve) => {
        const t = setTimeout(resolve, Math.min(left, until === "domcontentloaded" ? 120 : 400));
        wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
    }
  } finally {
    chrome.tabs.onUpdated.removeListener(onUpdated);
  }
}
