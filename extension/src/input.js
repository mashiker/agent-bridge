// Agent Bridge — keyboard and mouse through CDP (real, trusted input events).

const MOD_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const MOD_ALIASES = {
  alt: "Alt",
  option: "Alt",
  opt: "Alt",
  control: "Control",
  ctrl: "Control",
  ctl: "Control",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
  win: "Meta",
  super: "Meta",
  os: "Meta",
  shift: "Shift",
};
const MOD_KEYS = {
  Alt: { key: "Alt", code: "AltLeft", keyCode: 18 },
  Control: { key: "Control", code: "ControlLeft", keyCode: 17 },
  Meta: { key: "Meta", code: "MetaLeft", keyCode: 91 },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 },
};

// name (lower case) -> [key, code, keyCode, text?]
const NAMED_KEYS = {
  enter: ["Enter", "Enter", 13, "\r"],
  return: ["Enter", "Enter", 13, "\r"],
  tab: ["Tab", "Tab", 9],
  escape: ["Escape", "Escape", 27],
  esc: ["Escape", "Escape", 27],
  backspace: ["Backspace", "Backspace", 8],
  delete: ["Delete", "Delete", 46],
  del: ["Delete", "Delete", 46],
  insert: ["Insert", "Insert", 45],
  space: [" ", "Space", 32, " "],
  spacebar: [" ", "Space", 32, " "],
  arrowup: ["ArrowUp", "ArrowUp", 38],
  arrowdown: ["ArrowDown", "ArrowDown", 40],
  arrowleft: ["ArrowLeft", "ArrowLeft", 37],
  arrowright: ["ArrowRight", "ArrowRight", 39],
  up: ["ArrowUp", "ArrowUp", 38],
  down: ["ArrowDown", "ArrowDown", 40],
  left: ["ArrowLeft", "ArrowLeft", 37],
  right: ["ArrowRight", "ArrowRight", 39],
  home: ["Home", "Home", 36],
  end: ["End", "End", 35],
  pageup: ["PageUp", "PageUp", 33],
  pagedown: ["PageDown", "PageDown", 34],
  pgup: ["PageUp", "PageUp", 33],
  pgdn: ["PageDown", "PageDown", 34],
  capslock: ["CapsLock", "CapsLock", 20],
  contextmenu: ["ContextMenu", "ContextMenu", 93],
  plus: ["+", "Equal", 187, "+"],
};
for (let i = 1; i <= 12; i++) NAMED_KEYS[`f${i}`] = [`F${i}`, `F${i}`, 111 + i];

const PUNCT_KEYS = {
  "-": ["Minus", 189],
  "=": ["Equal", 187],
  "[": ["BracketLeft", 219],
  "]": ["BracketRight", 221],
  "\\": ["Backslash", 220],
  ";": ["Semicolon", 186],
  "'": ["Quote", 222],
  ",": ["Comma", 188],
  ".": ["Period", 190],
  "/": ["Slash", 191],
  "`": ["Backquote", 192],
};
const SHIFTED_CHARS = { "!": "1", "@": "2", "#": "3", $: "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0", _: "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", '"': "'", "<": ",", ">": ".", "?": "/", "~": "`" };

// Send one input event. When the debugger session is dropped while the event is
// being handled, the event itself was almost always delivered (it is what made
// another extension's overlay appear): carry on with the rest of the sequence.
async function sendInput(cdp, method, params) {
  try {
    return await cdp(method, params);
  } catch (e) {
    if (e && e.detachedDuring) return { detached: true };
    throw e;
  }
}

function charKey(ch) {
  if (/^[a-z]$/i.test(ch)) return { key: ch, code: `Key${ch.toUpperCase()}`, keyCode: ch.toUpperCase().charCodeAt(0), text: ch, shift: ch !== ch.toLowerCase() };
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: 48 + Number(ch), text: ch };
  if (ch === " ") return { key: " ", code: "Space", keyCode: 32, text: " " };
  if (PUNCT_KEYS[ch]) return { key: ch, code: PUNCT_KEYS[ch][0], keyCode: PUNCT_KEYS[ch][1], text: ch };
  if (SHIFTED_CHARS[ch]) {
    const base = SHIFTED_CHARS[ch];
    const b = /^[0-9]$/.test(base) ? { code: `Digit${base}`, keyCode: 48 + Number(base) } : { code: PUNCT_KEYS[base][0], keyCode: PUNCT_KEYS[base][1] };
    return { key: ch, code: b.code, keyCode: b.keyCode, text: ch, shift: true };
  }
  return null; // not on a US keyboard: sent as text
}

// "Control+Shift+K", "ctrl+a", "Enter", "a", "F5", "Shift" -> { mods: [...], def }
function parseKeyCombo(combo) {
  const raw = String(combo);
  if (!raw) throw new Error("key is empty");
  let parts;
  if (raw === "+") parts = ["+"];
  else if (raw.length > 1 && raw.endsWith("++")) parts = raw.slice(0, -2).split("+").concat("+");
  else parts = raw.split("+");
  parts = parts.map((s) => (s.length > 1 ? s.trim() : s));
  const mods = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const m = MOD_ALIASES[parts[i].toLowerCase()];
    if (!m) throw new Error(`Unknown modifier "${parts[i]}" in key "${raw}" (use Control, Shift, Alt, Meta)`);
    if (!mods.includes(m)) mods.push(m);
  }
  const last = parts[parts.length - 1];
  const lastMod = MOD_ALIASES[last.toLowerCase()];
  if (lastMod && last.length > 1) {
    // a modifier pressed on its own ("Shift"), or as the last part ("Control+Shift")
    if (!mods.includes(lastMod)) mods.push(lastMod);
    return { mods, def: null, raw };
  }
  let def = null;
  const named = NAMED_KEYS[last.toLowerCase()];
  if (named && last.length > 1) def = { key: named[0], code: named[1], keyCode: named[2], text: named[3] };
  else if ([...last].length === 1) {
    // "Control+A" means the A key, not Control+Shift+A (which is a browser shortcut):
    // in a combination a letter never implies Shift
    const ch = mods.length && /^[A-Z]$/.test(last) ? last.toLowerCase() : last;
    def = charKey(ch) || { key: ch, code: "", keyCode: 0, text: ch, textOnly: true };
  }
  if (!def) {
    throw new Error(
      `Unsupported key: ${raw}. Use a single character, a name (Enter, Tab, Escape, Backspace, Delete, Space, Home, End, PageUp, PageDown, Arrow keys, F1-F12) ` +
        `or a combination such as Control+A, Shift+Tab, Control+Shift+K`
    );
  }
  return { mods, def, raw };
}

async function pressKeyCombo(cdp, combo) {
  const { mods, def } = parseKeyCombo(combo);
  let bits = 0;
  for (const m of mods) {
    bits |= MOD_BITS[m];
    const k = MOD_KEYS[m];
    await sendInput(cdp, "Input.dispatchKeyEvent", { type: "rawKeyDown", key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: bits, location: 1 });
  }
  let sentKey = mods.length ? mods[mods.length - 1] : "";
  if (def) {
    sentKey = def.key;
    if (def.textOnly) {
      // a character with no US-keyboard key (é, あ, emoji): insert it as text
      await cdp("Input.insertText", { text: def.text });
    } else {
      const shiftImplied = def.shift ? MOD_BITS.Shift : 0;
      const m = bits | shiftImplied;
      const base = { key: def.key, code: def.code, keyCode: def.keyCode, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode, modifiers: m };
      // with Control / Alt / Meta held a key is a shortcut, not text
      let text = bits & (MOD_BITS.Control | MOD_BITS.Alt | MOD_BITS.Meta) ? undefined : def.text;
      if (text && bits & MOD_BITS.Shift && /^[a-z]$/.test(text)) {
        text = text.toUpperCase();
        base.key = text;
      }
      await sendInput(cdp, "Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
      if (text) await sendInput(cdp, "Input.dispatchKeyEvent", { type: "char", text, unmodifiedText: def.text, ...base });
      await sendInput(cdp, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
    }
  }
  for (const m of [...mods].reverse()) {
    bits &= ~MOD_BITS[m];
    const k = MOD_KEYS[m];
    await sendInput(cdp, "Input.dispatchKeyEvent", { type: "keyUp", key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: bits, location: 1 });
  }
  return sentKey;
}

// Type text key by key (keydown / keypress / keyup per character) for widgets
// that listen to key events (autocomplete, masked inputs). Line breaks = Enter.
// stop(): true when the command that asked for this has timed out. Returns false
// when it stopped early.
async function typeKeys(cdp, text, delayMs, stop) {
  for (const ch of [...text]) {
    if (stop && stop()) return false;
    if (ch === "\r") continue;
    if (ch === "\n") await pressKeyCombo(cdp, "Enter");
    else if (ch === "\t") await pressKeyCombo(cdp, "Tab");
    else await pressKeyCombo(cdp, ch);
    if (delayMs > 0) await sleep(delayMs);
  }
  return true;
}

function modifierBits(mods) {
  if (!mods) return 0;
  if (typeof mods === "number") return mods & 15;
  const list = Array.isArray(mods) ? mods : String(mods).split("+");
  let bits = 0;
  for (const m of list) {
    const name = MOD_ALIASES[String(m).trim().toLowerCase()];
    if (!name) throw new Error(`Unknown modifier "${m}" (use Control, Shift, Alt, Meta)`);
    bits |= MOD_BITS[name];
  }
  return bits;
}

const MOUSE_BUTTONS = { left: 1, right: 2, middle: 4 };

// A click the way a mouse does it: move to the point, press, release.
// The move is skipped when the tab is not awake: Chrome parks mouse-move events
// of a hidden page for 5 seconds (they wait for a frame).
async function mouseClickAt(cdp, x, y, { button = "left", clickCount = 1, modifiers = 0, move = true } = {}) {
  if (!MOUSE_BUTTONS[button]) throw new Error("button must be left, right or middle");
  if (move) await sendInput(cdp, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0, modifiers, pointerType: "mouse" });
  for (let i = 1; i <= clickCount; i++) {
    await sendInput(cdp, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons: MOUSE_BUTTONS[button], clickCount: i, modifiers, pointerType: "mouse" });
    try {
      await sendInput(cdp, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: i, modifiers, pointerType: "mouse" });
    } catch (e) {
      // the press already navigated or closed the page: the click happened
      if (!/navigated or closed|Detached while handling|target closed|No tab with/i.test(errMsg(e))) throw e;
      return { navigated: true };
    }
  }
  return {};
}

async function mouseMoveTo(cdp, x, y, modifiers = 0) {
  await sendInput(cdp, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0, modifiers, pointerType: "mouse" });
}

/* ---------------- pre-0.3 fallback: CDP input needs the active tab ---------------- */
// Without awake mode Chrome does not deliver CDP input to a background tab. Then
// bring the tab to the front of its own window first, but only in an agent-only
// window, never in a window the user works in.

async function prepareInputTab(tabId, lease) {
  if (lease && lease.st && lease.st.emu) {
    await ensureInputReady(lease);
    return {};
  }
  const tab = await chrome.tabs.get(tabId);
  if (tab.active) return {};
  if (!(await isAgentOnlyWindow(tab.windowId))) {
    return {
      warning:
        "background tab in a window you use and awake mode is off: Chrome does not deliver keyboard/mouse input to background tabs. " +
        "Run `activate <tabId>` first, turn awake mode on (set_config {awake:true}), or use click/fill instead.",
    };
  }
  await chrome.tabs.update(tabId, { active: true });
  await sleep(200); // let the page become visible before input
  return { activated: true };
}
