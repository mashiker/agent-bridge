// Runs every isolated suite in sequence (real Chrome with a throwaway profile,
// dev host on its own port; the live bridge on 127.0.0.1:8765 is never touched).
//   node test/run_all.mjs            # all
//   node test/run_all.mjs host core  # some: host | smoke | core | input | fullstack
//   node test/run_all.mjs --headed   # with real windows (see test/lib/harness.mjs: HEADLESS)
// By default the browser runs headless: no window appears on the desktop. With
// --headed the windows open in front of whoever is working on the machine — only
// for a moment when nobody is, and tell them not to close the windows.
// Each suite writes to its own log file while it runs, so a suite that stalls
// can be read afterwards; a suite that exceeds the limit (AB_SUITE_LIMIT_S,
// default 420 s) is stopped together with its browser.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unregisterE2eHost } from "./lib/harness.mjs";

const here = import.meta.dirname;
const suites = {
  host: ["python", [path.join(here, "host_test.py")]],
  smoke: ["node", [path.join(here, "e2e_smoke.mjs")]],
  core: ["node", [path.join(here, "e2e_core.mjs")]],
  input: ["node", [path.join(here, "e2e_input.mjs")]],
  fullstack: ["node", [path.join(here, "e2e_fullstack.mjs")]],
};
const LIMIT_MS = (Number(process.env.AB_SUITE_LIMIT_S) || 420) * 1000;
const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-testlog-"));

function runSuite(name, cmd, args) {
  return new Promise((resolve) => {
    const logFile = path.join(logDir, `${name}.log`);
    const fd = fs.openSync(logFile, "w");
    const started = Date.now();
    const done = (code, timedOut) => {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
      resolve({ code, timedOut, logFile, started });
    };
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["ignore", fd, fd], env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    } catch (e) {
      fs.writeSync(fd, `could not start: ${e.message}\n`);
      return done(-1, false);
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // the suite's browser and dev host are its children: stop the whole tree
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    }, LIMIT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      fs.writeSync(fd, `could not start: ${e.message}\n`);
      done(-1, false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done(code, timedOut);
    });
  });
}

// what a stopped suite leaves behind: its temp profile / staged extension / host dir
function sweepTemp(since) {
  for (const ent of fs.readdirSync(os.tmpdir(), { withFileTypes: true })) {
    if (!ent.isDirectory() || !/^ab-(cdp|ext|host)-/.test(ent.name)) continue;
    const p = path.join(os.tmpdir(), ent.name);
    try {
      if (fs.statSync(p).birthtimeMs >= since - 2000) fs.rmSync(p, { recursive: true, force: true });
    } catch {
      /* still locked: harmless */
    }
  }
}

const argv = process.argv.slice(2);
if (argv.includes("--headed")) process.env.AB_HEADED = "1";
const pick = argv.filter((a) => !a.startsWith("--"));
const names = pick.length ? pick : Object.keys(suites);
console.log(`browser: ${/^(1|true|yes)$/i.test(process.env.AB_HEADED || "") ? "real windows (headed)" : "headless (no windows on the desktop)"}`);
const summary = [];
for (const name of names) {
  if (!suites[name]) {
    console.log(`unknown suite: ${name}`);
    process.exit(2);
  }
  console.log(`\n================ ${name} ================`);
  const [cmd, args] = suites[name];
  const r = await runSuite(name, cmd, args);
  const lines = fs.readFileSync(r.logFile, "utf8").trim().split(/\r?\n/);
  for (const l of lines.filter((x) => /^FAIL /.test(x))) console.log(l.slice(0, 400));
  const total = [...lines].reverse().find((l) => /\d+\/\d+ passed/.test(l)) || "(no summary line)";
  const secs = ((Date.now() - r.started) / 1000).toFixed(0);
  if (r.timedOut) {
    console.log(`STOPPED after ${secs} s (limit ${LIMIT_MS / 1000} s). Last lines of ${r.logFile}:`);
    for (const l of lines.slice(-15)) console.log("    " + l.slice(0, 300));
    unregisterE2eHost();
    sweepTemp(r.started);
  } else {
    console.log(`${total}   [${secs} s, exit ${r.code}]`);
  }
  summary.push({ name, ok: r.code === 0 && !r.timedOut, total: r.timedOut ? "stopped (time limit)" : total });
}
console.log("\n================ summary ================");
for (const s of summary) console.log(`${s.ok ? "PASS" : "FAIL"}  ${s.name.padEnd(10)} ${s.total}`);
const ok = summary.every((s) => s.ok);
if (ok) fs.rmSync(logDir, { recursive: true, force: true });
else console.log(`\nlogs: ${logDir}`);
process.exit(ok ? 0 : 1);
