// Test harness: the REAL Chrome binary with a throwaway profile, the dev copy of
// the extension loaded through CDP (Extensions.loadUnpacked), driven by raw CDP.
//
// Isolation from the live bridge:
//   * the staged extension copy talks to native host "com.agentbridge.host.e2e"
//     (never the installed "com.agentbridge.host" on 127.0.0.1:8765);
//   * with startHost() that name is registered (HKCU, removed on stop) and points
//     at the dev host running on its own port with its own data dir.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { launch, sleep, withTimeout } from "./cdp.mjs";

export { sleep, withTimeout };
export const ROOT = path.resolve(import.meta.dirname, "..", "..");
// The extension folder under test: the source tree, or (AB_EXT_SRC) an unpacked
// release build such as the Chrome Web Store zip, which has no "key" and so
// gets a different id (fine for every suite except fullstack, whose native host
// only admits EXT_ID).
export const EXT_SRC = process.env.AB_EXT_SRC ? path.resolve(process.env.AB_EXT_SRC) : path.join(ROOT, "extension");
export const EXT_VERSION = JSON.parse(fs.readFileSync(path.join(EXT_SRC, "manifest.json"), "utf8")).version;
export const HOST_VERSION = /HOST_VERSION\s*=\s*"([^"]+)"/.exec(fs.readFileSync(path.join(ROOT, "host", "agentbridge_host.py"), "utf8"))[1];
export const EXT_ID = "pmgcomgilkgmiofkfklngddfbilacklk";
export const E2E_HOST_NAME = "com.agentbridge.host.e2e";
export const CHROME = process.env.AB_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
// the Python that runs the dev host in the full-stack suite: AB_PYTHONW, else a
// uv-managed CPython 3.11 if present, else pythonw.exe from PATH
const UV_PY311 = path.join(os.homedir(), "AppData", "Roaming", "uv", "python", "cpython-3.11-windows-x86_64-none", "pythonw.exe");
export const PYTHONW = process.env.AB_PYTHONW || (fs.existsSync(UV_PY311) ? UV_PY311 : "pythonw.exe");
const REG_KEY = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${E2E_HOST_NAME}`;

/* ---------------- results ---------------- */

export function makeChecker(title) {
  const results = [];
  const check = (name, ok, info) => {
    results.push({ name, ok: !!ok });
    let extra = "";
    if (info !== undefined && (!ok || process.env.AB_VERBOSE)) {
      extra = "  " + (typeof info === "string" ? info : JSON.stringify(info)).slice(0, 600);
    }
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra}`);
    return !!ok;
  };
  const summary = () => {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${title}: ${results.length - failed.length}/${results.length} passed`);
    for (const f of failed) console.log(`  FAILED: ${f.name}`);
    return failed.length === 0;
  };
  return { check, summary, results };
}

/* ---------------- extension staging ---------------- */

export function stageExtension(srcDir = EXT_SRC, hostName = E2E_HOST_NAME) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-ext-"));
  fs.cpSync(srcDir, dir, { recursive: true });
  let patched = 0;
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith(".js")) {
        const src = fs.readFileSync(p, "utf8");
        if (src.includes('"com.agentbridge.host"')) {
          fs.writeFileSync(p, src.replaceAll('"com.agentbridge.host"', JSON.stringify(hostName)));
          patched++;
        }
      }
    }
  };
  walk(dir);
  if (!patched) throw new Error("native host name not found in the extension sources (isolation patch failed)");
  return dir;
}

/* ---------------- fixture server ---------------- */

export function startFixtureServer(dir = path.join(ROOT, "test", "fixtures")) {
  const routes = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const dyn = routes.get(url.pathname);
    if (dyn) return dyn(req, res, url);
    const file = path.join(dir, path.normalize(url.pathname).replace(/^[\\/]+/, ""));
    if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("not found");
    }
    const type = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png" }[path.extname(file)] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        port,
        url: (p = "/") => `http://127.0.0.1:${port}${p}`,
        route: (p, fn) => routes.set(p, fn),
        html: (p, body) =>
          routes.set(p, (_req, res) => {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
            res.end(typeof body === "function" ? body() : body);
          }),
        // a browser that stays open (live_verify) keeps idle connections for minutes:
        // without closing them server.close() never calls back
        close: () =>
          new Promise((r) => {
            server.close(r);
            if (server.closeAllConnections) server.closeAllConnections();
          }),
      });
    });
  });
}

/* ---------------- browser ---------------- */

// Default: the same Chrome binary without any window on the desktop
// (--headless=new). Real test windows open in front of whoever is using the
// machine, take their mouse events, and get closed by them mid-test.
// AB_HEADED=1 brings the windows back: that is the full-fidelity run (real
// compositor, window occlusion, a really minimized window) for a moment when
// nobody is working on the machine.
export const HEADLESS = !/^(1|true|yes)$/i.test(process.env.AB_HEADED || "");

export async function startBrowser({ extDir, extraExtensions = [], args = [], width = 1100, height = 820, left = 30, top = 30, timeoutMs = 28000 } = {}) {
  const staged = extDir || stageExtension();
  const L = await launch({
    exe: CHROME,
    transport: "pipe",
    // no --window-size/--window-position: those flags would also force the size of
    // every window the extension opens later (chrome.windows.create)
    // headless: its virtual screen is 800x600 unless told otherwise, and windows are clamped to it
    args: ["--enable-unsafe-extension-debugging", ...(HEADLESS ? ["--headless=new", "--screen-info={1920x1080}"] : []), ...args, "about:blank"],
  });
  const B = L.browser;
  const h = { L, B, extDir: staged, extraIds: [] };
  try {
    const first = (await B.send("Target.getTargets")).targetInfos.find((x) => x.type === "page");
    const { windowId } = await B.send("Browser.getWindowForTarget", { targetId: first.targetId });
    await B.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await B.send("Browser.setWindowBounds", { windowId, bounds: { left, top, width, height } });
    h.firstWindowId = windowId;
  } catch {
    /* cosmetic only */
  }
  const { id } = await B.send("Extensions.loadUnpacked", { path: staged });
  h.extId = id;
  for (const dir of extraExtensions) {
    const r = await B.send("Extensions.loadUnpacked", { path: dir });
    h.extraIds.push(r.id);
  }

  h.targets = async () => (await B.send("Target.getTargets")).targetInfos;

  h.attachSw = async () => {
    const t0 = Date.now();
    for (;;) {
      const t = (await h.targets()).find((x) => x.type === "service_worker" && x.url.startsWith(`chrome-extension://${id}/`));
      if (t) {
        const s = await B.attach(t.targetId);
        try {
          await withTimeout(s.eval("typeof executeCommand"), 4000, "sw probe");
          h.sw = s;
          return s;
        } catch {
          /* worker not ready yet */
        }
      }
      if (Date.now() - t0 > 20000) throw new Error("extension service worker did not start");
      await sleep(200);
    }
  };
  await h.attachSw();

  // run a bridge command exactly like the native host path does
  let deadCalls = 0;
  h.api = async (action, params = {}, { timeout = timeoutMs } = {}) => {
    const expr =
      `(async () => { try { const fn = (typeof runApiCommand === "function") ? runApiCommand : ` +
      `((a, p, t) => executeCommand(a, p, { source: "api", session: (p && p.session) || "api", timeoutMs: t })); ` +
      `return { ok: true, data: await fn(${JSON.stringify(action)}, ${JSON.stringify(params)}, ${Number(timeout)}) }; } ` +
      `catch (e) { return { ok: false, error: String(e && e.message ? e.message : e) }; } })()`;
    try {
      const r = await h.sw.eval(expr, { timeoutMs: timeout + 8000 });
      deadCalls = 0;
      return r;
    } catch (e) {
      // The extension always answers within its own time limit. When the worker
      // itself stops answering, every later call would wait out the full limit and
      // the suite would look hung for an hour: stop after a few in a row.
      if (++deadCalls >= 3) {
        console.log(`FAIL  ABORT: the extension service worker stopped answering (${deadCalls} calls in a row, last: ${action}: ${e.message})`);
        try {
          await withTimeout(L.close(), 15000, "browser close");
        } catch {
          /* best effort */
        }
        process.exit(3);
      }
      return { ok: false, error: `HARNESS: ${e.message}` };
    }
  };
  h.swEval = (expr) => h.sw.eval(expr);

  // independent view of a page (second CDP client next to the extension's chrome.debugger)
  h.page = async (match) => {
    const t = (await h.targets()).find((x) => x.type === "page" && (typeof match === "function" ? match(x) : x.url.includes(match)));
    if (!t) throw new Error("no page target matching " + match);
    const s = await B.attach(t.targetId);
    s.targetId = t.targetId;
    return s;
  };
  h.windowOf = async (targetId) => (await B.send("Browser.getWindowForTarget", { targetId })).windowId;
  h.setWindow = (windowId, bounds) => B.send("Browser.setWindowBounds", { windowId, bounds });

  h.close = async () => {
    await L.close();
    if (!extDir) fs.rmSync(staged, { recursive: true, force: true });
  };
  return h;
}

/* ---------------- dev native host on its own port ---------------- */

export function startHost({ port = 18765, hostPy = path.join(ROOT, "host", "agentbridge_host.py"), config = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-host-"));
  const app = path.join(tmp, "AgentBridge");
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, "config.json"), JSON.stringify({ port, ...config }));
  const bat = path.join(tmp, "run-e2e.bat");
  fs.writeFileSync(bat, `@echo off\r\nset "LOCALAPPDATA=${tmp}"\r\nset "USERPROFILE=${tmp}"\r\n"${PYTHONW.replaceAll("/", "\\")}" "${hostPy}"\r\n`);
  const manifest = path.join(tmp, `${E2E_HOST_NAME}.json`);
  fs.writeFileSync(
    manifest,
    JSON.stringify({ name: E2E_HOST_NAME, description: "Agent Bridge e2e host", path: bat, type: "stdio", allowed_origins: [`chrome-extension://${EXT_ID}/`] }, null, 2)
  );
  execFileSync("reg", ["add", REG_KEY, "/ve", "/t", "REG_SZ", "/d", manifest, "/f"], { stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  const token = () => fs.readFileSync(path.join(app, "token.txt"), "utf8").trim();
  const host = {
    tmp,
    app,
    port,
    base,
    token,
    // LOCALAPPDATA is left alone: the python launcher needs it to find its runtime
    env: () => ({ ...process.env, AGENT_BRIDGE_HOME: app, AGENT_BRIDGE_PORT: String(port), AGENT_BRIDGE_TOKEN: token(), PYTHONIOENCODING: "utf-8" }),
    async status() {
      const r = await fetch(base + "/status", { signal: AbortSignal.timeout(3000) });
      return r.json();
    },
    async cmd(action, params = {}, timeout) {
      const body = { action, params };
      if (timeout) body.timeout = timeout;
      const r = await fetch(base + "/cmd", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bridge-Token": token() },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(((timeout || 30) + 20) * 1000),
      });
      return r.json();
    },
    async waitConnected(ms = 25000) {
      const t0 = Date.now();
      for (;;) {
        try {
          const s = await host.status();
          if (s.connected && s.extension) return s;
        } catch {
          /* not up yet */
        }
        if (Date.now() - t0 > ms) throw new Error("dev host did not come up / extension did not connect");
        await sleep(300);
      }
    },
    log: () => {
      try {
        return fs.readFileSync(path.join(app, "host.log"), "utf8");
      } catch {
        return "";
      }
    },
    // run the CLI client against the dev host (async: the fixture server lives in this process)
    cli(args, { input, timeout = 60000, cwd } = {}) {
      return new Promise((resolve) => {
        const child = spawn("python", [path.join(ROOT, "skill", "scripts", "bridge.py"), ...args], { env: host.env(), cwd });
        let out = "";
        let err = "";
        child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
        child.stderr.setEncoding("utf8").on("data", (d) => (err += d));
        const timer = setTimeout(() => child.kill(), timeout);
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, out: out.replace(/\r\n/g, "\n"), err: err.replace(/\r\n/g, "\n") });
        });
        child.on("error", (e) => {
          clearTimeout(timer);
          resolve({ code: -1, out, err: String(e) });
        });
        if (input != null) child.stdin.write(input);
        child.stdin.end();
      });
    },
    stop() {
      try {
        execFileSync("reg", ["delete", REG_KEY, "/f"], { stdio: "ignore" });
      } catch {
        /* already gone */
      }
      for (let i = 0; i < 10; i++) {
        try {
          fs.rmSync(tmp, { recursive: true, force: true });
          break;
        } catch {
          spawnSync("powershell", ["-NoProfile", "-Command", "Start-Sleep -Milliseconds 400"]);
        }
      }
    },
  };
  return host;
}

export function unregisterE2eHost() {
  try {
    execFileSync("reg", ["delete", REG_KEY, "/f"], { stdio: "ignore" });
  } catch {
    /* not registered */
  }
}
