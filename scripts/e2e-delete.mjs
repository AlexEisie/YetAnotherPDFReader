/** Real WebView2 test for #1. Run npm run samples, npm run dev and cargo build -p yapr first. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import puppeteer from "puppeteer-core";

const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], { encoding: "utf8" }));
const doc = join(mkdtempSync(join(tmpdir(), "yapr-delete-")), "deletion.pdf");
copyFileSync(join(import.meta.dirname, "../dev/samples/deletion.pdf"), doc);
const original = statSync(doc).size;
const port = 9346;
const app = spawn(join(meta.target_directory, "debug", "yapr.exe"), [doc], {
  env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` },
  stdio: "ignore",
});
let browser;
try {
  for (let i = 0; i < 60 && !browser; i++) {
    browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null }).catch(() => null);
    if (!browser) await sleep(500);
  }
  assert.ok(browser, "could not connect to WebView2");
  const [page] = await browser.pages();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.waitForFunction(() => window.yaprDebug?.active()?.annotations.getState().loaded && window.yaprDebug.active().viewer?.pagesCount === 18);
  if (await page.$(".whats-new")) await page.keyboard.press("Escape");
  await page.evaluate(() => {
    const c = window.yaprDebug.active();
    window.originalTask = c.pdf.loadingTask;
    c.goToPage(5);
  });
  await page.waitForFunction(() => window.yaprDebug.active().state.page === 5);
  const remove = async (indices) => {
    const result = await page.evaluate(async pages => {
      const c = window.yaprDebug.active();
      const start = performance.now();
      await c.applyPageOps([{ op: "delete", pages }]);
      const ms = Math.round(performance.now() - start);
      await c.viewer.firstPagePromise;
      return { ms, reused: c.pdf.loadingTask === window.originalTask, pages: c.state.numPages };
    }, indices);
    await page.waitForFunction(n => window.yaprDebug.active().viewer?.pagesCount === n, {}, result.pages);
    await sleep(250);
    const state = await page.evaluate(async () => {
      const c = window.yaprDebug.active();
      const content = await (await c.pdf.getPage(c.viewer.currentPageNumber)).getTextContent();
      return {
        page: c.state.page, viewer: c.viewer.currentPageNumber,
        text: content.items.map(i => i.str).join(""), label: c.state.pageLabel,
        bookmarks: (await c.pdf.getOutline()).map(i => i.title),
      };
    });
    console.log("delete", indices, result, state);
    return { ...result, ...state };
  };
  const mid = await remove([4]);
  const notesInView = () => page.evaluate(() =>
    Object.values(window.yaprDebug.active().annotations.getState().items)
      .filter(a => a.kind === "note").map(a => [a.page, a.contents]));
  assert.deepEqual(await notesInView(), [[4, "Keep on page six"]]);
  await page.evaluate(() => window.yaprDebug.active().goToPage(17));
  await page.waitForFunction(() => window.yaprDebug.active().state.page === 17);
  const last = await remove([16]);
  await page.evaluate(() => window.yaprDebug.active().undo());
  await page.waitForFunction(() => window.yaprDebug.active().viewer?.currentPageNumber === 17);
  await page.evaluate(() => window.yaprDebug.active().redo());
  await page.waitForFunction(() => window.yaprDebug.active().viewer?.currentPageNumber === 16);
  const range = await remove(Array.from({ length: 11 }, (_, i) => i + 5));
  assert.ok(await page.evaluate(() => window.yaprDebug.active().save()));
  const size = statSync(doc).size;
  const saved = await getDocument({ data: new Uint8Array(readFileSync(doc)) }).promise;
  const outline = await saved.getOutline();
  const labels = await saved.getPageLabels();
  console.log("saved", doc, { original, size, pages: saved.numPages, bookmarks: outline.map(i => i.title), labels });
  assert.equal(mid.text, "Original page 6");
  assert.equal(mid.page, 5);
  assert.equal(mid.label, "P-6");
  assert.deepEqual(mid.bookmarks, ["First", "Keep child", "Last"]);
  assert.equal(last.page, 16);
  assert.equal(last.viewer, 16);
  assert.equal(range.page, 5);
  assert.ok(mid.reused && last.reused && range.reused);
  assert.equal(saved.numPages, 5);
  assert.deepEqual(outline.map(i => i.title), ["First", "Keep child"]);
  assert.equal(await saved.getPageIndex(outline[1].dest[0]), 4);
  assert.deepEqual(labels, ["P-1", "P-2", "P-3", "P-4", "P-6"]);
  const notes = await (await saved.getPage(5)).getAnnotations();
  assert.ok(notes.some(a => a.contentsObj?.str === "Keep on page six"));
  assert.ok(size < original / 3, "unused page images pruned");
  await saved.loadingTask.destroy();
  // A different edit materialises the pending deletions. Undo across that boundary,
  // then go back to the same five pages and edit navigation via the real controls.
  await page.evaluate(async () => {
    const c = window.yaprDebug.active();
    await c.applyPageOps([{ op: "rotate", pages: [4], delta: 90 }]);
    await c.undo();
    await c.undo();
  });
  await page.waitForFunction(() => window.yaprDebug.active().viewer?.pagesCount === 16);
  assert.deepEqual(await notesInView(), [[4, "Keep on page six"]]);
  await page.evaluate(() => window.yaprDebug.active().redo());
  await page.waitForFunction(() => window.yaprDebug.active().viewer?.currentPageNumber === 5);
  assert.equal(await page.evaluate(() => window.yaprDebug.active().isDirty), false);
  const submit = async value => {
    await page.waitForSelector(".dialog input[data-autofocus]");
    await page.focus(".dialog input[data-autofocus]");
    await page.keyboard.down("Control");
    await page.keyboard.press("a");
    await page.keyboard.up("Control");
    await page.keyboard.press("Backspace");
    await page.keyboard.sendCharacter(value);
    assert.equal(await page.$eval(".dialog input[data-autofocus]", el => el.value), value);
    await page.click(".dialog-footer .btn.primary");
    await page.waitForFunction(() => !document.querySelector(".dialog, .busy-overlay") && window.yaprDebug.active().viewer?.pagesCount === 5);
  };
  await page.evaluate(() => window.yaprDebug.active().setSidebar(true, "outline"));
  await page.waitForSelector(".add-bookmark");
  await page.click(".add-bookmark");
  await submit("A new bookmark");
  await page.waitForFunction(() => document.querySelector(".outline-tree")?.textContent.includes("A new bookmark"));
  await page.click('.outline-row[data-key="2"] .rename-bookmark');
  await submit("第六页");
  await page.waitForFunction(() => document.querySelector(".outline-tree")?.textContent.includes("第六页"));
  await page.evaluate(() => window.yaprDebug.active().setSidebar(true, "thumbnails"));
  await page.waitForSelector(".thumb-item.current");
  await page.click(".thumb-item.current", { button: "right" });
  const labelEntry = '.menu-item[data-index="7"]'; // Page label, just after Replace
  await page.waitForSelector(labelEntry, { visible: true });
  console.log("menu entry", await page.$eval(labelEntry, el => el.textContent));
  await page.click(labelEntry);
  await submit("附件 A");
  await page.waitForFunction(() => window.yaprDebug.active().state.pageLabel === "附件 A");
  assert.ok(await page.evaluate(() => window.yaprDebug.active().save()));
  const edited = await getDocument({ data: new Uint8Array(readFileSync(doc)) }).promise;
  const bookmarks = await edited.getOutline();
  assert.deepEqual(bookmarks.map(b => b.title), ["First", "Keep child", "第六页"]);
  assert.equal(await edited.getPageIndex(bookmarks[2].dest[0]), 4);
  assert.deepEqual(await edited.getPageLabels(), ["P-1", "P-2", "P-3", "P-4", "附件 A"]);
  await edited.loadingTask.destroy();
  // Exercise the actual delete dialog and confirm the outline panel refreshes.
  await page.evaluate(() => window.yaprDebug.active().setSidebar(true, "outline"));
  await page.keyboard.down("Control");
  await page.keyboard.down("Shift");
  await page.keyboard.press("d");
  await page.keyboard.up("Shift");
  await page.keyboard.up("Control");
  await page.waitForSelector(".dialog-footer .btn.danger");
  await page.click(".dialog-footer .btn.danger");
  await page.waitForFunction(() => window.yaprDebug.active().state.page === 4 &&
    document.querySelectorAll(".outline-row").length === 1);
  assert.ok(await page.evaluate(() => window.yaprDebug.active().save()));
  const final = await getDocument({ data: new Uint8Array(readFileSync(doc)) }).promise;
  assert.equal(final.numPages, 4);
  assert.deepEqual((await final.getOutline()).map(b => b.title), ["First"]);
  await final.loadingTask.destroy();
  // Start new views before the previous first page has resolved. Only the
  // newest viewer may populate the shared scroll container.
  await page.evaluate(async () => {
    const c = window.yaprDebug.active();
    c.setLayout("continuous");
    for (let i = 0; i < 3; i++) await c.applyPageOps([{ op: "delete", pages: [0] }]);
    for (let i = 0; i < 3; i++) await c.undo();
    await c.viewer.pagesPromise;
  });
  assert.equal(await page.$$eval(".pdfViewer .page", pages => pages.length), 4);
  assert.equal(await page.$$eval(".yapr-scroll #hiddenCopyElement", els => els.length), 1);
  assert.deepEqual(errors, []);
  console.log("PASS  deletion, page selection, bookmarks, labels, annotations and file size");
} finally {
  await browser?.disconnect();
  app.kill();
}
