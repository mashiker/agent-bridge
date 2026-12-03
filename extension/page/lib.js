// Agent Bridge — page library.
// Injected once per document into the extension's isolated world
// (chrome.scripting, files: ["page/lib.js"]); the service worker then calls
// window.__ab.<fn>(...) through small stubs. On pages the scripting API cannot
// reach (about:blank, error pages) the same source is evaluated through CDP.
//
// Everything here is synchronous and returns plain JSON-able data. Element refs
// ([n] in snapshots) stay valid until the element leaves the page: a new
// snapshot keeps the numbers of elements it has seen before.
(() => {
  const VERSION = 3;
  if (window.__ab && window.__ab.v === VERSION) return;

  const REF_ATTR = "data-ab-ref";
  const AB = { v: VERSION };
  let refSeq = 0;
  const refToEl = new Map(); // ref -> WeakRef(element)
  const elToRef = new WeakMap();

  // a previous library instance (before an extension reload) may have left numbers behind
  try {
    document.querySelectorAll(`[${REF_ATTR}]`).forEach((el) => el.removeAttribute(REF_ATTR));
  } catch {
    /* ignore */
  }

  /* ---------------- tree helpers ---------------- */

  function shadowOf(el, exhaustive) {
    if (el.shadowRoot) return el.shadowRoot;
    // closed roots: only custom elements unless asked to look everywhere
    if (!exhaustive && el.localName.indexOf("-") < 0) return null;
    try {
      if (typeof chrome !== "undefined" && chrome.dom && chrome.dom.openOrClosedShadowRoot) return chrome.dom.openOrClosedShadowRoot(el);
    } catch {
      /* not a shadow host */
    }
    return null;
  }

  function frameDoc(el) {
    if (el.localName !== "iframe" && el.localName !== "frame") return null;
    try {
      return el.contentDocument || null; // null for cross-origin frames
    } catch {
      return null;
    }
  }

  // All elements in document order, descending into shadow roots and same-origin frames.
  function* deepElements(root, exhaustive) {
    const doc = root.nodeType === 9 ? root : root.ownerDocument;
    const walker = doc.createTreeWalker(root, 1 /* SHOW_ELEMENT */);
    if (root.nodeType === 1) yield* visit(root);
    let node;
    while ((node = walker.nextNode())) yield* visit(node);

    function* visit(el) {
      yield el;
      const sr = shadowOf(el, exhaustive);
      if (sr) yield* deepElements(sr, exhaustive);
      const fd = frameDoc(el);
      if (fd && fd.documentElement) yield* deepElements(fd, exhaustive);
    }
  }

  function parentOf(node) {
    if (node.parentNode) return node.parentNode.nodeType === 11 && node.parentNode.host ? node.parentNode.host : node.parentNode;
    if (node.nodeType === 9 && node.defaultView && node.defaultView !== window) {
      try {
        return node.defaultView.frameElement;
      } catch {
        return null;
      }
    }
    return null;
  }

  // a contains b, across shadow roots and same-origin frames
  function composedContains(a, b) {
    for (let n = b; n; n = parentOf(n)) if (n === a) return true;
    return false;
  }

  function clean(s, max) {
    const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
    return max && t.length > max ? t.slice(0, max) : t;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (typeof el.checkVisibility === "function") {
      if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
    } else {
      const st = getComputedStyle(el);
      if (st.visibility === "hidden" || st.display === "none") return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  // element rectangle in top-level viewport coordinates
  function topRect(el) {
    const r = el.getBoundingClientRect();
    let x = r.left;
    let y = r.top;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window) {
      let fe = null;
      try {
        fe = win.frameElement;
      } catch {
        fe = null;
      }
      if (!fe) break;
      const fr = fe.getBoundingClientRect();
      x += fr.left + fe.clientLeft;
      y += fr.top + fe.clientTop;
      win = fe.ownerDocument.defaultView;
    }
    return { x, y, w: r.width, h: r.height };
  }

  function elementFromPointDeep(x, y) {
    let doc = document;
    let px = x;
    let py = y;
    let el = doc.elementFromPoint(px, py);
    for (let i = 0; el && i < 40; i++) {
      const sr = shadowOf(el, false);
      if (sr && sr.elementFromPoint) {
        const inner = sr.elementFromPoint(px, py);
        if (inner && inner !== el) {
          el = inner;
          continue;
        }
      }
      const fd = frameDoc(el);
      if (fd) {
        const fr = el.getBoundingClientRect();
        px -= fr.left + el.clientLeft;
        py -= fr.top + el.clientTop;
        const inner = fd.elementFromPoint(px, py);
        if (inner) {
          el = inner;
          continue;
        }
      }
      break;
    }
    return el;
  }

  function deepActiveElement() {
    let el = document.activeElement;
    for (let i = 0; el && i < 40; i++) {
      const sr = shadowOf(el, false);
      if (sr && sr.activeElement) {
        el = sr.activeElement;
        continue;
      }
      const fd = frameDoc(el);
      if (fd && fd.activeElement && fd.activeElement !== fd.body) {
        el = fd.activeElement;
        continue;
      }
      break;
    }
    return el;
  }

  /* ---------------- refs ---------------- */

  function refOf(el) {
    let ref = elToRef.get(el);
    if (!ref) {
      ref = ++refSeq;
      elToRef.set(el, ref);
      refToEl.set(ref, new WeakRef(el));
      try {
        el.setAttribute(REF_ATTR, String(ref));
      } catch {
        /* ignore */
      }
      if (refToEl.size > 20000) {
        for (const [k, w] of refToEl) if (!w.deref()) refToEl.delete(k);
      }
    }
    return ref;
  }

  function byRef(n) {
    const w = refToEl.get(Number(n));
    return (w && w.deref()) || null;
  }

  /* ---------------- describing elements ---------------- */

  function implicitRole(tag) {
    if (tag === "a") return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "input" || tag === "textarea" || tag === "select") return "field";
    if (tag === "label") return "label";
    return tag; // h1, h2, h3, iframe, custom elements...
  }

  function roleOf(el) {
    return el.getAttribute("role") || implicitRole(el.localName);
  }

  function inputType(el) {
    return (el.getAttribute("type") || "text").toLowerCase();
  }

  function isPassword(el) {
    return el.localName === "input" && inputType(el) === "password";
  }

  // Same order as before 0.3 (inner text first, then value / aria-label /
  // placeholder) so existing outline parsers keep matching; password values are
  // never included.
  function labelOf(el, max) {
    const tag = el.localName;
    let t = "";
    if (tag !== "input" && tag !== "select" && tag !== "textarea") t = el.innerText || el.textContent || "";
    if (!t && !isPassword(el) && tag !== "select" && typeof el.value === "string") t = el.value;
    if (!t) t = el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || "";
    return clean(t, max);
  }

  function isDisabled(el) {
    return !!el.disabled || el.getAttribute("aria-disabled") === "true";
  }

  function describe(el) {
    const r = topRect(el);
    const d = {
      ref: refOf(el),
      tag: el.localName,
      role: roleOf(el),
      text: labelOf(el, 80),
      x: Math.round(r.x + r.w / 2),
      y: Math.round(r.y + r.h / 2),
      w: Math.round(r.w),
      h: Math.round(r.h),
    };
    if (el.id) d.id = el.id;
    return d;
  }

  function inViewport(x, y) {
    return x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight;
  }

  /* ---------------- resolving targets ---------------- */

  const INTERACTIVE =
    "a, button, input, textarea, select, summary, label, option, [role], [onclick], [tabindex], [contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only']";
  // candidate set of the pre-0.3 text= lookup (kept so old scripts hit the same element)
  const LEGACY_TEXT_SET = "a, button, input, textarea, select, [role='button'], [onclick], summary, label";
  const SKIP_TEXT = { script: 1, style: 1, noscript: 1, template: 1, head: 1, meta: 1, link: 1, title: 1 };

  function matchText(el) {
    let t = "";
    const tag = el.localName;
    if (tag !== "input" && tag !== "select" && tag !== "textarea") t = el.innerText || "";
    if (!t && !isPassword(el) && typeof el.value === "string" && tag !== "select") t = el.value;
    if (!t) t = el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || "";
    return clean(t);
  }

  function deepQueryAll(selector, limit) {
    let list;
    try {
      list = Array.from(document.querySelectorAll(selector));
    } catch (e) {
      throw new Error(`Invalid CSS selector "${selector}": ${e.message}`);
    }
    if (limit && list.length >= limit) return list.slice(0, limit);
    // shadow roots / same-origin frames
    const seen = new Set(list);
    for (const el of deepElements(document, false)) {
      const sr = shadowOf(el, false);
      const fd = frameDoc(el);
      for (const root of [sr, fd]) {
        if (!root) continue;
        let inner;
        try {
          inner = root.querySelectorAll(selector);
        } catch {
          inner = [];
        }
        for (const m of inner) {
          if (!seen.has(m)) {
            seen.add(m);
            list.push(m);
            if (limit && list.length >= limit) return list;
          }
        }
      }
    }
    return list;
  }

  function findByText(raw, all) {
    let wanted = raw.trim();
    let exactOnly = false;
    if (wanted.length >= 2 && wanted[0] === '"' && wanted[wanted.length - 1] === '"') {
      wanted = wanted.slice(1, -1);
      exactOnly = true;
    }
    const want = clean(wanted);
    const wantLc = want.toLowerCase();
    if (!want) throw new Error("text= target is empty");

    // Pass 1 (cheap, no layout): which elements can match at all? Look for the
    // longest word of the wanted text in each element's OWN text nodes and in its
    // label attributes; an element with such a text node and its nearest
    // ancestors are candidates. One word, not the whole phrase: the page may
    // separate the words with &nbsp;, line breaks or <br>.
    const key = wantLc.split(" ").reduce((a, b) => (b.length > a.length ? b : a), "");
    const candidates = new Set();
    for (const el of deepElements(document, false)) {
      if (SKIP_TEXT[el.localName]) continue;
      let hit = false;
      for (let n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3 && n.data.length >= key.length && n.data.toLowerCase().indexOf(key) >= 0) {
          hit = true;
          break;
        }
      }
      if (hit) {
        let p = el;
        for (let depth = 0; p && p.nodeType === 1 && depth < 14 && !candidates.has(p); depth++) {
          candidates.add(p);
          p = parentOf(p);
        }
        continue;
      }
      const attrs = (el.getAttribute("aria-label") || "") + "\n" + (el.getAttribute("placeholder") || "") + "\n" + (el.getAttribute("title") || "") + "\n" + (el.getAttribute("alt") || "") + "\n" + (typeof el.value === "string" && !isPassword(el) ? el.value : "");
      if (attrs.length > 3 && attrs.toLowerCase().indexOf(key) >= 0) candidates.add(el);
    }

    // Pass 2 (document order): compare the rendered text of the candidates.
    const exact = [];
    const legacy = [];
    const loose = [];
    const any = [];
    const cap = Math.max(4000, want.length * 4);
    for (const el of candidates.size ? deepElements(document, false) : []) {
      if (!candidates.has(el)) continue;
      const tag = el.localName;
      if (tag === "html" || tag === "body") continue;
      // big containers (a whole grid, a dialog): their descendants are the better match
      if ((el.textContent || "").length > cap) continue;
      const interactive = el.matches(INTERACTIVE);
      const t = matchText(el);
      if (!t) continue;
      const tl = t.toLowerCase();
      const isExact = exactOnly ? t === want : tl === wantLc;
      if (!isExact && (exactOnly || tl.indexOf(wantLc) < 0)) continue;
      if (!isVisible(el)) continue;
      if (interactive) {
        if (isExact) exact.push(el);
        else if (el.matches(LEGACY_TEXT_SET)) legacy.push(el);
        else loose.push(el);
      } else {
        any.push({ el, isExact, len: t.length });
      }
    }
    // innermost matches only: drop every match that has another match inside it
    const innermost = (els) => {
      const set = new Set(els);
      const outer = new Set();
      for (const el of els) {
        for (let p = parentOf(el); p; p = parentOf(p)) if (set.has(p)) outer.add(p);
      }
      return els.filter((el) => !outer.has(el));
    };
    const anyInner = new Set(innermost(any.map((a) => a.el)));
    const deepest = any.filter((a) => anyInner.has(a.el));
    deepest.sort((a, b) => a.len - b.len);
    const anyExact = deepest.filter((a) => a.isExact).map((a) => a.el);
    const anyLoose = deepest.filter((a) => !a.isExact).map((a) => a.el);
    // Order: exact match on an interactive element; then what the pre-0.3 lookup
    // returned (first interactive element CONTAINING the text) so old scripts hit
    // the same element; then exact text anywhere; then looser matches.
    const ranked = [...innermost(exact), ...legacy, ...anyExact, ...loose, ...anyLoose];
    if (all) return ranked;
    return ranked[0] || null;
  }

  function resolveAll(target, limit) {
    const t = String(target == null ? "" : target).trim();
    if (!t) throw new Error("target is required (ref number, 'css=...', 'text=...' or 'xpath=...')");
    if (/^\d+$/.test(t)) {
      // the message keeps its pre-0.3 beginning: scripts look for "Element not found"
      const el = byRef(t);
      if (!el) throw new Error(`Element not found for target: ${t} (no element has this ref on the current page — take a new snapshot)`);
      if (!el.isConnected) throw new Error(`Element not found for target: ${t} (stale ref: the element left the page — take a new snapshot)`);
      return [el];
    }
    if (t.startsWith("text=")) return findByText(t.slice(5), true).slice(0, limit || 200);
    if (t.startsWith("xpath=")) {
      const out = [];
      let res;
      try {
        res = document.evaluate(t.slice(6), document, null, 7 /* ORDERED_NODE_SNAPSHOT_TYPE */, null);
      } catch (e) {
        throw new Error(`Invalid XPath "${t.slice(6)}": ${e.message}`);
      }
      for (let i = 0; i < res.snapshotLength && out.length < (limit || 200); i++) {
        const n = res.snapshotItem(i);
        if (n && n.nodeType === 1) out.push(n);
      }
      return out;
    }
    return deepQueryAll(t.startsWith("css=") ? t.slice(4) : t, limit || 200);
  }

  function resolve(target) {
    const t = String(target == null ? "" : target).trim();
    if (t.startsWith("text=")) {
      const el = findByText(t.slice(5), false);
      if (el) return el;
    } else {
      const list = resolveAll(t, 1);
      if (list.length) return list[0];
    }
    throw new Error(`Element not found for target: ${t}`);
  }
  AB.resolve = resolve;

  /* ---------------- snapshot ---------------- */

  const SNAPSHOT_SELECTOR =
    "a[href], button, input, textarea, select, [role], [contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only'], h1, h2, h3, label, [onclick], summary, iframe, [tabindex]:not([tabindex='-1'])";

  function stateBits(el, cx, cy) {
    const bits = [];
    const tag = el.localName;
    const al = el.getAttribute("aria-label");
    if (tag === "input") {
      const type = inputType(el);
      if (type === "checkbox" || type === "radio") bits.push(el.checked ? "checked" : "unchecked");
    }
    const ac = el.getAttribute("aria-checked");
    if (ac === "true") bits.push("checked");
    else if (ac === "false") bits.push("unchecked");
    const ae = el.getAttribute("aria-expanded");
    if (ae === "true") bits.push("expanded");
    else if (ae === "false") bits.push("collapsed");
    if (el.getAttribute("aria-selected") === "true" || (tag === "option" && el.selected)) bits.push("selected");
    if (el.getAttribute("aria-pressed") === "true") bits.push("pressed");
    if (isDisabled(el)) bits.push("disabled");
    if (el.readOnly) bits.push("readonly");
    if (!inViewport(cx, cy)) bits.push("offscreen");
    return { bits, aria: al };
  }

  function snapshotLine(el, wantItem) {
    const r = topRect(el);
    const tag = el.localName;
    const text = labelOf(el, 100);
    const bits = [];
    if (tag === "a" && el.getAttribute("href")) bits.push(`href=${el.getAttribute("href").slice(0, 160)}`);
    if (tag === "input") {
      const t = inputType(el);
      bits.push(`type=${t}`);
      if (el.getAttribute("placeholder")) bits.push(`ph="${el.getAttribute("placeholder")}"`);
      if (t === "password") {
        if (el.value) bits.push(`value=<hidden:${el.value.length}>`);
      } else if (t !== "hidden" && el.value) bits.push(`value="${String(el.value).slice(0, 60)}"`);
    } else if (tag === "textarea") {
      if (el.value) bits.push(`value="${clean(el.value, 60)}"`);
    } else if (tag === "select") {
      const opt = el.selectedOptions && el.selectedOptions[0];
      bits.push(`value="${clean(opt ? opt.textContent : el.value, 60)}"`);
      bits.push(`options=${el.options ? el.options.length : 0}`);
    } else if (tag === "iframe") {
      if (el.getAttribute("src")) bits.push(`src=${el.getAttribute("src").slice(0, 120)}`);
    }
    if (el.id) bits.push(`#${el.id}`);
    const cx = Math.round(r.x + r.w / 2);
    const cy = Math.round(r.y + r.h / 2);
    const st = stateBits(el, cx, cy);
    if (st.aria && clean(st.aria, 100) !== text) bits.push(`aria="${clean(st.aria, 60)}"`);
    bits.push(...st.bits);
    // centre of the element (viewport coordinates) — what click_xy / hover expect
    bits.push(`@${cx},${cy}`);
    const ref = refOf(el);
    const role = roleOf(el);
    const line = `[${ref}] ${role} "${text}"${bits.length ? " " + bits.join(" ") : ""}`;
    if (!wantItem) return { line };
    const item = { ref, role, tag, text, x: cx, y: cy };
    if (el.id) item.id = el.id;
    if (tag === "a" && el.getAttribute("href")) item.href = el.getAttribute("href");
    if ((tag === "input" || tag === "textarea") && !isPassword(el) && el.value) item.value = String(el.value).slice(0, 200);
    if (tag === "input") item.type = inputType(el);
    if (st.bits.length) item.states = st.bits;
    return { line, item };
  }

  // Returns { outline, viewport, omitted } and, with opts.elements, the same
  // elements as data: elements: [{ref, role, tag, text, x, y, states…}].
  AB.snapshot = function (opts) {
    const o = opts || {};
    const max = Math.min(Math.max(Number(o.maxElements) || 400, 20), 2000);
    const root = o.selector ? resolve(o.selector) : document;
    const lines = [];
    const items = [];
    let more = 0;
    for (const el of deepElements(root, false)) {
      if (!el.matches(SNAPSHOT_SELECTOR)) continue;
      if (!isVisible(el)) continue;
      if (o.viewportOnly) {
        const r = topRect(el);
        if (r.x + r.w <= 0 || r.y + r.h <= 0 || r.x >= window.innerWidth || r.y >= window.innerHeight) continue;
      }
      if (lines.length >= max) {
        more++;
        if (more > 5000) break;
        continue;
      }
      const entry = snapshotLine(el, !!o.elements);
      lines.push(entry.line);
      if (entry.item) items.push(entry.item);
    }
    // The outline keeps exactly its pre-0.3 header (PAGE / URL / SCROLL / ELEMENTS):
    // some callers read it by line position. New facts travel as separate fields.
    const de = document.documentElement;
    const hdr = [
      `PAGE: ${document.title}`,
      `URL: ${location.href}`,
      `SCROLL: y=${Math.round(window.scrollY)}/${de ? de.scrollHeight : 0} x=${Math.round(window.scrollX)}`,
      `ELEMENTS (${lines.length}):`,
    ];
    const out = {
      outline: hdr.concat(lines).join("\n"),
      viewport: { w: window.innerWidth, h: window.innerHeight, visibility: document.visibilityState },
      omitted: more,
    };
    if (o.elements) out.elements = items;
    return out;
  };

  /* ---------------- find / locate ---------------- */

  function locateInfo(el, scroll) {
    let moved = false;
    if (scroll) {
      const b = topRect(el);
      try {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch {
        el.scrollIntoView();
      }
      const a = topRect(el);
      moved = Math.abs(a.x - b.x) > 1 || Math.abs(a.y - b.y) > 1;
    }
    const r = topRect(el);
    const d = describe(el);
    d.left = Math.round(r.x);
    d.top = Math.round(r.y);
    d.moved = moved;
    d.visible = isVisible(el);
    d.enabled = !isDisabled(el);
    d.inViewport = inViewport(d.x, d.y);
    d.hit = false;
    if (d.visible && r.w > 0 && r.h > 0) {
      const pts = [
        [0.5, 0.5],
        [0.25, 0.5],
        [0.75, 0.5],
        [0.5, 0.25],
        [0.5, 0.75],
        [0.1, 0.5],
        [0.9, 0.5],
      ];
      let blocker = null;
      for (const [fx, fy] of pts) {
        const x = r.x + r.w * fx;
        const y = r.y + r.h * fy;
        if (!inViewport(x, y)) continue;
        const top = elementFromPointDeep(x, y);
        if (!top) continue;
        if (top === el || composedContains(el, top) || composedContains(top, el)) {
          d.x = Math.round(x);
          d.y = Math.round(y);
          d.hit = true;
          d.inViewport = true;
          break;
        }
        if (!blocker) blocker = top;
      }
      if (!d.hit && blocker) {
        const b = describe(blocker);
        d.obscuredBy = { tag: b.tag, role: b.role, text: b.text, ref: b.ref };
      }
    }
    return d;
  }

  AB.locate = function (target, opts) {
    const o = opts || {};
    const el = resolve(target);
    return locateInfo(el, o.scroll !== false);
  };

  AB.find = function (target, opts) {
    const o = opts || {};
    const max = Math.min(Math.max(Number(o.max) || 20, 1), 200);
    const list = resolveAll(target, 500);
    const matches = [];
    for (const el of list) {
      if (matches.length >= max) break;
      const vis = isVisible(el);
      if (o.visibleOnly && !vis) continue;
      const d = describe(el);
      d.visible = vis;
      d.enabled = !isDisabled(el);
      d.inViewport = inViewport(d.x, d.y);
      matches.push(d);
    }
    return { count: list.length, matches };
  };

  AB.pointInfo = function (x, y) {
    const info = { viewport: { w: window.innerWidth, h: window.innerHeight }, inside: inViewport(x, y), visibility: document.visibilityState };
    if (info.inside) {
      const el = elementFromPointDeep(x, y);
      if (el) {
        const d = describe(el);
        info.hit = { tag: d.tag, role: d.role, text: d.text, ref: d.ref };
        if (d.id) info.hit.id = d.id;
      }
    }
    return info;
  };

  /* ---------------- click (DOM) ---------------- */

  function fireMouseSequence(el) {
    const r = el.getBoundingClientRect();
    const base = { bubbles: true, cancelable: true, composed: true, view: el.ownerDocument.defaultView, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    const P = el.ownerDocument.defaultView.PointerEvent || PointerEvent;
    const M = el.ownerDocument.defaultView.MouseEvent || MouseEvent;
    const pointer = { ...base, pointerId: 1, pointerType: "mouse", isPrimary: true };
    el.dispatchEvent(new P("pointerover", pointer));
    el.dispatchEvent(new M("mouseover", base));
    el.dispatchEvent(new P("pointerdown", { ...pointer, buttons: 1 }));
    el.dispatchEvent(new M("mousedown", { ...base, buttons: 1 }));
    if (typeof el.focus === "function") {
      try {
        el.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    el.dispatchEvent(new P("pointerup", pointer));
    el.dispatchEvent(new M("mouseup", base));
    el.dispatchEvent(new M("click", base));
  }

  AB.click = function (target, opts) {
    const o = opts || {};
    const el = resolve(target);
    el.scrollIntoView({ block: "center", inline: "center" });
    const out = { clicked: true, tag: el.localName, text: clean(el.innerText || el.textContent || "", 80), ref: refOf(el) };
    if (isDisabled(el)) out.warning = "element is disabled";
    if (o.mode === "events") fireMouseSequence(el);
    else el.click();
    return out;
  };

  /* ---------------- fill / type helpers ---------------- */

  const TEXT_INPUT_TYPES = { text: 1, search: 1, url: 1, tel: 1, email: 1, password: 1, number: 1 };

  function editableKind(el) {
    const tag = el.localName;
    if (tag === "textarea") return "text";
    if (tag === "input") {
      const t = inputType(el);
      if (TEXT_INPUT_TYPES[t]) return "text";
      if (t === "checkbox" || t === "radio") return "check";
      if (t === "file") return "file";
      return "other-input";
    }
    if (tag === "select") return "select";
    if (el.isContentEditable) return "contenteditable";
    return "none";
  }

  function nativeSetter(el, prop) {
    for (let p = Object.getPrototypeOf(el); p; p = Object.getPrototypeOf(p)) {
      const d = Object.getOwnPropertyDescriptor(p, prop);
      if (d && d.set) return d.set;
    }
    return null;
  }

  function currentValue(el) {
    const kind = editableKind(el);
    if (kind === "contenteditable") return el.innerText;
    if (kind === "check") return String(!!el.checked);
    if (typeof el.value === "string") return el.value;
    return el.textContent || "";
  }

  function fire(el, type) {
    const E = el.ownerDocument.defaultView.Event || Event;
    el.dispatchEvent(new E(type, { bubbles: true }));
  }

  function selectAllIn(el, kind) {
    if (kind === "text") {
      try {
        el.select();
      } catch {
        /* some types refuse selection */
      }
      return;
    }
    const doc = el.ownerDocument;
    const sel = doc.getSelection();
    if (sel) {
      sel.removeAllRanges();
      const range = doc.createRange();
      range.selectNodeContents(el);
      sel.addRange(range);
    }
  }

  function caretToEnd(el, kind) {
    if (kind === "text") {
      try {
        const n = el.value.length;
        el.setSelectionRange(n, n);
      } catch {
        /* email/number inputs have no selection API */
      }
      return;
    }
    const doc = el.ownerDocument;
    const sel = doc.getSelection();
    if (sel) {
      const range = doc.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }

  // Focus the target for real typing. opts.select: select its content (so typed
  // text replaces it); opts.caret "end": put the caret at the end.
  AB.prepareType = function (target, opts) {
    const o = opts || {};
    const el = resolve(target);
    const kind = editableKind(el);
    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch {
      el.scrollIntoView();
    }
    try {
      el.focus({ preventScroll: true });
    } catch {
      /* not focusable */
    }
    const active = deepActiveElement();
    const focused = !!active && (active === el || composedContains(el, active));
    const before = currentValue(el);
    if (focused && o.select) selectAllIn(active === el ? el : active, editableKind(active === el ? el : active));
    else if (focused && o.caret === "end") caretToEnd(active === el ? el : active, editableKind(active === el ? el : active));
    const d = describe(el);
    return {
      focused,
      kind,
      ref: d.ref,
      tag: d.tag,
      x: d.x,
      y: d.y,
      password: isPassword(el),
      empty: !before,
      length: before.length,
      disabled: isDisabled(el),
      readOnly: !!el.readOnly,
    };
  };

  // opts.fireChange: after a typed fill, send the `change` event the programmatic
  // fill always sent right away (the browser's own only comes on blur) — pages
  // that react to `change` behave as they did before 0.3.
  AB.readValue = function (target, opts) {
    const el = resolve(target);
    const kind = editableKind(el);
    const v = currentValue(el);
    const active = deepActiveElement();
    if (opts && opts.fireChange && kind === "text" && v.length) fire(el, "change");
    return { kind, value: isPassword(el) ? null : v, length: v.length, focused: !!active && (active === el || composedContains(el, active)) };
  };

  function chooseOption(el, value) {
    const opts = Array.from(el.options || []);
    const want = clean(value).toLowerCase();
    let opt = opts.find((o) => o.value === value);
    if (!opt) opt = opts.find((o) => clean(o.textContent).toLowerCase() === want);
    if (!opt) opt = opts.find((o) => clean(o.textContent).toLowerCase().indexOf(want) >= 0);
    if (!opt) {
      const names = opts.slice(0, 12).map((o) => clean(o.textContent, 30));
      throw new Error(`No option matching "${value}" (options: ${names.join(" | ")}${opts.length > 12 ? " | …" : ""})`);
    }
    return opt;
  }

  // Programmatic fill (no debugger): the fallback of `fill`, and `fill` with mode "dom".
  AB.fillDom = function (target, value) {
    const el = resolve(target);
    const kind = editableKind(el);
    el.scrollIntoView({ block: "center" });
    try {
      el.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
    if (kind === "select") {
      const opt = chooseOption(el, value);
      const set = nativeSetter(el, "value");
      if (set) set.call(el, opt.value);
      else el.value = opt.value;
      fire(el, "input");
      fire(el, "change");
      return { filled: true, mode: "select", value: opt.value, text: clean(opt.textContent, 80) };
    }
    if (kind === "check") {
      const want = !/^(false|0|off|no|unchecked)?$/i.test(String(value).trim());
      if (el.checked !== want) el.click();
      return { filled: true, mode: "checkbox", checked: !!el.checked };
    }
    if (kind === "file") throw new Error("This is a file input — use upload_file instead of fill");
    if (kind === "contenteditable") {
      selectAllIn(el, kind);
      let ok = false;
      try {
        ok = value === "" ? el.ownerDocument.execCommand("delete") : el.ownerDocument.execCommand("insertText", false, value);
      } catch {
        ok = false;
      }
      if (!ok) {
        el.textContent = value;
        const IE = el.ownerDocument.defaultView.InputEvent || InputEvent;
        el.dispatchEvent(new IE("input", { bubbles: true }));
        return { filled: true, mode: "contenteditable" };
      }
      return { filled: true, mode: "contenteditable-insert" };
    }
    const set = nativeSetter(el, "value");
    if (!set && !("value" in el)) throw new Error(`<${el.localName}> cannot be filled (no value and not contenteditable) — target the input/textarea inside it`);
    if (set) set.call(el, value);
    else el.value = value;
    fire(el, "input");
    fire(el, "change");
    return { filled: true, mode: "input" };
  };

  // No-debugger typing: execCommand goes through the browser's editing pipeline
  // (trusted beforeinput/input events, real line breaks in contenteditable).
  AB.typeDom = function (text) {
    const active = deepActiveElement();
    if (!active || active === document.body) return { typed: false, reason: "no element has focus" };
    let ok = false;
    try {
      ok = text === "" ? active.ownerDocument.execCommand("delete") : active.ownerDocument.execCommand("insertText", false, text);
    } catch {
      ok = false;
    }
    return { typed: !!ok, reason: ok ? undefined : "the page refused the editing command" };
  };

  /* ---------------- waiting ---------------- */

  // cond: { target?, state?: visible|attached|hidden|detached|enabled, text?, textGone?, count? }
  AB.check = function (cond) {
    const c = cond || {};
    const out = { ok: true };
    let scope = null;
    if (c.target) {
      let list = [];
      let err = null;
      try {
        list = resolveAll(c.target, 50);
      } catch (e) {
        err = String(e.message || e);
        if (/^Invalid (CSS|XPath)/.test(err)) throw e;
      }
      const state = c.state || "visible";
      const vis = list.filter(isVisible);
      out.found = list.length;
      out.visibleCount = vis.length;
      if (state === "attached") out.ok = list.length > 0;
      else if (state === "visible") out.ok = vis.length > 0;
      else if (state === "enabled") out.ok = vis.some((e) => !isDisabled(e));
      else if (state === "hidden") out.ok = vis.length === 0;
      else if (state === "detached") out.ok = list.length === 0;
      else throw new Error(`Unknown state "${state}" (visible, attached, enabled, hidden, detached)`);
      if (typeof c.count === "number") out.ok = out.ok && vis.length >= c.count;
      if (!out.ok) out.waiting = `target ${c.target} to be ${state}${err ? " (" + err + ")" : ""}`;
      scope = vis[0] || list[0] || null;
      if (out.ok && scope && (state === "visible" || state === "attached" || state === "enabled")) out.match = describe(scope);
      if (!out.ok) return out;
    }
    if (c.text != null || c.textGone != null) {
      const hay = clean(scope ? scope.innerText || scope.textContent : document.body ? document.body.innerText : "").toLowerCase();
      if (c.text != null && hay.indexOf(clean(c.text).toLowerCase()) < 0) {
        out.ok = false;
        out.waiting = `text "${clean(c.text, 60)}" to appear`;
        return out;
      }
      if (c.textGone != null && hay.indexOf(clean(c.textGone).toLowerCase()) >= 0) {
        out.ok = false;
        out.waiting = `text "${clean(c.textGone, 60)}" to disappear`;
        return out;
      }
    }
    return out;
  };

  /* ---------------- reading ---------------- */

  function deepText(root) {
    const parts = [];
    const t = root.innerText;
    if (t) parts.push(t);
    for (const el of deepElements(root, false)) {
      const sr = shadowOf(el, false);
      if (sr) {
        for (const child of sr.children) {
          if (SKIP_TEXT[child.localName]) continue;
          const it = child.innerText;
          if (it) parts.push(it);
        }
      }
      const fd = frameDoc(el);
      if (fd && fd.body && fd.body.innerText) parts.push(fd.body.innerText);
    }
    return parts.join("\n");
  }

  AB.readText = function (opts) {
    const o = opts || {};
    const root = o.selector ? resolve(o.selector) : document.body;
    let text = root ? root.innerText || "" : "";
    let deep = false;
    // light DOM empty or nearly so: the content lives in shadow roots / frames
    if (root && (o.deep || text.trim().length < 200)) {
      const dt = deepText(root);
      if (dt.length > text.length) {
        text = dt;
        deep = true;
      }
    }
    const total = text.length;
    const offset = Math.min(Math.max(Number(o.offset) || 0, 0), total);
    const max = Math.min(Math.max(Number(o.maxChars) || 20000, 1), 2000000);
    const slice = text.slice(offset, offset + max);
    const out = { text: slice, chars: slice.length, total, truncated: offset + slice.length < total, title: document.title, url: location.href };
    if (offset) out.offset = offset;
    if (deep) out.deep = true;
    if (o.links) {
      const links = [];
      const seen = new Set();
      for (const a of (root || document).querySelectorAll("a[href]")) {
        const href = a.href;
        if (!href || seen.has(href) || href.startsWith("javascript:")) continue;
        seen.add(href);
        links.push({ text: clean(a.innerText || a.getAttribute("aria-label") || "", 80), href });
        if (links.length >= 300) break;
      }
      out.links = links;
    }
    return out;
  };

  /* ---------------- scrolling ---------------- */

  function isScrollable(el, axis) {
    const st = getComputedStyle(el);
    const ov = axis === "y" ? st.overflowY : st.overflowX;
    if (ov !== "auto" && ov !== "scroll" && ov !== "overlay") return false;
    return axis === "y" ? el.scrollHeight > el.clientHeight + 4 : el.scrollWidth > el.clientWidth + 4;
  }

  function scrollParent(el, axis) {
    for (let n = el; n && n.nodeType === 1; n = parentOf(n)) {
      if (n === document.documentElement || n === document.body) break;
      if (isScrollable(n, axis)) return n;
    }
    return null;
  }

  // App shells keep the window fixed and scroll one inner pane: pick the largest one in view.
  function mainScroller(axis) {
    let best = null;
    let bestArea = 0;
    for (const el of document.querySelectorAll("*")) {
      if ((axis === "y" ? el.scrollHeight <= el.clientHeight + 4 : el.scrollWidth <= el.clientWidth + 4) || el.clientHeight < 80 || el.clientWidth < 80) continue;
      if (!isScrollable(el, axis)) continue;
      const r = el.getBoundingClientRect();
      const w = Math.min(r.right, window.innerWidth) - Math.max(r.left, 0);
      const h = Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0);
      if (w <= 0 || h <= 0) continue;
      if (w * h > bestArea) {
        bestArea = w * h;
        best = el;
      }
    }
    return best;
  }

  AB.scroll = function (opts) {
    const o = opts || {};
    const dir = o.direction || "down";
    const amt = Math.max(1, Math.min(Number(o.amount) || 600, 100000));
    const axis = dir === "left" || dir === "right" ? "x" : "y";
    const d = { up: [0, -amt], down: [0, amt], left: [-amt, 0], right: [amt, 0] }[dir];
    let container = null;
    let el = null;
    if (o.target) {
      el = resolve(o.target);
      if (!o.direction && !o.to) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        const r = topRect(el);
        return { scrolledIntoView: true, x: Math.round(r.x + r.w / 2), y: Math.round(r.y + r.h / 2), scrollY: Math.round(window.scrollY), scrollX: Math.round(window.scrollX), pageHeight: document.documentElement.scrollHeight };
      }
      container = isScrollable(el, axis) ? el : scrollParent(el, axis);
    }
    const docEl = document.scrollingElement || document.documentElement;
    const windowScrolls = axis === "y" ? docEl.scrollHeight > window.innerHeight + 4 : docEl.scrollWidth > window.innerWidth + 4;
    if (!container && !windowScrolls) container = mainScroller(axis);
    const before = container ? [container.scrollLeft, container.scrollTop] : [window.scrollX, window.scrollY];
    if (o.to === "top" || o.to === "bottom") {
      const top = o.to === "top" ? 0 : container ? container.scrollHeight : docEl.scrollHeight;
      if (container) container.scrollTo({ top, behavior: "instant" });
      else window.scrollTo({ top, behavior: "instant" });
    } else if (container) container.scrollBy({ left: d[0], top: d[1], behavior: "instant" });
    else window.scrollBy({ left: d[0], top: d[1], behavior: "instant" });
    const after = container ? [container.scrollLeft, container.scrollTop] : [window.scrollX, window.scrollY];
    const out = {
      scrollY: Math.round(window.scrollY),
      scrollX: Math.round(window.scrollX),
      pageHeight: document.documentElement.scrollHeight,
      moved: after[0] !== before[0] || after[1] !== before[1],
    };
    if (container) {
      const cd = describe(container);
      out.container = { tag: cd.tag, ref: cd.ref, scrollTop: Math.round(container.scrollTop), scrollHeight: container.scrollHeight, clientHeight: container.clientHeight };
      if (cd.id) out.container.id = cd.id;
    }
    return out;
  };

  /* ---------------- uploads ---------------- */

  AB.markUpload = function (target, nonce) {
    let el = null;
    if (target) {
      el = resolve(target);
      if (!(el.localName === "input" && inputType(el) === "file")) {
        // a wrapper (label / dropzone / button) was targeted: use the file input inside or next to it
        let inner = null;
        for (const c of deepElements(el, false)) {
          if (c.localName === "input" && inputType(c) === "file") {
            inner = c;
            break;
          }
        }
        if (!inner && el.localName === "label" && el.control && el.control.localName === "input" && inputType(el.control) === "file") inner = el.control;
        if (!inner) throw new Error(`Target ${target} is <${el.localName}>, not a file input, and has none inside — target the input[type=file] (or use upload_file with trigger)`);
        el = inner;
      }
    } else {
      for (const c of deepElements(document, false)) {
        if (c.localName === "input" && inputType(c) === "file") {
          el = c;
          break;
        }
      }
      if (!el) throw new Error("No input[type=file] on this page — pass target, or use upload_file with trigger (the control that opens the file chooser)");
    }
    el.setAttribute("data-ab-upload", nonce);
    return { marked: true, multiple: !!el.multiple, accept: el.getAttribute("accept") || "", ref: refOf(el) };
  };

  AB.unmarkUpload = function (nonce) {
    let n = 0;
    for (const el of deepElements(document, false)) {
      if (el.getAttribute("data-ab-upload") === nonce) {
        el.removeAttribute("data-ab-upload");
        n++;
      }
    }
    return { unmarked: n };
  };

  /* ---------------- other extensions' frames ---------------- */

  // chrome.debugger refuses a tab while ANY frame in it shows another extension's
  // page (a password manager's inline menu, for instance). Remove those frames.
  AB.stripForeignFrames = function (ownId) {
    const own = `chrome-extension://${ownId}/`;
    const hits = [];
    for (const el of deepElements(document, true)) {
      if (el.localName !== "iframe" && el.localName !== "frame") continue;
      const src = el.getAttribute("src") || el.src || "";
      if (!/^chrome-extension:\/\//i.test(src) || src.startsWith(own)) continue;
      hits.push(el);
    }
    const from = [];
    for (const el of hits) {
      try {
        from.push(String(el.src || "").split("/").slice(0, 3).join("/"));
        el.remove();
      } catch {
        /* ignore */
      }
    }
    return { removed: hits.length, from: Array.from(new Set(from)) };
  };

  /* ---------------- diagnostics ---------------- */

  AB.info = function () {
    const active = deepActiveElement();
    const a = active && active !== document.body && active !== document.documentElement ? describe(active) : null;
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      visibility: document.visibilityState,
      hasFocus: document.hasFocus(),
      viewport: { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY), height: document.documentElement.scrollHeight, width: document.documentElement.scrollWidth },
      active: a ? { tag: a.tag, role: a.role, text: a.text, ref: a.ref } : null,
    };
  };

  window.__ab = AB;
})();
