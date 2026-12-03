#!/usr/bin/env python3
"""
Agent Bridge — native messaging host installer (Windows, per-user, no admin).

Registers com.agentbridge.host for Chrome / Edge / Chromium / Brave (HKCU):
  1. Copies agentbridge_host.py to %LOCALAPPDATA%\\AgentBridge\\
  2. Writes run.bat wrapper (console-less pythonw if available) — only when it
     does not exist yet, or with --rewrite-runner
  3. Writes the native messaging manifest JSON (allowed_origins = every known
     extension id: the unpacked/developer build, the Chrome Web Store build,
     ids given with --extension-id, and ids already in an existing manifest)
  4. Sets HKCU registry keys pointing at the manifest

  python install_host.py                          # install / update
  python install_host.py --extension-id <id>      # also allow another build of the extension
  python install_host.py --origins-only --extension-id <id>   # only add the id, touch nothing else
  python install_host.py --rewrite-runner         # recreate run.bat with this Python

Uninstall: delete %LOCALAPPDATA%\\AgentBridge and the registry keys below.
"""

import argparse
import json
import os
import re
import shutil
import sys

HOST_NAME = "com.agentbridge.host"
# Unpacked / developer build: the "key" in extension/manifest.json pins this id.
DEV_EXT_ID = "pmgcomgilkgmiofkfklngddfbilacklk"
# Chrome Web Store build (item created 2026-12-03; the store assigns its own id).
STORE_EXT_IDS = ["loaebojancfckbpbmobnbigemncfnlgo"]
REG_PATHS = [
    r"Software\Google\Chrome\NativeMessagingHosts",
    r"Software\Microsoft\Edge\NativeMessagingHosts",
    r"Software\Chromium\NativeMessagingHosts",
    r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts",
]
ID_RE = re.compile(r"^[a-p]{32}$")


def origin(ext_id):
    return f"chrome-extension://{ext_id}/"


def existing_origins(manifest_path):
    try:
        with open(manifest_path, encoding="utf-8-sig") as f:
            data = json.load(f)
        return [o for o in data.get("allowed_origins", []) if isinstance(o, str)]
    except (OSError, ValueError):
        return []


def parse_args(argv):
    ap = argparse.ArgumentParser(description="Install the Agent Bridge native messaging host (per user).")
    ap.add_argument("--extension-id", action="append", default=[], metavar="ID",
                    help="also allow this extension id (repeatable)")
    ap.add_argument("--origins-only", action="store_true",
                    help="only add extension ids to the existing manifest; do not copy the host or touch run.bat")
    ap.add_argument("--rewrite-runner", action="store_true",
                    help="recreate run.bat with the Python running this installer")
    a = ap.parse_args(argv)
    for ext_id in a.extension_id:
        if not ID_RE.match(ext_id):
            ap.error(f"not an extension id: {ext_id!r} (32 letters a-p)")
    return a


def main(argv=None):
    a = parse_args(sys.argv[1:] if argv is None else argv)
    app_dir = os.path.join(os.environ["LOCALAPPDATA"], "AgentBridge")
    os.makedirs(app_dir, exist_ok=True)
    manifest_path = os.path.join(app_dir, f"{HOST_NAME}.json")
    dst_script = os.path.join(app_dir, "agentbridge_host.py")
    bat = os.path.join(app_dir, "run.bat")

    if a.origins_only and not os.path.exists(manifest_path):
        sys.exit(f"--origins-only: {manifest_path} does not exist; run the installer without it first")

    if not a.origins_only:
        # 1. copy host script (installed copy is independent of this repo)
        src = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agentbridge_host.py")
        shutil.copyfile(src, dst_script)

        # 2. bat wrapper — prefer pythonw (no console window). An existing run.bat
        # is kept: it may pin a Python on purpose.
        if a.rewrite_runner or not os.path.exists(bat):
            py = sys.executable
            pyw = os.path.join(os.path.dirname(py), "pythonw.exe")
            if os.path.exists(pyw):
                py = pyw
            with open(bat, "w", encoding="utf-8", newline="\r\n") as f:
                f.write(f'@echo off\r\n"{py}" "{dst_script}"\r\n')
            print(f"  [ok] run.bat -> {py}")
        else:
            print(f"  [kept] existing run.bat ({bat}); --rewrite-runner recreates it")

    # 3. native messaging manifest: every id that may connect, old ones kept
    origins = []
    for o in [origin(DEV_EXT_ID)] + [origin(i) for i in STORE_EXT_IDS] + existing_origins(manifest_path) + [origin(i) for i in a.extension_id]:
        if o not in origins:
            origins.append(o)
    manifest = {
        "name": HOST_NAME,
        "description": "Agent Bridge — lets local agents control the browser via the Agent Bridge extension",
        "path": bat,
        "type": "stdio",
        "allowed_origins": origins,
    }
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)

    if a.origins_only:
        print("Allowed extension ids updated:")
        for o in origins:
            print(f"  {o}")
        print("The browser reads this when the extension (re)connects: reload the extension or restart the browser.")
        return

    # 3b. host config (kept if it exists). preferBrowser: when several browsers
    # run the extension, this one's host owns the port (see README, v0.3).
    config_path = os.path.join(app_dir, "config.json")
    if not os.path.exists(config_path):
        with open(config_path, "w", encoding="utf-8") as f:
            json.dump({"port": 8765, "preferBrowser": ["chrome"]}, f, indent=2)

    # 4. registry (HKCU — no admin needed)
    import winreg

    for reg_path in REG_PATHS:
        try:
            key = winreg.CreateKey(winreg.HKEY_CURRENT_USER, reg_path + "\\" + HOST_NAME)
            winreg.SetValueEx(key, None, 0, winreg.REG_SZ, manifest_path)
            winreg.CloseKey(key)
            print(f"  [ok] HKCU\\{reg_path}\\{HOST_NAME}")
        except OSError as e:
            print(f"  [skip] HKCU\\{reg_path}: {e}")

    print()
    print("Agent Bridge host installed.")
    print(f"  script   : {dst_script}")
    print(f"  manifest : {manifest_path}")
    for o in origins:
        print(f"  allowed  : {o}")
    print("Install the extension (Chrome Web Store, or chrome://extensions > Developer mode > Load unpacked),")
    print("open the Agent Bridge side panel once, then the HTTP API is live on 127.0.0.1:8765.")
    print("Token for external agents: see %LOCALAPPDATA%\\AgentBridge\\token.txt")


if __name__ == "__main__":
    main()
