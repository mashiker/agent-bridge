// Agent Bridge — session / tab-group manager.
// Each session (side panel window, HTTP API "api", or a named bot) works in its
// own tab group. state = { sessions: { name: { groupId, windowId, currentTabId } }, agentWindowId }
// It lives in chrome.storage.session (survives service worker restarts). After an
// extension reload that storage is empty, so a session finds its group again by
// title ("Agent API", "Agent · name").

let stateCache = null;
let stateLoading = null;

// Single flight: commands that arrive together right after the worker started
// must share ONE state object. Each used to read its own copy; the later read
// replaced the cache, so the first session's entry and the agent window id were
// lost and two sessions starting in the same moment opened two agent windows.
function loadState() {
  if (stateCache) return Promise.resolve(stateCache);
  if (!stateLoading) {
    stateLoading = chrome.storage.session
      .get(STATE_KEY)
      .then((s) => {
        stateCache = s[STATE_KEY] || { sessions: {}, agentWindowId: null };
        if (!stateCache.sessions) stateCache.sessions = {};
        return stateCache;
      })
      .finally(() => {
        stateLoading = null;
      });
  }
  return stateLoading;
}

async function saveState() {
  if (stateCache) await chrome.storage.session.set({ [STATE_KEY]: stateCache });
}

function ensureSess(state, name) {
  if (!state.sessions[name]) state.sessions[name] = { groupId: null, windowId: null, currentTabId: null };
  return state.sessions[name];
}

const GROUP_COLORS = ["blue", "green", "orange", "pink", "yellow", "red", "grey"];
const BUSY_PREFIX = "⌛ ";
const AGENT_GROUP_TITLE = /^(⌛ )?Agent (API|·)/;

function groupStyle(name) {
  if (name.startsWith("panel")) return { title: "Agent Bridge", color: "cyan" };
  if (name === "api") return { title: "Agent API", color: "purple" };
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return { title: `Agent · ${name}`.slice(0, 30), color: GROUP_COLORS[h % GROUP_COLORS.length] };
}

function plainTitle(title) {
  const t = title || "";
  return t.startsWith(BUSY_PREFIX) ? t.slice(BUSY_PREFIX.length) : t;
}

// The session's tab group, if it still exists. Falls back to a group with the
// session's title (state lost after an extension reload). Panel sessions are per
// window and share one title, so they are never recovered by title.
async function liveGroup(sess, name) {
  if (!chrome.tabGroups) return null;
  if (sess && sess.groupId != null) {
    try {
      return await chrome.tabGroups.get(sess.groupId);
    } catch {
      sess.groupId = null;
    }
  }
  if (!sess || !name || name.startsWith("panel")) return null;
  const { title } = groupStyle(name);
  let groups = [];
  try {
    groups = await chrome.tabGroups.query({});
  } catch {
    return null;
  }
  const claimed = new Set();
  if (stateCache) for (const s of Object.values(stateCache.sessions)) if (s !== sess && s.groupId != null) claimed.add(s.groupId);
  const found = groups.find((g) => plainTitle(g.title) === title && !claimed.has(g.id));
  if (!found) return null;
  sess.groupId = found.id;
  sess.windowId = found.windowId;
  if (stateCache && stateCache.agentWindowId == null && !(await isUserWindow(found.windowId))) stateCache.agentWindowId = found.windowId;
  await saveState();
  return found;
}

async function styleGroup(groupId, name) {
  if (!chrome.tabGroups) return; // permission missing until the extension is reloaded
  const { title, color } = groupStyle(name);
  const busyNow = busy.has(name) && busy.get(name).count > 0;
  await chrome.tabGroups.update(groupId, { title: busyNow ? `${BUSY_PREFIX}${title}` : title, color, collapsed: false }).catch(() => {});
}

async function windowAlive(windowId) {
  if (windowId == null) return false;
  try {
    const w = await chrome.windows.get(windowId);
    return w.type === "normal";
  } catch {
    return false;
  }
}

// A window that holds only agent tab groups is the agents' own; anything else is the user's.
async function isAgentOnlyWindow(windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  if (!tabs.length || !chrome.tabGroups) return false;
  const groupIds = [...new Set(tabs.map((t) => t.groupId))];
  if (groupIds.includes(NONE_GROUP)) return false;
  for (const gid of groupIds) {
    const g = await chrome.tabGroups.get(gid).catch(() => null);
    if (!g || !AGENT_GROUP_TITLE.test(g.title || "")) return false;
  }
  return true;
}

async function isUserWindow(windowId) {
  return !(await isAgentOnlyWindow(windowId).catch(() => false));
}

// Where should a brand-new group for this session live? null => open a new window.
async function targetWindowFor(state, ctx) {
  if (ctx.source === "panel") {
    if (await windowAlive(ctx.windowId)) return ctx.windowId;
    const w = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
    return w ? w.id : null;
  }
  const cfg = await getConfig();
  if (cfg.windowMode === "same") {
    const w = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
    if (w) return w.id;
  }
  if (await windowAlive(state.agentWindowId)) return state.agentWindowId;
  // The remembered window is gone or unknown (the state is lost on an extension
  // reload), but another agent window may be open: a new session joins it instead
  // of putting one more window on the user's screen.
  const open = await findAgentWindow();
  if (open != null) {
    state.agentWindowId = open;
    return open;
  }
  return null;
}

async function findAgentWindow() {
  const wins = await chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
  for (const w of wins) {
    if (await isAgentOnlyWindow(w.id).catch(() => false)) return w.id;
  }
  return null;
}

async function createAgentWindow(url) {
  const cfg = await getConfig();
  const opts = { url, focused: false, type: "normal" };
  if (cfg.windowWidth > 0 && cfg.windowHeight > 0) {
    opts.width = cfg.windowWidth;
    opts.height = cfg.windowHeight;
  }
  let win;
  try {
    win = await chrome.windows.create(opts);
  } catch {
    // e.g. the size does not fit the screen: let the browser choose
    win = await chrome.windows.create({ url, focused: false, type: "normal" });
  }
  if (cfg.windowState === "minimized") await chrome.windows.update(win.id, { state: "minimized" }).catch(() => {});
  return win;
}

// A new tab in an existing window, without raising that window.
// chrome.tabs.create({active: true}) also ACTIVATES the window it adds the tab to
// (the browser "shows" the window, which for a window that is already there means
// activate it: windows.get(...).focused turns true). A bot opening a tab while
// the user worked in another Chrome window could so bring the agent window in
// front of it and take the keyboard. Creating the tab in the background and then
// selecting it only changes the tab strip (measured: focused stays false).
async function openTabQuietly(windowId, url, active = true) {
  const tab = await retryTabEdit(() => chrome.tabs.create({ windowId, url, active: false }));
  if (!active) return tab;
  return retryTabEdit(() => chrome.tabs.update(tab.id, { active: true })).catch(() => tab);
}

// Open a tab inside the session's group (creating group / agent window as needed).
function createAgentTab(ctx, { url = "about:blank", active = true } = {}) {
  return withLock(`session:${ctx.session}`, async () => {
    const state = await loadState();
    const sess = ensureSess(state, ctx.session);
    const group = await liveGroup(sess, ctx.session);
    let tab;
    if (group) {
      tab = await openTabQuietly(group.windowId, url, active);
      await retryTabEdit(() => chrome.tabs.group({ groupId: group.id, tabIds: [tab.id] }));
    } else {
      // one agent window for all sessions: two sessions starting together must not open two
      tab = await withLock("agent-window", async () => {
        const winId = await targetWindowFor(state, ctx);
        if (winId == null) {
          const win = await createAgentWindow(url);
          const first = win.tabs && win.tabs[0];
          if (!first) throw new Error("Failed to create agent window");
          state.agentWindowId = win.id;
          await saveState();
          return first;
        }
        return openTabQuietly(winId, url, active);
      });
      const gid = await retryTabEdit(() => chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } }));
      await styleGroup(gid, ctx.session);
      sess.groupId = gid;
    }
    sess.windowId = tab.windowId;
    sess.currentTabId = tab.id;
    await saveState();
    return tab;
  });
}

// Put an existing tab into the session's group (explicit adoption).
function claimTab(ctx, tabId) {
  return withLock(`session:${ctx.session}`, async () => {
    const state = await loadState();
    const sess = ensureSess(state, ctx.session);
    const tab = await chrome.tabs.get(tabId);
    const group = await liveGroup(sess, ctx.session);
    if (group) {
      if (tab.groupId !== group.id) await retryTabEdit(() => chrome.tabs.group({ groupId: group.id, tabIds: [tab.id] }));
    } else {
      const gid = await retryTabEdit(() => chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } }));
      await styleGroup(gid, ctx.session);
      sess.groupId = gid;
    }
    const fresh = await chrome.tabs.get(tab.id);
    sess.windowId = fresh.windowId;
    sess.currentTabId = fresh.id;
    await saveState();
    return fresh;
  });
}

async function sessionTabs(ctx) {
  const state = await loadState();
  const sess = state.sessions[ctx.session] || (ctx.session.startsWith("panel") ? null : ensureSess(state, ctx.session));
  const group = await liveGroup(sess, ctx.session);
  if (!group) return { sess, group: null, tabs: [] };
  const tabs = await chrome.tabs.query({ groupId: group.id });
  return { sess, group, tabs };
}

async function rememberCurrent(ctx, tab) {
  const state = await loadState();
  const sess = state.sessions[ctx.session];
  if (sess && sess.groupId != null && tab.groupId === sess.groupId && sess.currentTabId !== tab.id) {
    sess.currentTabId = tab.id;
    await saveState();
  }
}

function paramTabId(p) {
  if (p.tabId !== undefined && p.tabId !== null) {
    if (!Number.isInteger(p.tabId) || p.tabId < 0) throw new Error("tabId must be a non-negative integer");
    return p.tabId;
  }
  return null;
}

// Resolve the tab a command acts on.
// - explicit tabId: that tab (any tab in the browser)
// - otherwise: the session's current tab inside its own tab group
// - side panel with no group yet: adopt the active tab of the panel's window
async function resolveTab(p, ctx, { allowMissing = false } = {}) {
  const tabId = paramTabId(p);
  if (tabId !== null) {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw new Error(`Tab ${tabId} not found (closed, or the id is from before a browser restart) — list tabs with list_tabs / tabs_context`);
    }
    await rememberCurrent(ctx, tab);
    return tab;
  }
  const { sess, tabs } = await sessionTabs(ctx);
  if (tabs.length) {
    const tab = tabs.find((t) => t.id === sess.currentTabId) || tabs.find((t) => t.active) || tabs[0];
    await rememberCurrent(ctx, tab);
    return tab;
  }
  if (ctx.source === "panel") {
    const query = (await windowAlive(ctx.windowId)) ? { active: true, windowId: ctx.windowId } : { active: true, lastFocusedWindow: true };
    const [active] = await chrome.tabs.query(query);
    if (active) return claimTab(ctx, active.id);
  }
  if (allowMissing) return null;
  const { title } = groupStyle(ctx.session);
  throw new Error(
    `No agent tab in session "${ctx.session}" yet. Use navigate or new_tab (opens a tab in the "${title}" tab group), ` +
      `claim_tab {tabId} to adopt an existing tab, or pass tabId explicitly.`
  );
}

// Busy indicator on the group title (⌛ while commands run).
const busy = new Map();
function markBusy(name) {
  const b = busy.get(name) || { count: 0, timer: null };
  clearTimeout(b.timer);
  b.timer = null;
  b.count += 1;
  busy.set(name, b);
  if (b.count === 1) refreshGroupTitle(name);
}
function markIdle(name) {
  const b = busy.get(name);
  if (!b) return;
  b.count = Math.max(0, b.count - 1);
  if (b.count === 0) {
    b.timer = setTimeout(() => {
      busy.delete(name);
      refreshGroupTitle(name);
    }, 1500);
  }
}
async function refreshGroupTitle(name) {
  try {
    const state = await loadState();
    const sess = state.sessions[name];
    if (sess && sess.groupId != null) await styleGroup(sess.groupId, name);
  } catch {
    /* group gone */
  }
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  dbgForget(tabId);
  const state = await loadState();
  let dirty = false;
  for (const sess of Object.values(state.sessions)) {
    if (sess.currentTabId === tabId) {
      sess.currentTabId = null;
      dirty = true;
    }
  }
  if (dirty) await saveState();
});

chrome.tabGroups?.onRemoved.addListener(async (group) => {
  const state = await loadState();
  let dirty = false;
  for (const sess of Object.values(state.sessions)) {
    if (sess.groupId === group.id) {
      sess.groupId = null;
      sess.currentTabId = null;
      dirty = true;
    }
  }
  if (dirty) await saveState();
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const state = await loadState();
  if (state.agentWindowId === windowId) {
    state.agentWindowId = null;
    await saveState();
  }
});

async function sessionByGroupMap() {
  const state = await loadState();
  const m = new Map();
  for (const [name, sess] of Object.entries(state.sessions)) if (sess.groupId != null) m.set(sess.groupId, name);
  // groups of sessions this worker has not met yet (after an extension reload)
  if (chrome.tabGroups) {
    const groups = await chrome.tabGroups.query({}).catch(() => []);
    for (const g of groups) {
      if (m.has(g.id)) continue;
      const t = plainTitle(g.title);
      if (t === "Agent API") m.set(g.id, "api");
      else if (t.startsWith("Agent · ")) m.set(g.id, t.slice("Agent · ".length));
    }
  }
  return m;
}

function tabInfo(t, sessionByGroup) {
  return {
    tabId: t.id,
    title: t.title || "",
    url: t.url || t.pendingUrl || "",
    active: t.active,
    windowId: t.windowId,
    groupId: t.groupId,
    agentSession: sessionByGroup.get(t.groupId) || null,
    status: t.status,
    ...(t.discarded ? { discarded: true } : {}),
  };
}
