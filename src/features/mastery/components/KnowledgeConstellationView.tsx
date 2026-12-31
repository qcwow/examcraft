import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Compass, Loader2, Play, Route, Settings2 } from 'lucide-react';
import type {
  KpGraphFilter,
  KpGraphHeatMode,
  KpGraphMode,
  KpGraphNode,
  KpGraphPayload,
  KpGraphVisualView,
  KpLightingStage,
  KpReviewPathStep,
  KpTimelineRange,
} from '../../../shared/types';
import { useAiPageContext, useRegisterAiPageContext } from '../../ai-agent';
import { masteryApi } from '../api';
import { cleanKnowledgeTitle } from '../graph/clusterNaming';
import { detectKnowledgeCommunities } from '../graph/communityDetection';
import {
  buildCachedHeatmap,
  DEFAULT_GRAPH_SETTINGS,
  exportHighResGraphPng,
  getClusterColor,
  hitTestAcademicGraph,
  hitTestProgressiveCluster,
  hitTestProgressiveOverview,
  renderAcademicGraphCanvas,
  renderProgressiveClusterCanvas,
  renderProgressiveOverviewCanvas,
  STAGE_COLORS,
  type AcademicRenderState,
  type GraphViewport,
  type GraphVisualSettings,
  type TimelineNodeOverride,
} from '../graph/constellationRenderer';
import { HEAT_MODE_META } from '../graph/densityHeatmap';
import { computeFocusRectViewport, computeOrganicNetworkLayout } from '../graph/organicLayout';
import {
  computeClusterOverviewLayout,
  computeExpandedClusterLayout,
  type OverviewClusterNode,
} from '../graph/overviewLayout';
import {
  animateViewportTransition,
  computeCenteredViewport,
  isViewportCompatibleWithBounds,
} from '../graph/viewportManager';
import { AdminGraphToolbar } from './AdminGraphToolbar';
import { ClusterSummaryDrawer } from './ClusterSummaryDrawer';
import { ConstellationHeader } from './ConstellationHeader';
import { GraphControlsPanel } from './GraphControlsPanel';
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

const STAGE_ORDER: Record<KpLightingStage, number> = {
  unlearned: 0,
  read: 1,
  skimmed: 2,
  practiced: 3,
  basic_mastery: 4,
  proficient: 5,
};

function subtractDaysIso(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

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

  const [graph, setGraph] = useState<KpGraphPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [includeOutOfScope, setIncludeOutOfScope] = useState(false);

  // Admin-only advanced analysis state (default false so BOTH students & admins land in clean 3-level map!)
  const [adminAdvancedOpen, setAdminAdvancedOpen] = useState(false);
  const [academicMode, setAcademicMode] = useState(false);
  const [visualView, setVisualView] = useState<KpGraphVisualView>('network');
  const [heatMode, setHeatMode] = useState<KpGraphHeatMode>('weakness');
  const [timelineRange, setTimelineRange] = useState<KpTimelineRange>('all');
  const [timelineIdx, setTimelineIdx] = useState(0);
  const [timelinePlaying, setTimelinePlaying] = useState(false);
  const [mode, setMode] = useState<KpGraphMode>('all');
  const [filter, setFilter] = useState<KpGraphFilter>('all');
  const [controlsOpen, setControlsOpen] = useState(false);
  const [settings, setSettings] = useState<GraphVisualSettings>(DEFAULT_GRAPH_SETTINGS);
  const [customClusterLabels, setCustomClusterLabels] = useState<Record<string, string>>({});
  const [clusterSummaryOpen, setClusterSummaryOpen] = useState(false);

  // 3-Level Progressive Navigation State:
  // Level 1 Overview: focusedCommunityId === null && selectedNodeId === null
  // Level 2 Cluster Detail: focusedCommunityId !== null && selectedNodeId === null
  // Level 3 KP Detail: selectedNodeId !== null (parent focusedCommunityId auto-expanded)
  const [focusedCommunityId, setFocusedCommunityId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [hoveredClusterId, setHoveredClusterId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoverScreenPos, setHoverScreenPos] = useState<{ x: number; y: number } | null>(null);
  const [focusedNeighborhoodIds, setFocusedNeighborhoodIds] = useState<Set<string> | null>(null);

  const [fullscreen, setFullscreen] = useState(false);
  const [customPositions, setCustomPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [viewport, setViewport] = useState<GraphViewport>({ x: 0, y: 0, scale: 1 });
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number } | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark' | 'eyecare'>(detectCurrentTheme);

  const [extractingAi, setExtractingAi] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [activePathIndex, setActivePathIndex] = useState<number | null>(null);
  const [pulseProgress, setPulseProgress] = useState(1);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const initializedCourseRef = useRef<string | null>(null);
  const prefsSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  // Track whether user has manually panned/zoomed in the current level; reset on course/level switch or fit-all
  const userInteractedRef = useRef(false);
  const savedPrefConsumedRef = useRef(false);
  const animCancelRef = useRef<(() => void) | null>(null);

  const dragRef = useRef<{
    kind: 'pan' | 'node';
    startX: number;
    startY: number;
    origVpX: number;
    origVpY: number;
    nodeId?: string;
    moved: boolean;
  } | null>(null);
  const pinchRef = useRef<{
    dist: number;
    midX: number;
    midY: number;
    origScale: number;
    origX: number;
    origY: number;
  } | null>(null);

  const isProgressive = !isAdmin || !academicMode;

  const cancelViewportAnim = useCallback(() => {
    if (animCancelRef.current) {
      animCancelRef.current();
      animCancelRef.current = null;
    }
  }, []);

  const smoothMoveViewport = useCallback(
    (target: GraphViewport, durationMs = 280) => {
      cancelViewportAnim();
      animCancelRef.current = animateViewportTransition(
        viewportRef.current,
        target,
        durationMs,
        (vp) => setViewport(vp),
        () => {
          animCancelRef.current = null;
        }
      );
    },
    [cancelViewportAnim]
  );

  useEffect(() => () => cancelViewportAnim(), [cancelViewportAnim]);

  // If user switches from admin to student role, force clean progressive mode
  useEffect(() => {
    if (!isAdmin) {
      setAdminAdvancedOpen(false);
      setAcademicMode(false);
      setControlsOpen(false);
      setClusterSummaryOpen(false);
    }
  }, [isAdmin]);

  // Reset progressive state cleanly whenever switching courses so new course renders immediately centered
  useEffect(() => {
    cancelViewportAnim();
    setFocusedCommunityId(null);
    setSelectedNodeId(null);
    setHoveredClusterId(null);
    setHoveredNodeId(null);
    setFocusedNeighborhoodIds(null);
    setClusterSummaryOpen(false);
    userInteractedRef.current = false;
    savedPrefConsumedRef.current = false;
  }, [courseId, cancelViewportAnim]);

  const loadGraph = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const data = await masteryApi.getGraph(courseId, includeOutOfScope);
        setGraph(data);
        setCustomClusterLabels(data.customClusterLabels || {});
        if (initializedCourseRef.current !== courseId) {
          initializedCourseRef.current = courseId;
          setMode(data.prefs.graphMode || 'all');
          setCustomPositions(data.prefs.nodePositions || {});
          setSelectedNodeId(null);
          setFocusedCommunityId(null);
          setFocusedNeighborhoodIds(null);
          setHoveredClusterId(null);
          setHoveredNodeId(null);
          setClusterSummaryOpen(false);
          userInteractedRef.current = false;
          savedPrefConsumedRef.current = false;
        }
        if (data.nodes.some((n) => n.isNewlyLit)) {
          setPulseProgress(0);
        }
      } catch (err) {
        setNotice({ type: 'err', text: `加载知识图谱失败：${(err as Error).message}` });
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [courseId, includeOutOfScope]
  );

  useEffect(() => {
    void loadGraph(false);
  }, [loadGraph]);

  // Single-shot pulse for newly lit nodes
  useEffect(() => {
    if (pulseProgress >= 1) return;
    const start = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / 1200);
      setPulseProgress(p);
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [pulseProgress === 0]);

  // Observe app's own data-theme attribute (strictly decoupled from OS prefers-color-scheme!)
  useEffect(() => {
    setTheme(detectCurrentTheme());
    const obs = new MutationObserver(() => setTheme(detectCurrentTheme()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  const hasGraphNodes = Boolean(graph && graph.nodes.length > 0);

  // Measure actual container size dynamically (initial mount after loading, course switch, window resize, sidebar toggle, fullscreen, drawer open/close)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const nextW = Math.max(260, Math.floor(rect.width));
      const nextH = Math.max(380, Math.min(1100, Math.floor(rect.height)));
      setCanvasSize((prev) =>
        prev && prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }
      );
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasGraphNodes, courseId, fullscreen, selectedNodeId, focusedCommunityId, clusterSummaryOpen, adminAdvancedOpen]);

  const scheduleSavePrefs = useCallback(
    (patch: Parameters<typeof masteryApi.saveGraphPrefs>[1]) => {
      if (prefsSaveTimerRef.current) clearTimeout(prefsSaveTimerRef.current);
      prefsSaveTimerRef.current = setTimeout(() => {
        void masteryApi.saveGraphPrefs(courseId, patch).catch(() => {});
      }, 450);
    },
    [courseId]
  );

  // 1. Louvain Weighted Community Detection with clean natural cluster labels
  const structureSignature = useMemo(() => {
    if (!graph) return '';
    return `${courseId}::${includeOutOfScope ? '1' : '0'}::${graph.nodes.map((n) => n.id).join(',')}::${graph.edges.length}`;
  }, [courseId, includeOutOfScope, graph?.nodes.length, graph?.edges.length]);

  const communityResult = useMemo(() => {
    if (!graph) return null;
    return detectKnowledgeCommunities(graph.nodes, graph.edges, {
      resolution: settings.resolution,
      minEdgeStrength: Math.min(0.45, settings.minEdgeStrength),
      customLabels: customClusterLabels,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [structureSignature, settings.resolution, settings.minEdgeStrength, customClusterLabels]);

  // Visible node filtering (always all in clean student mode; respects admin filter in advanced mode)
  const visibleNodeIds = useMemo(() => {
    if (!graph) return new Set<string>();
    const set = new Set<string>();
    const effectiveMode = isProgressive ? 'all' : mode;
    const effectiveFilter = isAdmin && adminAdvancedOpen ? filter : 'all';

    for (const n of graph.nodes) {
      let ok = true;
      if (effectiveMode === 'must_exam') ok = n.isMustExam || n.isHighFreq;
      else if (effectiveMode === 'weak') ok = n.isWeak || n.needsReview || !n.isLit || n.masteryLevel < 65;

      if (ok && effectiveFilter !== 'all') {
        if (effectiveFilter === 'must_exam') ok = n.isMustExam;
        else if (effectiveFilter === 'high_freq') ok = n.isHighFreq || n.isMustExam;
        else if (effectiveFilter === 'unlit') ok = !n.isLit;
        else if (effectiveFilter === 'skimmed_unpracticed') ok = n.lightingStage === 'skimmed';
        else if (effectiveFilter === 'unmastered')
          ok = n.lightingStage !== 'basic_mastery' && n.lightingStage !== 'proficient';
        else if (effectiveFilter === 'needs_review') ok = n.needsReview;
        else if (effectiveFilter === 'has_mistakes') ok = n.activeMistakeCount > 0;
        else if (effectiveFilter === 'no_questions') ok = n.linkedQuestionCount === 0;
      }
      if (ok) set.add(n.id);
    }
    return set;
  }, [graph, isProgressive, mode, isAdmin, adminAdvancedOpen, filter]);

  // 2. Progressive Level 1 Layout (aspect-ratio-matched balanced cluster islands)
  const aspectBucket = useMemo(() => {
    if (!canvasSize) return '16:10';
    const ratio = canvasSize.width / Math.max(260, canvasSize.height);
    if (ratio < 0.85) return 'portrait';
    if (ratio < 1.35) return 'square';
    return 'landscape';
  }, [canvasSize]);

  const overviewLayout = useMemo(() => {
    if (!graph || !communityResult || !canvasSize) return null;
    const filteredCommunities = communityResult.communities.filter((c) =>
      c.memberKpIds.some((id) => visibleNodeIds.has(id))
    );
    return computeClusterOverviewLayout(
      filteredCommunities,
      graph.nodes,
      graph.edges,
      communityResult.communityByNodeId,
      canvasSize.width,
      canvasSize.height
    );
    // Recompute overview layout smoothly when container orientation bucket changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, communityResult, visibleNodeIds, aspectBucket]);

  // 3. Progressive Level 2 Layout (spacious non-overlapping focused cluster)
  const selectedCommunity = useMemo(
    () =>
      communityResult && focusedCommunityId
        ? communityResult.communities.find((c) => c.communityId === focusedCommunityId) || null
        : null,
    [communityResult, focusedCommunityId]
  );

  const selectedCommunityMembers = useMemo(() => {
    if (!selectedCommunity || !graph) return [];
    const memberSet = new Set(selectedCommunity.memberKpIds);
    return graph.nodes.filter((n) => memberSet.has(n.id) && visibleNodeIds.has(n.id));
  }, [selectedCommunity, graph, visibleNodeIds]);

  const expandedClusterLayout = useMemo(() => {
    if (!selectedCommunity || !graph || !communityResult || !canvasSize) return null;
    return computeExpandedClusterLayout(
      selectedCommunity,
      selectedCommunityMembers,
      graph.edges,
      communityResult.bridgeNodeIds,
      canvasSize.width,
      canvasSize.height
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCommunity, selectedCommunityMembers, graph?.edges, communityResult?.bridgeNodeIds, aspectBucket]);

  // 4. Full Academic Organic Layout (only built when Admin activates Full Network mode!)
  const baseAcademicLayout = useMemo(() => {
    if (isProgressive || !graph || !communityResult) return null;
    return computeOrganicNetworkLayout(
      graph.nodes,
      graph.edges,
      communityResult.communities,
      communityResult.communityByNodeId,
      communityResult.bridgeNodeIds,
      {
        courseId,
        nodeSizeScale: settings.nodeSizeScale,
        clusterSpacing: settings.clusterSpacing,
        minEdgeStrength: settings.minEdgeStrength,
        customPositions,
      }
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    isProgressive,
    structureSignature,
    settings.resolution,
    settings.clusterSpacing,
    settings.nodeSizeScale,
    settings.minEdgeStrength,
    customPositions,
  ]);

  const academicLayout = useMemo(() => {
    if (!baseAcademicLayout || !graph || !communityResult) return baseAcademicLayout;
    const latestNodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
    const latestCommMap = new Map(communityResult.communities.map((c) => [c.communityId, c]));
    const nextNodes = baseAcademicLayout.nodes.map((pn) => ({
      ...pn,
      node: latestNodeMap.get(pn.node.id) || pn.node,
      community: latestCommMap.get(pn.community.communityId) || pn.community,
    }));
    const nextHulls = baseAcademicLayout.hulls.map((h) => ({
      ...h,
      community: latestCommMap.get(h.community.communityId) || h.community,
    }));
    return {
      ...baseAcademicLayout,
      nodes: nextNodes,
      nodeById: new Map(nextNodes.map((pn) => [pn.node.id, pn])),
      hulls: nextHulls,
      hullById: new Map(nextHulls.map((h) => [h.community.communityId, h])),
    };
  }, [baseAcademicLayout, graph, communityResult]);

  // Active world bounds for the current level/view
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

  const lastContainerSizeRef = useRef<{ width: number; height: number } | null>(null);

  // Automatic initial fit + responsive re-centering + stale historical viewport rejection!
  useEffect(() => {
    if (!activeBounds || !canvasSize || !graph) return;
    if (canvasSize.width < 100 || canvasSize.height < 100) return;

    const prevSize = lastContainerSizeRef.current;
    const sizeChanged = !prevSize || prevSize.width !== canvasSize.width || prevSize.height !== canvasSize.height;
    lastContainerSizeRef.current = canvasSize;

    // On first fit of this course, validate saved viewport; reject stale/44%/off-center prefs!
    if (!savedPrefConsumedRef.current) {
      savedPrefConsumedRef.current = true;
      const savedVp = graph.prefs.viewport;
      if (
        !focusedCommunityId &&
        isViewportCompatibleWithBounds(savedVp, activeBounds, canvasSize.width, canvasSize.height, activeFitOptions)
      ) {
        setViewport(savedVp!);
        return;
      }
      const centered = computeCenteredViewport(activeBounds, canvasSize.width, canvasSize.height, activeFitOptions);
      setViewport(centered);
      return;
    }

    // Do not clobber an explicit cluster-expand / back-to-overview / search animation unless container resized
    if (animCancelRef.current && !sizeChanged) return;

    if (sizeChanged) {
      cancelViewportAnim();
    }

    // Re-center cleanly on window resize / sidebar toggle / fullscreen toggle / mode switch if user hasn't manually moved the view
    if (!userInteractedRef.current) {
      const centered = computeCenteredViewport(activeBounds, canvasSize.width, canvasSize.height, activeFitOptions);
      setViewport(centered);
    } else if (
      sizeChanged &&
      !isViewportCompatibleWithBounds(viewportRef.current, activeBounds, canvasSize.width, canvasSize.height, activeFitOptions)
    ) {
      // Rescue if container shrank drastically (e.g. exiting fullscreen) leaving graph off-screen
      const centered = computeCenteredViewport(activeBounds, canvasSize.width, canvasSize.height, activeFitOptions);
      setViewport(centered);
    }
  }, [activeBounds, canvasSize, graph, focusedCommunityId, activeFitOptions, cancelViewportAnim]);

  // Cached heatmap for Admin density view
  const cachedHeatmap = useMemo(() => {
    if (isProgressive || visualView !== 'density' || !academicLayout) return null;
    return buildCachedHeatmap(academicLayout, visibleNodeIds, heatMode, theme);
  }, [isProgressive, visualView, academicLayout, visibleNodeIds, heatMode, theme]);

  // Timeline dates & historical replay (Admin timeline view)
  const timelineDates = useMemo(() => {
    const active = graph?.timelineBounds?.activeDates || [];
    if (active.length === 0) return [];
    const maxD = active[active.length - 1];
    if (timelineRange === 'all') return active;
    const lookback = timelineRange === 'today' ? 0 : timelineRange === '3d' ? 2 : timelineRange === '7d' ? 6 : 29;
    const cutoff = subtractDaysIso(maxD, lookback);
    const filtered = active.filter((d) => d >= cutoff);
    return filtered.length > 0 ? filtered : [maxD];
  }, [graph?.timelineBounds, timelineRange]);

  useEffect(() => {
    setTimelineIdx(Math.max(0, timelineDates.length - 1));
    setTimelinePlaying(false);
  }, [timelineDates.length, timelineRange, courseId]);

  useEffect(() => {
    if (isProgressive || !timelinePlaying || visualView !== 'timeline' || timelineDates.length <= 1) return;
    const timer = window.setInterval(() => {
      setTimelineIdx((prev) => {
        if (prev >= timelineDates.length - 1) {
          setTimelinePlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, 950);
    return () => window.clearInterval(timer);
  }, [isProgressive, timelinePlaying, visualView, timelineDates.length]);

  const timelineReplay = useMemo(() => {
    if (isProgressive || visualView !== 'timeline' || !graph) return null;
    const targetDate = timelineDates[Math.max(0, Math.min(timelineDates.length - 1, timelineIdx))] || null;
    const overrides = new Map<string, TimelineNodeOverride>();
    let litCount = 0;
    let masteredCount = 0;

    for (const n of graph.nodes) {
      let stage: KpLightingStage = 'unlearned';
      let masteryLevel = 0;
      if (targetDate && n.timelineEvents && n.timelineEvents.length > 0) {
        for (const ev of n.timelineEvents) {
          if (ev.date <= targetDate) {
            if (STAGE_ORDER[ev.stage] > STAGE_ORDER[stage]) stage = ev.stage;
            if (ev.masteryLevel > masteryLevel) masteryLevel = ev.masteryLevel;
          }
        }
      }
      const isLit = stage !== 'unlearned';
      if (isLit) litCount += 1;
      if (stage === 'basic_mastery' || stage === 'proficient') masteredCount += 1;
      overrides.set(n.id, { stage, masteryLevel, isLit });
    }
    return { overrides, litCount, masteredCount, targetDate };
  }, [isProgressive, visualView, graph, timelineDates, timelineIdx]);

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

  // Register Global AI Teacher page context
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

  // Progressive Level Transitions
  const enterCluster = useCallback(
    (commId: string) => {
      userInteractedRef.current = false;
      setHoveredClusterId(null);
      setHoveredNodeId(null);
      setSelectedNodeId(null);
      setFocusedNeighborhoodIds(null);
      setFocusedCommunityId(commId);

      if (!isProgressive && academicLayout && canvasSize) {
        const hull = academicLayout.hullById.get(commId);
        if (hull && hull.hullPoints.length > 0) {
          let minX = Infinity;
          let maxX = -Infinity;
          let minY = Infinity;
          let maxY = -Infinity;
          for (const p of hull.hullPoints) {
            if (p.x < minX) minX = p.x;
            if (p.x > maxX) maxX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.y > maxY) maxY = p.y;
          }
          const vp = computeFocusRectViewport({ minX, maxX, minY, maxY }, canvasSize.width, canvasSize.height, 1.35);
          smoothMoveViewport(vp, 300);
        }
      } else if (canvasSize && graph && communityResult) {
        const comm = communityResult.communities.find((c) => c.communityId === commId);
        if (comm) {
          const memberSet = new Set(comm.memberKpIds);
          const members = graph.nodes.filter((n) => memberSet.has(n.id) && visibleNodeIds.has(n.id));
          const detail = computeExpandedClusterLayout(
            comm,
            members,
            graph.edges,
            communityResult.bridgeNodeIds,
            canvasSize.width,
            canvasSize.height
          );
          const targetVp = computeCenteredViewport(detail.bounds, canvasSize.width, canvasSize.height, {
            topOffset: 54,
            bottomOffset: 44,
            minScale: 0.48,
            maxScale: 1.28,
          });
          // Smoothly zoom in from slight zoom-out to give tactile drill-down feel
          const startVp: GraphViewport = {
            x: canvasSize.width / 2 - ((detail.bounds.minX + detail.bounds.maxX) * 0.5) * (targetVp.scale * 0.72),
            y: canvasSize.height / 2 - ((detail.bounds.minY + detail.bounds.maxY) * 0.5) * (targetVp.scale * 0.72),
            scale: targetVp.scale * 0.72,
          };
          viewportRef.current = startVp;
          setViewport(startVp);
          smoothMoveViewport(targetVp, 280);
        }
      }
    },
    [isProgressive, academicLayout, canvasSize, graph, communityResult, visibleNodeIds, smoothMoveViewport]
  );

  const returnToOverview = useCallback(() => {
    userInteractedRef.current = false;
    setSelectedNodeId(null);
    setFocusedCommunityId(null);
    setFocusedNeighborhoodIds(null);
    setHoveredNodeId(null);
    setHoveredClusterId(null);
    setClusterSummaryOpen(false);

    if (canvasSize) {
      const targetBounds = isProgressive ? overviewLayout?.bounds : academicLayout?.bounds;
      if (targetBounds) {
        const target = computeCenteredViewport(targetBounds, canvasSize.width, canvasSize.height, {
          topOffset: 18,
          bottomOffset: 44,
          minScale: 0.42,
          maxScale: 1.18,
        });
        smoothMoveViewport(target, 280);
        scheduleSavePrefs({ viewport: target });
      }
    }
  }, [canvasSize, isProgressive, overviewLayout, academicLayout, smoothMoveViewport, scheduleSavePrefs]);

  // Focus & select a KP (auto-expands its parent cluster in progressive mode!)
  const focusNodeById = useCallback(
    (kpId: string) => {
      if (!graph || !communityResult) return;
      const parentComm = communityResult.communityByNodeId.get(kpId) || null;
      setHoveredNodeId(null);
      setHoveredClusterId(null);
      setFocusedNeighborhoodIds(null);
      setClusterSummaryOpen(false);

      if (isProgressive && parentComm) {
        userInteractedRef.current = false;
        setFocusedCommunityId(parentComm.communityId);
        setSelectedNodeId(kpId);

        if (canvasSize) {
          const memberSet = new Set(parentComm.memberKpIds);
          const members = graph.nodes.filter((n) => memberSet.has(n.id) && visibleNodeIds.has(n.id));
          const detail = computeExpandedClusterLayout(
            parentComm,
            members,
            graph.edges,
            communityResult.bridgeNodeIds,
            canvasSize.width,
            canvasSize.height
          );
          const pn = detail.nodeById.get(kpId);
          if (pn) {
            const fit = computeCenteredViewport(detail.bounds, canvasSize.width, canvasSize.height, {
              topOffset: 54,
              bottomOffset: 44,
              minScale: 0.52,
              maxScale: 1.25,
            });
            const nextScale = Math.max(fit.scale, 1.0);
            const target: GraphViewport = {
              x: canvasSize.width * 0.5 - pn.x * nextScale,
              y: canvasSize.height * 0.5 - pn.y * nextScale,
              scale: nextScale,
            };
            smoothMoveViewport(target, 300);
          }
        }
        return;
      }

      // Full academic mode
      setSelectedNodeId(kpId);
      setFocusedCommunityId(null);
      const pn = academicLayout?.nodeById.get(kpId);
      if (pn && canvasSize) {
        const nextScale = Math.max(viewportRef.current.scale, 1.15);
        const vp = {
          x: canvasSize.width / 2 - pn.x * nextScale,
          y: canvasSize.height / 2 - pn.y * nextScale,
          scale: nextScale,
        };
        smoothMoveViewport(vp, 280);
        scheduleSavePrefs({ viewport: vp });
      }
    },
    [graph, communityResult, isProgressive, canvasSize, visibleNodeIds, academicLayout, smoothMoveViewport, scheduleSavePrefs]
  );

  // Listen for AI Teacher clickable KP focus events + Escape key progressive back-out
  useEffect(() => {
    const onFocusKp = (ev: Event) => {
      const detail = (ev as CustomEvent<{ kpId?: string }>).detail;
      if (detail?.kpId) focusNodeById(detail.kpId);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (selectedNodeId) {
        setSelectedNodeId(null);
      } else if (focusedCommunityId) {
        returnToOverview();
      } else if (fullscreen) {
        setFullscreen(false);
      }
    };
    window.addEventListener('examcraft:focus-kp', onFocusKp);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('examcraft:focus-kp', onFocusKp);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [focusNodeById, selectedNodeId, focusedCommunityId, returnToOverview, fullscreen]);

  const buildAcademicRenderState = useCallback((): AcademicRenderState | null => {
    if (!academicLayout || !graph || !canvasSize) return null;
    return {
      layout: academicLayout,
      edges: graph.edges,
      viewport,
      width: canvasSize.width,
      height: canvasSize.height,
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
  }, [
    academicLayout,
    graph,
    canvasSize,
    viewport,
    theme,
    visualView,
    heatMode,
    settings,
    visibleNodeIds,
    selectedNodeId,
    hoveredNodeId,
    focusedCommunityId,
    focusedNeighborhoodIds,
    mode,
    timelineReplay,
    pulseProgress,
    cachedHeatmap,
  ]);

  // Paint Canvas crisply at native DPR on every state/viewport/theme/resize update
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !canvasSize) return;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(canvasSize.width * dpr);
    const targetH = Math.round(canvasSize.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (isProgressive) {
      if (focusedCommunityId && expandedClusterLayout) {
        renderProgressiveClusterCanvas(
          ctx,
          {
            detail: expandedClusterLayout,
            viewport,
            width: canvasSize.width,
            height: canvasSize.height,
            theme,
            selectedNodeId,
            hoveredNodeId,
            pulseProgress,
          },
          dpr
        );
      } else if (overviewLayout) {
        renderProgressiveOverviewCanvas(
          ctx,
          {
            overview: overviewLayout,
            viewport,
            width: canvasSize.width,
            height: canvasSize.height,
            theme,
            hoveredClusterId,
          },
          dpr
        );
      }
      return;
    }

    const academicState = buildAcademicRenderState();
    if (academicState) {
      renderAcademicGraphCanvas(ctx, academicState, dpr);
    }
  }, [
    canvasSize,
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
    buildAcademicRenderState,
  ]);

  // Non-passive wheel zoom around pointer
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      cancelViewportAnim();
      userInteractedRef.current = true;
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      setViewport((prev) => {
        const nextScale = Math.max(0.35, Math.min(2.8, prev.scale * factor));
        const ratio = nextScale / prev.scale;
        const next = {
          scale: nextScale,
          x: mx - (mx - prev.x) * ratio,
          y: my - (my - prev.y) * ratio,
        };
        if (!focusedCommunityId) scheduleSavePrefs({ viewport: next });
        return next;
      });
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [cancelViewportAnim, focusedCommunityId, scheduleSavePrefs]);

  // Pointer & touch interactions
  const getCanvasPoint = (clientX: number, clientY: number) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: clientX - rect.left, y: clientY - rect.top };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    cancelViewportAnim();
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = getCanvasPoint(e.clientX, e.clientY);

    if (!isProgressive && academicLayout) {
      const hit = hitTestAcademicGraph(
        academicLayout,
        viewport,
        pt.x,
        pt.y,
        visibleNodeIds,
        settings.showClusterHulls && visualView !== 'density'
      );
      if (hit?.kind === 'node') {
        dragRef.current = {
          kind: 'node',
          startX: pt.x,
          startY: pt.y,
          origVpX: hit.positioned.x,
          origVpY: hit.positioned.y,
          nodeId: hit.node.id,
          moved: false,
        };
        return;
      }
    }

    dragRef.current = {
      kind: 'pan',
      startX: pt.x,
      startY: pt.y,
      origVpX: viewport.x,
      origVpY: viewport.y,
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = getCanvasPoint(e.clientX, e.clientY);
    const drag = dragRef.current;

    if (drag) {
      const dx = pt.x - drag.startX;
      const dy = pt.y - drag.startY;
      if (Math.hypot(dx, dy) > 4) {
        drag.moved = true;
        userInteractedRef.current = true;
      }
      if (drag.kind === 'pan') {
        setViewport((prev) => ({ ...prev, x: drag.origVpX + dx, y: drag.origVpY + dy }));
      } else if (drag.kind === 'node' && drag.nodeId && drag.moved) {
        const wx = drag.origVpX + dx / viewport.scale;
        const wy = drag.origVpY + dy / viewport.scale;
        setCustomPositions((prev) => ({ ...prev, [drag.nodeId!]: { x: wx, y: wy } }));
      }
      return;
    }

    if (isProgressive) {
      if (focusedCommunityId && expandedClusterLayout) {
        const hitNode = hitTestProgressiveCluster(expandedClusterLayout, viewport, pt.x, pt.y);
        if (hitNode) {
          setHoveredNodeId(hitNode.node.id);
          setHoverScreenPos(pt);
        } else {
          if (hoveredNodeId) setHoveredNodeId(null);
          setHoverScreenPos(null);
        }
      } else if (overviewLayout) {
        const hitCluster = hitTestProgressiveOverview(overviewLayout, viewport, pt.x, pt.y);
        if (hitCluster) {
          setHoveredClusterId(hitCluster.community.communityId);
          setHoverScreenPos(pt);
        } else {
          if (hoveredClusterId) setHoveredClusterId(null);
          setHoverScreenPos(null);
        }
      }
      return;
    }

    if (academicLayout) {
      const hit = hitTestAcademicGraph(
        academicLayout,
        viewport,
        pt.x,
        pt.y,
        visibleNodeIds,
        settings.showClusterHulls && visualView !== 'density'
      );
      if (hit?.kind === 'node') {
        setHoveredNodeId(hit.node.id);
        setHoverScreenPos(pt);
      } else {
        if (hoveredNodeId) setHoveredNodeId(null);
        setHoverScreenPos(null);
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = getCanvasPoint(e.clientX, e.clientY);
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;

    if (drag.moved) {
      if (drag.kind === 'pan' && !focusedCommunityId) {
        scheduleSavePrefs({ viewport: viewportRef.current });
      } else if (drag.kind === 'node' && drag.nodeId) {
        scheduleSavePrefs({ nodePositions: customPositions });
      }
      return;
    }

    // Progressive 3-Level Click Routing
    if (isProgressive) {
      if (!focusedCommunityId && overviewLayout) {
        const hitCluster = hitTestProgressiveOverview(overviewLayout, viewport, pt.x, pt.y);
        if (hitCluster) {
          enterCluster(hitCluster.community.communityId);
        }
      } else if (focusedCommunityId && expandedClusterLayout) {
        const hitNode = hitTestProgressiveCluster(expandedClusterLayout, viewport, pt.x, pt.y);
        if (hitNode) {
          setSelectedNodeId(hitNode.node.id);
          setClusterSummaryOpen(false);
        } else if (selectedNodeId) {
          // Clicking blank canvas in Level 3 closes KP panel first (staying in Level 2)
          setSelectedNodeId(null);
        } else {
          // Clicking blank canvas in Level 2 smoothly returns to Level 1 Overview!
          returnToOverview();
        }
      }
      return;
    }

    // Full Academic Mode Click Routing
    if (academicLayout) {
      const hit = hitTestAcademicGraph(
        academicLayout,
        viewport,
        pt.x,
        pt.y,
        visibleNodeIds,
        settings.showClusterHulls && visualView !== 'density'
      );
      if (hit?.kind === 'node') {
        setSelectedNodeId(hit.node.id);
        setFocusedCommunityId(null);
        setFocusedNeighborhoodIds(null);
      } else if (hit?.kind === 'cluster_label') {
        enterCluster(hit.community.communityId);
        setClusterSummaryOpen(true);
      } else {
        setSelectedNodeId(null);
        setFocusedCommunityId(null);
        setFocusedNeighborhoodIds(null);
        setClusterSummaryOpen(false);
      }
    }
  };

  // Two-finger mobile pinch zoom
  const handleTouchStart = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 2) {
      cancelViewportAnim();
      userInteractedRef.current = true;
      const [t1, t2] = [e.touches[0], e.touches[1]];
      const rect = e.currentTarget.getBoundingClientRect();
      pinchRef.current = {
        dist: Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY),
        midX: (t1.clientX + t2.clientX) / 2 - rect.left,
        midY: (t1.clientY + t2.clientY) / 2 - rect.top,
        origScale: viewport.scale,
        origX: viewport.x,
        origY: viewport.y,
      };
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLCanvasElement>) => {
    if (e.touches.length === 2 && pinchRef.current) {
      const [t1, t2] = [e.touches[0], e.touches[1]];
      const curDist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
      const scale = Math.max(
        0.35,
        Math.min(2.8, pinchRef.current.origScale * (curDist / Math.max(10, pinchRef.current.dist)))
      );
      const ratio = scale / pinchRef.current.origScale;
      setViewport({
        scale,
        x: pinchRef.current.midX - (pinchRef.current.midX - pinchRef.current.origX) * ratio,
        y: pinchRef.current.midY - (pinchRef.current.midY - pinchRef.current.origY) * ratio,
      });
    }
  };

  const handleTouchEnd = () => {
    pinchRef.current = null;
  };

  const handleZoomBy = (factor: number) => {
    if (!canvasSize) return;
    cancelViewportAnim();
    userInteractedRef.current = true;
    const cx = canvasSize.width / 2;
    const cy = canvasSize.height / 2;
    setViewport((prev) => {
      const nextScale = Math.max(0.35, Math.min(2.8, prev.scale * factor));
      const ratio = nextScale / prev.scale;
      const next = { scale: nextScale, x: cx - (cx - prev.x) * ratio, y: cy - (cy - prev.y) * ratio };
      if (!focusedCommunityId) scheduleSavePrefs({ viewport: next });
      return next;
    });
  };

  const handleFitCurrent = () => {
    if (!activeBounds || !canvasSize) return;
    userInteractedRef.current = false;
    const target = computeCenteredViewport(activeBounds, canvasSize.width, canvasSize.height, activeFitOptions);
    smoothMoveViewport(target, 260);
    if (!focusedCommunityId) scheduleSavePrefs({ viewport: target });
  };

  const handleResetLayout = () => {
    setCustomPositions({});
    setSettings(DEFAULT_GRAPH_SETTINGS);
    setFocusedCommunityId(null);
    setSelectedNodeId(null);
    setFocusedNeighborhoodIds(null);
    setClusterSummaryOpen(false);
    userInteractedRef.current = false;
    scheduleSavePrefs({ nodePositions: {}, viewport: null });
    setTimeout(() => {
      if (canvasSize) {
        const b = isProgressive ? overviewLayout?.bounds : academicLayout?.bounds;
        if (b) {
          smoothMoveViewport(computeCenteredViewport(b, canvasSize.width, canvasSize.height, activeFitOptions), 260);
        }
      }
    }, 30);
  };

  const handleExportPng = () => {
    const st = buildAcademicRenderState();
    if (st) {
      exportHighResGraphPng(st, courseName, VIEW_LABELS[visualView]);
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
      setNotice({
        type: 'ok',
        text: `AI 知识关联提取完成：新增 ${res.inserted} 条待审核关系（当前共 ${res.totalRelations} 条）。`,
      });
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
    } else {
      onJumpToDrill({ kpId: target.kpId, mode: 'normal' });
    }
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
  const activeHeatMeta = HEAT_MODE_META[heatMode];
  const cursorCls =
    hoveredClusterId || hoveredNodeId ? 'cursor-pointer' : 'cursor-grab active:cursor-grabbing';

  const renderOverviewTooltip = (c: OverviewClusterNode) => {
    if (!hoverScreenPos || !canvasSize || dragRef.current) return null;
    const pal = getClusterColor(c.community.colorIndex);
    return (
      <div
        className="pointer-events-none absolute z-30 w-60 rounded-xl border border-slate-200 bg-white/95 p-3 text-xs shadow-lg backdrop-blur dark:border-slate-700 dark:bg-slate-900/95"
        style={{
          left: Math.min(canvasSize.width - 252, Math.max(12, hoverScreenPos.x + 16)),
          top: Math.min(canvasSize.height - 140, Math.max(12, hoverScreenPos.y - 12)),
        }}
      >
        <div className="flex items-center gap-1.5 font-bold text-slate-900 dark:text-white">
          <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ backgroundColor: pal.hex }} />
          <span className="truncate">{c.community.label}</span>
        </div>
        <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300">
          <span>
            已学 <strong>{c.litKps}</strong>/{c.totalKps}
          </span>
          <span className="text-emerald-600 dark:text-emerald-400 font-semibold">已掌握 {c.masteredKps}</span>
          {c.needsReviewCount > 0 && (
            <span className="text-amber-600 dark:text-amber-400 font-semibold">待复习 {c.needsReviewCount}</span>
          )}
        </div>
        {c.community.topKeywords.length > 0 && (
          <div className="mt-2 line-clamp-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
            包含：{c.community.topKeywords.slice(0, 3).join('、')}
          </div>
        )}
        <div className="mt-1.5 text-[10px] font-semibold text-indigo-600 dark:text-indigo-400">
          点击展开查看内部知识点 →
        </div>
      </div>
    );
  };

  return (
    <div
      data-testid="knowledge-constellation-view"
      data-graph-level={selectedNodeId ? 'kp' : focusedCommunityId ? 'cluster' : 'overview'}
      className={
        fullscreen
          ? 'fixed inset-0 z-50 flex flex-col gap-2.5 bg-slate-50 p-3 dark:bg-slate-950 overflow-hidden'
          : 'space-y-2.5'
      }
    >
      {/* 1. Compact Unified Header (<= 72px desktop; zero technical clutter for students!) */}
      <ConstellationHeader
        progress={graph.progress}
        nodes={graph.nodes}
        communityByNodeId={communityResult?.communityByNodeId || new Map()}
        fullscreen={fullscreen}
        isAdmin={isAdmin}
        adminAdvancedOpen={adminAdvancedOpen}
        onSelectSearchNode={(n) => focusNodeById(n.id)}
        onZoomIn={() => handleZoomBy(1.22)}
        onZoomOut={() => handleZoomBy(0.82)}
        onFitAll={handleFitCurrent}
        onToggleFullscreen={() => setFullscreen((v) => !v)}
        onToggleAdminAdvanced={() => setAdminAdvancedOpen((v) => !v)}
      />

      {/* 2. Admin-Only Collapsible Advanced Analysis Toolbar */}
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
            userInteractedRef.current = false;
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

      {/* Admin Timeline Playback Bar */}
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

      {/* Admin Review Path Banner */}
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

      {/* 3. Main Interactive Canvas + Level 3 Detail Drawer (Desktop Side / Mobile Bottom Sheet) */}
      <div className={`flex flex-col lg:flex-row gap-3 ${fullscreen ? 'flex-1 min-h-0' : ''}`}>
        <div
          ref={containerRef}
          className={`relative flex-1 min-w-0 rounded-2xl border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950 overflow-hidden select-none ${
            fullscreen ? 'h-full min-h-[440px]' : 'h-[560px] sm:h-[640px] lg:h-[680px]'
          }`}
        >
          <canvas
            ref={canvasRef}
            data-testid="constellation-canvas"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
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
                onClick={returnToOverview}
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
                  onClick={() => setClusterSummaryOpen((v) => !v)}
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
              clusteringMethod={communityResult?.method || 'chapter_fallback'}
              modularity={communityResult?.modularity || 0}
              communityCount={communities.length}
              onChange={(patch) => setSettings((prev) => ({ ...prev, ...patch }))}
              onReset={handleResetLayout}
              onClose={() => setControlsOpen(false)}
            />
          )}

          {/* Minimal Status Legend (Bottom Left) */}
          <div
            data-testid="constellation-legend"
            className="pointer-events-none absolute left-3 bottom-3 z-10 max-w-[85%] rounded-xl border border-slate-200/80 bg-white/92 px-3 py-1.5 text-[11px] text-slate-600 shadow-2xs backdrop-blur dark:border-slate-700 dark:bg-slate-900/92 dark:text-slate-300"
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
          {isProgressive && !focusedCommunityId && hoveredOverviewCluster && renderOverviewTooltip(hoveredOverviewCluster)}

          {/* Level 2/3 & Academic Node Hover Tooltip */}
          {hoveredNode && hoverScreenPos && canvasSize && !dragRef.current && (
            <div
              className="pointer-events-none absolute z-30 w-56 rounded-xl border border-slate-200 bg-white/95 p-2.5 text-xs shadow-lg backdrop-blur dark:border-slate-700 dark:bg-slate-900/95"
              style={{
                left: Math.min(canvasSize.width - 236, Math.max(12, hoverScreenPos.x + 14)),
                top: Math.min(canvasSize.height - 110, Math.max(12, hoverScreenPos.y - 10)),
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

        {/* Mobile Backdrop for Bottom Sheet Drawer */}
        {(selectedNode || (isAdmin && clusterSummaryOpen && selectedCommunity)) && (
          <div
            onClick={() => {
              setSelectedNodeId(null);
              setClusterSummaryOpen(false);
            }}
            className="fixed inset-0 z-30 bg-slate-900/30 backdrop-blur-[1px] lg:hidden"
          />
        )}

        {/* Level 3 Knowledge Point Detail Drawer (or Admin Cluster Summary Drawer) */}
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
            onFocusCommunity={enterCluster}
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
