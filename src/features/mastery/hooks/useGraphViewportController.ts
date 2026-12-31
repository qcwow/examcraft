import { useCallback, useEffect, useRef, useState } from 'react';
import {
  animateViewportTransition,
  computeCenteredViewport,
  isViewportCompatibleWithBounds,
  type CanvasBackingMetrics,
  type FitViewportOptions,
  type GraphViewport,
  type WorldBounds,
} from '../graph/viewportManager';

interface UseGraphViewportControllerParams {
  courseId: string;
  activeBounds: WorldBounds | null;
  canvasMetrics: CanvasBackingMetrics | null;
  savedViewport: GraphViewport | null | undefined;
  focusedCommunityId: string | null;
  fitOptions: FitViewportOptions;
  onPersistViewport: (vp: GraphViewport) => void;
}

export function useGraphViewportController({
  courseId,
  activeBounds,
  canvasMetrics,
  savedViewport,
  focusedCommunityId,
  fitOptions,
  onPersistViewport,
}: UseGraphViewportControllerParams) {
  const [viewport, setViewport] = useState<GraphViewport>({ x: 0, y: 0, scale: 1 });
  const viewportRef = useRef<GraphViewport>(viewport);
  viewportRef.current = viewport;

  const userInteractedRef = useRef(false);
  const savedPrefConsumedRef = useRef(false);
  const lastSizeRef = useRef<{ width: number; height: number } | null>(null);
  const animCancelRef = useRef<(() => void) | null>(null);

  const cancelAnimation = useCallback(() => {
    if (animCancelRef.current) {
      animCancelRef.current();
      animCancelRef.current = null;
    }
  }, []);

  const setViewportImmediate = useCallback(
    (next: GraphViewport) => {
      cancelAnimation();
      viewportRef.current = next;
      setViewport(next);
    },
    [cancelAnimation]
  );

  const animateTo = useCallback(
    (target: GraphViewport, durationMs = 280) => {
      cancelAnimation();
      animCancelRef.current = animateViewportTransition(
        viewportRef.current,
        target,
        durationMs,
        (vp) => {
          viewportRef.current = vp;
          setViewport(vp);
        },
        () => {
          animCancelRef.current = null;
        }
      );
    },
    [cancelAnimation]
  );

  const markUserInteracted = useCallback(() => {
    userInteractedRef.current = true;
  }, []);

  const resetInteractionForCourse = useCallback(() => {
    cancelAnimation();
    userInteractedRef.current = false;
    savedPrefConsumedRef.current = false;
    lastSizeRef.current = null;
  }, [cancelAnimation]);

  const resetInteractionForLevel = useCallback(() => {
    userInteractedRef.current = false;
  }, []);

  useEffect(() => () => cancelAnimation(), [cancelAnimation]);

  // Reset viewport tracking cleanly on course switch
  useEffect(() => {
    resetInteractionForCourse();
  }, [courseId, resetInteractionForCourse]);

  // Initial fit (rejecting stale/incompatible historical prefs) + responsive resize recentering
  useEffect(() => {
    if (!activeBounds || !canvasMetrics) return;
    if (canvasMetrics.width < 100 || canvasMetrics.height < 100) return;

    const prevSize = lastSizeRef.current;
    const sizeChanged =
      !prevSize ||
      prevSize.width !== canvasMetrics.width ||
      prevSize.height !== canvasMetrics.height;
    lastSizeRef.current = { width: canvasMetrics.width, height: canvasMetrics.height };

    if (!savedPrefConsumedRef.current) {
      savedPrefConsumedRef.current = true;
      if (
        !focusedCommunityId &&
        isViewportCompatibleWithBounds(
          savedViewport,
          activeBounds,
          canvasMetrics.width,
          canvasMetrics.height,
          fitOptions
        )
      ) {
        setViewportImmediate(savedViewport!);
        return;
      }
      setViewportImmediate(
        computeCenteredViewport(activeBounds, canvasMetrics.width, canvasMetrics.height, fitOptions)
      );
      return;
    }

    if (animCancelRef.current && !sizeChanged) return;
    if (sizeChanged) cancelAnimation();

    if (!userInteractedRef.current) {
      setViewportImmediate(
        computeCenteredViewport(activeBounds, canvasMetrics.width, canvasMetrics.height, fitOptions)
      );
    } else if (
      sizeChanged &&
      !isViewportCompatibleWithBounds(
        viewportRef.current,
        activeBounds,
        canvasMetrics.width,
        canvasMetrics.height,
        fitOptions
      )
    ) {
      setViewportImmediate(
        computeCenteredViewport(activeBounds, canvasMetrics.width, canvasMetrics.height, fitOptions)
      );
    }
  }, [
    activeBounds,
    canvasMetrics,
    savedViewport,
    focusedCommunityId,
    fitOptions,
    cancelAnimation,
    setViewportImmediate,
  ]);

  const zoomBy = useCallback(
    (factor: number) => {
      if (!canvasMetrics) return;
      cancelAnimation();
      userInteractedRef.current = true;
      const cx = canvasMetrics.width * 0.5;
      const cy = canvasMetrics.height * 0.5;
      const prev = viewportRef.current;
      const nextScale = Math.max(0.35, Math.min(2.8, prev.scale * factor));
      const ratio = nextScale / prev.scale;
      const next: GraphViewport = {
        scale: nextScale,
        x: cx - (cx - prev.x) * ratio,
        y: cy - (cy - prev.y) * ratio,
      };
      viewportRef.current = next;
      setViewport(next);
      if (!focusedCommunityId) onPersistViewport(next);
    },
    [canvasMetrics, cancelAnimation, focusedCommunityId, onPersistViewport]
  );

  const fitCurrent = useCallback(() => {
    if (!activeBounds || !canvasMetrics) return;
    userInteractedRef.current = false;
    const target = computeCenteredViewport(
      activeBounds,
      canvasMetrics.width,
      canvasMetrics.height,
      fitOptions
    );
    animateTo(target, 260);
    if (!focusedCommunityId) onPersistViewport(target);
  }, [activeBounds, canvasMetrics, fitOptions, animateTo, focusedCommunityId, onPersistViewport]);

  return {
    viewport,
    viewportRef,
    setViewportImmediate,
    animateTo,
    cancelAnimation,
    markUserInteracted,
    resetInteractionForLevel,
    zoomBy,
    fitCurrent,
  };
}
