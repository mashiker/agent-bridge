// Agent Bridge — screenshots without hijacking the user's view.
//
// Awake tab (debugger attached, focus emulation on): take a frame from the
// DevTools screencast. It works for a background tab and for a covered or
// minimized window, and answers in tens of milliseconds. Page.captureScreenshot
// waits for a NEW frame, which a static hidden page may never produce: that was
// the "screenshot timed out after 29000ms" failure.
//
// Otherwise (awake off / debugger refused): the pre-0.3 ladder, now with a
// timeout on every step.

async function screencastFrame(lease, { format = "png", quality } = {}) {
  const tabId = lease.tabId;
  return withLock(`cast:${tabId}`, async () => {
    const st = lease.st;
    if (!st) throw new Error("not attached");
    const frames = [];
    let wake = () => {};
    st.castSink = (params) => {
      frames.push(params.data);
      lease.cdp("Page.screencastFrameAck", { sessionId: params.sessionId }, 2000).catch(() => {});
      wake();
    };
    const waitFrames = (n, ms) =>
      new Promise((resolve) => {
        if (frames.length >= n) return resolve(true);
        const t = setTimeout(() => resolve(frames.length >= n), ms);
        wake = () => {
          if (frames.length >= n) {
            clearTimeout(t);
            resolve(true);
          }
        };
      });
    const params = { format, everyNthFrame: 1 };
    if (format === "jpeg" && Number.isFinite(quality)) params.quality = clampInt(quality, 1, 100, 80);
    try {
      // the keep-rendering pump (minimized window) sends 16x16 frames: end it first, so every frame we see is ours
      if (st.pump) await lease.cdp("Page.stopScreencast", {}, 2000).catch(() => {});
      frames.length = 0;
      await lease.cdp("Page.startScreencast", params, 3000);
      if (!(await waitFrames(1, 2500))) throw new Error("no screencast frame");
      // The first frame can be the one composited before the last DOM change;
      // a page that is still painting sends another right away.
      await waitFrames(2, 140);
      return frames[frames.length - 1];
    } finally {
      st.castSink = null;
      await lease.cdp("Page.stopScreencast", {}, 2000).catch(() => {});
      if (st.pump) lease.cdp("Page.startScreencast", PUMP_PARAMS, 2000).catch(() => {});
    }
  });
}

async function cdpScreenshot(lease, params, ms) {
  const shot = await lease.cdp("Page.captureScreenshot", params, ms);
  if (!shot || !shot.data) throw new Error("empty screenshot");
  return shot.data;
}

// Returns { data: base64, format, mode, warning? }
async function captureTab(tab, lease, { format = "png", quality, fullPage = false, clip = null } = {}) {
  const fmt = format === "jpeg" || format === "jpg" ? "jpeg" : "png";
  const base = { format: fmt };
  if (fmt === "jpeg") base.quality = clampInt(quality, 1, 100, 80);
  const errors = [];

  if (fullPage || clip) {
    if (!lease.attached) throw new Error(`${fullPage ? "fullPage" : "element"} screenshots need the debugger: ${lease.attachError || "not attached"}`);
    let region = clip;
    if (fullPage) {
      const m = await lease.cdp("Page.getLayoutMetrics", {}, 5000);
      const size = m.cssContentSize || m.contentSize;
      region = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.min(Math.ceil(size.height), 16000) };
    }
    const params = { ...base, captureBeyondViewport: true, clip: { ...region, scale: 1 } };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return { data: await cdpScreenshot(lease, params, attempt ? 12000 : 7000), format: fmt, mode: fullPage ? "fullPage" : "clip" };
      } catch (e) {
        errors.push(errMsg(e));
      }
    }
    // a static page in a hidden tab sometimes never produces the frame this needs
    const frame = await screencastFrame(lease, base).catch((e) => {
      errors.push(errMsg(e));
      return null;
    });
    if (frame) return { data: frame, format: fmt, mode: "viewport", warning: `${fullPage ? "full page" : "element"} capture did not finish (${errors[0]}); this is the visible viewport instead` };
    throw new Error(`Screenshot failed: ${errors.join(" | ")}`);
  }

  if (lease.attached && lease.st && lease.st.emu) {
    try {
      return { data: await screencastFrame(lease, base), format: fmt, mode: "screencast" };
    } catch (e) {
      errors.push(`screencast: ${errMsg(e)}`);
    }
  }

  const fresh = await chrome.tabs.get(tab.id);
  const visibleCapture = async () => {
    const url = await withTimeout(chrome.tabs.captureVisibleTab(fresh.windowId, { format: fmt, ...(fmt === "jpeg" ? { quality: base.quality } : {}) }), 4000, "captureVisibleTab timed out");
    return url.split(",")[1] || "";
  };
  if (fresh.active) {
    try {
      return { data: await visibleCapture(), format: fmt, mode: "visibleTab" };
    } catch (e) {
      errors.push(`visibleTab: ${errMsg(e)}`); // window minimized etc.
    }
  }
  if (lease.attached) {
    try {
      return { data: await cdpScreenshot(lease, base, 6000), format: fmt, mode: "cdp" };
    } catch (e) {
      errors.push(`cdp: ${errMsg(e)}`);
    }
  }
  if (!fresh.active) {
    // last resort: briefly show the tab inside its own window, capture, restore
    const [prev] = await chrome.tabs.query({ active: true, windowId: fresh.windowId });
    await chrome.tabs.update(fresh.id, { active: true });
    await sleep(300);
    try {
      return { data: await visibleCapture(), format: fmt, mode: "activated" };
    } catch (e) {
      errors.push(`activated: ${errMsg(e)}`);
    } finally {
      if (prev && prev.id !== fresh.id) await chrome.tabs.update(prev.id, { active: true }).catch(() => {});
    }
  }
  throw new Error(`Screenshot failed (${errors.join(" | ")}). Is the window minimized with awake mode off?`);
}
