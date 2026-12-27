/**
 * Lossless cross-window tab transfer codec and tab-drag geometry helpers.
 *
 * All large binary buffers (in-memory PDF bytes after page edits/form edits, and historical
 * `BaseCommand` PDFs) are stored as raw blobs alongside JSON metadata via `encodeFrame` /
 * `decodeFrame`, avoiding base64 inflation.
 */
import type { Annotation, StampImage } from "../annotations/model";
import type { BaseState, Change, Command, ModelSnapshot } from "../annotations/history";
import type { InfoUpdate } from "../annotations/dto";
import type { ToolId } from "../annotations/tools";
import type { ViewStateEntry } from "../state/library";
import { decodeImageUrl } from "../annotations/images";

type StoredImage = Omit<StampImage, "rgba">;
export type StoredAnnotation = Omit<Annotation, "stampImage"> & { stampImage: StoredImage | null };

interface StoredChange {
  id: string;
  before: StoredAnnotation | null;
  after: StoredAnnotation | null;
}

interface StoredModelSnapshot {
  items: Record<string, StoredAnnotation>;
  pristine: Record<string, StoredAnnotation>;
}

interface StoredBaseState {
  blobIndex: number;
  deleted?: number[];
  model: StoredModelSnapshot;
  info: InfoUpdate | null;
  page: number;
  password?: string | null;
  ownerPassword?: string | null;
}

type StoredCommand =
  | { type: "annotations"; seq: number; label: string; time: number; changes: StoredChange[]; mergeKey?: string }
  | { type: "base"; seq: number; label: string; time: number; before: StoredBaseState; after: StoredBaseState }
  | {
      type: "deletion";
      seq: number;
      label: string;
      time: number;
      before: { deleted: number[]; model: StoredModelSnapshot; page: number };
      after: { deleted: number[]; model: StoredModelSnapshot; page: number };
    };

export interface TabTransferMeta {
  version: 1;
  path: string;
  password: string | null;
  ownerPassword: string | null;
  viewState: ViewStateEntry | null;
  tool: ToolId;
  organizing: boolean;
  disk: "ok" | "changed" | "deleted";
  /** True when full in-memory document state (annotations, history, base bytes) is included. */
  hasSessionState: boolean;
  /** Index of the current in-memory base PDF bytes inside `blobs`, or null to stream from disk. */
  baseBlobIndex: number | null;
  deletedPages: number[];
  infoUpdate: InfoUpdate | null;
  infoDirty: boolean;
  formsDirty: boolean;
  model: StoredModelSnapshot | null;
  history: {
    undoStack: StoredCommand[];
    redoStack: StoredCommand[];
    seq: number;
    savedSeq: number;
  } | null;
}

function stripAnnotation(a: Annotation): StoredAnnotation {
  const { stampImage, ...rest } = a;
  return {
    ...rest,
    stampImage: stampImage
      ? { id: stampImage.id, width: stampImage.width, height: stampImage.height, url: stampImage.url }
      : null,
  };
}

function stripModelMap(map: Record<string, Annotation>): Record<string, StoredAnnotation> {
  const out: Record<string, StoredAnnotation> = {};
  for (const [k, v] of Object.entries(map)) out[k] = stripAnnotation(v);
  return out;
}

function stripSnapshot(snap: ModelSnapshot): StoredModelSnapshot {
  return { items: stripModelMap(snap.items), pristine: stripModelMap(snap.pristine) };
}

export function packSessionTransfer(input: {
  path: string;
  password: string | null;
  ownerPassword: string | null;
  viewState: ViewStateEntry | null;
  tool: ToolId;
  organizing: boolean;
  disk: "ok" | "changed" | "deleted";
  baseBytes: Uint8Array | null;
  deletedPages: number[];
  infoUpdate: InfoUpdate | null;
  infoDirty: boolean;
  formsDirty: boolean;
  model: ModelSnapshot | null;
  history: { undoStack: Command[]; redoStack: Command[]; seq: number; savedSeq: number } | null;
}): { meta: TabTransferMeta; blobs: Uint8Array[] } {
  const blobs: Uint8Array[] = [];
  const pushBlob = (bytes: Uint8Array): number => {
    const idx = blobs.length;
    blobs.push(bytes);
    return idx;
  };

  const baseBlobIndex = input.baseBytes ? pushBlob(input.baseBytes) : null;

  const packBaseState = (s: BaseState): StoredBaseState => ({
    blobIndex: pushBlob(s.bytes),
    deleted: s.deleted ? [...s.deleted] : undefined,
    model: stripSnapshot(s.model),
    info: s.info,
    page: s.page,
    password: s.password,
    ownerPassword: s.ownerPassword,
  });

  const packCommand = (cmd: Command): StoredCommand => {
    if (cmd.type === "annotations") {
      return {
        type: "annotations",
        seq: cmd.seq,
        label: cmd.label,
        time: cmd.time,
        mergeKey: cmd.mergeKey,
        changes: cmd.changes.map((c) => ({
          id: c.id,
          before: c.before ? stripAnnotation(c.before) : null,
          after: c.after ? stripAnnotation(c.after) : null,
        })),
      };
    }
    if (cmd.type === "deletion") {
      return {
        type: "deletion",
        seq: cmd.seq,
        label: cmd.label,
        time: cmd.time,
        before: { deleted: [...cmd.before.deleted], model: stripSnapshot(cmd.before.model), page: cmd.before.page },
        after: { deleted: [...cmd.after.deleted], model: stripSnapshot(cmd.after.model), page: cmd.after.page },
      };
    }
    return {
      type: "base",
      seq: cmd.seq,
      label: cmd.label,
      time: cmd.time,
      before: packBaseState(cmd.before),
      after: packBaseState(cmd.after),
    };
  };

  const hasSessionState = input.model !== null || input.history !== null || input.baseBytes !== null || input.deletedPages.length > 0;

  return {
    meta: {
      version: 1,
      path: input.path,
      password: input.password,
      ownerPassword: input.ownerPassword,
      viewState: input.viewState,
      tool: input.tool,
      organizing: input.organizing,
      disk: input.disk,
      hasSessionState,
      baseBlobIndex,
      deletedPages: [...input.deletedPages],
      infoUpdate: input.infoUpdate,
      infoDirty: input.infoDirty,
      formsDirty: input.formsDirty,
      model: input.model ? stripSnapshot(input.model) : null,
      history: input.history
        ? {
            undoStack: input.history.undoStack.map(packCommand),
            redoStack: input.history.redoStack.map(packCommand),
            seq: input.history.seq,
            savedSeq: input.history.savedSeq,
          }
        : null,
    },
    blobs,
  };
}

async function hydrateAnnotation(
  stored: StoredAnnotation,
  cache: Map<string, Promise<StampImage | null>>,
): Promise<Annotation> {
  let image: StampImage | null = null;
  if (stored.stampImage?.url) {
    const key = `${stored.stampImage.id}:${stored.stampImage.url}`;
    let pending = cache.get(key);
    if (!pending) {
      const { id, url } = stored.stampImage;
      pending = decodeImageUrl(url)
        .then((decoded) => ({ ...decoded, id }))
        .catch(() => null);
      cache.set(key, pending);
    }
    image = await pending;
  }
  return { ...stored, stampImage: image };
}

async function hydrateModelMap(
  map: Record<string, StoredAnnotation>,
  cache: Map<string, Promise<StampImage | null>>,
): Promise<Record<string, Annotation>> {
  const out: Record<string, Annotation> = {};
  for (const [k, v] of Object.entries(map)) out[k] = await hydrateAnnotation(v, cache);
  return out;
}

async function hydrateSnapshot(
  snap: StoredModelSnapshot,
  cache: Map<string, Promise<StampImage | null>>,
): Promise<ModelSnapshot> {
  return {
    items: await hydrateModelMap(snap.items, cache),
    pristine: await hydrateModelMap(snap.pristine, cache),
  };
}

export async function unpackSessionTransfer(
  meta: TabTransferMeta,
  blobs: Uint8Array[],
): Promise<{
  baseBytes: Uint8Array | null;
  model: ModelSnapshot | null;
  history: { undoStack: Command[]; redoStack: Command[]; seq: number; savedSeq: number } | null;
}> {
  const imageCache = new Map<string, Promise<StampImage | null>>();
  const baseBytes = meta.baseBlobIndex !== null ? (blobs[meta.baseBlobIndex] ?? null) : null;
  const model = meta.model ? await hydrateSnapshot(meta.model, imageCache) : null;

  const hydrateBaseState = async (s: StoredBaseState): Promise<BaseState> => ({
    bytes: blobs[s.blobIndex] ?? new Uint8Array(),
    deleted: s.deleted ? [...s.deleted] : undefined,
    model: await hydrateSnapshot(s.model, imageCache),
    info: s.info,
    page: s.page,
    password: s.password,
    ownerPassword: s.ownerPassword,
  });

  const hydrateCommand = async (cmd: StoredCommand): Promise<Command> => {
    if (cmd.type === "annotations") {
      const changes: Change[] = [];
      for (const c of cmd.changes) {
        changes.push({
          id: c.id,
          before: c.before ? await hydrateAnnotation(c.before, imageCache) : null,
          after: c.after ? await hydrateAnnotation(c.after, imageCache) : null,
        });
      }
      return {
        type: "annotations",
        seq: cmd.seq,
        label: cmd.label,
        time: cmd.time,
        mergeKey: cmd.mergeKey,
        changes,
      };
    }
    if (cmd.type === "deletion") {
      return {
        type: "deletion",
        seq: cmd.seq,
        label: cmd.label,
        time: cmd.time,
        before: { deleted: [...cmd.before.deleted], model: await hydrateSnapshot(cmd.before.model, imageCache), page: cmd.before.page },
        after: { deleted: [...cmd.after.deleted], model: await hydrateSnapshot(cmd.after.model, imageCache), page: cmd.after.page },
      };
    }
    return {
      type: "base",
      seq: cmd.seq,
      label: cmd.label,
      time: cmd.time,
      before: await hydrateBaseState(cmd.before),
      after: await hydrateBaseState(cmd.after),
    };
  };

  let history: { undoStack: Command[]; redoStack: Command[]; seq: number; savedSeq: number } | null = null;
  if (meta.history) {
    history = {
      undoStack: await Promise.all(meta.history.undoStack.map(hydrateCommand)),
      redoStack: await Promise.all(meta.history.redoStack.map(hydrateCommand)),
      seq: meta.history.seq,
      savedSeq: meta.history.savedSeq,
    };
  }

  return { baseBytes, model, history };
}

// -----------------------------------------------------------------------------------------------
// Pure tab-drag geometry helpers
// -----------------------------------------------------------------------------------------------

export interface TabBarBounds {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * Decide whether a dragged tab pointer has pulled away from its source tab bar (either outside
 * the window viewport or vertically beyond the hysteresis band).
 */
export function isTabDragDetached(
  clientX: number,
  clientY: number,
  tabbar: TabBarBounds,
  viewportWidth: number,
  viewportHeight: number,
  alreadyDetached: boolean,
): boolean {
  const outsideViewport =
    clientX < -6 || clientX > viewportWidth + 6 || clientY < -6 || clientY > viewportHeight + 6;
  if (outsideViewport) return true;
  // Use hysteresis so the tab does not flicker at the threshold line.
  const margin = alreadyDetached ? 28 : 44;
  return clientY < tabbar.top - margin || clientY > tabbar.bottom + margin;
}

/**
 * Compute the tab insertion index in a target tab bar for a horizontal pointer coordinate `x`
 * (CSS px relative to the viewport) given the horizontal rectangles of each existing tab.
 */
export function computeTabInsertIndex(x: number, tabRects: readonly { left: number; width: number }[]): number {
  for (let i = 0; i < tabRects.length; i++) {
    const mid = tabRects[i].left + tabRects[i].width / 2;
    if (x < mid) return i;
  }
  return tabRects.length;
}
