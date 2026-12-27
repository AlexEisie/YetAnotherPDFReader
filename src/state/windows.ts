/**
 * Multi-window coordination: spawning new windows, lossless tab detachment/merging,
 * live cross-window drag hover state, shared-store sync and graceful multi-window exit.
 */
import { create } from "zustand";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  api,
  APP_EXIT_REQUEST_EVENT,
  OPEN_FILES_EVENT,
  STORE_CHANGED_EVENT,
  TAB_DRAG_LEAVE_EVENT,
  TAB_DRAG_OVER_EVENT,
  TAB_TRANSFER_ACCEPT_EVENT,
  TAB_TRANSFER_ACK_EVENT,
} from "../lib/ipc";
import { computeTabInsertIndex, type TabTransferMeta } from "../document/transfer";
import { allControllers, confirmQuit, getController, openPaths, openTransferredTab, removeTransferredTab, sessionPaths, useTabs } from "./tabs";
import { flushLibrary, saveSession, useLibrary } from "./library";
import { useSettings } from "../settings/store";
import { useSignatures } from "./signatures";
import { appInfo } from "./app";
import { toast } from "./ui";
import { t } from "../i18n";
import { toAppError } from "../lib/errors";
import { createLogger } from "../lib/log";

const log = createLogger("windows");

export interface TabDropOverlayState {
  sourceWindow: string;
  title: string;
  /** Cursor coordinates inside this window's viewport (CSS px). */
  x: number;
  y: number;
}

interface WindowsStoreState {
  /** Active drag-hover overlay when another window is dragging a tab over this window. */
  dropOverlay: TabDropOverlayState | null;
}

export const useWindows = create<WindowsStoreState>(() => ({
  dropOverlay: null,
}));

const pendingAcks = new Map<string, (accepted: boolean) => void>();
const inFlightTabs = new Set<string>();
let closingWindow = false;
let initialized = false;

/** Compute tab-bar insertion index for viewport drop coordinates `(x, y)`, or `null` to append. */
function insertIndexForDropPoint(x: number | null, y: number | null): number | null {
  if (x === null || y === null) return null;
  const bar = document.querySelector<HTMLElement>(".tabbar");
  const scroll = document.querySelector<HTMLElement>(".tabbar-scroll");
  if (!bar || !scroll) return null;
  const barRect = bar.getBoundingClientRect();
  if (y < barRect.top - 48 || y > barRect.bottom + 56) return null;
  const tabNodes = [...scroll.querySelectorAll<HTMLElement>(".tab")];
  if (tabNodes.length === 0) return 0;
  const rects = tabNodes.map((n) => {
    const r = n.getBoundingClientRect();
    return { left: r.left, width: r.width };
  });
  return computeTabInsertIndex(x, rects);
}

function waitForTransferAck(transferId: string, timeoutMs = 15000): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingAcks.delete(transferId);
      resolve(false);
    }, timeoutMs);
    pendingAcks.set(transferId, (accepted) => {
      clearTimeout(timer);
      pendingAcks.delete(transferId);
      resolve(accepted);
    });
  });
}

/** Register all window-scoped Tauri event listeners (must run before `api.appReady()`). */
export async function initWindowEvents(): Promise<void> {
  if (initialized) return;
  initialized = true;
  const win = getCurrentWindow();

  await Promise.all([
    win.listen<{ files: string[] }>(OPEN_FILES_EVENT, (event) => {
      if (event.payload.files.length) void openPaths(event.payload.files);
    }),

    win.listen<{ name: string; sourceWindow: string }>(STORE_CHANGED_EVENT, (event) => {
      const { name, sourceWindow } = event.payload;
      if (sourceWindow === appInfo()?.windowLabel) return;
      if (name === "settings") void useSettings.getState().reloadFromStore();
      else if (name === "recent") void useLibrary.getState().reloadRecentFromStore();
      else if (name === "viewstates") void useLibrary.getState().mergeViewStatesFromStore();
      else if (name === "signatures") void useSignatures.getState().load();
    }),

    win.listen<{ sourceWindow: string; title: string; x: number; y: number }>(TAB_DRAG_OVER_EVENT, (event) => {
      useWindows.setState({ dropOverlay: event.payload });
    }),

    win.listen<{ sourceWindow: string }>(TAB_DRAG_LEAVE_EVENT, (event) => {
      const cur = useWindows.getState().dropOverlay;
      if (cur && cur.sourceWindow === event.payload.sourceWindow) {
        useWindows.setState({ dropOverlay: null });
      }
    }),

    win.listen<{
      transferId: string;
      sourceWindow: string;
      insertIndex: number | null;
      dropX: number | null;
      dropY: number | null;
    }>(TAB_TRANSFER_ACCEPT_EVENT, (event) => {
      const { transferId, sourceWindow, insertIndex, dropX, dropY } = event.payload;
      useWindows.setState({ dropOverlay: null });
      const effectiveIndex = insertIndex ?? insertIndexForDropPoint(dropX, dropY);
      void acceptIncomingTransfer(transferId, sourceWindow, effectiveIndex);
    }),

    win.listen<{ transferId: string; accepted: boolean }>(TAB_TRANSFER_ACK_EVENT, (event) => {
      const resolve = pendingAcks.get(event.payload.transferId);
      if (resolve) resolve(event.payload.accepted);
    }),

    win.listen<{ requestId: string }>(APP_EXIT_REQUEST_EVENT, (event) => {
      void closeCurrentWindow(event.payload.requestId);
    }),
  ]);
}

/** Consume an incoming tab transfer (either from launch or from an existing window drag/menu). */
export async function acceptIncomingTransfer(
  transferId: string,
  sourceWindow: string | null,
  insertIndex: number | null = null,
): Promise<boolean> {
  try {
    const { meta, blobs } = await api.tabTransferTake<TabTransferMeta>(transferId);
    openTransferredTab(meta, blobs, insertIndex);
    if (sourceWindow) {
      await api.tabTransferComplete(sourceWindow, transferId, true).catch(() => undefined);
    }
    return true;
  } catch (err) {
    log.error("failed to accept transferred tab", err);
    if (sourceWindow) {
      await api.tabTransferComplete(sourceWindow, transferId, false).catch(() => undefined);
    }
    toast("error", toAppError(err).message);
    return false;
  }
}

/** Spawn a new YAPR window, optionally opening one or more PDF paths in it. */
export async function openNewWindow(files: string[] = []): Promise<string | null> {
  try {
    // Flush pending settings/recent before creating the child window so it sees up-to-date data.
    await Promise.all([useSettings.getState().flush(), flushLibrary()]);
    return await api.windowOpenNew(files);
  } catch (err) {
    log.error("failed to open new window", err);
    toast("error", toAppError(err).message);
    return null;
  }
}

/** Detach an existing tab into a newly created window, preserving unsaved edits and view state. */
export async function detachTabToNewWindow(
  tabId: string,
  cursor?: { x: number; y: number },
): Promise<boolean> {
  if (inFlightTabs.has(tabId)) return false;
  const controller = getController(tabId);
  if (!controller) return false;
  if (controller.state.saving) {
    toast("warning", t("tabs.cannotMoveWhileSaving"));
    return false;
  }
  inFlightTabs.add(tabId);
  let transferId: string | null = null;
  try {
    await Promise.all([useSettings.getState().flush(), flushLibrary()]);
    const { meta, blobs } = await controller.exportTransfer();
    transferId = await api.tabTransferPut(meta, blobs);
    const ackPromise = waitForTransferAck(transferId);
    await api.tabDetachToNewWindow(transferId, cursor?.x ?? null, cursor?.y ?? null);
    const accepted = await ackPromise;
    if (!accepted) {
      await api.tabTransferCancel(transferId).catch(() => undefined);
      return false;
    }
    await removeTransferredTab(tabId);
    return true;
  } catch (err) {
    log.error("failed to detach tab to new window", err);
    if (transferId) await api.tabTransferCancel(transferId).catch(() => undefined);
    toast("error", toAppError(err).message);
    return false;
  } finally {
    inFlightTabs.delete(tabId);
  }
}

/** Move a tab into another already-open YAPR window. Closes this window if it was its only tab. */
export async function moveTabToWindow(
  tabId: string,
  targetLabel: string,
  insertIndex: number | null = null,
  dropPoint: { x: number; y: number } | null = null,
): Promise<boolean> {
  if (inFlightTabs.has(tabId)) return false;
  const controller = getController(tabId);
  if (!controller) return false;
  if (controller.state.saving) {
    toast("warning", t("tabs.cannotMoveWhileSaving"));
    return false;
  }
  const wasOnlyTab = useTabs.getState().tabs.length === 1;
  inFlightTabs.add(tabId);
  let transferId: string | null = null;
  try {
    const { meta, blobs } = await controller.exportTransfer();
    transferId = await api.tabTransferPut(meta, blobs);
    const ackPromise = waitForTransferAck(transferId);
    await api.tabTransferToWindow(targetLabel, transferId, insertIndex, dropPoint);
    const accepted = await ackPromise;
    if (!accepted) {
      await api.tabTransferCancel(transferId).catch(() => undefined);
      return false;
    }
    await removeTransferredTab(tabId);
    if (wasOnlyTab && useTabs.getState().tabs.length === 0) {
      await closeWindowAfterTransfer();
    }
    return true;
  } catch (err) {
    log.error("failed to move tab to window", err);
    if (transferId) await api.tabTransferCancel(transferId).catch(() => undefined);
    toast("error", toAppError(err).message);
    return false;
  } finally {
    inFlightTabs.delete(tabId);
  }
}

/** Close an empty window right after its last tab was moved into another window. */
async function closeWindowAfterTransfer(): Promise<void> {
  if (closingWindow) return;
  closingWindow = true;
  try {
    await Promise.all([useSettings.getState().flush(), flushLibrary()]);
    await getCurrentWindow().destroy();
  } catch (err) {
    log.error("failed to close window after transfer", err);
    closingWindow = false;
  }
}

/**
 * Gracefully close the current window (resolving unsaved changes, persisting view states and
 * saving the session when this is the last open window). Used by both the window close button
 * and whole-app exit (`File ▸ Exit`).
 */
export async function closeCurrentWindow(exitRequestId?: string): Promise<boolean> {
  if (closingWindow) {
    if (exitRequestId) await api.appExitReply(exitRequestId, false).catch(() => undefined);
    return false;
  }
  closingWindow = true;
  const win = getCurrentWindow();
  try {
    if (!(await confirmQuit())) {
      if (exitRequestId) await api.appExitReply(exitRequestId, false).catch(() => undefined);
      return false;
    }
    const s = useSettings.getState();
    const count = await api.windowCount().catch(() => 1);
    if (count <= 1 && s.settings.general.startup !== "home") {
      await saveSession(sessionPaths());
    }
    const controllers = allControllers();
    for (const c of controllers) c.saveViewState();
    // Changes were saved or explicitly discarded: recovery snapshots are obsolete.
    await Promise.all([s.flush(), flushLibrary(), ...controllers.map((c) => c.discardRecovery())]);
    if (exitRequestId) await api.appExitReply(exitRequestId, true).catch(() => undefined);
    await win.destroy();
    return true;
  } catch (err) {
    log.error("close failed", err);
    if (exitRequestId) await api.appExitReply(exitRequestId, true).catch(() => undefined);
    await win.destroy();
    return true;
  } finally {
    closingWindow = false;
  }
}
