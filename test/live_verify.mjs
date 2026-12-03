// Live verification of Agent Bridge 0.3 in the user's REAL browser, through the
// installed host on 127.0.0.1:8765. Uses its own sessions (abv3a / abv3b), only
// local fixture pages, closes everything it opens, and never touches the user's
// own tabs or the state of the agent window.
//   node test/live_verify.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFixtureServer, makeChecker, sleep, EXT_VERSION, HOST_VERSION } from "./lib/harness.mjs";
import { registerPages } from "./lib/pages.mjs";
import { decodePng, near } from "./lib/png.mjs";

const PORT = Number(process.env.AGENT_BRIDGE_PORT || 8765);
const TOKEN = fs.readFileSync(path.join(process.env.LOCALAPPDATA, "AgentBridge", "token.txt"), "utf8").trim();
const { check, summary } = makeChecker("live verify");
const srv = await startFixtureServer();
registerPages(srv);
srv.html("/green", `<!doctype html><title>GREEN</title><body style="margin:0;background:rgb(20,200,60)"><div id="box" style="position:absolute;left:100px;top:80px;width:240px;height:120px;background:rgb(200,30,30)"></div></body>`);
srv.html(
  "/login",
  `<!doctype html><title>LOGIN</title><body style="font:16px sans-serif;padding:30px"><h1>Masuk (halaman uji lokal)</h1>
   <form onsubmit="event.preventDefault()"><p><input id="user" type="email" name="username" autocomplete="username" placeholder="email"></p>
   <p><input id="pass" type="password" name="password" autocomplete="current-password" placeholder="sandi"></p><p><button id="go" type="button" onclick="window.goClicks=(window.goClicks||0)+1">Masuk</button></p></form></body>`
);

const status = async () => (await fetch(`http://127.0.0.1:${PORT}/status`)).json();
const api = async (action, params = {}, timeout) => {
  const body = { action, params };
  if (timeout) body.timeout = timeout;
  const r = await fetch(`http://127.0.0.1:${PORT}/cmd`, { method: "POST", headers: { "Content-Type": "application/json", "X-Bridge-Token": TOKEN }, body: JSON.stringify(body), signal: AbortSignal.timeout(((timeout || 30) + 25) * 1000) });
  return r.json();
};
const A = { session: "abv3a" };
const B = { session: "abv3b" };
const a = (action, p = {}) => api(action, { ...A, ...p });
const val = async (action, p = {}) => {
  const r = await a(action, p);
  if (!r.ok) throw new Error(`${action} failed: ${r.error}`);
  return r.data;
};
const ev = async (code) => (await val("eval_js", { code })).result;
const timed = async (fn) => {
  const t0 = Date.now();
  const r = await fn();
  return [r, Date.now() - t0];
};

try {
  const st = await status();
  check(`live bridge: extension ${EXT_VERSION} + host ${HOST_VERSION} connected`, st.connected && st.extension.version === EXT_VERSION && st.host.version === HOST_VERSION, st);
  check("live bridge is served by Chrome", st.browser === "chrome", st.browser);

  const tabs0 = (await api("list_tabs")).data;
  const userActive = tabs0.filter((t) => t.active && !t.agentSession).map((t) => `${t.windowId}:${t.tabId}`);
  const agentActive0 = tabs0.filter((t) => t.active && t.agentSession).map((t) => `${t.windowId}:${t.tabId}`);

  // agent windows = windows holding ONLY agent tabs (the extension's own rule: a
  // window with any tab of the user's is the user's, and new sessions stay out of it)
  const byWin = new Map();
  for (const t of tabs0) byWin.set(t.windowId, [...(byWin.get(t.windowId) || []), t]);
  const agentWins = new Set([...byWin].filter(([, ts]) => ts.every((t) => t.agentSession)).map(([w]) => w));
  const ta = await val("new_tab", { url: srv.url("/raf"), background: true });
  // no agent window was open, so that call had to open one on the user's screen:
  // get it out of their way at once (a minimized agent window works all the same)
  if (!agentWins.size) await a("window", { state: "minimized" });
  const tb = (await api("new_tab", { ...B, url: srv.url("/static"), background: true })).data;
  check("new tabs joined their session groups", ta.groupId > -1 && tb.groupId > -1 && ta.session === "abv3a", [ta, tb]);
  const mine = (await api("list_tabs")).data.find((t) => t.tabId === ta.tabId);
  if (agentWins.size) {
    check("new sessions joined the agent window that was already open", agentWins.has(ta.windowId) && agentWins.has(tb.windowId), { ta: ta.windowId, tb: tb.windowId, agentWins: [...agentWins] });
    check("our tab is a background tab (opened with background:true)", mine && mine.active === false, mine);
  } else {
    console.log("      (no agent window was open: this run opened one and minimized it; its first tab is that window's visible tab)");
  }

  // awake: a background tab renders and takes real input, nothing is activated
  check("background tab reports visible + focused", (await ev("document.visibilityState + '/' + document.hasFocus()")) === "visible/true");
  const r1 = await ev("window.raf");
  await sleep(600);
  const r2 = await ev("window.raf");
  check("requestAnimationFrame runs in the background tab", r2 - r1 > 10, r2 - r1);
  const c = await val("click_xy", { x: 100, y: 100 });
  check("click_xy reaches it without switching tabs", (await ev("window.clicks")) === 1 && !c.activated && c.hit && c.hit.tag === "button", c);
  await val("type_text", { target: "css=#i", text: "halo" });
  await val("press_key", { key: "Control+A" });
  await val("type_text", { text: "ganti" });
  check("typing + Control+A in the background tab", (await ev("document.getElementById('i').value")) === "ganti");
  const still = (await api("list_tabs")).data.find((t) => t.tabId === ta.tabId);
  check("input did not change which tab is showing", still.active === mine.active, { before: mine.active, after: still.active });

  // screenshots of a static background tab
  await val("navigate", { url: srv.url("/green") });
  let good = 0;
  let worst = 0;
  const times = [];
  for (let i = 0; i < 4; i++) {
    const [r, ms] = await timed(() => a("screenshot", { returnBase64: true }));
    worst = Math.max(worst, ms);
    times.push(ms);
    if (r.ok && near(decodePng(r.data.base64).pixel(10, 10), [20, 200, 60])) good++;
  }
  // a minimized window renders slowly until the screencast pump runs: allow more there
  const winState = ((await a("page_info")).data || {}).window || {};
  const limit = winState.state === "minimized" ? 8000 : 3000;
  check(`4 screenshots of a static background tab: correct and quick (< ${limit} ms, window ${winState.state})`, good === 4 && worst < limit, { good, times });
  const file = await val("screenshot", { filename: "ab-live-verify" });
  check("screenshot to file is written by the host", file.saved && fs.existsSync(file.file) && file.bytes > 500, file);
  if (file.file) fs.rmSync(file.file, { force: true });

  // dialogs
  await val("navigate", { url: srv.url("/dialog") });
  const [d1, ms1] = await timed(() => a("click", { target: "css=#confirm" }));
  check("confirm() dialog is reported at once", d1.ok && d1.data.blocked && d1.data.dialog.message === "Hapus item ini?" && ms1 < 4000, { d1, ms1 });
  const hd = await val("handle_dialog", { accept: true });
  await sleep(200);
  check("handle_dialog accept returns true to the page", hd.handled && (await ev("window.answer")) === true, hd);

  // beforeunload no longer hangs close_tab
  const tu = await val("new_tab", { url: srv.url("/unload"), background: true });
  await val("click_xy", { x: 60, y: 40, tabId: tu.tabId });
  const [cu, msu] = await timed(() => api("close_tab", { tabId: tu.tabId }));
  check("close_tab on a page with unsaved changes", cu.ok && msu < 7000, { cu, msu });

  // forms
  await val("navigate", { url: srv.url("/form") });
  const f = await val("fill", { target: "css=#name", value: "Dana" });
  check("fill types like a user (the page's model sees it)", f.mode === "typed" && (await ev("window.model.name")) === "Dana", f);
  const sn = await val("snapshot");
  check("snapshot hides password values", !sn.outline.includes("s3cret-value") && /value=<hidden:12>/.test(sn.outline));
  const k = await val("press_key", { keys: ["Control+A", "Backspace"] });
  check("key combinations", k.count === 2 && (await ev("document.getElementById('name').value")) === "", k);

  // waiting + real click
  await val("navigate", { url: srv.url("/slow") });
  const w = await a("wait_for", { text: "Selesai dimuat", timeoutMs: 8000 });
  check("wait_for", w.ok && w.data.waitedMs < 5000, w);
  await val("navigate", { url: srv.url("/click") });
  const cr = await val("click", { target: "css=#far", mode: "real" });
  check("click mode real scrolls and hits", cr.mode === "real" && (await ev("window.events.map(e => e.id + ':' + e.trusted).join()")) === "far:true", cr);
  const bt = await val("batch", { steps: [{ action: "navigate", params: { url: srv.url("/a") } }, { action: "eval_js", params: { code: "document.title" } }] });
  check("batch", bt.completed === 2 && bt.results[1].data.result === "PAGE-A", bt);

  // upload with a Git-Bash style path
  const up = path.join(os.tmpdir(), `ab-live-${Date.now()}.txt`);
  fs.writeFileSync(up, "isi uji");
  await val("navigate", { url: srv.url("/upload") });
  const msys = "/" + up[0].toLowerCase() + up.slice(2).replaceAll("\\", "/");
  const u = await a("upload_file", { path: msys, target: "css=#one" });
  check("upload accepts /c/dir/file and delivers the real file", u.ok && u.data.files[0].size === 7, u);
  const um = await a("upload_file", { path: up + ".tidak-ada", target: "css=#one" });
  check("upload of a missing file is an error (was: silent 0-byte file)", !um.ok && /file not found/.test(um.error), um);
  fs.rmSync(up, { force: true });

  // a login form in the real profile (password manager present)
  await val("navigate", { url: srv.url("/login") });
  await sleep(1200);
  const l1 = await a("fill", { target: "css=#user", value: "uji@contoh.id" });
  const l2 = await a("fill", { target: "css=#pass", value: "bukan-sandi-asli" });
  await sleep(500);
  const e1 = await a("eval_js", { code: "[document.getElementById('user').value, document.getElementById('pass').value.length]" });
  check("login form with the user's password manager installed: fill + eval work", l1.ok && l2.ok && e1.ok && e1.data.result[0] === "uji@contoh.id" && e1.data.result[1] === 16, { l1, l2, e1 });
  const lc = await a("click", { target: "css=#go", mode: "real" });
  const e2 = await a("eval_js", { code: "window.goClicks" });
  check("...and a real click + eval afterwards", lc.ok && e2.ok && e2.data.result === 1, { lc, e2 });
  console.log(`      login fill modes: user=${l1.ok ? l1.data.mode : "ERR"} pass=${l2.ok ? l2.data.mode : "ERR"}${l1.ok && l1.data.fallback ? " (fallback: " + String(l1.data.fallback).slice(0, 90) + ")" : ""}`);

  // clean up and check nothing of the user's was touched
  const ca = await a("close_session");
  const cb = await api("close_session", B);
  check("sessions closed", ca.ok && cb.ok && ca.data.closed >= 1, [ca, cb]);
  const tabs1 = (await api("list_tabs")).data;
  const userActive1 = tabs1.filter((t) => t.active && !t.agentSession).map((t) => `${t.windowId}:${t.tabId}`);
  check("the user's active tabs are exactly as before", JSON.stringify(userActive1.sort()) === JSON.stringify(userActive.sort()), [userActive, userActive1]);
  // Other bots keep working during the run (they may open tabs or even the agent
  // window itself), so only tabs that were active before AND still exist count.
  const agentActive1 = tabs1.filter((t) => t.active && t.agentSession).map((t) => `${t.windowId}:${t.tabId}`);
  const stillThere = new Set(tabs1.map((t) => `${t.windowId}:${t.tabId}`));
  const lost = agentActive0.filter((x) => stillThere.has(x) && !agentActive1.includes(x));
  check("the agent window's active tab was not changed by this run", lost.length === 0, { before: agentActive0, after: agentActive1, lost });
  check("no test tab left behind", !tabs1.some((t) => t.url.startsWith(srv.url("/"))), tabs1.filter((t) => t.url.startsWith(srv.url("/"))));
} catch (e) {
  check("no exception", false, String(e && e.stack ? e.stack : e));
  await a("close_session").catch(() => {});
  await api("close_session", B).catch(() => {});
} finally {
  await srv.close();
}
process.exit(summary() ? 0 : 1);
