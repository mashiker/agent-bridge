#!/usr/bin/env python3
"""
bridge.py — CLI client for the Agent Bridge HTTP API (127.0.0.1:8765).

Lets any agent/script control the browser through the Agent Bridge Chrome
extension. Stdlib only. Also importable: bridge.cmd(action, params, timeout).

Tabs
  status | tabs | sessions | context [--create] | info
  new-tab URL [--background] | activate ID [--focus] | close ID... | close-session
  claim ID | release ID
  navigate URL [--until load|dom|none] [--load-ms N] | back | forward | reload
  window [size W H | pos X Y | minimize | restore | maximize | focus]
Look
  snapshot [--max 400] [--selector SEL] [--viewport] [--elements]   (--elements --json: elements as data)
  read [--chars 20000] [--selector SEL] [--offset N] [--links] [--deep]
  find TARGET [--max 20] [--visible]
  shot [name] [--b64] [--full] [--selector SEL] [--jpeg]
  eval "document.title"            (also: eval --file code.js | eval --stdin)
Act
  click TARGET [--real | --smart | --events] [--wait MS] [--double] [--button right] [--force]
  fill TARGET VALUE [--mode dom|type]      type TEXT [TARGET] [--clear] [--enter] [--keys] [--file F | --stdin]
  key Enter | key Control+A Backspace [--repeat N]
  clickxy X Y [--double] [--button right] | hover TARGET [--reenter] | hover X Y | mousemove X Y
  drag FROM TO | scroll down 800 | scroll TARGET | scroll top|bottom
  upload PATH... [TARGET] [--trigger SEL] | dialog [accept|dismiss] [text] [--arm]
Wait
  wait-for [TARGET] [--state visible|hidden|...] [--text T] [--text-gone T] [--url U] [--expr JS] [--timeout 30]
  wait 1500                        (plain sleep, ms)
Other
  batch steps.json | config [KEY VALUE] | awake [SECONDS|off] | ensure [URL] | prefer [chrome|brave|none] | reload-ext

TARGET = ref number from snapshot ("12"), "css=#login", "text=Sign in", 'text="Exact"', "xpath=//a".
Common flags: --tab ID, --session NAME (or AGENT_BRIDGE_SESSION), --json, --timeout SEC.

Agent Bridge >= 0.2: without --tab, commands act on the agent's own tab group
("Agent API" by default, in a separate window) — never on the tab the user is
looking at. --session NAME gives a bot its own group.
Agent Bridge >= 0.3: agent tabs stay "awake" (they render and take real input
as background tabs and in covered or minimized windows), so no activate --focus,
window helpers or sleeps are needed; use wait-for and click --real instead.
"""

import json
import os
import socket
import sys
import time

HOST = os.environ.get("AGENT_BRIDGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("AGENT_BRIDGE_PORT", "8765"))
BASE = f"http://{HOST}:{PORT}"
SESSION = os.environ.get("AGENT_BRIDGE_SESSION") or None
HTTP_TIMEOUT = 130.0


def app_dir():
    """Where the host keeps token.txt / config.json (AGENT_BRIDGE_HOME overrides, for tests)."""
    return os.environ.get("AGENT_BRIDGE_HOME") or os.path.join(os.environ.get("LOCALAPPDATA", ""), "AgentBridge")


def token():
    tok = os.environ.get("AGENT_BRIDGE_TOKEN")
    if tok:
        return tok.strip()
    try:
        with open(os.path.join(app_dir(), "token.txt"), "r", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def die(msg, code=1):
    print(msg, file=sys.stderr)
    sys.exit(code)


class BridgeUnreachable(Exception):
    pass


def _endpoint():
    """(host, port) from BASE — callers that import this module may set bridge.BASE."""
    rest = BASE.split("://", 1)[-1].split("/", 1)[0]
    host, sep, port = rest.rpartition(":")
    if not sep or not port.isdigit():
        return rest, 80
    return host.strip("[]"), int(port)


def _http(method, path, body=None, headers=None, timeout=HTTP_TIMEOUT):
    """Minimal HTTP/1.1 exchange with the local host (keeps start-up fast: no
    urllib/ssl import). Returns (status, bytes)."""
    host, port = _endpoint()
    try:
        sock = socket.create_connection((host, port), timeout=min(timeout, 10.0))
    except OSError as e:
        raise BridgeUnreachable(str(e)) from e
    try:
        sock.settimeout(timeout)
        head = [f"{method} {path} HTTP/1.1", f"Host: {host}:{port}", "Connection: close"]
        for k, v in (headers or {}).items():
            head.append(f"{k}: {v}")
        if body is not None:
            head.append(f"Content-Length: {len(body)}")
        sock.sendall(("\r\n".join(head) + "\r\n\r\n").encode("ascii") + (body or b""))
        chunks = []
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            chunks.append(chunk)
        raw = b"".join(chunks)
    except socket.timeout as e:
        raise TimeoutError(f"no answer from the bridge host within {timeout:.0f}s") from e
    except OSError as e:  # connection reset: the host went away mid-request
        raise BridgeUnreachable(str(e)) from e
    finally:
        try:
            sock.close()
        except OSError:
            pass
    sep = raw.find(b"\r\n\r\n")
    if sep < 0:
        raise BridgeUnreachable("malformed answer from the bridge host")
    status_line = raw[: raw.find(b"\r\n")].decode("latin-1")
    try:
        status = int(status_line.split()[1])
    except (IndexError, ValueError):
        status = 0
    return status, raw[sep + 4:]


def call(method, path, payload=None, http_timeout=None):
    data = json.dumps(payload).encode() if payload is not None else None
    headers = {"Content-Type": "application/json"}
    tok = token()
    if tok:
        headers["X-Bridge-Token"] = tok
    else:
        die("No token found. Expected %LOCALAPPDATA%\\AgentBridge\\token.txt "
            "(or AGENT_BRIDGE_TOKEN env). Run host/install_host.py first.")
    try:
        status, body = _http(method, path, data, headers, http_timeout or HTTP_TIMEOUT)
    except BridgeUnreachable as e:
        die(f"Cannot reach Agent Bridge host at {BASE}: {e}\n"
            "Hints: browser with Agent Bridge extension running? host installed "
            "(host/install_host.py)? Check %LOCALAPPDATA%\\AgentBridge\\host.log. "
            "`bridge.py ensure` starts the browser and waits for the bridge.")
    except TimeoutError as e:
        return {"ok": False, "error": str(e)}
    try:
        return json.loads(body.decode("utf-8"))
    except ValueError:
        return {"ok": False, "error": f"HTTP {status}"}


def cmd(action, params, timeout=None):
    if SESSION and "session" not in params:
        params = {**params, "session": SESSION}
    payload = {"action": action, "params": params}
    http_timeout = None
    if timeout:
        payload["timeout"] = timeout
        http_timeout = max(HTTP_TIMEOUT, float(timeout) + 15.0)
    elif isinstance(params.get("timeoutMs"), (int, float)):
        http_timeout = max(HTTP_TIMEOUT, params["timeoutMs"] / 1000.0 + 20.0)
    return call("POST", "/cmd", payload, http_timeout)


def try_status():
    """/status without exiting when the host is down. None = unreachable."""
    try:
        status, body = _http("GET", "/status", None, {}, 4.0)
        return json.loads(body.decode("utf-8"))
    except (BridgeUnreachable, TimeoutError, ValueError):
        return None


def _safe_console_output():
    # Page text often holds emoji/CJK. When stdout is a pipe on Windows its
    # encoding is cp1252, and print() used to die with UnicodeEncodeError
    # (read/snapshot of Threads, IG, Flow...). Keep the encoding — callers
    # decode with it — but escape what it cannot represent.
    # Set PYTHONIOENCODING=utf-8 to get real UTF-8 instead.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="backslashreplace")
        except (AttributeError, ValueError):
            pass


# ---------------------------------------------------------------- arguments

VALUE_FLAGS = {
    "tab": int, "max": int, "chars": int, "session": str, "timeout": float, "file": str, "wait": int,
    "mode": str, "button": str, "text": str, "text-gone": str, "target": str, "state": str, "url": str,
    "expr": str, "selector": str, "offset": int, "until": str, "load-ms": int, "repeat": int, "delay": int,
    "modifiers": str, "trigger": str, "steps": int, "quality": int,
}
BOOL_FLAGS = {
    "json", "b64", "create", "focus", "real", "smart", "events", "double", "force", "clear", "enter", "keys",
    "stdin", "full", "jpeg", "viewport", "links", "deep", "reenter", "arm", "background", "visible",
    "continue", "end", "elements",
}


# bridge.py < 0.3 used argparse, which accepts any unique prefix of a flag
# (--sess, --ch, --js for --json). Keep that for the flags of that version.
LEGACY_FLAGS = ("json", "tab", "max", "chars", "b64", "session", "create", "focus")


def expand_flag(name):
    if name in BOOL_FLAGS or name in VALUE_FLAGS:
        return name
    hits = [f for f in LEGACY_FLAGS if f.startswith(name)]
    return hits[0] if len(hits) == 1 else name


class Args:
    def __init__(self):
        self.command = None
        self.args = []
        self.flags = {}

    def __getattr__(self, name):  # a.tab, a.json, a.text_gone ...
        return self.flags.get(name.replace("_", "-"))


def parse_args(argv):
    """Flags may appear anywhere. Anything that is not a known flag is a
    positional argument, so text such as "--note" or "-5" can be typed as is."""
    a = Args()
    pos = []
    i = 0
    while i < len(argv):
        tok = argv[i]
        if tok.startswith("--") and len(tok) > 2:
            name, eq, val = tok[2:].partition("=")
            name = expand_flag(name)
            if name in BOOL_FLAGS and not eq:
                a.flags[name] = True
                i += 1
                continue
            if name in VALUE_FLAGS:
                if not eq:
                    i += 1
                    if i >= len(argv):
                        die(f"--{name} needs a value")
                    val = argv[i]
                try:
                    a.flags[name] = VALUE_FLAGS[name](val)
                except ValueError:
                    die(f"--{name}: invalid value {val!r}")
                i += 1
                continue
        pos.append(tok)
        i += 1
    if not pos:
        die(__doc__.strip(), 2)
    a.command, a.args = pos[0], pos[1:]
    return a


def win_path(p):
    """Absolute Windows path (relative to the caller's directory; Git Bash
    /c/dir/file and ~ understood)."""
    s = str(p).strip().strip('"')
    if len(s) > 2 and s[0] == "/" and s[2] == "/" and s[1].isalpha():
        s = f"{s[1].upper()}:\\{s[3:]}"
    return os.path.abspath(os.path.expanduser(s))


def text_source(a, rest, index, what):
    """The text/code argument: positional, --file PATH (UTF-8) or --stdin."""
    if a.file:
        with open(a.file, "r", encoding="utf-8-sig") as f:
            return f.read(), rest
    if a.stdin:
        return sys.stdin.buffer.read().decode("utf-8-sig"), rest
    if len(rest) <= index:
        die(f"{what} is required (or use --file PATH / --stdin)")
    return rest[index], rest[:index] + rest[index + 1:]


def is_number(s):
    try:
        float(s)
        return True
    except (TypeError, ValueError):
        return False


def find_browser():
    env = os.environ.get("AGENT_BRIDGE_BROWSER")
    if env:
        return env
    for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("LOCALAPPDATA")):
        if base:
            p = os.path.join(base, "Google", "Chrome", "Application", "chrome.exe")
            if os.path.isfile(p):
                return p
    return None


def ensure(url=None, wait_s=75):
    """Make sure a browser with the bridge is up: start Chrome (profile Default)
    when nothing answers, then wait for the extension to connect."""
    st = try_status()
    if st and st.get("connected"):
        return {"ok": True, "data": {"state": "OK", **st}}
    exe = find_browser()
    if not exe:
        return {"ok": False, "error": "bridge is down and chrome.exe was not found (set AGENT_BRIDGE_BROWSER)"}
    import subprocess

    args = [exe, "--profile-directory=Default"] + ([url] if url else [])
    flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    subprocess.Popen(args, close_fds=True, creationflags=flags, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    deadline = time.time() + wait_s
    while time.time() < deadline:
        time.sleep(1.0)
        st = try_status()
        if st and st.get("connected"):
            return {"ok": True, "data": {"state": "STARTED", **st}}
    return {"ok": False, "error": f"browser started but the bridge did not connect within {wait_s}s "
                                  "(open the Agent Bridge icon / side panel once; check host.log)"}


def prefer(names):
    """Read or set the browser that should own the bridge when several run."""
    path = os.path.join(app_dir(), "config.json")
    try:
        with open(path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except (OSError, ValueError):
        cfg = {}
    if names:
        if names == ["none"]:
            cfg.pop("preferBrowser", None)
        else:
            cfg["preferBrowser"] = [n.lower() for n in names]
        os.makedirs(app_dir(), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2)
    return {"ok": True, "data": {"preferBrowser": cfg.get("preferBrowser") or [], "config": path}}


def build(a):
    """Translate the command line into (action, params) or a ready result."""
    name, rest = a.command, list(a.args)
    tab = {"tabId": a.tab} if a.tab is not None else {}

    if name == "status":
        return call("GET", "/status")
    if name in ("tabs", "list_tabs"):
        return "list_tabs", {}
    if name == "sessions":
        return "sessions", {}
    if name == "new-tab":
        p = {"url": rest[0]}
        if a.background:
            p["background"] = True
        if a.until:
            p["waitUntil"] = a.until
        return "new_tab", p
    if name == "activate":
        return "activate_tab", {"tabId": int(rest[0]), **({"focusWindow": True} if a.focus else {})}
    if name == "close":
        ids = [int(x) for x in rest] or ([a.tab] if a.tab is not None else [])
        if not ids:
            die("close needs a tab id (close 123, or close --tab 123)")
        return "close_tab", ({"tabId": ids[0]} if len(ids) == 1 else {"tabIds": ids})
    if name == "close-session":
        return "close_session", {}
    if name == "navigate":
        p = {"url": rest[0], **tab}
        if a.until:
            p["waitUntil"] = a.until
        if a.load_ms is not None:
            p["waitMs"] = a.load_ms
        return "navigate", p
    if name in ("back", "forward", "reload"):
        p = dict(tab)
        if a.until:
            p["waitUntil"] = a.until
        return {"back": "go_back", "forward": "go_forward", "reload": "reload"}[name], p
    if name == "snapshot":
        p = dict(tab)
        if a.max:
            p["maxElements"] = a.max
        if a.selector:
            p["selector"] = a.selector
        if a.viewport:
            p["viewportOnly"] = True
        if a.elements:
            p["elements"] = True  # with --json: data.elements = [{ref, role, text, x, y, …}]
        return "snapshot", p
    if name == "read":
        p = dict(tab)
        if a.chars:
            p["maxChars"] = a.chars
        if a.selector:
            p["selector"] = a.selector
        if a.offset:
            p["offset"] = a.offset
        if a.links:
            p["links"] = True
        if a.deep:
            p["deep"] = True
        return "read_text", p
    if name == "find":
        p = {"target": rest[0], **tab}
        if a.max:
            p["max"] = a.max
        if a.visible:
            p["visibleOnly"] = True
        if a.wait:
            p["wait"] = a.wait
        return "find", p
    if name == "click":
        p = {"target": rest[0], **tab}
        mode = a.mode or ("real" if a.real else "smart" if a.smart else "events" if a.events else None)
        if mode:
            p["mode"] = mode
        for flag, key in (("wait", "wait"), ("button", "button"), ("modifiers", "modifiers")):
            if a.flags.get(flag) is not None:
                p[key] = a.flags[flag]
        if a.double:
            p["double"] = True
        if a.force:
            p["force"] = True
        return "click", p
    if name == "fill":
        if a.file or a.stdin:
            value, rest = text_source(a, rest, 1, "value")
        else:
            if len(rest) < 2:
                die("fill TARGET VALUE")
            value = rest[1]
        p = {"target": rest[0], "value": value, **tab}
        if a.mode:
            p["mode"] = a.mode
        return "fill", p
    if name == "key":
        if not rest:
            die("key needs at least one key (key Enter, key Control+A)")
        p = {"key": rest[0], **tab} if len(rest) == 1 else {"keys": rest, **tab}
        if a.repeat:
            p["repeat"] = a.repeat
        if a.delay:
            p["delayMs"] = a.delay
        return "press_key", p
    if name == "type":
        if a.clear and not rest and not a.file and not a.stdin:
            text = ""
        else:
            text, rest = text_source(a, rest, 0, "text")
        p = {"text": text, **tab}
        target = a.target or (rest[0] if rest else None)
        if target:
            p["target"] = target
        if a.clear:
            p["clear"] = True
        if a.enter:
            p["pressEnter"] = True
        if a.keys:
            p["keys"] = True
        if a.delay:
            p["delayMs"] = a.delay
        if a.end:
            p["caret"] = "end"
        return "type_text", p
    if name in ("clickxy", "mouseclick"):
        p = {"x": float(rest[0]), "y": float(rest[1]), **tab}
        if a.double or (len(rest) > 2 and rest[2] == "double"):
            p["double"] = True
        if a.button:
            p["button"] = a.button
        if a.modifiers:
            p["modifiers"] = a.modifiers
        return ("click_xy" if name == "clickxy" else "mouse_click"), p
    if name == "mousemove":
        return "mouse_move", {"x": float(rest[0]), "y": float(rest[1]), **tab}
    if name == "hover":
        if len(rest) >= 2 and is_number(rest[0]) and is_number(rest[1]):
            p = {"x": float(rest[0]), "y": float(rest[1]), **tab}
        else:
            p = {"target": rest[0], **tab}
        if a.reenter:
            p["reenter"] = True
        if a.wait:
            p["wait"] = a.wait
        return "hover", p
    if name == "drag":
        if len(rest) == 4 and all(is_number(x) for x in rest):
            p = {"fromX": float(rest[0]), "fromY": float(rest[1]), "toX": float(rest[2]), "toY": float(rest[3])}
        elif len(rest) == 2:
            p = {"from": rest[0], "to": rest[1]}
        else:
            die("drag FROM TO   (two targets)   or   drag X1 Y1 X2 Y2")
        if a.steps:
            p["steps"] = a.steps
        return "drag", {**p, **tab}
    if name == "scroll":
        p = dict(tab)
        if rest and rest[0] in ("up", "down", "left", "right"):
            p["direction"] = rest[0]
            if len(rest) > 1:
                p["amount"] = int(rest[1])
            if a.target:
                p["target"] = a.target
        elif rest and rest[0] in ("top", "bottom"):
            p["to"] = rest[0]
            if a.target:
                p["target"] = a.target
        elif rest:
            p["target"] = rest[0]
        return "scroll", p
    if name == "shot":
        p = {"returnBase64": bool(a.b64), **tab}
        if rest:
            p["filename"] = rest[0]
        if a.full:
            p["fullPage"] = True
        if a.selector or a.target:
            p["target"] = a.selector or a.target
        if a.jpeg:
            p["format"] = "jpeg"
        if a.quality:
            p["quality"] = a.quality
        return "screenshot", p
    if name == "upload":
        if a.trigger:
            if not rest:
                die("upload PATH --trigger SELECTOR")
            paths, p = rest, {"trigger": a.trigger}
        elif a.target:
            paths, p = rest, {"target": a.target}
        elif len(rest) >= 2:
            paths, p = rest[:-1], {"target": rest[-1]}  # upload PATH... TARGET (as before)
        elif len(rest) == 1:
            paths, p = rest, {}
        else:
            die("upload PATH [TARGET]")
        paths = [win_path(x) for x in paths]
        missing = [x for x in paths if not os.path.isfile(x)]
        if missing:  # an error result, not a bare exit: --json callers still get their envelope
            return {"ok": False, "error": f"file not found: {missing[0]}"}
        p.update({"path": paths[0]} if len(paths) == 1 else {"paths": paths})
        return "upload_file", {**p, **tab}
    if name == "context":
        return "tabs_context", {"createIfEmpty": bool(a.create)}
    if name == "claim":
        return "claim_tab", {"tabId": int(rest[0])}
    if name == "release":
        return "release_tab", {"tabId": int(rest[0])}
    if name == "dialog":
        p = {"accept": not (rest and rest[0] == "dismiss"), **tab}
        if len(rest) > 1:
            p["promptText"] = rest[1]
        if a.arm:
            p["arm"] = True
        return "handle_dialog", p
    if name == "config":
        if not rest:
            return "get_config", {}
        if len(rest) == 1 and rest[0] in ("separate", "same"):
            return "set_config", {"windowMode": rest[0]}
        if len(rest) != 2:
            die("config   |   config separate|same   |   config KEY VALUE   (awake on|off, idleDetachMs 60000, "
                "autoDialog off|accept|dismiss, windowWidth 1280, windowHeight 900, windowState normal|minimized, "
                "noAwakeHosts host1,host2)")
        key, raw = rest
        if raw.lower() in ("on", "true", "yes"):
            value = True
        elif raw.lower() in ("off", "false", "no") and key != "autoDialog":
            value = False
        elif is_number(raw):
            value = int(float(raw))
        elif key == "noAwakeHosts":
            value = [h.strip() for h in raw.split(",") if h.strip()]
        else:
            value = raw
        return "set_config", {key: value}
    if name == "reload-ext":
        return "reload_extension", {}
    if name == "eval":
        code, rest = text_source(a, rest, 0, "code")
        return "eval_js", {"code": code, **tab}
    if name == "info":
        return "page_info", dict(tab)
    if name == "awake":
        secs = 300
        if rest:
            secs = 0 if rest[0] in ("off", "0") else int(float(rest[0]))
        return "keep_awake", {"seconds": secs, **tab}
    if name == "window":
        p = dict(tab)
        if not rest:
            return "window", p
        sub = rest[0]
        if sub == "size" and len(rest) == 3:
            p.update(width=int(rest[1]), height=int(rest[2]))
        elif sub == "pos" and len(rest) == 3:
            p.update(left=int(rest[1]), top=int(rest[2]))
        elif sub in ("minimize", "minimized"):
            p["state"] = "minimized"
        elif sub in ("restore", "normal"):
            p["state"] = "normal"
        elif sub in ("maximize", "maximized"):
            p["state"] = "maximized"
        elif sub == "focus":
            p["focus"] = True
        else:
            die("window [size W H | pos X Y | minimize | restore | maximize | focus]")
        return "window", p
    if name in ("wait-for", "waitfor") or (name == "wait" and not (rest and is_number(rest[0]))):
        p = dict(tab)
        target = a.target or a.selector or (rest[0] if rest else None)
        if target:
            p["target"] = target
        # the JS condition is --expr: "--js" was a valid abbreviation of --json before 0.3
        for flag, key in (("state", "state"), ("text", "text"), ("text-gone", "textGone"), ("url", "url"), ("expr", "js")):
            if a.flags.get(flag) is not None:
                p[key] = a.flags[flag]
        p["timeoutMs"] = int((a.timeout or 30) * 1000)
        return "wait_for", p
    if name == "wait":
        time.sleep(int(float(rest[0])) / 1000.0)
        return {"ok": True, "data": {"waited_ms": int(float(rest[0]))}}
    if name == "batch":
        raw, rest = text_source(a, rest, 0, "steps file") if (a.file or a.stdin) else (None, rest)
        if raw is None:
            if not rest:
                die("batch STEPS.json   (a JSON array of {action, params}; or --stdin)")
            with open(rest[0], "r", encoding="utf-8-sig") as f:
                raw = f.read()
        steps = json.loads(raw)
        if isinstance(steps, dict):
            steps = steps.get("steps")
        p = {"steps": steps}
        if a.flags.get("continue"):
            p["stopOnError"] = False
        return "batch", p
    if name == "ensure":
        return ensure(rest[0] if rest else None, int(a.timeout) if a.timeout else 75)
    if name == "prefer":
        return prefer(rest)
    die(f"Unknown command: {name}\n\n{__doc__.strip()}")


def show(name, out):
    """Human-readable output (the --json form is the stable one for scripts)."""
    d = out.get("data") or {}
    if name == "status":
        ext = out.get("extension") or {}
        print(f"connected : {out.get('connected')}")
        print(f"extension : {ext.get('id','?')} v{ext.get('version','?')}")
        host = out.get("host")
        if host:
            print(f"host      : v{host.get('version')} (pid {host.get('pid')}, python {host.get('python')})")
        print(f"uptime_s  : {out.get('uptime_s')}")
        if out.get("browser"):
            pref = out.get("prefer_browser")
            print(f"browser   : {out['browser']}" + (f" (preferred: {', '.join(pref)})" if pref else ""))
        last = out.get("last_cmd")
        if last:
            print(f"last cmd  : {last.get('age_s')}s ago ({last.get('action')}, session {last.get('session')})")
    elif name in ("tabs", "list_tabs"):
        for t in d:
            mark = "*" if t.get("active") else " "
            grp = f"  <{t['agentSession']}>" if t.get("agentSession") else ""
            print(f"{mark} [{t['tabId']}] {t['title'][:60]}{grp}\n    {t['url'][:110]}")
    elif name == "context":
        print(f"session {d.get('session')} — group {d.get('groupTitle')} (id {d.get('groupId')}, window {d.get('windowId')})")
        for t in d.get("tabs", []):
            mark = ">" if t["tabId"] == d.get("currentTabId") else " "
            print(f"{mark} [{t['tabId']}] {t['title'][:60]}\n    {t['url'][:110]}")
    elif name == "sessions":
        for s in d:
            print(f"{s['session']:<24} tabs={s['tabs']} window={s['windowId']} current={s['currentTabId']}"
                  f"{' busy' if s.get('busy') else ''}{' awake=' + str(s['awakeTabs']) if s.get('awakeTabs') else ''}")
    elif name == "snapshot":
        print(f"TAB {d.get('tabId')} — {d.get('title','')}\n{d.get('url','')}\n---")
        print(d.get("outline", ""))
        if d.get("omitted"):
            print(f"[{d['omitted']} more elements not shown: raise --max, or narrow with --selector / --viewport]", file=sys.stderr)
    elif name == "read":
        print(d.get("text", ""))
        if d.get("truncated"):
            print(f"\n[… {d.get('total', 0) - d.get('chars', 0) - (d.get('offset') or 0)} more characters: read --offset "
                  f"{(d.get('offset') or 0) + d.get('chars', 0)}]", file=sys.stderr)
        for link in d.get("links") or []:
            print(f"LINK {link.get('text','')[:60]} -> {link.get('href')}")
    elif name == "find":
        print(f"{d.get('count')} match(es)")
        for m in d.get("matches", []):
            flags = "".join([" hidden" if not m.get("visible") else "", " offscreen" if not m.get("inViewport") else "", " disabled" if not m.get("enabled") else ""])
            print(f"[{m['ref']}] {m['role']} \"{m['text']}\" @{m['x']},{m['y']} {m['w']}x{m['h']}{flags}")
    elif name == "shot":
        if d.get("file"):  # host >= 0.2.1 writes the file itself (absolute path)
            print(f"saved: {d['file']}")
        elif d.get("path"):
            path = os.path.join(os.environ.get("USERPROFILE", ""), *d["path"].split("/"))
            print(f"saved: {path}")
        else:
            print(f"(base64 png, {len(d.get('base64',''))} chars)")
        if d.get("warning"):
            print(f"warning: {d['warning']}", file=sys.stderr)
    else:
        print(json.dumps(d, indent=2, default=str))


def main():
    _safe_console_output()
    a = parse_args(sys.argv[1:])
    global SESSION
    if a.session:
        SESSION = a.session

    built = build(a)
    if isinstance(built, dict):
        out = built
    else:
        action, params = built
        out = cmd(action, params, a.timeout if a.command not in ("wait-for", "waitfor", "wait") else None)

    if a.json:
        # exit code stays 0 here, as before: --json callers read "ok" from the output
        print(json.dumps(out, indent=2))
        return

    if not out.get("ok"):
        die(f"ERROR: {out.get('error')}")
    show(a.command, out)


if __name__ == "__main__":
    main()
