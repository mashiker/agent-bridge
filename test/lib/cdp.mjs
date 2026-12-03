// Minimal raw CDP client (Node >= 22). No dependencies.
// Two transports: WebSocket (--remote-debugging-port) and pipe
// (--remote-debugging-pipe, needed for Extensions.loadUnpacked in branded Chrome).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function withTimeout(p, ms, label = "op") {
  let t;
  const guard = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, guard]).finally(() => clearTimeout(t));
}

// A CDP call that never answers (page blocked by a dialog, target gone, browser
// stuck) must fail the test, not hang the whole suite.
const CALL_TIMEOUT_MS = Number(process.env.AB_CDP_TIMEOUT_MS) || 90000;

function makeClient(sendRaw, closeRaw) {
  let seq = 0;
  const pending = new Map();
  const listeners = new Set();
  const client = {
    send(method, params = {}, sessionId, timeoutMs = CALL_TIMEOUT_MS) {
      if (client.closed) return Promise.reject(new Error("cdp transport closed"));
      const id = ++seq;
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          if (!pending.delete(id)) return;
          rej(new Error(`cdp ${method} got no answer within ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, { res, rej, method, timer });
        try {
          sendRaw(JSON.stringify(msg));
        } catch (e) {
          pending.delete(id);
          clearTimeout(timer);
          rej(e);
        }
      });
    },
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    session(sessionId) {
      return {
        sessionId,
        send: (method, params = {}, timeoutMs) => client.send(method, params, sessionId, timeoutMs),
        on: (fn) => client.on((m) => m.sessionId === sessionId && fn(m)),
        async eval(expression, { awaitPromise = true, timeoutMs } = {}) {
          const r = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, sessionId, timeoutMs);
          if (r.exceptionDetails) throw new Error("eval: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
          return r.result.value;
        },
      };
    },
    async attach(targetId) {
      const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
      return client.session(sessionId);
    },
    close() {
      try {
        closeRaw();
      } catch {}
    },
    _onMessage(text) {
      let m;
      try {
        m = JSON.parse(text);
      } catch {
        return;
      }
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.error) p.rej(new Error(`${p.method}: ${m.error.message}`));
        else p.res(m.result);
      } else if (!m.id) {
        for (const fn of listeners) fn(m);
      }
    },
    _onClose() {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.rej(new Error("cdp transport closed"));
      }
      pending.clear();
      client.closed = true;
    },
  };
  return client;
}

export function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const client = makeClient(
      (s) => ws.send(s),
      () => ws.close()
    );
    ws.addEventListener("open", () => resolve(client));
    ws.addEventListener("error", (e) => reject(new Error("ws error: " + (e.message || e.type))));
    ws.addEventListener("message", (ev) => client._onMessage(ev.data));
    ws.addEventListener("close", () => client._onClose());
  });
}

function connectPipe(child) {
  const w = child.stdio[3];
  const r = child.stdio[4];
  const client = makeClient(
    (s) => w.write(s + "\0"),
    () => w.end()
  );
  let buf = Buffer.alloc(0);
  r.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const i = buf.indexOf(0);
      if (i < 0) break;
      const text = buf.subarray(0, i).toString("utf8");
      buf = buf.subarray(i + 1);
      client._onMessage(text);
    }
  });
  r.on("close", () => client._onClose());
  w.on("error", () => {});
  return client;
}

// transport: "pipe" (default) or "ws"
export async function launch({ exe, args = [], profile, transport = "pipe" } = {}) {
  const dir = profile || fs.mkdtempSync(path.join(os.tmpdir(), "ab-cdp-"));
  const base = [`--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check", "--disable-search-engine-choice-screen"];
  let child;
  let browser;
  let port = null;
  if (transport === "pipe") {
    child = spawn(exe, [...base, "--remote-debugging-pipe", ...args], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    browser = connectPipe(child);
    await withTimeout(browser.send("Browser.getVersion"), 20000, "browser start");
  } else {
    child = spawn(exe, [...base, "--remote-debugging-port=0", ...args], { stdio: "ignore" });
    const portFile = path.join(dir, "DevToolsActivePort");
    const t0 = Date.now();
    while (!fs.existsSync(portFile)) {
      if (Date.now() - t0 > 20000) throw new Error("DevToolsActivePort not written");
      await sleep(100);
    }
    await sleep(150);
    const [p, wsPath] = fs.readFileSync(portFile, "utf8").trim().split("\n");
    port = Number(p);
    browser = await connectWs(`ws://127.0.0.1:${p}${wsPath}`);
  }
  let closed = false;
  return {
    child,
    dir,
    port,
    browser,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await withTimeout(browser.send("Browser.close"), 3000, "Browser.close");
      } catch {}
      browser.close();
      await sleep(1200);
      try {
        child.kill();
      } catch {}
      for (let i = 0; i < 12; i++) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          break;
        } catch {
          await sleep(500);
        }
      }
    },
  };
}
