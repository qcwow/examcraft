import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { Loader2, Lock, Send, Share2, X } from 'lucide-react';
import { commentsApi } from '../api';
import { prepareCommentImageDataUrl } from '../utils/imagePrepare';

interface ShareHandwritingToCommentModalProps {
  open: boolean;
  questionId: string;
  imageDataUrl: string | null;
  sourceLabel?: string;
  onClose: () => void;
  onShared?: () => void;
}

export const ShareHandwritingToCommentModal: React.FC<ShareHandwritingToCommentModalProps> = ({
  open,
  questionId,
  imageDataUrl,
  sourceLabel = '手写推导图',
  onClose,
  onShared,
}) => {
  const [caption, setCaption] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open || !imageDataUrl || typeof document === 'undefined') return null;

  const handlePublish = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const prepared = await prepareCommentImageDataUrl(imageDataUrl);
      const { attachment } = await commentsApi.uploadAttachment({
        targetType: 'question',
        targetId: questionId,
        imageDataUrl: prepared.imageDataUrl,
        thumbDataUrl: prepared.thumbDataUrl,
        width: prepared.width,
        height: prepared.height,
      });
      await commentsApi.create({
        targetType: 'question',
        targetId: questionId,
        content: caption.trim(),
        attachmentIds: [attachment.id],
        idempotencyKey: `hw_${questionId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      });
      setCaption('');
      onShared?.();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '发布到评论区失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[1350] flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-xs"
      onClick={() => !submitting && onClose()}
    >
      <div
        className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-2xl dark:border-slate-700/80 dark:bg-slate-900"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <Share2 className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              分享{sourceLabel}到本题公开评论区
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3.5 px-5 py-4">
          <div className="flex items-center justify-center overflow-hidden rounded-xl border border-slate-200 bg-slate-50 p-2 dark:border-slate-700 dark:bg-slate-800/60">
            <img
              src={imageDataUrl}
              alt="待分享手写图"
              className="max-h-56 w-auto rounded-lg object-contain"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">
              补充解题说明（选填）
            </label>
            <textarea
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              rows={3}
              maxLength={2000}
              placeholder="例如：这里用子网掩码快速拆分的步骤，供大家参考..."
              className="w-full resize-none rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 outline-none transition focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:focus:ring-indigo-500/20"
            />
          </div>

          <div className="flex items-start gap-2 rounded-xl bg-slate-50 px-3 py-2 text-[11px] leading-relaxed text-slate-500 dark:bg-slate-800/70 dark:text-slate-400">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
            <span>
              仅本次导出的静态图片会公开发布到本题评论区；你的原始手写笔记、草稿纸和个人作答记录仍保持完全私密。
            </span>
          </div>

          {error && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-slate-100 bg-slate-50/70 px-5 py-3 dark:border-slate-800 dark:bg-slate-900/60">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handlePublish}
            disabled={submitting}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-indigo-700 disabled:opacity-60"
          >
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
            确认公开分享
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
