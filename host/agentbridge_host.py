#!/usr/bin/env python3
"""
Agent Bridge — native messaging host.

Chrome extension <--> (stdio, length-prefixed JSON) <--> this process
                                  |
                                  +--> HTTP API on 127.0.0.1:8765 for external agents.

Stdlib only. Spawned by the browser when the extension calls
chrome.runtime.connectNative("com.agentbridge.host").

0.2.1 (2026-11-05) — survive an unusable stderr.
Under pythonw the inherited stderr can be a pipe nobody reads (it depends on
how the browser was started). The old startup print() to stderr then raised,
the main thread died, and the interpreter crashed with 0xC0000005 while
finalizing with the stdin reader thread blocked — on Python 3.11 and 3.14
alike. The extension respawned the host every few seconds: the 2026-11-04
crash loop (3,286 crashes, 09:04-15:21). Now:
  * stdout is used only through the binary protocol writer; sys.stdout and
    sys.stderr are replaced by a sink that writes to host.log,
  * every exit path uses os._exit (no interpreter finalization),
  * uncaught exceptions are logged with a traceback,
  * crash.log is appended (one header per start) instead of truncated, so a
    crash is still there after the extension respawns the host.
Screenshots are written by the host (Downloads/AgentBridge/<name>.png): through
chrome.downloads another extension's onDeterminingFilename sometimes renamed
them to "Downloads/download - <timestamp>.png" while we reported the old path.

0.3.0 (2026-12-03)
  * Preferred browser. Every browser with the extension starts its own host and
    the first one owns the port, so opening Brave before Chrome silently pointed
    all agents at Brave (stale logins: 2026-11-25). With "preferBrowser" in
    config.json (e.g. ["chrome"]) the host of a preferred browser asks the
    current owner to step aside; /status says which browser is serving.
  * upload_file: paths are made absolute Windows paths and must exist. A wrong
    form (/c/dir/file) used to "upload" a 0-byte file without any error.
  * The request timeout follows params.timeoutMs (wait_for) and may be up to
    600 s; a request too large for native messaging fails at once instead of
    after 30 s; screenshots may be JPEG; batch steps are post-processed too.
  * /status: browser, last command, standby flag; POST /cmd {"action":"status"}
    works; failed commands are logged with their session.
"""

import base64
import faulthandler
import http.client
import io
import json
import os
import re
import secrets
import socket
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST_VERSION = "0.3.1"

APP_DIR = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "AgentBridge")
TOKEN_FILE = os.path.join(APP_DIR, "token.txt")
LOG_FILE = os.path.join(APP_DIR, "host.log")
CRASH_FILE = os.path.join(APP_DIR, "crash.log")
CONFIG_FILE = os.path.join(APP_DIR, "config.json")

DEFAULT_PORT = 8765
MAX_BODY = 5 * 1024 * 1024
MAX_NATIVE_MESSAGE = 900_000          # browser limit for host -> extension is 1 MB
CMD_TIMEOUT_DEFAULT = 30.0
CMD_TIMEOUT_MAX = 600.0
HANDOVER_AGENT = "AgentBridge-host-handover"
LOG_MAX_BYTES = 2 * 1024 * 1024
CRASH_MAX_BYTES = 256 * 1024
SHOT_DIR = os.path.join(os.path.expanduser("~"), "Downloads", "AgentBridge")

_state = {
    "connected": False,       # native channel to extension is open
    "started": time.time(),
    "ext": None,              # {version, id} from hello
    "browser": None,          # "chrome" | "brave" | "edge" | ... from hello (None until it arrives)
    "seq": 0,
    "lock": threading.Lock(),
    "httpd": None,            # the HTTP server while this host owns the port
    "standby": True,
    "commands": 0,
    "last": None,             # {"t": time, "action": ..., "session": ...}
}
_pending = {}                 # cmd id -> {"event": Event, "response": dict}
_refused_hosts = set()        # Host header names already reported in the log
_stdout_lock = threading.Lock()
_log_lock = threading.RLock()
_native_in = None             # binary stdin: messages from the extension
_native_out = None            # binary stdout: messages to the extension (nothing else may write here)
_crash_file = None            # kept open for faulthandler
TOKEN = ""


if os.name == "nt":
    import ctypes
    from ctypes import wintypes

    _k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _CreateFileW = _k32.CreateFileW
    _CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    _CreateFileW.restype = wintypes.HANDLE
    _WriteFile = _k32.WriteFile
    _WriteFile.argtypes = [wintypes.HANDLE, ctypes.c_char_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
    _WriteFile.restype = wintypes.BOOL
    _CloseHandle = _k32.CloseHandle
    _CloseHandle.argtypes = [wintypes.HANDLE]
    _INVALID_HANDLE = wintypes.HANDLE(-1).value

    def _append(path, data):
        """Append one record atomically. Every browser with the extension runs
        a host, and they share host.log: with open(path, "a") Windows seeks to
        the end and then writes, so two hosts overwrote each other's lines. A
        handle opened with FILE_APPEND_DATA alone makes each write land at the
        end of the file as one piece. FILE_SHARE_DELETE lets another host
        rotate the file meanwhile."""
        h = _CreateFileW(path, 0x0004 | 0x00100000, 0x1 | 0x2 | 0x4, None, 4, 0x80, None)  # FILE_APPEND_DATA|SYNCHRONIZE, share all, OPEN_ALWAYS
        if h is None or h == _INVALID_HANDLE:
            raise OSError(ctypes.get_last_error(), "CreateFileW")
        try:
            done = wintypes.DWORD(0)
            if not _WriteFile(h, data, len(data), ctypes.byref(done), None):
                raise OSError(ctypes.get_last_error(), "WriteFile")
        finally:
            _CloseHandle(h)
else:
    def _append(path, data):
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
        try:
            os.write(fd, data)
        finally:
            os.close(fd)


def log(msg):
    """Never raises: a log line must not be able to cost a request its answer.
    (Error texts cut out of page content can end in half an emoji — a lone
    surrogate, which a strict UTF-8 writer refuses.)"""
    try:
        line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}\n".encode("utf-8", "backslashreplace")
        with _log_lock:
            os.makedirs(APP_DIR, exist_ok=True)
            try:
                if os.path.getsize(LOG_FILE) > LOG_MAX_BYTES:
                    os.replace(LOG_FILE, LOG_FILE + ".1")
            except OSError:
                pass  # no log yet, or another host is rotating it right now: write anyway
            _append(LOG_FILE, line)
    except Exception:  # noqa: BLE001
        pass


def _exit(code, reason=None):
    """Leave without interpreter finalization (finalizing while the reader
    thread is blocked on stdin is what crashed the old host)."""
    if reason:
        log(reason)
    os._exit(code)


# ---------------- process hardening ----------------

class _StraySink(io.TextIOBase):
    """Stands in for sys.stdout / sys.stderr.

    stdout is the native-messaging channel (one stray byte corrupts it) and
    stderr may be a dead pipe, so anything printed — socketserver tracebacks,
    warnings, debug prints — goes to host.log instead.
    """

    def __init__(self, name):
        super().__init__()
        self._name = name
        self._buf = ""
        self._lock = threading.Lock()

    def writable(self):
        return True

    def write(self, s):
        s = s if isinstance(s, str) else str(s)
        with self._lock:
            self._buf += s
            lines = self._buf.split("\n")
            self._buf = lines.pop()
            if len(self._buf) > 8192:
                lines.append(self._buf)
                self._buf = ""
        for line in lines:
            if line.strip():
                log(f"[{self._name}] {line.rstrip()[:2000]}")
        return len(s)

    def flush(self):
        with self._lock:
            rest, self._buf = self._buf, ""
        if rest.strip():
            log(f"[{self._name}] {rest.rstrip()[:2000]}")


def _handle_kind(fd):
    """'pipe' / 'char' (console or NUL) / 'file' / 'invalid' — logged at startup for diagnosis."""
    try:
        import ctypes
        import msvcrt

        get_file_type = ctypes.windll.kernel32.GetFileType
        get_file_type.argtypes = [ctypes.c_void_p]
        get_file_type.restype = ctypes.c_uint32
        kind = get_file_type(msvcrt.get_osfhandle(fd))
        return {0: "unknown", 1: "file", 2: "char", 3: "pipe"}.get(kind, str(kind))
    except Exception:
        return "invalid"


def _claim_stdio():
    """Keep binary stdin/stdout for the protocol; neutralize the text streams."""
    global _native_in, _native_out
    try:
        _native_in = sys.stdin.buffer if sys.stdin is not None else os.fdopen(0, "rb", buffering=0)
        _native_out = sys.stdout.buffer if sys.stdout is not None else os.fdopen(1, "wb", buffering=0)
    except (OSError, ValueError, AttributeError) as e:
        _exit(1, f"cannot open native messaging stdio ({e}); the host must be started by the browser")
    sys.stdout = _StraySink("stdout")
    sys.stderr = _StraySink("stderr")


def _install_hooks():
    def excepthook(exc_type, exc, tb):
        log("uncaught exception:\n" + "".join(traceback.format_exception(exc_type, exc, tb)).rstrip())

    def thread_hook(args):
        if args.exc_type is SystemExit:
            return
        name = args.thread.name if args.thread is not None else "?"
        text = "".join(traceback.format_exception(args.exc_type, args.exc_value, args.exc_traceback))
        log(f"uncaught exception in thread {name}:\n{text.rstrip()}")

    sys.excepthook = excepthook
    threading.excepthook = thread_hook


def _enable_crash_log():
    """faulthandler -> crash.log, appended so a crash survives the respawn."""
    global _crash_file
    try:
        if os.path.exists(CRASH_FILE) and os.path.getsize(CRASH_FILE) > CRASH_MAX_BYTES:
            os.replace(CRASH_FILE, CRASH_FILE + ".1")
        _crash_file = open(CRASH_FILE, "a", encoding="utf-8")
        _crash_file.write(f"--- host {HOST_VERSION} pid {os.getpid()} started "
                          f"{time.strftime('%Y-%m-%d %H:%M:%S')}\n")
        _crash_file.flush()
        faulthandler.enable(_crash_file, all_threads=True)
    except Exception as e:
        log(f"faulthandler not enabled: {e}")


# ---------------- config / token ----------------

def load_config():
    cfg = {"port": DEFAULT_PORT}
    try:
        with open(CONFIG_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            cfg.update(data)
    except (OSError, ValueError):
        pass
    return cfg


def preferred_browsers():
    """Browser names in priority order ([] = whoever binds the port first)."""
    pref = load_config().get("preferBrowser")
    if isinstance(pref, str):
        pref = [pref]
    if not isinstance(pref, list):
        return []
    return [str(p).strip().lower() for p in pref if str(p).strip()]


def browser_rank(browser, prefer):
    try:
        return prefer.index(str(browser or "unknown").lower())
    except ValueError:
        return len(prefer)


def ensure_token():
    os.makedirs(APP_DIR, exist_ok=True)
    if os.path.exists(TOKEN_FILE):
        with open(TOKEN_FILE, "r", encoding="utf-8") as f:
            tok = f.read().strip()
            if tok:
                return tok
    tok = base64.urlsafe_b64encode(secrets.token_bytes(24)).decode().rstrip("=")
    with open(TOKEN_FILE, "w", encoding="utf-8") as f:
        f.write(tok)
    try:
        os.chmod(TOKEN_FILE, 0o600)
    except OSError:
        pass
    return tok


# ---------------- native messaging stdio ----------------

def _channel_closed(reason):
    with _state["lock"]:
        _state["connected"] = False
    for slot in list(_pending.values()):
        slot["response"] = {"ok": False, "error": "extension disconnected"}
        slot["event"].set()
    _exit(0, reason)


def send_to_extension(obj):
    data = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    if len(data) > MAX_NATIVE_MESSAGE:
        raise ValueError(f"message of {len(data)} bytes exceeds the native messaging limit")
    try:
        with _stdout_lock:
            _native_out.write(len(data).to_bytes(4, "little"))
            _native_out.write(data)
            _native_out.flush()
    except (OSError, ValueError) as e:
        # the browser end of the pipe is gone
        _channel_closed(f"native channel write failed ({e}), shutting down")


def _read_exact(n):
    chunks = []
    while n > 0:
        chunk = _native_in.read(n)
        if not chunk:
            return None
        chunks.append(chunk)
        n -= len(chunk)
    return b"".join(chunks)


def read_native_message():
    raw = _read_exact(4)
    if raw is None:
        return None
    length = int.from_bytes(raw, "little")
    if length <= 0 or length > 64 * 1024 * 1024:
        return None
    body = _read_exact(length)
    if body is None:
        return None
    return json.loads(body.decode("utf-8"))


def native_reader():
    """Thread: consume messages from the extension."""
    reason = "native channel closed, shutting down"
    try:
        while True:
            try:
                msg = read_native_message()
            except (json.JSONDecodeError, UnicodeDecodeError) as e:
                log(f"native decode error: {e}")
                continue
            if msg is None:
                break
            if not isinstance(msg, dict):
                continue
            kind = msg.get("kind")
            if kind == "hello":
                _state["ext"] = {"version": msg.get("version"), "id": msg.get("id")}
                _state["browser"] = str(msg.get("browser") or "unknown").lower()
                log(f"extension connected: {msg}")
                try:
                    send_to_extension({"kind": "host_hello", "version": HOST_VERSION, "pid": os.getpid()})
                except ValueError:
                    pass
            elif kind == "cmd_result":
                slot = _pending.pop(msg.get("id"), None)
                if slot:
                    slot["response"] = msg
                    slot["event"].set()
            elif kind == "ping":
                send_to_extension({"kind": "pong"})
            elif kind == "log":
                log(f"ext: {str(msg.get('msg'))[:500]}")
    except Exception as e:  # broken pipe, or anything unexpected
        reason = f"native channel error ({type(e).__name__}: {e}), shutting down"
    # stdin closed -> browser gone
    _channel_closed(reason)


def dispatch_to_extension(action, params, timeout):
    with _state["lock"]:
        if not _state["connected"]:
            return {"ok": False, "error": "extension_not_connected",
                    "hint": "Open the browser with the Agent Bridge extension (side panel or icon) and retry."}
        _state["seq"] += 1
        cid = _state["seq"]
        slot = {"event": threading.Event(), "response": None}
        _pending[cid] = slot
    # timeout_ms lets the extension give up (and report why) just before we do
    try:
        send_to_extension({"kind": "cmd", "id": cid, "action": action, "params": params or {},
                           "timeout_ms": int(timeout * 1000)})
    except ValueError:
        _pending.pop(cid, None)
        return {"ok": False, "error": "request too large: one command may carry at most ~900 KB "
                                      "(native messaging limit). Split the text / code into smaller parts."}
    if not slot["event"].wait(timeout):
        _pending.pop(cid, None)
        return {"ok": False, "error": f"timeout after {timeout}s (is the extension responsive?)"}
    resp = slot["response"] or {}
    if resp.get("ok"):
        return {"ok": True, "data": resp.get("data")}
    return {"ok": False, "error": resp.get("error", "unknown extension error")}


# ---------------- screenshots ----------------

def save_screenshot(data, requested_name):
    """Write the image the extension returned; same naming as the old download
    path (sanitized name, extension by format, ' (n)' on conflict)."""
    raw = base64.b64decode(data.pop("base64"))
    ext = ".jpg" if data.get("format") == "jpeg" else ".png"
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(requested_name or ""))[:120]
    if not name:
        name = "shot-" + time.strftime("%Y-%m-%d_%H-%M-%S")
    stem, given = os.path.splitext(name)
    if given.lower() in (".png", ".jpg", ".jpeg"):
        # keep the caller's name, but never a .png that holds a JPEG (or the reverse)
        name = name if (given.lower() == ".png") == (ext == ".png") else stem + ext
    else:
        name += ext
    os.makedirs(SHOT_DIR, exist_ok=True)
    base, ext = os.path.splitext(name)
    for n in range(1000):
        path = os.path.join(SHOT_DIR, name if n == 0 else f"{base} ({n}){ext}")
        try:
            with open(path, "xb") as f:
                f.write(raw)
            break
        except FileExistsError:
            continue
    else:
        raise OSError(f"no free file name for {name}")
    data.update({"saved": True, "path": "Downloads/AgentBridge/" + os.path.basename(path),
                 "file": path, "bytes": len(raw)})
    return data


# ---------------- request pre/post-processing ----------------

def normalize_upload_path(p):
    """Absolute Windows path of an existing file. The browser accepts any string
    and silently produces a 0-byte file when it cannot read it — which is what
    happened with Git Bash style paths (/c/dir/file) and with typos."""
    s = str(p).strip().strip('"')
    m = re.match(r"^/(?:(?:cygdrive|mnt)/)?([a-zA-Z])/(.*)$", s)
    if m:
        s = f"{m.group(1).upper()}:\\{m.group(2)}"
    if s.startswith("~"):
        s = os.path.expanduser(s)
    s = s.replace("/", "\\")
    if not os.path.isabs(s):
        raise ValueError(f"upload path must be absolute, got: {p}")
    s = os.path.normpath(s)
    if not os.path.isfile(s):
        raise ValueError(f"file not found: {s}")
    return s


def prepare_params(action, params):
    """Returns (params, wants_file). Raises ValueError for a bad request."""
    if not isinstance(params, dict):
        return params, False
    if action in ("upload_file", "upload"):
        params = dict(params)
        if isinstance(params.get("paths"), list) and params["paths"]:
            params["paths"] = [normalize_upload_path(p) for p in params["paths"]]
            params["path"] = params["paths"][0]
        elif params.get("path"):
            params["path"] = normalize_upload_path(params["path"])
        return params, False
    if action in ("screenshot", "shot") and not params.get("returnBase64"):
        # let the extension hand us the image and write it here
        # (an extension < 0.2.1 ignores toHost and still uses chrome.downloads)
        return {**params, "toHost": True}, True
    return params, False


def finish_result(result, wants_file, params):
    data = result.get("data")
    if wants_file and result.get("ok") and isinstance(data, dict) and "base64" in data:
        try:
            result["data"] = save_screenshot(data, params.get("filename"))
        except (OSError, ValueError) as e:
            return {"ok": False, "error": f"screenshot captured but not saved: {e}"}
    return result


def host_status(detail=True):
    """detail=False (no token): liveness, versions, browser — what /status always
    gave. With the token also what the bridge last did."""
    with _state["lock"]:
        last = _state["last"]
        payload = {
            "ok": True,
            "connected": _state["connected"],
            "extension": _state["ext"],
            "host": {"version": HOST_VERSION, "pid": os.getpid(),
                     "python": sys.version.split()[0]},
            "browser": _state["browser"] or "unknown",
            "uptime_s": round(time.time() - _state["started"], 1),
            "pending": len(_pending),
        }
        if detail:
            payload["commands"] = _state["commands"]
            if last:
                payload["last_cmd"] = {"age_s": round(time.time() - last["t"], 1),
                                       "action": last["action"], "session": last["session"]}
    prefer = preferred_browsers()
    if prefer:
        payload["prefer_browser"] = prefer
    return payload


# ---------------- HTTP API ----------------

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = f"AgentBridge/{HOST_VERSION}"

    def _send(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self):
        return self.headers.get("X-Bridge-Token") == TOKEN

    def _read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            raise ValueError("bad body length")
        req = json.loads(self.rfile.read(length).decode("utf-8"))
        if not isinstance(req, dict):
            raise ValueError("body must be a JSON object")
        return req

    def do_GET(self):
        if not self._host_allowed():
            self._send(403, {"ok": False, "error": "this API only answers to 127.0.0.1 / localhost"})
            return
        if self.path == "/status":
            # the token holder also sees what the bridge is doing; anyone else only that it is up
            self._send(200, host_status(detail=self._authorized()))
        else:
            self._send(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if not self._host_allowed():
            self._send(403, {"ok": False, "error": "this API only answers to 127.0.0.1 / localhost"})
            return
        if self.path == "/yield":
            self._handle_yield()
            return
        if self.path != "/cmd":
            self._send(404, {"ok": False, "error": "not found"})
            return
        if not self._authorized():
            self._send(401, {"ok": False, "error": "missing or invalid X-Bridge-Token header"})
            return
        try:
            req = self._read_json()
        except (ValueError, json.JSONDecodeError, UnicodeDecodeError) as e:
            self._send(400, {"ok": False, "error": f"bad request: {e}"})
            return
        action = req.get("action")
        if not isinstance(action, str) or not action:
            self._send(400, {"ok": False, "error": "action is required"})
            return
        params = req.get("params") or {}
        self._send(200, run_command(action, params, req.get("timeout")))

    def _handle_yield(self):
        """Another host (a preferred browser's) asks for the port."""
        if not self._authorized():
            self._send(401, {"ok": False, "error": "missing or invalid X-Bridge-Token header"})
            return
        try:
            req = self._read_json()
        except (ValueError, json.JSONDecodeError, UnicodeDecodeError) as e:
            self._send(400, {"ok": False, "error": f"bad request: {e}"})
            return
        prefer = preferred_browsers()
        theirs = str(req.get("browser") or "unknown").lower()
        mine = _state["browser"] or "unknown"
        if not prefer or browser_rank(theirs, prefer) >= browser_rank(mine, prefer):
            self._send(200, {"ok": False, "error": "not preferred over this host", "browser": mine})
            return
        if _pending:
            self._send(200, {"ok": False, "busy": len(_pending)})
            return
        self._send(200, {"ok": True, "yielding": True})
        log(f"yielding the port to the preferred browser '{theirs}' (this host serves '{mine}')")
        threading.Thread(target=_yield_port, name="yield", daemon=True).start()

    def log_message(self, fmt, *args):
        headers = getattr(self, "headers", None)  # absent when the request line itself was malformed
        if headers is not None and headers.get("User-Agent") == HANDOVER_AGENT:
            return  # another host's periodic "who owns the port?" check: not activity
        log(f"http {self.address_string()} {fmt % args}")

    def _host_allowed(self):
        """Only answer requests addressed to this machine by a local name. A web
        page that points its own domain at 127.0.0.1 (DNS rebinding) would become
        same-origin with this API; its requests carry that domain in Host."""
        host = (self.headers.get("Host") or "").strip().lower()
        if not host:
            return True  # HTTP/1.0 client without Host
        name = host[1:host.index("]")] if host.startswith("[") and "]" in host else host.rsplit(":", 1)[0] if host.count(":") == 1 else host
        if name in ("127.0.0.1", "localhost", "::1"):
            return True
        extra = load_config().get("allowedHosts")
        if isinstance(extra, list) and name in [str(h).lower() for h in extra]:
            return True
        # say so once per name: a caller behind a proxy would otherwise fail silently
        if name not in _refused_hosts and len(_refused_hosts) < 20:
            _refused_hosts.add(name)
            log(f"refused a request addressed to Host '{name[:80]}' (only 127.0.0.1 / localhost; "
                f"add the name to allowedHosts in config.json to permit it)")
        return False


def run_command(action, params, req_timeout):
    """One /cmd request: validate, forward to the extension, post-process."""
    session = params.get("session") if isinstance(params, dict) else None
    try:
        timeout = float(req_timeout) if req_timeout else (120.0 if action == "batch" else CMD_TIMEOUT_DEFAULT)
    except (TypeError, ValueError):
        timeout = CMD_TIMEOUT_DEFAULT
    # a command that sets its own limit (wait_for timeoutMs...) must not be cut short by ours
    if isinstance(params, dict):
        own = params.get("timeoutMs")
        if isinstance(own, (int, float)) and not isinstance(own, bool) and own > 0:
            timeout = max(timeout, own / 1000.0 + 3.0)
        if action == "batch" and isinstance(params.get("steps"), list):
            # the steps' own limits add up
            total = 0.0
            for step in params["steps"]:
                sp = step.get("params") if isinstance(step, dict) else None
                st = sp.get("timeoutMs") if isinstance(sp, dict) else None
                if isinstance(st, (int, float)) and not isinstance(st, bool) and st > 0:
                    total += st / 1000.0
            if total:
                timeout = max(timeout, total + 10.0)
    timeout = max(1.0, min(timeout, CMD_TIMEOUT_MAX))
    t0 = time.time()
    with _state["lock"]:
        _state["commands"] += 1
        _state["last"] = {"t": t0, "action": action, "session": session or "api"}

    if action == "status":
        # what GET /status says, plus the extension's own view
        result = {"ok": True, "data": host_status()}
        ext = dispatch_to_extension("status", {}, min(timeout, 5.0))
        if ext.get("ok") and isinstance(ext.get("data"), dict):
            result["data"]["bridge"] = ext["data"]
        result["elapsed_ms"] = round((time.time() - t0) * 1000)
        return result

    try:
        steps_files = None
        if action == "batch" and isinstance(params, dict) and isinstance(params.get("steps"), list):
            steps, steps_files = [], []
            for i, step in enumerate(params["steps"]):
                if isinstance(step, dict) and isinstance(step.get("action"), str):
                    try:
                        sp, wants = prepare_params(step["action"], step.get("params") or {})
                    except ValueError as e:
                        raise ValueError(f"step {i} ({step['action']}): {e}")
                    steps.append({**step, "params": sp})
                    steps_files.append((wants, sp))
                else:
                    steps.append(step)
                    steps_files.append((False, {}))
            params = {**params, "steps": steps}
            wants_file = False
        else:
            params, wants_file = prepare_params(action, params)
    except ValueError as e:
        result = {"ok": False, "error": str(e), "elapsed_ms": round((time.time() - t0) * 1000)}
        log(f"cmd {action} REJECTED [{session or 'api'}]: {str(e)[:300]}")
        return result

    result = dispatch_to_extension(action, params, timeout)
    result = finish_result(result, wants_file, params if isinstance(params, dict) else {})
    if steps_files and result.get("ok") and isinstance(result.get("data"), dict):
        for (wants, sp), res in zip(steps_files, result["data"].get("results") or []):
            if wants and isinstance(res, dict):
                done = finish_result(res, True, sp)
                if done is not res:  # saving failed: the step becomes an error
                    res.clear()
                    res.update(done)
    result["elapsed_ms"] = round((time.time() - t0) * 1000)
    if not result.get("ok"):
        log(f"cmd {action} FAILED after {result['elapsed_ms']}ms [{session or 'api'}]: {str(result.get('error'))[:300]}")
    elif result["elapsed_ms"] > 10000:
        log(f"cmd {action} slow: {result['elapsed_ms']}ms [{session or 'api'}]")
    return result


class ExclusiveHTTPServer(ThreadingHTTPServer):
    """Never share the port with another host instance.

    socketserver's default allow_reuse_address=True maps to SO_REUSEADDR, which
    on Windows lets a second process bind the *same* listening port — requests
    then land on a random instance (one may belong to a browser/profile whose
    extension is gone), which looked like the bridge randomly not responding.
    """

    allow_reuse_address = False
    daemon_threads = True

    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def handle_error(self, request, client_address):
        # default implementation prints to stderr
        if isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            return  # the client hung up (script killed, timeout on its side): nothing to report
        log(f"http handler error ({client_address}):\n{traceback.format_exc().rstrip()}")


# ---------------- port ownership / preferred browser ----------------

def _yield_port():
    time.sleep(0.15)  # let the /yield answer leave first
    httpd = _state.get("httpd")
    if httpd is not None:
        try:
            httpd.shutdown()
        except Exception as e:  # noqa: BLE001
            log(f"yield: shutdown failed: {e}")


def _local_json(port, method, path, payload=None, timeout=2.0):
    """Small HTTP call to whoever owns the port. None on any failure."""
    conn = None
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"User-Agent": HANDOVER_AGENT}
        if body is not None:
            headers.update({"Content-Type": "application/json", "X-Bridge-Token": TOKEN})
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        data = json.loads(resp.read().decode("utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:  # noqa: BLE001 — owner busy, old version, not HTTP at all...
        return None
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:  # noqa: BLE001
                pass


def _version_tuple(v):
    try:
        return tuple(int(x) for x in str(v).split(".")[:3])
    except ValueError:
        return (0, 0, 0)


def request_handover(port):
    """Ask the current owner to step aside when our browser is preferred over
    its browser. Returns "yielding" (the port frees within a moment), "busy"
    (ask again soon) or "no" (nothing to gain for now)."""
    prefer = preferred_browsers()
    mine = _state["browser"]
    if mine is None:
        return "busy"  # the extension's hello has not arrived yet
    if not prefer or browser_rank(mine, prefer) >= len(prefer):
        return "no"  # our browser is not on the list: we can never outrank anyone
    status = _local_json(port, "GET", "/status")
    if not status:
        return "busy"
    if _version_tuple((status.get("host") or {}).get("version")) < (0, 3, 0):
        return "no"  # an older host cannot yield
    theirs = status.get("browser") or "unknown"
    if browser_rank(mine, prefer) >= browser_rank(theirs, prefer):
        return "no"
    answer = _local_json(port, "POST", "/yield", {"browser": mine})
    return "yielding" if answer and answer.get("yielding") else "busy"


def acquire_port(port):
    """Block until this host owns the port. Another host may hold it (an old
    instance shutting down after a service worker restart, or a second
    browser/profile with the extension). Keep the native channel alive and retry
    instead of exiting — exiting made the extension respawn us every few seconds."""
    warned = False
    fast_until = 0.0
    next_ask = 0.0
    while True:
        try:
            return ExclusiveHTTPServer(("127.0.0.1", port), Handler)
        except OSError as e:
            if not warned:
                log(f"port 127.0.0.1:{port} busy ({e}); standing by and retrying")
                warned = True
        now = time.time()
        try:
            if now >= next_ask and now >= fast_until:
                verdict = request_handover(port)
                if verdict == "yielding":
                    log("the current owner agreed to yield the port to this (preferred) browser")
                    fast_until = now + 5.0
                # "no": the owner only changes when it exits (then we bind anyway); look again in a minute
                next_ask = now + (60.0 if verdict == "no" else 2.0)
        except Exception as e:  # noqa: BLE001 — never let this loop die
            log(f"handover check failed: {e}")
            next_ask = now + 30.0
        time.sleep(0.25 if time.time() < fast_until else 2.0)


def main():
    global TOKEN
    _claim_stdio()
    _install_hooks()
    os.makedirs(APP_DIR, exist_ok=True)
    _enable_crash_log()
    log(f"host {HOST_VERSION} start pid={os.getpid()} python={sys.version.split()[0]} "
        f"stdio in={_handle_kind(0)} out={_handle_kind(1)} err={_handle_kind(2)} exe={sys.executable}")
    TOKEN = ensure_token()
    cfg = load_config()
    port = int(cfg.get("port", DEFAULT_PORT))

    threading.Thread(target=native_reader, name="native-reader", daemon=True).start()

    # extension connect handshake arrives on stdio; mark connected once we see
    # any native traffic. Chrome opens stdio immediately, so set it now and
    # let the reader clear it on EOF.
    with _state["lock"]:
        _state["connected"] = True

    while True:
        httpd = acquire_port(port)
        _state["httpd"] = httpd
        _state["standby"] = False
        log(f"Agent Bridge host listening on 127.0.0.1:{port} (token: {TOKEN_FILE})")
        httpd.serve_forever()
        # only reached after a yield to a preferred browser's host
        _state["httpd"] = None
        _state["standby"] = True
        try:
            httpd.server_close()
        except Exception as e:  # noqa: BLE001
            log(f"server_close failed: {e}")
        log("port released; standing by")
        time.sleep(3.0)  # give the preferred host time to bind before we compete again


if __name__ == "__main__":
    try:
        main()
    except BaseException:  # noqa: BLE001 — log everything, then leave without finalization
        log("host main failed:\n" + traceback.format_exc().rstrip())
        os._exit(1)
    os._exit(0)
