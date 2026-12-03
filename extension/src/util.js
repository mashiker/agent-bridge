// Agent Bridge — shared helpers and configuration (service worker, classic script).

const NATIVE_HOST = "com.agentbridge.host";
const PING_INTERVAL_MS = 25000;
const CMD_TIMEOUT_API_MS = 28000; // host waits 30s by default
const CMD_TIMEOUT_PANEL_MS = 60000;
const CDP_TIMEOUT_MS = 15000;
const STATE_KEY = "ab_state";
const CONFIG_KEY = "bridgeConfig";
const NONE_GROUP = -1; // chrome.tabGroups.TAB_GROUP_ID_NONE

const CONFIG_DEFAULTS = {
  // "separate": API sessions get their own browser window (user's windows untouched)
  // "same": API session groups are created in the last focused window
  windowMode: "separate",
  // Keep agent tabs "awake": every command attaches the debugger with focus
  // emulation, so the page renders and takes input even as a background tab or
  // in a covered / minimized window. false = pre-0.3 behaviour.
  awake: true,
  // The debugger (and with it the awake state and the infobar) is kept this
  // long after the last command on a tab.
  idleDetachMs: 45000,
  // Size and state of a NEW agent window (0 = let the browser decide).
  windowWidth: 1280,
  windowHeight: 900,
  windowState: "normal", // "normal" | "minimized"
  // JS dialogs (alert/confirm/prompt) that open while the bridge is attached:
  // "off" = keep them open and report them, "accept" / "dismiss" = answer automatically.
  autoDialog: "off",
  // Sign-in pages where the debugger is NOT attached just to keep the tab awake
  // (Google has rejected sign-ins in a debugged tab). Commands that need the
  // debugger (eval, key, type, clickxy) still attach, as before 0.3.
  noAwakeHosts: ["accounts.google.com"],
};

function isNoAwakeUrl(url, cfg) {
  if (!url || typeof url !== "string") return false;
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  const list = (cfg && Array.isArray(cfg.noAwakeHosts) ? cfg.noAwakeHosts : CONFIG_DEFAULTS.noAwakeHosts) || [];
  return list.some((h) => host === h || host.endsWith("." + h));
}

/* ---------------- small utils ---------------- */

function withTimeout(promise, ms, message) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(typeof message === "function" ? message() : message)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

// Serialize async work per key (session lifecycle, debugger attach, input per tab).
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.then(() => fn());
  const tail = run.then(
    () => {},
    () => {}
  );
  locks.set(key, tail);
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}

function clampInt(v, min, max, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function errMsg(e) {
  if (!e) return "unknown error";
  if (typeof e === "string") return e;
  if (e.message) return String(e.message);
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
}

function sanitizeFilename(name) {
  return String(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 120);
}

function sanitizeSession(name, dflt) {
  if (typeof name !== "string") return dflt;
  const s = name.trim().replace(/[^\w.-]/g, "").slice(0, 40);
  return s || dflt;
}

// chrome.tabs / tabGroups calls fail with "Tabs cannot be edited right now (user
// may be dragging a tab)" while the user drags a tab or a tab strip animation
// runs. It clears by itself within a moment, so retry instead of failing.
const TRANSIENT_TAB_ERROR = /cannot be edited right now|user may be dragging/i;
async function retryTabEdit(fn, totalMs = 4000) {
  const t0 = Date.now();
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (!TRANSIENT_TAB_ERROR.test(errMsg(e)) || Date.now() - t0 > totalMs) throw e;
      await sleep(250);
    }
  }
}

/* ---------------- config ---------------- */

let configCache = null;

async function getConfig() {
  if (!configCache) {
    const s = await chrome.storage.local.get(CONFIG_KEY);
    configCache = { ...CONFIG_DEFAULTS, ...(s[CONFIG_KEY] || {}) };
  }
  return configCache;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[CONFIG_KEY]) configCache = null;
});

function validateConfigPatch(patch) {
  const out = {};
  if (patch.windowMode !== undefined) {
    if (!["separate", "same"].includes(patch.windowMode)) throw new Error("windowMode must be 'separate' or 'same'");
    out.windowMode = patch.windowMode;
  }
  if (patch.awake !== undefined) {
    if (typeof patch.awake !== "boolean") throw new Error("awake must be true or false");
    out.awake = patch.awake;
  }
  if (patch.idleDetachMs !== undefined) {
    const n = Number(patch.idleDetachMs);
    if (!Number.isFinite(n) || n < 3000 || n > 600000) throw new Error("idleDetachMs must be between 3000 and 600000");
    out.idleDetachMs = Math.trunc(n);
  }
  for (const k of ["windowWidth", "windowHeight"]) {
    if (patch[k] !== undefined) {
      const n = Number(patch[k]);
      if (!Number.isFinite(n) || (n !== 0 && (n < 400 || n > 8000))) throw new Error(`${k} must be 0 (browser default) or between 400 and 8000`);
      out[k] = Math.trunc(n);
    }
  }
  if (patch.windowState !== undefined) {
    if (!["normal", "minimized"].includes(patch.windowState)) throw new Error("windowState must be 'normal' or 'minimized'");
    out.windowState = patch.windowState;
  }
  if (patch.autoDialog !== undefined) {
    if (!["off", "accept", "dismiss"].includes(patch.autoDialog)) throw new Error("autoDialog must be 'off', 'accept' or 'dismiss'");
    out.autoDialog = patch.autoDialog;
  }
  if (patch.noAwakeHosts !== undefined) {
    const list = typeof patch.noAwakeHosts === "string" ? patch.noAwakeHosts.split(",") : patch.noAwakeHosts;
    if (!Array.isArray(list) || !list.every((h) => typeof h === "string")) throw new Error("noAwakeHosts must be a list of host names");
    out.noAwakeHosts = list.map((h) => h.trim().toLowerCase()).filter(Boolean).slice(0, 50);
  }
  return out;
}

async function setConfig(patch) {
  const clean = validateConfigPatch(patch || {});
  const cfg = { ...(await getConfig()), ...clean };
  await chrome.storage.local.set({ [CONFIG_KEY]: cfg });
  configCache = cfg;
  return cfg;
}

function browserBrand() {
  try {
    const brands = ((navigator.userAgentData && navigator.userAgentData.brands) || []).map((b) => b.brand);
    if (brands.includes("Brave")) return "brave";
    if (brands.includes("Microsoft Edge")) return "edge";
    if (brands.includes("Opera")) return "opera";
    if (brands.includes("Vivaldi")) return "vivaldi";
    if (brands.includes("Google Chrome")) return "chrome";
    if (brands.includes("Chromium")) return "chromium";
  } catch {
    /* ignore */
  }
  return "unknown";
}
