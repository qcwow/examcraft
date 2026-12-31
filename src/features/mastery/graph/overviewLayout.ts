import type { KpGraphCommunity, KpGraphEdge, KpGraphNode } from '../../../shared/types';
import { computeVosNodeRadius, type OrganicPositionedNode } from './organicLayout';

export interface OverviewMiniDot {
  dx: number;
  dy: number;
  status: 'mastered' | 'learned' | 'unlearned' | 'weak';
}

export interface OverviewClusterNode {
  community: KpGraphCommunity;
  x: number;
  y: number;
  radius: number;
  /** Subtle organic wobble seed (6 radial lobes) for soft spatial island silhouette */
  lobePhases: number[];
  miniDots: OverviewMiniDot[];
  totalKps: number;
  litKps: number;
  masteredKps: number;
  needsReviewCount: number;
  weakCount: number;
}

export interface OverviewClusterEdge {
  id: string;
  sourceCommunityId: string;
  targetCommunityId: string;
  edgeCount: number;
  totalStrength: number;
  avgStrength: number;
  hasPrerequisite: boolean;
}

export interface ClusterOverviewLayout {
  clusters: OverviewClusterNode[];
  clusterById: Map<string, OverviewClusterNode>;
  edges: OverviewClusterEdge[];
  bounds: { minX: number; maxX: number; minY: number; maxY: number; width: number; height: number };
}

export interface ExpandedClusterLayout {
  community: KpGraphCommunity;
  nodes: OrganicPositionedNode[];
  nodeById: Map<string, OrganicPositionedNode>;
  edges: KpGraphEdge[];
  envelopeRadiusX: number;
  envelopeRadiusY: number;
  bounds: { minX: number; maxX: number; minY: number; maxY: number; width: number; height: number };
}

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
 * Level 1 — Balanced, Aspect-Ratio-Aware Cluster Overview Layout.
 * - Distributes knowledge clusters evenly across the FULL canvas aspect ratio (wide landscape on
 *   desktop, stacked/balanced on tablet & mobile) so there is zero left-bias or wasted whitespace.
 * - Aggregates cross-cluster edges into at most one primary link per cluster pair to eliminate hairballs.
 * - Moderately scales cluster radii by KP count (`sqrt(totalKps)`).
 */
export function computeClusterOverviewLayout(
  communities: KpGraphCommunity[],
  allNodes: KpGraphNode[],
  allEdges: KpGraphEdge[],
  communityByNodeId: Map<string, KpGraphCommunity>,
  canvasWidth: number,
  canvasHeight: number
): ClusterOverviewLayout {
  if (communities.length === 0) {
    return {
      clusters: [],
      clusterById: new Map(),
      edges: [],
      bounds: { minX: -200, maxX: 200, minY: -140, maxY: 140, width: 400, height: 280 },
    };
  }

  const nodeMap = new Map(allNodes.map((n) => [n.id, n]));
  const k = communities.length;
  const aspect = Math.max(0.62, Math.min(2.35, canvasWidth / Math.max(260, canvasHeight)));
  const isCompactScreen = canvasWidth < 640;

  // Aggregate cross-cluster edges into clean pair-wise links
  const pairMap = new Map<
    string,
    { a: string; b: string; count: number; totalStrength: number; hasPrereq: boolean }
  >();
  for (const e of allEdges) {
    const ca = communityByNodeId.get(e.sourceKpId)?.communityId;
    const cb = communityByNodeId.get(e.targetKpId)?.communityId;
    if (!ca || !cb || ca === cb) continue;
    const [first, second] = ca < cb ? [ca, cb] : [cb, ca];
    const key = `${first}::${second}`;
    const cur = pairMap.get(key) || { a: first, b: second, count: 0, totalStrength: 0, hasPrereq: false };
    cur.count += 1;
    cur.totalStrength += e.strength;
    if (e.relationType === 'prerequisite' || e.relationType === 'followup') cur.hasPrereq = true;
    pairMap.set(key, cur);
  }

  // Keep only primary inter-cluster edges (avoid visual clutter: max 3 primary links per cluster)
  const sortedPairs = Array.from(pairMap.values()).sort(
    (x, y) => y.totalStrength - x.totalStrength || y.count - x.count
  );
  const degreeCap = new Map<string, number>();
  const primaryEdges: OverviewClusterEdge[] = [];
  const maxTotalEdges = Math.min(18, Math.max(k + 2, Math.round(k * 1.6)));

  for (const p of sortedPairs) {
    if (primaryEdges.length >= maxTotalEdges) break;
    const da = degreeCap.get(p.a) || 0;
    const db = degreeCap.get(p.b) || 0;
    if (da >= 3 && db >= 3) continue;
    degreeCap.set(p.a, da + 1);
    degreeCap.set(p.b, db + 1);
    primaryEdges.push({
      id: `ce:${p.a}:${p.b}`,
      sourceCommunityId: p.a,
      targetCommunityId: p.b,
      edgeCount: p.count,
      totalStrength: p.totalStrength,
      avgStrength: p.totalStrength / Math.max(1, p.count),
      hasPrerequisite: p.hasPrereq,
    });
  }

  // Compute proportional cluster radii adapted to container width (desktop, tablet, mobile)
  const avgKps = Math.max(1, allNodes.length / k);
  const isTablet = !isCompactScreen && canvasWidth < 900;
  const baseR = isCompactScreen
    ? 60
    : isTablet
      ? k <= 8
        ? 70
        : 64
      : k <= 6
        ? 92
        : k <= 10
          ? 84
          : 74;
  const radii = communities.map((c) => {
    const ratio = Math.sqrt(Math.max(1, c.totalKps) / avgKps);
    const factor = Math.max(0.84, Math.min(1.22, 0.78 + 0.24 * ratio));
    return Math.round(baseR * factor);
  });

  // Determine natural rows & columns matched to actual canvas aspect ratio so desktop fills full width!
  const cols =
    k === 1
      ? 1
      : isCompactScreen
        ? Math.min(2, k)
        : Math.max(2, Math.min(k, Math.ceil(Math.sqrt(k * aspect * 1.28))));
  const rows = Math.ceil(k / cols);

  const avgR = radii.reduce((s, r) => s + r, 0) / k;
  const gapX = avgR * (isCompactScreen ? 2.45 : isTablet ? 2.65 : 2.95);
  const gapY = avgR * (isCompactScreen ? 2.25 : isTablet ? 2.35 : 2.55);

  const rng = createSeededRng(`overview:${communities.map((c) => c.communityId).join(',')}`);
  const px = new Float64Array(k);
  const py = new Float64Array(k);

  // Staggered organic grid seed (hex-like offset eliminates rigid spreadsheet look while maximizing space!)
  for (let i = 0; i < k; i++) {
    const row = Math.floor(i / cols);
    const itemsInRow = row === rows - 1 ? k - row * cols : cols;
    const colInRow = i - row * cols;
    const stagger = rows > 1 && row % 2 === 1 && itemsInRow === cols ? gapX * 0.22 : 0;
    const rowCenterOffset = (itemsInRow - 1) * 0.5;
    const colCenterOffset = (rows - 1) * 0.5;
    px[i] = (colInRow - rowCenterOffset) * gapX + stagger + (rng() - 0.5) * 18;
    py[i] = (row - colCenterOffset) * gapY + (rng() - 0.5) * 16;
  }

  // Gentle force-relaxation: pull strongly connected clusters closer while strictly preventing overlap
  const idxByCommId = new Map<string, number>();
  communities.forEach((c, idx) => idxByCommId.set(c.communityId, idx));

  const targetHalfW = Math.max(220, ((cols - 1) * gapX) * 0.55 + avgR * 1.2);
  const targetHalfH = Math.max(160, ((rows - 1) * gapY) * 0.55 + avgR * 1.2);

  for (let iter = 0; iter < 42; iter++) {
    const fx = new Float64Array(k);
    const fy = new Float64Array(k);

    // 1. Soft edge attraction along primary inter-cluster edges
    for (const e of primaryEdges) {
      const u = idxByCommId.get(e.sourceCommunityId);
      const v = idxByCommId.get(e.targetCommunityId);
      if (u === undefined || v === undefined) continue;
      const dx = px[v] - px[u];
      const dy = py[v] - py[u];
      const dist = Math.hypot(dx, dy) || 1;
      const ideal = (radii[u] + radii[v]) * 1.48;
      if (dist > ideal) {
        const pull = (dist - ideal) * 0.018 * Math.min(2, 0.7 + e.avgStrength);
        fx[u] += (dx / dist) * pull;
        fy[u] += (dy / dist) * pull;
        fx[v] -= (dx / dist) * pull;
        fy[v] -= (dy / dist) * pull;
      }
    }

    // 2. Crisp non-overlapping repulsion between every pair of clusters
    for (let i = 0; i < k; i++) {
      for (let j = i + 1; j < k; j++) {
        const dx = px[j] - px[i];
        const dy = py[j] - py[i];
        const dist = Math.hypot(dx, dy) || 0.01;
        const minGap = radii[i] + radii[j] + (isCompactScreen ? 34 : 52);
        if (dist < minGap) {
          const push = (minGap - dist) * 0.42;
          const ux = dx / dist;
          const uy = dy / dist;
          fx[i] -= ux * push;
          fy[i] -= uy * push;
          fx[j] += ux * push;
          fy[j] += uy * push;
        }
      }
    }

    // 3. Soft aspect-ratio containment gravity so clusters fill canvas horizontally without drifting out
    for (let i = 0; i < k; i++) {
      if (Math.abs(px[i]) > targetHalfW) {
        fx[i] -= (px[i] - Math.sign(px[i]) * targetHalfW) * 0.08;
      }
      if (Math.abs(py[i]) > targetHalfH) {
        fy[i] -= (py[i] - Math.sign(py[i]) * targetHalfH) * 0.08;
      }
      // Subtle center gravity matching container aspect
      fx[i] -= px[i] * 0.008;
      fy[i] -= py[i] * (0.008 * Math.max(0.8, aspect * 0.78));
    }

    for (let i = 0; i < k; i++) {
      px[i] += Math.max(-24, Math.min(24, fx[i]));
      py[i] += Math.max(-24, Math.min(24, fy[i]));
    }
  }

  // Re-center exact bounding box around (0, 0)
  let bMinX = Infinity;
  let bMaxX = -Infinity;
  let bMinY = Infinity;
  let bMaxY = -Infinity;
  for (let i = 0; i < k; i++) {
    bMinX = Math.min(bMinX, px[i] - radii[i]);
    bMaxX = Math.max(bMaxX, px[i] + radii[i]);
    bMinY = Math.min(bMinY, py[i] - radii[i]);
    bMaxY = Math.max(bMaxY, py[i] + radii[i]);
  }
  const shiftX = (bMinX + bMaxX) * 0.5;
  const shiftY = (bMinY + bMaxY) * 0.5;

  const clusters: OverviewClusterNode[] = [];
  const clusterById = new Map<string, OverviewClusterNode>();
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  communities.forEach((comm, idx) => {
    const cx = Math.round((px[idx] - shiftX) * 10) / 10;
    const cy = Math.round((py[idx] - shiftY) * 10) / 10;
    const r = radii[idx];
    const members = comm.memberKpIds
      .map((id) => nodeMap.get(id))
      .filter((x): x is KpGraphNode => Boolean(x));

    const needsReviewCount = members.filter((m) => m.needsReview).length;

    // Subtle miniature constellation progress dots placed softly along the top & bottom arcs
    // (keeps the central title + progress text zone 100% spotless!)
    const dotLimit = Math.min(members.length, 10);
    const miniDots: OverviewMiniDot[] = [];
    for (let d = 0; d < dotLimit; d++) {
      const m = members[d];
      // Distribute dots across top arc (-145deg..-35deg) and bottom arc (35deg..145deg)
      const isTop = d % 2 === 0;
      const slot = Math.floor(d / 2);
      const countInArc = Math.ceil((isTop ? dotLimit : Math.max(1, dotLimit - 1)) / 2);
      const frac = countInArc <= 1 ? 0.5 : slot / (countInArc - 1);
      const deg = isTop ? -142 + frac * 104 : 38 + frac * 104;
      const ang = (deg * Math.PI) / 180;
      const dist = r * 0.78;
      const status: OverviewMiniDot['status'] =
        m.lightingStage === 'proficient' || m.lightingStage === 'basic_mastery'
          ? 'mastered'
          : m.isWeak
            ? 'weak'
            : m.isLit
              ? 'learned'
              : 'unlearned';
      miniDots.push({
        dx: Math.cos(ang) * dist,
        dy: Math.sin(ang) * dist,
        status,
      });
    }

    const lobePhases = Array.from({ length: 6 }, () => rng() * Math.PI * 2);

    const node: OverviewClusterNode = {
      community: comm,
      x: cx,
      y: cy,
      radius: r,
      lobePhases,
      miniDots,
      totalKps: comm.totalKps,
      litKps: comm.litKps,
      masteredKps: comm.masteredKps,
      needsReviewCount,
      weakCount: comm.weakCount,
    };
    clusters.push(node);
    clusterById.set(comm.communityId, node);

    minX = Math.min(minX, cx - r - 28);
    maxX = Math.max(maxX, cx + r + 28);
    minY = Math.min(minY, cy - r - 28);
    maxY = Math.max(maxY, cy + r + 28);
  });

  return {
    clusters,
    clusterById,
    edges: primaryEdges,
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
 * Level 2 — Spacious, Non-Overlapping Local Layout for a Focused Knowledge Cluster.
 * Automatically adjusts node spacing and aspect ratio to the actual viewport so every KP node
 * and its >=12px screen-space label are legible without clutter or overlap.
 */
export function computeExpandedClusterLayout(
  community: KpGraphCommunity,
  members: KpGraphNode[],
  allEdges: KpGraphEdge[],
  bridgeNodeIds: Set<string>,
  canvasWidth: number,
  canvasHeight: number
): ExpandedClusterLayout {
  const sorted = [...members].sort(
    (a, b) =>
      (b.isMustExam ? 1 : 0) - (a.isMustExam ? 1 : 0) ||
      (b.importanceWeight || 0) - (a.importanceWeight || 0) ||
      a.id.localeCompare(b.id)
  );
  const n = sorted.length;
  const memberSet = new Set(sorted.map((m) => m.id));
  const internalEdges = allEdges.filter(
    (e) => memberSet.has(e.sourceKpId) && memberSet.has(e.targetKpId)
  );

  if (n === 0) {
    return {
      community,
      nodes: [],
      nodeById: new Map(),
      edges: [],
      envelopeRadiusX: 160,
      envelopeRadiusY: 120,
      bounds: { minX: -180, maxX: 180, minY: -130, maxY: 130, width: 360, height: 260 },
    };
  }

  const aspect = Math.max(0.7, Math.min(2.1, canvasWidth / Math.max(280, canvasHeight)));
  const rng = createSeededRng(`cluster-detail:${community.communityId}:${sorted.map((x) => x.id).join(',')}`);
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  const radii = new Float64Array(n);
  const idxById = new Map<string, number>();

  const GOLDEN_ANGLE = 2.399963229728653;
  const spread = Math.max(95, Math.sqrt(n) * 74);

  for (let i = 0; i < n; i++) {
    idxById.set(sorted[i].id, i);
    radii[i] = Math.max(10, Math.min(20, computeVosNodeRadius(sorted[i], 1.02)));
    if (n === 1) {
      px[i] = 0;
      py[i] = 0;
    } else {
      const rNorm = Math.sqrt((i + 0.5) / n);
      const ang = i * GOLDEN_ANGLE + (rng() - 0.5) * 0.25;
      px[i] = Math.cos(ang) * spread * rNorm * Math.sqrt(aspect);
      py[i] = Math.sin(ang) * spread * rNorm / Math.sqrt(Math.max(0.85, aspect * 0.72));
    }
  }

  // Force relaxation with generous horizontal spacing for Chinese labels!
  const iters = n <= 35 ? 75 : 55;
  for (let iter = 0; iter < iters; iter++) {
    const fx = new Float64Array(n);
    const fy = new Float64Array(n);

    // Edge attraction
    for (const e of internalEdges) {
      const u = idxById.get(e.sourceKpId);
      const v = idxById.get(e.targetKpId);
      if (u === undefined || v === undefined || u === v) continue;
      const dx = px[v] - px[u];
      const dy = py[v] - py[u];
      const dist = Math.hypot(dx, dy) || 1;
      const ideal = 128;
      const pull = (dist - ideal) * 0.025 * Math.max(0.4, e.strength);
      fx[u] += (dx / dist) * pull;
      fy[u] += (dy / dist) * pull;
      fx[v] -= (dx / dist) * pull;
      fy[v] -= (dy / dist) * pull;
    }

    // Elliptical repulsion (wider horizontal buffer so labels below nodes don't collide)
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = px[j] - px[i];
        const dy = py[j] - py[i];
        const minXGap = radii[i] + radii[j] + 108;
        const minYGap = radii[i] + radii[j] + 64;
        const nx = dx / minXGap;
        const ny = dy / minYGap;
        const normDist = Math.hypot(nx, ny) || 0.01;
        if (normDist < 1.0) {
          const push = (1.0 - normDist) * 0.45;
          fx[i] -= (nx / normDist) * minXGap * push;
          fy[i] -= (ny / normDist) * minYGap * push;
          fx[j] += (nx / normDist) * minXGap * push;
          fy[j] += (ny / normDist) * minYGap * push;
        }
      }
    }

    // Gentle centering gravity
    for (let i = 0; i < n; i++) {
      fx[i] -= px[i] * 0.012;
      fy[i] -= py[i] * (0.014 * Math.min(1.4, aspect * 0.85));
      px[i] += Math.max(-22, Math.min(22, fx[i]));
      py[i] += Math.max(-22, Math.min(22, fy[i]));
    }
  }

  // Exact bounding-box center at (0, 0)
  let rawMinX = Infinity;
  let rawMaxX = -Infinity;
  let rawMinY = Infinity;
  let rawMaxY = -Infinity;
  for (let i = 0; i < n; i++) {
    rawMinX = Math.min(rawMinX, px[i] - radii[i]);
    rawMaxX = Math.max(rawMaxX, px[i] + radii[i]);
    rawMinY = Math.min(rawMinY, py[i] - radii[i]);
    rawMaxY = Math.max(rawMaxY, py[i] + radii[i]);
  }
  const cx = (rawMinX + rawMaxX) * 0.5;
  const cy = (rawMinY + rawMaxY) * 0.5;

  const nodes: OrganicPositionedNode[] = [];
  const nodeById = new Map<string, OrganicPositionedNode>();
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < n; i++) {
    const x = Math.round((px[i] - cx) * 10) / 10;
    const y = Math.round((py[i] - cy) * 10) / 10;
    const r = radii[i];
    const pn: OrganicPositionedNode = {
      node: sorted[i],
      community,
      x,
      y,
      radius: r,
      isBridge: bridgeNodeIds.has(sorted[i].id),
    };
    nodes.push(pn);
    nodeById.set(sorted[i].id, pn);
    minX = Math.min(minX, x - r - 64);
    maxX = Math.max(maxX, x + r + 64);
    minY = Math.min(minY, y - r - 48);
    maxY = Math.max(maxY, y + r + 52);
  }

  const width = Math.max(320, maxX - minX);
  const height = Math.max(240, maxY - minY);

  return {
    community,
    nodes,
    nodeById,
    edges: internalEdges,
    envelopeRadiusX: width * 0.52,
    envelopeRadiusY: height * 0.52,
    bounds: { minX, maxX, minY, maxY, width, height },
  };
}
