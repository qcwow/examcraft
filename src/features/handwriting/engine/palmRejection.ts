import type { InputModePolicy } from '../../../../shared/contracts/index.ts';

export type PointerRoleDecision =
  | { action: 'draw'; preemptTouch?: boolean }
  | { action: 'pan_single' }
  | { action: 'pinch_zoom' }
  | { action: 'ignore_palm' }
  | { action: 'ignore_mode' };

export type MultiFingerTapGesture = 'two_finger_tap' | 'three_finger_tap' | null;

export interface PointerSampleInfo {
  pointerId: number;
  pointerType: string; // 'pen' | 'touch' | 'mouse'
  clientX: number;
  clientY: number;
  width?: number;
  height?: number;
  timestampMs: number;
}

const PEN_PALM_COOLDOWN_MS = 450;
const PALM_CONTACT_PX_THRESHOLD = 28;
const TWO_FINGER_TAP_MAX_MS = 280;
const THREE_FINGER_TAP_MAX_MS = 330;
const MULTI_TAP_MAX_MOVE_PX = 18;

/**
 * Pure, deterministic Apple Pencil / Stylus Palm Rejection & Multi-Touch Gesture Arbitrator.
 *
 * Supported policies:
 * - `smart` (default): Automatically enables stylus-priority palm rejection the first time a
 *   `pointerType === 'pen'` is detected; before a stylus is detected, allows 1-finger touch writing
 *   and 2-finger pinch-zoom + pan so touch-only tablets/phones work seamlessly.
 * - `pen_only`: Strictly stylus-only writing & erasing. Resting palm or single finger NEVER produces
 *   ink or accidental page jumps; 2 fingers smoothly pinch-zoom and pan; if palm lands BEFORE the
 *   stylus, the stylus immediately preempts the palm cleanly without breaking the stroke.
 * - `pen_and_touch`: Both stylus and small 1-finger touch draw; active stylus + cooldown + large
 *   contact area (>=28px) still reject resting palms; 2 fingers pinch-zoom + pan.
 * - `mouse_only`: Mouse & pen draw; 1-finger touch pans, 2 fingers pinch-zoom + pan.
 *
 * Also recognizes clean 2-finger tap (Undo) & 3-finger tap (Redo) bursts while strictly ignoring
 * resting palms, pen-cooldown touches, and pinch/pan drags!
 */
export class PalmRejectionController {
  private activePenId: number | null = null;
  private lastPenUpTs = 0;
  private activeTouches = new Map<
    number,
    { x: number; y: number; startX: number; startY: number; downTs: number }
  >();
  private suppressedTouchIds = new Set<number>();
  private hasSeenPen = false;

  // Multi-finger quick-tap burst state
  private burstStartTs = 0;
  private burstMaxFingers = 0;
  private burstMaxMovePx = 0;
  private burstInvalidated = false;

  public didDetectStylus(): boolean {
    return this.hasSeenPen;
  }

  public setStylusDetected(seen: boolean): void {
    this.hasSeenPen = seen;
  }

  public getActiveTouchCount(): number {
    return this.activeTouches.size;
  }

  public isPenActive(): boolean {
    return this.activePenId !== null;
  }

  public getTwoTouchPoints(): [{ x: number; y: number }, { x: number; y: number }] | null {
    if (this.activeTouches.size < 2) return null;
    const vals = Array.from(this.activeTouches.values());
    return [
      { x: vals[0].x, y: vals[0].y },
      { x: vals[1].x, y: vals[1].y },
    ];
  }

  public getTwoTouchMetrics(): { dist: number; cx: number; cy: number } | null {
    const pair = this.getTwoTouchPoints();
    if (!pair) return null;
    const dist = Math.max(10, Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y));
    return {
      dist,
      cx: (pair[0].x + pair[1].x) / 2,
      cy: (pair[0].y + pair[1].y) / 2,
    };
  }

  private resetBurst(): void {
    this.burstStartTs = 0;
    this.burstMaxFingers = 0;
    this.burstMaxMovePx = 0;
    this.burstInvalidated = false;
  }

  public onPointerDown(
    info: PointerSampleInfo,
    mode: InputModePolicy,
    isPanToolSelected: boolean
  ): PointerRoleDecision {
    const pType = info.pointerType || 'mouse';

    if (pType === 'pen') {
      const hadActiveTouches = this.activeTouches.size > 0;
      if (hadActiveTouches) {
        for (const tid of this.activeTouches.keys()) {
          this.suppressedTouchIds.add(tid);
        }
        this.activeTouches.clear();
      }
      this.resetBurst();
      this.hasSeenPen = true;
      this.activePenId = info.pointerId;
      return isPanToolSelected
        ? { action: 'pan_single' }
        : { action: 'draw', preemptTouch: hadActiveTouches };
    }

    if (pType === 'touch') {
      // Pen-priority palm lock: reject ALL touch contacts while stylus is down or within cooldown
      if (
        this.activePenId !== null ||
        (this.lastPenUpTs > 0 && info.timestampMs - this.lastPenUpTs < PEN_PALM_COOLDOWN_MS)
      ) {
        this.suppressedTouchIds.add(info.pointerId);
        this.burstInvalidated = true;
        return { action: 'ignore_palm' };
      }

      // Large contact ellipse heuristic (resting palm heel on screen)
      const isLargePalm =
        (typeof info.width === 'number' && info.width >= PALM_CONTACT_PX_THRESHOLD) ||
        (typeof info.height === 'number' && info.height >= PALM_CONTACT_PX_THRESHOLD);
      if (isLargePalm) {
        this.suppressedTouchIds.add(info.pointerId);
        this.burstInvalidated = true;
        return { action: 'ignore_palm' };
      }

      if (this.activeTouches.size === 0) {
        this.burstStartTs = info.timestampMs;
        this.burstMaxFingers = 1;
        this.burstMaxMovePx = 0;
        this.burstInvalidated = false;
      }

      this.activeTouches.set(info.pointerId, {
        x: info.clientX,
        y: info.clientY,
        startX: info.clientX,
        startY: info.clientY,
        downTs: info.timestampMs,
      });

      if (this.activeTouches.size > this.burstMaxFingers) {
        this.burstMaxFingers = this.activeTouches.size;
      }

      // 2+ finger gesture triggers pinch-zoom + pan (and may complete as 2/3-finger tap if lifted quickly!)
      if (this.activeTouches.size >= 2) {
        return { action: 'pinch_zoom' };
      }

      if (isPanToolSelected || mode === 'mouse_only') {
        return { action: 'pan_single' };
      }

      if (mode === 'pen_only' || (mode === 'smart' && this.hasSeenPen)) {
        return { action: 'ignore_palm' };
      }

      return { action: 'draw' };
    }

    // Mouse input
    if (isPanToolSelected) return { action: 'pan_single' };
    return { action: 'draw' };
  }

  public onPointerMove(info: PointerSampleInfo): void {
    if (info.pointerType === 'touch') {
      if (this.suppressedTouchIds.has(info.pointerId)) return;
      const existing = this.activeTouches.get(info.pointerId);
      if (existing) {
        const moveDist = Math.hypot(info.clientX - existing.startX, info.clientY - existing.startY);
        if (moveDist > this.burstMaxMovePx) this.burstMaxMovePx = moveDist;
        if (moveDist > MULTI_TAP_MAX_MOVE_PX) this.burstInvalidated = true;
        this.activeTouches.set(info.pointerId, {
          ...existing,
          x: info.clientX,
          y: info.clientY,
        });
      }
    }
  }

  /**
   * Call on pointerup / pointercancel. Returns `'two_finger_tap'` or `'three_finger_tap'`
   * only when a clean, quick, non-palm, non-moving multi-finger tap burst finishes cleanly!
   */
  public onPointerUpOrCancel(
    pointerId: number,
    pointerType: string,
    timestampMs: number,
    cancelled = false
  ): MultiFingerTapGesture {
    if (pointerType === 'pen' && this.activePenId === pointerId) {
      this.activePenId = null;
      this.lastPenUpTs = timestampMs;
    }
    this.suppressedTouchIds.delete(pointerId);
    const wasTrackedTouch = this.activeTouches.delete(pointerId);
    if (cancelled) {
      this.burstInvalidated = true;
    }

    if (pointerType === 'touch' && wasTrackedTouch && this.activeTouches.size === 0) {
      const duration = Math.max(0, timestampMs - this.burstStartTs);
      const maxFingers = this.burstMaxFingers;
      const maxMove = this.burstMaxMovePx;
      const invalid = this.burstInvalidated;
      this.resetBurst();

      if (!invalid && maxMove <= MULTI_TAP_MAX_MOVE_PX) {
        if (maxFingers === 2 && duration <= TWO_FINGER_TAP_MAX_MS) {
          return 'two_finger_tap';
        }
        if (maxFingers === 3 && duration <= THREE_FINGER_TAP_MAX_MS) {
          return 'three_finger_tap';
        }
      }
    }
    return null;
  }

  public reset(): void {
    this.activePenId = null;
    this.activeTouches.clear();
    this.suppressedTouchIds.clear();
    this.resetBurst();
  }
}
