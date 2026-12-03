# Agent Bridge — Privacy Policy

Effective 3 December 2026 · applies to the Agent Bridge browser extension (version 0.3.1 and later) and its optional companion program · publisher: Archisight

> **In short:** Agent Bridge lets AI agents that *you* choose operate your browser. It has no server, no account, no analytics and no ads. Its developer receives none of your data. Page content goes only where you send it: to the AI endpoint you configure, or to programs on your own computer.

## 1. What the extension accesses

Only in the tabs the agent works in, and only when you or your agent ask for it, Agent Bridge reads or handles:

- **Website content** of those pages: text, the structure of links, buttons and form fields and their state, screenshots, the page address and title. Page outlines never include the values of password fields.
- **Open tabs**: address and title of open tabs, when the agent lists tabs.
- **Your chat** in the side panel: the messages you type and the agent's answers.
- **Input the agent performs** on your request: text it types, options it selects, files it uploads, JavaScript dialogs it answers.
- **Your settings**: the AI endpoint address, model name, API key (if you enter one) and preferences.

## 2. Where the data goes

- **Side panel chat.** Your messages and the page content the agent reads are sent to the AI endpoint you configure in the side panel settings (for example a model running on your own computer, or a provider such as OpenAI or OpenRouter), together with your API key for that endpoint. Nothing is sent until you set an endpoint and send a message. What the provider does with the data is governed by its own privacy policy.
- **Local API (optional).** If you install the optional companion program, programs on your own computer that hold its local access token can send commands to the extension and receive the results through `127.0.0.1`. The data stays on your computer unless those programs, which you run, send it elsewhere.
- **Screenshots you ask to save** are written to your Downloads folder (`Downloads/AgentBridge`) or by the companion program on your computer.
- **The developer receives nothing.** Agent Bridge contains no telemetry, analytics, crash reporting or advertising, and it does not contact any server of the developer.

## 3. Storage and retention

- Settings, including the API key, are stored in the browser's local extension storage on your device until you change them or remove the extension.
- The state of the agent's tab groups is kept in the browser's session storage and is cleared when the browser closes.
- The chat exists only in the open side panel. It is gone when you clear it or close the panel.
- The optional companion program keeps a local log (`%LOCALAPPDATA%\AgentBridge\host.log`) of command names, sessions, timings and error messages, on your computer only.

## 4. How the browser is controlled

While the agent works in a tab, Agent Bridge attaches the browser's debugger to that tab; the browser shows "Agent Bridge started debugging this browser". The debugger is used to click and type like a user, take screenshots, answer dialogs, keep the agent's tab working in the background, upload files, and, only when your agent asks for it, evaluate a JavaScript expression in that page. It is released about 45 seconds after the last command. On Google sign-in pages the debugger is not attached just to keep the tab active.

## 5. Security

- The local API listens only on `127.0.0.1` (your own computer) and requires a random access token stored on your computer. Requests addressed to any other host name are refused.
- For a remote AI provider, use its `https://` address so the data is encrypted in transit.
- Agent Bridge does not run code downloaded from the developer or any other server.

## 6. Limited Use

Agent Bridge's use of user data complies with the [Chrome Web Store User Data Policy, including the Limited Use requirements](https://developer.chrome.com/docs/webstore/program-policies/limited-use). User data is used only to perform the tasks you or your agent request. It is not sold, not used or transferred for advertising, not used to determine creditworthiness or for lending, and not transferred to anyone other than the endpoint or local programs you direct it to. No human at the developer reads your data.

## 7. Your choices

- Use the side panel only with an endpoint you trust; clear the endpoint to stop all transmission from the side panel.
- Do not install the companion program if you do not want local programs to control the browser; uninstall it by deleting `%LOCALAPPDATA%\AgentBridge` and its registry entries (see the README).
- Remove the extension at `chrome://extensions`; this deletes its stored settings.

## 8. Children

Agent Bridge is a tool for adults and developers and is not directed to children.

## 9. Changes

If this policy changes, the new version is published at this address with a new effective date.

## 10. Contact

Archisight · [support@alatpajak.id](mailto:support@alatpajak.id)
