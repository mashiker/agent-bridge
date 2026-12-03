# Changelog

## 0.3.1 — 2026-12-03

First Chrome Web Store build.

- `eval_js` runs code only through the debugger API (`Runtime.evaluate`). The fallback that evaluated the code through `chrome.scripting` is gone; on pages the debugger cannot attach to, `eval_js` now fails with a clear message.
- Host 0.3.1: log lines are appended atomically, so the hosts of several browsers can share `host.log` without overwriting each other's lines.
- `install_host.py`: several extension ids (`--extension-id`, `--origins-only`); an existing `run.bat` is kept unless `--rewrite-runner` is given.
- Side panel: privacy note under the endpoint setting; neutral placeholders.
- Manifest summary within the store's 132 characters.
- `tools/build_cws_zip.py` builds the store zip (without the manifest `key`) and checks it; `tools/store/make_assets.mjs` renders the store images from the running extension.

## 0.3.0 — 2026-12-03

- **Awake mode**: agent tabs render and accept real input as background tabs and in covered or minimized windows, without being brought to the front.
- Input waits for the first paint of a new document (Chrome drops earlier input while reporting success).
- Screenshots from the screencast: fast and correct for background tabs; full page, single element and JPEG options.
- JavaScript dialogs and "Leave site?" prompts are tracked: commands return at once with the dialog, `handle_dialog` answers it, and `arm` / `autoDialog` answer it automatically.
- Frames of other extensions that made Chrome refuse the debugger are removed, and the command is retried.
- New commands: `find`, `hover`, `drag`, `wait_for`, `window`, `batch`, `sessions`, `close_session`, `page_info`, `keep_awake`, `go_back`, `go_forward`, `reload`. `click` has a real-mouse mode; `fill` types like a user and understands selects, checkboxes and rich text editors; key combinations.
- Stable snapshot references; snapshots reach into shadow DOM and same-origin iframes and never print password values.
- `new_tab` no longer brings the agent window to the front; sessions find their tab group again after an extension reload; new sessions join an open agent window.
- Host 0.3.0: preferred browser (`preferBrowser`), upload path checks, per-command time limits, `/status` details only with the token, `Host` header check.
- CLI: faster start-up, text from `--file` / `--stdin`, `--timeout`, `ensure`, `prefer`.

## 0.2.1 — 2026-11-05

- Host: no crash loop when stdout/stderr pipes are dead; screenshots written by the host.
- `handle_dialog` works for dialogs opened while the debugger is attached.

## 0.2.0 — 2026-10-12

- The agent works in its own tab group per session instead of the tab the user is looking at.

## 0.1.0 — 2026-08-16

- Side panel chat with any OpenAI-compatible endpoint, local HTTP API through a native messaging host.
