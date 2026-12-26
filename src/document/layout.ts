/** Mapping between the user-facing page layouts and pdf.js scroll / spread modes. */
import type { LayoutSetting } from "../settings/defaults";

export const ScrollMode = { VERTICAL: 0, HORIZONTAL: 1, WRAPPED: 2, PAGE: 3 } as const;
export const SpreadMode = { NONE: 0, ODD: 1, EVEN: 2 } as const;

export function layoutToModes(layout: LayoutSetting, coverPage: boolean): { scroll: number; spread: number } {
  const twoPage = coverPage ? SpreadMode.EVEN : SpreadMode.ODD;
  switch (layout) {
    case "single":
      return { scroll: ScrollMode.PAGE, spread: SpreadMode.NONE };
    case "twoPageContinuous":
      return { scroll: ScrollMode.VERTICAL, spread: twoPage };
    case "twoPage":
      return { scroll: ScrollMode.PAGE, spread: twoPage };
    case "horizontal":
      return { scroll: ScrollMode.HORIZONTAL, spread: SpreadMode.NONE };
    case "wrapped":
      return { scroll: ScrollMode.WRAPPED, spread: SpreadMode.NONE };
    default:
      return { scroll: ScrollMode.VERTICAL, spread: SpreadMode.NONE };
  }
}

export function modesToLayout(scroll: number, spread: number): LayoutSetting {
  const two = spread !== SpreadMode.NONE;
  switch (scroll) {
    case ScrollMode.PAGE:
      return two ? "twoPage" : "single";
    case ScrollMode.HORIZONTAL:
      return "horizontal";
    case ScrollMode.WRAPPED:
      return "wrapped";
    default:
      return two ? "twoPageContinuous" : "continuous";
  }
}

/** Discrete zoom levels used by the zoom buttons (percent). */
export const ZOOM_LEVELS = [10, 25, 33.33, 50, 66.67, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500, 600, 800, 1200, 1600, 2400];

export const MIN_SCALE = 0.1;
export const MAX_SCALE = 25;

export function nextZoomLevel(currentScale: number, direction: 1 | -1): number {
  const pct = currentScale * 100;
  if (direction > 0) {
    const next = ZOOM_LEVELS.find((z) => z > pct + 0.5);
    return (next ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1]) / 100;
  }
  const prev = [...ZOOM_LEVELS].reverse().find((z) => z < pct - 0.5);
  return (prev ?? ZOOM_LEVELS[0]) / 100;
}

/** Map the settings' default zoom to a pdf.js scale value. */
export function zoomSettingToScaleValue(zoom: string, customPercent: number): string {
  switch (zoom) {
    case "page-fit":
    case "page-width":
    case "auto":
      return zoom;
    case "actual":
      return "page-actual";
    default:
      return String(Math.max(MIN_SCALE, Math.min(MAX_SCALE, customPercent / 100)));
  }
}

export type ZoomStepSetting = "fine" | "normal" | "coarse";

export interface WheelZoomInput {
  ctrlKey: boolean;
  metaKey: boolean;
  deltaMode: number;
  deltaX: number;
  deltaY: number;
  deltaZ: number;
}

/**
 * Detect browser-synthesised touchpad pinch-to-zoom events (`wheel` with `ctrlKey: true` while
 * physical `Control` is not held). Chromium / WebKit / Gecko encode a pinch scale `s` as
 * `deltaY = -100 * ln(s)` in pixel mode with zero X/Z delta. Legacy touchpads or background-window
 * mouse wheels that emit integer ±100 / ±120 ticks fall back to mouse-wheel sensitivity.
 */
export function isTouchpadPinchEvent(e: WheelZoomInput, physicalCtrlHeld: boolean): boolean {
  if (!e.ctrlKey || physicalCtrlHeld) return false;
  if (e.deltaMode !== 0 || e.deltaX !== 0 || e.deltaZ !== 0 || e.deltaY === 0) return false;
  return !Number.isInteger(e.deltaY) || Math.abs(e.deltaY) < 50;
}

/**
 * Convert one zoom wheel event into a multiplicative scale factor.
 * Touchpad pinch uses `exp(-deltaY / 100)` at normal sensitivity (1:1 with Chromium's synthetic
 * pinch delta); mouse wheels and Ctrl+scroll use smaller per-pixel factors.
 */
export function wheelZoomFactor(e: WheelZoomInput, zoomStep: ZoomStepSetting, pinch: boolean): number {
  if (pinch) {
    const delta = Math.max(-100, Math.min(100, e.deltaY));
    const factor = zoomStep === "fine" ? 0.006 : zoomStep === "coarse" ? 0.016 : 0.01;
    return Math.exp(-delta * factor);
  }
  const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
  const delta = Math.max(-300, Math.min(300, e.deltaY * unit));
  const stepFactor = zoomStep === "fine" ? 0.0012 : zoomStep === "coarse" ? 0.004 : 0.0022;
  return Math.exp(-delta * stepFactor);
}

/**
 * Accumulate multiplicative zoom deltas across frames so sub-1% pinch updates aren't lost to
 * pdf.js's 0.01 scale rounding, while never building overshoot at MIN/MAX or stepping backwards
 * from a non-hundredth preset scale (such as `page-fit`).
 */
export function accumulateZoom(
  currentScale: number,
  factor: number,
  carry: number,
): { nextScale: number | null; carry: number } {
  if (!Number.isFinite(factor) || factor <= 0 || factor === 1) {
    return { nextScale: null, carry };
  }
  const target = Math.max(MIN_SCALE, Math.min(MAX_SCALE, currentScale * factor * carry));
  const clamped = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.round(target * 100) / 100));
  if ((target - currentScale) * (clamped - currentScale) <= 0 || Math.abs(clamped - currentScale) < 1e-6) {
    return { nextScale: null, carry: target / currentScale };
  }
  return { nextScale: clamped, carry: target / clamped };
}

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Squared Euclidean distance from point `(x, y)` to a rectangle (0 when inside). */
export function distanceToRectSq(x: number, y: number, r: RectLike): number {
  const dx = x < r.left ? r.left - x : x > r.left + r.width ? x - (r.left + r.width) : 0;
  const dy = y < r.top ? r.top - y : y > r.top + r.height ? y - (r.top + r.height) : 0;
  return dx * dx + dy * dy;
}

/**
 * Scroll adjustment `(dx, dy)` needed after a page resizes so the point at normalized page
 * coordinates `(rx, ry)` stays pinned at viewport coordinates `(clientX, clientY)`.
 */
export function anchorScrollDelta(
  pageRect: RectLike,
  rx: number,
  ry: number,
  clientX: number,
  clientY: number,
): { dx: number; dy: number } {
  return {
    dx: pageRect.left + rx * pageRect.width - clientX,
    dy: pageRect.top + ry * pageRect.height - clientY,
  };
}
