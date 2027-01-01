import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getUserStorageItem, setUserStorageItem } from '../../../shared/storage/userStorage';
import {
  MOBILE_BREAKPOINT,
  WINDOW_BOUNDS_DEFAULTS,
  applyResizeDelta,
  clampBallPosition,
  clampFloatingRect,
  computeDefaultFloatingRect,
  type FloatingBallPos,
  type FloatingRect,
  type ResizeDirection,
  type WindowBoundsOptions,
  type WindowLayoutMode,
} from '../utils/windowGeometry';

export {
  MOBILE_BREAKPOINT,
  applyResizeDelta,
  clampBallPosition,
  clampFloatingRect,
  computeDefaultFloatingRect,
  type FloatingBallPos,
  type FloatingRect,
  type ResizeDirection,
  type WindowBoundsOptions,
  type WindowLayoutMode,
};

function getViewportSize() {
  if (typeof window === 'undefined') return { vw: 1440, vh: 900 };
  return { vw: window.innerWidth, vh: window.innerHeight };
}

function readStoredLayout(userId: string, key: string): WindowLayoutMode {
  const saved = getUserStorageItem(userId, key);
  return saved === 'docked' || saved === 'fullscreen' || saved === 'floating' ? saved : 'floating';
}

function readStoredRect(userId: string, key: string, cfg: Required<WindowBoundsOptions>): FloatingRect {
  const { vw, vh } = getViewportSize();
  try {
    const raw = getUserStorageItem(userId, key);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<FloatingRect>;
      if (
        Number.isFinite(parsed.x) &&
        Number.isFinite(parsed.y) &&
        Number.isFinite(parsed.width) &&
        Number.isFinite(parsed.height)
      ) {
        return clampFloatingRect(
          {
            x: Number(parsed.x),
            y: Number(parsed.y),
            width: Number(parsed.width),
            height: Number(parsed.height),
          },
          vw,
          vh,
          cfg
        );
      }
    }
  } catch {
    // fallback to default
  }
  return computeDefaultFloatingRect(vw, vh, cfg);
}

function readStoredDockWidth(userId: string, key: string, cfg: Required<WindowBoundsOptions>): number {
  const saved = Number(getUserStorageItem(userId, key) || cfg.defaultDockWidth);
  return Number.isFinite(saved) && saved >= cfg.minDockWidth && saved <= cfg.maxDockWidth
    ? saved
    : cfg.defaultDockWidth;
}

function readStoredBallPos(userId: string, key: string): FloatingBallPos {
  const { vw, vh } = getViewportSize();
  try {
    const raw = getUserStorageItem(userId, key);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<FloatingBallPos>;
      if (Number.isFinite(parsed.right) && Number.isFinite(parsed.bottom)) {
        return clampBallPosition({ right: Number(parsed.right), bottom: Number(parsed.bottom) }, vw, vh);
      }
    }
  } catch {
    // ignore
  }
  return { right: 22, bottom: 24 };
}

export function useFloatingWindow(params: {
  userId: string;
  storagePrefix?: string;
  bounds?: WindowBoundsOptions;
  onBallClick?: () => void;
}) {
  const { userId, storagePrefix = 'ai_teacher', bounds, onBallClick } = params;
  const cfg = { ...WINDOW_BOUNDS_DEFAULTS, ...bounds };

  const layoutKey = `${storagePrefix}_layout`;
  const rectKey = `${storagePrefix}_rect`;
  const dockWidthKey = `${storagePrefix}_width`;
  const ballPosKey = 'ai_ball_pos';
  const ballHiddenKey = 'ai_ball_hidden';

  const [isMobile, setIsMobile] = useState<boolean>(() => getViewportSize().vw < MOBILE_BREAKPOINT);

  const [layout, setLayoutState] = useState<WindowLayoutMode>(() => readStoredLayout(userId, layoutKey));

  // Remember the non-fullscreen layout so double-clicking title bar restores cleanly
  const prevNonFullscreenRef = useRef<'floating' | 'docked'>(layout === 'docked' ? 'docked' : 'floating');

  const [floatingRect, setFloatingRect] = useState<FloatingRect>(() => readStoredRect(userId, rectKey, cfg));

  const [dockWidth, setDockWidth] = useState<number>(() => readStoredDockWidth(userId, dockWidthKey, cfg));

  const [ballHidden, setBallHidden] = useState<boolean>(() => getUserStorageItem(userId, ballHiddenKey) === '1');
  const [ballPos, setBallPos] = useState<FloatingBallPos>(() => readStoredBallPos(userId, ballPosKey));

  const prevUserIdRef = useRef(userId);
  useEffect(() => {
    if (prevUserIdRef.current === userId) return;
    prevUserIdRef.current = userId;
    const nextLayout = readStoredLayout(userId, layoutKey);
    const nextRect = readStoredRect(userId, rectKey, cfg);
    const nextDock = readStoredDockWidth(userId, dockWidthKey, cfg);
    const nextBall = readStoredBallPos(userId, ballPosKey);
    const nextHidden = getUserStorageItem(userId, ballHiddenKey) === '1';
    prevNonFullscreenRef.current = nextLayout === 'docked' ? 'docked' : 'floating';
    rectRef.current = nextRect;
    dockWidthRef.current = nextDock;
    ballPosRef.current = nextBall;
    setLayoutState(nextLayout);
    setFloatingRect(nextRect);
    setDockWidth(nextDock);
    setBallPos(nextBall);
    setBallHidden(nextHidden);
  }, [userId, layoutKey, rectKey, dockWidthKey, ballPosKey, ballHiddenKey]);

  const [isDraggingWindow, setIsDraggingWindow] = useState(false);
  const [isResizingWindow, setIsResizingWindow] = useState(false);

  const panelRef = useRef<HTMLElement | null>(null);
  const ballWrapRef = useRef<HTMLDivElement | null>(null);
  const rectRef = useRef<FloatingRect>(floatingRect);
  const dockWidthRef = useRef<number>(dockWidth);
  const ballPosRef = useRef<FloatingBallPos>(ballPos);

  // Critical layout-switch guard: dragging/resizing imperatively mutates panelRef.current.style.
  // Always clear stale inline geometry whenever layout or mobile mode transitions so fullscreen
  // never inherits leftover floating width/height/left/top!
  const clearStalePanelInlineStyles = useCallback(
    (targetLayout: WindowLayoutMode, mobile: boolean) => {
      const el = panelRef.current;
      if (!el) return;
      if (targetLayout === 'fullscreen' || mobile) {
        el.style.removeProperty('left');
        el.style.removeProperty('top');
        el.style.removeProperty('right');
        el.style.removeProperty('bottom');
        el.style.removeProperty('width');
        el.style.removeProperty('height');
        el.style.removeProperty('max-width');
        el.style.removeProperty('max-height');
      } else if (targetLayout === 'docked') {
        el.style.removeProperty('left');
        el.style.removeProperty('top');
        el.style.removeProperty('right');
        el.style.removeProperty('bottom');
        el.style.removeProperty('height');
        el.style.width = `${dockWidthRef.current}px`;
      } else {
        el.style.removeProperty('right');
        el.style.removeProperty('bottom');
        el.style.left = `${rectRef.current.x}px`;
        el.style.top = `${rectRef.current.y}px`;
        el.style.width = `${rectRef.current.width}px`;
        el.style.height = `${rectRef.current.height}px`;
      }
    },
    []
  );

  useLayoutEffect(() => {
    clearStalePanelInlineStyles(layout, isMobile);
  }, [layout, isMobile, floatingRect, dockWidth, clearStalePanelInlineStyles]);

  useEffect(() => {
    rectRef.current = floatingRect;
  }, [floatingRect]);

  useEffect(() => {
    dockWidthRef.current = dockWidth;
  }, [dockWidth]);

  useEffect(() => {
    ballPosRef.current = ballPos;
  }, [ballPos]);

  const setLayout = useCallback(
    (next: WindowLayoutMode | ((prev: WindowLayoutMode) => WindowLayoutMode)) => {
      setLayoutState((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        if (resolved !== 'fullscreen') {
          prevNonFullscreenRef.current = resolved;
        }
        setUserStorageItem(userId, layoutKey, resolved);
        return resolved;
      });
    },
    [userId, layoutKey]
  );

  const toggleFullscreenFromHeader = useCallback(() => {
    setLayoutState((prev) => {
      const resolved: WindowLayoutMode =
        prev === 'fullscreen' ? prevNonFullscreenRef.current || 'floating' : 'fullscreen';
      if (prev !== 'fullscreen') {
        prevNonFullscreenRef.current = prev;
      }
      setUserStorageItem(userId, layoutKey, resolved);
      return resolved;
    });
  }, [userId, layoutKey]);

  useEffect(() => {
    setUserStorageItem(userId, ballHiddenKey, ballHidden ? '1' : '0');
  }, [userId, ballHidden, ballHiddenKey]);

  // Auto-clamp window & ball whenever browser viewport resizes
  useEffect(() => {
    const onResize = () => {
      const { vw, vh } = getViewportSize();
      setIsMobile(vw < MOBILE_BREAKPOINT);
      setFloatingRect((prev) => {
        const clamped = clampFloatingRect(prev, vw, vh, cfg);
        rectRef.current = clamped;
        return clamped;
      });
      setBallPos((prev) => {
        const clamped = clampBallPosition(prev, vw, vh);
        ballPosRef.current = clamped;
        return clamped;
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Reset floating window + dock width + ball to clean default position & size
  const resetWindow = useCallback(() => {
    const { vw, vh } = getViewportSize();
    const defRect = computeDefaultFloatingRect(vw, vh, cfg);
    const defBall: FloatingBallPos = { right: 22, bottom: 24 };
    rectRef.current = defRect;
    dockWidthRef.current = cfg.defaultDockWidth;
    ballPosRef.current = defBall;
    setFloatingRect(defRect);
    setDockWidth(cfg.defaultDockWidth);
    setBallPos(defBall);
    setLayout('floating');
    setUserStorageItem(userId, rectKey, JSON.stringify(defRect));
    setUserStorageItem(userId, dockWidthKey, String(cfg.defaultDockWidth));
    setUserStorageItem(userId, ballPosKey, JSON.stringify(defBall));
  }, [userId, rectKey, dockWidthKey, ballPosKey, setLayout]);

  // Smooth DOM-direct floating window title-bar dragging (ZERO React re-renders per frame!)
  const handleWindowDragStart = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (layout !== 'floating' || isMobile) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, a, input, select, textarea, [data-no-drag="true"]')) {
        return;
      }

      e.preventDefault();
      const startX = e.clientX;
      const startY = e.clientY;
      const startRect = { ...rectRef.current };
      let rafId = 0;
      let latestRect = startRect;
      let moved = false;

      setIsDraggingWindow(true);
      const prevUserSelect = document.body.style.userSelect;
      const prevCursor = document.body.style.cursor;
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'grabbing';

      const applyDomRect = (r: FloatingRect) => {
        const el = panelRef.current;
        if (!el) return;
        el.style.left = `${r.x}px`;
        el.style.top = `${r.y}px`;
      };

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
        const { vw, vh } = getViewportSize();
        latestRect = clampFloatingRect(
          {
            x: startRect.x + dx,
            y: startRect.y + dy,
            width: startRect.width,
            height: startRect.height,
          },
          vw,
          vh,
          cfg
        );
        rectRef.current = latestRect;
        if (!rafId) {
          rafId = window.requestAnimationFrame(() => {
            rafId = 0;
            applyDomRect(rectRef.current);
          });
        }
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (rafId) window.cancelAnimationFrame(rafId);
        document.body.style.userSelect = prevUserSelect;
        document.body.style.cursor = prevCursor;
        setIsDraggingWindow(false);
      };

      const onUp = () => {
        cleanup();
        applyDomRect(latestRect);
        if (moved) {
          setFloatingRect(latestRect);
          setUserStorageItem(userId, rectKey, JSON.stringify(latestRect));
        }
      };

      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [layout, isMobile, userId, rectKey]
  );

  // Smooth DOM-direct 8-direction floating window resize (ZERO React re-renders per frame!)
  const createResizeStartHandler = useCallback(
    (dir: ResizeDirection) => (e: React.PointerEvent<HTMLElement>) => {
      if (layout !== 'floating' || isMobile) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      e.stopPropagation();

      const startX = e.clientX;
      const startY = e.clientY;
      const startRect = { ...rectRef.current };
      let rafId = 0;
      let latestRect = startRect;

      setIsResizingWindow(true);
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.userSelect = 'none';

      const applyDomRect = (r: FloatingRect) => {
        const el = panelRef.current;
        if (!el) return;
        el.style.left = `${r.x}px`;
        el.style.top = `${r.y}px`;
        el.style.width = `${r.width}px`;
        el.style.height = `${r.height}px`;
      };

      const onMove = (ev: PointerEvent) => {
        const { vw, vh } = getViewportSize();
        latestRect = applyResizeDelta(startRect, dir, ev.clientX - startX, ev.clientY - startY, vw, vh, cfg);
        rectRef.current = latestRect;
        if (!rafId) {
          rafId = window.requestAnimationFrame(() => {
            rafId = 0;
            applyDomRect(rectRef.current);
          });
        }
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (rafId) window.cancelAnimationFrame(rafId);
        document.body.style.userSelect = prevUserSelect;
        setIsResizingWindow(false);
        applyDomRect(latestRect);
        setFloatingRect(latestRect);
        setUserStorageItem(userId, rectKey, JSON.stringify(latestRect));
      };

      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [layout, isMobile, userId, rectKey]
  );

  // Smooth DOM-direct docked right-panel width resize (pointer events for mouse + touch!)
  const handleDockResizeStart = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (layout !== 'docked' || isMobile) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      e.stopPropagation();

      const startX = e.clientX;
      const startW = dockWidthRef.current;
      let latestW = startW;
      let rafId = 0;

      setIsResizingWindow(true);
      const prevUserSelect = document.body.style.userSelect;
      document.body.style.userSelect = 'none';

      const onMove = (ev: PointerEvent) => {
        const { vw } = getViewportSize();
        const maxW = Math.min(cfg.maxDockWidth, vw - 24);
        latestW = Math.round(Math.min(Math.max(startW + (startX - ev.clientX), cfg.minDockWidth), Math.max(cfg.minDockWidth, maxW)));
        dockWidthRef.current = latestW;
        if (!rafId) {
          rafId = window.requestAnimationFrame(() => {
            rafId = 0;
            if (panelRef.current) panelRef.current.style.width = `${dockWidthRef.current}px`;
          });
        }
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (rafId) window.cancelAnimationFrame(rafId);
        document.body.style.userSelect = prevUserSelect;
        setIsResizingWindow(false);
        setDockWidth(latestW);
        setUserStorageItem(userId, dockWidthKey, String(latestW));
      };

      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [layout, isMobile, userId, dockWidthKey]
  );

  // Smooth DOM-direct floating ball drag with horizontal edge snap
  const handleBallPointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const startX = e.clientX;
      const startY = e.clientY;
      const startPos = { ...ballPosRef.current };
      let latestPos = startPos;
      let moved = false;
      let rafId = 0;

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
        const { vw, vh } = getViewportSize();
        latestPos = clampBallPosition({ right: startPos.right - dx, bottom: startPos.bottom - dy }, vw, vh);
        ballPosRef.current = latestPos;
        if (!rafId) {
          rafId = window.requestAnimationFrame(() => {
            rafId = 0;
            const el = ballWrapRef.current;
            if (el) {
              el.style.right = `${ballPosRef.current.right}px`;
              el.style.bottom = `${ballPosRef.current.bottom}px`;
            }
          });
        }
      };

      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        if (rafId) window.cancelAnimationFrame(rafId);
        if (moved) {
          const { vw, vh } = getViewportSize();
          const snappedRight = latestPos.right > vw / 2 ? vw - 72 : 20;
          const finalPos = clampBallPosition({ right: snappedRight, bottom: latestPos.bottom }, vw, vh);
          ballPosRef.current = finalPos;
          if (ballWrapRef.current) {
            ballWrapRef.current.style.right = `${finalPos.right}px`;
            ballWrapRef.current.style.bottom = `${finalPos.bottom}px`;
          }
          setBallPos(finalPos);
          setUserStorageItem(userId, ballPosKey, JSON.stringify(finalPos));
        } else {
          onBallClick?.();
        }
      };

      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [userId, ballPosKey, onBallClick]
  );

  // Double-click title bar handler (ignoring clicks on interactive controls)
  const handleHeaderDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, a, input, select, textarea, [data-no-drag="true"]')) return;
      toggleFullscreenFromHeader();
    },
    [toggleFullscreenFromHeader]
  );

  return {
    panelRef,
    ballWrapRef,
    isMobile,
    layout,
    setLayout,
    floatingRect,
    dockWidth,
    ballPos,
    ballHidden,
    setBallHidden,
    isDraggingWindow,
    isResizingWindow,
    resetWindow,
    toggleFullscreenFromHeader,
    clearStalePanelInlineStyles,
    handleWindowDragStart,
    handleHeaderDoubleClick,
    createResizeStartHandler,
    handleDockResizeStart,
    handleBallPointerDown,
  };
}
