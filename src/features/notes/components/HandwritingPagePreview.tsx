import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft,
  ChevronRight,
  Expand,
  Maximize2,
  Minimize2,
  PenTool,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { HandwritingDocument, HandwritingPage } from '../../../../shared/contracts/index.ts';
import { hasMeaningfulHandwritingPage } from '../utils/noteContentUtils';
import { renderHandwritingPageThumbnail, renderPageToHdPngDataUrl, renderSmartHandwritingPreview } from '../utils/noteExporter';

export interface HandwritingPagePreviewProps {
  /** Single page mode (used inline inside hybrid block streams) */
  page?: HandwritingPage | null;
  /** Full multi-page document mode (used in handwriting-only sidebar view) */
  doc?: HandwritingDocument | null;
  /** Controlled or initial page index when `doc` is provided */
  activePageIndex?: number;
  onActivePageIndexChange?: (index: number) => void;
  /** Optional caption shown subtly below inline preview */
  caption?: string;
  /** Cache buster such as note revision so previews refresh instantly after edits */
  revision?: number;
  /** Compact inline style (hybrid mode) vs full sidebar card (handwriting-only mode) */
  compact?: boolean;
  /** Clicking edit / pencil icon opens the handwriting workbench at that exact page */
  onEditPage?: (pageIndex: number, pageId: string) => void;
}

export const HandwritingPagePreview: React.FC<HandwritingPagePreviewProps> = ({
  page = null,
  doc = null,
  activePageIndex,
  onActivePageIndexChange,
  caption,
  revision = 1,
  compact = false,
  onEditPage,
}) => {
  const pages = useMemo<HandwritingPage[]>(() => {
    if (doc && Array.isArray(doc.pages) && doc.pages.length > 0) return doc.pages;
    if (page) return [page];
    return [];
  }, [doc, page]);

  const [internalIdx, setInternalIdx] = useState(0);
  const effectiveIdx = useMemo(() => {
    const raw = typeof activePageIndex === 'number' ? activePageIndex : internalIdx;
    return Math.max(0, Math.min(Math.max(0, pages.length - 1), raw));
  }, [activePageIndex, internalIdx, pages.length]);

  const setPageIdx = (next: number) => {
    const clamped = Math.max(0, Math.min(Math.max(0, pages.length - 1), next));
    setInternalIdx(clamped);
    onActivePageIndexChange?.(clamped);
  };

  const currentPage = pages[effectiveIdx] || null;
  const [smartCrop, setSmartCrop] = useState(true);
  const [isVisible, setIsVisible] = useState(true);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [lightboxZoom, setLightboxZoom] = useState(1);
  const [thumbsOpen, setThumbsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pinchStartDistRef = useRef<number | null>(null);
  const pinchStartZoomRef = useRef<number>(1);

  // Lazy-render offscreen previews when inside long hybrid scroll lists
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setIsVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setIsVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: '160px' }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [currentPage?.id]);

  const preview = useMemo(() => {
    if (!isVisible || !currentPage || !hasMeaningfulHandwritingPage(currentPage)) return null;
    return renderSmartHandwritingPreview(currentPage, {
      maxWidthPx: compact ? 440 : 540,
      smartCrop,
      darkPaper: false,
      cacheBust: String(revision),
    });
  }, [isVisible, currentPage, compact, smartCrop, revision]);

  const hdLightboxUrl = useMemo(() => {
    if (!lightboxOpen || !currentPage || !hasMeaningfulHandwritingPage(currentPage)) return '';
    return renderPageToHdPngDataUrl(currentPage, { includePaperBackground: true, maxEdgePx: 1800 });
  }, [lightboxOpen, currentPage]);

  const multiThumbs = useMemo(() => {
    if (!thumbsOpen || pages.length <= 1) return [];
    return pages.map((p) => ({
      id: p.id,
      url: renderHandwritingPageThumbnail(p, 160),
      nonBlank: hasMeaningfulHandwritingPage(p),
    }));
  }, [thumbsOpen, pages]);

  if (!currentPage) return null;
  const pageIsBlank = !hasMeaningfulHandwritingPage(currentPage);

  return (
    <div ref={containerRef} className="space-y-1.5" data-testid="handwriting-page-preview">
      <div className="group relative overflow-hidden rounded-xl border border-slate-200/90 dark:border-slate-700/80 bg-white shadow-2xs">
        {pageIsBlank ? (
          <button
            type="button"
            onClick={() => onEditPage?.(effectiveIdx, currentPage.id)}
            className="flex w-full flex-col items-center justify-center gap-1.5 py-8 text-xs text-slate-400 hover:bg-slate-50 transition"
          >
            <PenTool className="h-4 w-4 text-slate-300" />
            <span>空白手写页 · 点击开始书写</span>
          </button>
        ) : preview ? (
          <button
            type="button"
            onClick={() => {
              if (onEditPage) {
                onEditPage(effectiveIdx, currentPage.id);
              } else {
                setLightboxZoom(1);
                setLightboxOpen(true);
              }
            }}
            data-testid="hw-preview-image-btn"
            className="block w-full text-left focus:outline-none cursor-pointer"
            title="点击进入手写编辑"
          >
            <img
              src={preview.dataUrl}
              alt={caption || currentPage.label || `手写笔记第 ${effectiveIdx + 1} 页`}
              className={`block w-full object-contain bg-white ${compact ? 'max-h-72' : 'max-h-[460px]'}`}
              loading="lazy"
            />
          </button>
        ) : (
          <div className="h-32 w-full animate-pulse bg-slate-100" />
        )}

        {/* Floating compact preview controls (top-right, subtle until hover / tap) */}
        {!pageIsBlank && (
          <div className="absolute top-1.5 right-1.5 flex items-center gap-1 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 transition">
            {preview?.cropped || !smartCrop ? (
              <button
                type="button"
                data-testid="hw-preview-crop-toggle"
                onClick={(e) => {
                  e.stopPropagation();
                  setSmartCrop((v) => !v);
                }}
                className="rounded-md bg-slate-900/75 px-1.5 py-0.5 text-[10px] font-semibold text-white hover:bg-slate-900 backdrop-blur-xs"
                title={smartCrop ? '查看完整纸面' : '智能裁切聚焦内容'}
              >
                {smartCrop ? '整页' : '适配'}
              </button>
            ) : null}
            <button
              type="button"
              data-testid="hw-preview-zoom-btn"
              onClick={(e) => {
                e.stopPropagation();
                setLightboxZoom(1);
                setLightboxOpen(true);
              }}
              className="rounded-md bg-slate-900/75 p-1 text-white hover:bg-slate-900 backdrop-blur-xs"
              title="放大查看"
            >
              <Expand className="h-3 w-3" />
            </button>
            {onEditPage && (
              <button
                type="button"
                data-testid="hw-preview-edit-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onEditPage(effectiveIdx, currentPage.id);
                }}
                className="rounded-md bg-indigo-600/90 p-1 text-white hover:bg-indigo-700 backdrop-blur-xs"
                title="编辑此页手写"
              >
                <PenTool className="h-3 w-3" />
              </button>
            )}
          </div>
        )}
      </div>

      {caption && <div className="px-0.5 text-[11px] text-slate-500">{caption}</div>}

      {/* Multi-page controls ONLY when pages.length > 1 (single-page stays clean!) */}
      {pages.length > 1 && (
        <div className="space-y-1.5" data-testid="hw-preview-pagination">
          <div className="flex items-center justify-center gap-2 text-xs">
            <button
              type="button"
              data-testid="hw-preview-prev-page"
              disabled={effectiveIdx <= 0}
              onClick={() => setPageIdx(effectiveIdx - 1)}
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-35"
              title="上一页"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              data-testid="hw-preview-page-indicator"
              onClick={() => setThumbsOpen((v) => !v)}
              className="rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100 tabular-nums"
              title="展开页面缩略图"
            >
              {effectiveIdx + 1} / {pages.length}
            </button>
            <button
              type="button"
              data-testid="hw-preview-next-page"
              disabled={effectiveIdx >= pages.length - 1}
              onClick={() => setPageIdx(effectiveIdx + 1)}
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-35"
              title="下一页"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {thumbsOpen && (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {multiThumbs.map((t, idx) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setPageIdx(idx)}
                  className={`relative shrink-0 h-14 w-11 overflow-hidden rounded-md border bg-white transition ${
                    idx === effectiveIdx
                      ? 'border-indigo-500 ring-2 ring-indigo-200'
                      : 'border-slate-200 opacity-75 hover:opacity-100'
                  }`}
                >
                  {t.url ? (
                    <img src={t.url} alt={`第 ${idx + 1} 页`} className="h-full w-full object-contain" />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-[9px] text-slate-300">空</div>
                  )}
                  <span className="absolute bottom-0 right-0 rounded-tl bg-slate-900/70 px-1 text-[9px] font-bold text-white">
                    {idx + 1}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* High-DPI Zoomable Lightbox (supports wheel, buttons, double-tap & 2-finger pinch zoom) */}
      {lightboxOpen &&
        hdLightboxUrl &&
        createPortal(
          <div
            data-testid="hw-preview-lightbox"
            className="fixed inset-0 z-[105] flex flex-col bg-slate-950/92 text-white backdrop-blur-xs"
            onClick={() => setLightboxOpen(false)}
          >
            <div
              className="flex items-center justify-between px-4 py-2.5 border-b border-slate-800 bg-slate-950/80"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center gap-2 text-xs font-semibold">
                <span>
                  {currentPage.label || `第 ${effectiveIdx + 1} 页`}
                  {pages.length > 1 ? ` (${effectiveIdx + 1}/${pages.length})` : ''}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setLightboxZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
                  className="rounded-lg bg-slate-800 p-1.5 hover:bg-slate-700"
                  title="缩小"
                >
                  <ZoomOut className="h-4 w-4" />
                </button>
                <span className="min-w-11 text-center text-xs tabular-nums">{Math.round(lightboxZoom * 100)}%</span>
                <button
                  type="button"
                  onClick={() => setLightboxZoom((z) => Math.min(3.5, Number((z + 0.25).toFixed(2))))}
                  className="rounded-lg bg-slate-800 p-1.5 hover:bg-slate-700"
                  title="放大"
                >
                  <ZoomIn className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setLightboxZoom((z) => (z === 1 ? 1.8 : 1))}
                  className="rounded-lg bg-slate-800 p-1.5 hover:bg-slate-700"
                  title="切换缩放"
                >
                  {lightboxZoom > 1 ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
                </button>
                {onEditPage && (
                  <button
                    type="button"
                    onClick={() => {
                      setLightboxOpen(false);
                      onEditPage(effectiveIdx, currentPage.id);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-bold hover:bg-indigo-500"
                  >
                    <PenTool className="h-3.5 w-3.5" /> 继续手写
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setLightboxOpen(false)}
                  className="rounded-lg bg-slate-800 p-1.5 hover:bg-slate-700"
                  title="关闭"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div
              className="flex-1 overflow-auto flex items-center justify-center p-4"
              onClick={(e) => e.stopPropagation()}
              onWheel={(e) => {
                if (e.ctrlKey || e.metaKey) {
                  e.preventDefault();
                  const delta = e.deltaY < 0 ? 0.15 : -0.15;
                  setLightboxZoom((z) => Math.max(0.5, Math.min(3.5, Number((z + delta).toFixed(2)))));
                }
              }}
              onTouchStart={(e) => {
                if (e.touches.length === 2) {
                  const dx = e.touches[0].clientX - e.touches[1].clientX;
                  const dy = e.touches[0].clientY - e.touches[1].clientY;
                  pinchStartDistRef.current = Math.hypot(dx, dy);
                  pinchStartZoomRef.current = lightboxZoom;
                }
              }}
              onTouchMove={(e) => {
                if (e.touches.length === 2 && pinchStartDistRef.current) {
                  const dx = e.touches[0].clientX - e.touches[1].clientX;
                  const dy = e.touches[0].clientY - e.touches[1].clientY;
                  const ratio = Math.hypot(dx, dy) / Math.max(1, pinchStartDistRef.current);
                  setLightboxZoom(Math.max(0.5, Math.min(3.5, Number((pinchStartZoomRef.current * ratio).toFixed(2)))));
                }
              }}
              onTouchEnd={() => {
                pinchStartDistRef.current = null;
              }}
            >
              <img
                src={hdLightboxUrl}
                alt="手写高清预览"
                onDoubleClick={() => setLightboxZoom((z) => (z > 1.2 ? 1 : 2))}
                style={{ transform: `scale(${lightboxZoom})`, transformOrigin: 'center center' }}
                className="max-h-[82vh] max-w-[92vw] rounded-lg bg-white shadow-2xl transition-transform duration-100 select-none"
              />
            </div>

            {pages.length > 1 && (
              <div
                className="flex items-center justify-center gap-3 pb-4"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  disabled={effectiveIdx <= 0}
                  onClick={() => setPageIdx(effectiveIdx - 1)}
                  className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold hover:bg-slate-700 disabled:opacity-35"
                >
                  上一页
                </button>
                <span className="text-xs tabular-nums">
                  {effectiveIdx + 1} / {pages.length}
                </span>
                <button
                  type="button"
                  disabled={effectiveIdx >= pages.length - 1}
                  onClick={() => setPageIdx(effectiveIdx + 1)}
                  className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold hover:bg-slate-700 disabled:opacity-35"
                >
                  下一页
                </button>
              </div>
            )}
          </div>,
          document.body
        )}
    </div>
  );
};
