import type { KpGraphHeatMode, KpGraphNode } from '../../../shared/types';
import type { OrganicPositionedNode } from './organicLayout';

export interface DensityHeatmapField {
  gridWidth: number;
  gridHeight: number;
  worldMinX: number;
  worldMinY: number;
  worldWidth: number;
  worldHeight: number;
  /** Normalized intensity [0..1] per grid cell */
  values: Float32Array;
  /** Presence alpha [0..1] per grid cell (so empty space fades cleanly to transparent) */
  presence: Float32Array;
}

/**
 * Computes a continuous 2D Gaussian Kernel Density Estimation (KDE) field in world coordinates,
 * modeled directly after VOSviewer Density Visualization.
 *
 * Crucially, `weakness` and `mastery` modes normalize by local node density:
 *   ratio(p) = sum(w_i * K_i) / (sum(K_i) + eps)
 * so a dense cluster of well-mastered nodes NEVER falsely lights up as a weak hotspot!
 */
export function computeGaussianDensityField(
  positionedNodes: OrganicPositionedNode[],
  bounds: { minX: number; maxX: number; minY: number; maxY: number },
  heatMode: KpGraphHeatMode,
  options?: { gridWidth?: number; gridHeight?: number; bandwidth?: number }
): DensityHeatmapField {
  const gridWidth = options?.gridWidth ?? 168;
  const gridHeight = options?.gridHeight ?? 116;

  const pad = 110;
  const worldMinX = bounds.minX - pad;
  const worldMinY = bounds.minY - pad;
  const worldWidth = Math.max(300, bounds.maxX - bounds.minX + pad * 2);
  const worldHeight = Math.max(240, bounds.maxY - bounds.minY + pad * 2);

  const values = new Float32Array(gridWidth * gridHeight);
  const presence = new Float32Array(gridWidth * gridHeight);

  if (positionedNodes.length === 0) {
    return { gridWidth, gridHeight, worldMinX, worldMinY, worldWidth, worldHeight, values, presence };
  }

  // Adaptive Gaussian bandwidth proportional to typical inter-node spacing
  const areaPerNode = (worldWidth * worldHeight) / Math.max(4, positionedNodes.length);
  const sigma = options?.bandwidth ?? Math.max(62, Math.min(145, Math.sqrt(areaPerNode) * 0.52));
  const invTwoSigmaSq = 1 / (2 * sigma * sigma);
  const cutoffRadius = sigma * 2.85;

  const numGrid = new Float32Array(gridWidth * gridHeight);
  const denGrid = new Float32Array(gridWidth * gridHeight);

  const stepX = worldWidth / gridWidth;
  const stepY = worldHeight / gridHeight;

  for (let i = 0; i < positionedNodes.length; i++) {
    const pn = positionedNodes[i];
    const weight = getHeatNodeWeight(pn.node, heatMode);

    const gxMin = Math.max(0, Math.floor((pn.x - cutoffRadius - worldMinX) / stepX));
    const gxMax = Math.min(gridWidth - 1, Math.ceil((pn.x + cutoffRadius - worldMinX) / stepX));
    const gyMin = Math.max(0, Math.floor((pn.y - cutoffRadius - worldMinY) / stepY));
    const gyMax = Math.min(gridHeight - 1, Math.ceil((pn.y + cutoffRadius - worldMinY) / stepY));

    for (let gy = gyMin; gy <= gyMax; gy++) {
      const wy = worldMinY + (gy + 0.5) * stepY;
      const dy = wy - pn.y;
      const dySq = dy * dy;
      const rowOffset = gy * gridWidth;
      for (let gx = gxMin; gx <= gxMax; gx++) {
        const wx = worldMinX + (gx + 0.5) * stepX;
        const dx = wx - pn.x;
        const dSq = dx * dx + dySq;
        if (dSq > cutoffRadius * cutoffRadius) continue;
        const k = Math.exp(-dSq * invTwoSigmaSq);
        const idx = rowOffset + gx;
        numGrid[idx] += weight * k;
        denGrid[idx] += k;
      }
    }
  }

  let maxDen = 1e-6;
  let maxNum = 1e-6;
  for (let idx = 0; idx < values.length; idx++) {
    if (denGrid[idx] > maxDen) maxDen = denGrid[idx];
    if (numGrid[idx] > maxNum) maxNum = numGrid[idx];
  }

  const isRatioNormalized = heatMode === 'weakness' || heatMode === 'mastery';

  for (let idx = 0; idx < values.length; idx++) {
    const d = denGrid[idx];
    if (d < 0.03) {
      values[idx] = 0;
      presence[idx] = 0;
      continue;
    }
    // Smooth spatial envelope so heat blobs fade cleanly into the background outside clusters
    const env = Math.min(1, Math.pow(d / Math.min(maxDen, 1.35), 0.72));
    presence[idx] = env;

    if (isRatioNormalized) {
      // Normalized local average (independent of node count density!)
      const localAvg = numGrid[idx] / (d + 0.08);
      values[idx] = Math.max(0, Math.min(1, localAvg));
    } else {
      // Classic VOSviewer density scaled cleanly with gentle gamma
      values[idx] = Math.max(0, Math.min(1, Math.pow(numGrid[idx] / maxNum, 0.78)));
    }
  }

  return { gridWidth, gridHeight, worldMinX, worldMinY, worldWidth, worldHeight, values, presence };
}

function getHeatNodeWeight(node: KpGraphNode, mode: KpGraphHeatMode): number {
  if (mode === 'knowledge') {
    return 0.75 + (node.importanceWeight ?? 0.3) * 0.5;
  }
  if (mode === 'exam_focus') {
    const scope = node.isMustExam ? 1.0 : node.isHighFreq ? 0.62 : 0.22;
    const past = Math.min(0.4, node.pastExamCount * 0.12);
    return scope + past;
  }
  if (mode === 'weakness') {
    // True personal weakness score in [0..1] (independent of cluster node count)
    let score = 0;
    if (node.isWeak) score += 0.55;
    if (node.needsReview) score += 0.25;
    if (node.activeMistakeCount > 0) score += Math.min(0.35, node.activeMistakeCount * 0.18);
    if (!node.isLit && node.isMustExam) score += 0.58;
    else if (node.lightingStage === 'read' || node.lightingStage === 'skimmed') score += node.isMustExam ? 0.36 : 0.2;
    else if (node.distinctQuestionsPracticed > 0) {
      score += Math.max(0, (100 - node.masteryLevel) / 100) * 0.55;
    } else {
      score += 0.22;
    }
    return Math.max(0, Math.min(1, score));
  }
  // mastery mode: [0..1]
  if (node.lightingStage === 'proficient') return Math.max(0.88, node.masteryLevel / 100);
  if (node.lightingStage === 'basic_mastery') return Math.max(0.68, node.masteryLevel / 100);
  if (node.distinctQuestionsPracticed > 0) return Math.max(0.18, node.masteryLevel / 100);
  if (node.lightingStage === 'skimmed') return 0.16;
  if (node.lightingStage === 'read') return 0.1;
  return 0.02;
}

/** Smooth continuous multi-stop VOSviewer-inspired colormaps */
export function sampleHeatColor(t: number, mode: KpGraphHeatMode): [number, number, number] {
  const x = Math.max(0, Math.min(1, t));

  // Color stops: [pos, r, g, b]
  const stops: Array<[number, number, number, number]> =
    mode === 'weakness'
      ? [
          [0.0, 59, 130, 246], // calm blue (safe)
          [0.28, 34, 211, 238], // cyan
          [0.52, 250, 204, 21], // amber-yellow (attention)
          [0.76, 249, 115, 22], // warm orange (weak)
          [1.0, 225, 29, 72], // crimson hot (critical weakness)
        ]
      : mode === 'mastery'
        ? [
            [0.0, 148, 163, 184], // cool slate (unmastered)
            [0.3, 56, 189, 248], // sky blue
            [0.58, 20, 184, 166], // teal
            [0.82, 34, 197, 94], // green
            [1.0, 132, 204, 22], // luminous lime-emerald
          ]
        : [
            // Authentic VOSviewer rainbow thermal density (blue -> cyan -> green -> yellow -> red-orange)
            [0.0, 37, 99, 235],
            [0.25, 6, 182, 212],
            [0.52, 34, 197, 94],
            [0.78, 250, 204, 21],
            [1.0, 239, 68, 68],
          ];

  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (x >= a[0] && x <= b[0]) {
      const f = (x - a[0]) / Math.max(1e-6, b[0] - a[0]);
      return [
        Math.round(a[1] + (b[1] - a[1]) * f),
        Math.round(a[2] + (b[2] - a[2]) * f),
        Math.round(a[3] + (b[3] - a[3]) * f),
      ];
    }
  }
  const last = stops[stops.length - 1];
  return [last[1], last[2], last[3]];
}

export const HEAT_MODE_META: Record<
  KpGraphHeatMode,
  { label: string; desc: string; lowLabel: string; highLabel: string; gradientCss: string }
> = {
  knowledge: {
    label: '知识密度',
    desc: '展示知识点在关联空间中的核心集聚区域',
    lowLabel: '稀疏边缘',
    highLabel: '密集核心',
    gradientCss: 'linear-gradient(90deg, #2563eb 0%, #06b6d4 25%, #22c55e 52%, #facc15 78%, #ef4444 100%)',
  },
  exam_focus: {
    label: '考试重点密度',
    desc: '综合必考权重、真题频次与考纲热度展示命题核心区',
    lowLabel: '常规考点',
    highLabel: '命题热点',
    gradientCss: 'linear-gradient(90deg, #2563eb 0%, #06b6d4 25%, #22c55e 52%, #facc15 78%, #ef4444 100%)',
  },
  weakness: {
    label: '个人薄弱密度',
    desc: '按局部节点数归一化：仅高错题/低掌握/未复习必考区呈现红橙热点',
    lowLabel: '稳固区',
    highLabel: '高危薄弱区',
    gradientCss: 'linear-gradient(90deg, #3b82f6 0%, #22d3ee 28%, #facc15 52%, #f97316 76%, #e11d48 100%)',
  },
  mastery: {
    label: '掌握程度密度',
    desc: '按局部节点数归一化展示你已扎实拿分的知识高地',
    lowLabel: '尚未掌握',
    highLabel: '熟练掌握',
    gradientCss: 'linear-gradient(90deg, #94a3b8 0%, #38bdf8 30%, #14b8a6 58%, #22c55e 82%, #84cc16 100%)',
  },
};
