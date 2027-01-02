import type { HandwritingTool } from '../../../../shared/contracts/index.ts';
import { getEraserRadiusLogical } from './partialEraser.ts';

export type CustomCursorKind = 'none' | 'eraser_stroke' | 'eraser_pixel' | 'brush_tip';

export interface CursorGeometry {
  kind: CustomCursorKind;
  /** Exact diameter in CSS pixels matching actual erasing / ink rendering width on screen. */
  diameterCssPx: number;
  /** Native CSS cursor fallback or active cursor string. */
  nativeCursor: string;
  /** Whether native cursor should be hidden (ONLY when custom DOM cursor is genuinely active & visible). */
  hideNativeCursor: boolean;
}

/**
 * Computes the EXACT rendered screen diameter (in CSS px) for the eraser ring or brush tip preview,
 * guaranteed 1:1 consistent with `hitTestStrokeByCapsule` and `eraseStrokesPartially` across:
 *  - Canvas zoom (50%, 100%, 200%, 300%)
 *  - Browser zoom (80%, 100%, 125%, 150%)
 *  - Fullscreen & split-screen resize
 *  - Standard & HiDPI/Retina DPR
 */
export function computeToolCursorGeometry(params: {
  tool: HandwritingTool;
  eraserWidth: number;
  strokeWidth: number;
  pageWidth: number;
  renderedPageWidthCss: number;
  isPanning?: boolean;
  readOnly?: boolean;
  /** True ONLY when the lightweight DOM cursor element is mounted and actively tracking mouse/pen hover. */
  customDomCursorVisible: boolean;
}): CursorGeometry {
  const {
    tool,
    eraserWidth,
    strokeWidth,
    pageWidth,
    renderedPageWidthCss,
    isPanning = false,
    readOnly = false,
    customDomCursorVisible,
  } = params;

  if (readOnly) {
    return {
      kind: 'none',
      diameterCssPx: 0,
      nativeCursor: 'default',
      hideNativeCursor: false,
    };
  }

  const safePageW = Math.max(100, Number(pageWidth) || 1000);
  const safeRenderedW = Math.max(100, Number(renderedPageWidthCss) || safePageW);
  const cssPerLogicalPx = safeRenderedW / safePageW;

  if (tool === 'eraser_stroke' || tool === 'eraser_pixel') {
    const logicalRadius = getEraserRadiusLogical(eraserWidth, safePageW);
    // Exact 1:1 diameter matching actual erasing disk diameter (2 * logicalRadius * cssScale)
    const diameterCssPx = Math.max(8, Math.round(logicalRadius * 2 * cssPerLogicalPx * 10) / 10);
    // Fail-safe rule: ONLY hide native cursor when our custom DOM cursor is genuinely visible & rendered!
    const hideNativeCursor = Boolean(customDomCursorVisible && diameterCssPx >= 8);
    return {
      kind: tool,
      diameterCssPx,
      nativeCursor: hideNativeCursor ? 'none' : 'crosshair',
      hideNativeCursor,
    };
  }

  if (tool === 'pan') {
    return {
      kind: 'none',
      diameterCssPx: 0,
      nativeCursor: isPanning ? 'grabbing' : 'grab',
      hideNativeCursor: false,
    };
  }

  if (tool === 'text') {
    return {
      kind: 'none',
      diameterCssPx: 0,
      nativeCursor: 'text',
      hideNativeCursor: false,
    };
  }

  if (tool === 'lasso') {
    return {
      kind: 'none',
      diameterCssPx: 0,
      nativeCursor: 'crosshair',
      hideNativeCursor: false,
    };
  }

  if (tool === 'shape') {
    return {
      kind: 'none',
      diameterCssPx: 0,
      nativeCursor: 'crosshair',
      hideNativeCursor: false,
    };
  }

  // Brush tools (pen, ballpoint, highlighter): show crisp crosshair + proportional tip dot preview
  const scaleLogical = safePageW / 1000;
  const effectiveWidthLogical = (tool === 'highlighter' ? strokeWidth * 3.8 : strokeWidth) * scaleLogical;
  const diameterCssPx = Math.max(4, Math.min(96, Math.round(effectiveWidthLogical * cssPerLogicalPx * 10) / 10));
  return {
    kind: 'brush_tip',
    diameterCssPx,
    nativeCursor: 'crosshair',
    hideNativeCursor: false,
  };
}

/**
 * Determines whether a pointer event type should drive desktop/stylus hover cursor preview.
 * Explicitly supports BOTH `mouse` and `pen`, and ignores `touch` (fingers should not leave floating desktop cursors).
 */
export function isHoverCursorPointerType(pointerType: string | undefined | null): boolean {
  return pointerType === 'mouse' || pointerType === 'pen';
}
