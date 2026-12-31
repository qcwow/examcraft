import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  KpGraphFilter,
  KpGraphHeatMode,
  KpGraphMode,
  KpGraphPayload,
  KpGraphVisualView,
  KpLightingStage,
  KpTimelineRange,
} from '../../../shared/types';
import { masteryApi } from '../api';
import { detectKnowledgeCommunities } from '../graph/communityDetection';
import {
  buildCachedHeatmap,
  type GraphVisualSettings,
  type TimelineNodeOverride,
} from '../graph/constellationRenderer';
import { computeOrganicNetworkLayout } from '../graph/organicLayout';
import {
  computeClusterOverviewLayout,
  computeExpandedClusterLayout,
} from '../graph/overviewLayout';
import type { CanvasBackingMetrics } from '../graph/viewportManager';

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

interface UseConstellationDataParams {
  courseId: string;
  includeOutOfScope: boolean;
  isAdmin: boolean;
  adminAdvancedOpen: boolean;
  isProgressive: boolean;
  visualView: KpGraphVisualView;
  heatMode: KpGraphHeatMode;
  mode: KpGraphMode;
  filter: KpGraphFilter;
  settings: GraphVisualSettings;
  focusedCommunityId: string | null;
  canvasMetrics: CanvasBackingMetrics | null;
  theme: 'light' | 'dark' | 'eyecare';
  onCourseInitialized: (prefs: KpGraphPayload['prefs']) => void;
  onErrorNotice: (msg: string) => void;
}

/**
 * Manages graph fetching, Louvain community detection, progressive Level 1/2 layouts,
 * optional Admin full-network layout, KDE density heatmap cache, and timeline replay.
 */
export function useConstellationData({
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
  onCourseInitialized,
  onErrorNotice,
}: UseConstellationDataParams) {
  const [graphState, setGraphState] = useState<{ courseId: string; payload: KpGraphPayload } | null>(null);
  const graph = graphState && graphState.courseId === courseId ? graphState.payload : null;
  const [loading, setLoading] = useState(true);
  const [customClusterLabels, setCustomClusterLabels] = useState<Record<string, string>>({});
  const [customPositions, setCustomPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [pulseProgress, setPulseProgress] = useState(1);

  const [timelineRange, setTimelineRange] = useState<KpTimelineRange>('all');
  const [timelineIdx, setTimelineIdx] = useState(0);
  const [timelinePlaying, setTimelinePlaying] = useState(false);

  const initializedCourseRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const customPositionsRef = useRef(customPositions);
  customPositionsRef.current = customPositions;

  const loadGraph = useCallback(
    async (silent = false) => {
      const seq = ++loadSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const data = await masteryApi.getGraph(courseId, includeOutOfScope);
        if (seq !== loadSeqRef.current) return;
        setGraphState({ courseId, payload: data });
        setCustomClusterLabels(data.customClusterLabels || {});
        if (initializedCourseRef.current !== courseId) {
          initializedCourseRef.current = courseId;
          setCustomPositions(data.prefs.nodePositions || {});
          onCourseInitialized(data.prefs);
        }
        if (data.nodes.some((n) => n.isNewlyLit)) setPulseProgress(0);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        onErrorNotice(`加载知识图谱失败：${(err as Error).message}`);
      } finally {
        if (!silent && seq === loadSeqRef.current) setLoading(false);
      }
    },
    [courseId, includeOutOfScope, onCourseInitialized, onErrorNotice]
  );

  useEffect(() => {
    void loadGraph(false);
  }, [loadGraph]);

  // Single-shot pulse animation for newly lit nodes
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

  const aspectBucket = useMemo(() => {
    if (!canvasMetrics) return 'unmeasured';
    const ratio = canvasMetrics.width / Math.max(240, canvasMetrics.height);
    if (ratio < 0.85) return 'portrait';
    if (ratio < 1.35) return 'square';
    return 'landscape';
  }, [canvasMetrics]);

  const overviewLayout = useMemo(() => {
    if (!graph || !communityResult || !canvasMetrics) return null;
    const filteredCommunities = communityResult.communities.filter((c) =>
      c.memberKpIds.some((id) => visibleNodeIds.has(id))
    );
    return computeClusterOverviewLayout(
      filteredCommunities,
      graph.nodes,
      graph.edges,
      communityResult.communityByNodeId,
      canvasMetrics.width,
      canvasMetrics.height
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, communityResult, visibleNodeIds, aspectBucket]);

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
    if (!selectedCommunity || !graph || !communityResult || !canvasMetrics) return null;
    return computeExpandedClusterLayout(
      selectedCommunity,
      selectedCommunityMembers,
      graph.edges,
      communityResult.bridgeNodeIds,
      canvasMetrics.width,
      canvasMetrics.height
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCommunity, selectedCommunityMembers, graph?.edges, communityResult?.bridgeNodeIds, aspectBucket]);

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

  const cachedHeatmap = useMemo(() => {
    if (isProgressive || visualView !== 'density' || !academicLayout) return null;
    return buildCachedHeatmap(academicLayout, visibleNodeIds, heatMode, theme);
  }, [isProgressive, visualView, academicLayout, visibleNodeIds, heatMode, theme]);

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
      if (targetDate && n.timelineEvents) {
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

  return {
    graph,
    loading,
    loadGraph,
    customClusterLabels,
    setCustomClusterLabels,
    customPositions,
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
  };
}
