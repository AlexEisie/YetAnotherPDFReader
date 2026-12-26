import type { DocumentController } from "./DocumentController";
import type { PageOp } from "../annotations/dto";
import { t } from "../i18n";
import { toAppError } from "../lib/errors";
import { openDialog, setBusy, toast } from "../state/ui";

async function apply(c: DocumentController, version: number, op: PageOp, label: string) {
  if (!c.isReady || c.state.docVersion !== version) return;
  setBusy(t("pageops.working"));
  try {
    await c.applyPageOps([op], [], label);
  } catch (err) {
    toast("error", toAppError(err).message);
  } finally {
    setBusy(null);
  }
}

/** Only the chosen page changes. Empty input restores its physical page number. */
export async function editPageLabel(c: DocumentController, page: number) {
  const { docVersion } = c.state;
  const current = (await c.pdf?.getPageLabels().catch(() => null))?.[page - 1];
  const title = t("pageEdit.label");
  const value = await openDialog("prompt", {
    title,
    label: t("common.page", { page }),
    message: t("pageEdit.labelHint"),
    value: current && current !== String(page) ? current : "",
    placeholder: String(page),
  });
  if (value === null || (value.trim() || String(page)) === (current ?? String(page))) return;
  await apply(c, docVersion, { op: "setPageLabel", page: page - 1, label: value.trim() }, title);
}

export async function editBookmark(c: DocumentController, item?: { key: string; title: string }) {
  const { docVersion, page } = c.state;
  const label = t(item ? "common.rename" : "outline.add");
  const value = await openDialog("prompt", {
    title: label,
    label: t("docprops.title.field"),
    value: item?.title ?? t("common.page", { page }),
    validate: text => text.trim() ? null : t("outline.required"),
  });
  if (value === null || item?.title === value.trim()) return;
  const title = value.trim();
  await apply(c, docVersion, item
    ? { op: "renameBookmark", path: item.key.split(".").map(Number), title }
    : { op: "addBookmark", page: page - 1, title }, label);
}
