---
name: browser-bridge
description: Control the user's real Chrome/Edge/Brave browser through the Agent Bridge extension and its local API (127.0.0.1:8765, token-protected). Use when a task needs to open or navigate tabs, read a page, click, fill forms, type, wait for results, take screenshots or evaluate JavaScript in a browser that has the user's sign-ins. Works only where Agent Bridge and its companion host are installed.
---

# Browser Bridge

Drives the user's own browser through the Agent Bridge extension. Everything goes through one script (Python standard library only):

```bash
B="python <path-to>/skill/scripts/bridge.py"
```

## Before you start

- `B status` must show `connected : True`. If it does not, the browser is closed or the extension has not connected yet: `B ensure` opens Chrome and waits, or ask the user to click the Agent Bridge icon once.
- You work in your **own tab group** (for this API, in a separate agent window). Without `--tab`, commands act on your group's current tab, never on the tab the user is looking at. Use `--session NAME` (or `AGENT_BRIDGE_SESSION`) to get a group of your own when several agents run.
- Your tabs keep working as background tabs and in covered or minimized windows. Do not bring windows to the front; nothing requires it.

## Core loop

```bash
B new-tab https://example.com --json        # remember data.tabId; pass --tab ID afterwards in scripts
B snapshot                                  # [n] role "text" … @x,y   (refs stay valid while the element exists)
B click 12                                  # or "css=#submit", "text=Sign in", 'text="Exact"', "xpath=//a"
B fill "css=#email" "dana@example.com"      # types like a user and checks the result; selects, checkboxes too
B key Enter                                 # combinations: key Control+A Backspace
B wait-for --text "Saved" --timeout 20      # instead of sleeping; also: wait-for "css=#result" --state visible
B read --chars 8000                         # page text; --selector, --offset, --links
B shot result                               # screenshot file; --full, --selector SEL, --b64
B close-session                             # close every tab of your session when done
```

Add `--json` for structured output (exit code stays 0; read `ok`). Long text or code: `--file PATH` or `--stdin`.

## Useful commands

| Need | Command |
|---|---|
| A widget ignores the normal click (custom drop-downs, menus) | `B click TARGET --real` (scrolls it into view, checks nothing covers it, real mouse click) |
| Multi-line text, rich editors, email bodies | `B type --file body.txt "css=[contenteditable]" --clear` |
| Hover menus, row controls | `B hover TARGET` |
| Sliders, drag and drop between points | `B drag FROM TO` |
| Elements matching a target | `B find "css=button"` |
| Page outline as data | `B snapshot --elements --json` |
| Wait for text to disappear / the URL to change / a condition | `B wait-for --text-gone "Loading" · --url /done · --expr "window.ready === true"` |
| Upload files | `B upload a.pdf b.png "css=input[type=file]"`; input created by a button: `--trigger "text=Upload"` |
| A confirm dialog you expect | `B dialog accept --arm` before the click; an open dialog: `B dialog accept` |
| Back, forward, reload | `B back`, `B forward`, `B reload` |
| Several steps in one round trip | `B batch steps.json` (array of `{"action", "params"}`) |
| Agent window size or state | `B window size 1400 950`, `B window minimize` |

## Good to know

- A command that triggers `alert`/`confirm`/`prompt` returns at once with `"blocked": true` and the dialog's text; answer it with `B dialog accept|dismiss`.
- `clickxy X Y` outside the viewport is an error: scroll first (`B scroll TARGET`) or use `click TARGET --real`.
- `Element not found for target: 12 (stale ref …)` means the page re-rendered: take a new snapshot.
- `eval` accepts top-level `await`. It runs through the browser's debugger only; on pages the debugger cannot attach to (`chrome://`, the Chrome Web Store) it fails with a clear message.
- In a JavaScript regex literal, escape every `/` (`/https:\/\/x/`) or use `new RegExp("https://x")`; an unescaped slash is the most common `eval` error.
- Chrome shows "Agent Bridge started debugging this browser" while you work and for about 45 seconds after the last command. That is expected.
- Sign-ins, passkeys, captchas and OS file pickers are for the user; ask them.
- Every command has a time limit (about 30 s by default, `--timeout SEC` up to 600).
