import React from 'react';
import { ImagePlus, PenTool, Type } from 'lucide-react';

export interface NoteAppendBarProps {
  onAddText: () => void;
  onAddHandwriting: () => void;
  onAddImage: () => void;
  /** Optional label override for handwriting button (defaults to "手写页") */
  handwritingLabel?: string;
  /** Optional subtle border-top separator (defaults to true) */
  bordered?: boolean;
}

/**
 * Unified, lightweight content-append bar shared across ALL editable sidebar note states
 * (empty, text-only, handwriting-only, image-only, hybrid, legacy, and scratchpad-transferred)
 * so content editing is NEVER restricted by whichever block type was created first.
 */
export const NoteAppendBar: React.FC<NoteAppendBarProps> = ({
  onAddText,
  onAddHandwriting,
  onAddImage,
  handwritingLabel = '手写页',
  bordered = true,
}) => {
  return (
    <div
      data-testid="note-append-bar"
      className={`flex items-center gap-1 ${
        bordered ? 'pt-1.5 border-t border-slate-100 dark:border-slate-800' : ''
      }`}
    >
      <button
        type="button"
        data-testid="note-append-text-btn"
        onClick={onAddText}
        className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white transition whitespace-nowrap"
      >
        <Type className="h-3.5 w-3.5 shrink-0" />
        <span>文字</span>
      </button>

      <button
        type="button"
        data-testid="note-append-hw-btn"
        onClick={onAddHandwriting}
        className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-semibold text-[#5546F5] dark:text-indigo-400 hover:bg-[#EEF0FF] dark:hover:bg-indigo-950/50 transition whitespace-nowrap"
      >
        <PenTool className="h-3.5 w-3.5 shrink-0" />
        <span>{handwritingLabel}</span>
      </button>

      <button
        type="button"
        data-testid="note-append-img-btn"
        onClick={onAddImage}
        className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white transition whitespace-nowrap"
      >
        <ImagePlus className="h-3.5 w-3.5 shrink-0" />
        <span>图片</span>
      </button>
    </div>
  );
};
