/**
 * End-to-end test for touchpad pinch-to-zoom on Windows WebView2 (#2).
 *
 * Drives the real debug app through CDP synthetic touchpad/touch pinch and wheel inputs:
 * verifies 1:1 pointer-centred pinch zoom on initial load (no reload), plain scrolling,
 * physical Ctrl+wheel in both wheelAction modes, and that UI chrome never scales when
 * pinching or pressing Ctrl+±/0 over the toolbar or start page.
 *
 *   npm run dev                      # Vite dev server (the debug build loads it)
 *   cargo build -p yapr
 *   npm run test:pinch
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import puppeteer from "puppeteer-core";

const PORT = 9347;
const root = resolve(import.meta.dirname, "..");
const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { cwd: root, encoding: "utf8" }));
const exe = join(meta.target_directory, "debug", process.platform === "win32" ? "yapr.exe" : "yapr");

const dir = mkdtempSync(join(tmpdir(), "yapr-pinch-"));
const doc = join(dir, "sample.pdf");
copyFileSync(join(root, "dev", "samples", "sample.pdf"), doc);

const app = spawn(exe, [doc], {
  env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` },
  stdio: ["ignore", "pipe", "pipe"],
});
let appLog = "";
app.stdout.on("data", (d) => (appLog += d));
app.stderr.on("data", (d) => (appLog += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (cond, msg) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`);
  if (!cond) failures.push(msg);
};

let browser;
let page;
let savedNav = null;
try {
  for (let i = 0; i < 60 && !browser; i++) {
    browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${PORT}`, defaultViewport: null }).catch(() => null);
    if (!browser) await sleep(500);
  }
  assert.ok(browser, "could not connect to WebView2");
  for (let i = 0; i < 40 && !page; i++) {
    page = (await browser.pages()).find((p) => p.url().includes("localhost") || p.url().includes("tauri"));
    if (!page) await sleep(250);
  }
  assert.ok(page, "app page not found");
  page.on("pageerror", (e) => failures.push(`pageerror: ${e.message}`));

  await page.waitForFunction(() => window.yaprDebug?.active()?.state.status === "ready", { timeout: 30000 });
  await page.waitForSelector('.page[data-page-number="1"] canvas');
  await sleep(500);
  if (await page.$(".whats-new")) {
    await page.keyboard.press("Escape");
    await sleep(250);
  }

  savedNav = await page.evaluate(() => {
    const nav = window.yaprDebug.settings().navigation;
    const prev = { wheelAction: nav.wheelAction, zoomStep: nav.zoomStep };
    window.yaprDebug.setSetting("navigation.wheelAction", "scroll");
    window.yaprDebug.setSetting("navigation.zoomStep", "normal");
    window.yaprDebug.active().setZoom(1);
    return prev;
  });
  await sleep(350);

  const cdp = await page.createCDPSession();
  const baseViewport = await page.evaluate(() => ({
    dpr: window.devicePixelRatio,
    innerW: window.innerWidth,
    vvScale: window.visualViewport?.scale ?? 1,
  }));
  const checkViewportUnchanged = async (label) => {
    const v = await page.evaluate(() => ({
      dpr: window.devicePixelRatio,
      innerW: window.innerWidth,
      vvScale: window.visualViewport?.scale ?? 1,
    }));
    check(
      Math.abs(v.vvScale - 1) < 1e-3 && Math.abs(v.dpr - baseViewport.dpr) < 1e-3 && v.innerW === baseViewport.innerW,
      `${label}: UI chrome not zoomed (vvScale=${v.vvScale}, dpr=${v.dpr}, innerW=${v.innerW})`,
    );
  };

  const anchor = await page.$eval('.page[data-page-number="1"]', (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width * 0.72), y: Math.round(r.top + Math.min(r.height, 420) * 0.65) };
  });
  const docRatioAt = (x, y) =>
    page.evaluate(
      ({ x, y }) => {
        const r = document.querySelector('.page[data-page-number="1"]').getBoundingClientRect();
        return { rx: (x - r.left) / r.width, ry: (y - r.top) / r.height, scale: window.yaprDebug.active().state.scale };
      },
      { x, y },
    );

  // 1. Touchpad pinch zoom IN (1.5x) immediately on first load (no reload)
  const beforeIn = await docRatioAt(anchor.x, anchor.y);
  await cdp.send("Input.synthesizePinchGesture", {
    x: anchor.x,
    y: anchor.y,
    scaleFactor: 1.5,
    relativeSpeed: 800,
    gestureSourceType: "mouse",
  });
  await sleep(450);
  const afterIn = await docRatioAt(anchor.x, anchor.y);
  check(
    afterIn.scale >= 1.42 && afterIn.scale <= 1.58,
    `touchpad pinch 1.5x zooms ~1:1 (${beforeIn.scale.toFixed(2)} -> ${afterIn.scale.toFixed(2)})`,
  );
  check(
    Math.abs(afterIn.ry - beforeIn.ry) < 0.08,
    `pinch zoom stays anchored near pointer (ry ${beforeIn.ry.toFixed(3)} -> ${afterIn.ry.toFixed(3)})`,
  );
  await checkViewportUnchanged("after doc pinch-in");

  // 2. Touchpad pinch zoom OUT (0.67x)
  await cdp.send("Input.synthesizePinchGesture", {
    x: anchor.x,
    y: anchor.y,
    scaleFactor: 0.67,
    relativeSpeed: 800,
    gestureSourceType: "mouse",
  });
  await sleep(450);
  const afterOut = await docRatioAt(anchor.x, anchor.y);
  check(
    afterOut.scale >= 0.94 && afterOut.scale <= 1.08,
    `touchpad pinch 0.67x zooms back out (${afterIn.scale.toFixed(2)} -> ${afterOut.scale.toFixed(2)})`,
  );
  await checkViewportUnchanged("after doc pinch-out");

  // 2b. Pixel-accurate pointer anchoring with sidebar OPEN (guards against container offsetTop/offsetLeft=0 drift)
  const sidebarBefore = await page.evaluate(() => {
    const c = window.yaprDebug.active();
    const prev = { open: c.state.sidebarOpen, panel: c.state.sidebarPanel };
    c.setSidebar(true, "thumbnails");
    c.setZoom(2);
    c.scrollContainer.scrollLeft = 200;
    c.scrollContainer.scrollTop = 400;
    return prev;
  });
  await sleep(350);
  const anchor2 = await page.evaluate(() => {
    const sc = window.yaprDebug.active().scrollContainer.getBoundingClientRect();
    const r = document.querySelector('.page[data-page-number="1"]').getBoundingClientRect();
    const x = Math.round(sc.left + sc.width * 0.78);
    const y = Math.round(sc.top + sc.height * 0.78);
    return { x, y, rx: (x - r.left) / r.width, ry: (y - r.top) / r.height };
  });
  await cdp.send("Input.synthesizePinchGesture", {
    x: anchor2.x,
    y: anchor2.y,
    scaleFactor: 1.5,
    relativeSpeed: 800,
    gestureSourceType: "mouse",
  });
  await sleep(450);
  const driftIn = await page.evaluate(({ x, y, rx, ry }) => {
    const r = document.querySelector('.page[data-page-number="1"]').getBoundingClientRect();
    return { dx: Number((r.left + rx * r.width - x).toFixed(1)), dy: Number((r.top + ry * r.height - y).toFixed(1)) };
  }, anchor2);
  check(
    Math.abs(driftIn.dx) <= 4 && Math.abs(driftIn.dy) <= 4,
    `sidebar open pinch-in stays pinned to pointer (drift dx=${driftIn.dx}px, dy=${driftIn.dy}px)`,
  );
  await cdp.send("Input.synthesizePinchGesture", {
    x: anchor2.x,
    y: anchor2.y,
    scaleFactor: 0.67,
    relativeSpeed: 800,
    gestureSourceType: "mouse",
  });
  await sleep(450);
  const driftOut = await page.evaluate(({ x, y, rx, ry }) => {
    const r = document.querySelector('.page[data-page-number="1"]').getBoundingClientRect();
    return { dx: Number((r.left + rx * r.width - x).toFixed(1)), dy: Number((r.top + ry * r.height - y).toFixed(1)) };
  }, anchor2);
  check(
    Math.abs(driftOut.dx) <= 4 && Math.abs(driftOut.dy) <= 4,
    `sidebar open pinch-out stays pinned to pointer (drift dx=${driftOut.dx}px, dy=${driftOut.dy}px)`,
  );
  await page.evaluate((prev) => {
    const c = window.yaprDebug.active();
    c.setSidebar(prev.open, prev.panel);
    c.setZoom(1);
    c.scrollContainer.scrollTop = 0;
  }, sidebarBefore);
  await sleep(300);

  // 3. Normal wheel scroll still scrolls without changing zoom
  const scrollBefore = await page.evaluate(() => ({
    top: window.yaprDebug.active().scrollContainer.scrollTop,
    scale: window.yaprDebug.active().state.scale,
  }));
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: anchor.x,
    y: anchor.y,
    deltaX: 0,
    deltaY: 180,
    modifiers: 0,
  });
  await sleep(300);
  const scrollAfter = await page.evaluate(() => ({
    top: window.yaprDebug.active().scrollContainer.scrollTop,
    scale: window.yaprDebug.active().state.scale,
  }));
  check(
    scrollAfter.top > scrollBefore.top + 20 && scrollAfter.scale === scrollBefore.scale,
    `plain wheel scrolls normally (${scrollBefore.top} -> ${scrollAfter.top}, scale=${scrollAfter.scale})`,
  );

  // 4. Physical Ctrl + wheel zooms normally
  await page.keyboard.down("Control");
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: anchor.x,
    y: anchor.y,
    deltaX: 0,
    deltaY: -100,
    modifiers: 2,
  });
  await page.keyboard.up("Control");
  await sleep(350);
  const afterCtrlWheel = await page.evaluate(() => window.yaprDebug.active().state.scale);
  check(
    afterCtrlWheel > scrollAfter.scale * 1.15 && afterCtrlWheel < scrollAfter.scale * 1.35,
    `physical Ctrl+wheel zooms by one normal step (${scrollAfter.scale.toFixed(2)} -> ${afterCtrlWheel.toFixed(2)})`,
  );

  // 5. wheelAction = "zoom": touchpad pinch still zooms, physical Ctrl+wheel scrolls
  await page.evaluate(() => {
    window.yaprDebug.setSetting("navigation.wheelAction", "zoom");
    window.yaprDebug.active().setZoom(1);
    window.yaprDebug.active().scrollContainer.scrollTop = 0;
  });
  await sleep(300);
  await cdp.send("Input.synthesizePinchGesture", {
    x: anchor.x,
    y: anchor.y,
    scaleFactor: 1.4,
    relativeSpeed: 800,
    gestureSourceType: "mouse",
  });
  await sleep(400);
  const pinchInZoomMode = await page.evaluate(() => window.yaprDebug.active().state.scale);
  check(
    pinchInZoomMode >= 1.32 && pinchInZoomMode <= 1.48,
    `wheelAction=zoom: touchpad pinch still zooms (1.00 -> ${pinchInZoomMode.toFixed(2)})`,
  );

  const topBeforeCtrlScroll = await page.evaluate(() => window.yaprDebug.active().scrollContainer.scrollTop);
  await page.keyboard.down("Control");
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: anchor.x,
    y: anchor.y,
    deltaX: 0,
    deltaY: 200,
    modifiers: 2,
  });
  await page.keyboard.up("Control");
  await sleep(300);
  const afterCtrlScroll = await page.evaluate(() => ({
    top: window.yaprDebug.active().scrollContainer.scrollTop,
    scale: window.yaprDebug.active().state.scale,
  }));
  check(
    afterCtrlScroll.top > topBeforeCtrlScroll + 20 && afterCtrlScroll.scale === pinchInZoomMode,
    `wheelAction=zoom: physical Ctrl+wheel scrolls (${topBeforeCtrlScroll} -> ${afterCtrlScroll.top}, scale unchanged)`,
  );
  await checkViewportUnchanged("after wheelAction=zoom Ctrl+scroll");
  await page.evaluate(() => window.yaprDebug.setSetting("navigation.wheelAction", "scroll"));

  // 6. Pinch and Ctrl+wheel over toolbar must not scale UI chrome or PDF
  const toolbarBox = await page.$eval(".toolbar", (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  });
  const scaleBeforeToolbar = await page.evaluate(() => window.yaprDebug.active().state.scale);
  await cdp.send("Input.synthesizePinchGesture", {
    x: toolbarBox.x,
    y: toolbarBox.y,
    scaleFactor: 1.6,
    relativeSpeed: 800,
    gestureSourceType: "mouse",
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: toolbarBox.x,
    y: toolbarBox.y,
    deltaX: 0,
    deltaY: -120,
    modifiers: 2,
  });
  await sleep(350);
  const scaleAfterToolbar = await page.evaluate(() => window.yaprDebug.active().state.scale);
  check(scaleAfterToolbar === scaleBeforeToolbar, `toolbar pinch/Ctrl+wheel leaves PDF scale unchanged (${scaleAfterToolbar})`);
  await checkViewportUnchanged("after toolbar pinch + Ctrl+wheel");

  // 7. Touchscreen pinch must not zoom UI chrome
  await cdp.send("Input.synthesizePinchGesture", {
    x: anchor.x,
    y: anchor.y,
    scaleFactor: 1.6,
    relativeSpeed: 800,
    gestureSourceType: "touch",
  });
  await cdp.send("Input.synthesizePinchGesture", {
    x: toolbarBox.x,
    y: toolbarBox.y,
    scaleFactor: 1.6,
    relativeSpeed: 800,
    gestureSourceType: "touch",
  });
  await sleep(300);
  await checkViewportUnchanged("after touchscreen pinch");

  // 8. Start page (no document): Ctrl+±/0/wheel and touchpad pinch must not scale UI chrome
  await page.keyboard.down("Control");
  await page.keyboard.press("w");
  await page.keyboard.up("Control");
  await page.waitForSelector(".start-page", { timeout: 10000 });
  await sleep(200);
  await page.keyboard.down("Control");
  await page.keyboard.press("Equal");
  await page.keyboard.press("Equal");
  await page.keyboard.press("Minus");
  await page.keyboard.press("Digit0");
  await page.keyboard.up("Control");
  await cdp.send("Input.synthesizePinchGesture", {
    x: 500,
    y: 400,
    scaleFactor: 1.6,
    relativeSpeed: 800,
    gestureSourceType: "mouse",
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: 500,
    y: 400,
    deltaX: 0,
    deltaY: -120,
    modifiers: 2,
  });
  await sleep(350);
  await checkViewportUnchanged("on start page after Ctrl+±/0/wheel/pinch");
} catch (err) {
  failures.push(`e2e error: ${err.stack ?? err}`);
} finally {
  if (page && savedNav) {
    await page
      .evaluate((prev) => {
        window.yaprDebug.setSetting("navigation.wheelAction", prev.wheelAction);
        window.yaprDebug.setSetting("navigation.zoomStep", prev.zoomStep);
      }, savedNav)
      .catch(() => undefined);
    await sleep(150);
  }
  await browser?.disconnect();
  app.kill();
}

if (failures.length) {
  console.log("\nFAILURES:\n" + failures.join("\n"));
  console.log("\napp output (tail):\n" + appLog.slice(-3000));
  process.exit(1);
}
console.log("\nPINCH E2E OK");
