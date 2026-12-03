// Inject an overlay iframe (own extension URL) inside a CLOSED shadow root on focusin,
// the way password managers render their inline menu.
function inject() {
  if (document.documentElement.dataset.foreignOverlay === "off") return;
  const host = document.createElement("ab-foreign-overlay");
  const root = host.attachShadow({ mode: "closed" });
  const frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("menu.html");
  frame.style.cssText = "position:fixed;right:4px;bottom:4px;width:120px;height:40px;border:0;z-index:2147483647";
  root.appendChild(frame);
  document.body.appendChild(host);
  window.__foreignInjected = (window.__foreignInjected || 0) + 1;
}
document.addEventListener("focusin", (e) => {
  if (e.target && e.target.matches && e.target.matches("input[data-overlay], textarea[data-overlay]")) inject();
});
