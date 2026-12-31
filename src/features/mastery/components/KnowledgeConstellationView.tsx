import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Compass, Loader2, Play, Route } from 'lucide-react';
import type {
  KpGraphFilter,
  KpGraphHeatMode,
  KpGraphMode,
  KpGraphNode,
  KpGraphPayload,
  KpGraphVisualView,
  KpReviewPathStep,
} from '../../../shared/types';
import { useAiPageContext, useRegisterAiPageContext } from '../../ai-agent';
import { masteryApi } from '../api';
import { cleanKnowledgeTitle } from '../graph/clusterNaming';
import {
  DEFAULT_GRAPH_SETTINGS,
  exportHighResGraphPng,
  STAGE_COLORS,
  type AcademicRenderState,
  type GraphVisualSettings,
} from '../graph/constellationRenderer';
import { computeCenteredViewport, type GraphViewport } from '../graph/viewportManager';
import { useCanvasViewportSize } from '../hooks/useCanvasViewportSize';
import { useConstellationData } from '../hooks/useConstellationData';
import { useConstellationNavigation } from '../hooks/useConstellationNavigation';
import { useGraphGestures } from '../hooks/useGraphGestures';
import { useGraphViewportController } from '../hooks/useGraphViewportController';
import { AdminGraphToolbar } from './AdminGraphToolbar';
import { ClusterSummaryDrawer } from './ClusterSummaryDrawer';
import { ConstellationCanvasStage } from './ConstellationCanvasStage';
import { ConstellationHeader } from './ConstellationHeader';
import { KpDetailDrawer } from './KpDetailDrawer';
import { TimelinePlaybackBar } from './TimelinePlaybackBar';

interface KnowledgeConstellationViewProps {
  courseId: string;
  courseName: string;
  isAdmin?: boolean;
  onJumpToChapter: (chapterId: string) => void;
  onJumpToDrill: (params: { kpId?: string; chapterId?: string; mode?: 'normal' | 'skim' }) => void;
  onJumpToMistakes: () => void;
  onJumpToMemorize?: () => void;
  onAddToTodayPlan?: (node: KpGraphNode) => void;
}

function detectCurrentTheme(): 'light' | 'dark' | 'eyecare' {
  const attr = document.documentElement.getAttribute('data-theme');
  if (attr === 'dark') return 'dark';
  if (attr === 'eyecare') return 'eyecare';
  return 'light';
}

const VIEW_LABELS: Record<KpGraphVisualView, string> = {
  network: '网络聚类',
  overlay: '学习进度',
  density: '掌握热力',
  timeline: '复习演化',
};

/**
 * Clean 3-Level Progressive Knowledge Constellation orchestrator.
 * Data/layouts, HiDPI canvas sizing, viewport animation, unified Pointer Events gestures,
 * and Canvas rendering live in dedicated modules.
 */
export const KnowledgeConstellationView: React.FC<KnowledgeConstellationViewProps> = ({
  courseId,
  courseName,
  isAdmin = false,
  onJumpToChapter,
  onJumpToDrill,
  onJumpToMistakes,
  onJumpToMemorize,
  onAddToTodayPlan,
}) => {
  const { openTeacher } = useAiPageContext();

  const [includeOutOfScope, setIncludeOutOfScope] = useState(false);
  const [adminAdvancedOpen, setAdminAdvancedOpen] = useState(false);
  const [academicMode, setAcademicMode] = useState(false);
  const [visualView, setVisualView] = useState<KpGraphVisualView>('network');
  const [heatMode, setHeatMode] = useState<KpGraphHeatMode>('weakness');
  const [mode, setMode] = useState<KpGraphMode>('all');
  const [filter, setFilter] = useState<KpGraphFilter>('all');
  const [controlsOpen, setControlsOpen] = useState(false);
  const [settings, setSettings] = useState<GraphVisualSettings>(DEFAULT_GRAPH_SETTINGS);
  const [focusedCommunityId, setFocusedCommunityId] = useState<string | null>(null);

  const [fullscreen, setFullscreen] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark' | 'eyecare'>(detectCurrentTheme);
  const [extractingAi, setExtractingAi] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [activePathIndex, setActivePathIndex] = useState<number | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const prefsSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isProgressive = !isAdmin || !academicMode;

  const scheduleSavePrefs = useCallback(
    (patch: Parameters<typeof masteryApi.saveGraphPrefs>[1]) => {
      if (prefsSaveTimerRef.current) clearTimeout(prefsSaveTimerRef.current);
      prefsSaveTimerRef.current = setTimeout(() => {
        void masteryApi.saveGraphPrefs(courseId, patch).catch(() => {});
      }, 450);
    },
    [courseId]
  );

  const handleCourseInitialized = useCallback((prefs: KpGraphPayload['prefs']) => {
    setMode(prefs.graphMode || 'all');
  }, []);

  const handleErrorNotice = useCallback((text: string) => {
    setNotice({ type: 'err', text });
  }, []);

  // Measure live CSS dimensions & pixel-budget DPR (unclamped on 1080P/2K/4K fullscreen)
  const [hasGraphFlag, setHasGraphFlag] = useState(false);
  const canvasMetrics = useCanvasViewportSize(containerRef, [
    hasGraphFlag,
    courseId,
    fullscreen,
    focusedCommunityId,
    adminAdvancedOpen,
  ]);

  const data = useConstellationData({
    courseId,
    includeOutOfScope,
    isAdmin,
    adminAdvancedOpen,
    isProgressive,
    visualView,
    heatMode,
    mode,
    filter,
    settings,
    focusedCommunityId,
    canvasMetrics,
    theme,
    onCourseInitialized: handleCourseInitialized,
    onErrorNotice: handleErrorNotice,
  });

  const {
    graph,
    loading,
    loadGraph,
    setCustomClusterLabels,
    customPositionsRef,
    setCustomPositions,
    pulseProgress,
    communityResult,
    visibleNodeIds,
    overviewLayout,
    selectedCommunity,
    selectedCommunityMembers,
    expandedClusterLayout,
    academicLayout,
    cachedHeatmap,
    timelineRange,
    setTimelineRange,
    timelineDates,
    timelineIdx,
    setTimelineIdx,
    timelinePlaying,
    setTimelinePlaying,
    timelineReplay,
  } = data;

  const hasNodes = Boolean(graph && graph.nodes.length > 0);
  useEffect(() => {
    setHasGraphFlag(hasNodes);
  }, [hasNodes]);

  useEffect(() => {
    if (!isAdmin) {
      setAdminAdvancedOpen(false);
      setAcademicMode(false);
      setControlsOpen(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    setTheme(detectCurrentTheme());
    const obs = new MutationObserver(() => setTheme(detectCurrentTheme()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  // Viewport & Animation Controller
  const activeBounds = useMemo(() => {
    if (isProgressive) {
      if (focusedCommunityId && expandedClusterLayout) return expandedClusterLayout.bounds;
      return overviewLayout?.bounds || null;
    }
    return academicLayout?.bounds || null;
  }, [isProgressive, focusedCommunityId, expandedClusterLayout, overviewLayout, academicLayout]);

  const activeFitOptions = useMemo(
    () => ({
      topOffset: isProgressive && focusedCommunityId ? 54 : 18,
      bottomOffset: 44,
      minScale: 0.42,
      maxScale: isProgressive && !focusedCommunityId ? 1.18 : 1.32,
    }),
    [isProgressive, focusedCommunityId]
  );

  const persistViewport = useCallback((vp: GraphViewport) => scheduleSavePrefs({ viewport: vp }), [scheduleSavePrefs]);

  const {
    viewport,
    viewportRef,
    setViewportImmediate,
    animateTo,
    cancelAnimation,
    markUserInteracted,
    resetInteractionForLevel,
    zoomBy,
    fitCurrent,
  } = useGraphViewportController({
    courseId,
    activeBounds,
    canvasMetrics,
    savedViewport: graph?.prefs.viewport,
    focusedCommunityId,
    fitOptions: activeFitOptions,
    onPersistViewport: persistViewport,
  });

  const {
    selectedNodeId,
    setSelectedNodeId,
    hoveredClusterId,
    setHoveredClusterId,
    hoveredNodeId,
    setHoveredNodeId,
    hoverScreenPos,
    setHoverScreenPos,
    focusedNeighborhoodIds,
    setFocusedNeighborhoodIds,
    clusterSummaryOpen,
    setClusterSummaryOpen,
    clearHover,
    enterCluster,
    returnToOverview,
    focusNodeById,
  } = useConstellationNavigation({
    courseId,
    isAdmin,
    isProgressive,
    fullscreen,
    setFullscreen,
    focusedCommunityId,
    setFocusedCommunityId,
    graph,
    communityResult,
    visibleNodeIds,
    overviewLayout,
    academicLayout,
    canvasMetrics,
    viewportRef,
    setViewportImmediate,
    animateTo,
    resetInteractionForLevel,
    persistViewport,
  });

  const selectedNode = useMemo(
    () => (graph && selectedNodeId ? graph.nodes.find((n) => n.id === selectedNodeId) || null : null),
    [graph, selectedNodeId]
  );
  const hoveredNode = useMemo(
    () => (graph && hoveredNodeId ? graph.nodes.find((n) => n.id === hoveredNodeId) || null : null),
    [graph, hoveredNodeId]
  );
  const hoveredOverviewCluster = useMemo(
    () => (overviewLayout && hoveredClusterId ? overviewLayout.clusterById.get(hoveredClusterId) || null : null),
    [overviewLayout, hoveredClusterId]
  );

  useRegisterAiPageContext({
    pageId: 'kpmap',
    pageTitle: '知识图谱',
    courseId,
    courseName,
    knowledgePointId: selectedNode?.id || null,
    knowledgePointName: selectedNode ? cleanKnowledgeTitle(selectedNode.name) : null,
    currentAction: selectedNode
      ? `正在知识图谱查看考点「${cleanKnowledgeTitle(selectedNode.name)}」`
      : selectedCommunity
        ? `正在知识图谱查看知识主题「${selectedCommunity.label}」`
        : `正在浏览「${courseName}」知识图谱总览`,
  });

  const { handlers: pointerHandlers } = useGraphGestures({
    canvasRef,
    canvasMetrics,
    viewportRef,
    isProgressive,
    focusedCommunityId,
    overviewLayout,
    expandedClusterLayout,
    academicLayout,
    visibleNodeIds,
    settings,
    visualView,
    onCancelAnimation: cancelAnimation,
    onMarkUserInteracted: markUserInteracted,
    onViewportChange: setViewportImmediate,
    onPersistViewport: persistViewport,
    onNodeDragMove: (nodeId, worldPos) => setCustomPositions((prev) => ({ ...prev, [nodeId]: worldPos })),
    onNodeDragEnd: () => scheduleSavePrefs({ nodePositions: customPositionsRef.current }),
    onHoverCluster: (cid, pos) => {
      setHoveredNodeId(null);
      setHoveredClusterId(cid);
      setHoverScreenPos(pos);
    },
    onHoverNode: (nid, pos) => {
      setHoveredClusterId(null);
      setHoveredNodeId(nid);
      setHoverScreenPos(pos);
    },
    onClearHover: clearHover,
    onClickCluster: (commId, openAdminDrawer) => enterCluster(commId, Boolean(openAdminDrawer)),
    onClickNode: (nodeId) => {
      setSelectedNodeId(nodeId);
      setClusterSummaryOpen(false);
      if (!isProgressive) {
        setFocusedCommunityId(null);
        setFocusedNeighborhoodIds(null);
      }
    },
    onClickBlank: () => {
      if (isProgressive) {
        if (selectedNodeId) setSelectedNodeId(null);
        else if (focusedCommunityId) returnToOverview();
      } else {
        setSelectedNodeId(null);
        setFocusedCommunityId(null);
        setFocusedNeighborhoodIds(null);
        setClusterSummaryOpen(false);
      }
    },
  });

  const academicRenderState = useMemo<AcademicRenderState | null>(() => {
    if (isProgressive || !academicLayout || !graph || !canvasMetrics) return null;
    return {
      layout: academicLayout,
      edges: graph.edges,
      viewport,
      width: canvasMetrics.width,
      height: canvasMetrics.height,
      theme,
      visualView,
      heatMode,
      settings,
      visibleNodeIds,
      selectedNodeId,
      hoveredNodeId,
      focusedCommunityId,
      focusedNeighborhoodIds,
      reviewPath: graph.reviewPath,
      showReviewPath: mode === 'path',
      timelineOverrides: timelineReplay?.overrides || null,
      pulseProgress,
      cachedHeatmap,
    };
  }, [isProgressive, academicLayout, graph, canvasMetrics, viewport, theme, visualView, heatMode, settings, visibleNodeIds, selectedNodeId, hoveredNodeId, focusedCommunityId, focusedNeighborhoodIds, mode, timelineReplay, pulseProgress, cachedHeatmap]);

  const handleResetLayout = () => {
    setCustomPositions({});
    setSettings(DEFAULT_GRAPH_SETTINGS);
    setFocusedCommunityId(null);
    setSelectedNodeId(null);
    setFocusedNeighborhoodIds(null);
    setClusterSummaryOpen(false);
    resetInteractionForLevel();
    scheduleSavePrefs({ nodePositions: {}, viewport: null });
    setTimeout(() => {
      if (!canvasMetrics) return;
      const b = isProgressive ? overviewLayout?.bounds : academicLayout?.bounds;
      if (b) animateTo(computeCenteredViewport(b, canvasMetrics.width, canvasMetrics.height, activeFitOptions), 260);
    }, 30);
  };

  const handleExportPng = () => {
    if (academicRenderState) {
      exportHighResGraphPng(academicRenderState, courseName, VIEW_LABELS[visualView]);
      setNotice({ type: 'ok', text: `已导出高清知识图谱 PNG（${VIEW_LABELS[visualView]}）` });
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = `ExamCraft-知识图谱-${courseName}.png`;
    a.click();
    setNotice({ type: 'ok', text: '已导出高清知识图谱 PNG' });
  };

  const handleExtractAiRelations = async () => {
    setExtractingAi(true);
    setNotice(null);
    try {
      const res = await masteryApi.extractRelationsWithAi(courseId);
      setNotice({ type: 'ok', text: `AI 知识关联提取完成：新增 ${res.inserted} 条待审核关系（当前共 ${res.totalRelations} 条）。` });
      await loadGraph(true);
    } catch (err) {
      setNotice({ type: 'err', text: `AI 提取知识关联失败：${(err as Error).message}` });
    } finally {
      setExtractingAi(false);
    }
  };

  const handleStartReviewPath = (step?: KpReviewPathStep) => {
    const target = step || graph?.reviewPath[0];
    if (!target) return;
    setActivePathIndex(target.step - 1);
    if (target.suggestedMode === 'mistakes') onJumpToMistakes();
    else if (target.suggestedMode === 'skim') onJumpToDrill({ kpId: target.kpId, mode: 'skim' });
    else if (target.suggestedMode === 'guide') {
      const n = graph?.nodes.find((x) => x.id === target.kpId);
      if (n?.chapterId) onJumpToChapter(n.chapterId);
      else onJumpToDrill({ kpId: target.kpId, mode: 'normal' });
    } else onJumpToDrill({ kpId: target.kpId, mode: 'normal' });
  };

  if (loading && !graph) {
    return (
      <div className="flex h-[540px] items-center justify-center rounded-2xl border border-slate-200 bg-white text-sm text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
        <Loader2 className="mr-2 h-5 w-5 animate-spin text-indigo-600" />
        正在加载知识图谱...
      </div>
    );
  }

  if (!graph || graph.nodes.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center space-y-2 dark:border-slate-700 dark:bg-slate-900">
        <Compass className="mx-auto h-10 w-10 text-slate-300" />
        <div className="text-base font-bold text-slate-700 dark:text-slate-200">当前课程尚未建立知识点体系</div>
        <p className="text-xs text-slate-400">
          {isAdmin ? '请先上传教材/考纲或点击上方「一键同步考纲并修复关联」。' : '等待课程知识点导入完成后即可在此查看复习地图。'}
        </p>
      </div>
    );
  }

  const communities = communityResult?.communities || [];

  return (
    <div
      data-testid="knowledge-constellation-view"
      data-graph-level={selectedNodeId ? 'kp' : focusedCommunityId ? 'cluster' : 'overview'}
      className={fullscreen ? 'fixed inset-0 z-50 flex flex-col gap-2.5 bg-slate-50 p-3 dark:bg-slate-950 overflow-hidden' : 'space-y-2.5'}
    >
      <ConstellationHeader
        progress={graph.progress}
        nodes={graph.nodes}
        communityByNodeId={communityResult?.communityByNodeId || new Map()}
        fullscreen={fullscreen}
        isAdmin={isAdmin}
        adminAdvancedOpen={adminAdvancedOpen}
        onSelectSearchNode={(n) => focusNodeById(n.id)}
        onZoomIn={() => zoomBy(1.22)}
        onZoomOut={() => zoomBy(0.82)}
        onFitAll={fitCurrent}
        onToggleFullscreen={() => setFullscreen((v) => !v)}
        onToggleAdminAdvanced={() => setAdminAdvancedOpen((v) => !v)}
      />

      {isAdmin && adminAdvancedOpen && (
        <AdminGraphToolbar
          academicMode={academicMode}
          visualView={visualView}
          heatMode={heatMode}
          mode={mode}
          filter={filter}
          includeOutOfScope={includeOutOfScope}
          controlsOpen={controlsOpen}
          settings={settings}
          clusteringMethod={communityResult?.method || 'chapter_fallback'}
          modularity={communityResult?.modularity || 0}
          communities={communities}
          edgeCount={graph.edges.length}
          extractingAi={extractingAi}
          onChangeAcademicMode={(next) => {
            setAcademicMode(next);
            resetInteractionForLevel();
            setSelectedNodeId(null);
            setFocusedCommunityId(null);
            setClusterSummaryOpen(false);
          }}
          onChangeVisualView={setVisualView}
          onChangeHeatMode={setHeatMode}
          onChangeMode={(m) => {
            setMode(m);
            scheduleSavePrefs({ graphMode: m });
          }}
          onChangeFilter={setFilter}
          onToggleOutOfScope={setIncludeOutOfScope}
          onToggleHulls={() => setSettings((s) => ({ ...s, showClusterHulls: !s.showClusterHulls }))}
          onToggleControls={() => setControlsOpen((v) => !v)}
          onResetLayout={handleResetLayout}
          onExportPng={handleExportPng}
          onExtractAiRelations={() => void handleExtractAiRelations()}
        />
      )}

      {!isProgressive && visualView === 'timeline' && (
        <TimelinePlaybackBar
          range={timelineRange}
          dates={timelineDates}
          currentIndex={timelineIdx}
          playing={timelinePlaying}
          totalKps={graph.nodes.length}
          litAtDateCount={timelineReplay?.litCount ?? 0}
          masteredAtDateCount={timelineReplay?.masteredCount ?? 0}
          minDate={graph.timelineBounds?.minDate ?? null}
          maxDate={graph.timelineBounds?.maxDate ?? null}
          totalEvents={graph.timelineBounds?.totalEvents ?? 0}
          onChangeRange={setTimelineRange}
          onChangeIndex={(idx) => {
            setTimelinePlaying(false);
            setTimelineIdx(idx);
          }}
          onTogglePlay={() => {
            if (!timelinePlaying && timelineIdx >= timelineDates.length - 1) setTimelineIdx(0);
            setTimelinePlaying((v) => !v);
          }}
          onReset={() => {
            setTimelinePlaying(false);
            setTimelineIdx(0);
          }}
        />
      )}

      {!isProgressive && mode === 'path' && graph.reviewPath.length > 0 && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50/80 px-4 py-2.5 dark:border-amber-900/60 dark:bg-amber-950/40 space-y-2 shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold text-amber-900 dark:text-amber-200">
              <Route className="h-4 w-4 text-amber-600" />
              推荐复习路径（共 {graph.reviewPath.length} 步）
            </div>
            <button
              type="button"
              data-testid="start-review-path-btn"
              onClick={() => handleStartReviewPath()}
              className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1 text-xs font-bold text-white hover:bg-amber-700"
            >
              <Play className="h-3 w-3" /> 开始此路径
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {graph.reviewPath.slice(0, 8).map((step, idx) => (
              <React.Fragment key={step.kpId}>
                <button
                  type="button"
                  onClick={() => {
                    setActivePathIndex(idx);
                    focusNodeById(step.kpId);
                  }}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-semibold ${
                    activePathIndex === idx
                      ? 'border-amber-500 bg-amber-600 text-white'
                      : 'border-amber-200 bg-white text-amber-900 hover:bg-amber-100'
                  }`}
                >
                  {step.step}. {cleanKnowledgeTitle(step.kpName)}
                </button>
                {idx < Math.min(7, graph.reviewPath.length - 1) && <span className="text-amber-500">→</span>}
              </React.Fragment>
            ))}
          </div>
        </div>
      )}

      {notice && (
        <div
          className={`rounded-xl border px-3.5 py-2 text-xs font-medium shrink-0 ${
            notice.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-300'
              : 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-900 dark:bg-rose-950/50 dark:text-rose-300'
          }`}
        >
          {notice.text}
        </div>
      )}

      <div className={`flex flex-col lg:flex-row gap-3 ${fullscreen ? 'flex-1 min-h-0' : ''}`}>
        <ConstellationCanvasStage
          containerRef={containerRef}
          canvasRef={canvasRef}
          canvasMetrics={canvasMetrics}
          fullscreen={fullscreen}
          isAdmin={isAdmin}
          isProgressive={isProgressive}
          theme={theme}
          viewport={viewport}
          visualView={visualView}
          heatMode={heatMode}
          settings={settings}
          controlsOpen={controlsOpen}
          clusteringMethod={communityResult?.method || 'chapter_fallback'}
          modularity={communityResult?.modularity || 0}
          communityCount={communities.length}
          focusedCommunityId={focusedCommunityId}
          selectedCommunity={selectedCommunity}
          selectedNodeId={selectedNodeId}
          hoveredClusterId={hoveredClusterId}
          hoveredNodeId={hoveredNodeId}
          hoveredOverviewCluster={hoveredOverviewCluster}
          hoveredNode={hoveredNode}
          hoverScreenPos={hoverScreenPos}
          overviewLayout={overviewLayout}
          expandedClusterLayout={expandedClusterLayout}
          academicRenderState={academicRenderState}
          pulseProgress={pulseProgress}
          pointerHandlers={pointerHandlers}
          onReturnToOverview={returnToOverview}
          onToggleClusterSummary={() => setClusterSummaryOpen((v) => !v)}
          onChangeSettings={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
          onResetLayout={handleResetLayout}
          onCloseControls={() => setControlsOpen(false)}
        />

        {(selectedNode || (isAdmin && clusterSummaryOpen && selectedCommunity)) && (
          <div
            onClick={() => {
              setSelectedNodeId(null);
              setClusterSummaryOpen(false);
            }}
            className="fixed inset-0 z-30 bg-slate-900/30 backdrop-blur-[1px] lg:hidden"
          />
        )}

        {selectedNode ? (
          <KpDetailDrawer
            courseId={courseId}
            courseName={courseName}
            node={selectedNode}
            community={communityResult?.communityByNodeId.get(selectedNode.id) || null}
            isBridgeNode={communityResult?.bridgeNodeIds.has(selectedNode.id) || false}
            allNodes={graph.nodes}
            edges={graph.edges}
            isAdmin={isAdmin}
            onClose={() => setSelectedNodeId(null)}
            onFocusNode={focusNodeById}
            onFocusCommunity={(cid) => enterCluster(cid, false)}
            onJumpToChapter={onJumpToChapter}
            onJumpToDrill={onJumpToDrill}
            onJumpToMistakes={onJumpToMistakes}
            onJumpToMemorize={onJumpToMemorize}
            onAddToTodayPlan={onAddToTodayPlan}
            onAskAiTeacher={(n) => {
              openTeacher({
                message: `请结合知识图谱分析考点「${cleanKnowledgeTitle(n.name)}」：当前阶段为「${
                  STAGE_COLORS[n.lightingStage]?.label
                }」、掌握度 ${n.masteryLevel}%、活跃错题 ${n.activeMistakeCount} 道。它和周围前置/后续考点有什么关联？我下一步应该怎么高效突破？`,
                autoSend: true,
                pageContextOverride: {
                  pageId: 'kpmap',
                  pageTitle: '知识图谱',
                  courseId,
                  courseName,
                  knowledgePointId: n.id,
                  knowledgePointName: cleanKnowledgeTitle(n.name),
                },
              });
            }}
            onRefreshGraph={() => loadGraph(true)}
          />
        ) : isAdmin && clusterSummaryOpen && selectedCommunity ? (
          <ClusterSummaryDrawer
            courseId={courseId}
            community={selectedCommunity}
            members={selectedCommunityMembers}
            clusteringMethod={communityResult?.method || 'chapter_fallback'}
            isAdmin={isAdmin}
            onClose={() => setClusterSummaryOpen(false)}
            onSelectNode={focusNodeById}
            onJumpToDrill={onJumpToDrill}
            onClusterLabelSaved={(labels) => setCustomClusterLabels(labels)}
          />
        ) : null}
      </div>
    </div>
  );
};
