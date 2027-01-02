import { useEffect, useState } from 'react';
import { getUserStorageItem, setUserStorageItem } from '../storage/userStorage';

export type ViewportTier = 'mobile' | 'tablet' | 'compact_desktop' | 'wide_desktop';
export type DevicePrefBucket = 'mobile' | 'tablet' | 'desktop';

export interface ResponsiveLayoutMetrics {
  width: number;
  height: number;
  tier: ViewportTier;
  bucket: DevicePrefBucket;
  isMobile: boolean;
  isTablet: boolean;
  isDesktop: boolean;
  isPortrait: boolean;
  isTouchCoarse: boolean;
  /** True when left sidebar can comfortably dock side-by-side without crowding study content */
  canDockLeftSidebar: boolean;
  /** True when left sidebar should default to collapsed overlay drawer (iPad / touch tablets / narrow screens) */
  defaultCollapseLeftSidebar: boolean;
  /** True when right answer sheet / notes panel has room to dock side-by-side */
  canDockRightPanel: boolean;
  /** True when right answer sheet should default to closed overlay drawer */
  defaultCollapseRightPanel: boolean;
}

/**
 * Pure breakpoint classifier (never relies on User-Agent strings!).
 * - >= 1440px: wide_desktop
 * - 1200–1439px: compact_desktop (coarse-pointer tablets in this range still prefer tablet drawer defaults!)
 * - 768–1199px: tablet
 * - < 768px: mobile
 */
export function computeResponsiveMetrics(
  width: number,
  height: number,
  isTouchCoarse: boolean
): ResponsiveLayoutMetrics {
  const safeW = Math.max(320, Math.round(width || 1280));
  const safeH = Math.max(320, Math.round(height || 800));
  const isPortrait = safeH > safeW;

  let tier: ViewportTier;
  if (safeW >= 1440) tier = 'wide_desktop';
  else if (safeW >= 1200) tier = 'compact_desktop';
  else if (safeW >= 768) tier = 'tablet';
  else tier = 'mobile';

  const isMobile = tier === 'mobile';
  const isTablet = tier === 'tablet' || (tier === 'compact_desktop' && isTouchCoarse);
  const isDesktop = !isMobile && !isTablet;
  const bucket: DevicePrefBucket = isMobile ? 'mobile' : isTablet ? 'tablet' : 'desktop';

  // Left sidebar can be pinned on >= 1024px, but defaults to drawer on all tablets (<1200px or touch tablets <1440px)
  const canDockLeftSidebar = safeW >= 1024;
  const defaultCollapseLeftSidebar = safeW < 1200 || (isTouchCoarse && safeW < 1440);

  // Right panel (280–340px) can dock side-by-side only when enough room exists for main reading area (>=640px)
  const canDockRightPanel = safeW >= 1024;
  const defaultCollapseRightPanel = safeW < 1280 || isTouchCoarse;

  return {
    width: safeW,
    height: safeH,
    tier,
    bucket,
    isMobile,
    isTablet,
    isDesktop,
    isPortrait,
    isTouchCoarse,
    canDockLeftSidebar,
    defaultCollapseLeftSidebar,
    canDockRightPanel,
    defaultCollapseRightPanel,
  };
}

type BrowserWindowLike = {
  innerWidth: number;
  innerHeight: number;
  matchMedia?: (q: string) => { matches: boolean };
  addEventListener: (type: string, fn: () => void) => void;
  removeEventListener: (type: string, fn: () => void) => void;
  dispatchEvent: (ev: Event) => boolean;
};

function getBrowserWindow(): BrowserWindowLike | null {
  const g = globalThis as unknown as { window?: BrowserWindowLike };
  return g.window ?? null;
}

function readCurrentMetrics(): ResponsiveLayoutMetrics {
  const win = getBrowserWindow();
  if (!win) {
    return computeResponsiveMetrics(1440, 900, false);
  }
  const isTouchCoarse = Boolean(win.matchMedia?.('(pointer: coarse)').matches);
  return computeResponsiveMetrics(win.innerWidth, win.innerHeight, isTouchCoarse);
}

export function useResponsiveLayout(): ResponsiveLayoutMetrics {
  const [metrics, setMetrics] = useState<ResponsiveLayoutMetrics>(readCurrentMetrics);

  useEffect(() => {
    const win = getBrowserWindow();
    if (!win) return;
    const update = () => {
      const next = readCurrentMetrics();
      setMetrics((prev) =>
        prev.width === next.width &&
        prev.height === next.height &&
        prev.isTouchCoarse === next.isTouchCoarse
          ? prev
          : next
      );
    };
    win.addEventListener('resize', update);
    win.addEventListener('orientationchange', update);
    return () => {
      win.removeEventListener('resize', update);
      win.removeEventListener('orientationchange', update);
    };
  }, []);

  return metrics;
}

/**
 * Per-user, per-device-bucket layout preference storage so desktop's expanded sidebar/answer-sheet
 * preference NEVER leaks onto iPad or mobile and crowds the screen!
 */
export function loadDeviceLayoutPref(
  userId: string | null | undefined,
  bucket: DevicePrefBucket,
  key: string
): string | null {
  return getUserStorageItem(userId, `layout_${bucket}_${key}`);
}

export function saveDeviceLayoutPref(
  userId: string | null | undefined,
  bucket: DevicePrefBucket,
  key: string,
  value: string
): void {
  setUserStorageItem(userId, `layout_${bucket}_${key}`, value);
}

/**
 * Notify GlobalAiTeacher & overlays when an overlay drawer (navigation or right answer sheet)
 * is open so the floating AI ball never covers drawer controls or question numbers.
 */
export function setOverlayDrawerActive(drawerId: string, active: boolean): void {
  const win = getBrowserWindow();
  if (!win || typeof CustomEvent === 'undefined') return;
  win.dispatchEvent(
    new CustomEvent('ec:overlay-drawer-active', { detail: { drawerId, active } })
  );
}
