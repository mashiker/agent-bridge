// Agent Bridge — background service worker.
// Executes browser commands (from the side panel or the native host) and keeps
// the native messaging bridge to agentbridge_host.py.
//
// v0.2: the agent works inside its own tab group per session instead of driving
// whatever tab the user has in front. Commands without tabId target the
// session's group; explicit tabId still works for any tab.
// v0.2.1: Page.enable on every debugger attachment (handle_dialog), input to
// background tabs.
// v0.3.0 (2026-12-03):
//   * awake mode — the debugger attachment turns on focus emulation, so agent
//     tabs render and take real input as background tabs and in covered or
//     minimized windows; no more tab switching or raising the window;
//   * screenshots from the screencast (no more 29 s timeouts on hidden tabs);
//   * JS dialogs are tracked: a blocked page is reported immediately, "Leave
//     site?" no longer hangs close_tab / navigate;
//   * frames of other extensions that made Chrome refuse the debugger are removed;
//   * key combinations, real clicks on elements, hover, drag, wait_for, find,
//     window, batch, sessions, multi-file / chooser uploads; fill types like a user;
//   * sessions find their tab group again after an extension reload.
// v0.3.1 (2026-12-03): Chrome Web Store build. eval_js runs code only through the
//   debugger API (the scripting/window.eval fallback is gone), privacy note in
//   the side panel settings, neutral endpoint placeholders.
// Source layout: src/*.js (worker modules, loaded below), page/lib.js (runs in pages).

importScripts("src/util.js", "src/sessions.js", "src/debugger.js", "src/page.js", "src/input.js", "src/capture.js", "src/actions.js");

const hostState = {
  connected: false,
  hostVersion: null,
  lastError: null,
  connectedAt: 0,
};

let nativePort = null;

/* ---------------- native messaging bridge ---------------- */

function connectNativeHost() {
  if (nativePort) return;
  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST);
  } catch (e) {
    hostState.connected = false;
    hostState.lastError = e.message || String(e);
    scheduleReconnect();
    return;
  }
  hostState.connected = true;
  hostState.lastError = null;
  hostState.connectedAt = Date.now();
  nativePort.onDisconnect.addListener(() => {
    nativePort = null;
    hostState.connected = false;
    hostState.hostVersion = null;
    hostState.lastError = chrome.runtime.lastError ? chrome.runtime.lastError.message : "native host disconnected";
    scheduleReconnect();
  });
  nativePort.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.kind === "cmd") {
      const hostTimeout = Number(msg.timeout_ms);
      // reply a bit before the host gives up, so it gets a real error instead of a timeout
      const timeoutMs = Number.isFinite(hostTimeout) && hostTimeout > 2000 ? hostTimeout - 1000 : CMD_TIMEOUT_API_MS;
      runApiCommand(msg.action, msg.params, timeoutMs)
        .then((data) => postToHost({ kind: "cmd_result", id: msg.id, ok: true, data }))
        .catch((e) => postToHost({ kind: "cmd_result", id: msg.id, ok: false, error: errMsg(e) }));
    } else if (msg.kind === "ping") {
      postToHost({ kind: "pong" });
    } else if (msg.kind === "host_hello") {
      hostState.hostVersion = msg.version || null;
    }
  });
  postToHost({ kind: "hello", ext: "agent-bridge", version: chrome.runtime.getManifest().version, id: chrome.runtime.id, browser: browserBrand() });
}

function postToHost(obj) {
  try {
    if (nativePort) nativePort.postMessage(obj);
  } catch {
    /* port closed */
  }
}

let reconnectTimer = null;
function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectNativeHost();
  }, 3000);
}

connectNativeHost();

setInterval(() => {
  if (nativePort) postToHost({ kind: "ping", t: Date.now() });
  else connectNativeHost();
}, PING_INTERVAL_MS);

chrome.alarms.create("ab-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "ab-keepalive" && !nativePort) connectNativeHost();
});

/* ---------------- side panel message router ---------------- */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;
  if (msg.type === "EXEC") {
    const windowId = Number.isInteger(msg.windowId) ? msg.windowId : null;
    const ctx = {
      source: "panel",
      session: windowId !== null ? `panel-${windowId}` : "panel",
      windowId,
      timeoutMs: CMD_TIMEOUT_PANEL_MS,
    };
    executeCommand(msg.action, msg.params, ctx)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((e) => sendResponse({ ok: false, error: errMsg(e) }));
    return true;
  }
  if (msg.type === "HOST_STATUS") {
    sendResponse({
      ok: true,
      connected: hostState.connected,
      hostVersion: hostState.hostVersion,
      lastError: hostState.lastError,
      uptimeMs: hostState.connected ? Date.now() - hostState.connectedAt : 0,
    });
    return true;
  }
  return false;
});

chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
