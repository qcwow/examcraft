/**
 * Zero-lag Stationary Pen-Tip Long-Press Gesture Recognizer.
 *
 * Guarantees:
 * - Immediate pen-down drawing feedback (zero artificial hold-delay before ink appears).
 * - Automatically cancels as soon as pointer displaces beyond `tolerancePx` (normal writing & mid-stroke pauses NEVER trigger it!).
 * - Lifting before `delayMs` cleanly cancels so decimal points (`.`), periods (`。`), and dots are NEVER lost.
 * - Fires callback with anchor `(clientX, clientY)` when stationary for `delayMs`, letting caller discard the tiny temporary dot & open the Arc Quick Toolbar!
 */

export interface LongPressArmOptions {
  pointerId: number;
  clientX: number;
  clientY: number;
  delayMs: number;
  tolerancePx?: number;
  onTrigger: (pos: { clientX: number; clientY: number; pointerId: number }) => void;
}

export class StationaryLongPressController {
  private pointerId: number | null = null;
  private startX = 0;
  private startY = 0;
  private tolerancePx = 9;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private triggered = false;
  private movedBeyondTolerance = false;

  public arm(opts: LongPressArmOptions): void {
    this.cancel();
    this.pointerId = opts.pointerId;
    this.startX = opts.clientX;
    this.startY = opts.clientY;
    this.tolerancePx = opts.tolerancePx ?? 9;
    this.triggered = false;
    this.movedBeyondTolerance = false;

    const delay = Math.max(200, Math.min(1000, opts.delayMs));
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.pointerId === opts.pointerId && !this.movedBeyondTolerance) {
        this.triggered = true;
        opts.onTrigger({
          clientX: this.startX,
          clientY: this.startY,
          pointerId: opts.pointerId,
        });
      }
    }, delay);
  }

  /**
   * Returns `true` if the movement crossed the tolerance threshold (meaning normal writing started
   * and long-press is permanently disarmed for this stroke).
   */
  public onMove(pointerId: number, clientX: number, clientY: number): boolean {
    if (this.pointerId !== pointerId || this.triggered) return false;
    if (this.movedBeyondTolerance) return true;
    const dist = Math.hypot(clientX - this.startX, clientY - this.startY);
    if (dist > this.tolerancePx) {
      this.movedBeyondTolerance = true;
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      return true;
    }
    return false;
  }

  public isArmed(): boolean {
    return this.timer !== null;
  }

  public isTriggered(): boolean {
    return this.triggered;
  }

  public hasMovedBeyondTolerance(): boolean {
    return this.movedBeyondTolerance;
  }

  public getPointerId(): number | null {
    return this.pointerId;
  }

  public cancel(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pointerId = null;
    this.triggered = false;
    this.movedBeyondTolerance = false;
  }
}
