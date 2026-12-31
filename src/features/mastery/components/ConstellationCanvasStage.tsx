import React, { useEffect, type RefObject } from 'react';
import { ArrowLeft, Settings2 } from 'lucide-react';
import type {
  KpGraphCommunity,
  KpGraphHeatMode,
  KpGraphNode,
  KpGraphVisualView,
} from '../../../shared/types';
import { cleanKnowledgeTitle } from '../graph/clusterNaming';
import {
  getClusterColor,
  renderAcademicGraphCanvas,
  renderProgressiveClusterCanvas,
  renderProgressiveOverviewCanvas,
  STAGE_COLORS,
  type AcademicRenderState,
  type GraphVisualSettings,
} from '../graph/constellationRenderer';
import { HEAT_MODE_META } from '../graph/densityHeatmap';
import type {
  ClusterOverviewLayout,
  ExpandedClusterLayout,
  OverviewClusterNode,
} from '../graph/overviewLayout';
import type { CanvasBackingMetrics, GraphViewport } from '../graph/viewportManager';
import { GraphControlsPanel } from './GraphControlsPanel';

interface ConstellationCanvasStageProps {
  containerRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  canvasMetrics: CanvasBackingMetrics | null;
  fullscreen: boolean;
  isAdmin: boolean;
  isProgressive: boolean;
  theme: 'light' | 'dark' | 'eyecare';
  viewport: GraphViewport;
  visualView: KpGraphVisualView;
  heatMode: KpGraphHeatMode;
  settings: GraphVisualSettings;
  controlsOpen: boolean;
  clusteringMethod: 'louvain' | 'chapter_fallback';
  modularity: number;
  communityCount: number;
  focusedCommunityId: string | null;
  selectedCommunity: KpGraphCommunity | null;
  selectedNodeId: string | null;
  hoveredClusterId: string | null;
  hoveredNodeId: string | null;
  hoveredOverviewCluster: OverviewClusterNode | null;
  hoveredNode: KpGraphNode | null;
  hoverScreenPos: { x: number; y: number } | null;
  overviewLayout: ClusterOverviewLayout | null;
  expandedClusterLayout: ExpandedClusterLayout | null;
  academicRenderState: AcademicRenderState | null;
  pulseProgress: number;
  pointerHandlers: {
    onPointerDown: React.PointerEventHandler<HTMLCanvasElement>;
    onPointerMove: React.PointerEventHandler<HTMLCanvasElement>;
    onPointerUp: React.PointerEventHandler<HTMLCanvasElement>;
    onPointerCancel: React.PointerEventHandler<HTMLCanvasElement>;
    onLostPointerCapture: React.PointerEventHandler<HTMLCanvasElement>;
    onPointerLeave: React.PointerEventHandler<HTMLCanvasElement>;
  };
  onReturnToOverview: () => void;
  onToggleClusterSummary: () => void;
  onChangeSettings: (patch: Partial<GraphVisualSettings>) => void;
  onResetLayout: () => void;
  onCloseControls: () => void;
}

/**
 * Self-contained HiDPI Canvas stage with exact pixel-budget backing dimensions,
 * unified Pointer Events surface, breadcrumb, minimal legend, zoom badge, and hover cards.
 */
export const ConstellationCanvasStage: React.FC<ConstellationCanvasStageProps> = ({
  containerRef,
  canvasRef,
  canvasMetrics,
  fullscreen,
  isAdmin,
  isProgressive,
  theme,
  viewport,
  visualView,
  heatMode,
  settings,
  controlsOpen,
  clusteringMethod,
  modularity,
  communityCount,
  focusedCommunityId,
  selectedCommunity,
  selectedNodeId,
  hoveredClusterId,
  hoveredNodeId,
  hoveredOverviewCluster,
  hoveredNode,
  hoverScreenPos,
  overviewLayout,
  expandedClusterLayout,
  academicRenderState,
  pulseProgress,
  pointerHandlers,
  onReturnToOverview,
  onToggleClusterSummary,
  onChangeSettings,
  onResetLayout,
  onCloseControls,
}) => {
  // Paint Canvas crisply using exact pixel-budget backing dimensions & exact scaleX/scaleY
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !canvasMetrics) return;

    if (canvas.width !== canvasMetrics.pixelWidth || canvas.height !== canvasMetrics.pixelHeight) {
      canvas.width = canvasMetrics.pixelWidth;
      canvas.height = canvasMetrics.pixelHeight;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const scaleTransform = { scaleX: canvasMetrics.scaleX, scaleY: canvasMetrics.scaleY };

    if (isProgressive) {
      if (focusedCommunityId && expandedClusterLayout) {
        renderProgressiveClusterCanvas(
          ctx,
          {
            detail: expandedClusterLayout,
            viewport,
            width: canvasMetrics.width,
            height: canvasMetrics.height,
            theme,
            selectedNodeId,
            hoveredNodeId,
            pulseProgress,
          },
          scaleTransform
        );
      } else if (overviewLayout) {
        renderProgressiveOverviewCanvas(
          ctx,
          {
            overview: overviewLayout,
            viewport,
            width: canvasMetrics.width,
            height: canvasMetrics.height,
            theme,
            hoveredClusterId,
          },
          scaleTransform
        );
      }
      return;
    }

    if (academicRenderState) {
      renderAcademicGraphCanvas(ctx, academicRenderState, scaleTransform);
    }
  }, [
    canvasRef,
    canvasMetrics,
    isProgressive,
    focusedCommunityId,
    expandedClusterLayout,
    overviewLayout,
    viewport,
    theme,
    selectedNodeId,
    hoveredNodeId,
    hoveredClusterId,
    pulseProgress,
    academicRenderState,
  ]);

  const activeHeatMeta = HEAT_MODE_META[heatMode];
  const cursorCls =
    hoveredClusterId || hoveredNodeId ? 'cursor-pointer' : 'cursor-grab active:cursor-grabbing';

  return (
    <div
      ref={containerRef}
      data-testid="constellation-stage"
      className={`relative min-w-0 w-full rounded-2xl border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950 overflow-hidden select-none ${
        fullscreen
          ? 'flex-1 min-h-0'
          : 'lg:flex-1 h-[min(66dvh,560px)] sm:h-[min(72dvh,640px)] lg:h-[min(76dvh,680px)] min-h-[260px]'
      }`}
    >
      <canvas
        ref={canvasRef}
        data-testid="constellation-canvas"
        data-logical-width={canvasMetrics?.width ?? 0}
        data-logical-height={canvasMetrics?.height ?? 0}
        data-effective-dpr={canvasMetrics ? canvasMetrics.effectiveDpr.toFixed(2) : '1'}
        {...pointerHandlers}
        className={`block w-full h-full touch-none ${cursorCls}`}
      />

      {/* Level 2/3 Breadcrumb: Return to All Clusters */}
      {focusedCommunityId && selectedCommunity && (
        <div
          data-testid="cluster-breadcrumb"
          className="absolute left-3 top-3 z-20 flex flex-wrap items-center gap-2 rounded-xl border border-slate-200/90 bg-white/95 px-2.5 py-1.5 text-xs shadow-sm backdrop-blur dark:border-slate-700 dark:bg-slate-900/95"
        >
          <button
            type="button"
            data-testid="back-to-overview-btn"
            onClick={onReturnToOverview}
            className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2 py-1 font-semibold text-slate-700 hover:bg-slate-200/80 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> 返回全部主题
          </button>
          <span
            className="h-2.5 w-2.5 rounded-full shrink-0"
            style={{ backgroundColor: getClusterColor(selectedCommunity.colorIndex).hex }}
          />
          <span className="font-bold text-slate-900 dark:text-white">{selectedCommunity.label}</span>
          <span className="text-[11px] text-slate-500 dark:text-slate-400">
            已学 {selectedCommunity.litKps}/{selectedCommunity.totalKps} · 掌握 {selectedCommunity.masteredKps}
          </span>
          {isAdmin && (
            <button
              type="button"
              onClick={onToggleClusterSummary}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
              title="打开主题概况与聚类重命名"
            >
              <Settings2 className="h-3 w-3" /> 主题管理
            </button>
          )}
        </div>
      )}

      {/* Admin Collapsible Controls Panel */}
      {isAdmin && (
        <GraphControlsPanel
          open={controlsOpen}
          settings={settings}
          clusteringMethod={clusteringMethod}
          modularity={modularity}
          communityCount={communityCount}
          onChange={onChangeSettings}
          onReset={onResetLayout}
          onClose={onCloseControls}
        />
      )}

      {/* Minimal Status Legend (Bottom Left) */}
      <div
        data-testid="constellation-legend"
        className="pointer-events-none absolute left-3 bottom-3 z-10 max-w-[82%] rounded-xl border border-slate-200/80 bg-white/92 px-3 py-1.5 text-[11px] text-slate-600 shadow-2xs backdrop-blur dark:border-slate-700 dark:bg-slate-900/92 dark:text-slate-300"
      >
        {!isProgressive && visualView === 'density' ? (
          <div className="flex items-center gap-2">
            <span className="font-semibold text-slate-700 dark:text-slate-100">{activeHeatMeta.label}</span>
            <span>{activeHeatMeta.lowLabel}</span>
            <div className="h-2 w-28 rounded-full" style={{ background: activeHeatMeta.gradientCss }} />
            <span>{activeHeatMeta.highLabel}</span>
          </div>
        ) : isProgressive && !focusedCommunityId ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
            <span className="font-medium text-slate-700 dark:text-slate-200">点击主题区域展开知识点</span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-emerald-500" /> 已掌握
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-indigo-500" /> 学习中
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-full bg-slate-300 dark:bg-slate-600" /> 未学习
            </span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full border border-slate-400 bg-white dark:bg-slate-800" /> 未学习
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full border border-indigo-500 bg-indigo-100" /> 已学习
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full bg-indigo-600" /> 已练习
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" /> 已掌握
            </span>
            <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400 font-medium">
              ◌ 待复习
            </span>
            <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400 font-medium">
              ★ 必考
            </span>
          </div>
        )}
      </div>

      {/* Subtle Zoom Readout (Bottom Right) */}
      <div
        data-testid="constellation-zoom-readout"
        className="pointer-events-none absolute right-3 bottom-3 z-10 rounded-lg border border-slate-200/80 bg-white/90 px-2 py-1 text-[11px] font-mono font-semibold text-slate-500 backdrop-blur dark:border-slate-700 dark:bg-slate-900/90 dark:text-slate-400"
      >
        {Math.round(viewport.scale * 100)}%
      </div>

      {/* Level 1 Cluster Hover Tooltip */}
      {isProgressive && !focusedCommunityId && hoveredOverviewCluster && hoverScreenPos && canvasMetrics && (
        <div
          className="pointer-events-none absolute z-30 w-60 rounded-xl border border-slate-200 bg-white/95 p-3 text-xs shadow-lg backdrop-blur dark:border-slate-700 dark:bg-slate-900/95"
          style={{
            left: Math.min(canvasMetrics.width - 252, Math.max(12, hoverScreenPos.x + 16)),
            top: Math.min(canvasMetrics.height - 140, Math.max(12, hoverScreenPos.y - 12)),
          }}
        >
          <div className="flex items-center gap-1.5 font-bold text-slate-900 dark:text-white">
            <span
              className="h-2.5 w-2.5 rounded-full shrink-0"
              style={{ backgroundColor: getClusterColor(hoveredOverviewCluster.community.colorIndex).hex }}
            />
            <span className="truncate">{hoveredOverviewCluster.community.label}</span>
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300">
            <span>
              已学 <strong>{hoveredOverviewCluster.litKps}</strong>/{hoveredOverviewCluster.totalKps}
            </span>
            <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
              已掌握 {hoveredOverviewCluster.masteredKps}
            </span>
            {hoveredOverviewCluster.needsReviewCount > 0 && (
              <span className="text-amber-600 dark:text-amber-400 font-semibold">
                待复习 {hoveredOverviewCluster.needsReviewCount}
              </span>
            )}
          </div>
          {hoveredOverviewCluster.community.topKeywords.length > 0 && (
            <div className="mt-2 line-clamp-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
              包含：{hoveredOverviewCluster.community.topKeywords.slice(0, 3).join('、')}
            </div>
          )}
          <div className="mt-1.5 text-[10px] font-semibold text-indigo-600 dark:text-indigo-400">
            点击展开查看内部知识点 →
          </div>
        </div>
      )}

      {/* Level 2/3 & Academic Node Hover Tooltip */}
      {hoveredNode && hoverScreenPos && canvasMetrics && (
        <div
          className="pointer-events-none absolute z-30 w-56 rounded-xl border border-slate-200 bg-white/95 p-2.5 text-xs shadow-lg backdrop-blur dark:border-slate-700 dark:bg-slate-900/95"
          style={{
            left: Math.min(canvasMetrics.width - 236, Math.max(12, hoverScreenPos.x + 14)),
            top: Math.min(canvasMetrics.height - 110, Math.max(12, hoverScreenPos.y - 10)),
          }}
        >
          <div className="flex items-center justify-between gap-1 font-bold text-slate-900 dark:text-white">
            <span className="truncate">{cleanKnowledgeTitle(hoveredNode.name)}</span>
            {hoveredNode.isMustExam && <span className="text-amber-500 shrink-0">★</span>}
          </div>
          <div className="mt-1 flex items-center justify-between text-[11px]">
            <span className="font-medium text-indigo-600 dark:text-indigo-400">
              {STAGE_COLORS[hoveredNode.lightingStage]?.label}
            </span>
            <span className="font-semibold text-slate-800 dark:text-slate-100">
              掌握 {hoveredNode.masteryLevel}%
            </span>
          </div>
          <div className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
            关联题 {hoveredNode.linkedQuestionCount} · 错题 {hoveredNode.activeMistakeCount} · 点击查看详情
          </div>
        </div>
      )}
    </div>
  );
};
