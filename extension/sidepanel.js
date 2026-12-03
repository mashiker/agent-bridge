// Agent Bridge — side panel app
// Chat UI + agent loop against any OpenAI-compatible /chat/completions endpoint.

const DEFAULT_SYSTEM_PROMPT = `You are Agent Bridge, an AI assistant that controls the user's browser through tools.

You work inside your own "Agent Bridge" tab group in the user's browser. Tool calls without tabId act on your current tab in that group; new_tab opens tabs inside the group. Do not touch tabs outside the group unless the user asks (use claim_tab to adopt one).

Workflow:
1. Call snapshot (or tabs_context) to see the current state.
2. Act using navigate / click / fill / press_key / scroll.
3. Verify with snapshot or read_text, then continue or report.

Notes:
- snapshot returns lines like [12] link "Docs" href=... @x,y — click them with {"target":"12"}. A ref stays valid while its element is on the page; after navigating take a new snapshot.
- target also accepts "css=SELECTOR", "text=VISIBLE TEXT" (exact match wins) or "xpath=...".
- click uses element.click() by default. If a widget ignores it (custom dropdowns, menus), click again with {"mode":"real"} (real mouse, scrolls the element into view).
- For search boxes: fill then press_key Enter. press_key also takes combinations such as "Control+A".
- After an action that loads or changes the page, use wait_for (text, target, url) instead of guessing.
- When a result contains "dialog", an alert/confirm is open and blocks the page: answer it with handle_dialog.
- Be concise. When the task is done, summarize what you did, including final URLs.`;

const TOOLS = [
  { name: "tabs_context", description: "List the tabs in your own Agent Bridge tab group (your workspace) and which one is current.", parameters: { type: "object", properties: { createIfEmpty: { type: "boolean" } }, required: [] } },
  { name: "list_tabs", description: "List all open browser tabs (including the user's own tabs).", parameters: { type: "object", properties: {}, required: [] } },
  { name: "claim_tab", description: "Adopt an existing user tab into your tab group so you can work on it.", parameters: { type: "object", properties: { tabId: { type: "integer" } }, required: ["tabId"] } },
  { name: "new_tab", description: "Open a new tab at a URL inside your tab group.", parameters: { type: "object", properties: { url: { type: "string" }, background: { type: "boolean" } }, required: ["url"] } },
  { name: "activate_tab", description: "Bring a tab to front by tabId.", parameters: { type: "object", properties: { tabId: { type: "integer" } }, required: ["tabId"] } },
  { name: "close_tab", description: "Close a tab by tabId.", parameters: { type: "object", properties: { tabId: { type: "integer" } }, required: ["tabId"] } },
  { name: "navigate", description: "Navigate the current (or given) tab to a URL.", parameters: { type: "object", properties: { url: { type: "string" }, tabId: { type: "integer" } }, required: ["url"] } },
  { name: "snapshot", description: "Get a structured outline of the page with clickable refs [n]. selector limits it to one container; viewportOnly to what is on screen.", parameters: { type: "object", properties: { tabId: { type: "integer" }, maxElements: { type: "integer" }, selector: { type: "string" }, viewportOnly: { type: "boolean" } }, required: [] } },
  { name: "find", description: "List the elements matching a target (ref, css=, text=, xpath=) with refs and coordinates.", parameters: { type: "object", properties: { target: { type: "string" }, max: { type: "integer" }, tabId: { type: "integer" } }, required: ["target"] } },
  { name: "click", description: "Click an element. target = ref number from snapshot, 'css=SELECTOR', or 'text=VISIBLE TEXT'. mode 'real' = real mouse click (for widgets that ignore the default programmatic click); wait = ms to wait for the element.", parameters: { type: "object", properties: { target: { type: "string" }, mode: { type: "string", enum: ["dom", "real", "smart"] }, wait: { type: "integer" }, tabId: { type: "integer" } }, required: ["target"] } },
  { name: "hover", description: "Move the mouse over an element (reveals hover menus and row controls).", parameters: { type: "object", properties: { target: { type: "string" }, tabId: { type: "integer" } }, required: ["target"] } },
  { name: "fill", description: "Set the value of an input, textarea, select (by value or visible text), checkbox ('true'/'false') or rich text field. Same target format as click.", parameters: { type: "object", properties: { target: { type: "string" }, value: { type: "string" }, tabId: { type: "integer" } }, required: ["target", "value"] } },
  { name: "press_key", description: "Press a key in the page: Enter, Tab, Escape, Backspace, Delete, Space, Home, End, PageUp, PageDown, arrows, F1-F12, a single character, or a combination such as Control+A or Shift+Tab.", parameters: { type: "object", properties: { key: { type: "string" }, tabId: { type: "integer" } }, required: ["key"] } },
  { name: "scroll", description: "Scroll the page (or its main scrollable pane). target scrolls that element into view; to = top | bottom.", parameters: { type: "object", properties: { direction: { type: "string", enum: ["up", "down", "left", "right"] }, amount: { type: "integer" }, target: { type: "string" }, to: { type: "string", enum: ["top", "bottom"] }, tabId: { type: "integer" } }, required: [] } },
  { name: "wait_for", description: "Wait until a condition holds: target (+ state visible|hidden|detached|enabled), text, textGone, or url (substring). timeoutMs = how long to wait (default about 30 s).", parameters: { type: "object", properties: { target: { type: "string" }, state: { type: "string" }, text: { type: "string" }, textGone: { type: "string" }, url: { type: "string" }, timeoutMs: { type: "integer" }, tabId: { type: "integer" } }, required: [] } },
  { name: "go_back", description: "Go back one page in the tab's history.", parameters: { type: "object", properties: { tabId: { type: "integer" } }, required: [] } },
  { name: "read_text", description: "Read visible text of the page (inner text). selector limits it to one element; offset continues a long page.", parameters: { type: "object", properties: { tabId: { type: "integer" }, maxChars: { type: "integer" }, selector: { type: "string" }, offset: { type: "integer" } }, required: [] } },
  { name: "screenshot", description: "Take a screenshot; saved to Downloads/AgentBridge/ (set returnBase64:true to get inline PNG base64 instead).", parameters: { type: "object", properties: { filename: { type: "string" }, returnBase64: { type: "boolean" }, tabId: { type: "integer" } }, required: [] } },
  { name: "type_text", description: "Type text like a real paste (keeps real line breaks; use for rich editors / email bodies). Optional target = element to focus first; clear replaces what is there; pressEnter presses Enter afterwards.", parameters: { type: "object", properties: { text: { type: "string" }, target: { type: "string" }, clear: { type: "boolean" }, pressEnter: { type: "boolean" }, tabId: { type: "integer" } }, required: ["text"] } },
  { name: "click_xy", description: "Real mouse click at viewport coordinates (from snapshot @x,y) for widgets that ignore synthetic clicks.", parameters: { type: "object", properties: { x: { type: "number" }, y: { type: "number" }, tabId: { type: "integer" } }, required: ["x", "y"] } },
  { name: "handle_dialog", description: "Accept or dismiss a JavaScript alert/confirm/prompt dialog that blocks the page.", parameters: { type: "object", properties: { accept: { type: "boolean" }, promptText: { type: "string" }, tabId: { type: "integer" } }, required: [] } },
  { name: "eval_js", description: "Evaluate JavaScript in the page (MAIN world) and return the result. Power tool.", parameters: { type: "object", properties: { code: { type: "string" }, tabId: { type: "integer" } }, required: ["code"] } },
];

const DEFAULTS = {
  baseUrl: "",
  apiKey: "",
  model: "",
  maxSteps: 12,
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
};

let settings = { ...DEFAULTS };
let history = []; // OpenAI messages
let running = false;
let abortController = null;
let panelWindowId = null; // window this side panel belongs to -> its own tab group session
const LLM_TIMEOUT_MS = 180000;
const TOOL_TIMEOUT_MS = 90000;

const $ = (id) => document.getElementById(id);
const messagesEl = $("messages");
const emptyEl = $("empty");
const inputEl = $("input");

/* ---------- settings ---------- */

async function loadSettings() {
  const stored = await chrome.storage.local.get("settings");
  settings = { ...DEFAULTS, ...(stored.settings || {}) };
  $("inBase").value = settings.baseUrl;
  $("inKey").value = settings.apiKey;
  $("inModel").value = settings.model;
  $("inSteps").value = settings.maxSteps;
  $("inSystem").value = settings.systemPrompt;
  const cfg = await chrome.storage.local.get("bridgeConfig");
  $("inWindowMode").value = (cfg.bridgeConfig && cfg.bridgeConfig.windowMode) || "separate";
  $("inAwake").value = cfg.bridgeConfig && cfg.bridgeConfig.awake === false ? "off" : "on";
}

async function saveSettings() {
  settings.baseUrl = $("inBase").value.trim().replace(/\/+$/, "");
  settings.apiKey = $("inKey").value.trim();
  settings.model = $("inModel").value.trim();
  settings.maxSteps = clampInt($("inSteps").value, 1, 40, 12);
  settings.systemPrompt = $("inSystem").value;
  await chrome.storage.local.set({ settings });
  const cfg = (await chrome.storage.local.get("bridgeConfig")).bridgeConfig || {};
  await chrome.storage.local.set({ bridgeConfig: { ...cfg, windowMode: $("inWindowMode").value, awake: $("inAwake").value !== "off" } });
}

function clampInt(v, min, max, dflt) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : dflt;
}

/* ---------- rendering ---------- */

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function mdLite(s) {
  let html = escapeHtml(s);
  html = html.replace(/```([\s\S]*?)```/g, (_, code) => `<pre>${code.trim()}</pre>`);
  html = html.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  html = html.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank">$1</a>');
  return html;
}

function addMsg(role, text) {
  emptyEl.classList.add("hidden");
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  const who = document.createElement("div");
  who.className = "who";
  who.textContent = role === "user" ? "You" : "Agent";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.innerHTML = role === "user" ? escapeHtml(text) : mdLite(text);
  div.append(who, bubble);
  messagesEl.appendChild(div);
  scrollBottom();
  return bubble;
}

function addTyping() {
  const div = document.createElement("div");
  div.className = "msg assistant";
  div.id = "typing";
  div.innerHTML = '<div class="who">Agent</div><div class="bubble"><span class="typing"><span></span><span></span><span></span></span></div>';
  messagesEl.appendChild(div);
  scrollBottom();
}

function removeTyping() {
  $("typing")?.remove();
}

function addToolCall(name, args, result) {
  const det = document.createElement("details");
  det.className = "toolcall";
  const ok = result && result.ok !== false;
  const summary = document.createElement("summary");
  summary.textContent = `${ok ? "🔧" : "⚠️"} ${name}(${truncate(JSON.stringify(args), 120)})`;
  const pre = document.createElement("pre");
  pre.textContent = truncate(JSON.stringify(result, null, 1), 4000);
  det.append(summary, pre);
  messagesEl.appendChild(det);
  scrollBottom();
}

function setStatus(text) {
  $("statusBar").textContent = text || "";
}

function scrollBottom() {
  const main = document.querySelector("main");
  main.scrollTop = main.scrollHeight;
}

function truncate(s, n) {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/* ---------- LLM calls ---------- */

function apiBase() {
  return settings.baseUrl.replace(/\/+$/, "");
}

async function callChat(messages, { tools }) {
  if (!apiBase()) throw new Error("No backend configured — open settings (⚙) and set an endpoint.");
  const sys = (settings.systemPrompt || DEFAULT_SYSTEM_PROMPT).trim();
  const body = { model: settings.model || undefined, messages: [{ role: "system", content: sys }, ...messages], temperature: 0.2 };
  if (tools) body.tools = tools;
  const headers = { "Content-Type": "application/json" };
  if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
  const res = await fetch(`${apiBase()}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.any([abortController.signal, AbortSignal.timeout(LLM_TIMEOUT_MS)]),
  });
  if (!res.ok) {
    const errText = (await res.text().catch(() => "")).slice(0, 500);
    const e = new Error(`HTTP ${res.status} from backend: ${errText}`);
    e.status = res.status;
    e.body = errText;
    throw e;
  }
  // Support both standard JSON responses and SSE-streamed chunks (data: {...}\n\ndata: [DONE])
  const raw = (await res.text()).trim();
  return parseChatResponse(raw);
}

function parseChatResponse(raw) {
  if (!raw) throw new Error("Empty response from backend");

  // Case 1: SSE stream format (chunks starting with "data:")
  if (raw.startsWith("data:") || raw.includes("\ndata:")) {
    const lines = raw.split(/\r?\n/);
    let fullContent = "";
    const toolCallsMap = new Map(); // index -> { id, name, arguments }
    let finishReason = null;
    let modelName = "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("data:")) continue;
      const jsonStr = trimmed.slice(5).trim();
      if (jsonStr === "[DONE]") continue;

      try {
        const chunk = JSON.parse(jsonStr);
        if (chunk.model) modelName = chunk.model;
        const choice = chunk.choices?.[0];
        if (!choice) continue;

        if (choice.finish_reason) finishReason = choice.finish_reason;

        const delta = choice.delta || choice.message || {};
        if (delta.content) {
          fullContent += delta.content;
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            if (!toolCallsMap.has(idx)) {
              toolCallsMap.set(idx, {
                id: tc.id || `call_${idx}_${Date.now()}`,
                type: "function",
                function: { name: tc.function?.name || "", arguments: "" },
              });
            }
            const existing = toolCallsMap.get(idx);
            if (tc.id) existing.id = tc.id;
            if (tc.function?.name) existing.function.name = tc.function.name;
            if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
          }
        }
      } catch {
        // Skip unparseable chunk line
      }
    }

    const tool_calls = Array.from(toolCallsMap.values()).filter((t) => t.function.name);
    return {
      id: "stream-assembled",
      object: "chat.completion",
      model: modelName,
      choices: [
        {
          index: 0,
          finish_reason: finishReason || "stop",
          message: {
            role: "assistant",
            content: fullContent || null,
            ...(tool_calls.length > 0 ? { tool_calls } : {}),
          },
        },
      ],
    };
  }

  // Case 2: Plain JSON response (possibly with trailing data: [DONE])
  const cleaned = raw.replace(/data:\s*\[DONE\]\s*$/i, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new Error(`Malformed response from backend (len ${cleaned.length}): ${cleaned.slice(0, 200)}`);
  }
}

function extractChoice(data) {
  const msg = data?.choices?.[0]?.message;
  if (!msg) throw new Error(`Malformed response from backend: ${JSON.stringify(data).slice(0, 300)}`);
  // Keep history clean: some backends reject echoed reasoning fields.
  const clean = { role: msg.role || "assistant", content: msg.content ?? "" };
  if (msg.tool_calls) clean.tool_calls = msg.tool_calls;
  return clean;
}

/* ---------- agent loop ---------- */

async function execTool(name, args) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: `tool ${name} did not answer within ${TOOL_TIMEOUT_MS / 1000}s` }), TOOL_TIMEOUT_MS);
  });
  const call = chrome.runtime.sendMessage({ type: "EXEC", action: name, params: args, windowId: panelWindowId });
  const resp = await Promise.race([call, timeout]).finally(() => clearTimeout(timer));
  if (!resp) return { ok: false, error: "no response from background" };
  if (!resp.ok) return { ok: false, error: resp.error };
  return resp.data;
}

async function runAgent(userText) {
  running = true;
  abortController = new AbortController();
  $("btnSend").classList.add("hidden");
  $("btnStop").classList.remove("hidden");
  try {
    history.push({ role: "user", content: userText });
    let toolsOn = true;
    const maxSteps = settings.maxSteps;

    for (let step = 1; step <= maxSteps; step++) {
      setStatus(`step ${step}/${maxSteps}…`);
      addTyping();
      let msg;
      try {
        msg = extractChoice(await callChat(history, { tools: toolsOn ? formatTools() : undefined }));
      } catch (e) {
        if (e.status === 400 && toolsOn && /tool|function/i.test(e.body || "")) {
          toolsOn = false;
          removeTyping();
          addMsg("assistant", "_Backend does not support tools — continuing in chat-only mode._");
          addTyping();
          msg = extractChoice(await callChat(history, { tools: undefined }));
        } else {
          throw e;
        }
      }
      removeTyping();

      history.push(msg);
      const calls = msg.tool_calls || [];
      if (msg.content) addMsg("assistant", msg.content);
      if (!calls.length) break;

      for (const call of calls) {
        if (call.type && call.type !== "function") continue;
        const name = call.function?.name || "";
        let args = {};
        try {
          args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
        } catch {
          args = { _raw: call.function?.arguments };
        }
        let result;
        try {
          result = await execTool(name, args);
        } catch (e) {
          result = { ok: false, error: String(e) };
        }
        addToolCall(name, args, result);
        history.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify(result).slice(0, 60000),
        });
      }
      if (step === maxSteps) addMsg("assistant", "_Reached max agent steps — stopping. Increase in settings if needed._");
    }
  } catch (e) {
    if (e.name === "AbortError") addMsg("assistant", "_Stopped._");
    else if (e.name === "TimeoutError") addMsg("assistant", `**Error:** backend did not answer within ${LLM_TIMEOUT_MS / 1000}s.`);
    else {
      addMsg("assistant", `**Error:** ${escapeHtml(e.message)}`);
      const bubble = messagesEl.lastElementChild.querySelector(".bubble");
      bubble.classList.add("error-text");
    }
  } finally {
    running = false;
    abortController = null;
    setStatus("");
    $("btnSend").classList.remove("hidden");
    $("btnStop").classList.add("hidden");
  }
}

function formatTools() {
  return TOOLS.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

/* ---------- bridge status ---------- */

async function pollBridge() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: "HOST_STATUS" });
    const dot = $("bridgeDot");
    if (resp?.connected) {
      dot.classList.add("on");
      dot.title = "Native bridge connected";
      $("bridgeInfo").textContent = `External agent API: 127.0.0.1:8765 (connected ${Math.round(resp.uptimeMs / 1000)}s)`;
    } else {
      dot.classList.remove("on");
      dot.title = "Native bridge not connected";
      $("bridgeInfo").textContent = "External agent API: not connected (host not installed / browser restarted)";
    }
  } catch {
    /* background asleep */
  }
}

/* ---------- wire up UI ---------- */

$("btnGear").addEventListener("click", () => $("settings").classList.toggle("hidden"));
$("btnClear").addEventListener("click", () => {
  history = [];
  messagesEl.innerHTML = "";
  emptyEl.classList.remove("hidden");
});

document.querySelectorAll(".presets button").forEach((b) => {
  b.addEventListener("click", async () => {
    $("inBase").value = b.dataset.base;
    if (b.dataset.model) $("inModel").value = b.dataset.model;
    await saveSettings();
  });
});

$("btnSend").addEventListener("click", send);
inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});

function send() {
  const text = inputEl.value.trim();
  if (!text || running) return;
  inputEl.value = "";
  addMsg("user", text);
  runAgent(text);
}

$("btnStop").addEventListener("click", () => abortController?.abort());

$("btnTest").addEventListener("click", async () => {
  await saveSettings();
  const el = $("testResult");
  el.textContent = "testing…";
  try {
    const headers = {};
    if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
    const res = await fetch(`${apiBase()}/models`, { headers, signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const count = Array.isArray(data?.data) ? data.data.length : 0;
    el.textContent = `✓ connected (${count} models)`;
  } catch (e) {
    el.textContent = `✗ ${e.message}`;
  }
});

$("btnModels").addEventListener("click", async () => {
  await saveSettings();
  const dl = $("modelOptions");
  dl.innerHTML = "";
  try {
    const headers = {};
    if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
    const res = await fetch(`${apiBase()}/models`, { headers, signal: AbortSignal.timeout(6000) });
    const data = await res.json();
    for (const m of data?.data || []) {
      const opt = document.createElement("option");
      opt.value = m.id || m.name || String(m);
      dl.appendChild(opt);
    }
    setStatus(`${dl.children.length} models loaded`);
  } catch (e) {
    setStatus(`model list failed: ${e.message}`);
  }
});

["inBase", "inKey", "inModel", "inSteps", "inSystem", "inWindowMode", "inAwake"].forEach((id) => {
  $(id).addEventListener("change", saveSettings);
});

chrome.windows.getCurrent().then((w) => { panelWindowId = w.id; }).catch(() => {});

loadSettings().then(() => {
  if (!settings.baseUrl) $("settings").classList.remove("hidden");
});
pollBridge();
setInterval(pollBridge, 8000);
