export interface FloatingPopoverAnchorRect {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface FloatingPopoverLayout {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  placement: 'bottom' | 'top' | 'right' | 'left';
}

const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;

/**
 * Pure, viewport-safe floating menu coordinate calculator for the Handwriting Toolbar Portal.
 * - Top toolbar -> expands downward (flips upward if near bottom edge)
 * - Left toolbar -> expands to the right (shifts upward if near bottom edge)
 * - Right toolbar -> expands to the left (shifts upward if near bottom edge)
 * - Always clamps inside [MARGIN, viewport - MARGIN] and computes a safe maxHeight for internal scrolling.
 */
export function computeToolbarPopoverLayout(params: {
  anchor: FloatingPopoverAnchorRect;
  toolbarPosition: 'top' | 'left' | 'right';
  viewportWidth: number;
  viewportHeight: number;
  preferredWidth?: number;
  measuredHeight?: number;
  maxAllowedHeight?: number;
}): FloatingPopoverLayout {
  const {
    anchor,
    toolbarPosition,
    viewportWidth,
    viewportHeight,
    preferredWidth = 304,
    measuredHeight = 360,
    maxAllowedHeight = 460,
  } = params;

  const vw = Math.max(320, viewportWidth);
  const vh = Math.max(240, viewportHeight);
  const width = Math.max(240, Math.min(preferredWidth, vw - VIEWPORT_MARGIN * 2));
  const globalMaxH = Math.max(160, Math.min(maxAllowedHeight, vh - VIEWPORT_MARGIN * 2));
  const estH = Math.min(Math.max(160, measuredHeight), globalMaxH);

  if (toolbarPosition === 'top') {
    const rawLeft = anchor.right - width;
    const left = Math.round(Math.max(VIEWPORT_MARGIN, Math.min(rawLeft, vw - width - VIEWPORT_MARGIN)));
    const availBelow = Math.floor(vh - anchor.bottom - ANCHOR_GAP - VIEWPORT_MARGIN);
    const availAbove = Math.floor(anchor.top - ANCHOR_GAP - VIEWPORT_MARGIN);

    if (availBelow >= Math.min(estH, 240) || availBelow >= availAbove) {
      const maxHeight = Math.max(160, Math.min(globalMaxH, availBelow));
      const top = Math.round(Math.max(VIEWPORT_MARGIN, Math.min(anchor.bottom + ANCHOR_GAP, vh - maxHeight - VIEWPORT_MARGIN)));
      return { top, left, width, maxHeight, placement: 'bottom' };
    }

    const maxHeight = Math.max(160, Math.min(globalMaxH, availAbove));
    const usedH = Math.min(estH, maxHeight);
    const top = Math.round(Math.max(VIEWPORT_MARGIN, anchor.top - ANCHOR_GAP - usedH));
    return { top, left, width, maxHeight, placement: 'top' };
  }

  if (toolbarPosition === 'left') {
    const rawLeft = anchor.right + ANCHOR_GAP;
    const left = Math.round(Math.max(VIEWPORT_MARGIN, Math.min(rawLeft, vw - width - VIEWPORT_MARGIN)));
    const top = Math.round(Math.max(VIEWPORT_MARGIN, Math.min(anchor.top, vh - estH - VIEWPORT_MARGIN)));
    const maxHeight = Math.max(160, Math.min(globalMaxH, vh - top - VIEWPORT_MARGIN));
    return { top, left, width, maxHeight, placement: 'right' };
  }

  // toolbarPosition === 'right'
  const rawLeft = anchor.left - width - ANCHOR_GAP;
  const left = Math.round(Math.max(VIEWPORT_MARGIN, Math.min(rawLeft, vw - width - VIEWPORT_MARGIN)));
  const top = Math.round(Math.max(VIEWPORT_MARGIN, Math.min(anchor.top, vh - estH - VIEWPORT_MARGIN)));
  const maxHeight = Math.max(160, Math.min(globalMaxH, vh - top - VIEWPORT_MARGIN));
  return { top, left, width, maxHeight, placement: 'left' };
}
