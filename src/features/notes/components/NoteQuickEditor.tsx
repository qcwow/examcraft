import React, { useEffect, useRef } from 'react';
import { ImagePlus, PenTool } from 'lucide-react';

export interface NoteQuickEditorProps {
  value: string;
  onChange: (next: string) => void;
  onBlur?: () => void;
  onCompositionChange?: (composing: boolean) => void;
  placeholder?: string;
  autoFocus?: boolean;
  minRows?: number;
  maxHeightPx?: number;
  onAddHandwriting?: () => void;
  onPickImage?: () => void;
  handwritingLabel?: string;
  showActions?: boolean;
  testId?: string;
}

/**
 * Compact auto-growing note input with full IME composition safety (Chinese Pinyin won't fire
 * premature server saves mid-composition) and zero wasted blank vertical height.
 */
export const NoteQuickEditor: React.FC<NoteQuickEditorProps> = ({
  value,
  onChange,
  onBlur,
  onCompositionChange,
  placeholder = '记录你的想法……',
  autoFocus = false,
  minRows = 3,
  maxHeightPx = 240,
  onAddHandwriting,
  onPickImage,
  handwritingLabel = '手写笔记',
  showActions = true,
  testId = 'note-quick-textarea',
}) => {
  const ref = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextH = Math.min(maxHeightPx, Math.max(el.scrollHeight, minRows * 22 + 16));
    el.style.height = `${nextH}px`;
  }, [value, minRows, maxHeightPx]);

  useEffect(() => {
    if (autoFocus && ref.current) {
      ref.current.focus();
      const len = ref.current.value.length;
      ref.current.setSelectionRange(len, len);
    }
  }, [autoFocus]);

  return (
    <div className="space-y-2">
      <textarea
        ref={ref}
        rows={minRows}
        data-testid={testId}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        onCompositionStart={() => onCompositionChange?.(true)}
        onCompositionEnd={(e) => {
          onCompositionChange?.(false);
          onChange(e.currentTarget.value);
        }}
        placeholder={placeholder}
        className="w-full resize-none rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/60 px-3 py-2 text-xs leading-relaxed text-slate-800 dark:text-slate-100 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white dark:focus:bg-slate-900 focus:outline-none transition"
      />

      {showActions && (onAddHandwriting || onPickImage) && (
        <div className="flex items-center gap-2">
          {onAddHandwriting && (
            <button
              type="button"
              data-testid="note-quick-add-hw-btn"
              onClick={onAddHandwriting}
              className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:border-indigo-300 hover:text-indigo-700 hover:bg-indigo-50/40 transition whitespace-nowrap"
            >
              <PenTool className="h-3.5 w-3.5 shrink-0" />
              <span>＋ {handwritingLabel}</span>
            </button>
          )}
          {onPickImage && (
            <button
              type="button"
              data-testid="note-quick-add-img-btn"
              onClick={onPickImage}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:border-indigo-300 hover:text-indigo-700 hover:bg-indigo-50/40 transition whitespace-nowrap"
            >
              <ImagePlus className="h-3.5 w-3.5 shrink-0" />
              <span>＋ 图片</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
