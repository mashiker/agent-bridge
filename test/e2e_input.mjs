// E2E suite 2 — input quality, waiting / navigation, reading, sessions, robustness.
//   node test/e2e_input.mjs [group ...]
//   groups: keys fill click hover scroll upload wait nav read shadow sessions foreign misc signin lasttab
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBrowser, startFixtureServer, makeChecker, sleep, ROOT } from "./lib/harness.mjs";
import { registerPages } from "./lib/pages.mjs";

const { check, summary } = makeChecker("e2e input");
const only = process.argv.slice(2);
const want = (g) => !only.length || only.includes(g);
const srv = await startFixtureServer();
registerPages(srv);
srv.html(
  "/overlay",
  `<!doctype html><title>OVERLAY</title><body><input id="i" data-overlay placeholder="login"><input id="plain" placeholder="plain"><button id="b" onclick="window.c=(window.c||0)+1">go</button></body>`
);

const h = await startBrowser({ extraExtensions: [path.join(ROOT, "test", "fixtures", "foreign-ext")] });
const api = h.api;
const val = async (action, params) => {
  const r = await api(action, params);
  if (!r.ok) throw new Error(`${action} failed: ${r.error}`);
  return r.data;
};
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
// open a page in its own session; returns helpers bound to it
const open = async (session, urlPath) => {
  const S = { session };
  const t = await val("new_tab", { ...S, url: srv.url(urlPath) });
  const pg = await h.page(urlPath);
  return { S, tabId: t.tabId, pg, cmd: (action, params = {}) => api(action, { ...S, ...params }), must: (action, params = {}) => val(action, { ...S, ...params }) };
};

try {
  await group("keys", async () => {
    const { must, cmd, pg, S } = await open("keys", "/keys");
    const reset = () => pg.eval("window.keys.length = 0; 1");
    await must("type_text", { target: "css=#k", text: "" , clear: true });
    check("type_text clear with empty text empties the field", (await pg.eval("k.value")) === "", await pg.eval("k.value"));
    await must("type_text", { target: "css=#k", text: "hello world" });
    await reset();
    await must("press_key", { key: "Home" });
    await must("type_text", { text: ">" });
    await must("press_key", { key: "End" });
    await must("type_text", { text: "<" });
    check("Home / End move the caret", (await pg.eval("k.value")) === ">hello world<", await pg.eval("k.value"));
    await must("press_key", { key: "Shift+Home" });
    check("Shift+Home selects to the start", JSON.stringify(await pg.eval("[k.selectionStart, k.selectionEnd]")) === "[0,13]");
    await must("press_key", { key: "Backspace" });
    check("Backspace deletes the selection", (await pg.eval("k.value")) === "");
    await must("type_text", { text: "abc" });
    await must("press_key", { key: "ctrl+a" });
    await must("press_key", { key: "Delete" });
    check("ctrl+a (lower case alias) + Delete", (await pg.eval("k.value")) === "");
    const log = await pg.eval("window.keys.join(' ')");
    check("key events carry the right names", /Home\/Home/.test(log) && /End\/End/.test(log) && /S-Home\/Home/.test(log) && /C-a\/KeyA/.test(log) && !/C-S-/.test(log), log);
    await reset();
    await must("press_key", { keys: ["a", "b", "Shift+c", "Space", "1"] });
    check("keys: [...] presses several keys; Shift+c gives C", (await pg.eval("k.value")) === "abC 1", await pg.eval("k.value"));
    const rep = await must("press_key", { key: "Backspace", repeat: 3 });
    check("repeat presses a key several times", (await pg.eval("k.value")) === "ab" && rep.count === 3, rep);
    await reset();
    await must("press_key", { key: "F2" });
    await must("press_key", { key: "PageDown" });
    await must("press_key", { key: "Escape" });
    check("F2 / PageDown / Escape are known keys", (await pg.eval("window.keys.join(' ')")) === "F2/F2 PageDown/PageDown Escape/Escape", await pg.eval("window.keys.join(' ')"));
    // a key loop must stop when its command times out (the caller will retry)
    await must("type_text", { target: "css=#k", text: "", clear: true });
    const slow = await cmd("press_key", { key: "z", repeat: 100, delayMs: 100, timeoutMs: 1500 });
    await sleep(1800);
    const n1 = await pg.eval("k.value.length");
    await sleep(700);
    const n2 = await pg.eval("k.value.length");
    check("a repeating key stops when its command timed out", !slow.ok && /timed out/.test(slow.error) && n1 === n2 && n1 < 40, { slow, n1, n2 });
    await must("type_text", { target: "css=#k", text: "", clear: true });
    const bad = await cmd("press_key", { key: "Hyper+Q" });
    check("unknown modifier is a clear error", !bad.ok && /Unknown modifier "Hyper"/.test(bad.error), bad);
    const bad2 = await cmd("press_key", { key: "NotAKey" });
    check("unknown key name is a clear error", !bad2.ok && /^Unsupported key: NotAKey/.test(bad2.error), bad2);
    // type_text variants
    await must("type_text", { target: "css=#ta", text: "baris 1\nbaris 2" });
    check("type_text keeps line breaks in a textarea", (await pg.eval("ta.value")) === "baris 1\nbaris 2");
    await must("type_text", { target: "css=#ta", text: "diganti", clear: true });
    check("type_text clear replaces the content", (await pg.eval("ta.value")) === "diganti");
    await reset();
    await must("type_text", { target: "css=#k", text: "Ab1", clear: true, keys: true });
    check("type_text keys:true sends a keydown per character", (await pg.eval("k.value")) === "Ab1" && (await pg.eval("window.keys.filter(x => /Key|Digit/.test(x)).length")) === 3, await pg.eval("window.keys.join(' ')"));
    await must("type_text", { target: "css=#k", text: "X", caret: "end" });
    check("caret:'end' appends", (await pg.eval("k.value")) === "Ab1X", await pg.eval("k.value"));
    await reset();
    await must("type_text", { target: "css=#k", text: "q", pressEnter: true });
    check("pressEnter presses Enter after the text", /Enter\/Enter/.test(await pg.eval("window.keys.join(' ')")));
    await must("close_session", {});
    void S;
  });

  await group("fill", async () => {
    const { must, cmd, pg } = await open("fill", "/form");
    const f1 = await must("fill", { target: "css=#name", value: "Dana Putri" });
    check("fill types like a user (trusted input, model updated)", f1.filled && f1.mode === "typed" && (await pg.eval("window.model.name")) === "Dana Putri" && (await pg.eval("document.getElementById('name').value")) === "Dana Putri", f1);
    check("fill still sends a change event right away, as before", (await pg.eval("window.changes.name")) === 1, await pg.eval("JSON.stringify(window.changes)"));
    await must("fill", { target: "css=#email", value: "new@example.com" });
    check("fill replaces the old value", (await pg.eval("document.getElementById('email').value")) === "new@example.com");
    const f3 = await must("fill", { target: "css=#pw", value: "rahasia-123" });
    check("fill on a password field: value set, never echoed", (await pg.eval("document.getElementById('pw').value")) === "rahasia-123" && !JSON.stringify(f3).includes("rahasia"), f3);
    const f4 = await must("fill", { target: "css=#amount", value: "30000" });
    check("fill on a masked field reports what the field made of it", (await pg.eval("document.getElementById('amount').value")) === "30.000" && f4.value === "30.000", f4);
    await must("fill", { target: "css=#notes", value: "catatan a\ncatatan b" });
    check("fill a textarea with line breaks", (await pg.eval("document.getElementById('notes').value")) === "catatan a\ncatatan b");
    const f6 = await must("fill", { target: "css=#month", value: "Februari" });
    check("fill a <select> by visible text", f6.mode === "select" && (await pg.eval("document.getElementById('month').value")) === "2" && (await pg.eval("window.changes.month")) === 1, f6);
    await must("fill", { target: "css=#month", value: "3" });
    check("fill a <select> by value", (await pg.eval("document.getElementById('month').value")) === "3");
    const badOpt = await cmd("fill", { target: "css=#month", value: "Desember" });
    check("fill a <select> with an unknown option: error lists the options", !badOpt.ok && /No option matching "Desember".*Januari/.test(badOpt.error), badOpt);
    await must("fill", { target: "css=#agree", value: "true" });
    check("fill a checkbox", (await pg.eval("document.getElementById('agree').checked")) === true);
    await must("fill", { target: "css=#agree", value: "false" });
    check("fill a checkbox off", (await pg.eval("document.getElementById('agree').checked")) === false);
    const f9 = await must("fill", { target: "css=#ro", value: "dipaksa" });
    check("fill a read-only field falls back to the programmatic path", (await pg.eval("document.getElementById('ro').value")) === "dipaksa" && f9.mode === "input" && !!f9.fallback, f9);
    await must("fill", { target: "css=#date", value: "2026-12-25" });
    check("fill a date input", (await pg.eval("document.getElementById('date').value")) === "2026-12-25");
    const f11 = await must("fill", { target: "css=#ce", value: "baris satu\nbaris dua" });
    const ceText = await pg.eval("document.getElementById('ce').innerText");
    check("fill a contenteditable keeps the line break", /baris satu\s*\n+\s*baris dua/.test(ceText) && !ceText.includes("old rich"), { f11, ceText });
    await must("fill", { target: "css=#name", value: "" });
    check("fill with an empty value clears the field", (await pg.eval("document.getElementById('name').value")) === "");
    const before = (await pg.eval("window.untrusted.name")) || 0;
    const f13 = await must("fill", { target: "css=#name", value: "lama", mode: "dom" });
    check("mode dom = the old programmatic fill", f13.mode === "input" && (await pg.eval("document.getElementById('name').value")) === "lama" && ((await pg.eval("window.untrusted.name")) || 0) === before + 1, f13);
    const nf = await cmd("fill", { target: "css=#tidak-ada", value: "x" });
    check("fill on a missing element: same error text as before", !nf.ok && nf.error === "Element not found for target: css=#tidak-ada", nf);
    const nd = await cmd("fill", { target: "css=#f", value: "x" });
    check("fill on a non-field element: clear error instead of 'Illegal invocation'", !nd.ok && /cannot be filled/.test(nd.error), nd);
    // two fills at the same moment on one tab must not type into each other's field
    await must("fill", { target: "css=#name", value: "" });
    const [pa, pb] = await Promise.all([cmd("fill", { target: "css=#name", value: "satu satu satu" }), cmd("fill", { target: "css=#email", value: "dua@dua.id" })]);
    check("concurrent fills on one tab stay in their own fields", pa.ok && pb.ok && (await pg.eval("document.getElementById('name').value")) === "satu satu satu" && (await pg.eval("document.getElementById('email').value")) === "dua@dua.id", [pa, pb, await pg.eval("[document.getElementById('name').value, document.getElementById('email').value]")]);
    const wrap = await must("type_text", { target: "css=#wrap", text: "ke dalam" });
    check("type_text on a wrapper clicks it and types into the field inside", (await pg.eval("document.getElementById('inner').value")) === "ke dalam" || !!wrap.warning, wrap);
    await must("close_session", {});
  });

  await group("click", async () => {
    const { must, cmd, pg } = await open("click", "/click");
    const ids = async () => (await pg.eval("window.events.map(e => e.id).join(',')")) || "";
    const last = () => pg.eval("window.events[window.events.length - 1]");
    const reset = () => pg.eval("window.events.length = 0; 1");
    await must("click", { target: "text=Simpan" });
    check("text=Simpan picks the exact button, not 'Simpan dan lanjutkan'", (await ids()) === "exact", await ids());
    await reset();
    await must("click", { target: "text=Simpan dan" });
    check("text= still matches by substring", (await ids()) === "plain", await ids());
    await reset();
    await must("click", { target: 'text="Simpan"' });
    check('text="..." is an exact match', (await ids()) === "exact", await ids());
    await reset();
    await must("click", { target: "text=Kemarin" });
    await must("click", { target: "text=7 hari terakhir" });
    check("text= finds custom elements and role=menuitem", (await ids()) === "custom,mi", await ids());
    await reset();
    const snap = await must("snapshot", {});
    const m = /\[(\d+)\] button "Simpan" /.exec(snap.outline);
    check("snapshot lists the button with a ref", !!m, snap.outline.slice(0, 400));
    const snap2 = await must("snapshot", {});
    check("refs are stable across snapshots", !!m && new RegExp(`\\[${m[1]}\\] button "Simpan" `).test(snap2.outline));
    await must("click", { target: m[1] });
    check("click by ref", (await ids()) === "exact", await ids());
    await reset();
    // real clicks
    const dom = await must("click", { target: "css=#realonly" });
    check("a widget that ignores synthetic clicks ignores click (dom)", dom.clicked && (await ids()) === "", await ids());
    const real = await must("click", { target: "css=#realonly", mode: "real" });
    check("...and reacts to click mode real", real.mode === "real" && (await ids()) === "realonly" && real.x > 0, real);
    await reset();
    const far = await must("click", { target: "css=#far", mode: "real" });
    const farEv = await last();
    const vp = await pg.eval("[innerWidth, innerHeight]");
    check("real click scrolls a far element into view and hits it", farEv && farEv.id === "far" && farEv.trusted && farEv.y > 0 && farEv.y < vp[1], { far, farEv });
    await reset();
    const cov = await cmd("click", { target: "css=#under", mode: "real" });
    check("real click on a covered element: error says what covers it", !cov.ok && /covered by <div>/.test(cov.error) && (await ids()) === "", cov);
    const smart = await must("click", { target: "css=#under", mode: "smart" });
    check("mode smart falls back to a programmatic click", smart.mode === "dom" && /covered/.test(smart.fallback) && (await ids()) === "under", smart);
    await reset();
    const forced = await must("click", { target: "css=#under", mode: "real", force: true });
    check("force:true clicks whatever is on top", (await ids()) === "overlay", [forced, await ids()]);
    await reset();
    const hid = await cmd("click", { target: "css=#hiddenBtn", mode: "real" });
    check("real click on a hidden element: clear error", !hid.ok && /not visible/.test(hid.error), hid);
    await must("click", { target: "css=#hiddenBtn" });
    check("click (dom) still works on a hidden element, as before", (await ids()) === "hiddenBtn");
    await reset();
    await must("click", { target: "css=#dbl", mode: "real", double: true });
    check("double click", (await ids()) === "dbl", await ids());
    await reset();
    await must("click", { target: "css=#ctx", mode: "real", button: "right" });
    check("right click", (await ids()) === "ctx" && (await last()).btn === 2, await last());
    await reset();
    await must("click", { target: "css=#exact", mode: "real", modifiers: "Shift" });
    check("click with a modifier", (await last()).shift === true, await last());
    await reset();
    await must("click", { target: "css=#exact", mode: "events" });
    check("mode events sends the full synthetic sequence", (await ids()) === "exact" && (await last()).trusted === false);
    // coordinates
    const out = await cmd("click_xy", { x: 5000, y: 300 });
    check("click_xy outside the viewport is an error, not a silent miss", !out.ok && /outside the viewport/.test(out.error), out);
    const pos = await must("find", { target: "css=#exact" });
    const xy = await must("click_xy", { x: pos.matches[0].x, y: pos.matches[0].y });
    check("click_xy reports the element under the point", xy.hit && xy.hit.tag === "button" && xy.hit.text === "Simpan", xy);
    const f = await must("find", { target: "css=button", visibleOnly: true });
    check("find lists matching elements with refs and coordinates", f.count >= 6 && f.matches.every((e) => e.ref > 0 && Number.isFinite(e.x)) && f.matches.every((e) => e.visible), f.count);
    const stale = await must("find", { target: "css=#ctx" });
    await pg.eval("document.getElementById('ctx').remove(); 1");
    const st = await cmd("click", { target: String(stale.matches[0].ref) });
    check("a ref whose element left the page: old error prefix + the reason", !st.ok && /^Element not found for target: \d+ \(stale ref/.test(st.error), st);
    const unk = await cmd("click", { target: "999999" });
    check("an unknown ref: old error prefix + the reason", !unk.ok && /^Element not found for target: 999999 \(no element has this ref/.test(unk.error), unk);
    // whitespace the page writes differently: &nbsp;, line breaks in the markup, <br>
    await reset();
    await must("click", { target: "text=Sign in" });
    await must("click", { target: "text=Log in" });
    await must("click", { target: "text=Save changes" });
    check("text= matches across &nbsp;, pretty-printed markup and <br>", (await ids()) === "nbsp,pretty,br", await ids());
    const bad = await cmd("click", { target: "css=[[" });
    check("invalid selector: clear error", !bad.ok && /Invalid CSS selector/.test(bad.error), bad);
    await must("close_session", {});
  });

  await group("hover", async () => {
    const { must, pg, tabId, S } = await open("hover", "/hover");
    // The page under test becomes a background tab. The real mouse cursor may be
    // resting on (or moving over) the test window; its events go to the visible
    // tab, where they would end a hover or bend a drag. A background tab cannot be
    // reached by them, and awake mode gives it the agent's input all the same.
    await val("new_tab", { ...S, url: srv.url("/static") });
    const T = { tabId };
    const hv = await must("hover", { ...T, target: "css=#row" });
    check("hover fires mouseenter and reveals the row control", hv.hovered && (await pg.eval("window.enters")) === 1 && (await pg.eval("getComputedStyle(pencil).visibility")) === "visible", hv);
    await must("click", { ...T, target: "css=#pencil", mode: "real" });
    check("the revealed control can be clicked", (await pg.eval("window.pencilClicks")) === 1);
    await must("hover", { ...T, target: "css=#row", reenter: true });
    check("reenter gives a fresh mouseenter", (await pg.eval("window.enters")) === 2, await pg.eval("window.enters"));
    const knob = await must("find", { ...T, target: "css=#knob" });
    const k = knob.matches[0];
    const dr = await must("drag", { ...T, from: "css=#knob", toX: k.x + 200, toY: k.y });
    check("drag moves a slider knob", Math.abs((await pg.eval("window.knobX")) - 200) <= 6, [dr, await pg.eval("window.knobX")]);
    await must("close_session", {});
  });

  await group("scroll", async () => {
    const a = await open("scr1", "/static");
    const s1 = await a.must("scroll", { direction: "down", amount: 800 });
    check("scroll the window", s1.scrollY === 800 && s1.moved === true, s1);
    const s2 = await a.must("scroll", {});
    check("scroll default (down 600) as before", s2.scrollY === 1400, s2);
    const s3 = await a.must("scroll", { to: "bottom" });
    check("scroll to bottom", s3.scrollY > 1800, s3);
    const s4 = await a.must("scroll", { target: "css=h1" });
    check("scroll a target into view", s4.scrolledIntoView && s4.scrollY < 50, s4);
    await a.must("close_session", {});
    const b = await open("scr2", "/pane");
    const p1 = await b.must("scroll", { direction: "down", amount: 900 });
    check("window does not scroll: the main pane scrolls instead", p1.moved && p1.container && p1.container.id === "main" && p1.container.scrollTop === 900, p1);
    const p2 = await b.must("scroll", { target: "css=#deep" });
    check("scroll into view inside the pane", p2.scrolledIntoView && (await b.pg.eval("document.getElementById('main').scrollTop")) > 1500, p2);
    await b.must("close_session", {});
  });

  await group("upload", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab upload-"));
    const f1 = path.join(dir, "bukti potong.pdf");
    const f2 = path.join(dir, "kedua.txt");
    fs.writeFileSync(f1, "isi berkas pertama");
    fs.writeFileSync(f2, "dua");
    const { must, cmd, pg } = await open("upload", "/upload");
    const u1 = await must("upload_file", { path: f1, target: "css=#one" });
    check("upload to a file input: one native change event, real size", u1.uploaded && u1.files[0].size === 18 && (await pg.eval("window.up.one.n")) === 1 && (await pg.eval("window.up.one.files[0].name")) === "bukti potong.pdf", u1);
    const u2 = await must("upload_file", { paths: [f1, f2], target: "css=#many" });
    check("upload several files to a multiple input", u2.files.length === 2 && (await pg.eval("window.up.many.files.length")) === 2, u2);
    const u3 = await cmd("upload_file", { paths: [f1, f2], target: "css=#one" });
    check("several files into a single-file input: error", !u3.ok && /accepts one file/.test(u3.error), u3);
    const u4 = await must("upload_file", { path: f2, target: "css=#lbl" });
    check("target a <label>: its hidden file input is used", (await pg.eval("window.up.hid.files[0].name")) === "kedua.txt", u4);
    await pg.eval("window.up = {}; 1");
    const u5 = await must("upload_file", { path: f2 });
    check("no target: first file input on the page", (await pg.eval("window.up.one.files[0].name")) === "kedua.txt", u5);
    const u6 = await must("upload_file", { path: path.join(dir, "tidak-ada.pdf"), target: "css=#one" });
    check("a path the browser cannot read is flagged (0 bytes)", /0 bytes/.test(u6.warning || ""), u6);
    const u7 = await must("upload_file", { path: f1, trigger: "css=#picker" });
    check("trigger: file chooser intercepted for an input created on click", u7.via === "chooser" && (await pg.eval("window.up.dyn && window.up.dyn.files[0].size")) === 18, [u7, await pg.eval("JSON.stringify(window.up)")]);
    const u8 = await cmd("upload_file", { path: f1, target: "css=#picker" });
    check("target that is not a file input: helpful error", !u8.ok && /not a file input/.test(u8.error), u8);
    await must("close_session", {});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await group("wait", async () => {
    const { must, cmd, S } = await open("wait", "/slow");
    const [w1, ms1] = await timed(() => cmd("wait_for", { text: "Selesai dimuat" }));
    check("wait_for text returns when it appears", w1.ok && ms1 > 500 && ms1 < 3500, { w1, ms1 });
    const w2 = await cmd("wait_for", { target: "css=#spinner", state: "detached" });
    check("wait_for state detached", w2.ok, w2);
    const w3 = await cmd("wait_for", { target: "css=#ready", state: "visible" });
    check("wait_for target visible returns the match", w3.ok && w3.data.match && w3.data.match.tag === "button", w3);
    const w4 = await cmd("wait_for", { url: "step=2" });
    check("wait_for url substring", w4.ok && /step=2/.test(w4.data.url), w4);
    const w5 = await cmd("wait_for", { url: "/slow\\?step=\\d$/" });
    check("wait_for url regex", w5.ok, w5);
    const w6 = await cmd("wait_for", { js: "window.ready === true && document.querySelectorAll('button').length === 1" });
    check("wait_for js", w6.ok, w6);
    const [w7, ms7] = await timed(() => cmd("wait_for", { text: "tidak akan pernah ada", timeoutMs: 1800 }));
    check("wait_for times out with what it was waiting for", !w7.ok && /wait_for timed out after \d+ms: still waiting for text "tidak akan pernah ada" to appear/.test(w7.error) && ms7 < 3500, { w7, ms7 });
    const w8 = await cmd("wait_for", { target: "css=[[bad" });
    check("wait_for with an invalid selector fails at once", !w8.ok && /Invalid CSS selector/.test(w8.error), w8);
    const w9 = await cmd("wait_for", {});
    check("wait_for without a condition: error", !w9.ok && /needs a condition/.test(w9.error), w9);
    // click with wait: the element appears 1.2 s after load
    await must("navigate", { url: srv.url("/slow?again") });
    const c = await cmd("click", { target: "css=#ready", wait: 4000 });
    check("click with wait succeeds once the element exists", c.ok && c.data.clicked, c);
    await must("close_session", {});
    void S;
  });

  await group("nav", async () => {
    const { must, cmd, tabId } = await open("nav", "/a");
    const n1 = await must("navigate", { url: srv.url("/b") });
    check("navigate returns the NEW page's url and title", /\/b$/.test(n1.url) && n1.title === "PAGE-B" && n1.status === "complete", n1);
    const b = await must("go_back", {});
    check("go_back", /\/a$/.test(b.url) && b.title === "PAGE-A", b);
    const f = await must("go_forward", {});
    check("go_forward", /\/b$/.test(f.url), f);
    const r = await must("reload", {});
    check("reload", /\/b$/.test(r.url) && r.status === "complete", r);
    const [h1, ms1] = await timed(() => cmd("navigate", { url: srv.url("/hang"), waitMs: 1500 }));
    check("a page that never finishes loading: waitMs caps the wait", h1.ok && h1.data.status === "loading" && ms1 < 3500, { h1, ms1 });
    const [h2, ms2] = await timed(() => cmd("navigate", { url: srv.url("/hang?2"), waitUntil: "domcontentloaded" }));
    check("waitUntil domcontentloaded returns as soon as the DOM is there", h2.ok && ms2 < 3000, { h2, ms2 });
    check("...and the early content is readable", (await must("read_text", {})).text.includes("early content"));
    const [h4, ms4] = await timed(() => cmd("navigate", { url: srv.url("/stream"), waitMs: 1200 }));
    const rdEarly = await cmd("read_text", {});
    const clickEarly = await cmd("click", { target: "css=#early" });
    check("a document that never stops loading can still be read and clicked", h4.ok && ms4 < 3500 && rdEarly.ok && rdEarly.data.text.includes("streamed early content") && clickEarly.ok, { h4, ms4, rdEarly, clickEarly });
    const [h3, ms3] = await timed(() => cmd("navigate", { url: srv.url("/a"), waitUntil: "none" }));
    check("waitUntil none returns at once", h3.ok && ms3 < 1500, { h3, ms3 });
    await must("wait_for", { text: "to B" });
    const e1 = await must("eval_js", { code: "new Promise(() => { location.href = '/b'; })" });
    check("eval that navigates away reports navigated instead of an error", e1.navigated === true && e1.result === null, e1);
    await must("wait_for", { url: "/b" });
    const e2 = await must("eval_js", { code: "const r = await fetch('/a'); r.status" });
    check("eval with top-level await", e2.result === 200, e2);
    await must("eval_js", { code: "const abDup = 1; abDup" });
    const e3 = await must("eval_js", { code: "const abDup = 2; abDup" });
    check("eval re-declaring a const from an earlier eval", e3.result === 2, e3);
    const e4 = await cmd("eval_js", { code: "tidakAda.x" });
    check("eval error text as before", !e4.ok && /^Eval error: ReferenceError: tidakAda is not defined/.test(e4.error), e4);
    const e5 = await must("eval_js", { code: "fetch('/a').then(r => r.status)" });
    check("eval awaits a returned promise, as before", e5.result === 200, e5);
    const [e6, ms6] = await timed(() => cmd("eval_js", { code: "new Promise(r => setTimeout(r, 20000))", timeoutMs: 1500 }));
    check("timeoutMs bounds a long eval", !e6.ok && /timed out/.test(e6.error) && ms6 < 4000, { e6, ms6 });
    // Chrome Web Store build: code runs only through the debugger. Where the
    // debugger cannot attach (browser pages), eval fails and says why — there is
    // no window.eval fallback any more.
    const internal = await val("new_tab", { session: "nav-internal", url: "chrome://version" });
    await sleep(300);
    const e7 = await api("eval_js", { session: "nav-internal", tabId: internal.tabId, code: "1 + 1" });
    check("eval on a tab the debugger cannot attach to fails clearly (no fallback)", !e7.ok && /^eval_js needs the debugger on this tab and it could not attach: /.test(e7.error), e7);
    await val("close_session", { session: "nav-internal" });
    const srcs = ["background.js", ...fs.readdirSync(path.join(ROOT, "extension", "src")).map((f) => `src/${f}`), "sidepanel.js", "page/lib.js"];
    const offenders = srcs.filter((f) => /(^|[^\w$.])(eval|window\.eval)\s*\(|new\s+Function\s*\(|\bFunction\s*\(\s*["'`]/.test(fs.readFileSync(path.join(ROOT, "extension", f), "utf8")));
    check("no eval() / new Function() anywhere in the extension code", offenders.length === 0, offenders);
    const gone = await cmd("navigate", { url: srv.url("/a"), tabId: 999999999 });
    check("unknown tabId: error tells how to find tabs", !gone.ok && /Tab 999999999 not found/.test(gone.error) && /list_tabs/.test(gone.error), gone);
    await must("close_tab", { tabId });
  });

  await group("read", async () => {
    const { must, cmd } = await open("read", "/form");
    const snap = await must("snapshot", {});
    const o = snap.outline;
    check("snapshot never prints a password value", !o.includes("s3cret-value") && /value=<hidden:12>/.test(o), o.split("\n").filter((l) => /pw|password/i.test(l)));
    check("snapshot shows select value and option count", /field "" value="--" options=4 #month/.test(o), o.split("\n").filter((l) => /month/.test(l)));
    check("snapshot shows states (unchecked, disabled, readonly)", /type=checkbox value="on" #agree unchecked/.test(o) && /#dis disabled/.test(o) && /#ro readonly/.test(o) && /button "Tidak aktif" #disabledBtn disabled/.test(o), o.split("\n").filter((l) => /agree|dis|ro /.test(l)));
    check("snapshot header is exactly the pre-0.3 one (PAGE / URL / SCROLL / ELEMENTS, then the elements)", /^PAGE: FORM\nURL: .*\nSCROLL: y=\d+\/\d+ x=\d+\nELEMENTS \(\d+\):\n\[\d+\] /.test(o), o.slice(0, 200));
    check("viewport travels as a separate field", snap.viewport && snap.viewport.w > 300 && snap.viewport.visibility === "visible", snap.viewport);
    check("snapshot lines keep the [n] role \"text\" ... @x,y shape", o.split("\n").slice(4).every((l) => /^\[\d+\] \S+ ".*".* @-?\d+,-?\d+$/.test(l)), o.split("\n").slice(4).filter((l) => !/^\[\d+\] \S+ ".*".* @-?\d+,-?\d+$/.test(l)));
    const el = await must("snapshot", { elements: true });
    const kirim = (el.elements || []).find((e) => e.id === "send");
    check("snapshot elements:true returns the outline's elements as data", Array.isArray(el.elements) && el.elements.length > 10 && kirim && kirim.role === "button" && kirim.text === "Kirim" && kirim.ref > 0 && el.outline.includes(`[${kirim.ref}] button "Kirim"`) && !JSON.stringify(el.elements).includes("s3cret-value"), kirim);
    const part = await must("snapshot", { selector: "css=#wrap" });
    check("snapshot selector limits the outline to a container", /ELEMENTS \(1\):/.test(part.outline) && /#inner/.test(part.outline), part.outline);
    const few = await must("snapshot", { maxElements: 20 });
    check("truncated snapshot says how many elements are missing (field, not in the outline)", /ELEMENTS \(20\):/.test(few.outline) && few.omitted > 0 && !/NOTE:/.test(few.outline), [few.omitted, few.outline.slice(0, 120)]);
    const r1 = await must("read_text", {});
    check("read_text result keeps tabId/url/chars/text and adds total/truncated", r1.text.includes("Wrapped field") && r1.chars === r1.text.length && r1.total >= r1.chars && r1.truncated === false && r1.tabId > 0, { chars: r1.chars, total: r1.total });
    const r2 = await must("read_text", { selector: "css=#wrap" });
    check("read_text selector", r2.text.trim() === "Wrapped field", r2.text);
    const r3 = await must("read_text", { maxChars: 500, offset: 5 });
    check("read_text offset", r3.offset === 5 && r3.text === r1.text.slice(5, 505), r3.text.slice(0, 40));
    await must("navigate", { url: srv.url("/a") });
    const r4 = await must("read_text", { links: true });
    check("read_text links", r4.links.length === 1 && /\/b$/.test(r4.links[0].href) && r4.links[0].text === "to B", r4.links);
    const blank = await api("tabs_context", { session: "blank", createIfEmpty: true });
    const rb = await api("read_text", { session: "blank" });
    const sb = await api("snapshot", { session: "blank" });
    check("about:blank can be read and snapshotted (was: cannot access contents)", blank.ok && rb.ok && rb.data.text === "" && sb.ok && /ELEMENTS \(0\):/.test(sb.data.outline), { rb, sb });
    await val("close_session", { session: "blank" });
    await must("close_session", {});
    void cmd;
  });

  await group("shadow", async () => {
    const { must, pg } = await open("shadow", "/shadow");
    await sleep(400);
    const snap = await must("snapshot", {});
    check("snapshot sees open and closed shadow roots and same-origin frames", /button "Open shadow button"/.test(snap.outline) && /button "Closed shadow button"/.test(snap.outline) && /button "Frame button"/.test(snap.outline) && /ph="frame input"/.test(snap.outline), snap.outline);
    await must("click", { target: "text=Open shadow button" });
    await must("click", { target: "text=Closed shadow button" });
    await must("click", { target: "text=Frame button" });
    check("click reaches shadow roots and the frame", (await pg.eval("window.hits.join(',')")) === "open,closed,frame", await pg.eval("window.hits.join(',')"));
    await must("click", { target: "text=Frame button", mode: "real" });
    await must("click", { target: "text=Closed shadow button", mode: "real" });
    check("real clicks land inside the frame and the closed shadow root", (await pg.eval("window.hits.join(',')")) === "open,closed,frame,frame,closed", await pg.eval("window.hits.join(',')"));
    await must("click", { target: "css=#ob-btn" });
    check("css= falls through to shadow roots when the light DOM has no match", (await pg.eval("window.hits.length")) === 6);
    await must("fill", { target: "css=#fi", value: "di dalam frame" });
    check("fill a field inside a same-origin frame", (await pg.eval("document.getElementById('fr').contentDocument.getElementById('fi').value")) === "di dalam frame");
    await must("fill", { target: "css=#ob-in", value: "di shadow" });
    check("fill a field inside a shadow root", (await pg.eval("document.getElementById('ob').shadowRoot.getElementById('ob-in').value")) === "di shadow");
    const rd = await must("read_text", { deep: true });
    check("read_text deep includes shadow and frame text", rd.text.includes("closed shadow text") && rd.text.includes("text inside frame"), rd.text);
    await must("close_session", {});
  });

  await group("sessions", async () => {
    // two sessions starting at the same moment must share one agent window — also
    // as the very first commands after the service worker started (state not read yet)
    await sw(`stateCache = null; return 1;`);
    const winsBefore = await sw(`return (await chrome.windows.getAll()).length`);
    const [a, b] = await Promise.all([api("new_tab", { session: "par1", url: srv.url("/a") }), api("new_tab", { session: "par2", url: srv.url("/b") })]);
    const winsAfter = await sw(`return (await chrome.windows.getAll()).length`);
    check("concurrent first tabs of two sessions open one agent window", a.ok && b.ok && a.data.windowId === b.data.windowId && winsAfter - winsBefore <= 1, [winsBefore, winsAfter, a.data, b.data]);
    const list = await val("sessions", {});
    check("sessions lists the active sessions", list.some((s) => s.session === "par1" && s.tabs === 1) && list.some((s) => s.session === "par2"), list);
    const ctxBefore = await val("tabs_context", { session: "par1" });
    check("tabs_context includes the window state", ctxBefore.window && ctxBefore.window.state === "normal" && ctxBefore.groupTitle.endsWith("Agent · par1"), ctxBefore);
    // extension reload wipes chrome.storage.session: sessions must find their group again
    await sw(`stateCache = null; await chrome.storage.session.clear();`);
    const snap = await api("snapshot", { session: "par1" });
    const ctxAfter = await val("tabs_context", { session: "par1" });
    check("after losing its state a session finds its tab group by title", snap.ok && snap.data.tabId === a.data.tabId && ctxAfter.groupId === ctxBefore.groupId, { snap: snap.ok ? snap.data.tabId : snap, ctxAfter });
    const tabs = await val("list_tabs", {});
    check("list_tabs still labels agent tabs after the state loss", tabs.find((t) => t.tabId === b.data.tabId).agentSession === "par2", tabs.map((t) => [t.tabId, t.agentSession]));
    // ...and a session that starts only AFTER the state loss must join the agent
    // window that is already open, not put a second one on the screen
    await sw(`stateCache = null; await chrome.storage.session.clear();`);
    const winsMid = await sw(`return (await chrome.windows.getAll()).length`);
    const p3 = await val("new_tab", { session: "par3", url: srv.url("/a?3") });
    const winsNow = await sw(`return (await chrome.windows.getAll()).length`);
    check("a new session after a state loss joins the existing agent window", p3.windowId === a.data.windowId && winsNow === winsMid, { p3, winsMid, winsNow });
    await val("close_session", { session: "par3" });
    const nt = await val("new_tab", { session: "par1", url: srv.url("/a?2") });
    check("new tabs still join the recovered group", nt.groupId === ctxBefore.groupId && nt.windowId === a.data.windowId, nt);
    // A new tab must not raise the agent window: chrome.tabs.create({active:true})
    // activates the window it adds the tab to, so the agent window used to jump in
    // front of the window the user was working in whenever a bot opened a tab.
    const agentWin = a.data.windowId;
    const winState = () => sw(`const w = await chrome.windows.get(${agentWin}); return [w.focused, w.state];`);
    const before = await winState();
    const q = await val("new_tab", { session: "par1", url: srv.url("/b?quiet") });
    await sleep(300);
    const after = await winState();
    const qt = (await val("list_tabs", {})).find((t) => t.tabId === q.tabId);
    check("new_tab selects the new tab without activating the agent window", before[0] === false && after[0] === false && qt && qt.active === true, { before, after, qt });
    // window command
    const w1 = await val("window", { session: "par1", width: 1000, height: 700 });
    check("window resize", w1.width === 1000 && w1.height === 700 && w1.state === "normal" && w1.agentWindow === true, w1);
    const w2 = await val("window", { session: "par1", state: "minimized" });
    const w3 = await val("window", { session: "par1", width: 1200, height: 800 });
    check("resizing a minimized window keeps it minimized", w2.state === "minimized" && w3.state === "minimized" && w3.width === 1200, [w2, w3]);
    const vis = await val("eval_js", { session: "par1", code: "[document.visibilityState, innerWidth > 1100]" });
    check("page in the minimized window is awake with the new size", vis.result[0] === "visible" && vis.result[1] === true, vis);
    const qm = await val("new_tab", { session: "par1", url: srv.url("/a?min") });
    await sleep(300);
    const minState = await winState();
    const qmTitle = await api("eval_js", { session: "par1", tabId: qm.tabId, code: "document.title + '/' + document.visibilityState" });
    check("new_tab into the minimized agent window leaves it minimized, and the tab works", minState[1] === "minimized" && minState[0] === false && qmTitle.ok && qmTitle.data.result === "PAGE-A/visible", { minState, qmTitle });
    const w4 = await val("window", { session: "par1", state: "normal" });
    check("window restore", w4.state === "normal" && w4.focused === false, w4);
    const cs = await val("close_session", { session: "par1" });
    check("close_session closes every tab of the session", cs.closed === 4 && (await val("tabs_context", { session: "par1" })).tabs.length === 0, cs);
    await val("close_session", { session: "par2" });
  });

  await group("foreign", async () => {
    // a second extension injects its own iframe when the field gets focus (password-manager style)
    const { must, cmd, pg } = await open("foreign", "/overlay");
    await sleep(500);
    const t = await cmd("type_text", { target: "css=#i", text: "akun@contoh.id" });
    const injected = await pg.eval("document.querySelector('ab-foreign-overlay') !== null || true");
    check("typing into a field that triggers another extension's overlay works", t.ok && (await pg.eval("document.getElementById('i').value")) === "akun@contoh.id", { t, injected });
    const fl = await cmd("fill", { target: "css=#i", value: "ganti@contoh.id" });
    check("fill on such a field works (typed or programmatic fallback)", fl.ok && (await pg.eval("document.getElementById('i').value")) === "ganti@contoh.id", fl);
    const k = await cmd("press_key", { key: "End" });
    check("keys while that field keeps summoning the overlay: clear error, or delivered", k.ok || /another extension's frame/.test(k.error), k);
    const e = await cmd("eval_js", { code: "document.getElementById('i').value" });
    check("eval still works afterwards (debugger was not locked out)", e.ok && e.data.result === "ganti@contoh.id", e);
    const k2 = await cmd("press_key", { key: "End" });
    check("keys work again once the field is no longer focused", k2.ok, k2);
    // focus the field again from the page: the overlay frame comes back; the next debugger command must clean up and succeed
    await must("click", { target: "css=#i" });
    await pg.eval("document.getElementById('i').blur(); document.getElementById('i').focus(); 1");
    await sleep(400);
    const frames = await sw(`const r = await chrome.scripting.executeScript({ target: { tabId: ${(await val("tabs_context", { session: "foreign" })).currentTabId} }, func: () => { let n = 0; for (const el of document.querySelectorAll("*")) { const sr = chrome.dom.openOrClosedShadowRoot(el); if (sr && sr.querySelector("iframe")) n++; } return n; } }); return r[0].result;`);
    const c = await cmd("click", { target: "css=#b", mode: "real" });
    check("a foreign overlay frame is present, yet a real click goes through", frames >= 1 && c.ok && (await pg.eval("window.c")) === 1, { frames, c });
    await must("close_session", {});
  });

  await group("misc", async () => {
    const al = await api("tabs", {});
    check("CLI name used as action (tabs) is accepted", al.ok && Array.isArray(al.data), al.ok);
    const un = await api("bikin_kopi", {});
    check("unknown action lists the valid ones", !un.ok && /^Unknown action: bikin_kopi\. Actions: .*list_tabs/.test(un.error), un);
    const cfg = await val("get_config", {});
    check("get_config has the new keys with defaults", cfg.windowMode === "separate" && cfg.awake === true && cfg.idleDetachMs === 45000 && cfg.autoDialog === "off" && cfg.windowWidth === 1280, cfg);
    const b1 = await api("set_config", { idleDetachMs: 10 });
    const b2 = await api("set_config", { windowMode: "floating" });
    const b3 = await api("set_config", { autoDialog: "maybe" });
    check("set_config validates values", !b1.ok && !b2.ok && /windowMode must be/.test(b2.error) && !b3.ok, [b1, b2, b3]);
    const S = { session: "batch" };
    const bt = await val("batch", {
      ...S,
      steps: [
        { action: "navigate", params: { url: srv.url("/slow?batch") } },
        { action: "wait_for", params: { text: "Selesai dimuat" } },
        { action: "eval_js", params: { code: "document.title" } },
        { action: "click", params: { target: "css=#ready" } },
      ],
    });
    check("batch runs steps in order in one round trip", bt.completed === 4 && bt.failedAt === null && bt.results[2].data.result === "SLOW" && bt.results[3].data.clicked, bt);
    const bf = await val("batch", { ...S, steps: [{ action: "eval_js", params: { code: "1" } }, { action: "click", params: { target: "css=#nope" } }, { action: "eval_js", params: { code: "2" } }] });
    check("batch stops at the first failure", bf.completed === 1 && bf.failedAt === 1 && bf.results.length === 2 && /Element not found/.test(bf.results[1].error), bf);
    const bc = await val("batch", { ...S, stopOnError: false, steps: [{ action: "click", params: { target: "css=#nope" } }, { action: "eval_js", params: { code: "2" } }] });
    check("batch stopOnError:false continues", bc.completed === 1 && bc.results.length === 2 && bc.results[1].data.result === 2, bc);
    // steps with their own long limits must not outlive the batch and take every result with them
    const [bw, bwMs] = await timed(() =>
      api("batch", { ...S, stopOnError: false, timeoutMs: 6000, steps: [{ action: "eval_js", params: { code: "1" } }, { action: "wait_for", params: { text: "tidak pernah", timeoutMs: 60000 } }, { action: "eval_js", params: { code: "3" } }] })
    );
    check("a step's own timeoutMs is clamped to the batch: partial results come back", bw.ok && bw.data.results.length >= 2 && bw.data.results[0].ok && !bw.data.results[1].ok && bwMs < 9000, { bwMs, bw });
    // stale debugger attachments from a previous worker life are cleaned up
    const ctx = await val("tabs_context", S);
    await sw(`await dbgDetachNow(${ctx.currentTabId}); await chrome.debugger.attach({ tabId: ${ctx.currentTabId} }, "1.3");`);
    await sw(`await dbgCleanupStale(); await new Promise(r => setTimeout(r, 300));`);
    const targets = await sw(`return (await chrome.debugger.getTargets()).filter(t => t.tabId === ${ctx.currentTabId}).map(t => t.attached)`);
    check("stale attachments are dropped at worker start", targets.length === 1 && targets[0] === false, targets);
    const pi = await val("page_info", S);
    check("page_info reports page and debugger state", pi.page && pi.page.readyState === "complete" && pi.debugger.attached && pi.window.state, pi);
    await val("close_session", S);
  });

  await group("signin", async () => {
    // sign-in hosts: no debugger just to keep the tab awake ("localhost" plays accounts.google.com)
    const local = (p) => srv.url(p).replace("127.0.0.1", "localhost");
    const cfg0 = await val("get_config", {});
    check("accounts.google.com is a no-awake host by default", JSON.stringify(cfg0.noAwakeHosts) === '["accounts.google.com"]', cfg0.noAwakeHosts);
    await val("set_config", { noAwakeHosts: ["localhost"] });
    const S = { session: "signin" };
    const t = await val("new_tab", { ...S, url: local("/form") });
    const attached = () => sw(`return dbgTabs.has(${t.tabId})`);
    check("opening a sign-in page does not attach the debugger", (await attached()) === false);
    const sn = await api("snapshot", S);
    const rd = await api("read_text", S);
    const ck = await api("click", { ...S, target: "css=#send" });
    check("snapshot / read / click work there without the debugger", sn.ok && rd.ok && ck.ok && (await attached()) === false, [sn.ok, rd.ok, ck]);
    const ev1 = await api("eval_js", { ...S, code: "location.hostname" });
    check("a command that needs the debugger still attaches (as before 0.3)", ev1.ok && ev1.data.result === "localhost" && (await attached()) === true, ev1);
    // arriving on a sign-in page by redirect / navigation while attached: let go quickly
    await val("navigate", { ...S, url: srv.url("/a") });
    check("ordinary page: awake again", (await attached()) === true);
    await val("eval_js", { ...S, code: `setTimeout(() => { location.href = ${JSON.stringify(local("/b"))}; }, 50); 1` });
    await val("wait_for", { ...S, url: "localhost" });
    await sleep(4200);
    check("after landing on a sign-in page the debugger lets go within seconds", (await attached()) === false);
    await val("set_config", { noAwakeHosts: ["accounts.google.com"] });
    await val("close_session", S);
  });

  await group("lasttab", async () => {
    // close every tab but one, then close that one: the browser must survive
    const S = { session: "last" };
    const t = await val("new_tab", { ...S, url: srv.url("/a") });
    const others = (await val("list_tabs", {})).filter((x) => x.tabId !== t.tabId).map((x) => x.tabId);
    await sw(`await chrome.tabs.remove(${JSON.stringify(others)});`);
    await sleep(500);
    const c = await api("close_tab", { tabId: t.tabId });
    await sleep(500);
    const left = await api("list_tabs", {});
    check("closing the browser's last tab keeps the browser alive", c.ok && /last tabs/.test(c.data.note || "") && left.ok && left.data.length === 1, { c, left: left.ok ? left.data.length : left });
  });
} catch (e) {
  check("no harness exception", false, String(e && e.stack ? e.stack : e));
} finally {
  await h.close();
  await srv.close();
}
process.exit(summary() ? 0 : 1);
