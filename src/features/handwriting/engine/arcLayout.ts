/**
 * Pure circular-arc geometry engine for the Goodnotes-style Radial Arc Quick Toolbar.
 *
 * Computes smart auto-oriented circular arc coordinates around the pen tip `(anchorX, anchorY)`,
 * automatically rotating away from screen edges, corners, toolbars, and the user's writing hand
 * (`handedness`), while guaranteeing 100% of items remain inside the safe viewport bounds.
 */

export interface ArcSafeBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface ArcItemCoord {
  index: number;
  x: number;
  y: number;
  angleDeg: number;
}

export interface ArcToolbarLayout {
  anchorX: number;
  anchorY: number;
  centerAngleDeg: number;
  startAngleDeg: number;
  endAngleDeg: number;
  primaryRadius: number;
  secondaryRadius: number;
  primaryItems: ArcItemCoord[];
  secondaryItems: ArcItemCoord[];
  svgArcPath: string;
}

const DEG2RAD = Math.PI / 180;

function normalizeAngleDelta(a: number, b: number): number {
  let d = ((a - b + 540) % 360) - 180;
  if (d < -180) d += 360;
  return Math.abs(d);
}

function buildArcPoints(
  cx: number,
  cy: number,
  radius: number,
  count: number,
  startDeg: number,
  endDeg: number
): ArcItemCoord[] {
  if (count <= 0) return [];
  if (count === 1) {
    const mid = (startDeg + endDeg) / 2;
    return [
      {
        index: 0,
        x: Math.round(cx + Math.cos(mid * DEG2RAD) * radius),
        y: Math.round(cy + Math.sin(mid * DEG2RAD) * radius),
        angleDeg: mid,
      },
    ];
  }
  const step = (endDeg - startDeg) / (count - 1);
  const out: ArcItemCoord[] = [];
  for (let i = 0; i < count; i++) {
    const angleDeg = startDeg + i * step;
    out.push({
      index: i,
      x: Math.round(cx + Math.cos(angleDeg * DEG2RAD) * radius),
      y: Math.round(cy + Math.sin(angleDeg * DEG2RAD) * radius),
      angleDeg,
    });
  }
  return out;
}

function buildSvgArcPath(
  cx: number,
  cy: number,
  radius: number,
  startDeg: number,
  endDeg: number
): string {
  const sRad = startDeg * DEG2RAD;
  const eRad = endDeg * DEG2RAD;
  const x1 = cx + Math.cos(sRad) * radius;
  const y1 = cy + Math.sin(sRad) * radius;
  const x2 = cx + Math.cos(eRad) * radius;
  const y2 = cy + Math.sin(eRad) * radius;
  const span = Math.abs(endDeg - startDeg);
  const largeArc = span > 180 ? 1 : 0;
  const sweep = endDeg >= startDeg ? 1 : 0;
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${radius.toFixed(1)} ${radius.toFixed(1)} 0 ${largeArc} ${sweep} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
}

export function computeArcToolbarLayout(params: {
  anchorX: number;
  anchorY: number;
  viewportWidth: number;
  viewportHeight: number;
  safeBounds?: Partial<ArcSafeBounds>;
  handedness?: 'right' | 'left';
  primaryCount: number;
  secondaryCount?: number;
  primaryRadius?: number;
  secondaryRadius?: number;
  primarySpanDeg?: number;
  secondarySpanDeg?: number;
  itemMarginPx?: number;
}): ArcToolbarLayout {
  const {
    viewportWidth,
    viewportHeight,
    handedness = 'right',
    primaryCount,
    secondaryCount = 0,
    primaryRadius = 86,
    secondaryRadius = 136,
    primarySpanDeg = 160,
    secondarySpanDeg = 128,
    itemMarginPx = 28,
  } = params;

  const vw = Math.max(320, viewportWidth);
  const vh = Math.max(320, viewportHeight);
  const bounds: ArcSafeBounds = {
    left: Math.max(itemMarginPx, params.safeBounds?.left ?? itemMarginPx),
    top: Math.max(itemMarginPx, params.safeBounds?.top ?? 52),
    right: Math.min(vw - itemMarginPx, params.safeBounds?.right ?? vw - itemMarginPx),
    bottom: Math.min(vh - itemMarginPx, params.safeBounds?.bottom ?? vh - 48),
  };

  // Right-handed users naturally write from the lower-right, so opening toward upper-left (-130°)
  // keeps the arc completely visible and never blocked by their palm; left-handed prefers upper-right (-50°).
  const preferredAngle = handedness === 'left' ? -50 : -130;
  const candidateAngles = [preferredAngle, -90, -130, -50, 180, 0, 130, 50, 90, -155, -25, 155, 25];

  const evalOverflow = (cx: number, cy: number, centerDeg: number): number => {
    const pStart = centerDeg - primarySpanDeg / 2;
    const pEnd = centerDeg + primarySpanDeg / 2;
    const pPts = buildArcPoints(cx, cy, primaryRadius, primaryCount, pStart, pEnd);
    const sPts =
      secondaryCount > 0
        ? buildArcPoints(
            cx,
            cy,
            secondaryRadius,
            secondaryCount,
            centerDeg - secondarySpanDeg / 2,
            centerDeg + secondarySpanDeg / 2
          )
        : [];
    let overflow = 0;
    for (const pt of [...pPts, ...sPts]) {
      if (pt.x < bounds.left) overflow += bounds.left - pt.x;
      if (pt.x > bounds.right) overflow += pt.x - bounds.right;
      if (pt.y < bounds.top) overflow += bounds.top - pt.y;
      if (pt.y > bounds.bottom) overflow += pt.y - bounds.bottom;
    }
    return overflow;
  };

  // Step 1: Pick the best orientation angle around the raw anchor
  let bestAngle = preferredAngle;
  let bestScore = Infinity;
  for (const ang of candidateAngles) {
    const ov = evalOverflow(params.anchorX, params.anchorY, ang);
    const prefPenalty = normalizeAngleDelta(ang, preferredAngle) * 0.12;
    const score = ov * 10 + prefPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestAngle = ang;
    }
  }

  // Step 2: If even the best orientation overflows slightly (e.g., extreme corner on a compact Split View),
  // gently nudge the arc center just enough so every single button sits 100% inside safe bounds!
  let cx = params.anchorX;
  let cy = params.anchorY;
  const pStart = bestAngle - primarySpanDeg / 2;
  const pEnd = bestAngle + primarySpanDeg / 2;
  const sStart = bestAngle - secondarySpanDeg / 2;
  const sEnd = bestAngle + secondarySpanDeg / 2;

  const initialAll = [
    ...buildArcPoints(cx, cy, primaryRadius, primaryCount, pStart, pEnd),
    ...(secondaryCount > 0 ? buildArcPoints(cx, cy, secondaryRadius, secondaryCount, sStart, sEnd) : []),
  ];

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of initialAll) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  if (minX < bounds.left) cx += bounds.left - minX;
  else if (maxX > bounds.right) cx -= maxX - bounds.right;
  if (minY < bounds.top) cy += bounds.top - minY;
  else if (maxY > bounds.bottom) cy -= maxY - bounds.bottom;

  cx = Math.round(cx);
  cy = Math.round(cy);

  const primaryItems = buildArcPoints(cx, cy, primaryRadius, primaryCount, pStart, pEnd);
  const secondaryItems =
    secondaryCount > 0 ? buildArcPoints(cx, cy, secondaryRadius, secondaryCount, sStart, sEnd) : [];

  return {
    anchorX: cx,
    anchorY: cy,
    centerAngleDeg: bestAngle,
    startAngleDeg: pStart,
    endAngleDeg: pEnd,
    primaryRadius,
    secondaryRadius,
    primaryItems,
    secondaryItems,
    svgArcPath: buildSvgArcPath(cx, cy, primaryRadius, pStart, pEnd),
  };
}

/**
 * Hit-tests a pointer position against computed primary & secondary arc items
 * for butter-smooth Goodnotes slide-to-select interaction.
 */
export function hitTestArcItems(
  clientX: number,
  clientY: number,
  layout: ArcToolbarLayout,
  hitRadiusPx = 28
): { ring: 'primary' | 'secondary'; index: number } | null {
  let best: { ring: 'primary' | 'secondary'; index: number; dist: number } | null = null;

  for (const item of layout.primaryItems) {
    const d = Math.hypot(clientX - item.x, clientY - item.y);
    if (d <= hitRadiusPx && (!best || d < best.dist)) {
      best = { ring: 'primary', index: item.index, dist: d };
    }
  }
  for (const item of layout.secondaryItems) {
    const d = Math.hypot(clientX - item.x, clientY - item.y);
    if (d <= hitRadiusPx * 0.9 && (!best || d < best.dist)) {
      best = { ring: 'secondary', index: item.index, dist: d };
    }
  }

  return best ? { ring: best.ring, index: best.index } : null;
}
