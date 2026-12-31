import type {
  KpGraphCommunity,
  KpGraphEdge,
  KpGraphHeatMode,
  KpGraphNode,
  KpGraphVisualView,
  KpLightingStage,
  KpReviewPathStep,
} from '../../../shared/types';
import { formatNodeMapLabel } from './clusterNaming';
import { computeGaussianDensityField, sampleHeatColor, type DensityHeatmapField } from './densityHeatmap';
import type { OrganicCommunityHull, OrganicLayoutResult, OrganicPositionedNode } from './organicLayout';
import type {
  ClusterOverviewLayout,
  ExpandedClusterLayout,
  OverviewClusterNode,
} from './overviewLayout';

import type { GraphViewport } from './viewportManager';

export type { GraphViewport };

export interface GraphVisualSettings {
  nodeSizeScale: number;
  labelSizeScale: number;
  labelDensity: number;
  edgeOpacity: number;
  minEdgeStrength: number;
  resolution: number;
  clusterSpacing: number;
  showClusterHulls: boolean;
  showCrossClusterEdges: boolean;
  showUnlearned: boolean;
  showMustExamStars: boolean;
}

export const DEFAULT_GRAPH_SETTINGS: GraphVisualSettings = {
  nodeSizeScale: 1.0,
  labelSizeScale: 1.0,
  labelDensity: 1.0,
  edgeOpacity: 0.65,
  minEdgeStrength: 0.25,
  resolution: 1.05,
  clusterSpacing: 1.0,
  showClusterHulls: true,
  showCrossClusterEdges: true,
  showUnlearned: true,
  showMustExamStars: true,
};

/** Harmonious VOSviewer-inspired academic cluster palette (distinct, restrained saturation) */
export const CLUSTER_PALETTE = [
  { hex: '#2563eb', soft: 'rgba(37, 99, 235, 0.10)', border: 'rgba(37, 99, 235, 0.42)', lightFill: '#dbeafe', label: '蓝色' },
  { hex: '#059669', soft: 'rgba(5, 150, 105, 0.10)', border: 'rgba(5, 150, 105, 0.42)', lightFill: '#d1fae5', label: '绿色' },
  { hex: '#ea580c', soft: 'rgba(234, 88, 12, 0.10)', border: 'rgba(234, 88, 12, 0.42)', lightFill: '#ffedd5', label: '橙色' },
  { hex: '#7c3aed', soft: 'rgba(124, 58, 237, 0.10)', border: 'rgba(124, 58, 237, 0.42)', lightFill: '#ede9fe', label: '紫色' },
  { hex: '#e11d48', soft: 'rgba(225, 29, 72, 0.10)', border: 'rgba(225, 29, 72, 0.42)', lightFill: '#ffe4e6', label: '玫红' },
  { hex: '#0891b2', soft: 'rgba(8, 145, 178, 0.10)', border: 'rgba(8, 145, 178, 0.42)', lightFill: '#cffafe', label: '青色' },
  { hex: '#ca8a04', soft: 'rgba(202, 138, 4, 0.10)', border: 'rgba(202, 138, 4, 0.42)', lightFill: '#fef9c3', label: '琥珀' },
  { hex: '#4f46e5', soft: 'rgba(79, 70, 229, 0.10)', border: 'rgba(79, 70, 229, 0.42)', lightFill: '#e0e7ff', label: '靛蓝' },
];

/** Overlay Visualization (学习进度) personal stage palette */
export const STAGE_COLORS: Record<
  KpLightingStage,
  { fill: string; stroke: string; glow?: string; label: string }
> = {
  unlearned: { fill: '#e2e8f0', stroke: '#94a3b8', label: '未接触' },
  read: { fill: '#bae6fd', stroke: '#38bdf8', label: '已阅读' },
  skimmed: { fill: '#c7d2fe', stroke: '#818cf8', label: '已看刷' },
  practiced: { fill: '#06b6d4', stroke: '#0e7490', label: '已正式练习' },
  basic_mastery: { fill: '#22c55e', stroke: '#15803d', label: '基本掌握' },
  proficient: { fill: '#10b981', stroke: '#047857', glow: 'rgba(16, 185, 129, 0.42)', label: '熟练掌握' },
};

export interface TimelineNodeOverride {
  stage: KpLightingStage;
  masteryLevel: number;
  isLit: boolean;
}

export interface AcademicRenderState {
  layout: OrganicLayoutResult;
  edges: KpGraphEdge[];
  viewport: GraphViewport;
  width: number;
  height: number;
  theme: 'light' | 'dark' | 'eyecare';
  visualView: KpGraphVisualView;
  heatMode: KpGraphHeatMode;
  settings: GraphVisualSettings;
  visibleNodeIds: Set<string>;
  selectedNodeId: string | null;
  hoveredNodeId: string | null;
  focusedCommunityId: string | null;
  focusedNeighborhoodIds: Set<string> | null;
  reviewPath: KpReviewPathStep[];
  showReviewPath: boolean;
  timelineOverrides?: Map<string, TimelineNodeOverride> | null;
  pulseProgress: number;
  cachedHeatmap?: {
    canvas: HTMLCanvasElement;
    worldMinX: number;
    worldMinY: number;
    worldWidth: number;
    worldHeight: number;
  } | null;
}

export function getClusterColor(colorIndex: number) {
  return CLUSTER_PALETTE[((colorIndex % CLUSTER_PALETTE.length) + CLUSTER_PALETTE.length) % CLUSTER_PALETTE.length];
}

function renderDensityFieldToCanvas(
  field: DensityHeatmapField,
  heatMode: KpGraphHeatMode,
  theme: 'light' | 'dark' | 'eyecare'
): HTMLCanvasElement {
  const off = document.createElement('canvas');
  off.width = field.gridWidth;
  off.height = field.gridHeight;
  const ctx = off.getContext('2d');
  if (!ctx) return off;

  const img = ctx.createImageData(field.gridWidth, field.gridHeight);
  const data = img.data;
  const maxAlpha = theme === 'dark' ? 220 : 205;

  for (let i = 0; i < field.values.length; i++) {
    const p = field.presence[i];
    if (p <= 0.01) continue;
    const v = field.values[i];
    const [r, g, b] = sampleHeatColor(v, heatMode);
    const alpha = Math.round(Math.min(1, p * (0.28 + 0.72 * Math.pow(v, 0.55))) * maxAlpha);
    const o = i * 4;
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
    data[o + 3] = alpha;
  }

  ctx.putImageData(img, 0, 0);
  return off;
}

export function buildCachedHeatmap(
  layout: OrganicLayoutResult,
  visibleNodeIds: Set<string>,
  heatMode: KpGraphHeatMode,
  theme: 'light' | 'dark' | 'eyecare'
) {
  const activeNodes = layout.nodes.filter((pn) => visibleNodeIds.has(pn.node.id));
  const field = computeGaussianDensityField(activeNodes, layout.bounds, heatMode);
  const canvas = renderDensityFieldToCanvas(field, heatMode, theme);
  return {
    canvas,
    worldMinX: field.worldMinX,
    worldMinY: field.worldMinY,
    worldWidth: field.worldWidth,
    worldHeight: field.worldHeight,
  };
}

function getThemeColors(theme: 'light' | 'dark' | 'eyecare') {
  if (theme === 'dark') {
    return {
      bg: '#0b1220',
      dotGrid: 'rgba(148, 163, 184, 0.08)',
      text: '#f1f5f9',
      textMuted: '#94a3b8',
      halo: 'rgba(11, 18, 32, 0.92)',
      pillBg: 'rgba(15, 23, 42, 0.88)',
      pillBorder: 'rgba(148, 163, 184, 0.28)',
      unlitFill: 'rgba(30, 41, 59, 0.85)',
    };
  }
  if (theme === 'eyecare') {
    return {
      bg: '#fbf7ee',
      dotGrid: 'rgba(120, 113, 108, 0.10)',
      text: '#292524',
      textMuted: '#78716c',
      halo: 'rgba(251, 247, 238, 0.92)',
      pillBg: 'rgba(255, 251, 240, 0.92)',
      pillBorder: 'rgba(168, 162, 158, 0.4)',
      unlitFill: '#f5efe2',
    };
  }
  return {
    bg: '#f8fafc',
    dotGrid: 'rgba(148, 163, 184, 0.15)',
    text: '#0f172a',
    textMuted: '#64748b',
    halo: 'rgba(248, 250, 252, 0.92)',
    pillBg: 'rgba(255, 255, 255, 0.92)',
    pillBorder: 'rgba(148, 163, 184, 0.32)',
    unlitFill: '#ffffff',
  };
}

/** Draw a smooth closed organic curve through convex hull points (CiteSpace envelope style) */
function traceSmoothClosedHull(ctx: CanvasRenderingContext2D, pts: Array<{ x: number; y: number }>) {
  const len = pts.length;
  if (len < 3) return;
  const midX = (pts[len - 1].x + pts[0].x) / 2;
  const midY = (pts[len - 1].y + pts[0].y) / 2;
  ctx.beginPath();
  ctx.moveTo(midX, midY);
  for (let i = 0; i < len; i++) {
    const curr = pts[i];
    const next = pts[(i + 1) % len];
    const mx = (curr.x + next.x) / 2;
    const my = (curr.y + next.y) / 2;
    ctx.quadraticCurveTo(curr.x, curr.y, mx, my);
  }
  ctx.closePath();
}

function drawGoldStar(ctx: CanvasRenderingContext2D, cx: number, cy: number, outerR: number, innerR: number) {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = (i * Math.PI) / 5 - Math.PI / 2;
    const px = cx + Math.cos(angle) * r;
    const py = cy + Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fillStyle = '#f59e0b';
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
}

export type CanvasScaleTransform = number | { scaleX: number; scaleY: number };

function resolveScaleXY(dpr: CanvasScaleTransform): { sx: number; sy: number } {
  if (typeof dpr === 'number') {
    const v = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    return { sx: v, sy: v };
  }
  return {
    sx: Number.isFinite(dpr.scaleX) && dpr.scaleX > 0 ? dpr.scaleX : 1,
    sy: Number.isFinite(dpr.scaleY) && dpr.scaleY > 0 ? dpr.scaleY : 1,
  };
}

export function renderAcademicGraphCanvas(
  ctx: CanvasRenderingContext2D,
  state: AcademicRenderState,
  dpr: CanvasScaleTransform = window.devicePixelRatio || 1
): void {
  const { sx: dprX, sy: dprY } = resolveScaleXY(dpr);
  const {
    layout,
    edges,
    viewport,
    width,
    height,
    theme,
    visualView,
    settings,
    visibleNodeIds,
    selectedNodeId,
    hoveredNodeId,
    focusedCommunityId,
    focusedNeighborhoodIds,
    reviewPath,
    showReviewPath,
    timelineOverrides,
    pulseProgress,
    cachedHeatmap,
  } = state;

  const tc = getThemeColors(theme);
  ctx.save();
  ctx.setTransform(dprX, 0, 0, dprY, 0, 0);

  // 1. Clean academic canvas background + subtle spatial dot grid
  ctx.fillStyle = tc.bg;
  ctx.fillRect(0, 0, width, height);

  const gridStep = 44 * viewport.scale;
  if (gridStep >= 14 && visualView !== 'density') {
    ctx.fillStyle = tc.dotGrid;
    const ox = ((viewport.x % gridStep) + gridStep) % gridStep;
    const oy = ((viewport.y % gridStep) + gridStep) % gridStep;
    for (let gx = ox; gx < width; gx += gridStep) {
      for (let gy = oy; gy < height; gy += gridStep) {
        ctx.fillRect(gx, gy, 1.4, 1.4);
      }
    }
  }

  // Enter world-space transform
  ctx.translate(viewport.x, viewport.y);
  ctx.scale(viewport.scale, viewport.scale);

  // Active highlight neighborhood (hover OR select OR focused community)
  const activeId = hoveredNodeId || selectedNodeId;
  const directNeighbors = new Set<string>();
  if (activeId) {
    directNeighbors.add(activeId);
    for (const e of edges) {
      if (e.strength < settings.minEdgeStrength) continue;
      if (e.sourceKpId === activeId) directNeighbors.add(e.targetKpId);
      if (e.targetKpId === activeId) directNeighbors.add(e.sourceKpId);
    }
  }

  const isNodeHighlighted = (pn: OrganicPositionedNode): boolean => {
    if (focusedNeighborhoodIds && !focusedNeighborhoodIds.has(pn.node.id)) return false;
    if (focusedCommunityId && pn.community.communityId !== focusedCommunityId) {
      if (!activeId || !directNeighbors.has(pn.node.id)) return false;
    }
    if (activeId && !directNeighbors.has(pn.node.id)) return false;
    return true;
  };

  // 2. DENSITY VISUALIZATION (VOSviewer Continuous 2D Gaussian KDE Field)
  if (visualView === 'density' && cachedHeatmap) {
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      cachedHeatmap.canvas,
      cachedHeatmap.worldMinX,
      cachedHeatmap.worldMinY,
      cachedHeatmap.worldWidth,
      cachedHeatmap.worldHeight
    );
    ctx.restore();
  }

  // 3. CITESPACE ORGANIC CLUSTER HULLS (Smooth convex-hull spline envelopes — NEVER rectangles or fixed circles!)
  if (settings.showClusterHulls && visualView !== 'density') {
    for (const hull of layout.hulls) {
      const hasVisibleMember = hull.community.memberKpIds.some((id) => visibleNodeIds.has(id));
      if (!hasVisibleMember) continue;
      const pal = getClusterColor(hull.community.colorIndex);
      const isFocused = focusedCommunityId === hull.community.communityId;
      const dimmed = Boolean(
        (focusedCommunityId && !isFocused) ||
          (activeId && !hull.community.memberKpIds.some((id) => directNeighbors.has(id)))
      );

      ctx.save();
      ctx.globalAlpha = dimmed ? 0.22 : isFocused ? 0.95 : 0.78;
      traceSmoothClosedHull(ctx, hull.hullPoints);

      ctx.fillStyle = theme === 'dark' ? hexToRgba(pal.hex, isFocused ? 0.16 : 0.09) : hexToRgba(pal.hex, isFocused ? 0.14 : 0.075);
      ctx.fill();

      ctx.lineWidth = (isFocused ? 2.2 : 1.25) / Math.max(0.55, Math.min(1.3, viewport.scale));
      ctx.strokeStyle = hexToRgba(pal.hex, isFocused ? 0.72 : 0.34);
      if (!isFocused) ctx.setLineDash([7 / viewport.scale, 5 / viewport.scale]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }
  }

  // 4. VOSVIEWER CURVED WEIGHTED RELATIONSHIP EDGES (sparsified smoothly to prevent hairball clutter)
  if (visualView !== 'density' || activeId) {
    const baseEdgeOpacity = visualView === 'density' ? settings.edgeOpacity * 0.32 : settings.edgeOpacity;
    for (const e of edges) {
      if (e.strength < settings.minEdgeStrength) continue;
      if (!visibleNodeIds.has(e.sourceKpId) || !visibleNodeIds.has(e.targetKpId)) continue;
      const src = layout.nodeById.get(e.sourceKpId);
      const dst = layout.nodeById.get(e.targetKpId);
      if (!src || !dst) continue;

      const sameComm = src.community.communityId === dst.community.communityId;
      if (!sameComm && !settings.showCrossClusterEdges && !activeId) continue;

      const touchesActive = Boolean(activeId && (e.sourceKpId === activeId || e.targetKpId === activeId));
      const inFocusedComm = Boolean(
        focusedCommunityId && (src.community.communityId === focusedCommunityId || dst.community.communityId === focusedCommunityId)
      );
      const dimmed = Boolean(
        (activeId && !touchesActive) ||
          (focusedCommunityId && !inFocusedComm && !touchesActive) ||
          (focusedNeighborhoodIds && (!focusedNeighborhoodIds.has(e.sourceKpId) || !focusedNeighborhoodIds.has(e.targetKpId)))
      );

      // Hide ultra-weak background edges when zoomed far out on huge graphs
      if (!touchesActive && !dimmed && layout.nodes.length > 180 && viewport.scale < 0.5 && e.strength < 0.55) {
        continue;
      }

      const srcColor = getClusterColor(src.community.colorIndex).hex;
      const dstColor = getClusterColor(dst.community.colorIndex).hex;
      const dx = dst.x - src.x;
      const dy = dst.y - src.y;
      const dist = Math.hypot(dx, dy) || 1;
      // Gentle VOSviewer organic arc curvature (stronger for cross-cluster bridges!)
      const curveFactor = sameComm ? 0.11 : 0.19;
      const nx = -dy / dist;
      const ny = dx / dist;
      // Alternate arc sign deterministically by edge id hash so parallel/crossing edges separate naturally
      const sign = (e.id.charCodeAt(e.id.length - 1) & 1) === 0 ? 1 : -1;
      const ctrlX = (src.x + dst.x) * 0.5 + nx * dist * curveFactor * sign;
      const ctrlY = (src.y + dst.y) * 0.5 + ny * dist * curveFactor * sign;

      ctx.save();
      const weightAlpha = 0.18 + Math.pow(e.strength, 1.3) * 0.62;
      ctx.globalAlpha = dimmed ? 0.06 : touchesActive ? Math.min(0.95, weightAlpha + 0.32) : weightAlpha * baseEdgeOpacity;

      const lineW = (0.65 + Math.pow(e.strength, 1.4) * 2.5) * (touchesActive ? 1.35 : 1);
      ctx.lineWidth = lineW / Math.max(0.6, Math.min(1.3, viewport.scale));

      if (e.relationType === 'confusable') {
        ctx.strokeStyle = '#f43f5e';
        ctx.setLineDash([5 / viewport.scale, 4 / viewport.scale]);
      } else if (visualView === 'overlay' || visualView === 'timeline') {
        ctx.strokeStyle = theme === 'dark' ? '#64748b' : '#94a3b8';
      } else if (sameComm) {
        ctx.strokeStyle = srcColor;
      } else {
        const grad = ctx.createLinearGradient(src.x, src.y, dst.x, dst.y);
        grad.addColorStop(0, srcColor);
        grad.addColorStop(1, dstColor);
        ctx.strokeStyle = grad;
      }

      ctx.beginPath();
      ctx.moveTo(src.x, src.y);
      ctx.quadraticCurveTo(ctrlX, ctrlY, dst.x, dst.y);
      ctx.stroke();
      ctx.setLineDash([]);

      // Subtle directional arrowhead for verified prerequisite / followup edges
      if ((e.relationType === 'prerequisite' || e.relationType === 'followup') && (!dimmed || touchesActive)) {
        // Tangent at end of quadratic curve points from (ctrlX, ctrlY) -> (dst.x, dst.y)
        const tx = dst.x - ctrlX;
        const ty = dst.y - ctrlY;
        const tLen = Math.hypot(tx, ty) || 1;
        const ux = tx / tLen;
        const uy = ty / tLen;
        const tipX = dst.x - ux * (dst.radius + 3.5);
        const tipY = dst.y - uy * (dst.radius + 3.5);
        const arrowLen = (touchesActive ? 8.5 : 6.2) / Math.max(0.65, Math.min(1.25, viewport.scale));
        const wing = arrowLen * 0.52;

        ctx.beginPath();
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(tipX - ux * arrowLen - uy * wing, tipY - uy * arrowLen + ux * wing);
        ctx.lineTo(tipX - ux * arrowLen + uy * wing, tipY - uy * arrowLen - ux * wing);
        ctx.closePath();
        ctx.fillStyle = sameComm ? srcColor : dstColor;
        ctx.fill();
      }
      ctx.restore();
    }
  }

  // 5. RECOMMENDED REVIEW PATH OVERLAY (amber numbered arrows when path mode active)
  if (showReviewPath && reviewPath.length >= 2) {
    ctx.save();
    for (let i = 0; i < reviewPath.length - 1; i++) {
      const a = layout.nodeById.get(reviewPath[i].kpId);
      const b = layout.nodeById.get(reviewPath[i + 1].kpId);
      if (!a || !b) continue;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 2.6 / Math.max(0.6, viewport.scale);
      ctx.setLineDash([7 / viewport.scale, 4 / viewport.scale]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();
  }

  // 6. VOSVIEWER CIRCULAR KNOWLEDGE NODES (Dual-Channel Encoding in Network View, Progress Palette in Overlay/Timeline)
  const pathStepByKpId = new Map(reviewPath.map((s) => [s.kpId, s.step]));

  for (const pn of layout.nodes) {
    const n = pn.node;
    if (!visibleNodeIds.has(n.id)) continue;

    // Resolve effective lighting stage (live vs timeline historical replay)
    const tl = visualView === 'timeline' && timelineOverrides ? timelineOverrides.get(n.id) : null;
    const effStage: KpLightingStage = tl ? tl.stage : n.lightingStage;
    const effIsLit = tl ? tl.isLit : n.isLit;
    const effNeedsReview = visualView === 'timeline' ? false : n.needsReview;
    const effIsWeak = visualView === 'timeline' ? false : n.isWeak;

    if (!settings.showUnlearned && !effIsLit) continue;

    const highlighted = isNodeHighlighted(pn);
    const isSelected = n.id === selectedNodeId;
    const isHovered = n.id === hoveredNodeId;
    const pal = getClusterColor(pn.community.colorIndex);
    const r = pn.radius;

    ctx.save();
    ctx.globalAlpha = !highlighted ? 0.14 : visualView === 'density' ? (isSelected || isHovered ? 0.96 : 0.62) : 1;

    // Soft outer halo for proficient nodes (or selected/hovered glow)
    if (isSelected || isHovered) {
      ctx.beginPath();
      ctx.arc(pn.x, pn.y, r + 6.5, 0, Math.PI * 2);
      ctx.fillStyle = hexToRgba(visualView === 'overlay' || visualView === 'timeline' ? STAGE_COLORS[effStage].stroke : pal.hex, 0.24);
      ctx.fill();
    } else if (effStage === 'proficient' && visualView !== 'density') {
      ctx.beginPath();
      ctx.arc(pn.x, pn.y, r + 5.5, 0, Math.PI * 2);
      ctx.fillStyle = visualView === 'network' ? hexToRgba(pal.hex, 0.22) : 'rgba(16, 185, 129, 0.28)';
      ctx.fill();
    }

    // One-shot brief newly-lit pulse (1.2s)
    if (n.isNewlyLit && pulseProgress < 1 && visualView !== 'timeline') {
      const expand = r + 4 + pulseProgress * 16;
      ctx.beginPath();
      ctx.arc(pn.x, pn.y, expand, 0, Math.PI * 2);
      ctx.strokeStyle = hexToRgba(pal.hex, (1 - pulseProgress) * 0.75);
      ctx.lineWidth = 2.4;
      ctx.stroke();
    }

    // Draw main circle body
    ctx.beginPath();
    ctx.arc(pn.x, pn.y, r, 0, Math.PI * 2);

    if (visualView === 'density') {
      // Minimal crisp marker over continuous Gaussian KDE heatmap
      ctx.fillStyle = theme === 'dark' ? 'rgba(15, 23, 42, 0.72)' : 'rgba(255, 255, 255, 0.82)';
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = theme === 'dark' ? 'rgba(241, 245, 249, 0.75)' : 'rgba(15, 23, 42, 0.55)';
      ctx.stroke();
    } else if (visualView === 'overlay' || visualView === 'timeline') {
      // Overlay Visualization: color = personal learning status!
      const stMeta = STAGE_COLORS[effStage];
      if (effStage === 'unlearned') {
        ctx.fillStyle = tc.unlitFill;
        ctx.fill();
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = stMeta.stroke;
        ctx.stroke();
      } else {
        ctx.fillStyle = stMeta.fill;
        ctx.fill();
        ctx.lineWidth = effStage === 'proficient' ? 2.4 : 1.7;
        ctx.strokeStyle = stMeta.stroke;
        ctx.stroke();
      }
    } else {
      // DEFAULT NETWORK VIEW: Cluster color + dual-channel learning lighting encoding!
      if (effStage === 'unlearned') {
        // Desaturated hollow node tinted with cluster color
        ctx.fillStyle = tc.unlitFill;
        ctx.fill();
        ctx.lineWidth = 1.7;
        ctx.strokeStyle = hexToRgba(pal.hex, theme === 'dark' ? 0.58 : 0.45);
        ctx.stroke();
      } else if (effStage === 'read') {
        // Soft light pastel fill in cluster color
        ctx.fillStyle = theme === 'dark' ? hexToRgba(pal.hex, 0.34) : pal.lightFill;
        ctx.fill();
        ctx.lineWidth = 1.9;
        ctx.strokeStyle = pal.hex;
        ctx.stroke();
      } else if (effStage === 'skimmed') {
        // Semi-transparent cluster fill + bright half-moon accent
        ctx.fillStyle = hexToRgba(pal.hex, 0.52);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(pn.x, pn.y, r - 1, -Math.PI / 2, Math.PI / 2);
        ctx.closePath();
        ctx.fillStyle = hexToRgba(pal.hex, 0.85);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(pn.x, pn.y, r, 0, Math.PI * 2);
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = pal.hex;
        ctx.stroke();
      } else if (effStage === 'practiced') {
        // Solid cluster-colored circle
        ctx.fillStyle = hexToRgba(pal.hex, 0.88);
        ctx.fill();
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = theme === 'dark' ? 'rgba(255,255,255,0.45)' : '#ffffff';
        ctx.stroke();
      } else if (effStage === 'basic_mastery') {
        // Full vibrant cluster fill + crisp inner ring
        ctx.fillStyle = pal.hex;
        ctx.fill();
        ctx.lineWidth = 2.2;
        ctx.strokeStyle = theme === 'dark' ? '#e2e8f0' : '#ffffff';
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(pn.x, pn.y, Math.max(2.5, r - 3.6), 0, Math.PI * 2);
        ctx.lineWidth = 1.3;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
        ctx.stroke();
      } else {
        // Proficient: full solid fill + bright mastery rim + outer soft glow (drawn above)
        ctx.fillStyle = pal.hex;
        ctx.fill();
        ctx.lineWidth = 2.4;
        ctx.strokeStyle = '#34d399';
        ctx.stroke();
      }
    }

    // Independent orange dashed outer ring for `needsReview` (待复测)
    if (effNeedsReview && visualView !== 'density') {
      ctx.beginPath();
      ctx.arc(pn.x, pn.y, r + 3.8, 0, Math.PI * 2);
      ctx.lineWidth = 2.0;
      ctx.strokeStyle = '#f97316';
      ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Independent red alert badge for `isWeak` (重点薄弱 / 多次错题)
    if (effIsWeak && visualView !== 'density') {
      const bx = pn.x + r * 0.72;
      const by = pn.y + r * 0.72;
      ctx.beginPath();
      ctx.arc(bx, by, 4.6, 0, Math.PI * 2);
      ctx.fillStyle = '#ef4444';
      ctx.fill();
      ctx.lineWidth = 1.3;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }

    // Optional gold star for teacher-designated `must_exam`
    if (settings.showMustExamStars && n.isMustExam && visualView !== 'density') {
      drawGoldStar(ctx, pn.x + r * 0.72, pn.y - r * 0.72, 5.2, 2.3);
    }

    // Bridge-node subtle ring accent when selected/hovered or zoomed in
    if (pn.isBridge && viewport.scale >= 0.75 && visualView === 'network' && highlighted) {
      ctx.beginPath();
      ctx.arc(pn.x, pn.y, r + 2.2, 0, Math.PI * 2);
      ctx.lineWidth = 1.1;
      ctx.strokeStyle = theme === 'dark' ? 'rgba(255,255,255,0.45)' : 'rgba(15,23,42,0.28)';
      ctx.stroke();
    }

    // Review path step number badge
    if (showReviewPath && pathStepByKpId.has(n.id)) {
      const stepNo = pathStepByKpId.get(n.id)!;
      const sx = pn.x - r * 0.78;
      const sy = pn.y - r * 0.78;
      ctx.beginPath();
      ctx.arc(sx, sy, 8.5, 0, Math.PI * 2);
      ctx.fillStyle = '#d97706';
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 9.5px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(stepNo), sx, sy + 0.4);
    }

    ctx.restore();
  }

  // 7. CRISP SCREEN-SPACE COLLISION-FREE NODE LABELS (always >= 12px on screen, zero blurry scaling!)
  ctx.save();
  ctx.setTransform(dprX, 0, 0, dprY, 0, 0);

  const placedScreenBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const labelCandidates = layout.nodes
    .filter((pn) => {
      if (!visibleNodeIds.has(pn.node.id)) return false;
      if (
        !settings.showUnlearned &&
        !(visualView === 'timeline' && timelineOverrides ? timelineOverrides.get(pn.node.id)?.isLit : pn.node.isLit)
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const pA =
        (a.node.id === selectedNodeId ? 100 : 0) +
        (a.node.id === hoveredNodeId ? 90 : 0) +
        (directNeighbors.has(a.node.id) ? 45 : 0) +
        (a.isBridge ? 12 : 0) +
        (a.node.isMustExam ? 8 : 0) +
        (a.node.importanceWeight ?? 0) * 10;
      const pB =
        (b.node.id === selectedNodeId ? 100 : 0) +
        (b.node.id === hoveredNodeId ? 90 : 0) +
        (directNeighbors.has(b.node.id) ? 45 : 0) +
        (b.isBridge ? 12 : 0) +
        (b.node.isMustExam ? 8 : 0) +
        (b.node.importanceWeight ?? 0) * 10;
      return pB - pA;
    });

  const screenBoxPad = Math.max(4, Math.round(9 / Math.max(0.4, settings.labelDensity)));

  for (const pn of labelCandidates) {
    const n = pn.node;
    const isPriority =
      n.id === selectedNodeId || n.id === hoveredNodeId || (Boolean(activeId) && directNeighbors.has(n.id));
    const highlighted = isNodeHighlighted(pn);
    if (!highlighted && !isPriority) continue;

    const imp = n.importanceWeight ?? 0.35;
    // Dynamically throttle secondary labels when zoomed out on large networks
    if (!isPriority && layout.nodes.length > 50 && viewport.scale * settings.labelDensity < 0.65 && imp < 0.55) {
      continue;
    }

    const sx = Math.round(pn.x * viewport.scale + viewport.x);
    const sy = Math.round((pn.y + pn.radius) * viewport.scale + viewport.y);
    if (sx < -120 || sx > width + 120 || sy < -40 || sy > height + 40) continue;

    const rawFont = (12 + imp * 2.0) * settings.labelSizeScale;
    const screenFont = Math.max(12, Math.min(15, Math.round(rawFont * 10) / 10));
    const weight = imp >= 0.58 || isPriority ? '600' : '500';
    ctx.font = `${weight} ${screenFont}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;

    const maxChars = viewport.scale >= 1.1 || isPriority ? 16 : imp >= 0.55 ? 13 : 10;
    const label = formatNodeMapLabel(n.name, maxChars);
    const textW = ctx.measureText(label).width;
    const textH = screenFont * 1.2;

    const lx = sx;
    const ly = Math.round(sy + screenFont * 0.85 + 3);
    const box = {
      x1: lx - textW / 2 - screenBoxPad,
      y1: ly - textH / 2 - screenBoxPad * 0.45,
      x2: lx + textW / 2 + screenBoxPad,
      y2: ly + textH / 2 + screenBoxPad * 0.45,
    };

    if (!isPriority) {
      let overlaps = false;
      for (const b of placedScreenBoxes) {
        if (box.x1 < b.x2 && box.x2 > b.x1 && box.y1 < b.y2 && box.y2 > b.y1) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;
    }
    placedScreenBoxes.push(box);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = tc.halo;
    ctx.strokeText(label, lx, ly);
    ctx.fillStyle = isPriority ? (theme === 'dark' ? '#ffffff' : '#020617') : tc.text;
    ctx.fillText(label, lx, ly);
  }

  // 8. SCREEN-SPACE CLUSTER LABELS (always 14px crisp pill, no blurry world downscaling!)
  if (settings.showClusterHulls && visualView !== 'density') {
    const placedClusterBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    for (const hull of layout.hulls) {
      const hasVisible = hull.community.memberKpIds.some((id) => visibleNodeIds.has(id));
      if (!hasVisible) continue;
      const pal = getClusterColor(hull.community.colorIndex);
      const isFocused = focusedCommunityId === hull.community.communityId;
      const dimmed = Boolean(focusedCommunityId && !isFocused);

      const badgeText = hull.community.label;
      const fontSize = isFocused ? 14.5 : 13.5;
      ctx.save();
      ctx.globalAlpha = dimmed ? 0.25 : 0.96;
      ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;
      const tw = ctx.measureText(badgeText).width;
      const padX = 11;
      const padY = 5;
      const bw = tw + padX * 2;
      const bh = fontSize + padY * 2;

      const sx = Math.round(hull.labelPos.x * viewport.scale + viewport.x);
      let sy = Math.round(hull.labelPos.y * viewport.scale + viewport.y);
      const box = { x1: sx - bw / 2 - 4, y1: sy - bh / 2 - 3, x2: sx + bw / 2 + 4, y2: sy + bh / 2 + 3 };

      // Slight vertical nudge if two cluster pills would collide
      for (const b of placedClusterBoxes) {
        if (box.x1 < b.x2 && box.x2 > b.x1 && box.y1 < b.y2 && box.y2 > b.y1) {
          sy = Math.round(b.y1 - bh / 2 - 4);
          box.y1 = sy - bh / 2 - 3;
          box.y2 = sy + bh / 2 + 3;
        }
      }
      placedClusterBoxes.push(box);

      const bx = Math.round(sx - bw / 2);
      const by = Math.round(sy - bh / 2);
      const br = bh / 2;

      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, br);
      ctx.fillStyle = isFocused ? pal.hex : tc.pillBg;
      ctx.fill();
      ctx.lineWidth = isFocused ? 1.8 : 1.25;
      ctx.strokeStyle = isFocused ? '#ffffff' : hexToRgba(pal.hex, 0.55);
      ctx.stroke();

      ctx.fillStyle = isFocused ? '#ffffff' : pal.hex;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeText, sx, sy + 0.5);
      ctx.restore();
    }
  }
  ctx.restore();

  ctx.restore();
}

export type GraphHitResult =
  | { kind: 'node'; node: KpGraphNode; positioned: OrganicPositionedNode }
  | { kind: 'cluster_label'; community: KpGraphCommunity; hull: OrganicCommunityHull }
  | null;

export function hitTestAcademicGraph(
  layout: OrganicLayoutResult,
  viewport: GraphViewport,
  screenX: number,
  screenY: number,
  visibleNodeIds: Set<string>,
  showClusterLabels: boolean
): GraphHitResult {
  const wx = (screenX - viewport.x) / viewport.scale;
  const wy = (screenY - viewport.y) / viewport.scale;

  // 1. Test nodes first (highest priority, reverse order for topmost)
  for (let i = layout.nodes.length - 1; i >= 0; i--) {
    const pn = layout.nodes[i];
    if (!visibleNodeIds.has(pn.node.id)) continue;
    const hitR = pn.radius + 7 / Math.max(0.5, viewport.scale);
    if (Math.hypot(wx - pn.x, wy - pn.y) <= hitR) {
      return { kind: 'node', node: pn.node, positioned: pn };
    }
  }

  // 2. Test CiteSpace `#0 聚类名称` pill badges
  if (showClusterLabels) {
    const hitHalfW = 74 / Math.max(0.6, Math.min(1.25, viewport.scale));
    const hitHalfH = 14 / Math.max(0.6, Math.min(1.25, viewport.scale));
    for (const hull of layout.hulls) {
      if (
        Math.abs(wx - hull.labelPos.x) <= hitHalfW &&
        Math.abs(wy - hull.labelPos.y) <= hitHalfH
      ) {
        return { kind: 'cluster_label', community: hull.community, hull };
      }
    }
  }

  return null;
}

/** Export a crisp 2x high-resolution PNG snapshot of the current graph view */
export function exportHighResGraphPng(
  state: AcademicRenderState,
  courseName: string,
  viewLabel: string
): void {
  const scaleDpr = 2;
  const exportW = Math.max(1200, state.width);
  const exportH = Math.max(760, state.height);
  const off = document.createElement('canvas');
  off.width = exportW * scaleDpr;
  off.height = exportH * scaleDpr;
  const ctx = off.getContext('2d');
  if (!ctx) return;

  // Adjust viewport center proportionally to export canvas size
  const dx = (exportW - state.width) / 2;
  const dy = (exportH - state.height) / 2;
  renderAcademicGraphCanvas(
    ctx,
    {
      ...state,
      width: exportW,
      height: exportH,
      viewport: {
        x: state.viewport.x + dx,
        y: state.viewport.y + dy,
        scale: state.viewport.scale,
      },
    },
    scaleDpr
  );

  // Subtle academic title stamp in bottom-left
  ctx.save();
  ctx.setTransform(scaleDpr, 0, 0, scaleDpr, 0, 0);
  ctx.font = '600 12px ui-sans-serif, -apple-system, "PingFang SC", sans-serif';
  ctx.fillStyle = state.theme === 'dark' ? 'rgba(226, 232, 240, 0.72)' : 'rgba(51, 65, 85, 0.72)';
  ctx.fillText(`ExamCraft 知识星图 · ${courseName} · ${viewLabel}`, 18, exportH - 16);
  ctx.restore();

  const a = document.createElement('a');
  a.href = off.toDataURL('image/png');
  a.download = `ExamCraft-知识星图-${courseName}-${viewLabel}.png`;
  a.click();
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) || 37;
  const g = parseInt(clean.slice(2, 4), 16) || 99;
  const b = parseInt(clean.slice(4, 6), 16) || 235;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/* ============================================================================
 * 3-LEVEL PROGRESSIVE KNOWLEDGE MAP RENDERER (Student & Clean Default View)
 * - Level 1: Cluster Overview (organic spatial regions + aggregated links + >=14px crisp screen-space titles)
 * - Level 2: Focused Cluster Detail (spacious internal nodes + clear learning status + >=12px crisp screen-space labels)
 * - Level 3: KP Highlight (selected node + 1-hop direct connections highlighted, rest dimmed cleanly)
 * ============================================================================ */

export interface ProgressiveOverviewRenderState {
  overview: ClusterOverviewLayout;
  viewport: GraphViewport;
  width: number;
  height: number;
  theme: 'light' | 'dark' | 'eyecare';
  hoveredClusterId: string | null;
}

export interface ProgressiveClusterRenderState {
  detail: ExpandedClusterLayout;
  viewport: GraphViewport;
  width: number;
  height: number;
  theme: 'light' | 'dark' | 'eyecare';
  selectedNodeId: string | null;
  hoveredNodeId: string | null;
  pulseProgress: number;
}

function drawCanvasBackground(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  viewport: GraphViewport,
  tc: ReturnType<typeof getThemeColors>
) {
  ctx.fillStyle = tc.bg;
  ctx.fillRect(0, 0, width, height);

  const gridStep = Math.max(24, Math.min(56, 36 * viewport.scale));
  ctx.fillStyle = tc.dotGrid;
  const ox = ((viewport.x % gridStep) + gridStep) % gridStep;
  const oy = ((viewport.y % gridStep) + gridStep) % gridStep;
  for (let gx = ox; gx < width; gx += gridStep) {
    for (let gy = oy; gy < height; gy += gridStep) {
      ctx.fillRect(Math.round(gx), Math.round(gy), 1.3, 1.3);
    }
  }
}

/** Trace a gentle organic rounded island path around (cx, cy) so clusters feel spatial without looking like rigid boxes */
function traceOrganicClusterRegion(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  lobePhases: number[]
) {
  const steps = 28;
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < steps; i++) {
    const theta = (i / steps) * Math.PI * 2;
    const wobble =
      1 +
      0.038 * Math.sin(2 * theta + (lobePhases[0] || 0)) +
      0.024 * Math.cos(3 * theta + (lobePhases[1] || 1.2));
    // Gentle landscape pill-oval ratio (1.14x wide, 0.94x tall) fits Chinese titles naturally!
    const rx = radius * 1.14 * wobble;
    const ry = radius * 0.92 * wobble;
    pts.push({
      x: cx + Math.cos(theta) * rx,
      y: cy + Math.sin(theta) * ry,
    });
  }
  traceSmoothClosedHull(ctx, pts);
}

/** Wrap a Chinese/mixed cluster title into at most 2 clean balanced lines fitting maxWidth px */
function wrapScreenText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  if (ctx.measureText(text).width <= maxWidth) return [text];
  // Prefer splitting around natural delimiters (` · `, `与`, `、`) near the middle
  const mid = Math.floor(text.length / 2);
  let bestSplit = -1;
  let bestDist = Infinity;
  for (let i = 2; i < text.length - 1; i++) {
    const ch = text[i];
    if (ch === '·' || ch === '与' || ch === '、' || ch === ' ') {
      const d = Math.abs(i - mid);
      if (d < bestDist) {
        bestDist = d;
        bestSplit = ch === '与' ? i : i + 1;
      }
    }
  }
  const splitAt = bestSplit > 1 ? bestSplit : Math.ceil(text.length / 2);
  const line1 = text.slice(0, splitAt).replace(/[·\s]+$/, '');
  let line2 = text.slice(splitAt).replace(/^[·\s]+/, '');
  if (ctx.measureText(line2).width > maxWidth + 12) {
    while (line2.length > 3 && ctx.measureText(`${line2}…`).width > maxWidth) {
      line2 = line2.slice(0, -1);
    }
    line2 = `${line2}…`;
  }
  return [line1, line2].filter(Boolean);
}

/**
 * Render Level 1 — Knowledge Cluster Overview (clean, airy, zero dense hairball, >=14px crisp screen-space titles).
 */
export function renderProgressiveOverviewCanvas(
  ctx: CanvasRenderingContext2D,
  state: ProgressiveOverviewRenderState,
  dpr: CanvasScaleTransform = window.devicePixelRatio || 1
): void {
  const { overview, viewport, width, height, theme, hoveredClusterId } = state;
  const tc = getThemeColors(theme);
  const { sx: dprX, sy: dprY } = resolveScaleXY(dpr);

  ctx.save();
  ctx.setTransform(dprX, 0, 0, dprY, 0, 0);
  drawCanvasBackground(ctx, width, height, viewport, tc);

  // Connected set for hovered cluster highlight
  const hoveredNeighbors = new Set<string>();
  if (hoveredClusterId) {
    hoveredNeighbors.add(hoveredClusterId);
    for (const e of overview.edges) {
      if (e.sourceCommunityId === hoveredClusterId) hoveredNeighbors.add(e.targetCommunityId);
      if (e.targetCommunityId === hoveredClusterId) hoveredNeighbors.add(e.sourceCommunityId);
    }
  }

  // 1. World-space geometry: Aggregated inter-cluster links + organic cluster regions
  ctx.save();
  ctx.translate(viewport.x, viewport.y);
  ctx.scale(viewport.scale, viewport.scale);

  // 1A. Primary aggregated inter-cluster curves (lightweight by default, highlighted on hover)
  for (const e of overview.edges) {
    const src = overview.clusterById.get(e.sourceCommunityId);
    const dst = overview.clusterById.get(e.targetCommunityId);
    if (!src || !dst) continue;

    const touchesHover = Boolean(
      hoveredClusterId && (e.sourceCommunityId === hoveredClusterId || e.targetCommunityId === hoveredClusterId)
    );
    const dimmed = Boolean(hoveredClusterId && !touchesHover);

    const dx = dst.x - src.x;
    const dy = dst.y - src.y;
    const dist = Math.hypot(dx, dy) || 1;
    const nx = -dy / dist;
    const ny = dx / dist;
    const sign = (e.id.charCodeAt(e.id.length - 1) & 1) === 0 ? 1 : -1;
    const ctrlX = (src.x + dst.x) * 0.5 + nx * dist * 0.14 * sign;
    const ctrlY = (src.y + dst.y) * 0.5 + ny * dist * 0.14 * sign;

    const srcPal = getClusterColor(src.community.colorIndex);
    ctx.save();
    ctx.globalAlpha = dimmed ? 0.12 : touchesHover ? 0.72 : theme === 'dark' ? 0.3 : 0.28;
    ctx.lineWidth = (touchesHover ? 2.4 : 1.3 + Math.min(1.4, e.edgeCount * 0.22)) / Math.max(0.65, viewport.scale);
    ctx.strokeStyle = touchesHover ? srcPal.hex : theme === 'dark' ? '#64748b' : '#94a3b8';
    ctx.beginPath();
    ctx.moveTo(src.x, src.y);
    ctx.quadraticCurveTo(ctrlX, ctrlY, dst.x, dst.y);
    ctx.stroke();
    ctx.restore();
  }

  // 1B. Organic Spatial Cluster Islands
  for (const c of overview.clusters) {
    const pal = getClusterColor(c.community.colorIndex);
    const isHovered = hoveredClusterId === c.community.communityId;
    const dimmed = Boolean(hoveredClusterId && !hoveredNeighbors.has(c.community.communityId));

    ctx.save();
    ctx.globalAlpha = dimmed ? 0.34 : 1;

    // Subtle outer elevation halo on hover
    if (isHovered) {
      traceOrganicClusterRegion(ctx, c.x, c.y, c.radius + 7, c.lobePhases);
      ctx.fillStyle = hexToRgba(pal.hex, theme === 'dark' ? 0.16 : 0.1);
      ctx.fill();
    }

    // Main organic region fill (low saturation, calm spatial hierarchy)
    traceOrganicClusterRegion(ctx, c.x, c.y, c.radius, c.lobePhases);
    const grad = ctx.createRadialGradient(
      c.x - c.radius * 0.25,
      c.y - c.radius * 0.25,
      c.radius * 0.1,
      c.x,
      c.y,
      c.radius * 1.2
    );
    if (theme === 'dark') {
      grad.addColorStop(0, hexToRgba(pal.hex, isHovered ? 0.26 : 0.19));
      grad.addColorStop(1, hexToRgba(pal.hex, isHovered ? 0.14 : 0.09));
    } else if (theme === 'eyecare') {
      grad.addColorStop(0, '#fffdf7');
      grad.addColorStop(1, hexToRgba(pal.hex, isHovered ? 0.16 : 0.1));
    } else {
      grad.addColorStop(0, '#ffffff');
      grad.addColorStop(1, hexToRgba(pal.hex, isHovered ? 0.16 : 0.095));
    }
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.lineWidth = (isHovered ? 2.4 : 1.55) / Math.max(0.7, Math.min(1.3, viewport.scale));
    ctx.strokeStyle = hexToRgba(pal.hex, isHovered ? 0.85 : theme === 'dark' ? 0.56 : 0.45);
    ctx.stroke();

    // Subtle miniature constellation progress dots along cluster perimeter (zero text clutter!)
    for (const dot of c.miniDots) {
      const dx = c.x + dot.dx * 1.06;
      const dy = c.y + dot.dy * 0.86;
      ctx.beginPath();
      ctx.arc(dx, dy, 3.2, 0, Math.PI * 2);
      if (dot.status === 'mastered') {
        ctx.fillStyle = '#10b981';
      } else if (dot.status === 'weak') {
        ctx.fillStyle = '#f43f5e';
      } else if (dot.status === 'learned') {
        ctx.fillStyle = pal.hex;
      } else {
        ctx.fillStyle = theme === 'dark' ? 'rgba(148,163,184,0.35)' : 'rgba(148,163,184,0.45)';
      }
      ctx.fill();
    }

    ctx.restore();
  }
  ctx.restore();

  // 2. Crisp SCREEN-SPACE Cluster Titles & Progress (NEVER shrinks below 14px title / 12px meta!)
  ctx.save();
  ctx.setTransform(dprX, 0, 0, dprY, 0, 0);

  for (const c of overview.clusters) {
    const pal = getClusterColor(c.community.colorIndex);
    const isHovered = hoveredClusterId === c.community.communityId;
    const dimmed = Boolean(hoveredClusterId && !hoveredNeighbors.has(c.community.communityId));

    const sx = Math.round(c.x * viewport.scale + viewport.x);
    const sy = Math.round(c.y * viewport.scale + viewport.y);
    const screenR = c.radius * viewport.scale;

    if (sx < -160 || sx > width + 160 || sy < -100 || sy > height + 100) continue;

    ctx.save();
    ctx.globalAlpha = dimmed ? 0.35 : 1;

    // Title: 14–16px guaranteed!
    const titleFont = Math.max(14, Math.min(16, Math.round(14 + (c.radius - 72) * 0.06)));
    ctx.font = `700 ${titleFont}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;
    const maxTitleW = Math.max(108, Math.min(188, screenR * 1.85));
    const lines = wrapScreenText(ctx, c.community.label, maxTitleW);
    const lineHeight = titleFont + 4;
    const titleBlockH = lines.length * lineHeight;

    const titleStartY = Math.round(sy - titleBlockH / 2 - 8);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = tc.halo;

    lines.forEach((line, idx) => {
      const ly = titleStartY + idx * lineHeight + lineHeight / 2;
      ctx.strokeText(line, sx, ly);
      ctx.fillStyle = isHovered ? pal.hex : tc.text;
      ctx.fillText(line, sx, ly);
    });

    // Progress subtitle: strictly 12px crisp!
    const subY = Math.round(titleStartY + titleBlockH + 10);
    const subText = `已学 ${c.litKps}/${c.totalKps} · 掌握 ${c.masteredKps}`;
    ctx.font = '500 12px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.lineWidth = 3;
    ctx.strokeStyle = tc.halo;
    ctx.strokeText(subText, sx, subY);
    ctx.fillStyle = tc.textMuted;
    ctx.fillText(subText, sx, subY);

    // Subtle slim progress bar under subtitle
    const barW = Math.max(48, Math.min(82, Math.round(screenR * 0.8)));
    const barH = 4;
    const barX = Math.round(sx - barW / 2);
    const barY = Math.round(subY + 12);
    const litRatio = c.totalKps > 0 ? c.litKps / c.totalKps : 0;
    const masterRatio = c.totalKps > 0 ? c.masteredKps / c.totalKps : 0;

    ctx.beginPath();
    ctx.roundRect(barX, barY, barW, barH, 2);
    ctx.fillStyle = theme === 'dark' ? 'rgba(148,163,184,0.22)' : 'rgba(148,163,184,0.24)';
    ctx.fill();

    if (litRatio > 0) {
      ctx.beginPath();
      ctx.roundRect(barX, barY, Math.max(4, Math.round(barW * litRatio)), barH, 2);
      ctx.fillStyle = hexToRgba(pal.hex, 0.55);
      ctx.fill();
    }
    if (masterRatio > 0) {
      ctx.beginPath();
      ctx.roundRect(barX, barY, Math.max(4, Math.round(barW * masterRatio)), barH, 2);
      ctx.fillStyle = '#10b981';
      ctx.fill();
    }

    ctx.restore();
  }

  ctx.restore();
  ctx.restore();
}

/**
 * Render Level 2 (Focused Cluster Detail) & Level 3 (Selected KP 1-Hop Highlight).
 * Crisp screen-space KP labels (12–14px guaranteed) with AABB collision avoidance.
 */
export function renderProgressiveClusterCanvas(
  ctx: CanvasRenderingContext2D,
  state: ProgressiveClusterRenderState,
  dpr: CanvasScaleTransform = window.devicePixelRatio || 1
): void {
  const { detail, viewport, width, height, theme, selectedNodeId, hoveredNodeId, pulseProgress } = state;
  const tc = getThemeColors(theme);
  const pal = getClusterColor(detail.community.colorIndex);
  const { sx: dprX, sy: dprY } = resolveScaleXY(dpr);

  ctx.save();
  ctx.setTransform(dprX, 0, 0, dprY, 0, 0);
  drawCanvasBackground(ctx, width, height, viewport, tc);

  const activeId = hoveredNodeId || selectedNodeId;
  const directNeighbors = new Set<string>();
  if (activeId) {
    directNeighbors.add(activeId);
    for (const e of detail.edges) {
      if (e.sourceKpId === activeId) directNeighbors.add(e.targetKpId);
      if (e.targetKpId === activeId) directNeighbors.add(e.sourceKpId);
    }
  }

  // 1. World-space cluster backdrop, internal edges, and nodes
  ctx.save();
  ctx.translate(viewport.x, viewport.y);
  ctx.scale(viewport.scale, viewport.scale);

  // 1A. Subtle soft theme-tinted backdrop envelope for the active cluster
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(0, 0, detail.envelopeRadiusX, detail.envelopeRadiusY, 0, 0, Math.PI * 2);
  ctx.fillStyle = hexToRgba(pal.hex, theme === 'dark' ? 0.08 : 0.045);
  ctx.fill();
  ctx.lineWidth = 1.4 / Math.max(0.65, viewport.scale);
  ctx.strokeStyle = hexToRgba(pal.hex, theme === 'dark' ? 0.3 : 0.22);
  ctx.setLineDash([7 / viewport.scale, 6 / viewport.scale]);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();

  // 1B. Lightweight curved internal edges (strengthened on selection/hover)
  for (const e of detail.edges) {
    const src = detail.nodeById.get(e.sourceKpId);
    const dst = detail.nodeById.get(e.targetKpId);
    if (!src || !dst) continue;

    const touchesActive = Boolean(activeId && (e.sourceKpId === activeId || e.targetKpId === activeId));
    const dimmed = Boolean(activeId && !touchesActive);

    const dx = dst.x - src.x;
    const dy = dst.y - src.y;
    const dist = Math.hypot(dx, dy) || 1;
    const nx = -dy / dist;
    const ny = dx / dist;
    const sign = (e.id.charCodeAt(e.id.length - 1) & 1) === 0 ? 1 : -1;
    const ctrlX = (src.x + dst.x) * 0.5 + nx * dist * 0.12 * sign;
    const ctrlY = (src.y + dst.y) * 0.5 + ny * dist * 0.12 * sign;

    ctx.save();
    ctx.globalAlpha = dimmed ? 0.09 : touchesActive ? 0.88 : theme === 'dark' ? 0.35 : 0.32;
    ctx.lineWidth = (touchesActive ? 2.4 : 1.25 + e.strength * 0.9) / Math.max(0.65, viewport.scale);
    if (e.relationType === 'confusable') {
      ctx.strokeStyle = '#f43f5e';
      ctx.setLineDash([5 / viewport.scale, 4 / viewport.scale]);
    } else {
      ctx.strokeStyle = touchesActive ? pal.hex : theme === 'dark' ? '#64748b' : '#94a3b8';
    }
    ctx.beginPath();
    ctx.moveTo(src.x, src.y);
    ctx.quadraticCurveTo(ctrlX, ctrlY, dst.x, dst.y);
    ctx.stroke();
    ctx.setLineDash([]);

    if ((e.relationType === 'prerequisite' || e.relationType === 'followup') && !dimmed) {
      const tx = dst.x - ctrlX;
      const ty = dst.y - ctrlY;
      const tLen = Math.hypot(tx, ty) || 1;
      const ux = tx / tLen;
      const uy = ty / tLen;
      const tipX = dst.x - ux * (dst.radius + 4);
      const tipY = dst.y - uy * (dst.radius + 4);
      const arrowLen = (touchesActive ? 8.5 : 6.5) / Math.max(0.7, Math.min(1.2, viewport.scale));
      const wing = arrowLen * 0.5;
      ctx.beginPath();
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(tipX - ux * arrowLen - uy * wing, tipY - uy * arrowLen + ux * wing);
      ctx.lineTo(tipX - ux * arrowLen + uy * wing, tipY - uy * arrowLen - ux * wing);
      ctx.closePath();
      ctx.fillStyle = touchesActive ? pal.hex : theme === 'dark' ? '#64748b' : '#94a3b8';
      ctx.fill();
    }
    ctx.restore();
  }

  // 1C. KP Nodes with clear personal learning status encoding
  for (const pn of detail.nodes) {
    const n = pn.node;
    const isSelected = n.id === selectedNodeId;
    const isHovered = n.id === hoveredNodeId;
    const highlighted = !activeId || directNeighbors.has(n.id);
    const r = pn.radius;

    ctx.save();
    ctx.globalAlpha = highlighted ? 1 : 0.22;

    if (isSelected || isHovered) {
      ctx.beginPath();
      ctx.arc(pn.x, pn.y, r + 6.5, 0, Math.PI * 2);
      ctx.fillStyle = hexToRgba(pal.hex, 0.22);
      ctx.fill();
    }

    if (n.isNewlyLit && pulseProgress < 1) {
      ctx.beginPath();
      ctx.arc(pn.x, pn.y, r + 4 + pulseProgress * 14, 0, Math.PI * 2);
      ctx.strokeStyle = hexToRgba(pal.hex, (1 - pulseProgress) * 0.7);
      ctx.lineWidth = 2.2;
      ctx.stroke();
    }

    // Status fill + border
    ctx.beginPath();
    ctx.arc(pn.x, pn.y, r, 0, Math.PI * 2);
    if (n.lightingStage === 'unlearned') {
      ctx.fillStyle = tc.unlitFill;
      ctx.fill();
      ctx.lineWidth = 1.8;
      ctx.strokeStyle = theme === 'dark' ? '#475569' : '#cbd5e1';
      ctx.stroke();
    } else if (n.lightingStage === 'read' || n.lightingStage === 'skimmed') {
      ctx.fillStyle = theme === 'dark' ? hexToRgba(pal.hex, 0.32) : pal.lightFill;
      ctx.fill();
      ctx.lineWidth = 2.0;
      ctx.strokeStyle = pal.hex;
      ctx.stroke();
    } else if (n.lightingStage === 'practiced') {
      ctx.fillStyle = hexToRgba(pal.hex, 0.88);
      ctx.fill();
      ctx.lineWidth = 2.0;
      ctx.strokeStyle = theme === 'dark' ? 'rgba(255,255,255,0.55)' : '#ffffff';
      ctx.stroke();
    } else {
      // basic_mastery / proficient -> clear emerald mastery signal
      ctx.fillStyle = '#10b981';
      ctx.fill();
      ctx.lineWidth = 2.4;
      ctx.strokeStyle = theme === 'dark' ? '#a7f3d0' : '#ffffff';
      ctx.stroke();
      // Subtle crisp mastery checkmark inside node
      if (r >= 10) {
        ctx.beginPath();
        ctx.moveTo(pn.x - r * 0.36, pn.y + r * 0.04);
        ctx.lineTo(pn.x - r * 0.08, pn.y + r * 0.32);
        ctx.lineTo(pn.x + r * 0.4, pn.y - r * 0.26);
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
    }

    // Pending review dashed halo
    if (n.needsReview) {
      ctx.beginPath();
      ctx.arc(pn.x, pn.y, r + 4, 0, Math.PI * 2);
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#f59e0b';
      ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Weak / active mistakes indicator dot
    if (n.isWeak) {
      ctx.beginPath();
      ctx.arc(pn.x + r * 0.72, pn.y + r * 0.72, 4.4, 0, Math.PI * 2);
      ctx.fillStyle = '#ef4444';
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }

    // Must-exam star
    if (n.isMustExam) {
      drawGoldStar(ctx, pn.x + r * 0.72, pn.y - r * 0.72, 4.8, 2.1);
    }

    ctx.restore();
  }
  ctx.restore();

  // 2. Crisp SCREEN-SPACE KP Labels (12–14px guaranteed + AABB collision avoidance)
  ctx.save();
  ctx.setTransform(dprX, 0, 0, dprY, 0, 0);

  const placedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const sortedForLabels = [...detail.nodes].sort((a, b) => {
    const pA =
      (a.node.id === selectedNodeId ? 100 : 0) +
      (a.node.id === hoveredNodeId ? 90 : 0) +
      (directNeighbors.has(a.node.id) ? 40 : 0) +
      (a.node.isMustExam ? 10 : 0) +
      (a.node.importanceWeight ?? 0) * 10;
    const pB =
      (b.node.id === selectedNodeId ? 100 : 0) +
      (b.node.id === hoveredNodeId ? 90 : 0) +
      (directNeighbors.has(b.node.id) ? 40 : 0) +
      (b.node.isMustExam ? 10 : 0) +
      (b.node.importanceWeight ?? 0) * 10;
    return pB - pA;
  });

  for (const pn of sortedForLabels) {
    const n = pn.node;
    const isPriority =
      n.id === selectedNodeId || n.id === hoveredNodeId || (Boolean(activeId) && directNeighbors.has(n.id));
    if (activeId && !isPriority) continue;

    const sx = Math.round(pn.x * viewport.scale + viewport.x);
    const sy = Math.round((pn.y + pn.radius) * viewport.scale + viewport.y);
    if (sx < -140 || sx > width + 140 || sy < -40 || sy > height + 40) continue;

    const imp = n.importanceWeight ?? 0.4;
    const screenFont = isPriority ? 13.5 : imp >= 0.6 ? 13 : 12.5;
    ctx.font = `${isPriority || imp >= 0.6 ? '600' : '500'} ${screenFont}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;

    const label = formatNodeMapLabel(n.name, isPriority ? 16 : 13);
    const tw = ctx.measureText(label).width;
    const th = screenFont * 1.25;
    const lx = sx;
    const ly = Math.round(sy + screenFont * 0.85 + 5);

    const box = {
      x1: lx - tw / 2 - 6,
      y1: ly - th / 2 - 3,
      x2: lx + tw / 2 + 6,
      y2: ly + th / 2 + 3,
    };

    if (!isPriority) {
      let overlaps = false;
      for (const b of placedBoxes) {
        if (box.x1 < b.x2 && box.x2 > b.x1 && box.y1 < b.y2 && box.y2 > b.y1) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;
    }
    placedBoxes.push(box);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = tc.halo;
    ctx.strokeText(label, lx, ly);
    ctx.fillStyle = isPriority ? (theme === 'dark' ? '#ffffff' : '#020617') : tc.text;
    ctx.fillText(label, lx, ly);
  }

  ctx.restore();
  ctx.restore();
}

export function hitTestProgressiveOverview(
  overview: ClusterOverviewLayout,
  viewport: GraphViewport,
  screenX: number,
  screenY: number
): OverviewClusterNode | null {
  const wx = (screenX - viewport.x) / viewport.scale;
  const wy = (screenY - viewport.y) / viewport.scale;

  for (let i = overview.clusters.length - 1; i >= 0; i--) {
    const c = overview.clusters[i];
    // Match the 1.14x / 0.92x organic island silhouette + generous touch tolerance
    const rx = c.radius * 1.18 + 6 / Math.max(0.6, viewport.scale);
    const ry = c.radius * 0.96 + 6 / Math.max(0.6, viewport.scale);
    const nx = (wx - c.x) / rx;
    const ny = (wy - c.y) / ry;
    if (nx * nx + ny * ny <= 1.0) {
      return c;
    }
  }
  return null;
}

export function hitTestProgressiveCluster(
  detail: ExpandedClusterLayout,
  viewport: GraphViewport,
  screenX: number,
  screenY: number
): OrganicPositionedNode | null {
  const wx = (screenX - viewport.x) / viewport.scale;
  const wy = (screenY - viewport.y) / viewport.scale;

  for (let i = detail.nodes.length - 1; i >= 0; i--) {
    const pn = detail.nodes[i];
    const hitR = pn.radius + 10 / Math.max(0.55, viewport.scale);
    if (Math.hypot(wx - pn.x, wy - pn.y) <= hitR) {
      return pn;
    }
  }
  return null;
}
