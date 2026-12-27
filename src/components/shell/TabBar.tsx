/** Document tabs with drag-to-reorder, tear-off to new window, cross-window drop, middle-click close and context menu. */
import { useEffect, useRef, useState } from "react";
import { AppWindow, ExternalLink, FileText, Home, Loader2, Plus, X, AlertCircle } from "lucide-react";
import { Menu, type MenuAnchor, type MenuEntry } from "../common/Menu";
import { useT } from "../../i18n";
import {
  activateTab,
  closeOthers,
  closeTab,
  closeToRight,
  getController,
  moveTab,
  useTabs,
  type TabInfo,
} from "../../state/tabs";
import { detachTabToNewWindow, moveTabToWindow, useWindows } from "../../state/windows";
import { computeTabInsertIndex, isTabDragDetached } from "../../document/transfer";
import { api, type DragProbeResult, type WindowSummary } from "../../lib/ipc";
import { useDocState } from "../../hooks/useDoc";
import { openFileDialog, copyPath, showInFolder } from "../../document/fileActions";

function TabItem({
  tab,
  active,
  onContext,
  onDragStart,
  dragging,
  detaching,
}: {
  tab: TabInfo;
  active: boolean;
  onContext: (anchor: MenuAnchor, id: string) => void;
  onDragStart: (e: React.PointerEvent, id: string, title: string) => void;
  dragging: boolean;
  detaching: boolean;
}) {
  const t = useT();
  const c = getController(tab.id);
  const fileName = useDocState(c, (s) => s.fileName, tab.path.split(/[\\/]/).pop() ?? tab.path);
  const status = useDocState(c, (s) => s.status, "loading");
  const dirty = useDocState(c, (s) => s.history.dirty || s.formsDirty || s.infoDirty, false);
  const path = useDocState(c, (s) => s.info?.path ?? tab.path, tab.path);

  return (
    <div
      className={`tab${active ? " active" : ""}${dragging ? " dragging" : ""}${detaching ? " detaching" : ""}`}
      role="tab"
      aria-selected={active}
      data-tab-id={tab.id}
      data-tip={path}
      onPointerDown={(e) => {
        if (e.button === 0) {
          activateTab(tab.id);
          onDragStart(e, tab.id, fileName);
        }
      }}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          void closeTab(tab.id);
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onContext({ x: e.clientX, y: e.clientY }, tab.id);
      }}
    >
      <span className="tab-icon">
        {status === "loading" ? (
          <Loader2 size={14} style={{ animation: "spin 1s linear infinite" }} />
        ) : status === "error" ? (
          <AlertCircle size={14} color="var(--danger)" />
        ) : (
          <FileText size={14} />
        )}
      </span>
      <span className="tab-title">{fileName}</span>
      <button
        type="button"
        className={`tab-close${dirty ? " dirty" : ""}`}
        aria-label={t("tabs.close")}
        data-tip={dirty ? t("tabs.unsaved") : t("tabs.close")}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          void closeTab(tab.id);
        }}
      >
        <span className="dot" />
        <X size={13} />
      </button>
    </div>
  );
}

interface ActiveDrag {
  id: string;
  title: string;
  detached: boolean;
  targetWindow: string | null;
  outsideSource: boolean;
  canDetachToNew: boolean;
  hasOtherWindows: boolean;
  x: number;
  y: number;
}

export function TabBar() {
  const t = useT();
  const tabs = useTabs((s) => s.tabs);
  const activeId = useTabs((s) => s.activeId);
  const dropOverlay = useWindows((s) => s.dropOverlay);
  const [menu, setMenu] = useState<{ anchor: MenuAnchor; id: string; windows: WindowSummary[] } | null>(null);
  const [drag, setDrag] = useState<ActiveDrag | null>(null);
  const [dropIndicatorLeft, setDropIndicatorLeft] = useState<number | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Compute live insertion indicator when another window drags a tab over this window.
  useEffect(() => {
    if (!dropOverlay) {
      setDropIndicatorLeft(null);
      return;
    }
    const bar = barRef.current;
    const scroll = scrollRef.current;
    if (!bar || !scroll) {
      setDropIndicatorLeft(null);
      return;
    }
    const barRect = bar.getBoundingClientRect();
    const scrollRect = scroll.getBoundingClientRect();
    const tabNodes = [...scroll.querySelectorAll<HTMLElement>(".tab")];
    const nearTabBar = dropOverlay.y >= barRect.top - 48 && dropOverlay.y <= barRect.bottom + 56;

    if (nearTabBar && tabNodes.length > 0) {
      const rects = tabNodes.map((n) => {
        const r = n.getBoundingClientRect();
        return { left: r.left, width: r.width };
      });
      const idx = computeTabInsertIndex(dropOverlay.x, rects);
      const anchorX =
        idx < rects.length
          ? rects[idx].left - scrollRect.left + scroll.scrollLeft
          : rects[rects.length - 1].left + rects[rects.length - 1].width - scrollRect.left + scroll.scrollLeft;
      setDropIndicatorLeft(Math.max(1, anchorX));
    } else {
      const last = tabNodes.at(-1);
      const endX = last
        ? last.getBoundingClientRect().right - scrollRect.left + scroll.scrollLeft
        : 2;
      setDropIndicatorLeft(Math.max(1, endX));
    }
  }, [dropOverlay, tabs.length]);

  const openContextMenu = (anchor: MenuAnchor, id: string) => {
    setMenu({ anchor, id, windows: [] });
    void api
      .windowList()
      .then((windows) => {
        setMenu((cur) => (cur && cur.id === id ? { ...cur, windows } : cur));
      })
      .catch(() => undefined);
  };

  const onDragStart = (e: React.PointerEvent, id: string, title: string) => {
    const startX = e.clientX;
    const startY = e.clientY;
    const pointerId = e.pointerId;
    let started = false;
    let detached = false;
    let ended = false;
    let hasOtherWindows = false;
    let probeInFlight = false;
    let queuedCoords: { x: number; y: number } | null = null;
    let lastProbe: DragProbeResult | null = null;

    // Query window count right away on pointerdown so single-tab windows know whether another
    // YAPR window is available before the pointer even crosses the drag threshold.
    void api
      .windowCount()
      .then((count) => {
        hasOtherWindows = count > 1;
        if (!ended) {
          setDrag((cur) => (cur && cur.id === id ? { ...cur, hasOtherWindows } : cur));
        }
      })
      .catch(() => undefined);

    const releaseCapture = () => {
      try {
        if (barRef.current?.hasPointerCapture(pointerId)) barRef.current.releasePointerCapture(pointerId);
      } catch {
        // Synthetic pointer events do not own capture.
      }
    };

    const runProbe = (x: number, y: number) => {
      if (ended || !detached) return;
      if (probeInFlight) {
        queuedCoords = { x, y };
        return;
      }
      probeInFlight = true;
      void api
        .tabDragUpdate(title, x, y, true)
        .then((res) => {
          if (ended || !detached) return;
          lastProbe = res;
          setDrag((cur) =>
            cur && cur.id === id
              ? {
                  ...cur,
                  targetWindow: res.targetWindow,
                  outsideSource: res.outsideSource,
                }
              : cur,
          );
        })
        .catch(() => undefined)
        .finally(() => {
          probeInFlight = false;
          if (!ended && detached && queuedCoords) {
            const next = queuedCoords;
            queuedCoords = null;
            runProbe(next.x, next.y);
          }
        });
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", onKeyDown);
      releaseCapture();
      document.body.classList.remove("tab-dragging");
      setDrag(null);
    };

    const cancel = () => {
      if (ended) return;
      ended = true;
      cleanup();
      if (detached) void api.tabDragEnd().catch(() => undefined);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        cancel();
      }
    };

    const move = (ev: PointerEvent) => {
      if (ended) return;
      if (!started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
      if (!started) {
        started = true;
        try {
          barRef.current?.setPointerCapture(pointerId);
        } catch {
          // Synthetic events cannot capture.
        }
        document.body.classList.add("tab-dragging");
      }

      const barRect = barRef.current?.getBoundingClientRect();
      const canDetachToNew = useTabs.getState().tabs.length > 1;
      const canCrossWindow = canDetachToNew || hasOtherWindows;
      const nextDetached =
        canCrossWindow && barRect
          ? isTabDragDetached(ev.clientX, ev.clientY, barRect, window.innerWidth, window.innerHeight, detached)
          : false;

      if (nextDetached) {
        detached = true;
        setDrag({
          id,
          title,
          detached: true,
          targetWindow: lastProbe?.targetWindow ?? null,
          outsideSource: lastProbe?.outsideSource ?? false,
          canDetachToNew,
          hasOtherWindows,
          x: ev.clientX,
          y: ev.clientY,
        });
        runProbe(ev.clientX, ev.clientY);
        return;
      }

      if (detached) {
        detached = false;
        queuedCoords = null;
        lastProbe = null;
        void api.tabDragEnd().catch(() => undefined);
      }

      setDrag({
        id,
        title,
        detached: false,
        targetWindow: null,
        outsideSource: false,
        canDetachToNew,
        hasOtherWindows,
        x: ev.clientX,
        y: ev.clientY,
      });

      const nodes = [...(scrollRef.current?.querySelectorAll<HTMLElement>(".tab") ?? [])];
      const order = useTabs.getState().tabs;
      const from = order.findIndex((tb) => tb.id === id);
      for (let i = 0; i < nodes.length; i++) {
        const r = nodes[i].getBoundingClientRect();
        if (ev.clientX >= r.left && ev.clientX <= r.right && i !== from) {
          const mid = r.left + r.width / 2;
          if ((i > from && ev.clientX > mid) || (i < from && ev.clientX < mid)) moveTab(id, i);
          break;
        }
      }
    };

    const up = (ev: PointerEvent) => {
      if (ended) return;
      ended = true;
      const wasDetached = started && detached;
      cleanup();
      if (!wasDetached) return;

      void (async () => {
        const finalProbe = await api.tabDragUpdate(title, ev.clientX, ev.clientY, true).catch(() => lastProbe);
        await api.tabDragEnd().catch(() => undefined);
        if (finalProbe?.targetWindow) {
          const dropPoint =
            finalProbe.targetLocalX !== null && finalProbe.targetLocalY !== null
              ? { x: finalProbe.targetLocalX, y: finalProbe.targetLocalY }
              : null;
          await moveTabToWindow(id, finalProbe.targetWindow, null, dropPoint);
        } else if (useTabs.getState().tabs.length > 1) {
          await detachTabToNewWindow(
            id,
            finalProbe ? { x: finalProbe.cursorX, y: finalProbe.cursorY } : undefined,
          );
        }
      })();
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", onKeyDown);
  };

  const menuFor = (id: string, otherWindows: WindowSummary[]): MenuEntry[] => {
    const c = getController(id);
    const entries: MenuEntry[] = [
      { type: "item", label: t("tabs.close"), onSelect: () => void closeTab(id) },
      { type: "item", label: t("cmd.file.closeOthers"), onSelect: () => void closeOthers(id), disabled: tabs.length < 2 },
      { type: "item", label: t("tabs.closeToRight"), onSelect: () => void closeToRight(id), disabled: tabs.at(-1)?.id === id },
      { type: "separator" },
      {
        type: "item",
        label: t("tabs.moveToNewWindow"),
        icon: ExternalLink,
        onSelect: () => void detachTabToNewWindow(id),
        disabled: tabs.length < 2,
      },
    ];
    if (otherWindows.length > 0) {
      entries.push({
        type: "submenu",
        label: t("tabs.moveToWindow"),
        icon: AppWindow,
        items: otherWindows.map((w) => ({
          type: "item",
          label: w.title || w.label,
          icon: AppWindow,
          onSelect: () => void moveTabToWindow(id, w.label),
        })),
      });
    }
    entries.push(
      { type: "separator" },
      { type: "item", label: t("tabs.copyPath"), onSelect: () => c && void copyPath(c), disabled: !c?.state.info },
      { type: "item", label: t("cmd.file.showInFolder"), onSelect: () => c && void showInFolder(c), disabled: !c?.state.info },
      { type: "separator" },
      { type: "command", id: "file.reopenClosed" },
    );
    return entries;
  };

  const pointerInsideViewport =
    !!drag && drag.x >= 0 && drag.x <= window.innerWidth && drag.y >= 0 && drag.y <= window.innerHeight;
  const showGhost = !!drag && drag.detached && pointerInsideViewport;
  const ghostHint = drag
    ? drag.targetWindow
      ? t("tabs.dragToWindow")
      : drag.canDetachToNew
        ? t("tabs.dragToNewWindow")
        : t("tabs.dragToAnotherWindow")
    : "";

  return (
    <div className={`tabbar${dropOverlay ? " drop-active" : ""}`} role="tablist" ref={barRef}>
      <button
        type="button"
        className={`icon-btn small home-btn${activeId === null ? " active" : ""}`}
        data-tip={t("tabs.home")}
        onClick={() => activateTab(null)}
      >
        <Home size={15} />
      </button>
      <div
        className="tabbar-scroll"
        ref={scrollRef}
        onWheel={(e) => {
          if (scrollRef.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) scrollRef.current.scrollLeft += e.deltaY;
        }}
      >
        {tabs.map((tab) => (
          <TabItem
            key={tab.id}
            tab={tab}
            active={tab.id === activeId}
            dragging={drag?.id === tab.id}
            detaching={drag?.id === tab.id && drag.detached}
            onDragStart={onDragStart}
            onContext={openContextMenu}
          />
        ))}
        {dropIndicatorLeft !== null && (
          <div className="tab-drop-indicator" style={{ left: dropIndicatorLeft }} aria-hidden="true" />
        )}
      </div>
      <button type="button" className="icon-btn small new-tab" data-tip={t("tabs.new")} onClick={() => void openFileDialog()}>
        <Plus size={16} />
      </button>
      {menu && <Menu entries={menuFor(menu.id, menu.windows)} anchor={menu.anchor} onClose={() => setMenu(null)} />}
      {showGhost && (
        <div
          className="tab-drag-ghost"
          style={{ left: Math.max(12, Math.min(window.innerWidth - 220, drag.x + 14)), top: Math.max(12, Math.min(window.innerHeight - 60, drag.y + 14)) }}
          aria-hidden="true"
        >
          <div className="tab-drag-ghost-row">
            <FileText size={14} />
            <span className="tab-drag-ghost-title">{drag.title}</span>
          </div>
          <span className="tab-drag-ghost-hint">{ghostHint}</span>
        </div>
      )}
    </div>
  );
}
