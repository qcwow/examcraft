import React, { Component, Suspense, lazy, useEffect, useState } from 'react';
import { AlertTriangle, ArrowLeft, Loader2, PenLine, RefreshCw, X } from 'lucide-react';
import type { HandwritingWorkbenchModalProps } from './HandwritingWorkbenchModal';

type WorkbenchModule = { default: React.ComponentType<HandwritingWorkbenchModalProps> };

let cachedModulePromise: Promise<WorkbenchModule> | null = null;

function isChunkLoadError(err: unknown): boolean {
  const msg = String((err as Error)?.message || err || '');
  const name = String((err as Error)?.name || '');
  return (
    name === 'ChunkLoadError' ||
    /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk|Unable to preload CSS|error loading dynamically imported module/i.test(
      msg
    )
  );
}

/**
 * Shared resilient dynamic importer with automatic transient retry and stale-cache reset.
 */
async function importHandwritingWorkbenchWithRetry(maxAttempts = 2): Promise<WorkbenchModule> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const mod = await import('./HandwritingWorkbenchModal');
      return { default: mod.HandwritingWorkbenchModal };
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 350 * attempt));
      }
    }
  }
  // Reset cached promise on failure so the user's "重新加载" click genuinely retries!
  cachedModulePromise = null;
  throw lastError;
}

function getOrLoadWorkbenchModule(): Promise<WorkbenchModule> {
  if (!cachedModulePromise) {
    cachedModulePromise = importHandwritingWorkbenchWithRetry(2);
  }
  return cachedModulePromise;
}

/**
 * Preloads the Handwriting Workbench JS bundle on browser idle after entering Drill / MockExam views
 * so clicking "草稿纸" or "手写答题" opens instantaneously without network lag or blank flashes.
 */
export function preloadHandwritingWorkbench(): void {
  if (typeof window === 'undefined' || cachedModulePromise) return;
  const trigger = () => {
    void getOrLoadWorkbenchModule().catch(() => {
      // Non-fatal during idle preload; explicit open will retry & display clean UI if offline
      cachedModulePromise = null;
    });
  };
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  };
  if (typeof win.requestIdleCallback === 'function') {
    win.requestIdleCallback(trigger, { timeout: 2200 });
  } else {
    window.setTimeout(trigger, 900);
  }
}

export function resetWorkbenchLazyCache(): void {
  cachedModulePromise = null;
}

function createLazyWorkbench() {
  return lazy(() => getOrLoadWorkbenchModule());
}

type AppThemeMode = 'light' | 'eyecare' | 'dark';

function readCurrentAppTheme(): AppThemeMode {
  if (typeof document === 'undefined') return 'light';
  const attr = document.documentElement.dataset.theme;
  if (attr === 'dark' || document.documentElement.classList.contains('dark')) return 'dark';
  if (attr === 'eyecare') return 'eyecare';
  return 'light';
}

function useLiveAppTheme(): AppThemeMode {
  const [theme, setTheme] = useState<AppThemeMode>(readCurrentAppTheme);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => setTheme(readCurrentAppTheme());
    sync();
    if (typeof MutationObserver === 'undefined') return;
    const mo = new MutationObserver(sync);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    return () => mo.disconnect();
  }, []);
  return theme;
}

interface LoadingShellProps {
  initialSheet?: 'answer' | 'scratchpad';
  onRetry: () => void;
  onClose: () => void;
  timeoutMs?: number;
}

/**
 * Theme-aware Workbench Loading Shell:
 * - Strictly matches Light (#F5F6F8 / white), Eye-Care (#F4EFE3 / #FBF8F0), or Dark (#0F172A / #1E293B).
 * - NEVER shows a jarring full-screen black overlay in light or eye-care mode!
 * - Immediately paints the workbench top bar, toolbar skeleton, and paper canvas placeholder.
 * - Shows explicit "重新加载" & "返回原题" actions if loading exceeds `timeoutMs` (default 4.5s).
 */
export const HandwritingWorkbenchLoadingShell: React.FC<LoadingShellProps> = ({
  initialSheet = 'scratchpad',
  onRetry,
  onClose,
  timeoutMs = 4500,
}) => {
  const theme = useLiveAppTheme();
  const [slowLoading, setSlowLoading] = useState(false);

  useEffect(() => {
    setSlowLoading(false);
    const timer = window.setTimeout(() => setSlowLoading(true), timeoutMs);
    return () => window.clearTimeout(timer);
  }, [timeoutMs]);

  const shellBg =
    theme === 'dark'
      ? 'bg-slate-950 text-slate-100'
      : theme === 'eyecare'
        ? 'bg-[#F4EFE3] text-[#2C2A25]'
        : 'bg-[#F5F6F8] text-slate-900';

  const barBg =
    theme === 'dark'
      ? 'bg-slate-900 border-slate-800'
      : theme === 'eyecare'
        ? 'bg-[#FBF8F0] border-[#E4DCC9]'
        : 'bg-white border-[#E5E7EB]';

  const paperBg =
    theme === 'dark'
      ? 'bg-slate-900 border-slate-700/80'
      : theme === 'eyecare'
        ? 'bg-[#FBF8F0] border-[#E4DCC9]'
        : 'bg-white border-[#E5E7EB]';

  const label = initialSheet === 'answer' ? '正在打开手写答题纸...' : '正在打开草稿纸...';

  return (
    <div
      data-testid="hw-loading-shell"
      data-theme-mode={theme}
      className={`fixed inset-0 h-[100dvh] z-[85] flex flex-col overflow-hidden ${shellBg}`}
    >
      {/* Top Bar Skeleton with immediate working Close / Back button */}
      <div className={`flex h-11 items-center justify-between gap-2 border-b px-3 shrink-0 ${barBg}`}>
        <button
          type="button"
          data-testid="hw-loading-close-btn"
          onClick={onClose}
          className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-semibold opacity-80 hover:opacity-100 hover:bg-black/5 dark:hover:bg-white/10 transition"
        >
          <X className="h-4 w-4" />
          <span>返回原题</span>
        </button>

        <div className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-semibold text-indigo-600 dark:text-indigo-300">
          <PenLine className="h-3.5 w-3.5" />
          <span>{initialSheet === 'answer' ? '手写答题纸' : '本题草稿'}</span>
        </div>

        <div className="w-20" />
      </div>

      {/* Toolbar Skeleton */}
      <div className={`flex h-11 items-center justify-center gap-3 border-b px-4 shrink-0 ${barBg}`}>
        <div className="h-6 w-28 rounded-lg bg-slate-200/70 dark:bg-slate-800 animate-pulse" />
        <div className="h-6 w-36 rounded-lg bg-slate-200/60 dark:bg-slate-800 animate-pulse" />
        <div className="h-6 w-20 rounded-lg bg-slate-200/50 dark:bg-slate-800 animate-pulse hidden sm:block" />
      </div>

      {/* Canvas Area Placeholder */}
      <div className="flex-1 min-h-0 flex items-center justify-center p-4 sm:p-6">
        <div
          className={`w-full max-w-3xl h-full max-h-[78dvh] rounded-xl border shadow-xs flex flex-col items-center justify-center gap-4 p-6 ${paperBg}`}
        >
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-300">
            <Loader2 className="h-6 w-6 animate-spin" />
          </div>
          <div className="text-center space-y-1">
            <div data-testid="hw-loading-label" className="text-sm font-bold">
              {label}
            </div>
            <p className="text-xs opacity-65">
              {slowLoading
                ? '加载耗时较长，可能是网络波动或站点刚完成更新。你可以重新加载或先返回原题（当前作答不会丢失）。'
                : '正在准备画布与历史草稿数据，请稍候...'}
            </p>
          </div>

          {slowLoading && (
            <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
              <button
                type="button"
                data-testid="hw-loading-retry-btn"
                onClick={onRetry}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white hover:bg-indigo-700 transition"
              >
                <RefreshCw className="h-3.5 w-3.5" /> 重新加载
              </button>
              <button
                type="button"
                onClick={onClose}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 px-4 py-2 text-xs font-semibold hover:bg-black/5 dark:hover:bg-white/10 transition"
              >
                <ArrowLeft className="h-3.5 w-3.5" /> 返回原题
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

interface ErrorBoundaryProps {
  initialSheet?: 'answer' | 'scratchpad';
  onRetry: () => void;
  onClose: () => void;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: unknown;
}

/**
 * Local ErrorBoundary isolating handwriting workbench load/render failures so the parent
 * DrillView / MockExamView NEVER crashes or turns black, and all user answers remain intact.
 */
class HandwritingWorkbenchErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(_error: unknown) {
    // Clean up any leaked handwriting-active DOM lock immediately
    if (typeof document !== 'undefined') {
      delete document.documentElement.dataset.handwritingActive;
      window.dispatchEvent(new CustomEvent('ec:handwriting-active', { detail: { active: false } }));
    }
    resetWorkbenchLazyCache();
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const theme = readCurrentAppTheme();
    const isStaleChunk = isChunkLoadError(this.state.error);
    const shellBg =
      theme === 'dark'
        ? 'bg-slate-950 text-slate-100'
        : theme === 'eyecare'
          ? 'bg-[#F4EFE3] text-[#2C2A25]'
          : 'bg-[#F5F6F8] text-slate-900';
    const cardBg =
      theme === 'dark'
        ? 'bg-slate-900 border-slate-700'
        : theme === 'eyecare'
          ? 'bg-[#FBF8F0] border-[#E4DCC9]'
          : 'bg-white border-slate-200';

    return (
      <div
        data-testid="hw-error-boundary-fallback"
        data-theme-mode={theme}
        className={`fixed inset-0 h-[100dvh] z-[85] flex items-center justify-center p-4 ${shellBg}`}
      >
        <div className={`w-full max-w-md rounded-2xl border p-6 shadow-lg space-y-4 text-center ${cardBg}`}>
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-100 dark:bg-amber-950/60 text-amber-600 dark:text-amber-300">
            <AlertTriangle className="h-6 w-6" />
          </div>
          <div className="space-y-1.5">
            <h3 className="text-base font-extrabold">
              {isStaleChunk ? '草稿纸资源需要刷新更新' : '草稿纸暂时未能正常打开'}
            </h3>
            <p className="text-xs opacity-75 leading-relaxed">
              {isStaleChunk
                ? '检测到系统刚发布了新版本，或网络加载动态脚本超时。你的题目作答与本地草稿均已保留，可重试打开或刷新页面更新。'
                : '手写画布初始化遇到临时异常，已自动隔离故障，不会影响你的当前作答与历史笔迹。'}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            <button
              type="button"
              data-testid="hw-error-retry-btn"
              onClick={() => {
                this.setState({ hasError: false, error: null });
                this.props.onRetry();
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white hover:bg-indigo-700"
            >
              <RefreshCw className="h-3.5 w-3.5" /> 重试打开
            </button>
            {isStaleChunk && (
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-300 bg-indigo-50 dark:bg-indigo-950/50 px-3.5 py-2 text-xs font-bold text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100"
              >
                刷新更新页面
              </button>
            )}
            <button
              type="button"
              data-testid="hw-error-back-btn"
              onClick={this.props.onClose}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 px-4 py-2 text-xs font-semibold hover:bg-black/5 dark:hover:bg-white/10"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> 返回原题
            </button>
          </div>
        </div>
      </div>
    );
  }
}

/**
 * Single resilient host for `HandwritingWorkbenchModal` used by DrillView, MockExamView, and HandwritingAnswerBar.
 * Replaces all dark `bg-slate-950/60` Suspense fallbacks with theme-aware skeleton + local ErrorBoundary + retry.
 */
export const HandwritingWorkbenchHost: React.FC<HandwritingWorkbenchModalProps> = (props) => {
  const [attemptKey, setAttemptKey] = useState(0);
  const [LazyWorkbench, setLazyWorkbench] = useState(() => createLazyWorkbench());

  const handleRetry = () => {
    resetWorkbenchLazyCache();
    setLazyWorkbench(() => createLazyWorkbench());
    setAttemptKey((k) => k + 1);
  };

  return (
    <HandwritingWorkbenchErrorBoundary
      key={attemptKey}
      initialSheet={props.initialSheet}
      onRetry={handleRetry}
      onClose={props.onClose}
    >
      <Suspense
        fallback={
          <HandwritingWorkbenchLoadingShell
            initialSheet={props.initialSheet}
            onRetry={handleRetry}
            onClose={props.onClose}
          />
        }
      >
        <LazyWorkbench {...props} />
      </Suspense>
    </HandwritingWorkbenchErrorBoundary>
  );
};
