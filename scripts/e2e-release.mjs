/**
 * Smoke test of the *release* build (production assets, CSP, custom protocol).
 *
 *   npm run app:build
 *   node scripts/e2e-release.mjs
 *
 * Opens a sample document, checks that pages, the text layer and thumbnails render, saves a
 * screenshot and scans the application log for errors written during the run.
 */
import puppeteer from "puppeteer-core";
import { spawn, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const PORT = 9334;
const root = resolve(import.meta.dirname, "..");
const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { cwd: root, encoding: "utf8" }));
const exe = join(meta.target_directory, "release", process.platform === "win32" ? "yapr.exe" : "yapr");
const out = join(root, "target", "ui-smoke");
mkdirSync(out, { recursive: true });

const logDir = join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "io.github.yapr.reader", "logs");
const logSizeBefore = existsSync(logDir) ? Object.fromEntries(readdirSync(logDir).map((f) => [f, statSync(join(logDir, f)).size])) : {};

const dir = mkdtempSync(join(tmpdir(), "yapr-release-"));
const doc = join(dir, "sample.pdf");
copyFileSync(join(root, "dev", "samples", "sample.pdf"), doc);

const app = spawn(exe, [doc], { env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (cond, message) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${message}`);
  if (!cond) failures.push(message);
};

let browser;
try {
  for (let i = 0; i < 60 && !browser; i++) {
    try {
      browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${PORT}`, defaultViewport: null });
    } catch {
      await sleep(500);
    }
  }
  if (!browser) throw new Error("could not connect to WebView2");
  const [page] = await browser.pages();
  const consoleErrors = [];
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
  console.log("url", page.url());
  await page.waitForSelector('.page[data-page-number="1"] canvas', { timeout: 30000 });
  await page.waitForSelector('.page[data-page-number="1"] .textLayer span', { timeout: 30000 });
  check(true, "first page rendered with a text layer");
  // The first start after a version bump shows "what's new"; close it.
  if (await page.$(".whats-new")) {
    await page.keyboard.press("Escape");
    await sleep(300);
  }
  await page.keyboard.press("F4");
  await page.waitForSelector(".thumb-frame img", { timeout: 15000 }).then(
    () => check(true, "thumbnails rendered (blob: images allowed by CSP)"),
    () => check(false, "thumbnails rendered"),
  );
  const status = await page.$eval(".statusbar", (el) => el.textContent);
  check(/12/.test(status ?? ""), `status bar shows the page count (${status})`);
  // Runtime <style> elements (hidden-annotation rules, print page size) must not be blocked by
  // the CSP nonce Tauri adds to production assets.
  const styled = await page.evaluate(() => {
    const el = document.createElement("style");
    el.textContent = "#yapr-csp-probe { width: 37px; }";
    document.head.append(el);
    const probe = document.createElement("div");
    probe.id = "yapr-csp-probe";
    document.body.append(probe);
    const width = getComputedStyle(probe).width;
    probe.remove();
    el.remove();
    return width;
  });
  check(styled === "37px", `runtime <style> elements apply (${styled})`);
  const fonts = await page.evaluate(async () => (await window.yaprDebug?.active()?.listFonts())?.length ?? -1);
  if (fonts !== -1) check(fonts > 0, `fonts listed (${fonts})`);
  // Touchpad pinch on the document must zoom PDF pages on first load without zooming UI chrome.
  const cdp = await page.createCDPSession();
  const pinchTarget = await page.$eval('.page[data-page-number="1"]', (el) => {
    const sc = document.querySelector(".yapr-scroll").getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const x = Math.round(Math.max(sc.left + 40, Math.min(sc.right - 40, r.left + r.width * 0.72)));
    const y = Math.round(Math.max(sc.top + 40, Math.min(sc.bottom - 40, r.top + Math.min(r.height, 420) * 0.65)));
    return { x, y, w: r.width, rx: (x - r.left) / r.width, ry: (y - r.top) / r.height };
  });
  const toolbarTarget = await page.$eval(".toolbar", (el) => {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  });
  const dprBefore = await page.evaluate(() => window.devicePixelRatio);
  await cdp.send("Input.synthesizePinchGesture", {
    x: pinchTarget.x,
    y: pinchTarget.y,
    scaleFactor: 1.4,
    relativeSpeed: 800,
    gestureSourceType: "mouse",
  });
  await sleep(450);
  const afterPinch = await page.evaluate(({ x, y, rx, ry }) => {
    const r = document.querySelector('.page[data-page-number="1"]')?.getBoundingClientRect();
    return {
      w: r?.width ?? 0,
      dy: r ? Number((r.top + ry * r.height - y).toFixed(1)) : 999,
      vvScale: window.visualViewport?.scale ?? 1,
      dpr: window.devicePixelRatio,
    };
  }, pinchTarget);
  check(
    afterPinch.w > pinchTarget.w * 1.25 && Math.abs(afterPinch.dy) <= 4 && Math.abs(afterPinch.vvScale - 1) < 1e-3,
    `release touchpad pinch zooms PDF page anchored to pointer (${Math.round(pinchTarget.w)} -> ${Math.round(afterPinch.w)} px, dy=${afterPinch.dy}px, vvScale=${afterPinch.vvScale})`,
  );
  await cdp.send("Input.synthesizePinchGesture", {
    x: toolbarTarget.x,
    y: toolbarTarget.y,
    scaleFactor: 1.5,
    relativeSpeed: 800,
    gestureSourceType: "mouse",
  });
  await sleep(300);
  const afterToolbarPinch = await page.evaluate(() => ({
    vvScale: window.visualViewport?.scale ?? 1,
    dpr: window.devicePixelRatio,
  }));
  check(
    Math.abs(afterToolbarPinch.vvScale - 1) < 1e-3 && Math.abs(afterToolbarPinch.dpr - dprBefore) < 1e-3,
    `release toolbar pinch keeps UI chrome unscaled (vvScale=${afterToolbarPinch.vvScale}, dpr=${afterToolbarPinch.dpr})`,
  );
  await sleep(1500);
  await page.screenshot({ path: join(out, "release.png") });
  check(consoleErrors.length === 0, `no console errors (${consoleErrors.slice(0, 3).join(" | ")})`);
} catch (err) {
  failures.push(`release check error: ${err.stack ?? err}`);
} finally {
  await browser?.disconnect();
  app.kill();
}

await sleep(500);
if (existsSync(logDir)) {
  const errors = [];
  for (const f of readdirSync(logDir)) {
    const text = readFileSync(join(logDir, f), "utf8").slice(logSizeBefore[f] ?? 0);
    errors.push(...text.split(/\r?\n/).filter((l) => /\]\[(ERROR|WARN)\]/.test(l)));
  }
  check(errors.length === 0, `application log has no warnings/errors${errors.length ? `:\n  ${errors.slice(0, 8).join("\n  ")}` : ""}`);
}

if (failures.length) {
  console.log("\nFAILURES:\n" + failures.join("\n"));
  process.exit(1);
}
console.log("\nRELEASE OK");
