import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Copy, MoveRight, NotebookPen, Scaling, Sparkles, Trash2 } from 'lucide-react';
import type {
  HandwritingPage,
  HandwritingPoint,
  HandwritingShapeElement,
  HandwritingShapeKind,
  HandwritingStroke,
  HandwritingTextElement,
  HandwritingTool,
  InputModePolicy,
  StylusSideButtonAction,
} from '../../../../shared/contracts/index.ts';
import {
  clientToNormalized,
  computeStrokeBBox,
  hitTestShape,
  hitTestStroke,
  hitTestText,
  isStrokeInsideLasso,
  pointInPolygon,
  round4,
  scaleShapeAround,
  scaleStrokeAround,
  translateShape,
  translateStroke,
} from '../engine/geometry';
import {
  eraseStrokesPartially,
  hitTestShapeByCapsule,
  hitTestStrokeByCapsule,
} from '../engine/partialEraser';
import { PalmRejectionController } from '../engine/palmRejection';
import { StationaryLongPressController } from '../engine/longPressGesture';
import { isHardwareEraserPointer, isStylusSideButtonPointer } from '../engine/pencilBridge';
import {
  drawIncrementalStrokeSegments,
  drawShape,
  drawStroke,
  renderPageToContext,
} from '../engine/canvasRenderer';
import {
  computeToolCursorGeometry,
  isHoverCursorPointerType,
} from '../engine/cursorMetrics';
import { makeLocalId } from '../storage/handwritingStorage';

export interface HandwritingCanvasStageHandle {
  /** Force-commits any active in-progress stroke immediately before rapid question/page switch or submit. */
  commitInProgressStroke: () => void;
  /** Returns the current canvas viewport bounding rect for safe Arc Quick Toolbar layout clamping. */
  getSafeViewportBounds: () => { left: number; top: number; right: number; bottom: number } | null;
}

interface HandwritingCanvasStageProps {
  page: HandwritingPage;
  tool: HandwritingTool;
  shapeKind: HandwritingShapeKind;
  color: string;
  strokeWidth: number;
  opacity?: number;
  eraserMode?: 'eraser_stroke' | 'eraser_pixel';
  eraserWidth: number;
  eraserAutoReturnToPen?: boolean;
  pressureEnabled: boolean;
  pressureSensitivity?: number;
  smoothing?: number;
  inputMode: InputModePolicy;
  darkPaper: boolean;
  zoom: number;
  onZoomChange: (nextZoom: number) => void;
  readOnly?: boolean;
  sheetKind: 'answer' | 'scratchpad';
  otherPages?: Array<{ id: string; label: string }>;
  longPressQuickBarEnabled?: boolean;
  longPressDelayMs?: number;
  twoFingerTapUndo?: boolean;
  threeFingerTapRedo?: boolean;
  hoverPreviewEnabled?: boolean;
  sideButtonAction?: StylusSideButtonAction;
  onMutatePage: (mutator: (p: HandwritingPage) => HandwritingPage, recordUndo?: boolean) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  onAutoReturnFromEraser?: () => void;
  onToggleEraserQuick?: () => void;
  onOpenArcQuickBar?: (pos: { clientX: number; clientY: number; viaSlide: boolean }) => void;
  onArcSlideMove?: (clientX: number, clientY: number) => void;
  onArcSlideEnd?: (clientX: number, clientY: number, cancelled: boolean) => void;
  onCopySelectionToPage?: (
    targetPageId: string,
    payload: { strokes: HandwritingStroke[]; shapes: HandwritingShapeElement[]; texts: HandwritingTextElement[] }
  ) => void;
  onCopySelectionToFormalAnswer?: (payload: {
    strokes: HandwritingStroke[];
    shapes: HandwritingShapeElement[];
    texts: HandwritingTextElement[];
  }) => void;
  onTransferSelectionToNote?: (payload: {
    strokes: HandwritingStroke[];
    shapes: HandwritingShapeElement[];
    texts: HandwritingTextElement[];
  }) => void;
  onAskAiSelection?: (payload: {
    strokes: HandwritingStroke[];
    shapes: HandwritingShapeElement[];
    texts: HandwritingTextElement[];
  }) => void;
  onStylusDetected?: () => void;
}

interface BaseRenderSnapshot {
  pageId: string;
  template: string;
  orientation: string;
  w: number;
  h: number;
  darkPaper: boolean;
  bgImg: HTMLImageElement | null;
  strokeCount: number;
  lastStrokeId: string | null;
  shapeCount: number;
  textCount: number;
  hasSelection: boolean;
}

export const HandwritingCanvasStage = forwardRef<HandwritingCanvasStageHandle, HandwritingCanvasStageProps>(
  (
    {
      page,
      tool,
      shapeKind,
      color,
      strokeWidth,
      opacity,
      eraserMode = 'eraser_stroke',
      eraserWidth,
      eraserAutoReturnToPen = false,
      pressureEnabled,
      pressureSensitivity = 0.72,
      smoothing = 0.5,
      inputMode,
      darkPaper,
      zoom,
      onZoomChange,
      readOnly = false,
      sheetKind,
      otherPages = [],
      longPressQuickBarEnabled = true,
      longPressDelayMs = 450,
      twoFingerTapUndo = true,
      threeFingerTapRedo = true,
      hoverPreviewEnabled = true,
      sideButtonAction = 'temp_eraser',
      onMutatePage,
      onUndo,
      onRedo,
      onAutoReturnFromEraser,
      onToggleEraserQuick,
      onOpenArcQuickBar,
      onArcSlideMove,
      onArcSlideEnd,
      onCopySelectionToPage,
      onCopySelectionToFormalAnswer,
      onTransferSelectionToNote,
      onAskAiSelection,
      onStylusDetected,
    },
    ref
  ) => {
    const viewportRef = useRef<HTMLDivElement | null>(null);
    const pageContainerRef = useRef<HTMLDivElement | null>(null);
    const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const liveCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const cursorElRef = useRef<HTMLDivElement | null>(null);

    const [pan, setPan] = useState({ x: 0, y: 0 });
    const panRef = useRef(pan);
    panRef.current = pan;
    const zoomRef = useRef(zoom);
    zoomRef.current = zoom;
    const [viewportWidth, setViewportWidth] = useState<number>(760);
    const [isPanning, setIsPanning] = useState(false);
    const [customCursorVisible, setCustomCursorVisible] = useState(false);
    const [canvasContextLost, setCanvasContextLost] = useState(false);
    const [redrawNonce, setRedrawNonce] = useState(0);

    // Non-React refs for rAF-driven lightweight DOM cursor (ZERO React re-render on pointermove!)
    const cursorRafRef = useRef<number | null>(null);
    const lastPointerPosRef = useRef<{ clientX: number; clientY: number; pointerType: string } | null>(null);
    const cursorActivePressRef = useRef<boolean>(false);
    const customCursorVisibleRef = useRef<boolean>(false);

    const [bgImg, setBgImg] = useState<HTMLImageElement | null>(null);
    const [textModal, setTextModal] = useState<{ nx: number; ny: number; value: string } | null>(null);

    // Lasso selection state
    const [selectedStrokes, setSelectedStrokes] = useState<Set<string>>(new Set());
    const [selectedShapes, setSelectedShapes] = useState<Set<string>>(new Set());
    const [selectedTexts, setSelectedTexts] = useState<Set<string>>(new Set());
    const hasSelection = selectedStrokes.size > 0 || selectedShapes.size > 0 || selectedTexts.size > 0;

    // Non-React high-frequency pointer refs (ZERO React re-render during active writing!)
    const palmCtrlRef = useRef(new PalmRejectionController());
    const longPressCtrlRef = useRef(new StationaryLongPressController());
    const activePointerIdRef = useRef<number | null>(null);
    const activePointerTypeRef = useRef<string>('mouse');
    const activeGestureRef = useRef<
      | 'none'
      | 'draw_stroke'
      | 'erase_stroke'
      | 'erase_partial'
      | 'draw_shape'
      | 'lasso'
      | 'drag_selection'
      | 'pan'
      | 'pinch'
      | 'arc_slide'
    >('none');

    const livePointsRef = useRef<HandwritingPoint[]>([]);
    const liveRenderedCountRef = useRef<number>(0);
    const rafIdRef = useRef<number | null>(null);
    const liveShapeStartRef = useRef<[number, number] | null>(null);
    const liveShapeCurRef = useRef<[number, number] | null>(null);
    const lassoPolyRef = useRef<Array<[number, number]>>([]);
    const dragLastNormRef = useRef<[number, number] | null>(null);
    const panStartRef = useRef<{ clientX: number; clientY: number; panX: number; panY: number } | null>(null);
    const pinchStartRef = useRef<{
      dist: number;
      zoom: number;
      cx: number;
      cy: number;
      panX: number;
      panY: number;
    } | null>(null);

    // Accurate continuous eraser state
    const lastEraseNormRef = useRef<[number, number] | null>(null);
    const pendingEraseStartNormRef = useRef<[number, number] | null>(null);
    const eraseUndoRecordedRef = useRef<boolean>(false);
    const didEraseAnythingRef = useRef<boolean>(false);
    const tempHardwareEraserRef = useRef<boolean>(false);
    const activeEraseModeRef = useRef<'eraser_stroke' | 'eraser_pixel'>('eraser_stroke');

    const baseRenderSnapRef = useRef<BaseRenderSnapshot | null>(null);

    // Always-fresh prop refs (prevents stale closures in rAF, long-press timers, and rapid pointermove!)
    const pageRef = useRef(page);
    pageRef.current = page;
    const toolRef = useRef(tool);
    toolRef.current = tool;
    const colorRef = useRef(color);
    colorRef.current = color;
    const strokeWidthRef = useRef(strokeWidth);
    strokeWidthRef.current = strokeWidth;
    const opacityRef = useRef(opacity);
    opacityRef.current = opacity;
    const eraserModeRef = useRef(eraserMode);
    eraserModeRef.current = eraserMode;
    const eraserWidthRef = useRef(eraserWidth);
    eraserWidthRef.current = eraserWidth;
    const eraserAutoReturnRef = useRef(eraserAutoReturnToPen);
    eraserAutoReturnRef.current = eraserAutoReturnToPen;
    const pressureEnabledRef = useRef(pressureEnabled);
    pressureEnabledRef.current = pressureEnabled;
    const pressureSensitivityRef = useRef(pressureSensitivity);
    pressureSensitivityRef.current = pressureSensitivity;
    const smoothingRef = useRef(smoothing);
    smoothingRef.current = smoothing;
    const darkPaperRef = useRef(darkPaper);
    darkPaperRef.current = darkPaper;
    const onMutatePageRef = useRef(onMutatePage);
    onMutatePageRef.current = onMutatePage;
    const onUndoRef = useRef(onUndo);
    onUndoRef.current = onUndo;
    const onRedoRef = useRef(onRedo);
    onRedoRef.current = onRedo;
    const onAutoReturnRef = useRef(onAutoReturnFromEraser);
    onAutoReturnRef.current = onAutoReturnFromEraser;
    const onOpenArcRef = useRef(onOpenArcQuickBar);
    onOpenArcRef.current = onOpenArcQuickBar;
    const onArcSlideMoveRef = useRef(onArcSlideMove);
    onArcSlideMoveRef.current = onArcSlideMove;
    const onArcSlideEndRef = useRef(onArcSlideEnd);
    onArcSlideEndRef.current = onArcSlideEnd;

    // Responsive canvas sizing via ResizeObserver (handles 0-size initial layout race, fullscreen & iPad split-view)
    useEffect(() => {
      const el = viewportRef.current;
      if (!el) return;
      let retryRaf: number | null = null;
      const update = () => {
        const w = el.clientWidth;
        if (w > 0) {
          setViewportWidth(w);
        } else if (retryRaf === null) {
          retryRaf = requestAnimationFrame(() => {
            retryRaf = null;
            if (el.clientWidth > 0) setViewportWidth(el.clientWidth);
          });
        }
      };
      update();
      if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(update);
        ro.observe(el);
        return () => {
          ro.disconnect();
          if (retryRaf !== null) cancelAnimationFrame(retryRaf);
        };
      }
      window.addEventListener('resize', update);
      return () => {
        window.removeEventListener('resize', update);
        if (retryRaf !== null) cancelAnimationFrame(retryRaf);
      };
    }, []);

    // Canvas WebGL/2D context-loss & context-restored safety + explicit GPU texture release on unmount (50x open/close safe!)
    useEffect(() => {
      const base = baseCanvasRef.current;
      const live = liveCanvasRef.current;
      const onContextLost = (e: Event) => {
        e.preventDefault();
        baseRenderSnapRef.current = null;
        setCanvasContextLost(true);
      };
      const onContextRestored = () => {
        baseRenderSnapRef.current = null;
        setCanvasContextLost(false);
        setRedrawNonce((n) => n + 1);
      };
      base?.addEventListener('contextlost', onContextLost);
      base?.addEventListener('contextrestored', onContextRestored);
      live?.addEventListener('contextlost', onContextLost);
      live?.addEventListener('contextrestored', onContextRestored);

      return () => {
        base?.removeEventListener('contextlost', onContextLost);
        base?.removeEventListener('contextrestored', onContextRestored);
        live?.removeEventListener('contextlost', onContextLost);
        live?.removeEventListener('contextrestored', onContextRestored);
        // Explicitly release browser GPU backing store on unmount to prevent black canvas after 50x open/close
        if (base) {
          base.width = 0;
          base.height = 0;
        }
        if (live) {
          live.width = 0;
          live.height = 0;
        }
      };
    }, []);

    // CRITICAL Safari/iPad fix: non-passive touchstart on the live canvas ONLY
    useEffect(() => {
      const canvas = liveCanvasRef.current;
      if (!canvas) return;
      const onTouchStart = (e: TouchEvent) => {
        e.preventDefault();
      };
      const onGestureStart = (e: Event) => {
        e.preventDefault();
      };
      canvas.addEventListener('touchstart', onTouchStart, { passive: false });
      canvas.addEventListener('gesturestart', onGestureStart, { passive: false });
      return () => {
        canvas.removeEventListener('touchstart', onTouchStart);
        canvas.removeEventListener('gesturestart', onGestureStart);
      };
    }, []);

    // Cancel any pending rAF or long-press timer on unmount
    useEffect(() => {
      return () => {
        longPressCtrlRef.current.cancel();
        if (rafIdRef.current !== null) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
        if (cursorRafRef.current !== null) {
          cancelAnimationFrame(cursorRafRef.current);
          cursorRafRef.current = null;
        }
      };
    }, []);

    // Reset selection & pan on page switch
    useEffect(() => {
      setSelectedStrokes(new Set());
      setSelectedShapes(new Set());
      setSelectedTexts(new Set());
      setPan({ x: 0, y: 0 });
    }, [page.id]);

    // Load immutable background reference diagram
    useEffect(() => {
      if (!page.backgroundImageUrl) {
        setBgImg(null);
        return;
      }
      let active = true;
      let objUrl: string | null = null;
      fetch(page.backgroundImageUrl, { credentials: 'include' })
        .then((res) => (res.ok ? res.blob() : null))
        .then(async (blob) => {
          if (!active || !blob) return;
          objUrl = URL.createObjectURL(blob);
          const img = new Image();
          img.src = objUrl;
          await img.decode();
          if (active) setBgImg(img);
        })
        .catch(() => {
          if (active) setBgImg(null);
        });
      return () => {
        active = false;
        if (objUrl) URL.revokeObjectURL(objUrl);
      };
    }, [page.backgroundImageUrl]);

    const getCanvasPixelSize = useCallback(() => {
      const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
      const maxW = 1500;
      const scale = Math.min(dpr, maxW / Math.max(page.width, page.height));
      return {
        w: Math.max(600, Math.round(page.width * scale)),
        h: Math.max(600, Math.round(page.height * scale)),
      };
    }, [page.width, page.height]);

    // O(1) incremental baseCanvas commit when only 1 new stroke is appended; full redraw otherwise!
    useEffect(() => {
      const canvas = baseCanvasRef.current;
      if (!canvas) return;
      const { w, h } = getCanvasPixelSize();
      const sizeChanged = canvas.width !== w || canvas.height !== h;
      if (sizeChanged) {
        canvas.width = w;
        canvas.height = h;
      }
      const live = liveCanvasRef.current;
      if (live && (live.width !== w || live.height !== h)) {
        live.width = w;
        live.height = h;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        setCanvasContextLost(true);
        return;
      }
      if (canvasContextLost) setCanvasContextLost(false);

      const prev = baseRenderSnapRef.current;
      const lastStroke = page.strokes[page.strokes.length - 1] || null;
      const canIncrementalAppend =
        Boolean(prev) &&
        !sizeChanged &&
        prev!.pageId === page.id &&
        prev!.template === page.template &&
        prev!.orientation === page.orientation &&
        prev!.w === w &&
        prev!.h === h &&
        prev!.darkPaper === darkPaper &&
        prev!.bgImg === bgImg &&
        !prev!.hasSelection &&
        !hasSelection &&
        prev!.shapeCount === page.shapes.length &&
        prev!.textCount === page.texts.length &&
        page.strokes.length === prev!.strokeCount + 1 &&
        (prev!.strokeCount === 0 || page.strokes[prev!.strokeCount - 1]?.id === prev!.lastStrokeId) &&
        Boolean(lastStroke) &&
        lastStroke!.tool !== 'eraser_pixel' &&
        lastStroke!.tool !== 'highlighter';

      if (canIncrementalAppend && lastStroke) {
        drawStroke(ctx, lastStroke, w, h, { darkPaper });
      } else {
        renderPageToContext(ctx, page, w, h, {
          darkPaper,
          exportMode: false,
          backgroundImage: bgImg,
          selectedStrokeIds: selectedStrokes,
          selectedShapeIds: selectedShapes,
          selectedTextIds: selectedTexts,
        });
      }

      baseRenderSnapRef.current = {
        pageId: page.id,
        template: page.template,
        orientation: page.orientation,
        w,
        h,
        darkPaper,
        bgImg,
        strokeCount: page.strokes.length,
        lastStrokeId: lastStroke?.id || null,
        shapeCount: page.shapes.length,
        textCount: page.texts.length,
        hasSelection,
      };
    }, [page, bgImg, darkPaper, selectedStrokes, selectedShapes, selectedTexts, hasSelection, getCanvasPixelSize, redrawNonce, canvasContextLost]);

    const clearLiveOverlay = useCallback(() => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      liveRenderedCountRef.current = 0;
      const live = liveCanvasRef.current;
      if (!live) return;
      const ctx = live.getContext('2d');
      ctx?.clearRect(0, 0, live.width, live.height);
    }, []);

    // === Lightweight DOM Custom Cursor (rAF-positioned, ZERO React re-renders on pointermove!) ===
    const hideDomCursor = useCallback(() => {
      if (cursorRafRef.current !== null) {
        cancelAnimationFrame(cursorRafRef.current);
        cursorRafRef.current = null;
      }
      const el = cursorElRef.current;
      if (el) {
        el.style.opacity = '0';
        el.dataset.cursorVisible = 'false';
      }
      if (customCursorVisibleRef.current) {
        customCursorVisibleRef.current = false;
        setCustomCursorVisible(false);
      }
    }, []);

    const paintDomCursorImmediate = useCallback(() => {
      cursorRafRef.current = null;
      const el = cursorElRef.current;
      const pos = lastPointerPosRef.current;
      const pageEl = pageContainerRef.current;
      const vpEl = viewportRef.current;
      if (!el || !pos || !pageEl || !vpEl || readOnly || !isHoverCursorPointerType(pos.pointerType)) {
        hideDomCursor();
        return;
      }

      const activeTool = tempHardwareEraserRef.current ? eraserModeRef.current : toolRef.current;
      const pageRect = pageEl.getBoundingClientRect();
      const vpRect = vpEl.getBoundingClientRect();
      if (pageRect.width <= 0 || pageRect.height <= 0) {
        hideDomCursor();
        return;
      }

      // Check whether pointer is actually over the paper sheet (for hover) or actively dragging
      const insidePaper =
        pos.clientX >= pageRect.left &&
        pos.clientX <= pageRect.right &&
        pos.clientY >= pageRect.top &&
        pos.clientY <= pageRect.bottom;
      if (!insidePaper && !cursorActivePressRef.current) {
        hideDomCursor();
        return;
      }

      const isEraser = activeTool === 'eraser_stroke' || activeTool === 'eraser_pixel';
      const isBrush = activeTool === 'pen' || activeTool === 'ballpoint' || activeTool === 'highlighter';
      if (!isEraser && !(isBrush && hoverPreviewEnabled)) {
        hideDomCursor();
        return;
      }

      const geom = computeToolCursorGeometry({
        tool: activeTool,
        eraserWidth: eraserWidthRef.current,
        strokeWidth: strokeWidthRef.current,
        pageWidth: pageRef.current.width,
        renderedPageWidthCss: pageRect.width,
        readOnly,
        customDomCursorVisible: true,
      });

      if (geom.kind === 'none' || geom.diameterCssPx <= 0) {
        hideDomCursor();
        return;
      }

      // Position relative to viewportRef's scrollable content box so zoom + scroll + pan stay 100% locked!
      const xInViewport = pos.clientX - vpRect.left + vpEl.scrollLeft;
      const yInViewport = pos.clientY - vpRect.top + vpEl.scrollTop;
      const d = geom.diameterCssPx;
      const active = cursorActivePressRef.current;

      el.style.width = `${d}px`;
      el.style.height = `${d}px`;
      el.style.transform = `translate3d(${(xInViewport - d / 2).toFixed(1)}px, ${(yInViewport - d / 2).toFixed(1)}px, 0)`;
      el.style.opacity = '1';
      el.dataset.cursorVisible = 'true';
      el.dataset.cursorKind = geom.kind;
      el.dataset.cursorActive = active ? 'true' : 'false';
      el.dataset.cursorDiameter = String(d);

      if (geom.kind === 'eraser_stroke') {
        el.style.borderRadius = '9999px';
        el.style.border = active ? '2px dashed rgba(225, 29, 72, 0.96)' : '1.75px dashed rgba(225, 29, 72, 0.88)';
        el.style.backgroundColor = active ? 'rgba(244, 63, 94, 0.22)' : 'rgba(244, 63, 94, 0.11)';
        el.style.boxShadow = '0 0 0 1px rgba(255, 255, 255, 0.85), inset 0 0 0 1px rgba(255, 255, 255, 0.55)';
      } else if (geom.kind === 'eraser_pixel') {
        el.style.borderRadius = '9999px';
        el.style.border = active ? '2px solid rgba(79, 70, 229, 0.98)' : '1.75px solid rgba(79, 70, 229, 0.9)';
        el.style.backgroundColor = active ? 'rgba(99, 102, 241, 0.24)' : 'rgba(99, 102, 241, 0.11)';
        el.style.boxShadow = '0 0 0 1px rgba(255, 255, 255, 0.88), inset 0 0 0 1px rgba(255, 255, 255, 0.6)';
      } else {
        // Brush tip landing point preview (proportional ink width & color)
        const isHl = activeTool === 'highlighter';
        el.style.borderRadius = '9999px';
        el.style.border = '1.25px solid rgba(255, 255, 255, 0.92)';
        el.style.backgroundColor = colorRef.current;
        el.style.opacity = isHl ? '0.32' : '0.68';
        el.style.boxShadow = '0 0 0 1px rgba(15, 23, 42, 0.45)';
      }

      if (isEraser) {
        if (!customCursorVisibleRef.current) {
          customCursorVisibleRef.current = true;
          setCustomCursorVisible(true);
        }
      } else if (customCursorVisibleRef.current) {
        customCursorVisibleRef.current = false;
        setCustomCursorVisible(false);
      }
    }, [hideDomCursor, hoverPreviewEnabled, readOnly]);

    const scheduleDomCursorUpdate = useCallback(
      (clientX: number, clientY: number, pointerType: string, isActivePress?: boolean) => {
        if (!isHoverCursorPointerType(pointerType)) {
          lastPointerPosRef.current = null;
          cursorActivePressRef.current = false;
          hideDomCursor();
          return;
        }
        lastPointerPosRef.current = { clientX, clientY, pointerType };
        if (isActivePress !== undefined) cursorActivePressRef.current = isActivePress;
        if (cursorRafRef.current === null) {
          cursorRafRef.current = requestAnimationFrame(paintDomCursorImmediate);
        }
      },
      [hideDomCursor, paintDomCursorImmediate]
    );

    // Immediately re-sync DOM cursor when tool, eraser size, brush width, zoom, pan, or viewport changes!
    useEffect(() => {
      if (lastPointerPosRef.current) {
        if (cursorRafRef.current === null) {
          cursorRafRef.current = requestAnimationFrame(paintDomCursorImmediate);
        }
      } else {
        hideDomCursor();
      }
    }, [tool, eraserMode, eraserWidth, strokeWidth, color, zoom, pan.x, pan.y, viewportWidth, readOnly, hoverPreviewEnabled, paintDomCursorImmediate, hideDomCursor]);

    // Clear stale live overlay when page mutates externally (e.g. Undo / Redo / Clear Page) while idle
    useEffect(() => {
      if (activeGestureRef.current === 'none') {
        clearLiveOverlay();
      }
    }, [page.strokes.length, page.shapes.length, page.texts.length, clearLiveOverlay]);

    // Clean up custom cursor & active gestures on window blur, tab hide, or context menu
    useEffect(() => {
      const handleBlurOrHide = () => {
        cursorActivePressRef.current = false;
        lastPointerPosRef.current = null;
        setIsPanning(false);
        hideDomCursor();
        if (activeGestureRef.current === 'none') {
          clearLiveOverlay();
        }
      };
      window.addEventListener('blur', handleBlurOrHide);
      document.addEventListener('visibilitychange', handleBlurOrHide);
      return () => {
        window.removeEventListener('blur', handleBlurOrHide);
        document.removeEventListener('visibilitychange', handleBlurOrHide);
      };
    }, [hideDomCursor, clearLiveOverlay]);

    const buildCurrentLiveStroke = useCallback((pts: HandwritingPoint[]): HandwritingStroke => {
      const t = toolRef.current;
      const brushTool: 'pen' | 'ballpoint' | 'highlighter' =
        t === 'highlighter' ? 'highlighter' : t === 'ballpoint' ? 'ballpoint' : 'pen';
      return {
        id: 'live',
        tool: brushTool,
        color: colorRef.current,
        width: strokeWidthRef.current,
        opacity: opacityRef.current ?? (brushTool === 'highlighter' ? 0.34 : 1),
        pressureEnabled: brushTool === 'pen' && pressureEnabledRef.current,
        pressureSensitivity: pressureSensitivityRef.current,
        smoothing: smoothingRef.current,
        points: pts,
        bbox: [0, 0, 1, 1],
      };
    }, []);

    // rAF-scheduled O(1) incremental live stroke paint
    const flushLiveStrokeFrame = useCallback(() => {
      rafIdRef.current = null;
      const live = liveCanvasRef.current;
      if (!live) return;
      const ctx =
        live.getContext('2d', { desynchronized: true } as CanvasRenderingContext2DSettings) ||
        live.getContext('2d');
      if (!ctx) return;

      const pts = livePointsRef.current;
      if (pts.length === 0) return;

      const preview = buildCurrentLiveStroke(pts);
      if (preview.tool === 'highlighter') {
        // Single-path redraw prevents alpha self-overlap darkening on translucent highlighters
        ctx.clearRect(0, 0, live.width, live.height);
        drawStroke(ctx, preview, live.width, live.height, { darkPaper: darkPaperRef.current });
        liveRenderedCountRef.current = pts.length;
        return;
      }

      const fromIdx = liveRenderedCountRef.current;
      if (fromIdx < pts.length) {
        drawIncrementalStrokeSegments(ctx, preview, fromIdx, live.width, live.height, {
          darkPaper: darkPaperRef.current,
        });
        liveRenderedCountRef.current = pts.length;
      }
    }, [buildCurrentLiveStroke]);

    const scheduleLiveStrokeFrame = useCallback(() => {
      if (rafIdRef.current !== null) return;
      rafIdRef.current = requestAnimationFrame(flushLiveStrokeFrame);
    }, [flushLiveStrokeFrame]);

    const renderLiveShapeOverlay = useCallback(() => {
      const live = liveCanvasRef.current;
      if (!live || !liveShapeStartRef.current || !liveShapeCurRef.current) return;
      const ctx = live.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, live.width, live.height);
      const [x1, y1] = liveShapeStartRef.current;
      const [x2, y2] = liveShapeCurRef.current;
      const preview: HandwritingShapeElement = {
        id: 'live-shape',
        kind: shapeKind,
        x1,
        y1,
        x2,
        y2,
        color,
        strokeWidth: Math.max(1.8, strokeWidth),
      };
      drawShape(ctx, preview, live.width, live.height);
    }, [shapeKind, color, strokeWidth]);

    const renderLiveLassoOverlay = useCallback(() => {
      const live = liveCanvasRef.current;
      if (!live || lassoPolyRef.current.length < 2) return;
      const ctx = live.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, live.width, live.height);
      ctx.save();
      ctx.strokeStyle = '#4f46e5';
      ctx.fillStyle = 'rgba(99, 102, 241, 0.12)';
      ctx.lineWidth = Math.max(1.5, live.width / 600);
      ctx.setLineDash([7, 5]);
      ctx.beginPath();
      lassoPolyRef.current.forEach(([nx, ny], i) => {
        const px = nx * live.width;
        const py = ny * live.height;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }, []);

    // Perform an aspect-accurate swept stroke OR true vector partial erase step
    const executeEraseStep = useCallback(
      (e0Nx: number, e0Ny: number, e1Nx: number, e1Ny: number, mode: 'eraser_stroke' | 'eraser_pixel') => {
        const curPage = pageRef.current;
        const ew = eraserWidthRef.current;

        if (mode === 'eraser_stroke') {
          const hitStrokeIds = new Set<string>();
          for (const s of curPage.strokes) {
            if (hitTestStrokeByCapsule(s, e0Nx, e0Ny, e1Nx, e1Ny, ew, curPage.width, curPage.height)) {
              hitStrokeIds.add(s.id);
            }
          }
          const hitShapeIds = new Set<string>();
          for (const sh of curPage.shapes) {
            if (hitTestShapeByCapsule(sh, e0Nx, e0Ny, e1Nx, e1Ny, ew, curPage.width, curPage.height)) {
              hitShapeIds.add(sh.id);
            }
          }
          const hitTextIds = new Set<string>();
          for (const t of curPage.texts) {
            if (hitTestText(t, e1Nx, e1Ny) || hitTestText(t, e0Nx, e0Ny)) {
              hitTextIds.add(t.id);
            }
          }
          if (hitStrokeIds.size > 0 || hitShapeIds.size > 0 || hitTextIds.size > 0) {
            const shouldRecordUndo = !eraseUndoRecordedRef.current;
            eraseUndoRecordedRef.current = true;
            didEraseAnythingRef.current = true;
            onMutatePageRef.current(
              (p) => ({
                ...p,
                strokes: p.strokes.filter((s) => !hitStrokeIds.has(s.id)),
                shapes: p.shapes.filter((sh) => !hitShapeIds.has(sh.id)),
                texts: p.texts.filter((t) => !hitTextIds.has(t.id)),
              }),
              shouldRecordUndo
            );
          }
          return;
        }

        // True Vector Partial Eraser: splits ONLY intersected segments cleanly, leaving background paper 100% untouched!
        const splitRes = eraseStrokesPartially({
          strokes: curPage.strokes,
          e0Nx,
          e0Ny,
          e1Nx,
          e1Ny,
          eraserWidth: ew,
          pageWidth: curPage.width,
          pageHeight: curPage.height,
          makeId: () => makeLocalId('st'),
        });

        // Also allow partial eraser to remove line/shape if directly hit cleanly
        const hitShapeIds = new Set<string>();
        for (const sh of curPage.shapes) {
          if (hitTestShapeByCapsule(sh, e0Nx, e0Ny, e1Nx, e1Ny, ew * 0.75, curPage.width, curPage.height)) {
            hitShapeIds.add(sh.id);
          }
        }

        if (splitRes.changed || hitShapeIds.size > 0) {
          const shouldRecordUndo = !eraseUndoRecordedRef.current;
          eraseUndoRecordedRef.current = true;
          didEraseAnythingRef.current = true;
          onMutatePageRef.current(
            (p) => {
              const innerSplit = eraseStrokesPartially({
                strokes: p.strokes,
                e0Nx,
                e0Ny,
                e1Nx,
                e1Ny,
                eraserWidth: ew,
                pageWidth: p.width,
                pageHeight: p.height,
                makeId: () => makeLocalId('st'),
              });
              return {
                ...p,
                strokes: innerSplit.changed ? innerSplit.strokes : p.strokes,
                shapes: hitShapeIds.size > 0 ? p.shapes.filter((sh) => !hitShapeIds.has(sh.id)) : p.shapes,
              };
            },
            shouldRecordUndo
          );
        }
      },
      []
    );

    // Commit any active in-progress stroke synchronously
    const commitActiveStrokeNow = useCallback(
      (cancelled: boolean) => {
        const pts = livePointsRef.current;
        livePointsRef.current = [];
        clearLiveOverlay();
        if (pts.length > 0 && (!cancelled || pts.length >= 2)) {
          const base = buildCurrentLiveStroke(pts);
          const newStroke: HandwritingStroke = {
            ...base,
            id: makeLocalId('st'),
            bbox: computeStrokeBBox(pts),
          };
          onMutatePageRef.current((p) => ({ ...p, strokes: [...p.strokes, newStroke] }), true);
        }
      },
      [buildCurrentLiveStroke, clearLiveOverlay]
    );

    useImperativeHandle(
      ref,
      () => ({
        commitInProgressStroke: () => {
          longPressCtrlRef.current.cancel();
          if (activeGestureRef.current === 'draw_stroke' && livePointsRef.current.length > 0) {
            activePointerIdRef.current = null;
            activeGestureRef.current = 'none';
            palmCtrlRef.current.reset();
            commitActiveStrokeNow(false);
          }
        },
        getSafeViewportBounds: () => {
          const r = viewportRef.current?.getBoundingClientRect();
          if (!r) return null;
          return { left: r.left + 12, top: r.top + 12, right: r.right - 12, bottom: r.bottom - 12 };
        },
      }),
      [commitActiveStrokeNow]
    );

    const getPageRect = () => pageContainerRef.current?.getBoundingClientRect() || null;

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (readOnly) return;

      // Third-party stylus side-button actions (e.g. Surface Pen / Wacom barrel button)
      if (isStylusSideButtonPointer(e.nativeEvent)) {
        e.preventDefault();
        onStylusDetected?.();
        if (sideButtonAction === 'open_quick_bar') {
          onOpenArcRef.current?.({ clientX: e.clientX, clientY: e.clientY, viaSlide: false });
          return;
        }
        if (sideButtonAction === 'toggle_eraser') {
          onToggleEraserQuick?.();
          return;
        }
        // 'temp_eraser' falls through below with tempHardwareEraserRef = true
      }

      const decision = palmCtrlRef.current.onPointerDown(
        {
          pointerId: e.pointerId,
          pointerType: e.pointerType,
          clientX: e.clientX,
          clientY: e.clientY,
          width: e.width,
          height: e.height,
          timestampMs: e.timeStamp || Date.now(),
        },
        inputMode,
        tool === 'pan'
      );

      if (e.pointerType === 'pen') {
        onStylusDetected?.();
      }

      if (decision.action === 'ignore_palm' || decision.action === 'ignore_mode') {
        e.preventDefault();
        return;
      }

      e.preventDefault();
      if (typeof window !== 'undefined' && window.getSelection()?.toString()) {
        try {
          window.getSelection()?.removeAllRanges();
        } catch {
          // ignore
        }
      }

      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore synthetic events
      }

      // Palm-first-then-pen preemption: cleanly abort any stray touch gesture
      if (decision.action === 'draw' && decision.preemptTouch) {
        longPressCtrlRef.current.cancel();
        if (activeGestureRef.current === 'draw_stroke') {
          livePointsRef.current = [];
          clearLiveOverlay();
        }
        panStartRef.current = null;
        pinchStartRef.current = null;
        activeGestureRef.current = 'none';
        activePointerIdRef.current = null;
      }

      if (decision.action === 'pinch_zoom') {
        longPressCtrlRef.current.cancel();
        if (activeGestureRef.current === 'draw_stroke') {
          livePointsRef.current = [];
          clearLiveOverlay();
        }
        const metrics = palmCtrlRef.current.getTwoTouchMetrics();
        if (metrics) {
          pinchStartRef.current = {
            dist: metrics.dist,
            zoom: zoomRef.current,
            cx: metrics.cx,
            cy: metrics.cy,
            panX: panRef.current.x,
            panY: panRef.current.y,
          };
          activeGestureRef.current = 'pinch';
        }
        return;
      }

      if (decision.action === 'pan_single') {
        longPressCtrlRef.current.cancel();
        activePointerIdRef.current = e.pointerId;
        activePointerTypeRef.current = e.pointerType;
        activeGestureRef.current = 'pan';
        setIsPanning(true);
        hideDomCursor();
        panStartRef.current = {
          clientX: e.clientX,
          clientY: e.clientY,
          panX: panRef.current.x,
          panY: panRef.current.y,
        };
        return;
      }

      // Drawing / editing gesture
      const rect = getPageRect();
      if (!rect) return;
      const [nx, ny] = clientToNormalized(e.clientX, e.clientY, rect);
      activePointerIdRef.current = e.pointerId;
      activePointerTypeRef.current = e.pointerType;

      // Determine whether a hardware eraser tail or temporary side-button eraser is active
      const hwEraser =
        isHardwareEraserPointer(e.nativeEvent) ||
        (isStylusSideButtonPointer(e.nativeEvent) && sideButtonAction === 'temp_eraser');
      tempHardwareEraserRef.current = hwEraser;

      const effectiveTool: HandwritingTool = hwEraser ? eraserModeRef.current : tool;

      if (effectiveTool === 'text') {
        setTextModal({ nx, ny, value: '' });
        activeGestureRef.current = 'none';
        return;
      }

      // Arm zero-lag Stationary Long-Press recognizer for Arc Quick Toolbar (stylus or desktop mouse, never palm/touch!)
      const canArmLongPress =
        longPressQuickBarEnabled &&
        !hwEraser &&
        Boolean(onOpenArcRef.current) &&
        (e.pointerType === 'pen' || e.pointerType === 'mouse') &&
        (effectiveTool === 'pen' ||
          effectiveTool === 'ballpoint' ||
          effectiveTool === 'highlighter' ||
          effectiveTool === 'eraser_stroke' ||
          effectiveTool === 'eraser_pixel' ||
          effectiveTool === 'shape');

      if (canArmLongPress) {
        longPressCtrlRef.current.arm({
          pointerId: e.pointerId,
          clientX: e.clientX,
          clientY: e.clientY,
          delayMs: longPressDelayMs,
          tolerancePx: 9,
          onTrigger: ({ clientX, clientY }) => {
            // Abort temporary dot/shape/pending erase with ZERO ink & ZERO undo history!
            livePointsRef.current = [];
            liveShapeStartRef.current = null;
            liveShapeCurRef.current = null;
            pendingEraseStartNormRef.current = null;
            lastEraseNormRef.current = null;
            clearLiveOverlay();
            activeGestureRef.current = 'arc_slide';
            onOpenArcRef.current?.({ clientX, clientY, viaSlide: true });
          },
        });
      }

      // Eraser tools (Stroke Eraser & True Vector Partial Eraser)
      if (effectiveTool === 'eraser_stroke' || effectiveTool === 'eraser_pixel') {
        const mode = effectiveTool;
        activeEraseModeRef.current = mode;
        activeGestureRef.current = mode === 'eraser_stroke' ? 'erase_stroke' : 'erase_partial';
        eraseUndoRecordedRef.current = false;
        didEraseAnythingRef.current = false;
        lastEraseNormRef.current = [nx, ny];
        scheduleDomCursorUpdate(e.clientX, e.clientY, e.pointerType, true);

        if (canArmLongPress) {
          // Defer erasing the very first stationary spot until user moves slightly or lifts before long-press!
          // Prevents damaging ink underneath when user intentionally long-presses with Eraser selected.
          pendingEraseStartNormRef.current = [nx, ny];
        } else {
          pendingEraseStartNormRef.current = null;
          executeEraseStep(nx, ny, nx, ny, mode);
        }
        return;
      }

      if (effectiveTool === 'shape') {
        activeGestureRef.current = 'draw_shape';
        liveShapeStartRef.current = [nx, ny];
        liveShapeCurRef.current = [nx, ny];
        renderLiveShapeOverlay();
        return;
      }

      if (effectiveTool === 'lasso') {
        if (hasSelection) {
          const clickedSelected =
            page.strokes.some((s) => selectedStrokes.has(s.id) && hitTestStroke(s, nx, ny, 0.03)) ||
            page.shapes.some((s) => selectedShapes.has(s.id) && hitTestShape(s, nx, ny, 0.03)) ||
            page.texts.some((t) => selectedTexts.has(t.id) && hitTestText(t, nx, ny));
          if (clickedSelected) {
            activeGestureRef.current = 'drag_selection';
            dragLastNormRef.current = [nx, ny];
            return;
          }
        }
        setSelectedStrokes(new Set());
        setSelectedShapes(new Set());
        setSelectedTexts(new Set());
        activeGestureRef.current = 'lasso';
        lassoPolyRef.current = [[nx, ny]];
        renderLiveLassoOverlay();
        return;
      }

      // Standard brush drawing tool (pen, ballpoint, highlighter) — ZERO pen-down delay!
      activeGestureRef.current = 'draw_stroke';
      scheduleDomCursorUpdate(e.clientX, e.clientY, e.pointerType, true);
      const pressure = e.pointerType === 'pen' && e.pressure > 0 ? round4(e.pressure) : 0.5;
      livePointsRef.current = [[nx, ny, pressure]];
      liveRenderedCountRef.current = 0;
      flushLiveStrokeFrame();
    };

    const handlePointerEnter = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (readOnly) return;
      if (e.pointerType === 'pen') onStylusDetected?.();
      if (isHoverCursorPointerType(e.pointerType)) {
        scheduleDomCursorUpdate(e.clientX, e.clientY, e.pointerType, activeGestureRef.current !== 'none');
      }
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
      palmCtrlRef.current.onPointerMove({
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        clientX: e.clientX,
        clientY: e.clientY,
        timestampMs: e.timeStamp || Date.now(),
      });

      // Hover preview when desktop mouse OR Apple Pencil/stylus hovers without pressing down (ZERO side effects!)
      if (activeGestureRef.current === 'none') {
        if (!readOnly && e.buttons === 0 && isHoverCursorPointerType(e.pointerType)) {
          if (e.pointerType === 'pen') onStylusDetected?.();
          scheduleDomCursorUpdate(e.clientX, e.clientY, e.pointerType, false);
        } else if (!isHoverCursorPointerType(e.pointerType)) {
          hideDomCursor();
        }
        return;
      }

      if (activeGestureRef.current === 'pinch' && pinchStartRef.current) {
        const metrics = palmCtrlRef.current.getTwoTouchMetrics();
        if (metrics) {
          const nextZoom = Math.max(
            50,
            Math.min(300, Math.round(pinchStartRef.current.zoom * (metrics.dist / pinchStartRef.current.dist)))
          );
          onZoomChange(nextZoom);
          const dx = metrics.cx - pinchStartRef.current.cx;
          const dy = metrics.cy - pinchStartRef.current.cy;
          setPan({ x: pinchStartRef.current.panX + dx, y: pinchStartRef.current.panY + dy });
        }
        return;
      }

      if (activePointerIdRef.current !== e.pointerId) return;

      // Active slide-to-select on Arc Quick Toolbar!
      if (activeGestureRef.current === 'arc_slide') {
        onArcSlideMoveRef.current?.(e.clientX, e.clientY);
        return;
      }

      // Check stationary long-press cancellation on movement
      const brokeLongPress = longPressCtrlRef.current.onMove(e.pointerId, e.clientX, e.clientY);

      if (activeGestureRef.current === 'pan' && panStartRef.current) {
        const dx = e.clientX - panStartRef.current.clientX;
        const dy = e.clientY - panStartRef.current.clientY;
        setPan({ x: panStartRef.current.panX + dx, y: panStartRef.current.panY + dy });
        return;
      }

      const rect = getPageRect();
      if (!rect) return;

      if (activeGestureRef.current === 'draw_stroke') {
        scheduleDomCursorUpdate(e.clientX, e.clientY, e.pointerType, true);
        const nativeEv = e.nativeEvent as PointerEvent;
        const samples =
          typeof nativeEv.getCoalescedEvents === 'function' && nativeEv.getCoalescedEvents().length > 0
            ? nativeEv.getCoalescedEvents()
            : [nativeEv];

        let added = false;
        for (const sample of samples) {
          const [nx, ny] = clientToNormalized(sample.clientX, sample.clientY, rect);
          const last = livePointsRef.current[livePointsRef.current.length - 1];
          if (last && Math.hypot(nx - last[0], ny - last[1]) < 0.00045) continue;
          const p = sample.pointerType === 'pen' && sample.pressure > 0 ? round4(sample.pressure) : 0.5;
          livePointsRef.current.push([nx, ny, p]);
          added = true;
        }
        if (added) scheduleLiveStrokeFrame();
        return;
      }

      if (activeGestureRef.current === 'erase_stroke' || activeGestureRef.current === 'erase_partial') {
        const mode = activeEraseModeRef.current;
        const nativeEv = e.nativeEvent as PointerEvent;
        const samples =
          typeof nativeEv.getCoalescedEvents === 'function' && nativeEv.getCoalescedEvents().length > 0
            ? nativeEv.getCoalescedEvents()
            : [nativeEv];

        // If user hasn't moved beyond long-press tolerance yet while long-press is armed, only update ring preview
        if (pendingEraseStartNormRef.current && !brokeLongPress && longPressCtrlRef.current.isArmed()) {
          scheduleDomCursorUpdate(e.clientX, e.clientY, e.pointerType, true);
          return;
        }

        // Flush deferred starting spot as soon as real erasing drag begins
        if (pendingEraseStartNormRef.current) {
          const [sx, sy] = pendingEraseStartNormRef.current;
          pendingEraseStartNormRef.current = null;
          lastEraseNormRef.current = [sx, sy];
        }

        let prev = lastEraseNormRef.current;
        for (const sample of samples) {
          const [nx, ny] = clientToNormalized(sample.clientX, sample.clientY, rect);
          const [e0x, e0y] = prev || [nx, ny];
          executeEraseStep(e0x, e0y, nx, ny, mode);
          prev = [nx, ny];
        }
        if (prev) {
          lastEraseNormRef.current = prev;
        }
        scheduleDomCursorUpdate(e.clientX, e.clientY, e.pointerType, true);
        return;
      }

      const [nx, ny] = clientToNormalized(e.clientX, e.clientY, rect);

      if (activeGestureRef.current === 'draw_shape') {
        liveShapeCurRef.current = [nx, ny];
        renderLiveShapeOverlay();
        return;
      }

      if (activeGestureRef.current === 'lasso') {
        lassoPolyRef.current.push([nx, ny]);
        renderLiveLassoOverlay();
        return;
      }

      if (activeGestureRef.current === 'drag_selection' && dragLastNormRef.current) {
        const dx = nx - dragLastNormRef.current[0];
        const dy = ny - dragLastNormRef.current[1];
        if (Math.hypot(dx, dy) < 0.002) return;
        dragLastNormRef.current = [nx, ny];
        onMutatePage(
          (p) => ({
            ...p,
            strokes: p.strokes.map((s) => (selectedStrokes.has(s.id) ? translateStroke(s, dx, dy) : s)),
            shapes: p.shapes.map((sh) => (selectedShapes.has(sh.id) ? translateShape(sh, dx, dy) : sh)),
            texts: p.texts.map((t) =>
              selectedTexts.has(t.id)
                ? { ...t, x: round4(Math.max(0, Math.min(1, t.x + dx))), y: round4(Math.max(0, Math.min(1, t.y + dy))) }
                : t
            ),
          }),
          false
        );
      }
    };

    const finishGesture = (e: React.PointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
      const tapGesture = palmCtrlRef.current.onPointerUpOrCancel(
        e.pointerId,
        e.pointerType,
        e.timeStamp || Date.now(),
        cancelled
      );

      if (tapGesture === 'two_finger_tap' && twoFingerTapUndo && !readOnly) {
        onUndoRef.current?.();
      } else if (tapGesture === 'three_finger_tap' && threeFingerTapRedo && !readOnly) {
        onRedoRef.current?.();
      }

      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }

      if (activeGestureRef.current === 'pinch') {
        if (palmCtrlRef.current.getActiveTouchCount() < 2) {
          pinchStartRef.current = null;
          activeGestureRef.current = 'none';
        }
        return;
      }

      if (activePointerIdRef.current !== e.pointerId) return;

      const gesture = activeGestureRef.current;
      activePointerIdRef.current = null;
      activeGestureRef.current = 'none';
      cursorActivePressRef.current = false;
      setIsPanning(false);
      longPressCtrlRef.current.cancel();

      if (gesture === 'arc_slide') {
        onArcSlideEndRef.current?.(e.clientX, e.clientY, cancelled);
        hideDomCursor();
        return;
      }

      if (gesture === 'draw_stroke') {
        commitActiveStrokeNow(cancelled);
        if (!cancelled && isHoverCursorPointerType(e.pointerType)) {
          scheduleDomCursorUpdate(e.clientX, e.clientY, e.pointerType, false);
        } else {
          hideDomCursor();
        }
        return;
      }

      if (gesture === 'erase_stroke' || gesture === 'erase_partial') {
        const mode = activeEraseModeRef.current;
        // If user tapped once quickly with eraser (before long-press fired), execute a single spot erase!
        if (!cancelled && pendingEraseStartNormRef.current) {
          const [sx, sy] = pendingEraseStartNormRef.current;
          executeEraseStep(sx, sy, sx, sy, mode);
        }
        pendingEraseStartNormRef.current = null;
        lastEraseNormRef.current = null;
        clearLiveOverlay();
        const usedHwEraser = tempHardwareEraserRef.current;
        tempHardwareEraserRef.current = false;
        if (!cancelled && !usedHwEraser && didEraseAnythingRef.current && eraserAutoReturnRef.current) {
          onAutoReturnRef.current?.();
        }
        didEraseAnythingRef.current = false;
        eraseUndoRecordedRef.current = false;
        // Keep showing eraser circle immediately after releasing mouse/pen inside canvas!
        if (!cancelled && isHoverCursorPointerType(e.pointerType)) {
          scheduleDomCursorUpdate(e.clientX, e.clientY, e.pointerType, false);
        } else {
          hideDomCursor();
        }
        return;
      }

      if (gesture === 'draw_shape') {
        const start = liveShapeStartRef.current;
        const end = liveShapeCurRef.current;
        liveShapeStartRef.current = null;
        liveShapeCurRef.current = null;
        clearLiveOverlay();
        if (!cancelled && start && end && Math.hypot(end[0] - start[0], end[1] - start[1]) >= 0.01) {
          const newShape: HandwritingShapeElement = {
            id: makeLocalId('sh'),
            kind: shapeKind,
            x1: start[0],
            y1: start[1],
            x2: end[0],
            y2: end[1],
            color,
            strokeWidth: Math.max(1.8, strokeWidth),
          };
          onMutatePage((p) => ({ ...p, shapes: [...p.shapes, newShape] }), true);
        }
        return;
      }

      if (gesture === 'lasso') {
        const poly = lassoPolyRef.current;
        lassoPolyRef.current = [];
        clearLiveOverlay();
        if (!cancelled && poly.length >= 3) {
          const sSet = new Set(page.strokes.filter((s) => isStrokeInsideLasso(s, poly)).map((s) => s.id));
          const shSet = new Set(
            page.shapes
              .filter((sh) => pointInPolygon((sh.x1 + sh.x2) / 2, (sh.y1 + sh.y2) / 2, poly))
              .map((sh) => sh.id)
          );
          const tSet = new Set(page.texts.filter((t) => pointInPolygon(t.x, t.y, poly)).map((t) => t.id));
          setSelectedStrokes(sSet);
          setSelectedShapes(shSet);
          setSelectedTexts(tSet);
        }
        return;
      }

      if (gesture === 'drag_selection') {
        dragLastNormRef.current = null;
      }
      panStartRef.current = null;
    };

    const getSelectedPayload = () => ({
      strokes: page.strokes.filter((s) => selectedStrokes.has(s.id)),
      shapes: page.shapes.filter((sh) => selectedShapes.has(sh.id)),
      texts: page.texts.filter((t) => selectedTexts.has(t.id)),
    });

    const handleScaleSelection = (factor: number) => {
      const sel = getSelectedPayload();
      const xs: number[] = [];
      const ys: number[] = [];
      sel.strokes.forEach((s) => {
        xs.push(s.bbox[0], s.bbox[2]);
        ys.push(s.bbox[1], s.bbox[3]);
      });
      sel.shapes.forEach((sh) => {
        xs.push(sh.x1, sh.x2);
        ys.push(sh.y1, sh.y2);
      });
      if (xs.length === 0) return;
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
      const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
      onMutatePage(
        (p) => ({
          ...p,
          strokes: p.strokes.map((s) => (selectedStrokes.has(s.id) ? scaleStrokeAround(s, cx, cy, factor) : s)),
          shapes: p.shapes.map((sh) => (selectedShapes.has(sh.id) ? scaleShapeAround(sh, cx, cy, factor) : sh)),
        }),
        true
      );
    };

    const handleDuplicateSelection = () => {
      const sel = getSelectedPayload();
      onMutatePage(
        (p) => ({
          ...p,
          strokes: [...p.strokes, ...sel.strokes.map((s) => ({ ...translateStroke(s, 0.03, 0.03), id: makeLocalId('st') }))],
          shapes: [...p.shapes, ...sel.shapes.map((sh) => ({ ...translateShape(sh, 0.03, 0.03), id: makeLocalId('sh') }))],
          texts: [
            ...p.texts,
            ...sel.texts.map((t) => ({
              ...t,
              id: makeLocalId('tx'),
              x: round4(Math.min(0.95, t.x + 0.03)),
              y: round4(Math.min(0.95, t.y + 0.03)),
            })),
          ],
        }),
        true
      );
    };

    const handleDeleteSelection = () => {
      onMutatePage(
        (p) => ({
          ...p,
          strokes: p.strokes.filter((s) => !selectedStrokes.has(s.id)),
          shapes: p.shapes.filter((sh) => !selectedShapes.has(sh.id)),
          texts: p.texts.filter((t) => !selectedTexts.has(t.id)),
        }),
        true
      );
      setSelectedStrokes(new Set());
      setSelectedShapes(new Set());
      setSelectedTexts(new Set());
    };

    const aspectRatio = `${page.width} / ${page.height}`;
    const baseFitWidth = Math.max(
      280,
      Math.min(page.orientation === 'landscape' ? 1040 : 860, viewportWidth - 24)
    );

    const renderedPaperWidthCss = Math.round(baseFitWidth * (zoom / 100));
    const resolvedCursor = computeToolCursorGeometry({
      tool,
      eraserWidth,
      strokeWidth,
      pageWidth: page.width,
      renderedPageWidthCss: renderedPaperWidthCss,
      isPanning,
      readOnly,
      customDomCursorVisible: customCursorVisible,
    });

    return (
      <div
        ref={viewportRef}
        data-handwriting-canvas-zone="true"
        data-handwriting-no-select="true"
        onContextMenu={(e) => {
          e.preventDefault();
          cursorActivePressRef.current = false;
          hideDomCursor();
        }}
        onDragStart={(e) => e.preventDefault()}
        className="ec-hw-noselect relative flex-1 min-h-0 overflow-auto bg-[#F5F6F8] dark:bg-slate-950 flex items-start justify-center p-2.5 sm:p-4"
      >
        {/* Canvas 2D Context Lost Recovery Banner (prevents silent black canvas on GPU reset) */}
        {canvasContextLost && (
          <div
            data-testid="hw-canvas-context-lost-banner"
            className="fixed top-28 left-1/2 -translate-x-1/2 z-40 flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-semibold text-amber-900 shadow-lg"
          >
            <span>画布图形上下文已重置，正在恢复笔迹显示...</span>
            <button
              type="button"
              onClick={() => {
                baseRenderSnapRef.current = null;
                setCanvasContextLost(false);
                setRedrawNonce((n) => n + 1);
              }}
              className="rounded-lg bg-amber-600 px-2.5 py-1 text-white hover:bg-amber-700"
            >
              立即重绘
            </button>
          </div>
        )}
        {/* Lasso Selection Floating Action Bar */}
        {hasSelection && !readOnly && (
          <div
            data-testid="lasso-action-bar"
            data-handwriting-no-select="true"
            className="ec-hw-noselect fixed bottom-16 left-1/2 -translate-x-1/2 z-30 flex flex-wrap items-center gap-1.5 rounded-2xl border border-indigo-200 bg-white/95 px-3 py-1.5 shadow-xl text-xs backdrop-blur-xs"
          >
            <span className="font-bold text-indigo-700 px-1">
              已选 {selectedStrokes.size + selectedShapes.size + selectedTexts.size} 项
            </span>
            <button
              type="button"
              onClick={() => handleScaleSelection(1.15)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 hover:bg-slate-50"
              aria-label="放大选中笔迹"
            >
              <Scaling className="h-3.5 w-3.5" /> 放大
            </button>
            <button
              type="button"
              onClick={() => handleScaleSelection(0.85)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 hover:bg-slate-50"
              aria-label="缩小选中笔迹"
            >
              缩小
            </button>
            <button
              type="button"
              onClick={handleDuplicateSelection}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 hover:bg-slate-50"
              aria-label="复制选中笔迹"
            >
              <Copy className="h-3.5 w-3.5" /> 复制
            </button>
            {sheetKind === 'scratchpad' && onCopySelectionToFormalAnswer && (
              <button
                type="button"
                data-testid="lasso-copy-to-answer-btn"
                onClick={() => {
                  onCopySelectionToFormalAnswer(getSelectedPayload());
                  setSelectedStrokes(new Set());
                  setSelectedShapes(new Set());
                  setSelectedTexts(new Set());
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 font-bold text-white hover:bg-indigo-700"
              >
                <MoveRight className="h-3.5 w-3.5" /> 复制到答题纸
              </button>
            )}
            {onTransferSelectionToNote && (
              <button
                type="button"
                data-testid="lasso-save-to-note-btn"
                onClick={() => {
                  onTransferSelectionToNote(getSelectedPayload());
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 font-bold text-white hover:bg-emerald-700 whitespace-nowrap"
              >
                <NotebookPen className="h-3.5 w-3.5" /> 保存到笔记
              </button>
            )}
            {onAskAiSelection && (
              <button
                type="button"
                data-testid="lasso-ask-ai-btn"
                onClick={() => {
                  onAskAiSelection(getSelectedPayload());
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-2.5 py-1 font-bold text-white hover:bg-violet-700 whitespace-nowrap"
              >
                <Sparkles className="h-3.5 w-3.5" /> 问 AI
              </button>
            )}
            {otherPages.length > 0 && onCopySelectionToPage && (
              <select
                defaultValue=""
                aria-label="复制到其他页"
                onChange={(e) => {
                  if (!e.target.value) return;
                  onCopySelectionToPage(e.target.value, getSelectedPayload());
                  e.target.value = '';
                }}
                className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px]"
              >
                <option value="">复制到页...</option>
                {otherPages.map((op) => (
                  <option key={op.id} value={op.id}>
                    {op.label}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={handleDeleteSelection}
              className="inline-flex items-center gap-1 rounded-lg bg-rose-50 border border-rose-200 px-2 py-1 font-semibold text-rose-700 hover:bg-rose-100"
              aria-label="删除选中笔迹"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Zoomable, Pannable Electronic Paper Sheet (unified calm white sheet — no loud yellow border!) */}
        <div
          ref={pageContainerRef}
          data-testid="handwriting-paper-sheet"
          data-sheet-kind={sheetKind}
          data-stroke-count={page.strokes.length}
          style={{
            width: `${renderedPaperWidthCss}px`,
            aspectRatio,
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
          }}
          className="relative shrink-0 rounded-md bg-white dark:bg-slate-900 border border-[#E5E7EB] dark:border-slate-700/80 shadow-[0_2px_10px_rgba(15,23,42,0.06)] overflow-hidden"
        >
          {/* Static Committed Base Layer */}
          <canvas
            ref={baseCanvasRef}
            className="ec-hw-canvas absolute inset-0 h-full w-full pointer-events-none"
          />
          {/* Live Interactive Pointer Overlay Layer */}
          <canvas
            ref={liveCanvasRef}
            data-testid="handwriting-live-canvas"
            data-active-tool={tool}
            data-native-cursor={resolvedCursor.nativeCursor}
            onPointerEnter={handlePointerEnter}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={(e) => finishGesture(e, false)}
            onPointerCancel={(e) => {
              finishGesture(e, true);
              hideDomCursor();
            }}
            onLostPointerCapture={(e) => finishGesture(e, true)}
            onPointerLeave={() => {
              lastPointerPosRef.current = null;
              cursorActivePressRef.current = false;
              hideDomCursor();
              if (activeGestureRef.current === 'none') clearLiveOverlay();
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              cursorActivePressRef.current = false;
              hideDomCursor();
            }}
            onDragStart={(e) => e.preventDefault()}
            style={{
              touchAction: 'none',
              cursor: resolvedCursor.nativeCursor,
            }}
            className="ec-hw-canvas absolute inset-0 h-full w-full"
          />
        </div>

        {/* Dedicated Lightweight DOM Custom Cursor Overlay (rAF-positioned, ZERO React re-renders on pointermove!) */}
        <div
          ref={cursorElRef}
          data-testid="hw-custom-cursor"
          data-cursor-visible="false"
          data-cursor-kind="none"
          data-cursor-active="false"
          data-cursor-diameter="0"
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            opacity: 0,
            pointerEvents: 'none',
            zIndex: 25,
            willChange: 'transform, width, height',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {/* Subtle center precision dot for eraser aiming */}
          {(tool === 'eraser_stroke' || tool === 'eraser_pixel') && (
            <span
              style={{
                width: '3px',
                height: '3px',
                borderRadius: '9999px',
                backgroundColor:
                  tool === 'eraser_stroke' ? 'rgba(225, 29, 72, 0.85)' : 'rgba(79, 70, 229, 0.88)',
              }}
            />
          )}
        </div>

        {/* Inline Textbox Placement Dialog */}
        {textModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
            <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-4 shadow-xl space-y-3 text-xs">
              <div className="font-bold text-slate-900">添加文字标注</div>
              <textarea
                rows={3}
                autoFocus
                value={textModal.value}
                onChange={(e) => setTextModal({ ...textModal, value: e.target.value })}
                placeholder="输入公式说明、IP地址、UML多重性(如 1..*) ..."
                className="ec-hw-allow-select w-full rounded-xl border border-slate-300 p-2.5 text-xs"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setTextModal(null)}
                  className="rounded-lg border border-slate-200 px-3 py-1.5 text-slate-600"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const text = textModal.value.trim();
                    if (text) {
                      const newText: HandwritingTextElement = {
                        id: makeLocalId('tx'),
                        x: textModal.nx,
                        y: textModal.ny,
                        text,
                        color,
                        fontSize: Math.max(16, strokeWidth * 6),
                      };
                      onMutatePage((p) => ({ ...p, texts: [...p.texts, newText] }), true);
                    }
                    setTextModal(null);
                  }}
                  className="rounded-lg bg-indigo-600 px-3 py-1.5 font-bold text-white hover:bg-indigo-700"
                >
                  确定
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }
);
HandwritingCanvasStage.displayName = 'HandwritingCanvasStage';
