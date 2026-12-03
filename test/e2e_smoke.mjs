// Smoke test: does the extension load and do the basic commands work?
// Real Chrome, throwaway profile, extension driven through its service worker.
import { startBrowser, startFixtureServer, makeChecker, sleep, EXT_VERSION } from "./lib/harness.mjs";
import { registerPages } from "./lib/pages.mjs";

const { check, summary } = makeChecker("smoke");
const srv = await startFixtureServer();
registerPages(srv);
const h = await startBrowser({});
try {
  check("service worker exposes executeCommand", (await h.swEval("typeof executeCommand")) === "function");
  const st = await h.api("status");
  check("status", st.ok && st.data.extension.version === EXT_VERSION, st);

  const nt = await h.api("new_tab", { url: srv.url("/raf") });
  check("new_tab", nt.ok && nt.data.tabId > 0 && nt.data.groupId > -1, nt);
  const tab = nt.ok ? nt.data.tabId : null;

  const snap = await h.api("snapshot");
  check("snapshot", snap.ok && /ELEMENTS \(\d+\):/.test(snap.data.outline) && snap.data.outline.includes('button "count"'), snap.ok ? snap.data.outline : snap);

  const rd = await h.api("read_text");
  check("read_text", rd.ok && rd.data.text.includes("raf page"), rd);

  const ev = await h.api("eval_js", { code: "document.title" });
  check("eval_js", ev.ok && ev.data.result === "RAF", ev);

  const cl = await h.api("click", { target: "css=#b" });
  const clicks = await h.api("eval_js", { code: "window.clicks" });
  check("click (dom)", cl.ok && clicks.data.result === 1, [cl, clicks]);

  const info = await h.api("page_info");
  check("page_info awake + visible", info.ok && info.data.debugger.awake && info.data.page.visibility === "visible", info);

  const shot = await h.api("screenshot", { returnBase64: true });
  check("screenshot", shot.ok && shot.data.base64.length > 2000, shot.ok ? { mode: shot.data.mode, len: shot.data.base64.length } : shot);

  const key = await h.api("press_key", { key: "Control+A" });
  check("press_key combo", key.ok && key.data.sent, key);

  const cx = await h.api("close_tab", { tabId: tab });
  check("close_tab", cx.ok && cx.data.closed, cx);

  // side panel page: loads without errors, talks to the worker, settings reach the bridge config
  const errors = [];
  const { targetId } = await h.B.send("Target.createTarget", { url: `chrome-extension://${h.extId}/sidepanel.html` });
  const sp = await h.B.attach(targetId);
  sp.on((m) => {
    if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.text + " " + (m.params.exceptionDetails.exception?.description || ""));
  });
  await sp.send("Runtime.enable");
  await sleep(1200);
  const ui = await sp.eval("[document.getElementById('inAwake').value, document.getElementById('inWindowMode').value, typeof TOOLS, TOOLS.map(t => t.name).join(',')]");
  check("side panel loads with the awake setting and the new tools", ui[0] === "on" && ui[1] === "separate" && ui[2] === "object" && /wait_for/.test(ui[3]) && /find/.test(ui[3]) && /hover/.test(ui[3]), ui);
  const ex = await sp.eval("chrome.runtime.sendMessage({ type: 'EXEC', action: 'get_config', params: {} })");
  check("side panel can run a command through the worker", ex && ex.ok && ex.data.awake === true, ex);
  await sp.eval("(() => { const s = document.getElementById('inAwake'); s.value = 'off'; s.dispatchEvent(new Event('change')); return 1; })()");
  await sleep(500);
  const off = await h.api("get_config");
  check("the awake setting in the side panel reaches the bridge config", off.ok && off.data.awake === false, off);
  await sp.eval("(() => { const s = document.getElementById('inAwake'); s.value = 'on'; s.dispatchEvent(new Event('change')); return 1; })()");
  await sleep(500);
  check("...and back on", (await h.api("get_config")).data.awake === true);
  const hs = await sp.eval("chrome.runtime.sendMessage({ type: 'HOST_STATUS' })");
  check("side panel host status message", hs && hs.ok === true && hs.connected === false, hs);
  check("side panel raised no script errors", errors.length === 0, errors);
} catch (e) {
  check("no harness exception", false, String(e && e.stack ? e.stack : e));
} finally {
  await h.close();
  await srv.close();
}
process.exit(summary() ? 0 : 1);
