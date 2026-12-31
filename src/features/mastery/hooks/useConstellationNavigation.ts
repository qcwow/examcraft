import { useCallback, useEffect, useState, type MutableRefObject } from 'react';
import type { KpGraphPayload } from '../../../shared/types';
import type { CommunityDetectionResult } from '../graph/communityDetection';
import { computeFocusRectViewport, type OrganicLayoutResult } from '../graph/organicLayout';
import { computeExpandedClusterLayout, type ClusterOverviewLayout } from '../graph/overviewLayout';
import {
  computeCenteredViewport,
  type CanvasBackingMetrics,
  type GraphViewport,
} from '../graph/viewportManager';

export interface UseConstellationNavigationParams {
  courseId: string;
  isAdmin: boolean;
  isProgressive: boolean;
  fullscreen: boolean;
  setFullscreen: (v: boolean | ((prev: boolean) => boolean)) => void;
  focusedCommunityId: string | null;
  setFocusedCommunityId: (id: string | null) => void;
  graph: KpGraphPayload | null;
  communityResult: CommunityDetectionResult | null;
  visibleNodeIds: Set<string>;
  overviewLayout: ClusterOverviewLayout | null;
  academicLayout: OrganicLayoutResult | null;
  canvasMetrics: CanvasBackingMetrics | null;
  viewportRef: MutableRefObject<GraphViewport>;
  setViewportImmediate: (vp: GraphViewport) => void;
  animateTo: (target: GraphViewport, durationMs?: number) => void;
  resetInteractionForLevel: () => void;
  persistViewport: (vp: GraphViewport) => void;
}

/**
 * Manages 3-level progressive navigation actions:
 * Level 1 (Cluster Overview) -> Level 2 (Expanded Cluster) -> Level 3 (KP Detail Drawer),
 * plus selection/hover state, global `examcraft:focus-kp` events, and Escape key unwinding.
 */
export function useConstellationNavigation(params: UseConstellationNavigationParams) {
  const {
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
  } = params;

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [hoveredClusterId, setHoveredClusterId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoverScreenPos, setHoverScreenPos] = useState<{ x: number; y: number } | null>(null);
  const [focusedNeighborhoodIds, setFocusedNeighborhoodIds] = useState<Set<string> | null>(null);
  const [clusterSummaryOpen, setClusterSummaryOpen] = useState(false);

  useEffect(() => {
    if (!isAdmin) setClusterSummaryOpen(false);
  }, [isAdmin]);

  useEffect(() => {
    setFocusedCommunityId(null);
    setSelectedNodeId(null);
    setHoveredClusterId(null);
    setHoveredNodeId(null);
    setHoverScreenPos(null);
    setFocusedNeighborhoodIds(null);
    setClusterSummaryOpen(false);
  }, [courseId, setFocusedCommunityId]);

  const clearHover = useCallback(() => {
    setHoveredClusterId(null);
    setHoveredNodeId(null);
    setHoverScreenPos(null);
  }, []);

  const enterCluster = useCallback(
    (commId: string, openDrawer = false) => {
      resetInteractionForLevel();
      clearHover();
      setSelectedNodeId(null);
      setFocusedNeighborhoodIds(null);
      setFocusedCommunityId(commId);
      setClusterSummaryOpen(openDrawer && isAdmin);
      if (!canvasMetrics) return;

      if (!isProgressive && academicLayout) {
        const hull = academicLayout.hullById.get(commId);
        if (hull && hull.hullPoints.length > 0) {
          let minX = Infinity,
            maxX = -Infinity,
            minY = Infinity,
            maxY = -Infinity;
          for (const p of hull.hullPoints) {
            if (p.x < minX) minX = p.x;
            if (p.x > maxX) maxX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.y > maxY) maxY = p.y;
          }
          animateTo(
            computeFocusRectViewport({ minX, maxX, minY, maxY }, canvasMetrics.width, canvasMetrics.height, 1.35),
            300
          );
        }
        return;
      }

      if (graph && communityResult) {
        const comm = communityResult.communities.find((c) => c.communityId === commId);
        if (!comm) return;
        const memberSet = new Set(comm.memberKpIds);
        const members = graph.nodes.filter((n) => memberSet.has(n.id) && visibleNodeIds.has(n.id));
        const detail = computeExpandedClusterLayout(
          comm,
          members,
          graph.edges,
          communityResult.bridgeNodeIds,
          canvasMetrics.width,
          canvasMetrics.height
        );
        const targetVp = computeCenteredViewport(detail.bounds, canvasMetrics.width, canvasMetrics.height, {
          topOffset: 54,
          bottomOffset: 44,
          minScale: 0.48,
          maxScale: 1.28,
        });
        const startScale = targetVp.scale * 0.74;
        const midX = (detail.bounds.minX + detail.bounds.maxX) * 0.5;
        const midY = (detail.bounds.minY + detail.bounds.maxY) * 0.5;
        setViewportImmediate({
          x: canvasMetrics.width * 0.5 - midX * startScale,
          y: canvasMetrics.height * 0.5 - midY * startScale,
          scale: startScale,
        });
        animateTo(targetVp, 280);
      }
    },
    [
      resetInteractionForLevel,
      clearHover,
      isAdmin,
      canvasMetrics,
      isProgressive,
      academicLayout,
      graph,
      communityResult,
      visibleNodeIds,
      setViewportImmediate,
      animateTo,
    ]
  );

  const returnToOverview = useCallback(() => {
    resetInteractionForLevel();
    clearHover();
    setSelectedNodeId(null);
    setFocusedCommunityId(null);
    setFocusedNeighborhoodIds(null);
    setClusterSummaryOpen(false);
    if (!canvasMetrics) return;
    const targetBounds = isProgressive ? overviewLayout?.bounds : academicLayout?.bounds;
    if (targetBounds) {
      const target = computeCenteredViewport(targetBounds, canvasMetrics.width, canvasMetrics.height, {
        topOffset: 18,
        bottomOffset: 44,
        minScale: 0.42,
        maxScale: 1.18,
      });
      animateTo(target, 280);
      persistViewport(target);
    }
  }, [
    resetInteractionForLevel,
    clearHover,
    canvasMetrics,
    isProgressive,
    overviewLayout,
    academicLayout,
    animateTo,
    persistViewport,
  ]);

  const focusNodeById = useCallback(
    (kpId: string) => {
      if (!graph || !communityResult) return;
      const parentComm = communityResult.communityByNodeId.get(kpId) || null;
      clearHover();
      setFocusedNeighborhoodIds(null);
      setClusterSummaryOpen(false);

      if (isProgressive && parentComm) {
        resetInteractionForLevel();
        setFocusedCommunityId(parentComm.communityId);
        setSelectedNodeId(kpId);
        if (canvasMetrics) {
          const memberSet = new Set(parentComm.memberKpIds);
          const members = graph.nodes.filter((n) => memberSet.has(n.id) && visibleNodeIds.has(n.id));
          const detail = computeExpandedClusterLayout(
            parentComm,
            members,
            graph.edges,
            communityResult.bridgeNodeIds,
            canvasMetrics.width,
            canvasMetrics.height
          );
          const pn = detail.nodeById.get(kpId);
          if (pn) {
            const fit = computeCenteredViewport(detail.bounds, canvasMetrics.width, canvasMetrics.height, {
              topOffset: 54,
              bottomOffset: 44,
              minScale: 0.52,
              maxScale: 1.25,
            });
            const nextScale = Math.max(fit.scale, 1.0);
            animateTo(
              {
                x: canvasMetrics.width * 0.5 - pn.x * nextScale,
                y: canvasMetrics.height * 0.5 - pn.y * nextScale,
                scale: nextScale,
              },
              300
            );
          }
        }
        return;
      }

      setSelectedNodeId(kpId);
      setFocusedCommunityId(null);
      const pn = academicLayout?.nodeById.get(kpId);
      if (pn && canvasMetrics) {
        const nextScale = Math.max(viewportRef.current.scale, 1.15);
        const vp = {
          x: canvasMetrics.width * 0.5 - pn.x * nextScale,
          y: canvasMetrics.height * 0.5 - pn.y * nextScale,
          scale: nextScale,
        };
        animateTo(vp, 280);
        persistViewport(vp);
      }
    },
    [
      graph,
      communityResult,
      clearHover,
      isProgressive,
      resetInteractionForLevel,
      canvasMetrics,
      visibleNodeIds,
      academicLayout,
      viewportRef,
      animateTo,
      persistViewport,
    ]
  );

  useEffect(() => {
    const onFocusKp = (ev: Event) => {
      const detail = (ev as CustomEvent<{ kpId?: string }>).detail;
      if (detail?.kpId) focusNodeById(detail.kpId);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (selectedNodeId) setSelectedNodeId(null);
      else if (focusedCommunityId) returnToOverview();
      else if (fullscreen) setFullscreen(false);
    };
    window.addEventListener('examcraft:focus-kp', onFocusKp);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('examcraft:focus-kp', onFocusKp);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [focusNodeById, selectedNodeId, focusedCommunityId, returnToOverview, fullscreen, setFullscreen]);

  return {
    focusedCommunityId,
    setFocusedCommunityId,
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
  };
}
