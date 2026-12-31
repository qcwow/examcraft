import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { KpGraphVisualView } from '../../../shared/types';
import {
  hitTestAcademicGraph,
  hitTestProgressiveCluster,
  hitTestProgressiveOverview,
  type GraphVisualSettings,
} from '../graph/constellationRenderer';
import {
  createGestureState,
  gesturePointerCancel,
  gesturePointerDown,
  gesturePointerMove,
  gesturePointerUp,
  resetGestureState,
} from '../graph/gestureMachine';
import type { OrganicLayoutResult } from '../graph/organicLayout';
import type { ClusterOverviewLayout, ExpandedClusterLayout } from '../graph/overviewLayout';
import {
  clientToLogicalCanvasPoint,
  type CanvasBackingMetrics,
  type GraphViewport,
} from '../graph/viewportManager';

interface UseGraphGesturesParams {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  canvasMetrics: CanvasBackingMetrics | null;
  viewportRef: RefObject<GraphViewport>;
  isProgressive: boolean;
  focusedCommunityId: string | null;
  overviewLayout: ClusterOverviewLayout | null;
  expandedClusterLayout: ExpandedClusterLayout | null;
  academicLayout: OrganicLayoutResult | null;
  visibleNodeIds: Set<string>;
  settings: GraphVisualSettings;
  visualView: KpGraphVisualView;
  onCancelAnimation: () => void;
  onMarkUserInteracted: () => void;
  onViewportChange: (vp: GraphViewport) => void;
  onPersistViewport: (vp: GraphViewport) => void;
  onNodeDragMove: (nodeId: string, worldPos: { x: number; y: number }) => void;
  onNodeDragEnd: () => void;
  onHoverCluster: (clusterId: string | null, pos: { x: number; y: number } | null) => void;
  onHoverNode: (nodeId: string | null, pos: { x: number; y: number } | null) => void;
  onClearHover: () => void;
  onClickCluster: (communityId: string, openAdminDrawer?: boolean) => void;
  onClickNode: (nodeId: string) => void;
  onClickBlank: () => void;
}

/**
 * Unified Pointer Events + Wheel gesture controller for desktop & mobile touch.
 * - Eliminates Pointer/Touch dual-firing conflicts completely (no TouchEvents used).
 * - Suspends single-finger drag & tap immediately on 2-finger pinch.
 * - Recovers cleanly from pointercancel, lostpointercapture, window blur, and orientation changes.
 */
export function useGraphGestures(params: UseGraphGesturesParams) {
  const {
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
    onCancelAnimation,
    onMarkUserInteracted,
    onViewportChange,
    onPersistViewport,
    onNodeDragMove,
    onNodeDragEnd,
    onHoverCluster,
    onHoverNode,
    onClearHover,
    onClickCluster,
    onClickNode,
    onClickBlank,
  } = params;

  const gestureRef = useRef(createGestureState());

  const getLogicalPoint = useCallback(
    (clientX: number, clientY: number) => {
      const canvas = canvasRef.current;
      if (!canvas || !canvasMetrics) return { x: 0, y: 0 };
      const rect = canvas.getBoundingClientRect();
      return clientToLogicalCanvasPoint(rect, clientX, clientY, canvasMetrics.width, canvasMetrics.height);
    },
    [canvasRef, canvasMetrics]
  );

  // Safety reset on window blur / tab hidden / orientation change so gestures never stick
  useEffect(() => {
    const resetAll = () => {
      resetGestureState(gestureRef.current);
      onClearHover();
    };
    const onVisibility = () => {
      if (document.hidden) resetAll();
    };
    window.addEventListener('blur', resetAll);
    window.addEventListener('orientationchange', resetAll);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', resetAll);
      window.removeEventListener('orientationchange', resetAll);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [onClearHover]);

  // Non-passive wheel zoom around pointer using exact logical coordinates
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !canvasMetrics) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      onCancelAnimation();
      onMarkUserInteracted();
      const pt = getLogicalPoint(e.clientX, e.clientY);
      const prev = viewportRef.current;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      const nextScale = Math.max(0.35, Math.min(2.8, prev.scale * factor));
      const ratio = nextScale / prev.scale;
      const next: GraphViewport = {
        scale: nextScale,
        x: pt.x - (pt.x - prev.x) * ratio,
        y: pt.y - (pt.y - prev.y) * ratio,
      };
      onViewportChange(next);
      if (!focusedCommunityId) onPersistViewport(next);
    };

    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [
    canvasRef,
    canvasMetrics,
    viewportRef,
    focusedCommunityId,
    getLogicalPoint,
    onCancelAnimation,
    onMarkUserInteracted,
    onViewportChange,
    onPersistViewport,
  ]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      onCancelAnimation();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic / uncapturable pointer events
      }

      const pt = getLogicalPoint(e.clientX, e.clientY);
      const curVp = viewportRef.current;

      let nodeHit: { nodeId: string; x: number; y: number } | null = null;
      if (!isProgressive && academicLayout && gestureRef.current.activePointers.size === 0) {
        const hit = hitTestAcademicGraph(
          academicLayout,
          curVp,
          pt.x,
          pt.y,
          visibleNodeIds,
          settings.showClusterHulls && visualView !== 'density'
        );
        if (hit?.kind === 'node') {
          nodeHit = { nodeId: hit.node.id, x: hit.positioned.x, y: hit.positioned.y };
        }
      }

      const res = gesturePointerDown(gestureRef.current, e.pointerId, pt, curVp, nodeHit);
      if (res.enteredPinch) {
        onMarkUserInteracted();
        onClearHover();
      }
    },
    [
      onCancelAnimation,
      getLogicalPoint,
      viewportRef,
      isProgressive,
      academicLayout,
      visibleNodeIds,
      settings.showClusterHulls,
      visualView,
      onMarkUserInteracted,
      onClearHover,
    ]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const pt = getLogicalPoint(e.clientX, e.clientY);
      const curVp = viewportRef.current;
      const action = gesturePointerMove(gestureRef.current, e.pointerId, pt, curVp);

      if (action.kind === 'viewport') {
        onMarkUserInteracted();
        onClearHover();
        onViewportChange(action.viewport);
        return;
      }

      if (action.kind === 'node_move') {
        onMarkUserInteracted();
        onClearHover();
        onNodeDragMove(action.nodeId, action.worldPos);
        return;
      }

      if (action.kind === 'hover' && e.pointerType !== 'touch') {
        if (isProgressive) {
          if (focusedCommunityId && expandedClusterLayout) {
            const hitNode = hitTestProgressiveCluster(expandedClusterLayout, curVp, pt.x, pt.y);
            if (hitNode) onHoverNode(hitNode.node.id, pt);
            else onClearHover();
          } else if (overviewLayout) {
            const hitCluster = hitTestProgressiveOverview(overviewLayout, curVp, pt.x, pt.y);
            if (hitCluster) onHoverCluster(hitCluster.community.communityId, pt);
            else onClearHover();
          }
        } else if (academicLayout) {
          const hit = hitTestAcademicGraph(
            academicLayout,
            curVp,
            pt.x,
            pt.y,
            visibleNodeIds,
            settings.showClusterHulls && visualView !== 'density'
          );
          if (hit?.kind === 'node') onHoverNode(hit.node.id, pt);
          else onClearHover();
        }
      }
    },
    [
      getLogicalPoint,
      viewportRef,
      onMarkUserInteracted,
      onClearHover,
      onViewportChange,
      onNodeDragMove,
      isProgressive,
      focusedCommunityId,
      expandedClusterLayout,
      overviewLayout,
      academicLayout,
      visibleNodeIds,
      settings.showClusterHulls,
      visualView,
      onHoverNode,
      onHoverCluster,
    ]
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }

      const pt = getLogicalPoint(e.clientX, e.clientY);
      const outcome = gesturePointerUp(gestureRef.current, e.pointerId, pt);

      if (outcome.shouldPersistViewport && !focusedCommunityId) {
        onPersistViewport(viewportRef.current);
      }
      if (outcome.shouldPersistNodePos) {
        onNodeDragEnd();
      }
      if (!outcome.shouldEmitClick || !outcome.clickPoint) return;

      const curVp = viewportRef.current;
      const cp = outcome.clickPoint;

      if (isProgressive) {
        if (!focusedCommunityId && overviewLayout) {
          const hitCluster = hitTestProgressiveOverview(overviewLayout, curVp, cp.x, cp.y);
          if (hitCluster) onClickCluster(hitCluster.community.communityId, false);
        } else if (focusedCommunityId && expandedClusterLayout) {
          const hitNode = hitTestProgressiveCluster(expandedClusterLayout, curVp, cp.x, cp.y);
          if (hitNode) onClickNode(hitNode.node.id);
          else onClickBlank();
        }
        return;
      }

      if (academicLayout) {
        const hit = hitTestAcademicGraph(
          academicLayout,
          curVp,
          cp.x,
          cp.y,
          visibleNodeIds,
          settings.showClusterHulls && visualView !== 'density'
        );
        if (hit?.kind === 'node') onClickNode(hit.node.id);
        else if (hit?.kind === 'cluster_label') onClickCluster(hit.community.communityId, true);
        else onClickBlank();
      }
    },
    [
      getLogicalPoint,
      focusedCommunityId,
      onPersistViewport,
      viewportRef,
      onNodeDragEnd,
      isProgressive,
      overviewLayout,
      expandedClusterLayout,
      academicLayout,
      visibleNodeIds,
      settings.showClusterHulls,
      visualView,
      onClickCluster,
      onClickNode,
      onClickBlank,
    ]
  );

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const res = gesturePointerCancel(gestureRef.current, e.pointerId);
      onClearHover();
      if (res.shouldPersistViewport && !focusedCommunityId) {
        onPersistViewport(viewportRef.current);
      }
    },
    [focusedCommunityId, onClearHover, onPersistViewport, viewportRef]
  );

  const handleLostPointerCapture = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      // Only treat lost capture as cancel if pointer is still registered (normal release already removed it in pointerup)
      if (!gestureRef.current.activePointers.has(e.pointerId)) return;
      const res = gesturePointerCancel(gestureRef.current, e.pointerId);
      onClearHover();
      if (res.shouldPersistViewport && !focusedCommunityId) {
        onPersistViewport(viewportRef.current);
      }
    },
    [focusedCommunityId, onClearHover, onPersistViewport, viewportRef]
  );

  const handlePointerLeave = useCallback(() => {
    if (gestureRef.current.mode === 'idle') {
      onClearHover();
    }
  }, [onClearHover]);

  return {
    isInteractingRef: gestureRef,
    handlers: {
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
      onPointerCancel: handlePointerCancel,
      onLostPointerCapture: handleLostPointerCapture,
      onPointerLeave: handlePointerLeave,
    },
  };
}
