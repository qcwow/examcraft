import type { KpGraphCommunity, KpGraphEdge, KpGraphNode } from '../../../shared/types';

export interface OrganicPositionedNode {
  node: KpGraphNode;
  community: KpGraphCommunity;
  x: number;
  y: number;
  radius: number;
  isBridge: boolean;
}

export interface OrganicCommunityHull {
  community: KpGraphCommunity;
  cx: number;
  cy: number;
  /** Ordered smooth polygon points in world space (ready for Catmull-Rom / quadratic spline fill) */
  hullPoints: Array<{ x: number; y: number }>;
  /** Anchor point for the `#0 聚类名称` badge positioned outside overlapping core labels */
  labelPos: { x: number; y: number };
  radius: number;
}

export interface OrganicLayoutResult {
  nodes: OrganicPositionedNode[];
  nodeById: Map<string, OrganicPositionedNode>;
  hulls: OrganicCommunityHull[];
  hullById: Map<string, OrganicCommunityHull>;
  bounds: { minX: number; maxX: number; minY: number; maxY: number; width: number; height: number };
}

/** Deterministic PRNG (Mulberry32) so layout is 100% reproducible across refreshes (0px drift!) */
function createSeededRng(seedStr: string): () => number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Compute VOSviewer-style continuous node radius from normalized importanceWeight (0..1).
 * Keeps clear visual hierarchy between core hubs and peripheral nodes while avoiding giant outliers.
 */
export function computeVosNodeRadius(node: KpGraphNode, sizeScale = 1): number {
  const imp = Math.max(0, Math.min(1, node.importanceWeight ?? (node.isMustExam ? 0.72 : node.isHighFreq ? 0.48 : 0.25)));
  const base = 7.5 + Math.pow(imp, 0.85) * 14.5; // 7.5px .. 22px
  return Math.round(base * Math.max(0.55, Math.min(1.9, sizeScale)) * 10) / 10;
}

interface QuadNode {
  cx: number;
  cy: number;
  halfSize: number;
  mass: number;
  comX: number;
  comY: number;
  bodyIdx: number; // -1 if empty or subdivided
  children: Array<QuadNode | null> | null;
}

function createQuad(cx: number, cy: number, halfSize: number): QuadNode {
  return { cx, cy, halfSize, mass: 0, comX: 0, comY: 0, bodyIdx: -1, children: null };
}

function insertQuad(q: QuadNode, idx: number, x: number, y: number, mass: number, depth = 0): void {
  if (q.mass === 0) {
    q.mass = mass;
    q.comX = x;
    q.comY = y;
    q.bodyIdx = idx;
    return;
  }
  if (depth >= 12 || q.halfSize < 1) {
    const newMass = q.mass + mass;
    q.comX = (q.comX * q.mass + x * mass) / newMass;
    q.comY = (q.comY * q.mass + y * mass) / newMass;
    q.mass = newMass;
    return;
  }

  if (!q.children) {
    q.children = [null, null, null, null];
    if (q.bodyIdx !== -1) {
      const prevIdx = q.bodyIdx;
      const prevX = q.comX;
      const prevY = q.comY;
      const prevMass = q.mass;
      q.bodyIdx = -1;
      insertIntoChild(q, prevIdx, prevX, prevY, prevMass, depth + 1);
    }
  }

  const newMass = q.mass + mass;
  q.comX = (q.comX * q.mass + x * mass) / newMass;
  q.comY = (q.comY * q.mass + y * mass) / newMass;
  q.mass = newMass;
  insertIntoChild(q, idx, x, y, mass, depth + 1);
}

function insertIntoChild(q: QuadNode, idx: number, x: number, y: number, mass: number, depth: number): void {
  const east = x >= q.cx ? 1 : 0;
  const south = y >= q.cy ? 2 : 0;
  const qi = east + south;
  const hs = q.halfSize * 0.5;
  if (!q.children![qi]) {
    q.children![qi] = createQuad(q.cx + (east ? hs : -hs), q.cy + (south ? hs : -hs), hs);
  }
  insertQuad(q.children![qi]!, idx, x, y, mass, depth);
}

function applyBarnesHutRepulsion(
  q: QuadNode,
  idx: number,
  x: number,
  y: number,
  myMass: number,
  repulsionK: number,
  theta: number,
  outForce: { fx: number; fy: number }
): void {
  if (q.mass === 0 || q.bodyIdx === idx) return;
  const dx = x - q.comX;
  const dy = y - q.comY;
  const distSq = dx * dx + dy * dy + 25;
  const dist = Math.sqrt(distSq);

  if (!q.children || (q.halfSize * 2) / dist < theta) {
    const f = (repulsionK * myMass * q.mass) / distSq;
    outForce.fx += (dx / dist) * f;
    outForce.fy += (dy / dist) * f;
    return;
  }

  for (let i = 0; i < 4; i++) {
    if (q.children[i]) {
      applyBarnesHutRepulsion(q.children[i]!, idx, x, y, myMass, repulsionK, theta, outForce);
    }
  }
}

/**
 * Deterministic Seeded VOS Mapping / ForceAtlas2 Organic Layout Engine.
 * - Produces an authentic, irregular, organic VOSviewer-style weighted network layout
 *   (NO chapter grids, NO fixed circular discs, NO fake chapter hubs!).
 * - Uses Barnes-Hut QuadTree acceleration for N > 220 so 500..1,000 nodes finish in <180ms.
 * - Supports incremental placement when a few new KPs are added to an existing saved layout.
 * - Computes CiteSpace-style smooth organic convex/inflated community hulls.
 */
export function computeOrganicNetworkLayout(
  nodes: KpGraphNode[],
  edges: KpGraphEdge[],
  communities: KpGraphCommunity[],
  communityByNodeId: Map<string, KpGraphCommunity>,
  bridgeNodeIds: Set<string>,
  options?: {
    courseId?: string;
    nodeSizeScale?: number;
    clusterSpacing?: number;
    minEdgeStrength?: number;
    customPositions?: Record<string, { x: number; y: number }>;
  }
): OrganicLayoutResult {
  const nodeSizeScale = options?.nodeSizeScale ?? 1;
  const clusterSpacing = Math.max(0.65, Math.min(2.0, options?.clusterSpacing ?? 1.0));
  const minEdgeStrength = options?.minEdgeStrength ?? 0;
  const customPos = options?.customPositions || {};

  if (nodes.length === 0) {
    return {
      nodes: [],
      nodeById: new Map(),
      hulls: [],
      hullById: new Map(),
      bounds: { minX: -200, maxX: 200, minY: -150, maxY: 150, width: 400, height: 300 },
    };
  }

  const sortedNodes = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const n = sortedNodes.length;
  const idxById = new Map<string, number>();
  sortedNodes.forEach((node, i) => idxById.set(node.id, i));

  const seedKey = `${options?.courseId || 'course'}:${sortedNodes.map((x) => x.id).join(',')}`;
  const rng = createSeededRng(seedKey);

  const radii = new Float64Array(n);
  const masses = new Float64Array(n);
  const commIdxOf = new Int32Array(n);
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  const pinned = new Uint8Array(n);

  const commIndexMap = new Map<string, number>();
  communities.forEach((c, idx) => commIndexMap.set(c.communityId, idx));
  const kCount = Math.max(1, communities.length);

  // 1. Seed organic community anchors using irregular Vogel spiral (NOT a rigid grid or perfect ring!)
  const commAnchorX = new Float64Array(kCount);
  const commAnchorY = new Float64Array(kCount);
  const baseSpread = Math.max(190, Math.sqrt(n) * 62) * clusterSpacing;
  const GOLDEN_ANGLE = 2.399963229728653;

  for (let c = 0; c < kCount; c++) {
    const rFactor = kCount === 1 ? 0 : Math.sqrt((c + 0.65) / kCount);
    const angle = c * GOLDEN_ANGLE + (rng() - 0.5) * 0.45;
    const aspectStretchX = 1.28; // Horizontal landscape aspect like VOSviewer!
    const aspectStretchY = 0.88;
    commAnchorX[c] = Math.cos(angle) * baseSpread * rFactor * aspectStretchX + (rng() - 0.5) * 48;
    commAnchorY[c] = Math.sin(angle) * baseSpread * rFactor * aspectStretchY + (rng() - 0.5) * 42;
  }

  // Build weighted edge list for force simulation
  interface SimEdge {
    u: number;
    v: number;
    w: number;
    sameComm: boolean;
  }
  const simEdges: SimEdge[] = [];
  const deg = new Float64Array(n);

  for (const e of edges) {
    if (e.strength < minEdgeStrength) continue;
    const u = idxById.get(e.sourceKpId);
    const v = idxById.get(e.targetKpId);
    if (u === undefined || v === undefined || u === v) continue;
    const cu = communityByNodeId.get(sortedNodes[u].id)?.communityId;
    const cv = communityByNodeId.get(sortedNodes[v].id)?.communityId;
    const w = Math.max(0.1, e.strength);
    simEdges.push({ u, v, w, sameComm: Boolean(cu && cu === cv) });
    deg[u] += w;
    deg[v] += w;
  }

  // Initialize node positions around their community anchor (or incremental custom positions!)
  let pinnedCount = 0;
  for (let i = 0; i < n; i++) {
    const node = sortedNodes[i];
    const comm = communityByNodeId.get(node.id) || communities[0];
    const cIdx = commIndexMap.get(comm.communityId) ?? 0;
    commIdxOf[i] = cIdx;
    radii[i] = computeVosNodeRadius(node, nodeSizeScale);
    masses[i] = 1 + Math.min(3.2, (node.importanceWeight ?? 0.3) * 2.2 + deg[i] * 0.25);

    const saved = customPos[node.id];
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      px[i] = saved.x;
      py[i] = saved.y;
      pinned[i] = 1;
      pinnedCount += 1;
    } else {
      // Core nodes start closer to anchor, peripheral nodes fan out naturally
      const jitterScale = (55 + Math.sqrt(Math.max(1, comm.totalKps)) * 28) * (1.25 - (node.importanceWeight ?? 0.3) * 0.65);
      const a = rng() * Math.PI * 2;
      const dist = Math.sqrt(rng()) * jitterScale;
      px[i] = commAnchorX[cIdx] + Math.cos(a) * dist * 1.15;
      py[i] = commAnchorY[cIdx] + Math.sin(a) * dist * 0.92;
    }
  }

  // 2. Run ForceAtlas2 / VOS similarity-attraction + LinLog repulsion simulation
  // Adapt iteration budget smoothly so 50..1,000 nodes all stay snappy (<180ms even at 1,000 nodes!)
  const iterations = pinnedCount === n ? 0 : n <= 80 ? 115 : n <= 250 ? 90 : n <= 600 ? 60 : 42;
  const useBarnesHut = n > 220;

  const fx = new Float64Array(n);
  const fy = new Float64Array(n);
  const prevFx = new Float64Array(n);
  const prevFy = new Float64Array(n);

  const repulsionK = (1850 + Math.sqrt(n) * 320) * clusterSpacing * clusterSpacing;
  const attractionK = 0.042 / Math.pow(clusterSpacing, 0.4);
  const commGravityK = 0.022 / Math.pow(clusterSpacing, 0.35);
  const globalGravityK = 0.008;

  const cSumX = new Float64Array(kCount);
  const cSumY = new Float64Array(kCount);
  const cCnt = new Float64Array(kCount);

  for (let iter = 0; iter < iterations; iter++) {
    const cooling = 1 - iter / (iterations + 8);
    const maxStep = Math.max(4, 38 * cooling);
    fx.fill(0);
    fy.fill(0);

    // Track live community centroids for gentle cohesion
    cSumX.fill(0);
    cSumY.fill(0);
    cCnt.fill(0);
    for (let i = 0; i < n; i++) {
      const c = commIdxOf[i];
      cSumX[c] += px[i];
      cSumY[c] += py[i];
      cCnt[c] += 1;
    }

    // A. Repulsion (exact for N <= 220, Barnes-Hut QuadTree for N > 220)
    if (!useBarnesHut) {
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          const dx = px[i] - px[j];
          const dy = py[i] - py[j];
          const distSq = dx * dx + dy * dy + 28;
          const dist = Math.sqrt(distSq);
          // Slightly stronger repulsion between different communities creates clean VOSviewer separation!
          const interBoost = commIdxOf[i] === commIdxOf[j] ? 0.85 : 1.28;
          const f = (repulsionK * interBoost * masses[i] * masses[j]) / distSq;
          const ux = (dx / dist) * f;
          const uy = (dy / dist) * f;
          fx[i] += ux;
          fy[i] += uy;
          fx[j] -= ux;
          fy[j] -= uy;
        }
      }
    } else {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < n; i++) {
        if (px[i] < minX) minX = px[i];
        if (px[i] > maxX) maxX = px[i];
        if (py[i] < minY) minY = py[i];
        if (py[i] > maxY) maxY = py[i];
      }
      const half = Math.max(maxX - minX, maxY - minY, 200) * 0.55 + 40;
      const root = createQuad((minX + maxX) * 0.5, (minY + maxY) * 0.5, half);
      for (let i = 0; i < n; i++) insertQuad(root, i, px[i], py[i], masses[i]);
      const out = { fx: 0, fy: 0 };
      for (let i = 0; i < n; i++) {
        out.fx = 0;
        out.fy = 0;
        applyBarnesHutRepulsion(root, i, px[i], py[i], masses[i], repulsionK, 0.72, out);
        fx[i] += out.fx;
        fy[i] += out.fy;
      }
    }

    // B. Weighted edge attraction (stronger edges pull closer; cross-cluster edges act as soft organic bridges)
    for (let eIdx = 0; eIdx < simEdges.length; eIdx++) {
      const e = simEdges[eIdx];
      const dx = px[e.v] - px[e.u];
      const dy = py[e.v] - py[e.u];
      const dist = Math.hypot(dx, dy) + 1e-3;
      const idealLen = e.sameComm ? 58 * clusterSpacing : 155 * clusterSpacing;
      const weightPow = Math.pow(e.w, 1.2);
      const pull = attractionK * weightPow * (e.sameComm ? 1.35 : 0.45) * (dist - idealLen * 0.35);
      const ux = (dx / dist) * pull;
      const uy = (dy / dist) * pull;
      fx[e.u] += ux;
      fy[e.u] += uy;
      fx[e.v] -= ux;
      fy[e.v] -= uy;
    }

    // C. Gentle community cohesion + central gravity (landscape bias keeps width wider than height like VOSviewer!)
    for (let i = 0; i < n; i++) {
      const c = commIdxOf[i];
      if (cCnt[c] > 1) {
        const cx = cSumX[c] / cCnt[c];
        const cy = cSumY[c] / cCnt[c];
        const isBridge = bridgeNodeIds.has(sortedNodes[i].id);
        const cohesion = isBridge ? commGravityK * 0.35 : commGravityK;
        fx[i] += (cx - px[i]) * cohesion;
        fy[i] += (cy - py[i]) * cohesion;
      }
      fx[i] += -px[i] * globalGravityK * 0.75;
      fy[i] += -py[i] * globalGravityK * 1.18;
    }

    // D. ForceAtlas2-style adaptive step damping (zero oscillation)
    for (let i = 0; i < n; i++) {
      if (pinned[i]) continue;
      const swing = Math.hypot(fx[i] - prevFx[i], fy[i] - prevFy[i]);
      const traction = Math.hypot(fx[i] + prevFx[i], fy[i] + prevFy[i]) * 0.5;
      const localSpeed = Math.min(1.0, (traction + 1) / (swing + 1.5));
      const mag = Math.hypot(fx[i], fy[i]);
      if (mag > 1e-4) {
        const step = Math.min(maxStep, mag * 0.35 * localSpeed);
        px[i] += (fx[i] / mag) * step;
        py[i] += (fy[i] / mag) * step;
      }
      prevFx[i] = fx[i];
      prevFy[i] = fy[i];
    }
  }

  // 3. Fast spatial-grid overlap-avoidance pass so nodes & core labels never stack on top of each other
  const cellSize = 68;
  const grid = new Map<string, number[]>();
  const overlapPasses = n <= 300 ? 6 : 3;

  for (let pass = 0; pass < overlapPasses; pass++) {
    grid.clear();
    for (let i = 0; i < n; i++) {
      const gx = Math.floor(px[i] / cellSize);
      const gy = Math.floor(py[i] / cellSize);
      const key = `${gx},${gy}`;
      const bucket = grid.get(key);
      if (bucket) bucket.push(i);
      else grid.set(key, [i]);
    }
    for (let i = 0; i < n; i++) {
      const gx = Math.floor(px[i] / cellSize);
      const gy = Math.floor(py[i] / cellSize);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          const bucket = grid.get(`${gx + ox},${gy + oy}`);
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue;
            const dx = px[j] - px[i];
            const dy = py[j] - py[i];
            const dist = Math.hypot(dx, dy) || 0.01;
            // Slightly larger horizontal padding for Chinese node labels
            const minDist = radii[i] + radii[j] + (n <= 120 ? 28 : 16);
            if (dist < minDist) {
              const push = (minDist - dist) * 0.45;
              const ux = dx / dist;
              const uy = dy / dist;
              if (!pinned[i]) {
                px[i] -= ux * push;
                py[i] -= uy * push;
              }
              if (!pinned[j]) {
                px[j] += ux * push;
                py[j] += uy * push;
              }
            }
          }
        }
      }
    }
  }

  // 4. Center the layout cleanly around (0, 0) unless user manually dragged custom positions
  if (pinnedCount === 0) {
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < n; i++) {
      sx += px[i];
      sy += py[i];
    }
    const avgX = sx / n;
    const avgY = sy / n;
    for (let i = 0; i < n; i++) {
      px[i] = Math.round((px[i] - avgX) * 10) / 10;
      py[i] = Math.round((py[i] - avgY) * 10) / 10;
    }
  }

  // 5. Build positioned nodes & CiteSpace smooth organic hulls
  const positionedNodes: OrganicPositionedNode[] = [];
  const nodeById = new Map<string, OrganicPositionedNode>();
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < n; i++) {
    const node = sortedNodes[i];
    const community = communityByNodeId.get(node.id) || communities[0];
    const r = radii[i];
    const pn: OrganicPositionedNode = {
      node,
      community,
      x: px[i],
      y: py[i],
      radius: r,
      isBridge: bridgeNodeIds.has(node.id),
    };
    positionedNodes.push(pn);
    nodeById.set(node.id, pn);
    minX = Math.min(minX, pn.x - r - 60);
    maxX = Math.max(maxX, pn.x + r + 60);
    minY = Math.min(minY, pn.y - r - 50);
    maxY = Math.max(maxY, pn.y + r + 50);
  }

  const hulls: OrganicCommunityHull[] = [];
  const hullById = new Map<string, OrganicCommunityHull>();

  for (const comm of communities) {
    const members = comm.memberKpIds.map((id) => nodeById.get(id)).filter((x): x is OrganicPositionedNode => Boolean(x));
    if (members.length === 0) continue;
    const hull = computeSmoothCommunityHull(comm, members);
    hulls.push(hull);
    hullById.set(comm.communityId, hull);
    for (const pt of hull.hullPoints) {
      minX = Math.min(minX, pt.x - 24);
      maxX = Math.max(maxX, pt.x + 24);
      minY = Math.min(minY, pt.y - 24);
      maxY = Math.max(maxY, pt.y + 24);
    }
  }

  return {
    nodes: positionedNodes,
    nodeById,
    hulls,
    hullById,
    bounds: {
      minX,
      maxX,
      minY,
      maxY,
      width: Math.max(300, maxX - minX),
      height: Math.max(240, maxY - minY),
    },
  };
}

/**
 * Computes a smooth CiteSpace-style organic envelope (inflated convex hull with rounded corner padding)
 * around each community's nodes — NEVER a rigid rectangle or uniform circle!
 */
export function computeSmoothCommunityHull(
  community: KpGraphCommunity,
  members: OrganicPositionedNode[]
): OrganicCommunityHull {
  let sx = 0;
  let sy = 0;
  for (const m of members) {
    sx += m.x;
    sy += m.y;
  }
  const cx = sx / members.length;
  const cy = sy / members.length;

  let maxR = 44;
  for (const m of members) {
    maxR = Math.max(maxR, Math.hypot(m.x - cx, m.y - cy) + m.radius + 32);
  }

  // Generate padded perimeter sample points around every member node (8-point ring per node)
  // Taking the convex hull of these padded rings yields a natural smooth CiteSpace contour
  // even for 1-node, 2-node, or collinear clusters!
  const samples: Array<{ x: number; y: number }> = [];
  const ringSteps = 8;
  for (const m of members) {
    const pad = m.radius + 30;
    for (let s = 0; s < ringSteps; s++) {
      const ang = (s / ringSteps) * Math.PI * 2;
      samples.push({
        x: m.x + Math.cos(ang) * pad,
        y: m.y + Math.sin(ang) * pad,
      });
    }
  }

  const hullPoints = computeConvexHull(samples);

  // Place the `#0 聚类名称` badge near the topmost edge of the hull so it frames the cluster cleanly
  let topPt = hullPoints[0] || { x: cx, y: cy - maxR };
  for (const pt of hullPoints) {
    if (pt.y < topPt.y) topPt = pt;
  }
  const labelPos = {
    x: cx * 0.6 + topPt.x * 0.4,
    y: topPt.y - 12,
  };

  return {
    community,
    cx,
    cy,
    hullPoints,
    labelPos,
    radius: maxR,
  };
}

/** Andrew's Monotone Chain O(M log M) convex hull */
function computeConvexHull(points: Array<{ x: number; y: number }>): Array<{ x: number; y: number }> {
  if (points.length <= 3) return points;
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);

  const cross = (o: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower: Array<{ x: number; y: number }> = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: Array<{ x: number; y: number }> = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

export function computeFitViewportOrganic(
  bounds: OrganicLayoutResult['bounds'],
  canvasWidth: number,
  canvasHeight: number
): { x: number; y: number; scale: number } {
  const pad = 48;
  const availW = Math.max(120, canvasWidth - pad * 2);
  const availH = Math.max(120, canvasHeight - pad * 2);
  const scale = Math.max(0.22, Math.min(1.35, Math.min(availW / bounds.width, availH / bounds.height)));
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cy = (bounds.minY + bounds.maxY) / 2;
  return {
    x: canvasWidth / 2 - cx * scale,
    y: canvasHeight / 2 - cy * scale,
    scale,
  };
}

export function computeFocusRectViewport(
  targetBounds: { minX: number; maxX: number; minY: number; maxY: number },
  canvasWidth: number,
  canvasHeight: number,
  maxScale = 1.55
): { x: number; y: number; scale: number } {
  const pad = 76;
  const w = Math.max(160, targetBounds.maxX - targetBounds.minX);
  const h = Math.max(140, targetBounds.maxY - targetBounds.minY);
  const scale = Math.max(0.35, Math.min(maxScale, Math.min((canvasWidth - pad * 2) / w, (canvasHeight - pad * 2) / h)));
  const cx = (targetBounds.minX + targetBounds.maxX) / 2;
  const cy = (targetBounds.minY + targetBounds.maxY) / 2;
  return {
    x: canvasWidth / 2 - cx * scale,
    y: canvasHeight / 2 - cy * scale,
    scale,
  };
}
