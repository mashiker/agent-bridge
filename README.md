# Agent Bridge

Let AI agents use your browser: with your sign-ins, in tabs they keep to themselves, while you keep working.

- **Side panel chat** with any OpenAI-compatible model (Ollama, LM Studio, OpenAI, OpenRouter, your own router).
- **Local API** for your own agents and scripts: HTTP on `127.0.0.1`, token-protected, plus a command-line client.

Chrome extension (Manifest V3, Chrome 116+) · no server, no account, no analytics · [Privacy policy](PRIVACY.md) · [MIT](LICENSE)

| Side panel | Your own agents and scripts |
|---|---|
| ![Side panel](docs/images/screenshot-1-side-panel.png) | ![Local API](docs/images/screenshot-2-local-api.png) |

## What it can do

- **Tabs**: open, switch, close, back/forward, reload, wait for a page to load. The agent works in its own tab group (for the local API, in its own window), so it never takes over the tab you are using. Several agents can work at once, each in its own named session.
- **Read**: an outline of the page's buttons, links and fields with stable references, page text (by selector, with paging), element search, screenshots (visible area, full page, a single element).
- **Act**: click (programmatic, or a real mouse click on an element), fill inputs, drop-downs, checkboxes and rich text editors, type text, key combinations, hover, drag, scroll, upload files.
- **Wait**: until an element appears, disappears or becomes enabled, until a text shows up or goes away, until the address changes.
- **Dialogs**: `alert`/`confirm`/`prompt` and "Leave site?" are reported at once and can be answered (or answered automatically).
- **Works in the background**: agent tabs keep rendering and accept real input as background tabs and in covered or minimized windows. Nothing is brought to the front.
- **Run a JavaScript expression** in the page when your agent asks for it (through Chrome's debugger API only).

## Install

### 1. The extension

From the Chrome Web Store (coming soon at <https://chromewebstore.google.com/detail/loaebojancfckbpbmobnbigemncfnlgo>), or from source: `chrome://extensions` → Developer mode → **Load unpacked** → the `extension/` folder.

### 2. Side panel chat

Click the Agent Bridge toolbar icon (or press `Ctrl+Shift+U`), open ⚙ and set an OpenAI-compatible endpoint that supports tool calling, a model, and an API key if the endpoint needs one. Then ask, for example: *"Open example.com and tell me the page title."*

### 3. Local API (optional)

The local API needs a small companion program (a native messaging host) on your computer. The installer is for Windows; it needs Python 3.8 or newer (tested with 3.11 and 3.14) and no administrator rights.

```bash
git clone https://github.com/mashiker/agent-bridge
cd agent-bridge
python host/install_host.py                     # the Chrome Web Store build and the unpacked build
python host/install_host.py --extension-id <ID> # any other build of the extension as well
```

The installer allows the Chrome Web Store build (`loaebojancfckbpbmobnbigemncfnlgo`) and the unpacked build from `extension/` (`pmgcomgilkgmiofkfklngddfbilacklk`). For another build, pass its id as shown at `chrome://extensions` with Developer mode on.

The installer copies the host to `%LOCALAPPDATA%\AgentBridge\`, writes `run.bat` and `config.json`, and registers `com.agentbridge.host` for Chrome, Edge, Chromium and Brave under `HKCU`. Open the side panel once: the dot next to the title turns green and the API listens on `127.0.0.1:8765`. Programs authenticate with the token in `%LOCALAPPDATA%\AgentBridge\token.txt`.

Uninstall: delete `%LOCALAPPDATA%\AgentBridge` and the registry keys `HKCU\Software\<browser>\NativeMessagingHosts\com.agentbridge.host`.

## Use it from your own agents

### Command-line client

`skill/scripts/bridge.py` (Python standard library only) reads the token by itself.

```bash
B="python skill/scripts/bridge.py"
$B status                                   # connected, versions, which browser serves the API
$B new-tab https://example.com              # opens a tab in the agent's own tab group
$B snapshot                                 # outline: [n] role "text" … @x,y
$B click "text=More information"            # or a ref from the snapshot: click 12
$B fill "css=#email" "dana@example.com"
$B key Enter                                # also: key Control+A Backspace
$B wait-for --text "Thank you" --timeout 20
$B read --chars 4000
$B shot result                              # file in Downloads/AgentBridge/
$B eval "document.title"
$B close-session
```

Add `--json` for machine-readable output, `--session NAME` for a separate tab group per agent, `--tab ID` to act on a specific tab, `--timeout SEC` for long commands. Run `python skill/scripts/bridge.py` without arguments for the full list.

`skill/SKILL.md` describes the same for AI coding agents. Copy the `skill/` folder into your agent's skills directory.

### HTTP API

```
GET  /status                          → {ok, connected, extension, host, browser, uptime_s, pending}
POST /cmd  {action, params, timeout?} → {ok, data | error, elapsed_ms}
Header: X-Bridge-Token: <contents of token.txt>
```

```bash
curl -s http://127.0.0.1:8765/cmd -H "Content-Type: application/json" \
  -H "X-Bridge-Token: $(cat "$LOCALAPPDATA/AgentBridge/token.txt")" \
  -d '{"action":"snapshot","params":{"session":"my-agent"}}'
```

- `timeout` is in seconds (default 30, `batch` 120, maximum 600); a command's own `timeoutMs` extends it.
- `params.session` chooses the tab group; `params.tabId` targets any tab.

### Actions

| Group | Actions |
|---|---|
| Tabs and sessions | `list_tabs`, `tabs_context`, `sessions`, `new_tab`, `activate_tab`, `close_tab`, `close_session`, `claim_tab`, `release_tab`, `navigate`, `go_back`, `go_forward`, `reload`, `window` |
| Read | `snapshot`, `read_text`, `find`, `screenshot`, `page_info`, `eval_js` |
| Act | `click`, `fill`, `type_text`, `press_key`, `click_xy`, `mouse_click`, `mouse_move`, `hover`, `drag`, `scroll`, `upload_file`, `handle_dialog` |
| Wait | `wait_for` |
| Other | `batch`, `keep_awake`, `get_config`, `set_config`, `status`, `reload_extension` |

Targets: a ref from `snapshot` (`"12"`), `"css=SELECTOR"`, `"text=Visible text"` (exact match preferred; `text="Exact"` to require it), or `"xpath=//a"`. CSS and text targets also search shadow DOM and same-origin iframes.

## How it works

```
[side panel chat] ──fetch──▶ [your OpenAI-compatible endpoint]
        │
        ▼  chrome.runtime
[service worker: background.js + src/*.js] ── chrome.debugger / chrome.scripting ──▶ tabs
        ▲  native messaging (com.agentbridge.host)
[host/agentbridge_host.py] ── HTTP 127.0.0.1:8765 (token) ◀── CLI, agents, scripts
```

- **Real input.** Clicks, keys and typing go through the Chrome DevTools Protocol, so web applications receive trusted events. Before input on a freshly loaded page the extension waits for its first paint: Chrome drops input that arrives earlier, while reporting success.
- **Background tabs.** While the debugger is attached, focus emulation keeps the page "visible", so it renders and accepts input without being brought to the front. Minimized windows additionally get a tiny screencast that keeps the compositor running.
- **Screenshots** come from that screencast, which is fast and correct for background tabs.
- **The debugger** is attached only to tabs the agent works in and released about 45 seconds after the last command. Chrome shows "Agent Bridge started debugging this browser" meanwhile.
- **Several browsers.** Every browser with the extension starts its own host; the one listed first in `preferBrowser` (`config.json`, default Chrome) owns the port.

## Security and privacy

- The local API listens only on `127.0.0.1`, requires the token, and refuses requests addressed to other host names.
- Nothing is sent to the developer. Page content goes only to the endpoint you configure or to the programs that call your local API. See [PRIVACY.md](PRIVACY.md).
- `eval_js` runs code only through `chrome.debugger` (`Runtime.evaluate`); the extension never evaluates strings itself.
- Do not install the Chrome Web Store build and an unpacked build in the same browser profile: both would start a host and compete for the port.

## Development

Requirements: Google Chrome, Node.js 22+, Python 3.

```bash
node test/run_all.mjs                 # host, smoke, core, input, fullstack suites (real Chrome, headless, throwaway profile)
node test/run_all.mjs --headed        # the same with visible windows
python -I tools/build_cws_zip.py      # Chrome Web Store zip (no "key"), with policy checks
node tools/store/make_assets.mjs      # store screenshots and promo tiles from the running extension
```

The suites never touch an installed bridge: the test copy of the extension talks to a separate native host name, registered only while the tests run, on port 18765.

```
extension/   manifest.json · background.js · sidepanel.{html,css,js} · src/*.js · page/lib.js
host/        agentbridge_host.py (native host + HTTP API) · install_host.py (Windows installer)
skill/       SKILL.md · scripts/bridge.py (CLI, importable as a module)
test/        run_all.mjs · host_test.py · e2e_*.mjs · live_verify.mjs · lib/ · fixtures/
tools/       build_cws_zip.py · store/make_assets.mjs
```

## Limitations

- Cross-origin iframes are not yet targetable; browser pages (`chrome://`, the Chrome Web Store) cannot be scripted by any extension.
- The real mouse over the visible agent tab can disturb hover menus and drags; background tabs and minimized windows are not affected.
- The installer is Windows-only. The host itself is plain Python; on macOS or Linux, register the native messaging manifest by hand.

## License

[MIT](LICENSE) © 2026 Archisight
