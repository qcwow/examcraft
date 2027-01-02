import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';
import type { CommentAttachmentItem } from '../../../../shared/contracts';

interface CommentImageGalleryProps {
  attachments: CommentAttachmentItem[];
  compact?: boolean;
}

export const CommentImageGallery: React.FC<CommentImageGalleryProps> = ({ attachments, compact }) => {
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null
  );

  useEffect(() => {
    if (lightboxIdx === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxIdx(null);
      else if (e.key === 'ArrowLeft') {
        setLightboxIdx((prev) => (prev === null ? null : (prev - 1 + attachments.length) % attachments.length));
        setZoom(1);
        setPan({ x: 0, y: 0 });
      } else if (e.key === 'ArrowRight') {
        setLightboxIdx((prev) => (prev === null ? null : (prev + 1) % attachments.length));
        setZoom(1);
        setPan({ x: 0, y: 0 });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxIdx, attachments.length]);

  if (!attachments || attachments.length === 0) return null;

  const openLightbox = (idx: number) => {
    setLightboxIdx(idx);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const isSingle = attachments.length === 1;
  const gridCols = attachments.length <= 4 ? 'grid-cols-2' : 'grid-cols-3';

  return (
    <>
      {isSingle ? (
        <button
          type="button"
          onClick={() => openLightbox(0)}
          className="mt-2 block overflow-hidden rounded-xl border border-slate-200/80 bg-slate-50 transition hover:border-indigo-300 dark:border-slate-700/80 dark:bg-slate-800/50"
          title="点击查看大图"
        >
          <img
            src={attachments[0].thumbnailUrl || attachments[0].url}
            alt="评论附图"
            loading="lazy"
            className={`${compact ? 'max-h-44' : 'max-h-56'} max-w-full object-contain`}
          />
        </button>
      ) : (
        <div className={`mt-2 grid ${gridCols} gap-1.5 ${compact ? 'max-w-[240px]' : 'max-w-[320px]'}`}>
          {attachments.map((att, idx) => (
            <button
              key={att.id}
              type="button"
              onClick={() => openLightbox(idx)}
              className="group relative aspect-square overflow-hidden rounded-lg border border-slate-200/80 bg-slate-100 transition hover:border-indigo-300 dark:border-slate-700/80 dark:bg-slate-800"
              title="点击查看大图"
            >
              <img
                src={att.thumbnailUrl || att.url}
                alt={`评论附图 ${idx + 1}`}
                loading="lazy"
                className="h-full w-full object-cover transition duration-200 group-hover:scale-105"
              />
            </button>
          ))}
        </div>
      )}

      {lightboxIdx !== null &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed inset-0 z-[1400] flex flex-col bg-slate-950/90 backdrop-blur-sm select-none"
            onClick={() => setLightboxIdx(null)}
          >
            <div
              className="flex items-center justify-between px-4 py-3 text-white/90"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="text-xs font-medium text-slate-300">
                {lightboxIdx + 1} / {attachments.length}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.35).toFixed(2))))}
                  className="rounded-lg bg-white/10 p-1.5 text-white hover:bg-white/20"
                  title="缩小"
                >
                  <ZoomOut className="h-4 w-4" />
                </button>
                <span className="min-w-[44px] text-center text-xs tabular-nums text-slate-200">
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  type="button"
                  onClick={() => setZoom((z) => Math.min(3.5, Number((z + 0.35).toFixed(2))))}
                  className="rounded-lg bg-white/10 p-1.5 text-white hover:bg-white/20"
                  title="放大"
                >
                  <ZoomIn className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setZoom(1);
                    setPan({ x: 0, y: 0 });
                  }}
                  className="rounded-lg bg-white/10 p-1.5 text-white hover:bg-white/20"
                  title="复位"
                >
                  <RotateCcw className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setLightboxIdx(null)}
                  className="ml-2 rounded-lg bg-white/15 p-1.5 text-white hover:bg-white/25"
                  title="关闭"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div
              className="relative flex flex-1 items-center justify-center overflow-hidden p-4"
              onClick={(e) => e.stopPropagation()}
              onWheel={(e) => {
                e.preventDefault();
                setZoom((z) => Math.max(0.5, Math.min(3.5, Number((z + (e.deltaY < 0 ? 0.2 : -0.2)).toFixed(2)))));
              }}
              onPointerDown={(e) => {
                if (zoom <= 1) return;
                setDragging({ startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y });
              }}
              onPointerMove={(e) => {
                if (!dragging) return;
                setPan({
                  x: dragging.origX + (e.clientX - dragging.startX),
                  y: dragging.origY + (e.clientY - dragging.startY),
                });
              }}
              onPointerUp={() => setDragging(null)}
              onPointerCancel={() => setDragging(null)}
            >
              {attachments.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    setLightboxIdx((lightboxIdx - 1 + attachments.length) % attachments.length);
                    setZoom(1);
                    setPan({ x: 0, y: 0 });
                  }}
                  className="absolute left-4 z-10 rounded-full bg-black/50 p-2.5 text-white hover:bg-black/75"
                  title="上一张"
                >
                  <ChevronLeft className="h-5 w-5" />
                </button>
              )}

              <img
                src={attachments[lightboxIdx].url}
                alt="评论原图"
                draggable={false}
                style={{
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                  cursor: zoom > 1 ? (dragging ? 'grabbing' : 'grab') : 'zoom-in',
                }}
                onClick={() => {
                  if (zoom === 1) setZoom(1.75);
                  else {
                    setZoom(1);
                    setPan({ x: 0, y: 0 });
                  }
                }}
                className="max-h-[82vh] max-w-[90vw] rounded-lg object-contain shadow-2xl transition-transform duration-150"
              />

              {attachments.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    setLightboxIdx((lightboxIdx + 1) % attachments.length);
                    setZoom(1);
                    setPan({ x: 0, y: 0 });
                  }}
                  className="absolute right-4 z-10 rounded-full bg-black/50 p-2.5 text-white hover:bg-black/75"
                  title="下一张"
                >
                  <ChevronRight className="h-5 w-5" />
                </button>
              )}
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
