// E2E suite 1 — awake mode, screenshots, dialogs.
// Real Chrome (throwaway profile), extension driven through its service worker,
// results cross-checked through a second, independent CDP client.
//   node test/e2e_core.mjs [group ...]     groups: awake shots dialogs
import { startBrowser, startFixtureServer, makeChecker, sleep } from "./lib/harness.mjs";
import { registerPages } from "./lib/pages.mjs";
import { decodePng, near } from "./lib/png.mjs";

const { check, summary } = makeChecker("e2e core");
const only = process.argv.slice(2);
const want = (g) => !only.length || only.includes(g);
const srv = await startFixtureServer();
registerPages(srv);
srv.html("/green", `<!doctype html><title>GREEN</title><body style="margin:0;background:rgb(20,200,60)"><div id="box" style="position:absolute;left:100px;top:80px;width:240px;height:120px;background:rgb(200,30,30)"></div><div style="height:2400px"></div></body>`);
srv.html("/blue", `<!doctype html><title>BLUE</title><body style="margin:0;background:rgb(30,60,220)"><p style="color:#fff">blue</p></body>`);

const h = await startBrowser({});
const api = h.api;
const val = async (action, params) => {
  const r = await api(action, params);
  if (!r.ok) throw new Error(`${action} failed: ${r.error}`);
  return r.data;
};
const ev = async (code, extra = {}) => (await val("eval_js", { code, ...extra })).result;
const sw = (body) => h.swEval(`(async () => { ${body} })()`);
const timed = async (fn) => {
  const t0 = Date.now();
  const r = await fn();
  return [r, Date.now() - t0];
};
const group = async (name, fn) => {
  if (!want(name)) return;
  console.log(`\n--- ${name}`);
  try {
    await fn();
  } catch (e) {
    check(`${name}: no exception`, false, String(e && e.stack ? e.stack : e));
  }
};

try {
  const userTab = (await val("list_tabs")).find((t) => t.url === "about:blank");

  await group("awake", async () => {
    const S1 = { session: "aw1" };
    const S2 = { session: "aw2" };
    const a = await val("new_tab", { ...S1, url: srv.url("/raf?a") });
    const b = await val("new_tab", { ...S2, url: srv.url("/raf?b") }); // now A is a background tab in the agent window
    check("two sessions share one agent window", a.windowId === b.windowId && a.windowId !== userTab.windowId, [a.windowId, b.windowId, userTab.windowId]);
    const win = await sw(`const w = await chrome.windows.get(${a.windowId}); return [w.width, w.height, w.state];`);
    check("agent window created with the configured size", win[0] === 1280 && win[1] === 900, win);
    const activeBefore = await sw(`return (await chrome.tabs.query({ active: true, windowId: ${a.windowId} }))[0].id`);
    check("session B's tab is the active one", activeBefore === b.tabId);

    // independent client: what does the page itself say?
    const pg = await h.page("/raf?a");
    const r1 = await ev("document.visibilityState + '/' + document.hasFocus()", { ...S1 });
    check("background tab reports visible + focused during a command", r1 === "visible/true", r1);
    const raf1 = await pg.eval("window.raf");
    await sleep(500);
    const raf2 = await pg.eval("window.raf");
    check("requestAnimationFrame runs in the background tab", raf2 - raf1 > 10, raf2 - raf1);

    const c = await val("click_xy", { ...S1, x: 100, y: 100 });
    check("click_xy reaches the background tab", (await pg.eval("window.clicks")) === 1, c);
    check("click_xy reports what it hit", c.hit && c.hit.tag === "button", c);
    check("click_xy did not switch tabs", !c.activated && !c.warning, c);
    const mv = await timed(() => val("mouse_move", { ...S1, x: 120, y: 105 }));
    check("mouse_move is fast (no 5 s frame wait)", mv[1] < 1500 && (await pg.eval("window.moves")) >= 1, mv[1]);
    await val("type_text", { ...S1, target: "css=#i", text: "halo latar" });
    check("type_text reaches the background tab", (await pg.eval("document.getElementById('i').value")) === "halo latar");
    await val("press_key", { ...S1, key: "Control+A" });
    await val("type_text", { ...S1, text: "ganti" });
    check("Control+A then typing replaces the text", (await pg.eval("document.getElementById('i').value")) === "ganti");
    const activeAfter = await sw(`return (await chrome.tabs.query({ active: true, windowId: ${a.windowId} }))[0].id`);
    check("the agent window's active tab was never changed", activeAfter === b.tabId, [activeAfter, b.tabId]);
    const userActive = await sw(`return (await chrome.tabs.query({ active: true, windowId: ${userTab.windowId} }))[0].id`);
    check("the user's tab stayed active in its window", userActive === userTab.tabId);

    // minimized window
    await h.setWindow(await h.windowOf(pg.targetId), { windowState: "minimized" });
    await sleep(900);
    const clicksBefore = await pg.eval("window.clicks");
    await val("click", { ...S1, target: "css=#b", mode: "real" });
    check("real click works in a minimized window", (await pg.eval("window.clicks")) === clicksBefore + 1);
    const info = await val("page_info", { ...S1 });
    check("page_info: minimized window, page still visible", info.window.state === "minimized" && info.page.visibility === "visible" && info.debugger.awake, info);
    const shot = await timed(() => val("screenshot", { ...S1, returnBase64: true }));
    check("screenshot in a minimized window is quick", shot[0].base64.length > 2000 && shot[1] < 3000, { ms: shot[1], mode: shot[0].mode });

    // lazily rendered page, loaded while minimized
    await val("navigate", { ...S1, url: srv.url("/lazy") });
    const w = await api("wait_for", { ...S1, js: "window.done === true", timeoutMs: 8000 });
    check("rAF-driven page finishes rendering while minimized", w.ok, w);
    const rows = await ev("document.querySelectorAll('.row').length", { ...S1 });
    check("all lazily rendered rows exist", rows === 40, rows);
    await h.setWindow(await h.windowOf(pg.targetId), { windowState: "normal" });

    // idle detach + keep_awake
    await val("set_config", { idleDetachMs: 3000 });
    await val("navigate", { ...S1, url: srv.url("/raf?idle") });
    const pg2 = await h.page("/raf?idle");
    await sleep(4300);
    const attached = await sw(`return dbgTabs.has(${a.tabId})`);
    check("debugger detaches after the idle time", attached === false, attached);
    check("page is hidden again once detached (background tab)", (await pg2.eval("document.visibilityState")) === "hidden");
    const ka = await val("keep_awake", { ...S1, seconds: 8 });
    await sleep(4500);
    check("keep_awake holds the attachment past the idle time", (await sw(`return dbgTabs.has(${a.tabId})`)) === true && (await pg2.eval("document.visibilityState")) === "visible", ka);
    await val("keep_awake", { ...S1, seconds: 0 });
    await sleep(4300);
    check("keep_awake 0 lets it go idle again", (await sw(`return dbgTabs.has(${a.tabId})`)) === false);
    await val("set_config", { idleDetachMs: 45000 });

    // awake off = pre-0.3 behaviour
    await val("set_config", { awake: false });
    await sleep(300);
    const snap = await val("snapshot", { ...S1 });
    check("awake off: snapshot works without the debugger", snap.outline.includes("ELEMENTS") && (await sw(`return dbgTabs.has(${a.tabId})`)) === false);
    const legacy = await val("click_xy", { ...S1, x: 100, y: 100 });
    const activeLegacy = await sw(`return (await chrome.tabs.query({ active: true, windowId: ${a.windowId} }))[0].id`);
    check("awake off: click_xy activates the tab in the agent window (old behaviour)", legacy.activated === true && activeLegacy === a.tabId, legacy);
    check("awake off: the click arrived", (await pg2.eval("window.clicks")) === 1);
    await val("set_config", { awake: true });
    await val("close_session", { ...S1 });
    await val("close_session", { ...S2 });
  });

  await group("shots", async () => {
    const S = { session: "shots" };
    const T = { session: "shots2" };
    const g = await val("new_tab", { ...S, url: srv.url("/green") });
    await val("new_tab", { ...T, url: srv.url("/blue") }); // green is now a background tab
    const GREEN = [20, 200, 60];
    let okCount = 0;
    let worst = 0;
    let wrong = null;
    for (let i = 0; i < 6; i++) {
      const [r, ms] = await timed(() => api("screenshot", { ...S, returnBase64: true }));
      worst = Math.max(worst, ms);
      if (r.ok) {
        const png = decodePng(r.data.base64);
        if (near(png.pixel(10, 10), GREEN) && near(png.pixel(200, 140), [200, 30, 30])) okCount++;
        else wrong = { size: [png.width, png.height], p: png.pixel(10, 10), mode: r.data.mode };
      } else wrong = r.error;
    }
    check("6 screenshots of a static background tab: all correct", okCount === 6, wrong);
    check("no screenshot took longer than 3 s", worst < 3000, worst);
    const one = await val("screenshot", { ...S, returnBase64: true });
    check("screenshot mode is screencast", one.mode === "screencast" && one.format === "png", one.mode);
    const jpg = await val("screenshot", { ...S, returnBase64: true, format: "jpeg", quality: 70 });
    check("jpeg screenshot", jpg.format === "jpeg" && jpg.base64.startsWith("/9j/"), jpg.base64.slice(0, 8));
    const vp = await ev("[innerWidth, innerHeight]", { ...S });
    const full = await api("screenshot", { ...S, returnBase64: true, fullPage: true });
    if (full.ok && full.data.mode === "fullPage") {
      const png = decodePng(full.data.base64);
      check("fullPage screenshot is taller than the viewport", png.height > vp[1] + 500 && near(png.pixel(10, png.height - 20), GREEN), [png.width, png.height, vp]);
    } else check("fullPage screenshot", false, full);
    const el = await api("screenshot", { ...S, returnBase64: true, target: "css=#box" });
    if (el.ok && el.data.mode === "clip") {
      const png = decodePng(el.data.base64);
      check("element screenshot has the element's size and colour", Math.abs(png.width - 240) <= 2 && Math.abs(png.height - 120) <= 2 && near(png.pixel(100, 60), [200, 30, 30]), [png.width, png.height]);
    } else check("element screenshot", false, el);
    // awake off: legacy ladder still gives the right tab
    await val("set_config", { awake: false });
    await sleep(300);
    const old = await api("screenshot", { ...S, returnBase64: true });
    check("awake off: screenshot of a background tab still works", old.ok && near(decodePng(old.data.base64).pixel(10, 10), GREEN), old.ok ? old.data.mode : old);
    await val("set_config", { awake: true });
    const saved = await api("screenshot", { ...S, filename: "ab-e2e-shot" });
    check("screenshot to file (no host: downloads path)", saved.ok && saved.data.saved && /ab-e2e-shot\.png$/.test(saved.data.path), saved);
    await val("close_session", { ...S });
    await val("close_session", { ...T });
    void g;
  });

  await group("dialogs", async () => {
    const S = { session: "dlg" };
    const t = await val("new_tab", { ...S, url: srv.url("/dialog") });
    const pg = await h.page("/dialog");

    const [c1, ms1] = await timed(() => api("click", { ...S, target: "css=#confirm" }));
    check("click that opens confirm() returns at once with the dialog", c1.ok && c1.data.blocked && c1.data.dialog.type === "confirm" && c1.data.dialog.message === "Hapus item ini?" && ms1 < 3000, { c1, ms1 });
    const [r1, ms2] = await timed(() => api("read_text", { ...S }));
    check("next command fails fast naming the dialog", !r1.ok && /blocked by a JavaScript confirm dialog: "Hapus item ini\?"/.test(r1.error) && ms2 < 1500, { r1, ms2 });
    const shot = await api("screenshot", { ...S, returnBase64: true });
    check("screenshot still works while a dialog is open", shot.ok && shot.data.base64.length > 1000, shot.ok ? shot.data.mode : shot);
    const hd = await val("handle_dialog", { ...S, accept: true });
    check("handle_dialog reports type and message", hd.handled && hd.type === "confirm" && hd.message === "Hapus item ini?", hd);
    await sleep(200);
    check("confirm() returned true to the page", (await pg.eval("window.answer")) === true);
    check("page usable after the dialog", (await val("read_text", { ...S })).text.includes("dialog page"));

    const none = await api("handle_dialog", { ...S });
    check("handle_dialog without a dialog: error as before", !none.ok && /^No dialog handled: .*No dialog is showing/.test(none.error), none);

    // arm: answer the next dialog automatically
    const arm = await val("handle_dialog", { ...S, accept: true, arm: true });
    await pg.eval("window.answer = null");
    const c2 = await val("click", { ...S, target: "css=#confirm" });
    check("armed: the click completes and the dialog was accepted", arm.armed && !c2.blocked && c2.dialogsHandled && c2.dialogsHandled[0].accepted === true && (await pg.eval("window.answer")) === true, { arm, c2 });

    // prompt with text
    const c3 = await val("click", { ...S, target: "css=#prompt" });
    await val("handle_dialog", { ...S, accept: true, promptText: "Dana" });
    await sleep(200);
    check("prompt answered with promptText", c3.blocked && c3.dialog.type === "prompt" && c3.dialog.defaultPrompt === "default" && (await pg.eval("window.answer")) === "Dana", c3);

    // dialog opened by a timer after the command returned
    const c4 = await val("click", { ...S, target: "css=#later" });
    await sleep(700);
    const r4 = await api("eval_js", { ...S, code: "1" });
    check("dialog from a timer: command returned, next one is told", !c4.blocked && !r4.ok && /blocked by a JavaScript confirm dialog/.test(r4.error), { c4, r4 });
    await val("handle_dialog", { ...S, accept: false });
    await sleep(200);
    check("dismiss returns false to the page", (await pg.eval("window.answer")) === false);

    // eval that blocks on a dialog
    const [e5, ms5] = await timed(() => api("eval_js", { ...S, code: "confirm('dari eval')" }));
    check("eval_js blocked by its own confirm() returns at once", e5.ok && e5.data.blocked && e5.data.dialog.message === "dari eval" && ms5 < 3000, { e5, ms5 });
    await val("handle_dialog", { ...S, accept: true });

    // autoDialog config
    await val("set_config", { autoDialog: "dismiss" });
    await pg.eval("window.answer = null");
    const c6 = await val("click", { ...S, target: "css=#confirm" });
    check("autoDialog dismiss answers without blocking", !c6.blocked && (await pg.eval("window.answer")) === false && c6.dialogsHandled[0].by === "autoDialog", c6);
    await val("set_config", { autoDialog: "off" });

    // alert while the page loads
    const [n7, ms7] = await timed(() => api("navigate", { ...S, url: srv.url("/alert-on-load") }));
    check("navigate to a page that alerts on load returns with the dialog", n7.ok && n7.data.blocked && n7.data.dialog.type === "alert" && ms7 < 6000, { n7, ms7 });
    check("...and still carries the fields callers read (tabId, url, title, groupId)", n7.ok && n7.data.tabId === t.tabId && typeof n7.data.title === "string" && n7.data.groupId > -1 && /alert-on-load/.test(n7.data.url), n7);
    await val("handle_dialog", { ...S });
    check("page readable after accepting the load alert", (await val("read_text", { ...S })).text.includes("loads then alerts"));

    // beforeunload: navigate away and close
    await val("navigate", { ...S, url: srv.url("/unload?1") });
    await val("click_xy", { ...S, x: 60, y: 40 }); // user activation, so Chrome really asks "Leave site?"
    const [n8, ms8] = await timed(() => api("navigate", { ...S, url: srv.url("/a") }));
    check("navigate away from a page with unsaved changes", n8.ok && /\/a$/.test(n8.data.url) && ms8 < 6000, { n8, ms8 });
    await val("navigate", { ...S, url: srv.url("/unload?2") });
    await val("click_xy", { ...S, x: 60, y: 40 });
    const [c9, ms9] = await timed(() => api("close_tab", { tabId: t.tabId }));
    const gone = await sw(`return await chrome.tabs.get(${t.tabId}).then(() => false, () => true)`);
    check("close_tab closes a page with a beforeunload prompt", c9.ok && gone && ms9 < 6000, { c9, ms9 });

    // same thing when the debugger was NOT attached beforehand (idle tab)
    const t2 = await val("new_tab", { ...S, url: srv.url("/unload?3") });
    await val("click_xy", { ...S, x: 60, y: 40 });
    await sw(`await dbgDetachNow(${t2.tabId})`);
    const [c10, ms10] = await timed(() => api("close_tab", { tabId: t2.tabId }));
    check("close_tab on an idle (detached) tab with beforeunload", c10.ok && ms10 < 6000 && (await sw(`return await chrome.tabs.get(${t2.tabId}).then(() => false, () => true)`)), { c10, ms10 });
  });
} catch (e) {
  check("no harness exception", false, String(e && e.stack ? e.stack : e));
} finally {
  await h.close();
  await srv.close();
}
process.exit(summary() ? 0 : 1);
