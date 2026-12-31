import { useEffect, useState, type RefObject } from 'react';
import {
  computeCanvasBackingMetrics,
  type CanvasBackingMetrics,
} from '../graph/viewportManager';

/**
 * Observes a canvas container's real CSS dimensions and live browser DPR (including
 * fullscreen 2K/4K, browser zoom changes, monitor switches, and mobile orientation).
 * Never caps CSS logical height; enforces GPU memory safety strictly via DPR & pixel budgets.
 */
export function useCanvasViewportSize(
  containerRef: RefObject<HTMLDivElement | null>,
  reattachDeps: readonly unknown[]
): CanvasBackingMetrics | null {
  const [metrics, setMetrics] = useState<CanvasBackingMetrics | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let dprMql: MediaQueryList | null = null;
    let dprListener: (() => void) | null = null;

    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return;
      const next = computeCanvasBackingMetrics(
        rect.width,
        rect.height,
        window.devicePixelRatio || 1
      );
      setMetrics((prev) =>
        prev &&
        prev.width === next.width &&
        prev.height === next.height &&
        prev.pixelWidth === next.pixelWidth &&
        prev.pixelHeight === next.pixelHeight
          ? prev
          : next
      );
    };

    const bindDprWatcher = () => {
      if (dprMql && dprListener) {
        dprMql.removeEventListener('change', dprListener);
      }
      const curDpr = window.devicePixelRatio || 1;
      dprMql = window.matchMedia(`(resolution: ${curDpr}dppx)`);
      dprListener = () => {
        measure();
        bindDprWatcher();
      };
      dprMql.addEventListener('change', dprListener);
    };

    measure();
    bindDprWatcher();

    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener('resize', measure);
    window.addEventListener('orientationchange', measure);

    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('orientationchange', measure);
      if (dprMql && dprListener) {
        dprMql.removeEventListener('change', dprListener);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef, ...reattachDeps]);

  return metrics;
}
