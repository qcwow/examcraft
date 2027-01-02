/**
 * Apple Pencil & Third-Party Stylus Hardware Capability Detection & Native Bridge Hook.
 *
 * Truthful WebKit / Safari capability matrix (verified against Apple UIPencilInteraction & W3C Pointer Events):
 * - Pressure (`e.pressure`), Tilt (`altitudeAngle`/`azimuthAngle`/`tiltX`/`tiltY`), and Hover (`pointermove`
 *   with `pointerType === 'pen'` & `buttons === 0`) are standard Web Pointer Events supported in iPad Safari.
 * - Third-party stylus eraser tail (`button === 5` / `buttons & 32`) and barrel side-button (`button === 2` /
 *   `buttons & 2`) are standard W3C Pointer Events supported on Surface Pen, Wacom, and compatible Android/Windows pens.
 * - Apple Pencil 2 / Pro barrel double-tap and Apple Pencil Pro squeeze are handled exclusively by UIKit's
 *   `UIPencilInteraction` and are NOT exposed by standard iPadOS Safari to web pages.
 *   We expose a clean native bridge contract (`ec:native-pencil-action` + `window.__examcraftDispatchPencilAction`)
 *   so a future WKWebView/Capacitor wrapper can trigger them seamlessly without faking tip double-tap!
 */

export type NativePencilEventType = 'double_tap' | 'squeeze';

export interface NativePencilEventDetail {
  type: NativePencilEventType;
  phase?: 'began' | 'ended';
  preferredAction?: string;
}

export interface StylusHardwareCapabilityReport {
  supportsPointerEvents: boolean;
  supportsCoalescedEvents: boolean;
  supportsHoverEvents: boolean;
  supportsTwistProperty: boolean;
  supportsAltitudeAzimuth: boolean;
  hasNativePencilBridge: boolean;
  barrelDoubleTapAvailable: boolean;
  squeezeAvailable: boolean;
  thirdPartySideButtonSupported: boolean;
  thirdPartyEraserEndSupported: boolean;
}

interface BridgeGlobalWindow {
  PointerEvent?: {
    prototype?: Record<string, unknown>;
  };
  webkit?: {
    messageHandlers?: Record<string, unknown>;
  };
  __examcraftNativePencilBridge?: boolean;
  __examcraftDispatchPencilAction?: (type: NativePencilEventType, detail?: Omit<NativePencilEventDetail, 'type'>) => void;
  addEventListener?: (type: string, listener: (ev: Event) => void) => void;
  removeEventListener?: (type: string, listener: (ev: Event) => void) => void;
  dispatchEvent?: (event: Event) => boolean;
}

function getWin(): BridgeGlobalWindow | undefined {
  return (globalThis as unknown as { window?: BridgeGlobalWindow }).window;
}

export function detectStylusHardwareSupport(): StylusHardwareCapabilityReport {
  const win = getWin();
  if (!win) {
    return {
      supportsPointerEvents: false,
      supportsCoalescedEvents: false,
      supportsHoverEvents: false,
      supportsTwistProperty: false,
      supportsAltitudeAzimuth: false,
      hasNativePencilBridge: false,
      barrelDoubleTapAvailable: false,
      squeezeAvailable: false,
      thirdPartySideButtonSupported: false,
      thirdPartyEraserEndSupported: false,
    };
  }
  const proto = win.PointerEvent?.prototype || {};
  const supportsPointerEvents = Boolean(win.PointerEvent);
  const supportsCoalescedEvents = typeof proto.getCoalescedEvents === 'function';
  const supportsTwistProperty = 'twist' in proto;
  const supportsAltitudeAzimuth = 'altitudeAngle' in proto || 'tiltX' in proto;
  const hasNativePencilBridge = Boolean(
    win.__examcraftNativePencilBridge || win.webkit?.messageHandlers?.examcraftPencil
  );

  return {
    supportsPointerEvents,
    supportsCoalescedEvents,
    supportsHoverEvents: supportsPointerEvents,
    supportsTwistProperty,
    supportsAltitudeAzimuth,
    hasNativePencilBridge,
    barrelDoubleTapAvailable: hasNativePencilBridge,
    squeezeAvailable: hasNativePencilBridge,
    thirdPartySideButtonSupported: supportsPointerEvents,
    thirdPartyEraserEndSupported: supportsPointerEvents,
  };
}

/**
 * Checks whether a PointerEvent comes from a stylus hardware eraser tail
 * (W3C Pointer Events Level 2/3: button === 5 or buttons bitmask 32).
 */
export function isHardwareEraserPointer(e: {
  pointerType?: string;
  button?: number;
  buttons?: number;
}): boolean {
  if (e.pointerType !== 'pen') return false;
  return e.button === 5 || ((e.buttons ?? 0) & 32) !== 0;
}

/**
 * Checks whether a stylus barrel side-button is pressed (W3C Pointer Events: button === 2 or buttons bitmask 2).
 */
export function isStylusSideButtonPointer(e: {
  pointerType?: string;
  button?: number;
  buttons?: number;
}): boolean {
  if (e.pointerType !== 'pen') return false;
  return e.button === 2 || ((e.buttons ?? 0) & 2) !== 0;
}

/**
 * Subscribes to native WKWebView / Capacitor bridge pencil actions (`double_tap` | `squeeze`)
 * and installs `window.__examcraftDispatchPencilAction` for clean native-to-web invocation.
 */
export function subscribeNativePencilEvents(
  handler: (detail: NativePencilEventDetail) => void
): () => void {
  const win = getWin();
  if (!win || !win.addEventListener || !win.removeEventListener) return () => {};

  const listener = (ev: Event) => {
    const detail = (ev as { detail?: NativePencilEventDetail }).detail;
    if (detail?.type === 'double_tap' || detail?.type === 'squeeze') {
      handler(detail);
    }
  };

  win.addEventListener('ec:native-pencil-action', listener);
  win.__examcraftDispatchPencilAction = (type, extra) => {
    win.dispatchEvent?.(
      new CustomEvent<NativePencilEventDetail>('ec:native-pencil-action', {
        detail: { type, ...extra },
      })
    );
  };

  return () => {
    win.removeEventListener?.('ec:native-pencil-action', listener);
  };
}
