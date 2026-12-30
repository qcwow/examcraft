export type WindowLayoutMode = 'floating' | 'docked' | 'fullscreen';

export type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export interface FloatingRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FloatingBallPos {
  right: number;
  bottom: number;
}

export interface WindowBoundsOptions {
  defaultWidth?: number;
  defaultHeight?: number;
  minWidth?: number;
  minHeight?: number;
  margin?: number;
  bottomSafeOffset?: number;
  defaultDockWidth?: number;
  minDockWidth?: number;
  maxDockWidth?: number;
}

export const WINDOW_BOUNDS_DEFAULTS: Required<WindowBoundsOptions> = {
  defaultWidth: 440,
  defaultHeight: 640,
  minWidth: 340,
  minHeight: 360,
  margin: 12,
  bottomSafeOffset: 82,
  defaultDockWidth: 440,
  minDockWidth: 340,
  maxDockWidth: 760,
};

export const MOBILE_BREAKPOINT = 640;

export function computeDefaultFloatingRect(
  vw: number,
  vh: number,
  opts?: WindowBoundsOptions
): FloatingRect {
  const cfg = { ...WINDOW_BOUNDS_DEFAULTS, ...opts };
  const maxW = Math.max(cfg.minWidth, vw - cfg.margin * 2);
  const maxH = Math.max(cfg.minHeight, vh - cfg.margin * 2);
  const width = Math.min(cfg.defaultWidth, maxW);
  const height = Math.min(cfg.defaultHeight, Math.min(maxH, Math.round(vh * 0.82)));
  const x = Math.max(cfg.margin, vw - width - 20);
  const y = Math.max(cfg.margin, vh - height - cfg.bottomSafeOffset);
  return { x, y, width, height };
}

/**
 * Pure clamping function ensuring the floating window always stays reachable within the viewport
 * and respects min/max dimensions dynamically as the browser resizes.
 */
export function clampFloatingRect(
  rect: FloatingRect,
  vw: number,
  vh: number,
  opts?: WindowBoundsOptions
): FloatingRect {
  const cfg = { ...WINDOW_BOUNDS_DEFAULTS, ...opts };
  const safeVw = Math.max(320, vw);
  const safeVh = Math.max(320, vh);
  const maxW = Math.max(cfg.minWidth, safeVw - cfg.margin * 2);
  const maxH = Math.max(cfg.minHeight, safeVh - cfg.margin * 2);

  const width = Math.round(Math.min(Math.max(rect.width, Math.min(cfg.minWidth, maxW)), maxW));
  const height = Math.round(Math.min(Math.max(rect.height, Math.min(cfg.minHeight, maxH)), maxH));

  const maxX = Math.max(cfg.margin, safeVw - width - cfg.margin);
  const maxY = Math.max(cfg.margin, safeVh - height - cfg.margin);

  const x = Math.round(Math.min(Math.max(rect.x, cfg.margin), maxX));
  const y = Math.round(Math.min(Math.max(rect.y, cfg.margin), maxY));

  return { x, y, width, height };
}

/**
 * Pure 8-direction resize delta calculator keeping the opposite edge anchored.
 */
export function applyResizeDelta(
  start: FloatingRect,
  dir: ResizeDirection,
  dx: number,
  dy: number,
  vw: number,
  vh: number,
  opts?: WindowBoundsOptions
): FloatingRect {
  const cfg = { ...WINDOW_BOUNDS_DEFAULTS, ...opts };
  const maxW = Math.max(cfg.minWidth, vw - cfg.margin * 2);
  const maxH = Math.max(cfg.minHeight, vh - cfg.margin * 2);
  const minW = Math.min(cfg.minWidth, maxW);
  const minH = Math.min(cfg.minHeight, maxH);

  let { x, y, width, height } = start;
  const right = start.x + start.width;
  const bottom = start.y + start.height;

  if (dir.includes('e')) {
    const maxAllowedW = Math.min(maxW, vw - cfg.margin - start.x);
    width = Math.min(Math.max(start.width + dx, minW), Math.max(minW, maxAllowedW));
  }
  if (dir.includes('w')) {
    const nextX = Math.min(Math.max(start.x + dx, cfg.margin), right - minW);
    width = Math.min(maxW, right - nextX);
    x = right - width;
  }
  if (dir.includes('s')) {
    const maxAllowedH = Math.min(maxH, vh - cfg.margin - start.y);
    height = Math.min(Math.max(start.height + dy, minH), Math.max(minH, maxAllowedH));
  }
  if (dir.includes('n')) {
    const nextY = Math.min(Math.max(start.y + dy, cfg.margin), bottom - minH);
    height = Math.min(maxH, bottom - nextY);
    y = bottom - height;
  }

  return clampFloatingRect({ x, y, width, height }, vw, vh, cfg);
}

export function clampBallPosition(pos: FloatingBallPos, vw: number, vh: number): FloatingBallPos {
  return {
    right: Math.round(Math.min(Math.max(pos.right, 12), Math.max(12, vw - 68))),
    bottom: Math.round(Math.min(Math.max(pos.bottom, 16), Math.max(16, vh - 76))),
  };
}
