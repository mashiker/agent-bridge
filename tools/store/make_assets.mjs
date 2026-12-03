// Chrome Web Store images for Agent Bridge, rendered from the REAL extension:
// headless Chrome with a throwaway profile, the dev host on its own port (the
// live bridge is never involved), a scripted OpenAI-compatible endpoint that
// plays the model, and a demo page on a reserved .example host name.
//
//   node tools/store/make_assets.mjs [outDir]      (default dist/store-assets)
//
// Output: screenshot-1-side-panel.png, screenshot-2-local-api.png,
// screenshot-3-settings.png (1280x800), promo-small-440x280.png,
// promo-marquee-1400x560.png, and the raw captures under raw/.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { startBrowser, startFixtureServer, startHost, unregisterE2eHost, sleep, ROOT, EXT_SRC } from "../../test/lib/harness.mjs";

const OUT = path.resolve(process.argv[2] || path.join(ROOT, "dist", "store-assets"));
const RAW = path.join(OUT, "raw");
fs.mkdirSync(RAW, { recursive: true });
const DEMO_HOST = "support.northwind.example";
const SH = 660; // height of the captured panels; screenshots are 1280x800 with the panels at y=118
const log = (...a) => console.log(...a);

/* ---------------- demo page ---------------- */

const DEMO_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Contact support · Northwind</title>
<style>
*{box-sizing:border-box}body{margin:0;font:15px/1.5 "Segoe UI",system-ui,sans-serif;background:#f4f6fb;color:#1c2433}
header{background:#fff;border-bottom:1px solid #e3e8f0;padding:14px 28px;display:flex;align-items:center;gap:10px}
.logo{width:28px;height:28px;border-radius:7px;background:linear-gradient(135deg,#3b82f6,#6366f1)}
header b{font-size:17px}header nav{margin-left:auto;color:#5b6577;font-size:14px;display:flex;gap:18px}
main{max-width:640px;margin:26px auto;padding:0 20px}h1{font-size:24px;margin:0 0 4px}p.sub{margin:0 0 18px;color:#5b6577}
.card{background:#fff;border:1px solid #e3e8f0;border-radius:12px;padding:22px 24px;box-shadow:0 1px 2px rgba(16,24,40,.04)}
label{display:block;font-weight:600;font-size:13px;margin:0 0 5px;color:#344054}.f{margin-bottom:14px}
input,select,textarea{width:100%;font:inherit;padding:9px 11px;border:1px solid #cfd6e2;border-radius:8px;background:#fff;color:#1c2433}
textarea{min-height:84px;resize:none}.row{display:flex;gap:14px}.row .f{flex:1}
button{background:#2563eb;color:#fff;border:0;border-radius:8px;padding:10px 18px;font:600 15px "Segoe UI",sans-serif;cursor:pointer}
.done{display:none}.done.show{display:block}.ok{display:flex;gap:12px;align-items:center;margin-bottom:12px}
.tick{width:38px;height:38px;border-radius:50%;background:#dcfce7;color:#15803d;display:grid;place-items:center;font-size:22px;font-weight:700}
dl{display:grid;grid-template-columns:110px 1fr;gap:6px 12px;margin:14px 0 0}dt{color:#5b6577}dd{margin:0}
</style></head><body>
<header><div class="logo"></div><b>Northwind</b><nav><span>Products</span><span>Pricing</span><span>Support</span></nav></header>
<main><h1>Contact support</h1><p class="sub">We usually answer within one business day.</p>
<div class="card" id="formCard"><form id="f" onsubmit="event.preventDefault();sent()">
<div class="row"><div class="f"><label for="name">Your name</label><input id="name" name="name" autocomplete="off"></div>
<div class="f"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="off"></div></div>
<div class="f"><label for="topic">Topic</label><select id="topic"><option value="">Choose a topic…</option><option>General question</option><option>Billing</option><option>Technical problem</option></select></div>
<div class="f"><label for="msg">Message</label><textarea id="msg"></textarea></div>
<button type="submit">Send request</button></form></div>
<div class="card done" id="doneCard"><div class="ok"><div class="tick">✓</div><div><b style="font-size:18px">Request received</b><div class="sub" style="color:#5b6577">Ticket #4821 · we have emailed you a copy</div></div></div>
<dl><dt>Name</dt><dd id="dName"></dd><dt>Email</dt><dd id="dEmail"></dd><dt>Topic</dt><dd id="dTopic"></dd><dt>Message</dt><dd id="dMsg"></dd></dl></div>
</main>
<script>
function sent(){const v=(id)=>document.getElementById(id).value;
document.getElementById("dName").textContent=v("name");document.getElementById("dEmail").textContent=v("email");
document.getElementById("dTopic").textContent=v("topic");document.getElementById("dMsg").textContent=v("msg");
document.getElementById("formCard").style.display="none";document.getElementById("doneCard").classList.add("show");}
</script></body></html>`;

/* ---------------- scripted model (plays an OpenAI-compatible endpoint) ---------------- */

const PROMPT = "Send a Billing request for Dana Putri (dana@example.com): “Please resend my December invoice.”";
const PANEL_URL = `http://${DEMO_HOST}/`;
const call = (name, args) => ({ id: `call_${name}_${Math.random().toString(36).slice(2, 8)}`, type: "function", function: { name, arguments: JSON.stringify(args) } });
function scriptedTurn(messages) {
  const tools = messages.filter((m) => m.role === "tool").length;
  const steps = [
    [0, [call("new_tab", { url: PANEL_URL })]],
    [1, [call("snapshot", {})]],
    [
      2,
      [
        call("fill", { target: "css=#name", value: "Dana Putri" }),
        call("fill", { target: "css=#email", value: "dana@example.com" }),
        call("fill", { target: "css=#topic", value: "Billing" }),
        call("fill", { target: "css=#msg", value: "Please resend my December invoice." }),
      ],
    ],
    [6, [call("click", { target: "text=Send request" })]],
    [7, [call("wait_for", { text: "Request received" })]],
  ];
  const hit = steps.find(([n]) => n === tools);
  if (hit) return { role: "assistant", content: null, tool_calls: hit[1] };
  return { role: "assistant", content: "Done. I filled in the form and sent it. The page confirms **Request received**, ticket **#4821**." };
}

function startModel() {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Access-Control-Allow-Origin", "*");
      if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "demo-model" }] }));
      const { messages = [] } = JSON.parse(body || "{}");
      const message = scriptedTurn(messages);
      setTimeout(() => res.end(JSON.stringify({ id: "demo", object: "chat.completion", model: "demo-model", choices: [{ index: 0, finish_reason: message.tool_calls ? "tool_calls" : "stop", message }] })), 120);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ base: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() })));
}

/* ---------------- capture helpers ---------------- */

async function capture(pg, width, height, file) {
  await pg.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(350);
  const { data } = await pg.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(RAW, file), Buffer.from(data, "base64"));
  return `data:image/png;base64,${data}`;
}

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

/* ---------------- composition ---------------- */

const ICON = `data:image/png;base64,${fs.readFileSync(path.join(EXT_SRC, "icons", "icon128.png")).toString("base64")}`;
const BASE_CSS = `*{box-sizing:border-box}html,body{margin:0}body{width:{W}px;height:{H}px;overflow:hidden;font-family:"Segoe UI",system-ui,sans-serif;
background:radial-gradient(1200px 600px at 85% -10%,#12324a 0%,rgba(11,18,32,0) 60%),linear-gradient(160deg,#0b1220 0%,#0d1729 60%,#0b1220 100%);color:#e6edf7}
.h1{font-size:34px;font-weight:700;letter-spacing:-.3px}.h2{font-size:18px;color:#9fb2cc;margin-top:6px}
.shot{border-radius:12px;overflow:hidden;box-shadow:0 18px 50px rgba(0,0,0,.45),0 0 0 1px rgba(255,255,255,.07);position:absolute}
.shot img{display:block}.chip{position:absolute;font-size:13px;font-weight:600;color:#a7f3d0;background:rgba(11,18,32,.88);border:1px solid rgba(16,185,129,.6);padding:4px 12px;border-radius:999px;box-shadow:0 4px 14px rgba(0,0,0,.25)}`;
const page = (w, h, body, css = "") => `<!doctype html><html><head><meta charset="utf-8"><style>${BASE_CSS.replace("{W}", w).replace("{H}", h)}${css}</style></head><body>${body}</body></html>`;

async function renderTo(h, srv, route, html, w, h2, file) {
  srv.html(route, html);
  const url = srv.url(route);
  await h.swEval(`chrome.windows.create({ url: ${JSON.stringify(url)}, focused: false, width: ${w}, height: ${h2} }).then(() => 1)`);
  let pg = null;
  for (let i = 0; i < 40 && !pg; i++) {
    await sleep(150);
    pg = await h.page(route).catch(() => null);
  }
  if (!pg) throw new Error("render page did not open: " + route);
  await pg.send("Emulation.setDeviceMetricsOverride", { width: w, height: h2, deviceScaleFactor: 1, mobile: false });
  await pg.eval("Promise.all([...document.images].map(i => i.decode().catch(() => null))).then(() => document.fonts.ready).then(() => 1)");
  await sleep(250);
  const { data } = await pg.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(OUT, file), Buffer.from(data, "base64"));
  log("wrote", path.join(OUT, file));
}

/* ---------------- run ---------------- */

unregisterE2eHost();
const srv = await startFixtureServer();
srv.html("/", DEMO_PAGE);
srv.html("/contact", DEMO_PAGE);
const model = await startModel();
const host = startHost({ port: 18765 });
const h = await startBrowser({ args: [`--host-resolver-rules=MAP ${DEMO_HOST} 127.0.0.1:${srv.port}`] });
try {
  await host.waitConnected(30000);

  // 1. side panel run, for real: the scripted model drives the extension
  await h.swEval(`chrome.storage.local.set({ settings: { baseUrl: ${JSON.stringify(model.base)}, apiKey: "", model: "demo-model", maxSteps: 12 } }).then(() => 1)`);
  const winB = await h.swEval(`chrome.windows.create({ url: "about:blank", focused: false, width: 800, height: ${SH} }).then((w) => w.id)`);
  await h.swEval(`chrome.windows.create({ url: chrome.runtime.getURL("sidepanel.html"), focused: true, width: 380, height: ${SH} }).then(() => 1)`);
  let panel = null;
  for (let i = 0; i < 40 && !panel; i++) {
    await sleep(150);
    panel = await h.page("sidepanel.html").catch(() => null);
  }
  await panel.send("Emulation.setDeviceMetricsOverride", { width: 380, height: SH, deviceScaleFactor: 1, mobile: false });
  await sleep(800); // let the panel pick up its own window id first, then point it at window B
  await panel.eval(`panelWindowId = ${winB}; document.getElementById("settings").classList.add("hidden"); 1`);
  await panel.eval(`document.getElementById("input").value = ${JSON.stringify(PROMPT)}; document.getElementById("btnSend").click(); 1`);
  const t0 = Date.now();
  for (;;) {
    const done = await panel.eval(`[...document.querySelectorAll(".msg.assistant .bubble")].some((b) => b.textContent.includes("Request received"))`);
    if (done) break;
    if (Date.now() - t0 > 60000) throw new Error("the side panel run did not finish: " + (await panel.eval("document.body.innerText.slice(-600)")));
    await sleep(300);
  }
  await sleep(500);
  const shotPanel = await capture(panel, 380, SH, "panel-run.png");
  const demo = await h.page((t) => t.url === PANEL_URL);
  const shotDemo = await capture(demo, 800, SH, "page-after-panel.png");

  // 3. the settings, with an everyday endpoint filled in (display only, nothing
  // saved); the chat area below is left empty (its centred welcome text would be cut)
  await panel.eval(`document.getElementById("btnClear").click(); 1`);
  await sleep(200);
  await panel.eval(`document.getElementById("settings").classList.remove("hidden");
    document.getElementById("empty").classList.add("hidden");
    document.getElementById("inBase").value = "http://127.0.0.1:11434/v1";
    document.getElementById("inModel").value = "llama3.1:8b"; document.querySelector("main").scrollTop = 0; 1`);
  const shotSettings = await capture(panel, 380, SH, "panel-settings.png");

  // 2. the same task from the command line, against the local API (real output)
  const cli = async (...args) => {
    const r = await host.cli(args);
    return (r.out || r.err).replace(/\r/g, "").trimEnd();
  };
  const url2 = `http://${DEMO_HOST}/contact`;
  const transcript = [];
  // --json output of a command, shown minified on one line (truncated with …)
  const compact = (out, max = 84) => {
    let o;
    try {
      o = JSON.parse(out);
    } catch {
      return out.split("\n")[0];
    }
    const s = JSON.stringify({ ok: o.ok, data: o.data }).replace(/":/g, '": ').replace(/,"/g, ', "');
    return s.length > max ? s.slice(0, max) + " …" : s;
  };
  const run = async (args, { keep = 99, json = false } = {}) => {
    const out = await cli(...args);
    let shown = out;
    if (json) shown = compact(out);
    else {
      const lines = out.split("\n");
      shown = lines.slice(0, keep).join("\n") + (lines.length > keep ? "\n…" : "");
    }
    transcript.push({ cmd: "python bridge.py " + args.map((a) => (/[\s"#=]/.test(a) ? JSON.stringify(a) : a)).join(" "), out: shown, raw: out });
  };
  await run(["status"], { keep: 6 });
  await run(["new-tab", url2, "--json"], { json: true });
  await run(["snapshot", "--max", "7"], { keep: 10 });
  await run(["fill", "css=#name", "Dana Putri", "--json"], { json: true });
  await cli("fill", "css=#email", "dana@example.com");
  await cli("fill", "css=#topic", "Billing");
  await cli("fill", "css=#msg", "Please resend my December invoice.");
  transcript.push({ cmd: "  … email, topic and message the same way", out: "", note: true });
  await run(["click", "text=Send request", "--real", "--json"], { json: true });
  await run(["wait-for", "--text", "Request received", "--json"], { json: true });
  fs.writeFileSync(path.join(RAW, "cli-transcript.json"), JSON.stringify(transcript, null, 1));
  const demo2 = await h.page((t) => t.url === url2);
  const shotDemo2 = await capture(demo2, 520, SH, "page-after-cli.png");

  /* ---- compose ---- */
  await renderTo(
    h,
    srv,
    "/compose-1",
    page(
      1280,
      800,
      `<div style="position:absolute;left:48px;top:34px"><div class="h1">Ask in the side panel. The agent works in its own tab.</div>
       <div class="h2">Any OpenAI-compatible model reads the page, fills the form and sends it while you keep browsing.</div></div>
       <div class="shot" style="left:48px;top:118px;width:800px;height:${SH}px"><img src="${shotDemo}" width="800" height="${SH}"></div>
       <div class="chip" style="left:64px;top:${118 + SH - 44}px">Agent Bridge tab group</div>
       <div class="shot" style="left:872px;top:118px;width:380px;height:${SH}px"><img src="${shotPanel}" width="380" height="${SH}"></div>`
    ),
    1280,
    800,
    "screenshot-1-side-panel.png"
  );

  const term = transcript
    .map((t) => (t.note ? `<div class="note">${esc(t.cmd)}</div>` : `<div><span class="pr">$</span> ${esc(t.cmd)}</div>${t.out ? `<pre>${esc(t.out)}</pre>` : ""}`))
    .join("");
  await renderTo(
    h,
    srv,
    "/compose-2",
    page(
      1280,
      800,
      `<div style="position:absolute;left:48px;top:34px"><div class="h1">Or drive it from your own agents and scripts.</div>
       <div class="h2">A local HTTP API on 127.0.0.1 (token-protected) and a command-line client. Same commands, same tab groups.</div></div>
       <div class="shot term" style="left:48px;top:118px;width:660px;height:${SH}px"><div class="bar"><i></i><i></i><i></i><span>Terminal</span></div><div class="tx">${term}</div></div>
       <div class="shot" style="left:732px;top:118px;width:520px;height:${SH}px"><img src="${shotDemo2}" width="520" height="${SH}"></div>
       <div class="chip" style="left:748px;top:${118 + SH - 44}px">Agent API window</div>`,
      `.term{background:#0a0f1a}.bar{height:34px;background:#111a2c;display:flex;align-items:center;gap:7px;padding:0 12px;border-bottom:1px solid #1e2a40}
       .bar i{width:11px;height:11px;border-radius:50%;background:#334155}.bar span{margin-left:8px;color:#7f93ad;font-size:12px}
       .tx{padding:14px 16px;font:13px/1.45 Consolas,"Cascadia Mono",monospace;color:#d7e3f4}.tx pre{margin:2px 0 10px;color:#93a7c2;font:inherit;white-space:pre-wrap}
       .pr{color:#34d399}.note{color:#64748b;margin:0 0 10px}`
    ),
    1280,
    800,
    "screenshot-2-local-api.png"
  );

  const bullets = [
    ["Any OpenAI-compatible model", "Ollama, LM Studio, OpenAI, OpenRouter or your own router."],
    ["Works in the background", "Agent tabs keep working as background tabs and in minimized windows. Nothing jumps to the front."],
    ["Your tabs stay yours", "Each agent works in its own tab group. Several agents can work at once."],
    ["No account, no server", "Page content goes only to the endpoint you choose, or to programs on your own computer."],
  ]
    .map(([t, d]) => `<div class="b"><div class="dot"></div><div><div class="bt">${esc(t)}</div><div class="bd">${esc(d)}</div></div></div>`)
    .join("");
  await renderTo(
    h,
    srv,
    "/compose-3",
    page(
      1280,
      800,
      `<div style="position:absolute;left:48px;top:34px"><div class="h1">Your model, your browser, your rules.</div>
       <div class="h2">Set it up once in the side panel settings.</div></div>
       <div style="position:absolute;left:48px;top:150px;width:720px">${bullets}</div>
       <div class="shot" style="left:872px;top:118px;width:380px;height:${SH}px"><img src="${shotSettings}" width="380" height="${SH}"></div>`,
      `.b{display:flex;gap:16px;margin:0 0 30px}.dot{flex:none;width:14px;height:14px;border-radius:50%;background:#10b981;margin-top:9px;box-shadow:0 0 0 5px rgba(16,185,129,.15)}
       .bt{font-size:24px;font-weight:650}.bd{font-size:17px;color:#9fb2cc;margin-top:4px;max-width:640px}`
    ),
    1280,
    800,
    "screenshot-3-settings.png"
  );

  await renderTo(
    h,
    srv,
    "/promo-small",
    page(
      440,
      280,
      `<div style="position:absolute;left:30px;top:50%;transform:translateY(-50%);display:flex;align-items:center;gap:20px">
       <img src="${ICON}" width="96" height="96" style="border-radius:20px;box-shadow:0 10px 30px rgba(0,0,0,.4)">
       <div><div style="font-size:34px;font-weight:700;letter-spacing:-.4px">Agent Bridge</div>
       <div style="font-size:16px;color:#a7f3d0;margin-top:6px;max-width:250px">AI agents in your own browser</div></div></div>`
    ),
    440,
    280,
    "promo-small-440x280.png"
  );

  await renderTo(
    h,
    srv,
    "/promo-marquee",
    page(
      1400,
      560,
      `<div style="position:absolute;left:80px;top:50%;transform:translateY(-50%);display:flex;align-items:center;gap:34px">
       <img src="${ICON}" width="150" height="150" style="border-radius:30px;box-shadow:0 16px 40px rgba(0,0,0,.45)">
       <div><div style="font-size:58px;font-weight:700;letter-spacing:-.8px">Agent Bridge</div>
       <div style="font-size:24px;color:#a7f3d0;margin-top:8px">AI agents in your own browser</div>
       <div style="font-size:19px;color:#9fb2cc;margin-top:18px">Side panel chat with any OpenAI-compatible model · local API for your own agents</div></div></div>
       <div class="shot" style="right:80px;top:60px;width:254px;height:441px"><img src="${shotPanel}" width="254" height="441"></div>`
    ),
    1400,
    560,
    "promo-marquee-1400x560.png"
  );
  log("done:", OUT);
} catch (e) {
  console.error("FAILED:", e && e.stack ? e.stack : e);
  process.exitCode = 1;
} finally {
  await h.close();
  host.stop();
  model.close();
  await srv.close();
  unregisterE2eHost();
}
