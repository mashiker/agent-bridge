// Optional check against the REAL Bitwarden extension (if installed in Chrome):
// its inline autofill menu is the classic cause of "Cannot access a
// chrome-extension:// URL of different extension". A copy of the extension's code
// (never its data) is loaded into the throwaway test profile, logged out.
//   node test/e2e_bitwarden.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBrowser, startFixtureServer, makeChecker, sleep } from "./lib/harness.mjs";

const BW_ID = "nngceckbapebfimnlniiiahkandclblb";
const base = path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "User Data", "Default", "Extensions", BW_ID);
if (!fs.existsSync(base)) {
  console.log("SKIP: Bitwarden is not installed in Chrome's Default profile");
  process.exit(0);
}
const ver = fs.readdirSync(base).sort().pop();
const copy = fs.mkdtempSync(path.join(os.tmpdir(), "ab-bw-"));
fs.cpSync(path.join(base, ver), copy, { recursive: true, filter: (src) => !/[\\/]_metadata([\\/]|$)/.test(src) });

const { check, summary } = makeChecker("e2e bitwarden " + ver);
const srv = await startFixtureServer();
srv.html(
  "/login",
  `<!doctype html><title>LOGIN</title><body style="font:16px sans-serif;padding:30px"><h1>Masuk</h1>
   <form id="f" method="post" action="/login" onsubmit="event.preventDefault();window.submitted=(window.submitted||0)+1">
   <p><label>Email <input id="user" type="email" name="username" autocomplete="username"></label></p>
   <p><label>Kata sandi <input id="pass" type="password" name="password" autocomplete="current-password"></label></p>
   <p><button id="go" type="submit">Masuk</button></p></form>
   <script>window.keys=[];document.addEventListener('keydown',e=>window.keys.push(e.key));</script></body>`
);
const h = await startBrowser({ extraExtensions: [copy] });
const api = h.api;
const S = { session: "bw" };
const cmd = (a, p = {}) => api(a, { ...S, ...p });
try {
  await sleep(3500); // let Bitwarden's service worker start and register its content scripts
  const nt = await cmd("new_tab", { url: srv.url("/login") });
  const pg = await h.page("/login");
  await sleep(2500);
  const foreign = async () =>
    h.swEval(
      `(async () => { const r = await chrome.scripting.executeScript({ target: { tabId: ${nt.data.tabId} }, func: () => { let n = 0; const seen = []; const visit = (root) => { for (const el of root.querySelectorAll("*")) { if (el.tagName === "IFRAME" && /^chrome-extension:/.test(el.src)) { n++; seen.push(el.src.slice(0, 70)); } let sr = el.shadowRoot; if (!sr) { try { sr = chrome.dom.openOrClosedShadowRoot(el); } catch {} } if (sr) visit(sr); } }; visit(document); return { n, seen }; } }); return r[0].result; })()`
    );
  console.log("foreign frames before:", JSON.stringify(await foreign()));

  const f1 = await cmd("fill", { target: "css=#user", value: "dana@example.com" });
  await sleep(700);
  console.log("after fill user:", JSON.stringify(f1), "frames:", JSON.stringify(await foreign()));
  check("fill the email field", f1.ok && (await pg.eval("document.getElementById('user').value")) === "dana@example.com", f1);

  const f2 = await cmd("fill", { target: "css=#pass", value: "kata-sandi-uji" });
  await sleep(700);
  console.log("after fill pass:", JSON.stringify(f2), "frames:", JSON.stringify(await foreign()));
  check("fill the password field", f2.ok && (await pg.eval("document.getElementById('pass').value")) === "kata-sandi-uji", f2);

  const t1 = await cmd("type_text", { target: "css=#user", text: "ketik@contoh.id", clear: true });
  await sleep(700);
  console.log("after type:", JSON.stringify(t1), "frames:", JSON.stringify(await foreign()));
  check("type_text into the email field", t1.ok && (await pg.eval("document.getElementById('user').value")) === "ketik@contoh.id", t1);

  const e1 = await cmd("eval_js", { code: "document.getElementById('user').value" });
  check("eval_js works on the login page", e1.ok && e1.data.result === "ketik@contoh.id", e1);
  const sh = await cmd("screenshot", { returnBase64: true });
  check("screenshot works on the login page", sh.ok && sh.data.base64.length > 2000, sh.ok ? sh.data.mode : sh);
  const c1 = await cmd("click", { target: "css=#go", mode: "real" });
  await sleep(300);
  check("real click on the submit button", c1.ok && (await pg.eval("window.submitted")) === 1, c1);
  const k1 = await cmd("press_key", { key: "Tab" });
  check("press_key afterwards", k1.ok, k1);
  const sn = await cmd("snapshot", {});
  check("snapshot works and hides the password", sn.ok && !sn.data.outline.includes("kata-sandi-uji"), sn.ok ? "" : sn);
  console.log("frames at end:", JSON.stringify(await foreign()));
} catch (e) {
  check("no harness exception", false, String(e && e.stack ? e.stack : e));
} finally {
  await h.close();
  await srv.close();
  fs.rmSync(copy, { recursive: true, force: true });
}
process.exit(summary() ? 0 : 1);
