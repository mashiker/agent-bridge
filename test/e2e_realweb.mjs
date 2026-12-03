// Optional: the extension against real public sites (isolated Chrome, no logins):
// strict CSP, Trusted Types, big DOMs, shadow DOM. Needs internet. Timings are
// printed so regressions in snapshot / read speed show up.
//   node test/e2e_realweb.mjs
import { startBrowser, makeChecker, sleep } from "./lib/harness.mjs";

const { check, summary } = makeChecker("e2e real web");
const h = await startBrowser({});
const api = h.api;
const S = { session: "web" };
const timed = async (action, params = {}) => {
  const t0 = Date.now();
  const r = await api(action, { ...S, ...params });
  return [r, Date.now() - t0];
};
const row = (site, what, ms, extra = "") => console.log(`      ${site.padEnd(12)} ${what.padEnd(12)} ${String(ms).padStart(5)} ms  ${extra}`);

const sites = [
  ["example", "https://example.com/", /Example Domain/],
  ["wikipedia", "https://en.wikipedia.org/wiki/Tax", /tax/i],
  ["github", "https://github.com/chromium/chromium", /chromium/i],
  ["youtube", "https://www.youtube.com/", /youtube/i],
  ["google", "https://www.google.com/search?q=agent+bridge+chrome+extension&hl=en", /agent|bridge|google/i],
  ["bing", "https://www.bing.com/?cc=id", /bing|microsoft|search/i],
];

try {
  let first = true;
  for (const [name, url, expect] of sites) {
    const [nav, navMs] = first ? await timed("new_tab", { url }) : await timed("navigate", { url });
    first = false;
    if (!nav.ok) {
      check(`${name}: opens`, false, nav);
      continue;
    }
    await sleep(1500);
    const [snap, snapMs] = await timed("snapshot", { maxElements: 400 });
    const [rd, rdMs] = await timed("read_text", { maxChars: 20000 });
    const [ev, evMs] = await timed("eval_js", { code: "document.querySelectorAll('*').length" });
    const [shot, shotMs] = await timed("screenshot", { returnBase64: true });
    const [fd, fdMs] = await timed("find", { target: "css=a[href]", max: 5 });
    const [info] = await timed("page_info");
    row(name, "navigate", navMs);
    row(name, "snapshot", snapMs, snap.ok ? `${(snap.data.outline.match(/^\[/gm) || []).length} elements` : snap.error);
    row(name, "read_text", rdMs, rd.ok ? `${rd.data.chars} chars` : rd.error);
    row(name, "eval_js", evMs, ev.ok ? `${ev.data.result} DOM nodes` : ev.error);
    row(name, "screenshot", shotMs, shot.ok ? `${shot.data.mode} ${Math.round(shot.data.base64.length / 1024)} KB` : shot.error);
    row(name, "find", fdMs, fd.ok ? `${fd.data.count} links` : fd.error);
    check(`${name}: snapshot`, snap.ok && /ELEMENTS \(\d+\):/.test(snap.data.outline) && snapMs < 4000, snap.ok ? snapMs : snap);
    check(`${name}: read_text has the expected text`, rd.ok && expect.test(rd.data.text + " " + (rd.data.title || "")), rd.ok ? rd.data.text.slice(0, 80) : rd);
    check(`${name}: eval_js works (CSP / Trusted Types do not block the debugger)`, ev.ok && ev.data.result > 10, ev);
    check(`${name}: screenshot`, shot.ok && shot.data.base64.length > 3000 && shotMs < 4000, shot.ok ? [shot.data.mode, shotMs] : shot);
    check(`${name}: awake and visible`, info.ok && info.data.debugger.awake && info.data.page && info.data.page.visibility === "visible", info.ok ? info.data.page : info);
  }

  // the classic check: search on Bing with fill + Enter, wait for results
  const f = await api("fill", { ...S, target: "css=#sb_form_q", value: "agent bridge chrome extension native messaging" });
  const k = await api("press_key", { ...S, key: "Enter" });
  const w = await api("wait_for", { ...S, url: "/search", timeoutMs: 15000 });
  const w2 = await api("wait_for", { ...S, target: "css=li.b_algo h2", timeoutMs: 15000 });
  const titles = await api("eval_js", { ...S, code: "[...document.querySelectorAll('li.b_algo h2')].slice(0, 5).map(h => h.innerText)" });
  check("bing: fill + Enter + wait_for reaches the results", f.ok && k.ok && w.ok && w2.ok && titles.ok && titles.data.result.length >= 1, { f, k, w, w2, titles });
  console.log("      bing results:", JSON.stringify(titles.ok ? titles.data.result.slice(0, 3) : titles.error));
  await api("close_session", S);
} catch (e) {
  check("no harness exception", false, String(e && e.stack ? e.stack : e));
} finally {
  await h.close();
}
process.exit(summary() ? 0 : 1);
