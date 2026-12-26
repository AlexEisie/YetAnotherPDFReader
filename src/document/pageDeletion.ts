/** A deletion changes logical page indices, never the page cache in the pdf.js worker. */
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { ModelSnapshot } from "../annotations/history";
import type { Annotation } from "../annotations/model";

export interface DeletionState {
  /** Sorted, zero-based indices in the underlying document. */
  deleted: number[];
  model: ModelSnapshot;
  page: number;
}

/** Translate the current selection back to the original pages for a single batched save. */
export function planDeletion(count: number, before: DeletionState, selected: number[]): DeletionState {
  const remove = new Set(selected);
  if (!remove.size || remove.size >= count || selected.some(i => !Number.isInteger(i) || i < 0 || i >= count)) {
    throw new RangeError("Invalid page selection");
  }
  const previous = new Set(before.deleted);
  const deleted: number[] = [];
  const remap: number[] = [];
  let next = 0;
  // A disjoint selection can include pages before the current page. Anchor at
  // the current page if it is being removed, otherwise at the first deletion.
  let anchor = remove.has(before.page - 1) ? before.page - 1 : -1;
  let successor = 0;
  for (let i = 0; i < count + previous.size; i++) {
    if (previous.has(i)) {
      deleted.push(i);
    } else if (remove.has(remap.length)) {
      if (anchor < 0) anchor = remap.length;
      if (remap.length === anchor) successor = next;
      remap.push(-1);
      deleted.push(i);
    } else {
      remap.push(next++);
    }
  }
  const project = (items: Record<string, Annotation>) => {
    const result: Record<string, Annotation> = {};
    for (const a of Object.values(items)) {
      const page = remap[a.page];
      if (page >= 0) result[a.id] = page === a.page ? a : { ...a, page };
    }
    return result;
  };
  const { items, pristine } = before.model;
  return {
    deleted,
    model: { items: project(items), pristine: project(pristine) },
    page: Math.min(successor + 1, next),
  };
}

type Outline = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>;

/** Logical view over the same worker, page proxies, form storage and range transport.
 * Never change the worker's PagesMapper: its page promises are cached by physical index.
 * PDFLinkService consults pagesMapper.pagesNumber while PDFViewer uses numPages. */
export function remainingPages(source: PDFDocumentProxy, deleted: number[]): PDFDocumentProxy {
  if (!deleted.length) return source;
  const Mapper = source.pagesMapper.constructor as new () => PDFDocumentProxy["pagesMapper"];
  const pagesMapper = new Mapper();
  pagesMapper.pagesNumber = source.numPages;
  pagesMapper.deletePages(deleted.map(i => i + 1));
  pagesMapper.cleanSavedData();
  const index = new Int32Array(source.numPages).fill(-1);
  for (let n = 1; n <= pagesMapper.pagesNumber; n++) index[pagesMapper.getPageId(n) - 1] = n - 1;

  const getPageIndex: PDFDocumentProxy["getPageIndex"] = async ref => {
    const cached = source.cachedPageNumber(ref);
    const mapped = index[cached ? cached - 1 : await source.getPageIndex(ref)];
    if (!(mapped >= 0)) throw new Error("Destination page was removed");
    return mapped;
  };
  const cachedPageNumber: PDFDocumentProxy["cachedPageNumber"] = ref => {
    const page = source.cachedPageNumber(ref);
    return page && index[page - 1] >= 0 ? index[page - 1] + 1 : null;
  };
  const getPageLabels = async () => {
    const labels = await source.getPageLabels();
    return labels?.flatMap((l, i) => index[i] < 0 ? [] : [l === String(i + 1) ? String(index[i] + 1) : l]) ?? null;
  };
  const filterOutline = async (items: Outline): Promise<Outline> => {
    const result: Outline = [];
    for (const item of items) {
      const children = await filterOutline(item.items ?? []);
      let dest = item.dest;
      try {
        const explicit = typeof dest === "string" ? await source.getDestination(dest) : dest;
        const ref = explicit?.[0];
        const old = Number.isInteger(ref) ? ref : ref && typeof ref === "object"
          ? (source.cachedPageNumber(ref) ?? (await source.getPageIndex(ref)) + 1) - 1
          : undefined;
        if (index[old] === -1) {
          for (const child of children) result.push(child);
          continue;
        }
        if (Number.isInteger(ref) && index[old] >= 0 && explicit) dest = [index[old], ...explicit.slice(1)];
      } catch {
        // Leave unrelated broken and unsupported destinations alone.
      }
      result.push({ ...item, dest, items: children });
    }
    return result;
  };
  let outline: Promise<Outline> | undefined;
  const getOutline = () => outline ??= source.getOutline().then(items => filterOutline(items ?? []));
  return Object.create(source, {
    numPages: { value: pagesMapper.pagesNumber },
    pagesMapper: { value: pagesMapper },
    getPage: { value: (n: number) => source.getPage(n >= 1 && n <= pagesMapper.pagesNumber ? pagesMapper.getPageId(n) : 0) },
    getPageIndex: { value: getPageIndex },
    cachedPageNumber: { value: cachedPageNumber },
    getPageLabels: { value: getPageLabels },
    getOutline: { value: getOutline },
  });
}
