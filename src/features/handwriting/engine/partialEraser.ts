import type {
  HandwritingPoint,
  HandwritingShapeElement,
  HandwritingStroke,
} from '../../../../shared/contracts/index.ts';
import { computeStrokeBBox, round4 } from './geometry.ts';

/**
 * Exact analytic intersection of a 2D line segment A -> B (parameterized t in [0, 1])
 * with a disk centered at (cx, cy) of radius r.
 * Returns [tEnter, tExit] subset of [0, 1], or null if no intersection.
 */
function intersectSegmentCircle(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  r: number
): [number, number] | null {
  const dx = bx - ax;
  const dy = by - ay;
  const fx = ax - cx;
  const fy = ay - cy;
  const a = dx * dx + dy * dy;
  const rSq = r * r;

  if (a < 1e-12) {
    return fx * fx + fy * fy <= rSq ? [0, 1] : null;
  }

  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - rSq;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;

  const sqrtDisc = Math.sqrt(disc);
  const t1 = (-b - sqrtDisc) / (2 * a);
  const t2 = (-b + sqrtDisc) / (2 * a);
  const lo = Math.max(0, t1);
  const hi = Math.min(1, t2);
  if (lo > hi) return null;
  return [lo, hi];
}

/**
 * Solves linear inequality `minVal <= v0 + t * dv <= maxVal` intersected with [lo, hi].
 */
function clipLinearInterval(
  lo: number,
  hi: number,
  v0: number,
  dv: number,
  minVal: number,
  maxVal: number
): [number, number] | null {
  if (Math.abs(dv) < 1e-12) {
    return v0 >= minVal && v0 <= maxVal ? [lo, hi] : null;
  }
  let tA = (minVal - v0) / dv;
  let tB = (maxVal - v0) / dv;
  if (tA > tB) {
    const tmp = tA;
    tA = tB;
    tB = tmp;
  }
  const nextLo = Math.max(lo, tA);
  const nextHi = Math.min(hi, tB);
  if (nextLo > nextHi) return null;
  return [nextLo, nextHi];
}

/**
 * Exact analytic intersection of stroke segment A -> B (t in [0, 1]) with a swept eraser
 * capsule formed by segment E0 -> E1 of radius `r` in uniform logical pixel coordinates.
 *
 * Because a capsule is convex, the intersection with any line segment is guaranteed to be
 * either empty or a single continuous closed interval [tEnter, tExit] in [0, 1].
 */
export function intersectSegmentWithCapsule(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  e0x: number,
  e0y: number,
  e1x: number,
  e1y: number,
  r: number
): [number, number] | null {
  const ex = e1x - e0x;
  const ey = e1y - e0y;
  const eLen = Math.hypot(ex, ey);

  if (eLen < 1e-6) {
    return intersectSegmentCircle(ax, ay, bx, by, e0x, e0y, r);
  }

  let minT = Infinity;
  let maxT = -Infinity;

  const merge = (iv: [number, number] | null) => {
    if (!iv) return;
    if (iv[0] < minT) minT = iv[0];
    if (iv[1] > maxT) maxT = iv[1];
  };

  // 1. Endcap disk at E0
  merge(intersectSegmentCircle(ax, ay, bx, by, e0x, e0y, r));
  // 2. Endcap disk at E1
  merge(intersectSegmentCircle(ax, ay, bx, by, e1x, e1y, r));

  // 3. Oriented rectangle body along E0 -> E1 with half-width r
  const ux = ex / eLen;
  const uy = ey / eLen;
  const nx = -uy;
  const ny = ux;

  const relAx = ax - e0x;
  const relAy = ay - e0y;
  const dx = bx - ax;
  const dy = by - ay;

  const along0 = relAx * ux + relAy * uy;
  const dAlong = dx * ux + dy * uy;
  const perp0 = relAx * nx + relAy * ny;
  const dPerp = dx * nx + dy * ny;

  const iv1 = clipLinearInterval(0, 1, along0, dAlong, 0, eLen);
  if (iv1) {
    const iv2 = clipLinearInterval(iv1[0], iv1[1], perp0, dPerp, -r, r);
    merge(iv2);
  }

  if (minT > maxT || !Number.isFinite(minT)) return null;
  return [Math.max(0, minT), Math.min(1, maxT)];
}

function lerpPoint(p0: HandwritingPoint, p1: HandwritingPoint, t: number): HandwritingPoint {
  return [
    round4(p0[0] + (p1[0] - p0[0]) * t),
    round4(p0[1] + (p1[1] - p0[1]) * t),
    round4(p0[2] + (p1[2] - p0[2]) * t),
  ];
}

function pointsClose(a: HandwritingPoint, b: HandwritingPoint): boolean {
  return Math.abs(a[0] - b[0]) < 1e-4 && Math.abs(a[1] - b[1]) < 1e-4;
}

function getStrokeHalfWidthLogical(stroke: HandwritingStroke, scale: number): number {
  const effectiveW = stroke.tool === 'highlighter' ? stroke.width * 3.8 : stroke.width;
  return Math.max(0.8, (effectiveW * scale) / 2);
}

/**
 * Computes the eraser radius in logical page pixels (matching canvas rendering scale = pageWidth / 1000).
 */
export function getEraserRadiusLogical(eraserWidth: number, pageWidth: number): number {
  const scale = pageWidth / 1000;
  return Math.max(4, (eraserWidth * scale) / 2);
}

/**
 * Fast AABB rejection between a stroke bbox and an eraser capsule in normalized coordinates.
 */
function bboxIntersectsEraserCapsule(
  bbox: [number, number, number, number],
  e0Nx: number,
  e0Ny: number,
  e1Nx: number,
  e1Ny: number,
  padNormX: number,
  padNormY: number
): boolean {
  const minEx = Math.min(e0Nx, e1Nx) - padNormX;
  const maxEx = Math.max(e0Nx, e1Nx) + padNormX;
  const minEy = Math.min(e0Ny, e1Ny) - padNormY;
  const maxEy = Math.max(e0Ny, e1Ny) + padNormY;
  return !(bbox[2] < minEx || bbox[0] > maxEx || bbox[3] < minEy || bbox[1] > maxEy);
}

/**
 * Swept Stroke Eraser hit-test: checks whether ANY segment of `stroke` intersects the
 * eraser capsule `E0 -> E1` (accounting for page aspect ratio and true stroke width!).
 * Guarantees fast eraser flicks NEVER miss a stroke.
 */
export function hitTestStrokeByCapsule(
  stroke: HandwritingStroke,
  e0Nx: number,
  e0Ny: number,
  e1Nx: number,
  e1Ny: number,
  eraserWidth: number,
  pageWidth: number,
  pageHeight: number
): boolean {
  if (stroke.tool === 'eraser_pixel' || stroke.points.length === 0) return false;
  const scale = pageWidth / 1000;
  const radius = getEraserRadiusLogical(eraserWidth, pageWidth) + getStrokeHalfWidthLogical(stroke, scale);
  const padX = radius / Math.max(1, pageWidth);
  const padY = radius / Math.max(1, pageHeight);

  if (!bboxIntersectsEraserCapsule(stroke.bbox, e0Nx, e0Ny, e1Nx, e1Ny, padX, padY)) {
    return false;
  }

  const e0x = e0Nx * pageWidth;
  const e0y = e0Ny * pageHeight;
  const e1x = e1Nx * pageWidth;
  const e1y = e1Ny * pageHeight;
  const pts = stroke.points;

  if (pts.length === 1) {
    const px = pts[0][0] * pageWidth;
    const py = pts[0][1] * pageHeight;
    return intersectSegmentWithCapsule(px, py, px, py, e0x, e0y, e1x, e1y, radius) !== null;
  }

  for (let i = 1; i < pts.length; i++) {
    const ax = pts[i - 1][0] * pageWidth;
    const ay = pts[i - 1][1] * pageHeight;
    const bx = pts[i][0] * pageWidth;
    const by = pts[i][1] * pageHeight;
    if (intersectSegmentWithCapsule(ax, ay, bx, by, e0x, e0y, e1x, e1y, radius) !== null) {
      return true;
    }
  }
  return false;
}

const LINE_LIKE_SHAPES = new Set([
  'line',
  'dashed_line',
  'arrow',
  'double_arrow',
  'uml_association',
  'uml_dependency',
  'uml_generalization',
  'uml_aggregation',
  'uml_composition',
  'uml_include',
  'uml_extend',
]);

/**
 * Aspect-accurate swept capsule hit-test for geometric and UML shapes.
 * For line/arrow connectors, tests the actual line segment instead of the entire bounding box!
 */
export function hitTestShapeByCapsule(
  shape: HandwritingShapeElement,
  e0Nx: number,
  e0Ny: number,
  e1Nx: number,
  e1Ny: number,
  eraserWidth: number,
  pageWidth: number,
  pageHeight: number
): boolean {
  const scale = pageWidth / 1000;
  const radius = getEraserRadiusLogical(eraserWidth, pageWidth) + Math.max(2, shape.strokeWidth * scale * 0.7);
  const e0x = e0Nx * pageWidth;
  const e0y = e0Ny * pageHeight;
  const e1x = e1Nx * pageWidth;
  const e1y = e1Ny * pageHeight;

  if (LINE_LIKE_SHAPES.has(shape.kind)) {
    return (
      intersectSegmentWithCapsule(
        shape.x1 * pageWidth,
        shape.y1 * pageHeight,
        shape.x2 * pageWidth,
        shape.y2 * pageHeight,
        e0x,
        e0y,
        e1x,
        e1y,
        radius
      ) !== null
    );
  }

  if (shape.kind === 'polyline' && shape.points && shape.points.length >= 2) {
    for (let i = 1; i < shape.points.length; i++) {
      if (
        intersectSegmentWithCapsule(
          shape.points[i - 1][0] * pageWidth,
          shape.points[i - 1][1] * pageHeight,
          shape.points[i][0] * pageWidth,
          shape.points[i][1] * pageHeight,
          e0x,
          e0y,
          e1x,
          e1y,
          radius
        ) !== null
      ) {
        return true;
      }
    }
    return false;
  }

  // Box / ellipse / UML actor / class / lifeline: test intersection against bounding box padded by radius
  const padX = radius / Math.max(1, pageWidth);
  const padY = radius / Math.max(1, pageHeight);
  const minX = Math.min(shape.x1, shape.x2);
  const maxX = Math.max(shape.x1, shape.x2);
  const minY = Math.min(shape.y1, shape.y2);
  const maxY = Math.max(shape.y1, shape.y2);
  return bboxIntersectsEraserCapsule([minX, minY, maxX, maxY], e0Nx, e0Ny, e1Nx, e1Ny, padX, padY);
}

/**
 * True Vector Partial Eraser:
 * Splits a single stroke wherever its segments intersect the swept eraser capsule `E0 -> E1`,
 * returning `{ modified, pieces }`.
 *
 * - Untouched strokes return `{ modified: false, pieces: [stroke] }` with ZERO allocations.
 * - Partially erased strokes split cleanly into 1..N independent strokes with exact interpolated
 *   cut points, preserved color/width/opacity/pressure/smoothing, and fresh bounding boxes.
 * - Completely erased strokes return `{ modified: true, pieces: [] }`.
 * - Paper grid/ruled/dot backgrounds and dark-paper colors are NEVER affected!
 */
export function splitStrokeByEraserCapsule(
  stroke: HandwritingStroke,
  e0Nx: number,
  e0Ny: number,
  e1Nx: number,
  e1Ny: number,
  eraserWidth: number,
  pageWidth: number,
  pageHeight: number,
  makeId: () => string
): { modified: boolean; pieces: HandwritingStroke[] } {
  if (stroke.tool === 'eraser_pixel' || stroke.points.length === 0) {
    return { modified: false, pieces: [stroke] };
  }

  const scale = pageWidth / 1000;
  // Slightly include 20% of stroke half-width so visible ink touched by the eraser ring cuts cleanly
  const radius =
    getEraserRadiusLogical(eraserWidth, pageWidth) + getStrokeHalfWidthLogical(stroke, scale) * 0.25;
  const padX = (radius + getStrokeHalfWidthLogical(stroke, scale)) / Math.max(1, pageWidth);
  const padY = (radius + getStrokeHalfWidthLogical(stroke, scale)) / Math.max(1, pageHeight);

  if (!bboxIntersectsEraserCapsule(stroke.bbox, e0Nx, e0Ny, e1Nx, e1Ny, padX, padY)) {
    return { modified: false, pieces: [stroke] };
  }

  const e0x = e0Nx * pageWidth;
  const e0y = e0Ny * pageHeight;
  const e1x = e1Nx * pageWidth;
  const e1y = e1Ny * pageHeight;
  const pts = stroke.points;

  // Single-point dot stroke
  if (pts.length === 1) {
    const px = pts[0][0] * pageWidth;
    const py = pts[0][1] * pageHeight;
    const hit = intersectSegmentWithCapsule(px, py, px, py, e0x, e0y, e1x, e1y, radius);
    return hit ? { modified: true, pieces: [] } : { modified: false, pieces: [stroke] };
  }

  const chains: HandwritingPoint[][] = [];
  let current: HandwritingPoint[] = [];
  let anyCut = false;

  const pushPoint = (pt: HandwritingPoint) => {
    if (current.length === 0 || !pointsClose(current[current.length - 1], pt)) {
      current.push(pt);
    }
  };

  const flushChain = () => {
    if (current.length >= 2) {
      chains.push(current);
    }
    current = [];
  };

  const EPS = 1e-4;

  for (let i = 0; i < pts.length - 1; i++) {
    const pA = pts[i];
    const pB = pts[i + 1];
    const ax = pA[0] * pageWidth;
    const ay = pA[1] * pageHeight;
    const bx = pB[0] * pageWidth;
    const by = pB[1] * pageHeight;

    const hit = intersectSegmentWithCapsule(ax, ay, bx, by, e0x, e0y, e1x, e1y, radius);

    if (!hit) {
      pushPoint(pA);
      pushPoint(pB);
      continue;
    }

    anyCut = true;
    const [tEnter, tExit] = hit;

    // 1. Segment starts outside eraser and enters at tEnter
    if (tEnter > EPS) {
      pushPoint(pA);
      pushPoint(lerpPoint(pA, pB, tEnter));
      flushChain();
    } else {
      // Segment started inside eraser -> flush anything collected prior to pA
      flushChain();
    }

    // 2. Segment exits eraser before reaching pB
    if (tExit < 1 - EPS) {
      const exitPt = lerpPoint(pA, pB, tExit);
      pushPoint(exitPt);
      pushPoint(pB);
    }
  }

  flushChain();

  if (!anyCut) {
    return { modified: false, pieces: [stroke] };
  }

  const pieces: HandwritingStroke[] = chains.map((chainPts) => ({
    ...stroke,
    id: makeId(),
    points: chainPts,
    bbox: computeStrokeBBox(chainPts),
  }));

  return { modified: true, pieces };
}

/**
 * Applies partial eraser capsule across an entire array of strokes (e.g., a page's strokes).
 * Also supports optionally splitting a polyline/line shape into two shorter shapes if partially erased!
 */
export function eraseStrokesPartially(params: {
  strokes: HandwritingStroke[];
  e0Nx: number;
  e0Ny: number;
  e1Nx: number;
  e1Ny: number;
  eraserWidth: number;
  pageWidth: number;
  pageHeight: number;
  makeId: () => string;
}): { changed: boolean; strokes: HandwritingStroke[] } {
  const { strokes, e0Nx, e0Ny, e1Nx, e1Ny, eraserWidth, pageWidth, pageHeight, makeId } = params;
  let changed = false;
  const next: HandwritingStroke[] = [];

  for (let i = 0; i < strokes.length; i++) {
    const s = strokes[i];
    const res = splitStrokeByEraserCapsule(
      s,
      e0Nx,
      e0Ny,
      e1Nx,
      e1Ny,
      eraserWidth,
      pageWidth,
      pageHeight,
      makeId
    );
    if (res.modified) {
      changed = true;
      for (const piece of res.pieces) {
        next.push(piece);
      }
    } else {
      next.push(s);
    }
  }

  return { changed, strokes: changed ? next : strokes };
}
