// E2E suite 3 — the whole chain: CLI (bridge.py) -> HTTP -> dev host -> native
// messaging -> extension -> real Chrome. The dev host runs on its own port with
// its own data dir, under the native host name "com.agentbridge.host.e2e"
// (registered in HKCU for the duration of the run), so the live bridge on
// 127.0.0.1:8765 is never involved.
//   node test/e2e_fullstack.mjs
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { startBrowser, startFixtureServer, startHost, unregisterE2eHost, makeChecker, sleep, ROOT, EXT_VERSION, HOST_VERSION } from "./lib/harness.mjs";
import { registerPages } from "./lib/pages.mjs";

const { check, summary } = makeChecker("e2e fullstack");
unregisterE2eHost();
const srv = await startFixtureServer();
registerPages(srv);
const host = startHost({ port: 18765 });
const h = await startBrowser({});
const cli = (args, opts) => host.cli(args, opts);
const j = async (args, opts) => {
  const r = await cli([...args, "--json"], opts);
  try {
    return { ...JSON.parse(r.out), _code: r.code };
  } catch {
    return { ok: false, error: `unparseable CLI output: ${r.out.slice(0, 200)} | ${r.err.slice(0, 200)}`, _code: r.code };
  }
};
const S = ["--session", "cli"];

try {
  const st = await host.waitConnected(30000);
  check("dev host is up and the extension connected to it", st.connected && st.extension.version === EXT_VERSION && st.host.version === HOST_VERSION && st.browser === "chrome", st);
  check("this is the isolated host, not the live one", st.host.pid > 0 && host.port !== 8765);

  const s1 = await cli(["status"]);
  const lines = s1.out.split("\n");
  const extLine = lines.find((l) => l.startsWith("extension : ")) || "";
  const hostLine = lines.find((l) => l.startsWith("host      : ")) || "";
  check(
    "CLI status keeps its lines and adds the browser",
    /^connected : True$/m.test(s1.out) &&
      /^extension : \S+ v\S+$/.test(extLine) &&
      extLine.endsWith(` v${EXT_VERSION}`) &&
      /^host      : v\S+ \(pid \d+, python [\d.]+\)$/.test(hostLine) &&
      hostLine.startsWith(`host      : v${HOST_VERSION} (`) &&
      /^browser   : chrome$/m.test(s1.out),
    s1.out
  );

  const nt = await j([...S, "new-tab", srv.url("/form")]);
  check("new-tab --json", nt.ok && nt.data.tabId > 0 && nt.data.session === "cli", nt);
  const tab = String(nt.data.tabId);

  const sn = await cli([...S, "snapshot"]);
  check("snapshot text output keeps its shape", new RegExp(`^TAB ${tab} — FORM\\nhttp://127\\.0\\.0\\.1:\\d+/form\\n---\\nPAGE: FORM\\n`).test(sn.out) && /\[\d+\] button "Kirim" #send @\d+,\d+/.test(sn.out), sn.out.slice(0, 300));
  const rd = await cli([...S, "read", "--chars", "600"]);
  check("read prints the page text", rd.code === 0 && rd.out.includes("Wrapped field"), rd.out.slice(0, 200));
  const ev = await cli([...S, "eval", "document.title"]);
  check("eval prints the result as JSON", ev.code === 0 && JSON.parse(ev.out).result === "FORM", ev.out);
  const fl = await j([...S, "fill", "css=#name", "Dana"]);
  const ty = await j([...S, "type", " Putri", "css=#name", "--end"]);
  const v1 = await j([...S, "eval", "document.getElementById('name').value"]);
  check("fill + type through the CLI", fl.ok && fl.data.filled && ty.ok && v1.data.result === "Dana Putri", [fl, ty, v1]);
  const ky = await j([...S, "key", "Control+A", "Backspace"]);
  const v2 = await j([...S, "eval", "document.getElementById('name').value"]);
  check("key with several keys", ky.ok && ky.data.count === 2 && v2.data.result === "", [ky, v2]);

  // text from a file / stdin: quotes, line breaks and non-ASCII survive the shell
  const tmpFile = path.join(host.tmp, "isi.txt");
  const body = "Halo, I'm \"Dana\" — tes ✓\nbaris kedua: 100% $HOME `x`";
  fs.writeFileSync(tmpFile, body, "utf8");
  const tf = await j([...S, "type", "css=#notes", "--clear", "--file", tmpFile]);
  const v3 = await j([...S, "eval", "document.getElementById('notes').value"]);
  check("type --file sends the text exactly", tf.ok && v3.data.result === body, [tf, v3.data && v3.data.result]);
  const ts = await j([...S, "type", "css=#notes", "--clear", "--stdin"], { input: "dari stdin\nbaris 2 é" });
  const v4 = await j([...S, "eval", "document.getElementById('notes').value"]);
  check("type --stdin", ts.ok && v4.data.result === "dari stdin\nbaris 2 é", [ts, v4.data && v4.data.result]);
  const codeFile = path.join(host.tmp, "kode.js");
  fs.writeFileSync(codeFile, "const els = document.querySelectorAll('input');\n({ n: els.length, title: `${document.title}` })\n", "utf8");
  const ef = await j([...S, "eval", "--file", codeFile]);
  check("eval --file", ef.ok && ef.data.result.title === "FORM" && ef.data.result.n > 5, ef);

  // clicks, find, hover, wait-for
  const ck = await j([...S, "click", "text=Kirim", "--real"]);
  const sub = await j([...S, "eval", "window.submitted"]);
  check("click --real", ck.ok && ck.data.mode === "real" && sub.data.result === 1, [ck, sub]);
  const fd = await cli([...S, "find", "css=button"]);
  check("find output lists refs and coordinates", /^2 match\(es\)\n\[\d+\] button "Kirim" @\d+,\d+ \d+x\d+/.test(fd.out), fd.out);
  await cli([...S, "navigate", srv.url("/slow")]);
  const wf = await j([...S, "wait-for", "--text", "Selesai dimuat", "--timeout", "10"]);
  check("wait-for --text", wf.ok && wf.data.waitedMs >= 0, wf);
  const wt = await cli([...S, "wait-for", "css=#tidak-ada", "--timeout", "2"]);
  check("wait-for timing out: exit 1 and the reason", wt.code === 1 && /ERROR: wait_for timed out after \d+ms: still waiting for target css=#tidak-ada to be visible/.test(wt.err), wt);
  const wj = await j([...S, "wait-for", "css=#tidak-ada", "--timeout", "2"]);
  check("--json keeps exit code 0 on errors (as before)", wj._code === 0 && wj.ok === false, wj);
  const w2 = await j([...S, "wait", "css=#ready"]);
  check("wait TARGET is wait-for; wait N still sleeps", w2.ok && w2.data.match && JSON.parse((await cli(["wait", "50"])).out).waited_ms === 50, w2);

  // screenshots written by the host
  const sh = await cli([...S, "shot", "uji-cli"]);
  const m = /^saved: (.+uji-cli\.png)\r?$/m.exec(sh.out);
  check("shot prints the saved file, which exists", !!m && fs.existsSync(m[1]) && fs.statSync(m[1]).size > 1000 && m[1].startsWith(host.tmp), sh.out + sh.err);
  const sj = await cli([...S, "shot", "uji-jpg", "--jpeg"]);
  check("shot --jpeg saves a .jpg", /saved: .+uji-jpg\.jpg/.test(sj.out) && fs.readFileSync(/saved: (.+\.jpg)/.exec(sj.out)[1]).subarray(0, 2).toString("hex") === "ffd8", sj.out);
  const sf = await j([...S, "shot", "uji-full", "--full"]);
  check("shot --full", sf.ok && sf.data.saved && sf.data.bytes > 1000, sf);
  const sb = await j([...S, "shot", "--b64"]);
  check("shot --b64 returns base64", sb.ok && sb.data.base64.length > 2000, sb.ok);

  // upload: relative path from the caller's directory, and a missing file
  await cli([...S, "navigate", srv.url("/upload")]);
  const up = await cli([...S, "--json", "upload", "isi.txt", "css=#one"], { cwd: host.tmp });
  const upj = JSON.parse(up.out);
  check("upload with a relative path is resolved against the caller's directory", upj.ok && upj.data.files[0].size === Buffer.byteLength(body), upj);
  const um = await cli([...S, "upload", path.join(host.tmp, "tidak-ada.pdf"), "css=#one"]);
  check("upload of a missing file fails before anything is sent", um.code === 1 && /ERROR: file not found/.test(um.err), um);
  const umj = await j([...S, "upload", path.join(host.tmp, "tidak-ada.pdf"), "css=#one"]);
  check("...and with --json it is an error envelope with exit code 0", umj._code === 0 && umj.ok === false && /file not found/.test(umj.error), umj);
  const u2 = await j([...S, "upload", tmpFile, codeFile, "css=#many"]);
  check("upload several files (last argument is the target)", u2.ok && u2.data.files.length === 2, u2);

  // batch
  const stepsFile = path.join(host.tmp, "steps.json");
  fs.writeFileSync(stepsFile, JSON.stringify([{ action: "navigate", params: { url: srv.url("/a") } }, { action: "eval_js", params: { code: "document.title" } }, { action: "screenshot", params: { filename: "dari-batch" } }]));
  const bt = await j([...S, "batch", stepsFile]);
  check("batch from a file; its screenshot is saved by the host", bt.ok && bt.data.completed === 3 && bt.data.results[1].data.result === "PAGE-A" && fs.existsSync(bt.data.results[2].data.file), bt);

  // misc commands
  const wn = await j([...S, "window", "size", "1100", "760"]);
  check("window size", wn.ok && wn.data.width === 1100 && wn.data.height === 760, wn);
  const se = await cli(["sessions"]);
  check("sessions", /^cli\s+tabs=1 window=\d+ current=\d+/m.test(se.out), se.out);
  const inf = await j([...S, "info"]);
  check("info", inf.ok && inf.data.page.visibility === "visible" && inf.data.debugger.awake === true, inf);
  const cf = await j(["config", "idleDetachMs", "60000"]);
  const cg = await j(["config"]);
  check("config KEY VALUE", cf.ok && cg.data.idleDetachMs === 60000, [cf, cg]);
  await j(["config", "idleDetachMs", "45000"]);
  const lg = await j(["config", "same"]);
  check("config separate|same still works", lg.ok && lg.data.windowMode === "same" && (await j(["config", "separate"])).data.windowMode === "separate", lg);
  const aw = await j([...S, "awake", "120"]);
  check("awake", aw.ok && aw.data.seconds === 120 && (await j([...S, "awake", "off"])).data.seconds === 0, aw);
  const dl = await j([...S, "dialog", "accept", "--arm"]);
  check("dialog --arm", dl.ok && dl.data.armed === true, dl);
  const en = await j(["ensure"]);
  check("ensure reports OK when the bridge is already up", en.ok && en.data.state === "OK", en);
  const pr = await j(["prefer", "chrome"]);
  const st2 = await host.status();
  check("prefer writes the host config; status shows it", pr.ok && JSON.stringify(pr.data.preferBrowser) === '["chrome"]' && JSON.stringify(st2.prefer_browser) === '["chrome"]', [pr, st2]);
  const pn = await j(["prefer", "none"]);
  check("prefer none clears it", pn.ok && pn.data.preferBrowser.length === 0 && !(await host.status()).prefer_browser, pn);
  const sp = await host.cmd("status");
  check("POST /cmd status carries host and extension views", sp.ok && sp.data.host.version === HOST_VERSION && sp.data.bridge.extension.version === EXT_VERSION && sp.data.bridge.browser === "chrome", sp);
  // flags of the argparse days: unique prefixes still work (--js = --json, --sess = --session)
  const ab = await cli(["--sess", "cli", "eval", "document.title", "--js"]);
  let abj = null;
  try {
    abj = JSON.parse(ab.out);
  } catch {
    /* not JSON */
  }
  check("old flag abbreviations still work (--sess, --js)", ab.code === 0 && abj && abj.ok === true && abj.data.result === "PAGE-A", ab.out.slice(0, 200));
  const wx = await j([...S, "wait-for", "--expr", "document.title === 'PAGE-A'", "--timeout", "5"]);
  check("wait-for --expr (JS condition)", wx.ok, wx);
  const sne = await j([...S, "snapshot", "--elements"]);
  check("snapshot --elements --json returns elements as data", sne.ok && Array.isArray(sne.data.elements) && sne.data.elements.length >= 1 && sne.data.elements[0].ref > 0, sne.ok ? sne.data.elements : sne);
  const bad = await cli([...S, "frobnicate"]);
  check("unknown CLI command: exit 1 with the usage", bad.code === 1 && /Unknown command: frobnicate/.test(bad.err), bad.err.slice(0, 120));
  const er = await cli([...S, "click", "css=#nope"]);
  check("command error: ERROR line on stderr, exit 1", er.code === 1 && /^ERROR: Element not found for target: css=#nope/m.test(er.err), er);

  // speed of a CLI round trip
  const t0 = Date.now();
  for (let i = 0; i < 10; i++) await cli([...S, "eval", "1"]);
  const per = (Date.now() - t0) / 10;
  console.log(`      CLI eval round trip: ${per.toFixed(0)} ms average over 10`);
  check("CLI round trip is under 250 ms", per < 250, per);

  // the host process dies: the extension brings a new one up, sessions carry on
  const pid = (await host.status()).host.pid;
  spawnSync("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore" });
  const back = await (async () => {
    for (let i = 0; i < 80; i++) {
      await sleep(500);
      try {
        const s = await host.status();
        if (s.connected && s.host.pid !== pid) return s;
      } catch {
        /* not yet */
      }
    }
    return null;
  })();
  check("after the host is killed the extension starts a new one", !!back, back);
  const again = await j([...S, "eval", "document.title"]);
  check("...and the session's tab is still there", again.ok && again.data.result === "PAGE-A", again);

  // What an extension reload does to the worker: its session store is empty.
  // (A real reload cannot be driven here: an extension loaded through CDP is
  // dropped by chrome.runtime.reload() instead of restarting.)
  const before = await j([...S, "context"]);
  await h.swEval("(async () => { stateCache = null; await chrome.storage.session.clear(); })()");
  const after = await j([...S, "context"]);
  const sn2 = await j([...S, "snapshot"]);
  check("with its session store wiped, the session finds its tab group again (no --tab needed)", after.ok && after.data.groupId === before.data.groupId && after.data.tabs.length === 1 && sn2.ok && sn2.data.tabId === before.data.currentTabId, [before.data, after.data]);

  const cs = await j([...S, "close-session"]);
  check("close-session", cs.ok && cs.data.closed === 1, cs);
  const log = host.log();
  check("host log has the failed commands with their session", /cmd click FAILED after \d+ms \[cli\]: Element not found for target: css=#nope/.test(log), log.slice(-600));
  const rl = await j(["reload-ext"]);
  check("reload-ext answers before the extension restarts", rl.ok && rl.data.reloading === true, rl);
} catch (e) {
  check("no harness exception", false, String(e && e.stack ? e.stack : e));
} finally {
  await h.close();
  await srv.close();
  await sleep(800);
  host.stop();
}
process.exit(summary() ? 0 : 1);
