"""Tests for the native host (host/agentbridge_host.py).

The host is started the way a browser starts it (stdin/stdout = pipes carrying
length-prefixed JSON) with LOCALAPPDATA/USERPROFILE pointed at a temp dir, so it
uses its own port, token, log and screenshot folder and never touches the live
bridge on 127.0.0.1:8765. This script plays the extension.

    python test/host_test.py            # all groups, both Pythons if present
    python test/host_test.py handover   # one group: hardening | features | handover
"""
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOST_PY = os.path.join(ROOT, "host", "agentbridge_host.py")
with open(HOST_PY, encoding="utf-8") as _f:
    HOST_V = __import__("re").search(r'^HOST_VERSION = "([^"]+)"', _f.read(), __import__("re").M).group(1)
PY311 = os.environ.get("AB_PYTHONW", os.path.join(os.path.expanduser("~"), "AppData", "Roaming", "uv", "python", "cpython-3.11-windows-x86_64-none", "pythonw.exe"))
PY_SYS = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
STATUS_ACCESS_VIOLATION = 0xC0000005
# 1x1 transparent PNG
PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg=="

results = []


def check(name, ok, info=""):
    results.append((name, bool(ok)))
    extra = ""
    if not ok or os.environ.get("AB_VERBOSE"):
        extra = "  " + str(info)[:700]
    print(("PASS  " if ok else "FAIL  ") + name + extra, flush=True)
    return bool(ok)


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def http(port, method, path, payload=None, token=None, timeout=10):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data, method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("X-Bridge-Token", token)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return json.loads(e.read().decode())


def wait_for(fn, seconds=8.0, step=0.15):
    t0 = time.time()
    while time.time() - t0 < seconds:
        try:
            v = fn()
            if v:
                return v
        except Exception:
            pass
        time.sleep(step)
    return None


class Sandbox:
    """A private data dir (LOCALAPPDATA) shared by the hosts of one scenario."""

    def __init__(self, config=None):
        self.tmp = tempfile.mkdtemp(prefix="abhost-")
        self.app = os.path.join(self.tmp, "AgentBridge")
        os.makedirs(self.app)
        self.port = free_port()
        cfg = {"port": self.port}
        cfg.update(config or {})
        with open(os.path.join(self.app, "config.json"), "w", encoding="utf-8") as f:
            json.dump(cfg, f)

    def token(self):
        with open(os.path.join(self.app, "token.txt"), encoding="utf-8") as f:
            return f.read().strip()

    def log(self):
        try:
            with open(os.path.join(self.app, "host.log"), encoding="utf-8", errors="replace") as f:
                return f.read()
        except OSError:
            return ""

    def status(self, auth=False):
        return http(self.port, "GET", "/status", token=self.token() if auth else None, timeout=3)

    def cmd(self, action, params=None, timeout=None, http_timeout=20):
        body = {"action": action, "params": params or {}}
        if timeout is not None:
            body["timeout"] = timeout
        return http(self.port, "POST", "/cmd", body, self.token(), timeout=http_timeout)

    def cleanup(self):
        for _ in range(10):
            try:
                shutil.rmtree(self.tmp)
                return
            except OSError:
                time.sleep(0.3)


class FakeBrowser:
    """Starts the host like a browser does and plays the extension."""

    def __init__(self, box, pyw=PY311, browser="chrome", stderr_mode="devnull", hello=True):
        self.box = box
        self.cmds = []
        self.msgs = []
        self.garbage = []
        self.reply_delay = 0.0
        env = dict(os.environ, LOCALAPPDATA=box.tmp, USERPROFILE=box.tmp)
        args = [pyw, HOST_PY]
        err = subprocess.DEVNULL
        wfd = None
        if stderr_mode == "broken":
            r, wfd = os.pipe()
            os.close(r)
            err = wfd
        elif stderr_mode == "none":
            args = [pyw, "-c", f"import sys, runpy; sys.stderr = None; runpy.run_path({HOST_PY!r}, run_name='__main__')"]
        elif stderr_mode == "stray":
            boot = ("import sys, runpy, threading; "
                    "threading.Timer(1.0, lambda: (print('stray-stdout', flush=True), "
                    "print('stray-stderr', file=sys.stderr, flush=True))).start(); "
                    f"runpy.run_path({HOST_PY!r}, run_name='__main__')")
            args = [pyw, "-c", boot]
        self.p = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=err, env=env)
        if wfd is not None:
            os.close(wfd)
        threading.Thread(target=self._reader, daemon=True).start()
        if hello:
            self.send({"kind": "hello", "ext": "agent-bridge", "version": "0.3.0", "id": "harness", "browser": browser})

    def send(self, obj):
        data = json.dumps(obj).encode("utf-8")
        self.p.stdin.write(len(data).to_bytes(4, "little") + data)
        self.p.stdin.flush()

    def _answer(self, m):
        action = m.get("action")
        params = m.get("params") or {}
        if action == "fail_me":
            return {"kind": "cmd_result", "id": m["id"], "ok": False, "error": "boom from the extension"}
        if action == "fail_surrogate":
            # an error text cut in the middle of an emoji: a lone UTF-16 surrogate
            return {"kind": "cmd_result", "id": m["id"], "ok": False, "error": "covered by <div> \"promo \ud83d"}

        def shot(p):
            d = {"base64": PNG_B64, "tabId": 7}
            if p.get("format") == "jpeg":
                d["format"] = "jpeg"
            return d

        if action == "screenshot" and params.get("toHost"):
            data = shot(params)
        elif action == "batch":
            res = []
            for step in params.get("steps") or []:
                sp = step.get("params") or {}
                if step.get("action") == "screenshot" and sp.get("toHost"):
                    res.append({"ok": True, "data": shot(sp), "ms": 1})
                else:
                    res.append({"ok": True, "data": {"echo": step.get("action"), "params": sp}, "ms": 1})
            data = {"completed": len(res), "total": len(res), "failedAt": None, "results": res}
        else:
            data = {"echo": action, "params": params, "timeout_ms": m.get("timeout_ms")}
        return {"kind": "cmd_result", "id": m["id"], "ok": True, "data": data}

    def _reader(self):
        out = self.p.stdout
        while True:
            hdr = out.read(4)
            if len(hdr) < 4:
                return
            n = int.from_bytes(hdr, "little")
            if n <= 0 or n > 1024 * 1024:
                self.garbage.append((hdr + out.read(120)).decode("latin-1"))
                return
            body = out.read(n)
            try:
                m = json.loads(body.decode("utf-8"))
            except Exception:
                self.garbage.append(body[:120].decode("latin-1"))
                return
            self.msgs.append(m)
            if m.get("kind") == "cmd":
                self.cmds.append(m)
                if self.reply_delay:
                    time.sleep(self.reply_delay)
                try:
                    self.send(self._answer(m))
                except OSError:
                    return

    def alive(self):
        return self.p.poll() is None

    def close(self):
        """The browser goes away: stdin closes, the host must exit cleanly."""
        try:
            self.p.stdin.close()
        except OSError:
            pass
        try:
            rc = self.p.wait(timeout=6)
        except subprocess.TimeoutExpired:
            self.p.kill()
            rc = "hung-killed"
        if isinstance(rc, int) and rc < 0:
            rc &= 0xFFFFFFFF
        return rc


# ---------------------------------------------------------------- hardening

def group_hardening(pythons):
    for label, pyw in pythons:
        for mode in ("devnull", "broken", "none", "stray"):
            box = Sandbox()
            b = FakeBrowser(box, pyw=pyw, stderr_mode=mode)
            st = wait_for(lambda: box.status(), 6)
            ok_cmd = None
            if st:
                ok_cmd = box.cmd("list_tabs", timeout=5).get("ok")
            time.sleep(2.2)  # past the stray print
            alive = b.alive()
            rc = b.close()
            crash = ""
            try:
                with open(os.path.join(box.app, "crash.log"), encoding="utf-8", errors="replace") as f:
                    crash = f.read()
            except OSError:
                pass
            check(f"hardening {label} stderr={mode}: serves, survives, exits 0, clean channel",
                  bool(st and st.get("connected")) and ok_cmd is True and alive and rc == 0 and not b.garbage and "Fatal" not in crash,
                  {"status": bool(st), "cmd": ok_cmd, "alive": alive, "rc": hex(rc) if isinstance(rc, int) else rc, "garbage": b.garbage, "log": box.log()[-400:]})
            if mode == "stray":
                check(f"hardening {label}: stray prints went to host.log", "[stdout] stray-stdout" in box.log() and "[stderr] stray-stderr" in box.log(), box.log()[-300:])
            box.cleanup()


# ---------------------------------------------------------------- features

def group_features(pyw):
    box = Sandbox()
    b = FakeBrowser(box, pyw=pyw, browser="chrome")
    st = wait_for(lambda: box.status(), 6)
    check(f"status: version {HOST_V}, browser, connected", bool(st) and st["host"]["version"] == HOST_V and st["browser"] == "chrome" and st["connected"] is True and st["extension"]["version"] == "0.3.0", st)
    check("host greets the extension with its version", wait_for(lambda: any(m.get("kind") == "host_hello" and m.get("version") == HOST_V for m in b.msgs), 3), b.msgs)

    r = box.cmd("eval_js", {"code": "1", "session": "bot-a"})
    check("cmd round trip keeps the envelope", r.get("ok") is True and r["data"]["echo"] == "eval_js" and isinstance(r.get("elapsed_ms"), int), r)
    st = box.status(auth=True)
    check("status (with the token) reports the last command and a counter", st.get("commands", 0) >= 1 and st["last_cmd"]["action"] == "eval_js" and st["last_cmd"]["session"] == "bot-a", st)
    anon = box.status()
    check("status without the token: liveness and versions only", anon.get("connected") is True and anon["host"]["version"] == HOST_V and anon["browser"] == "chrome" and "last_cmd" not in anon and "commands" not in anon, anon)
    # a request that names another host (a page that rebound its domain to 127.0.0.1) is refused
    import http.client as _hc
    conn = _hc.HTTPConnection("127.0.0.1", box.port, timeout=3)
    conn.request("GET", "/status", headers={"Host": "evil.example:%d" % box.port})
    resp = conn.getresponse()
    body = resp.read()
    conn.close()
    check("requests addressed to a foreign host name are refused (DNS rebinding)", resp.status == 403, (resp.status, body[:80]))
    conn = _hc.HTTPConnection("127.0.0.1", box.port, timeout=3)
    conn.request("GET", "/status", headers={"Host": "evil.example:%d" % box.port})
    conn.getresponse().read()
    conn.close()
    refused = box.log().count("refused a request addressed to Host 'evil.example'")
    check("...and the refusal is logged once per name, with the way to allow it", refused == 1 and "allowedHosts" in box.log(), (refused, box.log()[-300:]))
    conn = _hc.HTTPConnection("127.0.0.1", box.port, timeout=3)
    conn.request("GET", "/status", headers={"Host": "localhost:%d" % box.port})
    ok_local = conn.getresponse().status
    conn.close()
    check("localhost is accepted as host name", ok_local == 200, ok_local)

    r = box.cmd("status")
    check("POST /cmd status works (was: Unknown action)", r.get("ok") is True and r["data"]["host"]["version"] == HOST_V and r["data"]["bridge"]["echo"] == "status", r)
    r = http(box.port, "POST", "/cmd", {"action": "list_tabs"}, "wrong-token")
    check("wrong token is refused", r.get("ok") is False and "X-Bridge-Token" in r.get("error", ""), r)

    # timeouts
    r = box.cmd("wait_for", {"text": "x", "timeoutMs": 40000})
    check("timeoutMs extends the request timeout", r["data"]["timeout_ms"] >= 43000, r["data"]["timeout_ms"])
    r = box.cmd("eval_js", {"code": "1"}, timeout=200)
    check("explicit timeout up to 600 s is honoured", r["data"]["timeout_ms"] == 200000, r["data"]["timeout_ms"])
    r = box.cmd("eval_js", {"code": "1"}, timeout=5000)
    check("timeout is capped at 600 s", r["data"]["timeout_ms"] == 600000, r["data"]["timeout_ms"])
    r = box.cmd("eval_js", {"code": "1"})
    check("default timeout stays 30 s", r["data"]["timeout_ms"] == 30000, r["data"]["timeout_ms"])

    # too large for native messaging: immediate, clear error
    t0 = time.time()
    r = box.cmd("type_text", {"text": "x" * 950_000}, http_timeout=40)
    check("oversized request fails at once with a clear error", r.get("ok") is False and "too large" in r.get("error", "") and time.time() - t0 < 3, (r, time.time() - t0))
    check("host still serves after the oversized request", box.cmd("eval_js", {"code": "2"}).get("ok") is True)

    # upload paths
    updir = os.path.join(box.tmp, "up dir")
    os.makedirs(updir)
    real = os.path.join(updir, "bukti potong.pdf")
    with open(real, "w", encoding="utf-8") as f:
        f.write("isi")
    n_before = len(b.cmds)
    r = box.cmd("upload_file", {"path": os.path.join(updir, "tidak-ada.pdf"), "target": "css=#f"})
    check("upload of a missing file is refused before it reaches the browser", r.get("ok") is False and "file not found" in r.get("error", "") and len(b.cmds) == n_before, r)
    r = box.cmd("upload_file", {"path": "relatif/berkas.pdf", "target": "css=#f"})
    check("relative upload path is refused", r.get("ok") is False and "must be absolute" in r.get("error", ""), r)
    msys = "/" + real[0].lower() + real[2:].replace("\\", "/")
    r = box.cmd("upload_file", {"path": msys, "target": "css=#f"})
    check("Git-Bash style path (/c/dir/file) becomes a Windows path", r.get("ok") is True and r["data"]["params"]["path"] == real, (msys, r))
    r = box.cmd("upload_file", {"paths": [real.replace("\\", "/"), real], "target": "css=#f"})
    check("paths: every entry is normalized", r.get("ok") is True and r["data"]["params"]["paths"] == [real, real] and r["data"]["params"]["path"] == real, r)

    # screenshots
    r = box.cmd("screenshot", {"filename": "t/e:st"})
    r2 = box.cmd("screenshot", {"filename": "t/e:st"})
    d, d2 = r.get("data") or {}, r2.get("data") or {}
    check("screenshot: host writes the file, unique names, no base64 left", os.path.isfile(d.get("file", "")) and d["file"].startswith(box.tmp) and d["path"].endswith("t_e_st.png") and d2["path"].endswith("t_e_st (1).png") and "base64" not in d and d["bytes"] > 0, (d, d2))
    r = box.cmd("screenshot", {"filename": "foto.png", "format": "jpeg"})
    check("jpeg screenshot gets a .jpg name even when .png was asked", (r.get("data") or {}).get("path", "").endswith("foto.jpg"), r)
    r = box.cmd("screenshot", {"returnBase64": True})
    check("returnBase64 is passed through untouched", r.get("ok") is True and "toHost" not in r["data"]["params"], r)

    # batch
    r = box.cmd("batch", {"steps": [{"action": "screenshot", "params": {"filename": "batch-shot"}}, {"action": "upload_file", "params": {"path": msys}}, {"action": "eval_js", "params": {"code": "1"}}]})
    res = (r.get("data") or {}).get("results") or []
    check("batch: screenshot steps are saved, upload paths normalized", r.get("ok") is True and len(res) == 3 and os.path.isfile(res[0]["data"].get("file", "")) and res[1]["data"]["params"]["path"] == real, r)
    b.cmds.clear()
    r = box.cmd("batch", {"steps": [{"action": "eval_js", "params": {"code": "1"}}, {"action": "upload_file", "params": {"path": "/z/tidak/ada.txt"}}]})
    check("batch with a bad upload path names the step and is not sent", r.get("ok") is False and r.get("error", "").startswith("step 1 (upload_file)") and not b.cmds, r)
    r = box.cmd("batch", {"steps": [{"action": "eval_js", "params": {"code": "1"}}]})
    check("batch gets a longer default timeout", b.cmds and b.cmds[-1]["timeout_ms"] == 120000, b.cmds[-1].get("timeout_ms") if b.cmds else None)

    # logging
    box.cmd("fail_me", {"session": "bot-b"})
    b.send({"kind": "log", "msg": "removed 1 frame(s) of another extension"})
    time.sleep(0.4)
    log = box.log()
    check("failed commands are logged with their session", "cmd fail_me FAILED after" in log and "[bot-b]: boom from the extension" in log, log[-500:])
    check("extension log messages reach host.log", "ext: removed 1 frame(s) of another extension" in log, log[-300:])
    r = http(box.port, "GET", "/nope")
    check("unknown path: 404 JSON", r.get("ok") is False, r)
    # half an emoji in an error text must not cost the request its answer
    r = box.cmd("fail_surrogate", {"session": "bot-a"})
    check("an error with a lone surrogate still gets its answer", r.get("ok") is False and "covered by" in r.get("error", ""), r)
    check("...and the host keeps serving and logged it", box.cmd("eval_js", {"code": "3"}).get("ok") is True and "cmd fail_surrogate FAILED" in box.log(), box.log()[-300:])
    # a batch's limit is the sum of its steps' own limits
    b.cmds.clear()
    box.cmd("batch", {"steps": [{"action": "wait_for", "params": {"text": "a", "timeoutMs": 40000}}, {"action": "wait_for", "params": {"text": "b", "timeoutMs": 30000}}]})
    check("batch timeout covers its steps' own limits", b.cmds and b.cmds[-1]["timeout_ms"] >= 80000, b.cmds[-1].get("timeout_ms") if b.cmds else None)
    # a malformed request line must not raise inside the logger
    import socket as _s
    raw = _s.create_connection(("127.0.0.1", box.port), timeout=3)
    raw.sendall(b"GARBAGE\r\n\r\n")
    raw.settimeout(3)
    answer = b""
    try:
        while len(answer) < 4096:
            chunk = raw.recv(4096)
            if not chunk:
                break
            answer += chunk
    except OSError:
        pass
    raw.close()
    # (a request line without a version is answered HTTP/0.9 style: an error page, no status line)
    alive = box.cmd("eval_js", {"code": "4"}).get("ok") is True
    full_log = box.log()
    tb = full_log[full_log.find("Traceback") - 300:full_log.find("Traceback") + 900] if "Traceback" in full_log else ""
    check("a malformed request gets an error answer, nothing raises, the host lives on", b"400" in answer and alive and "AttributeError" not in full_log and not tb, (b"400" in answer, alive, "AttributeError" in full_log, tb))
    rc = b.close()
    check("host exits 0 when the browser goes away", rc == 0, rc)
    box.cleanup()


# ---------------------------------------------------------------- handover

class FakeOldOwner:
    """An HTTP server that looks like a host 0.2.1 (cannot yield)."""

    def __init__(self, port):
        self.requests = []
        outer = self

        class H(BaseHTTPRequestHandler):
            def _send(self, code, payload):
                body = json.dumps(payload).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                outer.requests.append(("GET", self.path))
                self._send(200, {"ok": True, "connected": True, "host": {"version": "0.2.1", "pid": 1, "python": "3.11"}})

            def do_POST(self):
                outer.requests.append(("POST", self.path))
                self._send(404, {"ok": False, "error": "not found"})

            def log_message(self, *a):
                pass

        self.httpd = HTTPServer(("127.0.0.1", port), H)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()


def group_handover(pyw):
    # 1. Brave was opened first, Chrome is preferred
    box = Sandbox({"preferBrowser": ["chrome"]})
    brave = FakeBrowser(box, pyw=pyw, browser="brave")
    st = wait_for(lambda: box.status(), 6)
    check("first browser (brave) owns the port", bool(st) and st["browser"] == "brave" and st.get("prefer_browser") == ["chrome"], st)
    chrome = FakeBrowser(box, pyw=pyw, browser="chrome")
    st = wait_for(lambda: (lambda s: s if s.get("browser") == "chrome" else None)(box.status()), 10)
    check("preferred browser (chrome) takes the port over", bool(st) and st["host"]["pid"] == chrome.p.pid, st or box.log()[-600:])
    check("the brave host stays alive in standby", brave.alive())
    brave.cmds.clear()
    r = box.cmd("eval_js", {"code": "1"})
    check("commands now reach chrome, not brave", r.get("ok") is True and len(chrome.cmds) >= 1 and not brave.cmds, (len(chrome.cmds), len(brave.cmds)))
    log = box.log()
    check("the hand-over is in the log", "yielding the port to the preferred browser 'chrome'" in log and "agreed to yield" in log, log[-700:])
    # chrome closes: brave serves again
    chrome.close()
    st = wait_for(lambda: (lambda s: s if s.get("browser") == "brave" else None)(box.status()), 10)
    check("when chrome goes away, brave serves again", bool(st) and st["host"]["pid"] == brave.p.pid, st)
    # chrome comes back while brave is busy with a command: wait for it, do not cut it
    brave.reply_delay = 2.5
    out = {}
    t = threading.Thread(target=lambda: out.update(r=box.cmd("eval_js", {"code": "slow"}, http_timeout=20)))
    t.start()
    time.sleep(0.4)
    chrome2 = FakeBrowser(box, pyw=pyw, browser="chrome")
    time.sleep(1.2)
    mid = box.status()
    t.join()
    check("a running command is finished before the port moves", out.get("r", {}).get("ok") is True and mid.get("browser") == "brave", (out, mid))
    st = wait_for(lambda: (lambda s: s if s.get("browser") == "chrome" else None)(box.status()), 10)
    check("...then chrome takes over", bool(st), st)
    chrome2.close()
    brave.close()
    box.cleanup()

    # 2. no preference: first come, first served (old behaviour)
    box = Sandbox()
    a = FakeBrowser(box, pyw=pyw, browser="brave")
    wait_for(lambda: box.status(), 6)
    b = FakeBrowser(box, pyw=pyw, browser="chrome")
    time.sleep(4.5)
    st = box.status()
    check("without preferBrowser the first host keeps the port", st.get("browser") == "brave" and b.alive(), st)
    a.close()
    st = wait_for(lambda: (lambda s: s if s.get("browser") == "chrome" else None)(box.status()), 8)
    check("...and the standby host takes over when the owner exits", bool(st), st)
    b.close()
    box.cleanup()

    # 3. same browser twice (two profiles): nobody is asked to yield
    box = Sandbox({"preferBrowser": ["chrome"]})
    a = FakeBrowser(box, pyw=pyw, browser="chrome")
    wait_for(lambda: box.status(), 6)
    first_pid = box.status()["host"]["pid"]
    b = FakeBrowser(box, pyw=pyw, browser="chrome")
    time.sleep(4.5)
    check("two hosts of the same browser: the first keeps the port", box.status()["host"]["pid"] == first_pid and "yielding" not in box.log())
    a.close()
    b.close()
    box.cleanup()

    # 4. the preferred browser is the owner: a non-preferred one never asks
    box = Sandbox({"preferBrowser": ["chrome"]})
    a = FakeBrowser(box, pyw=pyw, browser="chrome")
    wait_for(lambda: box.status(), 6)
    b = FakeBrowser(box, pyw=pyw, browser="brave")
    time.sleep(4.5)
    check("a non-preferred browser does not take the port from the preferred one", box.status()["browser"] == "chrome" and "yielding" not in box.log(), box.log()[-300:])
    a.close()
    b.close()
    box.cleanup()

    # 5. the owner is an old host (0.2.1): do not pester it with /yield
    box = Sandbox({"preferBrowser": ["chrome"]})
    old = FakeOldOwner(box.port)
    b = FakeBrowser(box, pyw=pyw, browser="chrome")
    time.sleep(5.0)
    posts = [r for r in old.requests if r[0] == "POST"]
    gets = [r for r in old.requests if r[0] == "GET"]
    check("an old (0.2.1) owner is asked for its status but never to yield", len(gets) >= 1 and not posts and b.alive(), old.requests)
    check("...and is not polled every 2 s", len(gets) <= 2, len(gets))
    old.stop()
    st = wait_for(lambda: box.status(), 8)
    check("...and the new host binds once the old one is gone", bool(st) and st["browser"] == "chrome", st)
    b.close()
    box.cleanup()


_LOG_WRITER = r'''
import importlib.util, sys
spec = importlib.util.spec_from_file_location("abhost", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
if len(sys.argv) > 4:
    m.LOG_MAX_BYTES = int(sys.argv[4])
tag, n = sys.argv[2], int(sys.argv[3])
for i in range(n):
    m.log(f"{tag} line {i:04d} " + "x" * 60)
'''


def group_logging():
    """Several hosts (one per browser) share host.log: lines must never mix."""
    import re as _re

    line_re = _re.compile(r"^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\] (W\d) line (\d{4}) x{60}$")
    for label, max_bytes in (("no rotation", None), ("with rotation", 30000)):
        tmp = tempfile.mkdtemp(prefix="ab-log-")
        env = dict(os.environ, LOCALAPPDATA=tmp, USERPROFILE=tmp)
        writers = 4
        per = 300
        args = lambda tag: [sys.executable, "-I", "-c", _LOG_WRITER, HOST_PY, tag, str(per)] + ([str(max_bytes)] if max_bytes else [])
        procs = [subprocess.Popen(args(f"W{k}"), env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) for k in range(writers)]
        errs = [p.communicate(timeout=120)[1].decode("utf-8", "replace") for p in procs]
        app = os.path.join(tmp, "AgentBridge")
        lines = []
        for name in ("host.log.1", "host.log"):
            try:
                with open(os.path.join(app, name), encoding="utf-8") as f:
                    lines += f.read().splitlines()
            except OSError:
                pass
        bad = [l for l in lines if not line_re.match(l)]
        ok_exit = all(p.returncode == 0 for p in procs) and not any(e.strip() for e in errs)
        if max_bytes is None:
            seen = {(m.group(1), m.group(2)) for m in map(line_re.match, lines) if m}
            check(f"log ({label}): {writers} hosts writing at once, every line whole and none lost", ok_exit and not bad and len(lines) == writers * per and len(seen) == writers * per, {"lines": len(lines), "bad": bad[:3], "errs": [e[-200:] for e in errs if e.strip()]})
        else:
            check(f"log ({label}): rotating while others write, no mixed lines", ok_exit and not bad and len(lines) > 0, {"lines": len(lines), "bad": bad[:3], "errs": [e[-200:] for e in errs if e.strip()]})
        shutil.rmtree(tmp, ignore_errors=True)


class _FakeWinreg:
    """Stands in for winreg: the installer must never touch the real HKCU here
    (the live bridge is registered under the same host name)."""

    HKEY_CURRENT_USER = "HKCU"
    REG_SZ = 1

    def __init__(self):
        self.writes = []

    def CreateKey(self, root, path):
        return (root, path)

    def SetValueEx(self, key, name, reserved, kind, value):
        self.writes.append((key[1], value))

    def CloseKey(self, key):
        pass


def group_installer():
    import importlib.util
    import io
    import contextlib

    tmp = tempfile.mkdtemp(prefix="ab-inst-")
    old_env = os.environ.get("LOCALAPPDATA")
    old_winreg = sys.modules.get("winreg")
    fake = _FakeWinreg()
    sys.modules["winreg"] = fake
    os.environ["LOCALAPPDATA"] = tmp
    try:
        spec = importlib.util.spec_from_file_location("install_host_under_test", os.path.join(ROOT, "host", "install_host.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        app = os.path.join(tmp, "AgentBridge")
        man = os.path.join(app, "com.agentbridge.host.json")
        bat = os.path.join(app, "run.bat")
        origins = lambda: json.load(open(man, encoding="utf-8"))["allowed_origins"]
        run = lambda *args: mod.main(list(args)) or True
        with contextlib.redirect_stdout(io.StringIO()):
            run()
        dev = f"chrome-extension://{mod.DEV_EXT_ID}/"
        # the developer build and every known Chrome Web Store build, in that order
        known = [dev] + [f"chrome-extension://{i}/" for i in mod.STORE_EXT_IDS]
        check("installer: fresh install writes host, run.bat, manifest and config", os.path.exists(os.path.join(app, "agentbridge_host.py")) and os.path.exists(bat) and os.path.exists(os.path.join(app, "config.json")) and origins() == known, origins())
        check("installer: the Chrome Web Store build is allowed without --extension-id", len(mod.STORE_EXT_IDS) >= 1 and all(mod.ID_RE.match(i) for i in mod.STORE_EXT_IDS), mod.STORE_EXT_IDS)
        check("installer: registry entries point at the manifest (fake registry)", len(fake.writes) == 4 and all(v == man for _, v in fake.writes), fake.writes)
        with open(bat, "w", encoding="utf-8") as f:
            f.write('@echo off\r\n"C:\\pinned\\pythonw.exe" "x"\r\n')
        store = "abcdefghijklmnopabcdefghijklmnop"
        with contextlib.redirect_stdout(io.StringIO()):
            run("--extension-id", store)
        check("installer: an existing run.bat is kept (a pinned Python stays pinned)", "C:\\pinned\\pythonw.exe" in open(bat, encoding="utf-8").read())
        check("installer: --extension-id adds an allowed origin next to the known ids", origins() == known + [f"chrome-extension://{store}/"], origins())
        other = "ponmlkjihgfedcbaponmlkjihgfedcba"
        os.remove(os.path.join(app, "agentbridge_host.py"))
        writes_before = len(fake.writes)
        with contextlib.redirect_stdout(io.StringIO()):
            run("--origins-only", "--extension-id", other)
        check("installer: --origins-only keeps earlier ids and touches nothing else", origins() == known + [f"chrome-extension://{store}/", f"chrome-extension://{other}/"] and not os.path.exists(os.path.join(app, "agentbridge_host.py")) and len(fake.writes) == writes_before, origins())
        with contextlib.redirect_stdout(io.StringIO()):
            run("--rewrite-runner")
        check("installer: --rewrite-runner recreates run.bat with this Python", "C:\\pinned" not in open(bat, encoding="utf-8").read())
        bad = False
        try:
            with contextlib.redirect_stderr(io.StringIO()):
                run("--extension-id", "not-an-id")
        except SystemExit:
            bad = True
        check("installer: a malformed extension id is refused", bad)
    finally:
        if old_winreg is not None:
            sys.modules["winreg"] = old_winreg
        else:
            sys.modules.pop("winreg", None)
        if old_env is not None:
            os.environ["LOCALAPPDATA"] = old_env
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    only = sys.argv[1:]
    if not only or "installer" in only:
        print("\n--- installer", flush=True)
        group_installer()
    if not only or "logging" in only:
        print("\n--- logging", flush=True)
        group_logging()
    if only and not set(only) & {"hardening", "features", "handover"}:
        failed = [n for n, ok in results if not ok]
        print(f"\nhost tests: {len(results) - len(failed)}/{len(results)} passed")
        sys.exit(1 if failed else 0)
    pythons = [("py311", PY311)] if os.path.exists(PY311) else []
    if os.path.exists(PY_SYS) and os.path.normcase(PY_SYS) != os.path.normcase(PY311):
        pythons.append((f"py{sys.version_info.major}{sys.version_info.minor}", PY_SYS))
    if not pythons:
        print("no pythonw.exe found")
        sys.exit(2)
    if not only or "hardening" in only:
        print("\n--- hardening", flush=True)
        group_hardening(pythons)
    if not only or "features" in only:
        for label, pyw in pythons:
            print(f"\n--- features ({label})", flush=True)
            group_features(pyw)
    if not only or "handover" in only:
        print(f"\n--- handover ({pythons[0][0]})", flush=True)
        group_handover(pythons[0][1])
    failed = [n for n, ok in results if not ok]
    print(f"\nhost tests: {len(results) - len(failed)}/{len(results)} passed")
    for n in failed:
        print("  FAILED:", n)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
