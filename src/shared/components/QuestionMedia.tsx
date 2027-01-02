import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Crop,
  ExternalLink,
  Flag,
  Image as ImageIcon,
  Maximize2,
  RefreshCw,
  RotateCcw,
  SkipForward,
  SplitSquareHorizontal,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { ImageReviewStatus, QuestionMediaItem, QuestionMediaRole } from '../../../shared/contracts/index';
import { mediaApi } from '../api/media';

interface QuestionMediaProps {
  media?: QuestionMediaItem[];
  role?: QuestionMediaRole | QuestionMediaRole[];
  optionKey?: string;
  subQuestionId?: string;
  /** Hide reference_answer & explanation media during active formal mock exam */
  hideAnswerMedia?: boolean;
  compact?: boolean;
  className?: string;
}

const ROLE_BADGE_LABELS: Record<QuestionMediaRole, string> = {
  shared_material: '公共材料图',
  stem: '题目原图',
  option: '选项图示',
  sub_question: '子问图示',
  explanation: '解析图示',
  reference_answer: '参考答案图',
};

/**
 * Reusable QuestionMedia gallery & fullscreen lightbox component.
 * Supports adaptive width, preserved aspect ratio, click-to-zoom, zoom +/-/reset,
 * multi-image carousel, mobile pinch-to-zoom & drag gestures, load-failure retry,
 * and clean print rendering.
 */
export const QuestionMedia: React.FC<QuestionMediaProps> = ({
  media = [],
  role,
  optionKey,
  subQuestionId,
  hideAnswerMedia = false,
  compact = false,
  className = '',
}) => {
  const items = useMemo(() => {
    const allowedRoles = role ? (Array.isArray(role) ? new Set(role) : new Set([role])) : null;
    return media
      .filter((m) => {
        if (hideAnswerMedia && (m.role === 'reference_answer' || m.role === 'explanation')) return false;
        if (allowedRoles && !allowedRoles.has(m.role)) return false;
        if (optionKey !== undefined && (m.optionKey || '').toUpperCase() !== optionKey.toUpperCase()) return false;
        if (subQuestionId !== undefined && (m.subQuestionId || '') !== subQuestionId) return false;
        return true;
      })
      .sort((a, b) => a.sortOrder - b.sortOrder);
  }, [media, role, optionKey, subQuestionId, hideAnswerMedia]);

  const [retryTokens, setRetryTokens] = useState<Record<string, number>>({});
  const [failedIds, setFailedIds] = useState<Record<string, boolean>>({});
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });

  const touchStateRef = useRef<{
    mode: 'none' | 'drag' | 'pinch';
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    startDist: number;
    startScale: number;
  }>({ mode: 'none', startX: 0, startY: 0, origX: 0, origY: 0, startDist: 0, startScale: 1 });

  useEffect(() => {
    if (lightboxIdx === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightboxIdx(null);
      else if (e.key === 'ArrowLeft') {
        setLightboxIdx((cur) => (cur !== null ? (cur - 1 + items.length) % items.length : null));
        setScale(1);
        setOffset({ x: 0, y: 0 });
      } else if (e.key === 'ArrowRight') {
        setLightboxIdx((cur) => (cur !== null ? (cur + 1) % items.length : null));
        setScale(1);
        setOffset({ x: 0, y: 0 });
      } else if (e.key === '+' || e.key === '=') {
        setScale((s) => Math.min(3.5, Number((s + 0.25).toFixed(2))));
      } else if (e.key === '-') {
        setScale((s) => Math.max(0.5, Number((s - 0.25).toFixed(2))));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxIdx, items.length]);

  if (items.length === 0) return null;

  const getUrl = (item: QuestionMediaItem) => {
    const token = retryTokens[item.id] || 0;
    return token > 0 ? `${item.url}${item.url.includes('?') ? '&' : '?'}retry=${token}` : item.url;
  };

  const handleRetry = (id: string) => {
    setFailedIds((prev) => ({ ...prev, [id]: false }));
    setRetryTokens((prev) => ({ ...prev, [id]: (prev[id] || 0) + 1 }));
  };

  const openLightbox = (idx: number) => {
    setLightboxIdx(idx);
    setScale(1);
    setOffset({ x: 0, y: 0 });
  };

  const activeItem = lightboxIdx !== null ? items[lightboxIdx] : null;

  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      touchStateRef.current = {
        mode: 'pinch',
        startX: 0,
        startY: 0,
        origX: offset.x,
        origY: offset.y,
        startDist: Math.hypot(dx, dy) || 1,
        startScale: scale,
      };
    } else if (e.touches.length === 1) {
      touchStateRef.current = {
        mode: 'drag',
        startX: e.touches[0].clientX,
        startY: e.touches[0].clientY,
        origX: offset.x,
        origY: offset.y,
        startDist: 0,
        startScale: scale,
      };
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    const st = touchStateRef.current;
    if (st.mode === 'pinch' && e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      const next = Math.max(0.5, Math.min(3.5, (st.startScale * dist) / st.startDist));
      setScale(Number(next.toFixed(2)));
    } else if (st.mode === 'drag' && e.touches.length === 1 && scale > 1) {
      setOffset({
        x: st.origX + (e.touches[0].clientX - st.startX),
        y: st.origY + (e.touches[0].clientY - st.startY),
      });
    }
  };

  const handleTouchEnd = () => {
    touchStateRef.current.mode = 'none';
  };

  return (
    <>
      <div
        className={`my-2.5 grid gap-3 print:break-inside-avoid ${
          items.length > 1 && !compact ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'
        } ${className}`}
      >
        {items.map((item, idx) => {
          const failed = Boolean(failedIds[item.id]);
          return (
            <figure
              key={item.id}
              className="group relative overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs print:border-slate-300"
            >
              <div className="no-print flex items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/90 px-3 py-1.5 text-[11px] text-slate-600">
                <div className="flex items-center gap-1.5 truncate">
                  <ImageIcon className="h-3.5 w-3.5 text-indigo-500 shrink-0" />
                  <span className="font-semibold text-slate-700">
                    {item.caption || `${ROLE_BADGE_LABELS[item.role]}${items.length > 1 ? ` ${idx + 1}` : ''}`}
                  </span>
                  {item.sourcePage ? <span className="text-slate-400">· 第 {item.sourcePage} 页</span> : null}
                </div>
                <button
                  type="button"
                  onClick={() => openLightbox(idx)}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-indigo-600 hover:bg-indigo-50"
                  title="点击放大查看"
                >
                  <Maximize2 className="h-3 w-3" /> 放大
                </button>
              </div>

              {failed ? (
                <div className="flex flex-col items-center justify-center gap-2 bg-slate-50 p-6 text-xs text-slate-500">
                  <AlertTriangle className="h-5 w-5 text-amber-500" />
                  <span>图片加载失败</span>
                  <button
                    type="button"
                    onClick={() => handleRetry(item.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                  >
                    <RefreshCw className="h-3 w-3" /> 重试加载
                  </button>
                </div>
              ) : (
                <div
                  onClick={() => openLightbox(idx)}
                  className={`flex cursor-zoom-in items-center justify-center bg-white p-2 ${compact ? 'max-h-52' : 'max-h-[460px]'}`}
                >
                  <img
                    src={getUrl(item)}
                    alt={item.altText || item.caption || '题目图示'}
                    loading="lazy"
                    onError={() => setFailedIds((prev) => ({ ...prev, [item.id]: true }))}
                    style={{
                      aspectRatio: item.width && item.height ? `${item.width} / ${item.height}` : undefined,
                    }}
                    className={`w-auto max-w-full object-contain rounded ${compact ? 'max-h-48' : 'max-h-[440px]'}`}
                  />
                </div>
              )}

              {item.caption && (
                <figcaption className="hidden print:block px-2 py-1 text-center text-[11px] text-slate-600">
                  {item.caption}
                </figcaption>
              )}
            </figure>
          );
        })}
      </div>

      {/* Fullscreen Lightbox with Zoom, Multi-Image Carousel & Mobile Touch Gestures */}
      {activeItem && lightboxIdx !== null && (
        <div
          className="no-print fixed inset-0 z-[100] flex flex-col bg-slate-950/92 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="图片放大预览"
        >
          <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3 text-white">
            <div className="flex items-center gap-2 text-xs sm:text-sm font-semibold truncate">
              <span>{activeItem.caption || ROLE_BADGE_LABELS[activeItem.role]}</span>
              {items.length > 1 && (
                <span className="rounded-full bg-white/15 px-2 py-0.5 text-xs">
                  {lightboxIdx + 1} / {items.length}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setScale((s) => Math.max(0.5, Number((s - 0.25).toFixed(2))))}
                className="rounded-lg bg-white/10 p-1.5 hover:bg-white/20"
                title="缩小"
              >
                <ZoomOut className="h-4 w-4" />
              </button>
              <span className="w-12 text-center font-mono text-xs">{Math.round(scale * 100)}%</span>
              <button
                type="button"
                onClick={() => setScale((s) => Math.min(3.5, Number((s + 0.25).toFixed(2))))}
                className="rounded-lg bg-white/10 p-1.5 hover:bg-white/20"
                title="放大"
              >
                <ZoomIn className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setScale(1);
                  setOffset({ x: 0, y: 0 });
                }}
                className="rounded-lg bg-white/10 p-1.5 hover:bg-white/20"
                title="重置缩放"
              >
                <RotateCcw className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => setLightboxIdx(null)}
                className="ml-2 rounded-lg bg-white/15 p-1.5 hover:bg-rose-500/80"
                title="关闭 (ESC)"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div
            className="relative flex flex-1 items-center justify-center overflow-hidden touch-none select-none p-4"
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onWheel={(e) => {
              e.preventDefault();
              setScale((s) => Math.max(0.5, Math.min(3.5, Number((s + (e.deltaY < 0 ? 0.15 : -0.15)).toFixed(2)))));
            }}
          >
            {items.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  setLightboxIdx((lightboxIdx - 1 + items.length) % items.length);
                  setScale(1);
                  setOffset({ x: 0, y: 0 });
                }}
                className="absolute left-3 z-10 rounded-full bg-white/15 p-2.5 text-white hover:bg-white/30"
                title="上一张"
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
            )}

            <img
              src={getUrl(activeItem)}
              alt={activeItem.altText || activeItem.caption || '题目图示'}
              style={{
                transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
                transition: touchStateRef.current.mode === 'none' ? 'transform 120ms ease-out' : 'none',
              }}
              className="max-h-[82vh] max-w-[90vw] object-contain rounded-lg bg-white p-1 shadow-2xl"
              draggable={false}
            />

            {items.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  setLightboxIdx((lightboxIdx + 1) % items.length);
                  setScale(1);
                  setOffset({ x: 0, y: 0 });
                }}
                className="absolute right-3 z-10 rounded-full bg-white/15 p-2.5 text-white hover:bg-white/30"
                title="下一张"
              >
                <ChevronRight className="h-5 w-5" />
              </button>
            )}
          </div>

          {items.length > 1 && (
            <div className="flex items-center justify-center gap-2 border-t border-white/10 px-4 py-2.5 overflow-x-auto">
              {items.map((it, i) => (
                <button
                  key={it.id}
                  type="button"
                  onClick={() => {
                    setLightboxIdx(i);
                    setScale(1);
                    setOffset({ x: 0, y: 0 });
                  }}
                  className={`h-12 w-16 overflow-hidden rounded-lg border-2 bg-white p-0.5 transition ${
                    i === lightboxIdx ? 'border-indigo-400 scale-105' : 'border-transparent opacity-60 hover:opacity-100'
                  }`}
                >
                  <img src={getUrl(it)} alt="" className="h-full w-full object-contain" />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );
};

/**
 * Shown on existing exam/drill items when a question is missing required original graphics.
 */
export const MissingImageNotice: React.FC<{
  reason?: string;
  onSkip?: () => void;
  onReport?: () => void;
}> = ({ reason, onSkip, onReport }) => (
  <div className="my-2.5 rounded-xl border border-amber-300 bg-amber-50/90 px-3.5 py-2.5 text-xs text-amber-900 space-y-2">
    <div className="flex items-start gap-2">
      <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
      <div>
        <div className="font-bold">原题缺少必要图示（暂未补齐原图）</div>
        <div className="text-amber-800 mt-0.5">
          {reason || '本题依赖原始图形/拓扑图/图表，缺图跳过不会判错，也不会影响你的正确率、错题本和知识点掌握度。'}
        </div>
      </div>
    </div>
    {(onSkip || onReport) && (
      <div className="no-print flex flex-wrap items-center gap-2 pl-6">
        {onSkip && (
          <button
            type="button"
            onClick={onSkip}
            className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-700"
          >
            <SkipForward className="h-3 w-3" /> 跳过此题（不计错）
          </button>
        )}
        {onReport && (
          <button
            type="button"
            onClick={onReport}
            className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-amber-800 hover:bg-amber-100"
          >
            <Flag className="h-3 w-3" /> 报错缺图提醒管理员补图
          </button>
        )}
      </div>
    )}
  </div>
);

const IMAGE_REVIEW_STATUS_META: Record<
  ImageReviewStatus,
  { label: string; cls: string }
> = {
  none: { label: '未标记', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  needs_image: { label: '缺图', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  wrong_image: { label: '错图', cls: 'bg-red-50 text-red-700 border-red-300 font-bold' },
  cropped_incomplete: { label: '裁切不完整', cls: 'bg-amber-50 text-amber-800 border-amber-300' },
  recovered: { label: '已补图待复核', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  verified: { label: '已核验', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  text_complete: { label: '纯文本自洽', cls: 'bg-teal-50 text-teal-700 border-teal-200' },
};

/**
 * Admin / Owner inline media manager + Side-by-Side Original PDF & Interactive Re-Crop Review Workbench.
 */
export const AdminQuestionMediaManager: React.FC<{
  questionId: string;
  media?: QuestionMediaItem[];
  needsImage?: boolean;
  imageReviewStatus?: ImageReviewStatus;
  sourceMaterialId?: string | null;
  sourcePage?: number | null;
  isAdmin?: boolean;
  onChanged: () => void | Promise<void>;
}> = ({
  questionId,
  media = [],
  needsImage = false,
  imageReviewStatus = 'none',
  sourceMaterialId = null,
  sourcePage = null,
  isAdmin = true,
  onChanged,
}) => {
  const [role, setRole] = useState<QuestionMediaRole>('stem');
  const [optionKey, setOptionKey] = useState('');
  const [caption, setCaption] = useState('');
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const [statusMsg, setStatusMsg] = useState('');

  // Side-by-side Review & Interactive Re-Crop Modal state
  const [reviewOpen, setReviewOpen] = useState(false);
  const [activeMediaId, setActiveMediaId] = useState<string | null>(null);
  const [pdfPage, setPdfPage] = useState<number>(sourcePage || 1);
  const [cropRect, setCropRect] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [isDrawingCrop, setIsDrawingCrop] = useState(false);
  const cropImgRef = useRef<HTMLImageElement | null>(null);

  const activeMedia = useMemo(
    () => media.find((m) => m.id === activeMediaId) || media[0] || null,
    [media, activeMediaId]
  );

  const effectiveMaterialId = activeMedia?.sourceMaterialId || sourceMaterialId || null;
  const effectiveDefaultPage = activeMedia?.sourcePage || sourcePage || 1;

  useEffect(() => {
    if (reviewOpen) {
      setPdfPage(effectiveDefaultPage);
      setCropRect(null);
    }
  }, [reviewOpen, effectiveDefaultPage, activeMedia?.id]);

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    setErrMsg('');
    setStatusMsg('');
    try {
      await mediaApi.uploadQuestionImage(questionId, file, {
        role,
        optionKey: role === 'option' ? optionKey : undefined,
        caption: caption.trim() || undefined,
      });
      setCaption('');
      setStatusMsg('图片上传成功');
      await onChanged();
    } catch (err) {
      setErrMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleReplace = async (mediaId: string, e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy(true);
    setErrMsg('');
    setStatusMsg('');
    try {
      await mediaApi.replaceQuestionImage(mediaId, file);
      setStatusMsg('已替换图片');
      await onChanged();
    } catch (err) {
      setErrMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleRoleChange = async (mediaId: string, nextRole: QuestionMediaRole) => {
    setBusy(true);
    setErrMsg('');
    setStatusMsg('');
    try {
      await mediaApi.updateQuestionMediaMeta(mediaId, { role: nextRole });
      setStatusMsg(`已将图片归属调整为「${ROLE_BADGE_LABELS[nextRole]}」`);
      await onChanged();
    } catch (err) {
      setErrMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleMove = async (item: QuestionMediaItem, delta: number) => {
    setBusy(true);
    setErrMsg('');
    try {
      await mediaApi.updateQuestionMediaMeta(item.id, { sortOrder: Math.max(0, item.sortOrder + delta) });
      await onChanged();
    } catch (err) {
      setErrMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (mediaId: string) => {
    if (!confirm('确定删除这张题目图片？')) return;
    setBusy(true);
    setErrMsg('');
    try {
      await mediaApi.deleteQuestionMedia(mediaId);
      setStatusMsg('已删除图片');
      await onChanged();
    } catch (err) {
      setErrMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleSetReviewStatus = async (
    nextStatus: 'needs_image' | 'wrong_image' | 'cropped_incomplete' | 'verified' | 'text_complete'
  ) => {
    setBusy(true);
    setErrMsg('');
    setStatusMsg('');
    try {
      await mediaApi.resolveMissingImage(questionId, { status: nextStatus });
      setStatusMsg(`已更新图片复核状态为「${IMAGE_REVIEW_STATUS_META[nextStatus].label}」`);
      await onChanged();
    } catch (err) {
      setErrMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleApplyCrop = async () => {
    if (!activeMedia || !cropRect || !cropImgRef.current) return;
    const img = cropImgRef.current;
    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    if (!natW || !natH) return;

    const x0 = Math.min(cropRect.x0, cropRect.x1);
    const y0 = Math.min(cropRect.y0, cropRect.y1);
    const x1 = Math.max(cropRect.x0, cropRect.x1);
    const y1 = Math.max(cropRect.y0, cropRect.y1);
    const cw = Math.round((x1 - x0) * natW);
    const ch = Math.round((y1 - y0) * natH);
    if (cw < 16 || ch < 16) {
      setErrMsg('裁切选区过小，请重新框选有效区域');
      return;
    }

    setBusy(true);
    setErrMsg('');
    setStatusMsg('');
    try {
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('浏览器 Canvas 初始化失败');
      ctx.drawImage(img, Math.round(x0 * natW), Math.round(y0 * natH), cw, ch, 0, 0, cw, ch);
      const blob: Blob = await new Promise((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 编码失败'))), 'image/png')
      );
      const file = new File([blob], `recrop_${activeMedia.id.slice(0, 8)}.png`, { type: 'image/png' });
      await mediaApi.replaceQuestionImage(activeMedia.id, file);
      setCropRect(null);
      setStatusMsg(`已重裁并替换原图（新尺寸 ${cw}×${ch}）`);
      await onChanged();
    } catch (err) {
      setErrMsg((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const getRelativePointer = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const rx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const ry = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    return { rx, ry };
  };

  const curStatusMeta = IMAGE_REVIEW_STATUS_META[imageReviewStatus] || IMAGE_REVIEW_STATUS_META.none;

  return (
    <div className="rounded-xl border border-indigo-200/80 bg-indigo-50/40 p-3 text-xs space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-bold text-indigo-900">题目图片管理与质量复核（{media.length} 张）</span>
          <span className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${curStatusMeta.cls}`}>
            状态：{curStatusMeta.label}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {(media.length > 0 || effectiveMaterialId) && (
            <button
              type="button"
              onClick={() => {
                setActiveMediaId(media[0]?.id || null);
                setReviewOpen(true);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-50"
            >
              <SplitSquareHorizontal className="h-3.5 w-3.5" /> 原卷并排复核 / 重裁
            </button>
          )}
          {needsImage && isAdmin && (
            <button
              type="button"
              disabled={busy}
              onClick={() => handleSetReviewStatus('text_complete')}
              className="rounded-lg border border-emerald-300 bg-emerald-50 px-2 py-1 text-[11px] font-semibold text-emerald-800 hover:bg-emerald-100"
            >
              确认纯文本自洽
            </button>
          )}
        </div>
      </div>

      {/* Admin 5-state Image Quality Status Bar */}
      {isAdmin && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-slate-500 font-medium">标记状态：</span>
          {(
            [
              { key: 'verified', label: '已核验', cls: 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100' },
              { key: 'needs_image', label: '缺图', cls: 'border-rose-300 bg-rose-50 text-rose-700 hover:bg-rose-100' },
              { key: 'wrong_image', label: '错图', cls: 'border-red-300 bg-red-50 text-red-700 hover:bg-red-100' },
              { key: 'cropped_incomplete', label: '裁切不完整', cls: 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100' },
              { key: 'text_complete', label: '纯文本自洽', cls: 'border-teal-300 bg-teal-50 text-teal-800 hover:bg-teal-100' },
            ] as const
          ).map((btn) => (
            <button
              key={btn.key}
              type="button"
              disabled={busy}
              onClick={() => handleSetReviewStatus(btn.key)}
              className={`rounded-md border px-2 py-0.5 font-semibold transition disabled:opacity-50 ${
                imageReviewStatus === btn.key ? 'ring-2 ring-indigo-500 ' + btn.cls : btn.cls
              }`}
            >
              {btn.label}
            </button>
          ))}
        </div>
      )}

      {errMsg && <div className="rounded-lg bg-rose-50 border border-rose-200 px-2.5 py-1 text-rose-700">{errMsg}</div>}
      {statusMsg && <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-2.5 py-1 text-emerald-700">{statusMsg}</div>}

      <div className="flex flex-wrap items-center gap-2">
        <select
          value={role}
          onChange={(e) => setRole(e.target.value as QuestionMediaRole)}
          className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs"
        >
          <option value="stem">题干原图</option>
          <option value="shared_material">公共材料图</option>
          <option value="option">选项图片</option>
          <option value="sub_question">子问题图片</option>
          <option value="explanation">解析图片</option>
          <option value="reference_answer">参考答案图</option>
        </select>
        {role === 'option' && (
          <input
            value={optionKey}
            onChange={(e) => setOptionKey(e.target.value.toUpperCase().slice(0, 1))}
            placeholder="选项字母如 A"
            className="w-24 rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs"
          />
        )}
        <input
          value={caption}
          onChange={(e) => setCaption(e.target.value)}
          placeholder="图片说明（如 图1 校园网拓扑）"
          className="min-w-[160px] flex-1 rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs"
        />
        <label className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-700">
          <Upload className="h-3.5 w-3.5" /> {busy ? '处理中...' : '上传补图'}
          <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" disabled={busy} onChange={handleUpload} />
        </label>
      </div>

      {media.length > 0 && (
        <div className="space-y-1.5">
          {media.map((m) => (
            <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5">
              <div className="flex items-center gap-2 min-w-0">
                <img src={m.url} alt="" className="h-10 w-14 rounded border border-slate-200 object-contain bg-slate-50 shrink-0" />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <select
                      value={m.role}
                      disabled={busy}
                      onChange={(e) => handleRoleChange(m.id, e.target.value as QuestionMediaRole)}
                      className="rounded border border-slate-300 bg-slate-50 px-1.5 py-0.5 text-[11px] font-semibold text-slate-700"
                      title="调整图片用途归属（题干图 / 参考答案图 / 解析图等）"
                    >
                      <option value="stem">题干原图</option>
                      <option value="shared_material">公共材料图</option>
                      <option value="option">选项图示</option>
                      <option value="sub_question">子问图示</option>
                      <option value="reference_answer">参考答案图</option>
                      <option value="explanation">解析图示</option>
                    </select>
                    <span className="truncate font-medium text-slate-800">{m.caption || '无标题'}</span>
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">
                    {m.width && m.height ? `${m.width}×${m.height}px` : ''}
                    {m.sourcePage ? ` · 原卷第 ${m.sourcePage} 页` : ''}
                    {m.bbox ? ` · bbox [${m.bbox.map((n) => n.toFixed(2)).join(', ')}]` : ''}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setActiveMediaId(m.id);
                    setReviewOpen(true);
                  }}
                  className="inline-flex items-center gap-0.5 rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100"
                  title="与原卷并排查看并交互式重裁"
                >
                  <Crop className="h-3 w-3" /> 复核/重裁
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleMove(m, -1)}
                  className="rounded border border-slate-200 p-1 text-slate-600 hover:bg-slate-100"
                  title="前移"
                >
                  <ArrowUp className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleMove(m, 1)}
                  className="rounded border border-slate-200 p-1 text-slate-600 hover:bg-slate-100"
                  title="后移"
                >
                  <ArrowDown className="h-3 w-3" />
                </button>
                <label className="cursor-pointer rounded border border-slate-200 px-1.5 py-0.5 text-[11px] text-slate-700 hover:bg-slate-100">
                  替换
                  <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" disabled={busy} onChange={(e) => handleReplace(m.id, e)} />
                </label>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleDelete(m.id)}
                  className="rounded border border-rose-200 p-1 text-rose-600 hover:bg-rose-50"
                  title="删除"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Side-by-Side Original PDF vs Extracted Image + Interactive Re-Crop Modal */}
      {reviewOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/70 p-4 backdrop-blur-xs"
          onClick={() => setReviewOpen(false)}
        >
          <div
            className="flex h-[88vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-5 py-3">
              <div className="flex items-center gap-2">
                <SplitSquareHorizontal className="h-4 w-4 text-indigo-600" />
                <span className="text-sm font-bold text-slate-900">管理员图片视觉复核与交互式重裁台</span>
                <span className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold ${curStatusMeta.cls}`}>
                  {curStatusMeta.label}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {isAdmin && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleSetReviewStatus('verified')}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" /> 标记已核验
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setReviewOpen(false)}
                  className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="grid flex-1 grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 overflow-hidden">
              {/* Left: Original Source PDF */}
              <div className="flex flex-col overflow-hidden bg-slate-100/80">
                <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-white px-4 py-2 text-xs">
                  <span className="font-bold text-slate-700">左侧：原始资料 PDF 对照</span>
                  {effectiveMaterialId && (
                    <div className="flex items-center gap-2">
                      <label className="text-slate-500">页码：</label>
                      <input
                        type="number"
                        min={1}
                        value={pdfPage}
                        onChange={(e) => setPdfPage(Math.max(1, Number(e.target.value) || 1))}
                        className="w-16 rounded border border-slate-300 px-2 py-0.5 text-xs"
                      />
                      <a
                        href={`/api/materials/${effectiveMaterialId}/file#page=${pdfPage}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-indigo-600 hover:underline font-medium"
                      >
                        新窗口打开 <ExternalLink className="h-3 w-3" />
                      </a>
                    </div>
                  )}
                </div>
                {effectiveMaterialId ? (
                  <iframe
                    key={`${effectiveMaterialId}-${pdfPage}`}
                    src={`/api/materials/${effectiveMaterialId}/file#page=${pdfPage}`}
                    title="原始试卷 PDF"
                    className="h-full w-full flex-1 border-0 bg-white"
                  />
                ) : (
                  <div className="flex flex-1 flex-col items-center justify-center p-8 text-center text-xs text-slate-500 space-y-2">
                    <ImageIcon className="h-8 w-8 text-slate-300" />
                    <div className="font-semibold text-slate-700">当前题目尚未绑定原始资料 PDF ID</div>
                    <p>你仍可在右侧直接对提取图片进行框选重裁、上传替换或调整题干/参考答案归属。</p>
                  </div>
                )}
              </div>

              {/* Right: Extracted Image + Drag-to-Crop */}
              <div className="flex flex-col overflow-y-auto bg-white p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-slate-800">
                    右侧：提取图片复核（按住鼠标左键拖拽可框选重裁区域）
                  </span>
                  {media.length > 1 && (
                    <div className="flex items-center gap-1">
                      {media.map((m, i) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => setActiveMediaId(m.id)}
                          className={`rounded px-2 py-0.5 text-[11px] font-semibold border ${
                            activeMedia?.id === m.id
                              ? 'border-indigo-600 bg-indigo-600 text-white'
                              : 'border-slate-200 bg-slate-50 text-slate-700'
                          }`}
                        >
                          图 {i + 1} ({ROLE_BADGE_LABELS[m.role]})
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {activeMedia ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px]">
                      <div className="flex items-center gap-2">
                        <span className="text-slate-500">归属用途：</span>
                        <select
                          value={activeMedia.role}
                          disabled={busy}
                          onChange={(e) => handleRoleChange(activeMedia.id, e.target.value as QuestionMediaRole)}
                          className="rounded border border-slate-300 bg-white px-2 py-0.5 font-semibold"
                        >
                          <option value="stem">题干原图（作答前可见）</option>
                          <option value="option">选项图示（作答前可见）</option>
                          <option value="sub_question">子问图示（作答前可见）</option>
                          <option value="reference_answer">参考答案图（交卷前严格隐藏）</option>
                          <option value="explanation">解析图示（交卷前严格隐藏）</option>
                        </select>
                      </div>
                      <span className="text-slate-500">
                        {activeMedia.width}×{activeMedia.height}px
                        {activeMedia.sourcePage ? ` · 第 ${activeMedia.sourcePage} 页` : ''}
                      </span>
                    </div>

                    <div
                      className="relative inline-block self-center select-none overflow-hidden rounded-xl border-2 border-dashed border-indigo-200 bg-slate-50 cursor-crosshair"
                      onMouseDown={(e) => {
                        const { rx, ry } = getRelativePointer(e);
                        setIsDrawingCrop(true);
                        setCropRect({ x0: rx, y0: ry, x1: rx, y1: ry });
                      }}
                      onMouseMove={(e) => {
                        if (!isDrawingCrop) return;
                        const { rx, ry } = getRelativePointer(e);
                        setCropRect((prev) => (prev ? { ...prev, x1: rx, y1: ry } : null));
                      }}
                      onMouseUp={() => setIsDrawingCrop(false)}
                      onMouseLeave={() => setIsDrawingCrop(false)}
                    >
                      <img
                        ref={cropImgRef}
                        src={activeMedia.url}
                        alt={activeMedia.altText || activeMedia.caption}
                        crossOrigin="use-credentials"
                        draggable={false}
                        className="block max-h-[48vh] max-w-full object-contain"
                      />
                      {cropRect && (
                        <div
                          className="pointer-events-none absolute border-2 border-indigo-600 bg-indigo-500/15"
                          style={{
                            left: `${Math.min(cropRect.x0, cropRect.x1) * 100}%`,
                            top: `${Math.min(cropRect.y0, cropRect.y1) * 100}%`,
                            width: `${Math.abs(cropRect.x1 - cropRect.x0) * 100}%`,
                            height: `${Math.abs(cropRect.y1 - cropRect.y0) * 100}%`,
                          }}
                        />
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={!cropRect || busy}
                          onClick={handleApplyCrop}
                          className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
                        >
                          <Crop className="h-3.5 w-3.5" /> 应用框选重裁并替换
                        </button>
                        {cropRect && (
                          <button
                            type="button"
                            onClick={() => setCropRect(null)}
                            className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                          >
                            清除选区
                          </button>
                        )}
                      </div>
                      <label className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                        <Upload className="h-3.5 w-3.5" /> 直接上传新图替换
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp,image/gif"
                          className="hidden"
                          disabled={busy}
                          onChange={(e) => handleReplace(activeMedia.id, e)}
                        />
                      </label>
                    </div>
                  </>
                ) : (
                  <div className="py-12 text-center text-xs text-slate-400">本题暂无已提取图片，请在上方上传补图。</div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
