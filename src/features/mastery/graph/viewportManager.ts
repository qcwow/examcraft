export interface GraphViewport {
  x: number;
  y: number;
  scale: number;
}

export interface CanvasBackingMetrics {
  /** Logical CSS width (unclamped on 1080P/2K/4K fullscreen) */
  width: number;
  /** Logical CSS height (unclamped on 1080P/2K/4K fullscreen) */
  height: number;
  /** Raw window.devicePixelRatio reported by browser */
  rawDpr: number;
  /** Effective DPR after applying GPU edge and total-pixel budgets */
  effectiveDpr: number;
  /** Backing bitmap width in device pixels (canvas.width) */
  pixelWidth: number;
  /** Backing bitmap height in device pixels (canvas.height) */
  pixelHeight: number;
  /** Exact horizontal pixel-to-CSS scale (pixelWidth / width) */
  scaleX: number;
  /** Exact vertical pixel-to-CSS scale (pixelHeight / height) */
  scaleY: number;
}

export const CANVAS_MAX_DPR = 2.5;
export const CANVAS_MAX_EDGE_PX = 4096;
export const CANVAS_MAX_TOTAL_PIXELS = 12_000_000; // ~48MB RGBA GPU budget max

/**
 * Compute exact HiDPI Canvas backing dimensions without EVER capping CSS logical height
 * (fixes 2K/4K fullscreen vertical stretch & hit-test drift caused by hardcoded 1100px caps).
 * Controls GPU memory strictly via effective DPR & pixel-area/edge budgets.
 */
export function computeCanvasBackingMetrics(
  cssWidth: number,
  cssHeight: number,
  rawDpr = 1,
  limits?: { maxDpr?: number; maxEdgePx?: number; maxTotalPixels?: number }
): CanvasBackingMetrics {
  const width = Math.max(240, Math.round(Number.isFinite(cssWidth) ? cssWidth : 240));
  const height = Math.max(240, Math.round(Number.isFinite(cssHeight) ? cssHeight : 240));
  const safeRawDpr = Math.max(1, Math.min(4, Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1));

  const maxDpr = limits?.maxDpr ?? CANVAS_MAX_DPR;
  const maxEdgePx = limits?.maxEdgePx ?? CANVAS_MAX_EDGE_PX;
  const maxTotalPixels = limits?.maxTotalPixels ?? CANVAS_MAX_TOTAL_PIXELS;

  const maxDprByArea = Math.sqrt(maxTotalPixels / Math.max(1, width * height));
  const maxDprByEdge = Math.min(maxEdgePx / width, maxEdgePx / height);
  const effectiveDpr = Math.max(0.75, Math.min(safeRawDpr, maxDpr, maxDprByArea, maxDprByEdge));

  const pixelWidth = Math.max(1, Math.round(width * effectiveDpr));
  const pixelHeight = Math.max(1, Math.round(height * effectiveDpr));

  return {
    width,
    height,
    rawDpr: safeRawDpr,
    effectiveDpr,
    pixelWidth,
    pixelHeight,
    scaleX: pixelWidth / width,
    scaleY: pixelHeight / height,
  };
}

/**
 * Map a browser client coordinate (mouse/pointer/touch) accurately into logical canvas space,
 * compensating for actual rendered CSS rect proportions, browser zoom, and fractional DPR.
 */
export function clientToLogicalCanvasPoint(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
  logicalWidth: number,
  logicalHeight: number
): { x: number; y: number } {
  const safeRectW = Math.max(1, rect.width);
  const safeRectH = Math.max(1, rect.height);
  return {
    x: ((clientX - rect.left) / safeRectW) * logicalWidth,
    y: ((clientY - rect.top) / safeRectH) * logicalHeight,
  };
}

export interface WorldBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
}

export interface FitViewportOptions {
  paddingX?: number;
  paddingY?: number;
  /** Extra top clearance (e.g. for floating breadcrumb banner in Level 2) */
  topOffset?: number;
  /** Extra bottom clearance (e.g. for compact legend pill) */
  bottomOffset?: number;
  minScale?: number;
  maxScale?: number;
}

/**
 * Compute a perfectly centered viewport that maximizes usable canvas area while keeping
 * comfortable margins around all visible clusters/nodes and avoiding floating legend overlap.
 */
export function computeCenteredViewport(
  bounds: WorldBounds,
  canvasWidth: number,
  canvasHeight: number,
  options: FitViewportOptions = {}
): GraphViewport {
  const isMobile = canvasWidth < 640;
  const paddingX = options.paddingX ?? (isMobile ? 24 : 44);
  const paddingY = options.paddingY ?? (isMobile ? 28 : 40);
  const topOffset = options.topOffset ?? 16;
  const bottomOffset = options.bottomOffset ?? 44;
  const minScale = options.minScale ?? 0.35;
  const maxScale = options.maxScale ?? 1.25;

  const usableW = Math.max(120, canvasWidth - paddingX * 2);
  const usableH = Math.max(120, canvasHeight - paddingY * 2 - topOffset - bottomOffset);

  const safeW = Math.max(180, bounds.width);
  const safeH = Math.max(140, bounds.height);

  const rawScale = Math.min(usableW / safeW, usableH / safeH);
  const scale = Math.max(minScale, Math.min(maxScale, rawScale));

  const worldCx = (bounds.minX + bounds.maxX) * 0.5;
  const worldCy = (bounds.minY + bounds.maxY) * 0.5;

  const screenCx = canvasWidth * 0.5;
  const screenCy = topOffset + (canvasHeight - topOffset - bottomOffset) * 0.5;

  return {
    x: screenCx - worldCx * scale,
    y: screenCy - worldCy * scale,
    scale,
  };
}

/**
 * Validate whether a restored historical viewport preference is still compatible with
 * the current layout bounds and container dimensions.
 * Rejects stale/incompatible viewports (such as legacy 44% shrunk or left-shifted coords)
 * so users always land on a centered, readable map.
 */
export function isViewportCompatibleWithBounds(
  vp: GraphViewport | null | undefined,
  bounds: WorldBounds,
  canvasWidth: number,
  canvasHeight: number,
  fitOptions?: FitViewportOptions
): boolean {
  if (!vp) return false;
  if (!Number.isFinite(vp.x) || !Number.isFinite(vp.y) || !Number.isFinite(vp.scale)) return false;
  if (vp.scale < 0.32 || vp.scale > 3.0) return false;

  const ideal = computeCenteredViewport(bounds, canvasWidth, canvasHeight, fitOptions);
  // Reject historical over-shrunk viewports (e.g. old 44% scale when ideal is ~90%)
  if (vp.scale < ideal.scale * 0.72 || vp.scale > ideal.scale * 2.6) {
    return false;
  }

  // Project bounds into screen space and confirm reasonable overlap with the container
  const projLeft = bounds.minX * vp.scale + vp.x;
  const projRight = bounds.maxX * vp.scale + vp.x;
  const projTop = bounds.minY * vp.scale + vp.y;
  const projBottom = bounds.maxY * vp.scale + vp.y;

  const projW = Math.max(1, projRight - projLeft);
  const projH = Math.max(1, projBottom - projTop);

  const interW = Math.max(0, Math.min(canvasWidth, projRight) - Math.max(0, projLeft));
  const interH = Math.max(0, Math.min(canvasHeight, projBottom) - Math.max(0, projTop));
  const visibleRatio = (interW * interH) / (projW * projH);

  // Also ensure the projected center isn't heavily skewed into a single edge leaving half the canvas empty
  const projCx = (projLeft + projRight) * 0.5;
  const projCy = (projTop + projBottom) * 0.5;
  const centerSkewX = Math.abs(projCx - canvasWidth * 0.5) / Math.max(1, canvasWidth);
  const centerSkewY = Math.abs(projCy - canvasHeight * 0.5) / Math.max(1, canvasHeight);

  return visibleRatio >= 0.65 && centerSkewX <= 0.24 && centerSkewY <= 0.28;
}

/**
 * Smooth ease-out cubic viewport transition via requestAnimationFrame.
 * Returns a cancel handle so user pan/zoom immediately takes priority.
 */
export function animateViewportTransition(
  from: GraphViewport,
  to: GraphViewport,
  durationMs: number,
  onFrame: (vp: GraphViewport) => void,
  onComplete?: () => void
): () => void {
  if (
    durationMs <= 0 ||
    (Math.abs(from.x - to.x) < 0.5 &&
      Math.abs(from.y - to.y) < 0.5 &&
      Math.abs(from.scale - to.scale) < 0.002)
  ) {
    onFrame(to);
    onComplete?.();
    return () => {};
  }

  let rafId = 0;
  let cancelled = false;
  const start = performance.now();
  const g = globalThis as unknown as {
    requestAnimationFrame?: (cb: (ts: number) => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  const rafFn =
    typeof g.requestAnimationFrame === 'function'
      ? g.requestAnimationFrame.bind(globalThis)
      : (cb: (ts: number) => void) => Number(setTimeout(() => cb(performance.now()), 16));
  const cancelRafFn =
    typeof g.cancelAnimationFrame === 'function'
      ? g.cancelAnimationFrame.bind(globalThis)
      : (id: number) => clearTimeout(id);

  const tick = (now: number) => {
    if (cancelled) return;
    const t = Math.min(1, (now - start) / durationMs);
    const eased = 1 - Math.pow(1 - t, 3);
    onFrame({
      x: from.x + (to.x - from.x) * eased,
      y: from.y + (to.y - from.y) * eased,
      scale: from.scale + (to.scale - from.scale) * eased,
    });
    if (t < 1) {
      rafId = rafFn(tick);
    } else {
      onComplete?.();
    }
  };

  rafId = rafFn(tick);
  return () => {
    cancelled = true;
    cancelRafFn(rafId);
  };
}
