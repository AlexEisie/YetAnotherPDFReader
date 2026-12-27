/**
 * End-to-end test for multi-window support and cross-window tab detachment/merging.
 *
 * Exercises the real debug Tauri application with multiple live WebView2 windows:
 *   1. Start page "New Window" and recent-document right-click "Open in New Window".
 *   2. Tab right-click "Open in New Window" preserving page, zoom, sidebar, unsaved comment & undo/redo history.
 *   3. Single-tab window disables "Open in New Window" and offers "Move to Another Window".
 *   4. Cross-window settings synchronisation (changing theme updates all open windows).
 *   5. Dragging a tab out of the tab bar detaches it into a new window (with visual ghost/detaching state).
 *   6. Moving the only tab of a window back into another window transfers edits cleanly and auto-closes the empty window.
 *
 *   npm run dev
 *   cargo build -p yapr
 *   npm run test:windows
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import puppeteer from "puppeteer-core";

const PORT = 9348;
const root = resolve(import.meta.dirname, "..");
const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { cwd: root, encoding: "utf8" }));
const exe = join(meta.target_directory, "debug", process.platform === "win32" ? "yapr.exe" : "yapr");

const dir = mkdtempSync(join(tmpdir(), "yapr-windows-"));
const testDataDir = join(dir, "profile");
const docA = join(dir, "alpha.pdf");
const docB = join(dir, "beta.pdf");
const docC = join(dir, "gamma.pdf");
copyFileSync(join(root, "dev", "samples", "sample.pdf"), docA);
copyFileSync(join(root, "dev", "samples", "demo.pdf"), docB);
copyFileSync(join(root, "dev", "samples", "sample.pdf"), docC);

const app = spawn(exe, [docA, docB], {
  env: {
    ...process.env,
    YAPR_TEST_DATA_DIR: testDataDir,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
  },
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

async function appPages(browser) {
  const pages = await browser.pages();
  const out = [];
  for (const p of pages) {
    if (!p.url().includes("localhost") && !p.url().includes("tauri")) continue;
    const label = await p.evaluate(() => window.yaprDebug?.windowLabel?.() ?? null).catch(() => null);
    if (label) out.push({ page: p, label });
  }
  return out;
}

async function waitForWindowCount(browser, expected, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const list = await appPages(browser);
    if (list.length === expected) return list;
    await sleep(150);
  }
  const actual = await appPages(browser);
  throw new Error(`timed out waiting for ${expected} window(s); got ${actual.length} (${actual.map((x) => x.label).join(", ")})`);
}

async function waitForNewWindow(browser, knownLabels, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const list = await appPages(browser);
    const added = list.find((x) => !knownLabels.has(x.label));
    if (added) {
      added.page.on("pageerror", (e) => failures.push(`[${added.label}] pageerror: ${e.message}`));
      added.page.on("console", (m) => {
        if (m.type() === "error" || m.type() === "warning") console.log(`[${added.label} console.${m.type()}]`, m.text());
      });
      return added;
    }
    await sleep(150);
  }
  throw new Error("timed out waiting for a new reader window");
}

let browser;
let savedTheme = null;
let errored = false;
try {
  for (let i = 0; i < 60 && !browser; i++) {
    browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${PORT}`, defaultViewport: null }).catch(() => null);
    if (!browser) await sleep(500);
  }
  assert.ok(browser, "could not connect to WebView2");

  let main;
  for (let i = 0; i < 40 && !main; i++) {
    const list = await appPages(browser);
    main = list.find((x) => x.label === "main");
    if (!main) await sleep(250);
  }
  assert.ok(main, "main window not found");
  main.page.on("pageerror", (e) => failures.push(`[main] pageerror: ${e.message}`));
  main.page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") console.log(`[main console.${m.type()}]`, m.text());
  });

  await main.page.waitForFunction(
    () => window.yaprDebug?.tabs()?.tabs.length === 2 && window.yaprDebug?.active()?.state.status === "ready",
    { timeout: 30000 },
  );
  await sleep(500);
  if (await main.page.$(".whats-new")) {
    await main.page.keyboard.press("Escape");
    await sleep(250);
  }
  savedTheme = await main.page.evaluate(() => window.yaprDebug.settings().appearance.theme);

  // 1. Start page new-window buttons & recent card context menu --------------------------------
  await main.page.click(".tabbar .home-btn");
  await main.page.waitForSelector(".start-page");
  const startButtons = await main.page.$$eval(".start-actions button", (els) => els.map((e) => e.textContent?.trim() ?? ""));
  check(startButtons.length >= 6, `Start page exposes Open, Open in New Window and New Window buttons (${startButtons.join(" | ")})`);

  // Click "New Window" (3rd button in .start-actions)
  const knownBeforeNew = new Set(["main"]);
  const newWinBtn = (await main.page.$$(".start-actions button"))[2];
  await newWinBtn.click();
  const blankWin = await waitForNewWindow(browser, knownBeforeNew);
  await blankWin.page.waitForSelector(".start-page", { timeout: 15000 });
  const blankInfo = await blankWin.page.evaluate(() => ({
    tabs: window.yaprDebug.tabs().tabs.length,
    whatsNew: !!document.querySelector(".whats-new"),
  }));
  check(blankInfo.tabs === 0 && !blankInfo.whatsNew, "New Window opens cleanly on Start Page without duplicating session or What's New");

  // 4 (early). Cross-window theme sync while both windows are open -----------------------------
  const flippedTheme = savedTheme === "dark" ? "light" : "dark";
  await main.page.evaluate((theme) => window.yaprDebug.setSetting("appearance.theme", theme), flippedTheme);
  await blankWin.page.waitForFunction((theme) => document.documentElement.dataset.theme === theme, { timeout: 8000 }, flippedTheme);
  check(
    (await blankWin.page.evaluate(() => document.documentElement.dataset.theme)) === flippedTheme,
    `Settings change syncs live across windows (theme=${flippedTheme})`,
  );
  await main.page.evaluate((theme) => window.yaprDebug.setSetting("appearance.theme", theme), savedTheme);
  await sleep(500);

  // Close the blank secondary window cleanly via the real Tauri close path.
  await blankWin.page.evaluate(() => void window.yaprDebug.closeWindow());
  await waitForWindowCount(browser, 1);

  // Recent card right-click -> "Open in New Window"
  await main.page.waitForSelector(".recent-card", { timeout: 10000 });
  const recentCard = await main.page.$(".recent-card");
  const cardBox = await recentCard.boundingBox();
  await main.page.mouse.click(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2, { button: "right" });
  await main.page.waitForSelector(".menu .menu-item");
  const recentMenuCount = await main.page.$$eval(".menu .menu-item", (els) => els.length);
  check(recentMenuCount === 3, `Recent card context menu has Open / Open in New Window / Remove (${recentMenuCount})`);
  const knownBeforeRecent = new Set(["main"]);
  await main.page.evaluate(() => {
    const items = [...document.querySelectorAll(".menu .menu-item")];
    items[1]?.click();
  });
  const recentWin = await waitForNewWindow(browser, knownBeforeRecent);
  await recentWin.page.waitForFunction(() => window.yaprDebug?.active()?.state.status === "ready", { timeout: 25000, polling: 100 });
  check(
    (await recentWin.page.evaluate(() => window.yaprDebug.tabs().tabs.length)) === 1,
    "Recent card context menu opens the document in a new window",
  );
  await recentWin.page.evaluate(() => void window.yaprDebug.closeWindow());
  await waitForWindowCount(browser, 1);

  // 2. Right-click tab -> Open in New Window with lossless state & unsaved edits ---------------
  // Switch back to beta.pdf (2nd tab), change page/zoom/sidebar and add an unsaved note.
  const tabEls = await main.page.$$(".tabbar .tab");
  assert.equal(tabEls.length, 2, "expected 2 tabs in main");
  await tabEls[1].click();
  await main.page.waitForFunction(
    () =>
      window.yaprDebug.active()?.state.fileName === "beta.pdf" &&
      window.yaprDebug.active()?.state.status === "ready" &&
      (window.yaprDebug.active()?.viewer?.pagesCount ?? 0) >= 2 &&
      window.yaprDebug.active()?.annotations.getState().loaded,
    { timeout: 20000 },
  );
  await sleep(300);
  await main.page.evaluate(async () => {
    const c = window.yaprDebug.active();
    c.setZoom(1.5);
    c.setSidebar(true, "outline");
    c.goToPage(2);
    const id = c.newAnnotationId();
    c.commit("Add test note", [
      {
        id,
        before: null,
        after: {
          id,
          kind: "note",
          page: 1,
          rect: [72, 600, 96, 624],
          color: "#ffd400",
          opacity: 1,
          borderWidth: 1,
          contents: "Carried across windows!",
          author: "Tester",
          created: new Date().toISOString(),
          modified: new Date().toISOString(),
          editable: true,
          icon: "Comment",
          stampImage: null,
        },
      },
    ]);
  });
  await main.page.waitForFunction(() => window.yaprDebug.active().state.page === 2 && window.yaprDebug.active().isDirty, { timeout: 10000 });

  // Right-click beta.pdf tab and click "Open in New Window" (index 3 in menu items: Close, Close Others, Close Right, Open in New Window)
  const betaTabBox = await (await main.page.$$(".tabbar .tab"))[1].boundingBox();
  await main.page.mouse.click(betaTabBox.x + betaTabBox.width / 2, betaTabBox.y + betaTabBox.height / 2, { button: "right" });
  await main.page.waitForSelector(".menu .menu-item");
  const openInNewWindowDisabled = await main.page.evaluate(() => {
    const items = [...document.querySelectorAll(".menu .menu-item")];
    return items[3]?.hasAttribute("disabled") ?? true;
  });
  check(!openInNewWindowDisabled, "Tab context menu enables 'Open in New Window' when multiple tabs exist");

  const knownBeforeDetach = new Set(["main"]);
  await main.page.evaluate(() => {
    const items = [...document.querySelectorAll(".menu .menu-item")];
    items[3]?.click();
  });
  const detachedWin = await waitForNewWindow(browser, knownBeforeDetach);
  await detachedWin.page.waitForFunction(() => window.yaprDebug?.active()?.state.status === "ready", { timeout: 25000, polling: 100 });
  await sleep(500);

  const mainAfterDetach = await main.page.evaluate(() => ({
    tabCount: window.yaprDebug.tabs().tabs.length,
    closedCount: window.yaprDebug.tabs().closed.length,
    activeFile: window.yaprDebug.active()?.state.fileName ?? null,
  }));
  check(
    mainAfterDetach.tabCount === 1 && mainAfterDetach.closedCount === 0 && mainAfterDetach.activeFile === "alpha.pdf",
    `Source window cleanly removed detached tab without recording it as closed (${JSON.stringify(mainAfterDetach)})`,
  );

  const detachedState = await detachedWin.page.evaluate(() => {
    const c = window.yaprDebug.active();
    const notes = Object.values(c.annotations.getState().items).map((a) => a.contents);
    return {
      fileName: c.state.fileName,
      page: c.state.page,
      scale: c.state.scale,
      sidebarOpen: c.state.sidebarOpen,
      sidebarPanel: c.state.sidebarPanel,
      dirty: c.isDirty,
      canUndo: c.state.history.canUndo,
      notes,
    };
  });
  check(
    detachedState.fileName === "beta.pdf" &&
      detachedState.page === 2 &&
      Math.abs(detachedState.scale - 1.5) < 0.05 &&
      detachedState.sidebarOpen &&
      detachedState.dirty &&
      detachedState.canUndo &&
      detachedState.notes.includes("Carried across windows!"),
    `Detached window preserved full state & unsaved edits (${JSON.stringify(detachedState)})`,
  );

  // Verify Undo + Redo still work seamlessly in the new window
  await detachedWin.page.evaluate(() => window.yaprDebug.active().undo());
  await sleep(150);
  const afterUndo = await detachedWin.page.evaluate(() => ({
    dirty: window.yaprDebug.active().isDirty,
    canRedo: window.yaprDebug.active().state.history.canRedo,
  }));
  await detachedWin.page.evaluate(() => window.yaprDebug.active().redo());
  await sleep(150);
  const afterRedo = await detachedWin.page.evaluate(() => window.yaprDebug.active().isDirty);
  check(!afterUndo.dirty && afterUndo.canRedo && afterRedo, "Undo and Redo history works after detaching to a new window");

  // 3. Single-tab window context menu: 'Open in New Window' disabled, 'Move to Another Window' shown
  const singleTabBox = await (await detachedWin.page.$(".tabbar .tab")).boundingBox();
  await detachedWin.page.mouse.click(singleTabBox.x + singleTabBox.width / 2, singleTabBox.y + singleTabBox.height / 2, { button: "right" });
  await detachedWin.page.waitForSelector(".menu .menu-item");
  await sleep(250); // allow async windowList() to populate submenu
  const singleMenuInfo = await detachedWin.page.evaluate(() => {
    const items = [...document.querySelectorAll(".menu .menu-item")];
    const sub = items.find((el) => el.getAttribute("aria-haspopup") === "true");
    return {
      detachDisabled: items[3]?.hasAttribute("disabled") ?? false,
      hasMoveToSubmenu: !!sub,
      moveToLabel: sub?.textContent?.trim() ?? null,
    };
  });
  check(
    singleMenuInfo.detachDisabled && singleMenuInfo.hasMoveToSubmenu,
    `Single-tab window disables 'Open in New Window' and offers 'Move to Another Window' (${JSON.stringify(singleMenuInfo)})`,
  );
  await detachedWin.page.keyboard.press("Escape");
  await sleep(150);

  // 6. Move the single tab (with unsaved note!) back to main -> transfers edits & auto-closes empty window
  await detachedWin.page.evaluate(() => {
    const tabId = window.yaprDebug.tabs().tabs[0].id;
    void window.yaprDebug.moveTabToWindow(tabId, "main", 0);
  });
  await waitForWindowCount(browser, 1);
  await main.page.waitForFunction(
    () => window.yaprDebug.tabs().tabs.length === 2 && window.yaprDebug.active()?.state.status === "ready",
    { timeout: 20000, polling: 100 },
  );
  const mergedBack = await main.page.evaluate(() => {
    const tabs = window.yaprDebug.tabs().tabs;
    const c = window.yaprDebug.active();
    const notes = Object.values(c.annotations.getState().items).map((a) => a.contents);
    return {
      order: tabs.map((t) => t.path.split(/[\\/]/).pop()),
      activeFile: c.state.fileName,
      dirty: c.isDirty,
      notes,
    };
  });
  check(
    mergedBack.order[0] === "beta.pdf" &&
      mergedBack.order[1] === "alpha.pdf" &&
      mergedBack.dirty &&
      mergedBack.notes.includes("Carried across windows!"),
    `Tab merged back at index 0 with unsaved note intact and source window auto-closed (${JSON.stringify(mergedBack)})`,
  );

  // Undo the test note so main window closes cleanly later without unsaved prompt.
  await main.page.evaluate(() => window.yaprDebug.active().undo());
  await sleep(150);

  // 5. Real pointer drag tear-off out of the tab bar into a new window -------------------------
  await main.page.evaluate((p) => window.yaprDebug.openPaths([p]), docC);
  await main.page.waitForFunction(
    () => window.yaprDebug.tabs().tabs.length === 3 && window.yaprDebug.active()?.state.fileName === "gamma.pdf" && window.yaprDebug.active()?.state.status === "ready",
    { timeout: 20000, polling: 100 },
  );
  const gammaTab = await main.page.$eval('.tabbar .tab.active', (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  const knownBeforeDrag = new Set(["main"]);
  await main.page.mouse.move(gammaTab.x, gammaTab.y);
  await main.page.mouse.down();
  await main.page.mouse.move(gammaTab.x + 20, gammaTab.y + 110, { steps: 10 });
  await sleep(150);
  const dragVisuals = await main.page.evaluate(() => ({
    detaching: !!document.querySelector(".tab.detaching"),
    ghost: !!document.querySelector(".tab-drag-ghost"),
  }));
  check(dragVisuals.detaching && dragVisuals.ghost, `Dragging tab out of tab bar shows detaching style & floating ghost (${JSON.stringify(dragVisuals)})`);
  await main.page.mouse.up();

  const draggedWin = await waitForNewWindow(browser, knownBeforeDrag);
  await draggedWin.page.waitForFunction(
    () => window.yaprDebug?.active()?.state.fileName === "gamma.pdf" && window.yaprDebug?.active()?.state.status === "ready",
    { timeout: 25000, polling: 100 },
  );
  const mainCountAfterDrag = await main.page.evaluate(() => window.yaprDebug.tabs().tabs.length);
  check(mainCountAfterDrag === 2, `Dragging tab out opened gamma.pdf in a new window and left 2 tabs in main (count=${mainCountAfterDrag})`);

  // Clean up remaining windows
  await draggedWin.page.evaluate(() => void window.yaprDebug.closeWindow());
  await waitForWindowCount(browser, 1);

  check(!appLog.includes("[ERROR]"), "No backend/WebView2 ERROR log entries during multi-window lifecycle");

  if (failures.length) {
    console.error(`\n${failures.length} failure(s):\n  - ${failures.join("\n  - ")}`);
    process.exitCode = 1;
    errored = true;
  } else {
    console.log("\nMULTI-WINDOW E2E OK");
  }
} catch (err) {
  errored = true;
  if (browser) {
    for (const w of await appPages(browser).catch(() => [])) {
      const snap = await w.page
        .evaluate(() => ({
          tabs: window.yaprDebug?.tabs?.()?.tabs?.length,
          activeId: window.yaprDebug?.tabs?.()?.activeId,
          doc: window.yaprDebug?.active?.()?.state && {
            file: window.yaprDebug.active().state.fileName,
            status: window.yaprDebug.active().state.status,
            page: window.yaprDebug.active().state.page,
            dirty: window.yaprDebug.active().isDirty,
            err: window.yaprDebug.active().state.error,
          },
        }))
        .catch(() => null);
      console.error(`[diag ${w.label}]`, JSON.stringify(snap));
    }
  }
  throw err;
} finally {
  if (savedTheme && browser) {
    const list = await appPages(browser).catch(() => []);
    const m = list.find((x) => x.label === "main");
    if (m) await m.page.evaluate((t) => window.yaprDebug?.setSetting?.("appearance.theme", t), savedTheme).catch(() => undefined);
    await sleep(500);
  }
  await browser?.disconnect().catch(() => undefined);
  app.kill();
  await sleep(400);
  rmSync(dir, { recursive: true, force: true });
  if (errored) console.error("\n--- app log ---\n" + appLog.slice(-4000));
}
