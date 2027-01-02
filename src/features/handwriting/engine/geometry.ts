import type {
  HandwritingDocument,
  HandwritingPage,
  HandwritingPoint,
  HandwritingShapeElement,
  HandwritingStroke,
  HandwritingTextElement,
} from '../../../../shared/contracts/index.ts';

export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/**
 * Converts a client pointer coordinate into normalized page space [0, 1] accounting for
 * the rendered page element's bounding rect (which already includes CSS zoom & pan transform).
 */
export function clientToNormalized(
  clientX: number,
  clientY: number,
  pageRect: { left: number; top: number; width: number; height: number }
): [number, number] {
  const w = Math.max(1, pageRect.width);
  const h = Math.max(1, pageRect.height);
  const nx = clamp01((clientX - pageRect.left) / w);
  const ny = clamp01((clientY - pageRect.top) / h);
  return [round4(nx), round4(ny)];
}

export function computeStrokeBBox(points: HandwritingPoint[]): [number, number, number, number] {
  if (points.length === 0) return [0, 0, 0, 0];
  let minX = points[0][0];
  let minY = points[0][1];
  let maxX = points[0][0];
  let maxY = points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [round4(minX), round4(minY), round4(maxX), round4(maxY)];
}

export function pointToSegmentDist(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-10) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function hitTestStroke(
  stroke: HandwritingStroke,
  nx: number,
  ny: number,
  radiusNorm: number
): boolean {
  const [minX, minY, maxX, maxY] = stroke.bbox;
  const pad = radiusNorm + (stroke.width / 1000) * 0.6;
  if (nx < minX - pad || nx > maxX + pad || ny < minY - pad || ny > maxY + pad) {
    return false;
  }
  const pts = stroke.points;
  if (pts.length === 1) {
    return Math.hypot(nx - pts[0][0], ny - pts[0][1]) <= pad;
  }
  for (let i = 1; i < pts.length; i++) {
    if (pointToSegmentDist(nx, ny, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= pad) {
      return true;
    }
  }
  return false;
}

export function hitTestShape(shape: HandwritingShapeElement, nx: number, ny: number, pad = 0.02): boolean {
  const minX = Math.min(shape.x1, shape.x2) - pad;
  const maxX = Math.max(shape.x1, shape.x2) + pad;
  const minY = Math.min(shape.y1, shape.y2) - pad;
  const maxY = Math.max(shape.y1, shape.y2) + pad;
  return nx >= minX && nx <= maxX && ny >= minY && ny <= maxY;
}

export function hitTestText(textEl: HandwritingTextElement, nx: number, ny: number): boolean {
  const approxW = Math.min(0.5, Math.max(0.08, textEl.text.length * (textEl.fontSize / 1000) * 0.7));
  const approxH = Math.max(0.03, (textEl.fontSize / 1000) * 1.6);
  return nx >= textEl.x - 0.01 && nx <= textEl.x + approxW && ny >= textEl.y - approxH && ny <= textEl.y + 0.02;
}

/** Ray-casting point-in-polygon check for lasso selection */
export function pointInPolygon(px: number, py: number, polygon: Array<[number, number]>): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function isStrokeInsideLasso(stroke: HandwritingStroke, polygon: Array<[number, number]>): boolean {
  if (stroke.points.length === 0) return false;
  const [minX, minY, maxX, maxY] = stroke.bbox;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  if (pointInPolygon(cx, cy, polygon)) return true;
  // Also accept if >= 40% of sampled points fall inside polygon
  let hits = 0;
  const step = Math.max(1, Math.floor(stroke.points.length / 10));
  let sampled = 0;
  for (let i = 0; i < stroke.points.length; i += step) {
    sampled += 1;
    if (pointInPolygon(stroke.points[i][0], stroke.points[i][1], polygon)) hits += 1;
  }
  return sampled > 0 && hits / sampled >= 0.4;
}

export function translateStroke(stroke: HandwritingStroke, dx: number, dy: number): HandwritingStroke {
  const points: HandwritingPoint[] = stroke.points.map(([x, y, p]) => [round4(clamp01(x + dx)), round4(clamp01(y + dy)), p]);
  return { ...stroke, points, bbox: computeStrokeBBox(points) };
}

export function scaleStrokeAround(
  stroke: HandwritingStroke,
  cx: number,
  cy: number,
  factor: number
): HandwritingStroke {
  const safe = Math.max(0.25, Math.min(4, factor));
  const points: HandwritingPoint[] = stroke.points.map(([x, y, p]) => [
    round4(clamp01(cx + (x - cx) * safe)),
    round4(clamp01(cy + (y - cy) * safe)),
    p,
  ]);
  return { ...stroke, points, bbox: computeStrokeBBox(points) };
}

export function translateShape(shape: HandwritingShapeElement, dx: number, dy: number): HandwritingShapeElement {
  return {
    ...shape,
    x1: round4(clamp01(shape.x1 + dx)),
    y1: round4(clamp01(shape.y1 + dy)),
    x2: round4(clamp01(shape.x2 + dx)),
    y2: round4(clamp01(shape.y2 + dy)),
    points: shape.points?.map(([x, y]) => [round4(clamp01(x + dx)), round4(clamp01(y + dy))]),
  };
}

export function scaleShapeAround(
  shape: HandwritingShapeElement,
  cx: number,
  cy: number,
  factor: number
): HandwritingShapeElement {
  const safe = Math.max(0.25, Math.min(4, factor));
  return {
    ...shape,
    x1: round4(clamp01(cx + (shape.x1 - cx) * safe)),
    y1: round4(clamp01(cy + (shape.y1 - cy) * safe)),
    x2: round4(clamp01(cx + (shape.x2 - cx) * safe)),
    y2: round4(clamp01(cy + (shape.y2 - cy) * safe)),
    points: shape.points?.map(([x, y]) => [round4(clamp01(cx + (x - cx) * safe)), round4(clamp01(cy + (y - cy) * safe))]),
  };
}

export function isPageNonBlank(page: HandwritingPage | null | undefined): boolean {
  if (!page) return false;
  const visibleStrokes = page.strokes.filter((s) => s.tool !== 'eraser_pixel' && s.points.length > 0);
  return visibleStrokes.length > 0 || page.shapes.length > 0 || page.texts.length > 0;
}

export function countNonBlankPages(doc: HandwritingDocument | null | undefined): number {
  if (!doc || !Array.isArray(doc.pages)) return 0;
  return doc.pages.filter((p) => isPageNonBlank(p)).length;
}

/**
 * Encodes 0, 1, or multiple data-URL images cleanly into `userImageData` string field
 * while remaining 100% backward-compatible with single-image string consumers.
 */
export function encodeAnswerImagesPayload(images: string[]): string {
  const clean = images.map((s) => String(s || '').trim()).filter((s) => s.startsWith('data:image/'));
  if (clean.length === 0) return '';
  if (clean.length === 1) return clean[0];
  return JSON.stringify(clean.slice(0, 6));
}

export function decodeAnswerImagesPayload(raw?: string | null): string[] {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x || '').trim()).filter((s) => s.startsWith('data:image/'));
      }
    } catch {
      return [];
    }
  }
  return trimmed.startsWith('data:image/') ? [trimmed] : [];
}

/**
 * Honest feature detection (never relies solely on User-Agent strings!).
 */
export function detectDeviceCapabilities(): {
  supportsPointerEvents: boolean;
  supportsCoalescedEvents: boolean;
  hasTouch: boolean;
  hasCoarsePointer: boolean;
  hasFinePointer: boolean;
  recommendedInputMode: 'pen_only' | 'pen_and_touch' | 'mouse_only';
} {
  const g = globalThis as unknown as {
    window?: {
      PointerEvent?: { prototype?: { getCoalescedEvents?: unknown } };
      matchMedia?: (q: string) => { matches: boolean };
    };
    navigator?: { maxTouchPoints?: number };
  };
  const win = g.window;
  if (!win) {
    return {
      supportsPointerEvents: false,
      supportsCoalescedEvents: false,
      hasTouch: false,
      hasCoarsePointer: false,
      hasFinePointer: true,
      recommendedInputMode: 'mouse_only',
    };
  }
  const supportsPointerEvents = 'PointerEvent' in win;
  const supportsCoalescedEvents =
    supportsPointerEvents && typeof win.PointerEvent?.prototype?.getCoalescedEvents === 'function';
  const hasTouch = (g.navigator?.maxTouchPoints || 0) > 0 || 'ontouchstart' in win;
  const hasCoarsePointer = Boolean(win.matchMedia?.('(pointer: coarse)').matches);
  const hasFinePointer = Boolean(win.matchMedia?.('(pointer: fine)').matches);
  const recommendedInputMode =
    hasTouch && hasCoarsePointer ? 'pen_and_touch' : hasTouch ? 'pen_and_touch' : 'mouse_only';
  return {
    supportsPointerEvents,
    supportsCoalescedEvents,
    hasTouch,
    hasCoarsePointer,
    hasFinePointer,
    recommendedInputMode,
  };
}

export interface NormalizedCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
  cropped: boolean;
}

/**
 * Computes a safe normalized auto-crop rectangle `[0..1]` around all handwriting content
 * (strokes including tiny decimal dots & minus signs, shapes including UML labels/arrows, and text).
 * - Preserves full page when an original question diagram background image is present.
 * - Leaves generous padding on every edge so exponents, subscripts, minus signs, and diagram labels are NEVER clipped.
 */
export function computeAnswerExportCropRect(page: HandwritingPage): NormalizedCropRect {
  if (page.backgroundImageUrl) {
    return { x: 0, y: 0, width: 1, height: 1, cropped: false };
  }

  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  let foundAny = false;

  const expand = (x0: number, y0: number, x1: number, y1: number) => {
    foundAny = true;
    minX = Math.min(minX, x0);
    minY = Math.min(minY, y0);
    maxX = Math.max(maxX, x1);
    maxY = Math.max(maxY, y1);
  };

  for (const s of page.strokes) {
    if (s.tool === 'eraser_pixel' || s.points.length === 0) continue;
    const strokeMargin = Math.max(0.01, (s.width / 1000) * 2.2);
    if (s.bbox && s.bbox.length === 4) {
      expand(s.bbox[0] - strokeMargin, s.bbox[1] - strokeMargin, s.bbox[2] + strokeMargin, s.bbox[3] + strokeMargin);
    } else {
      for (const p of s.points) {
        expand(p[0] - strokeMargin, p[1] - strokeMargin, p[0] + strokeMargin, p[1] + strokeMargin);
      }
    }
  }

  for (const sh of page.shapes) {
    const shapeMargin = 0.048;
    const sx0 = Math.min(sh.x1, sh.x2);
    const sx1 = Math.max(sh.x1, sh.x2);
    const sy0 = Math.min(sh.y1, sh.y2);
    const sy1 = Math.max(sh.y1, sh.y2);
    expand(sx0 - shapeMargin, sy0 - shapeMargin, sx1 + shapeMargin, sy1 + shapeMargin);
    if (sh.points) {
      for (const pt of sh.points) {
        expand(pt[0] - shapeMargin, pt[1] - shapeMargin, pt[0] + shapeMargin, pt[1] + shapeMargin);
      }
    }
  }

  for (const t of page.texts) {
    const lines = String(t.text || '').split('\n');
    const longest = lines.reduce((m, l) => Math.max(m, l.length), 1);
    const estCharW = (t.fontSize / Math.max(1, page.width)) * 0.9;
    const estLineH = (t.fontSize / Math.max(1, page.height)) * 1.45;
    expand(
      t.x - 0.015,
      t.y - estLineH * 1.2,
      t.x + Math.min(0.95, longest * estCharW + 0.03),
      t.y + lines.length * estLineH + 0.02
    );
  }

  if (!foundAny) {
    return { x: 0, y: 0, width: 1, height: 1, cropped: false };
  }

  const contentW = Math.max(0.02, maxX - minX);
  const contentH = Math.max(0.02, maxY - minY);
  const padX = Math.max(0.055, contentW * 0.09);
  const padY = Math.max(0.048, contentH * 0.09);

  let x0 = Math.max(0, minX - padX);
  let y0 = Math.max(0, minY - padY);
  let x1 = Math.min(1, maxX + padX);
  let y1 = Math.min(1, maxY + padY);

  const minCropW = 0.3;
  const minCropH = 0.22;
  if (x1 - x0 < minCropW) {
    const cx = (x0 + x1) / 2;
    x0 = Math.max(0, cx - minCropW / 2);
    x1 = Math.min(1, x0 + minCropW);
    if (x1 - x0 < minCropW) x0 = Math.max(0, x1 - minCropW);
  }
  if (y1 - y0 < minCropH) {
    const cy = (y0 + y1) / 2;
    y0 = Math.max(0, cy - minCropH / 2);
    y1 = Math.min(1, y0 + minCropH);
    if (y1 - y0 < minCropH) y0 = Math.max(0, y1 - minCropH);
  }

  const width = Math.max(0.1, Math.min(1, x1 - x0));
  const height = Math.max(0.1, Math.min(1, y1 - y0));
  const cropped = width < 0.94 || height < 0.94;
  return { x: x0, y: y0, width, height, cropped };
}
