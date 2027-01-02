import React, { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ImagePlus, Pencil, Sparkles, Trash2, Type, X } from 'lucide-react';
import type {
  HandwritingDocument,
  HandwritingPage,
  PersonalNoteBlock,
} from '../../../../shared/contracts/index.ts';
import { RichContent } from '../../../components/RichContent';
import { hasMeaningfulHandwritingPage } from '../utils/noteContentUtils';
import { HandwritingPagePreview } from './HandwritingPagePreview';
import { NoteQuickEditor } from './NoteQuickEditor';

export interface NoteContentPreviewProps {
  blocks: PersonalNoteBlock[];
  handwritingDoc: HandwritingDocument | null;
  revision?: number;
  /** Currently active inline-editing block ID (managed here or externally) */
  editingBlockId?: string | null;
  onStartEditBlock?: (blockId: string | null) => void;
  /** Updates ONLY the specified block in place — never clobbers handwriting or other blocks */
  onUpdateBlock?: (blockId: string, updater: (prev: PersonalNoteBlock) => PersonalNoteBlock) => void;
  onFlushEdit?: () => void;
  onCompositionChange?: (composing: boolean) => void;
  /** Opens full handwriting workbench directly on the clicked page */
  onEditHandwritingPage?: (pageIndex: number, pageId: string) => void;
  /** Deletes a single handwriting page without touching other pages or text/image blocks */
  onDeleteHandwritingPage?: (pageId: string) => void;
  /** Inserts a new text or image block directly after the given block ID (preserves exact user order) */
  onInsertAfterBlock?: (afterBlockId: string, kind: 'text' | 'image') => void;
}

/**
 * Renders hybrid or text-only personal notes strictly preserving original user content-block order
 * (text, heading, formula, code, inline handwriting previews, images, question refs, AI quotes).
 * Clicking any editable text/formula/code block edits that exact block in place; clicking a handwriting
 * block opens the handwriting workbench on that exact page.
 */
export const NoteContentPreview: React.FC<NoteContentPreviewProps> = ({
  blocks,
  handwritingDoc,
  revision = 1,
  editingBlockId: controlledEditId,
  onStartEditBlock,
  onUpdateBlock,
  onFlushEdit,
  onCompositionChange,
  onEditHandwritingPage,
  onDeleteHandwritingPage,
  onInsertAfterBlock,
}) => {
  const [localEditId, setLocalEditId] = useState<string | null>(null);
  const [zoomImageUrl, setZoomImageUrl] = useState<string | null>(null);

  const activeEditId = controlledEditId !== undefined ? controlledEditId : localEditId;
  const setEditId = (id: string | null) => {
    setLocalEditId(id);
    onStartEditBlock?.(id);
  };

  const pageLookup = useMemo(() => {
    const map = new Map<string, { page: HandwritingPage; index: number }>();
    (handwritingDoc?.pages || []).forEach((p, idx) => {
      map.set(p.id, { page: p, index: idx });
    });
    return map;
  }, [handwritingDoc]);

  const unreferencedPages = useMemo(() => {
    const referenced = new Set(
      blocks.filter((b): b is Extract<PersonalNoteBlock, { type: 'handwriting' }> => b.type === 'handwriting').map((b) => b.pageId)
    );
    return (handwritingDoc?.pages || [])
      .map((page, index) => ({ page, index }))
      .filter(({ page }) => !referenced.has(page.id) && hasMeaningfulHandwritingPage(page));
  }, [blocks, handwritingDoc]);

  const finishInlineEdit = () => {
    setEditId(null);
    onFlushEdit?.();
  };

  return (
    <div className="space-y-2.5" data-testid="note-content-preview">
      {blocks.map((blk) => {
        const isEditing = activeEditId === blk.id;

        if (blk.type === 'heading') {
          if (!isEditing && !blk.text.trim()) return null;
          return (
            <div key={blk.id} data-block-type="heading">
              {isEditing && onUpdateBlock ? (
                <div className="flex items-center gap-1">
                  <input
                    autoFocus
                    value={blk.text}
                    onChange={(e) =>
                      onUpdateBlock(blk.id, (prev) =>
                        prev.type === 'heading' ? { ...prev, text: e.target.value } : prev
                      )
                    }
                    onBlur={finishInlineEdit}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') finishInlineEdit();
                    }}
                    className="flex-1 rounded-lg border border-indigo-300 bg-white px-2.5 py-1 text-xs font-bold text-slate-900 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={finishInlineEdit}
                    className="rounded-lg bg-indigo-600 p-1 text-white"
                  >
                    <Check className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => onUpdateBlock && setEditId(blk.id)}
                  className="group flex w-full items-center justify-between gap-1 rounded-lg px-1 py-0.5 text-left hover:bg-slate-50 transition"
                >
                  <span
                    className={`font-bold text-slate-900 dark:text-slate-100 ${
                      blk.level === 1 ? 'text-sm' : blk.level === 3 ? 'text-xs' : 'text-[13px]'
                    }`}
                  >
                    {blk.text}
                  </span>
                  {onUpdateBlock && (
                    <Pencil className="h-3 w-3 text-slate-300 opacity-0 group-hover:opacity-100 shrink-0" />
                  )}
                </button>
              )}
            </div>
          );
        }

        if (blk.type === 'text') {
          if (!isEditing && !blk.markdown.trim()) return null;
          return (
            <div key={blk.id} data-block-type="text" data-testid={`note-block-text-${blk.id}`}>
              {isEditing && onUpdateBlock ? (
                <div className="space-y-1">
                  <NoteQuickEditor
                    value={blk.markdown}
                    autoFocus
                    minRows={3}
                    showActions={false}
                    testId="note-inline-text-editor"
                    onCompositionChange={onCompositionChange}
                    onChange={(next) =>
                      onUpdateBlock(blk.id, (prev) =>
                        prev.type === 'text' ? { ...prev, markdown: next } : prev
                      )
                    }
                    onBlur={finishInlineEdit}
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={finishInlineEdit}
                      className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600 hover:bg-slate-200"
                    >
                      <Check className="h-3 w-3" /> 完成
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  role={onUpdateBlock ? 'button' : undefined}
                  tabIndex={onUpdateBlock ? 0 : undefined}
                  onClick={() => onUpdateBlock && setEditId(blk.id)}
                  onKeyDown={(e) => {
                    if (onUpdateBlock && (e.key === 'Enter' || e.key === ' ')) setEditId(blk.id);
                  }}
                  className="group relative rounded-xl border border-transparent hover:border-slate-200/80 hover:bg-slate-50/70 dark:hover:bg-slate-800/40 px-2 py-1.5 text-xs leading-relaxed text-slate-800 dark:text-slate-100 transition cursor-text"
                >
                  <RichContent content={blk.markdown} />
                  {onUpdateBlock && (
                    <span className="pointer-events-none absolute top-1.5 right-1.5 rounded bg-white/90 p-0.5 text-slate-400 opacity-0 group-hover:opacity-100 shadow-2xs">
                      <Pencil className="h-3 w-3" />
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        }

        if (blk.type === 'formula') {
          if (!isEditing && !blk.latex.trim()) return null;
          return (
            <div key={blk.id} data-block-type="formula">
              {isEditing && onUpdateBlock ? (
                <div className="space-y-1.5 rounded-xl border border-indigo-200 bg-indigo-50/30 p-2">
                  <input
                    autoFocus
                    value={blk.latex}
                    onChange={(e) =>
                      onUpdateBlock(blk.id, (prev) =>
                        prev.type === 'formula' ? { ...prev, latex: e.target.value } : prev
                      )
                    }
                    onBlur={finishInlineEdit}
                    placeholder="LaTeX 公式，如 2^{32-n} - 2"
                    className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1 font-mono text-xs focus:border-indigo-400 focus:outline-none"
                  />
                </div>
              ) : (
                <div
                  onClick={() => onUpdateBlock && setEditId(blk.id)}
                  className="rounded-xl border border-slate-200/80 bg-slate-50/60 dark:bg-slate-800/50 px-3 py-2 text-xs hover:border-indigo-300 transition cursor-pointer overflow-x-auto"
                >
                  <RichContent content={`$$\n${blk.latex}\n$$`} />
                  {blk.caption && <div className="mt-1 text-[11px] text-slate-500">{blk.caption}</div>}
                </div>
              )}
            </div>
          );
        }

        if (blk.type === 'code') {
          if (!isEditing && !blk.code.trim()) return null;
          return (
            <div key={blk.id} data-block-type="code">
              {isEditing && onUpdateBlock ? (
                <textarea
                  autoFocus
                  rows={5}
                  value={blk.code}
                  onChange={(e) =>
                    onUpdateBlock(blk.id, (prev) =>
                      prev.type === 'code' ? { ...prev, code: e.target.value } : prev
                    )
                  }
                  onBlur={finishInlineEdit}
                  className="w-full rounded-xl border border-indigo-300 bg-slate-900 p-2.5 font-mono text-[11px] text-slate-100 focus:outline-none"
                />
              ) : (
                <div
                  onClick={() => onUpdateBlock && setEditId(blk.id)}
                  className="rounded-xl overflow-hidden text-xs cursor-pointer"
                >
                  <RichContent content={`\`\`\`${blk.language || 'cpp'}\n${blk.code}\n\`\`\``} />
                </div>
              )}
            </div>
          );
        }

        if (blk.type === 'handwriting') {
          const hit = pageLookup.get(blk.pageId);
          if (!hit || !hasMeaningfulHandwritingPage(hit.page)) return null;
          return (
            <div key={blk.id} data-block-type="handwriting" className="group/hwblk space-y-1">
              <HandwritingPagePreview
                page={hit.page}
                caption={blk.caption}
                revision={revision}
                compact
                onEditPage={
                  onEditHandwritingPage
                    ? () => onEditHandwritingPage(hit.index, hit.page.id)
                    : undefined
                }
              />
              {(onInsertAfterBlock || onDeleteHandwritingPage) && (
                <div className="flex items-center justify-end gap-1 opacity-0 group-hover/hwblk:opacity-100 focus-within:opacity-100 transition">
                  {onInsertAfterBlock && (
                    <>
                      <button
                        type="button"
                        onClick={() => onInsertAfterBlock(blk.id, 'text')}
                        className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                        title="在此手写页下方插入文字"
                      >
                        <Type className="h-2.5 w-2.5" /> 插文字
                      </button>
                      <button
                        type="button"
                        onClick={() => onInsertAfterBlock(blk.id, 'image')}
                        className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                        title="在此手写页下方插入图片"
                      >
                        <ImagePlus className="h-2.5 w-2.5" /> 插图片
                      </button>
                    </>
                  )}
                  {onDeleteHandwritingPage && (
                    <button
                      type="button"
                      onClick={() => onDeleteHandwritingPage(hit.page.id)}
                      className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] font-semibold text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                      title="仅删除此手写页"
                    >
                      <Trash2 className="h-2.5 w-2.5" />
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        }

        if (blk.type === 'image') {
          if (!blk.dataUrl) return null;
          return (
            <figure key={blk.id} data-block-type="image" className="space-y-1">
              <button
                type="button"
                onClick={() => setZoomImageUrl(blk.dataUrl)}
                className="block w-full overflow-hidden rounded-xl border border-slate-200 bg-white"
              >
                <img
                  src={blk.dataUrl}
                  alt={blk.caption || '笔记配图'}
                  className="max-h-60 w-full object-contain"
                  loading="lazy"
                />
              </button>
              {blk.caption && <figcaption className="px-0.5 text-[11px] text-slate-500">{blk.caption}</figcaption>}
            </figure>
          );
        }

        if (blk.type === 'question_ref') {
          return (
            <div
              key={blk.id}
              data-block-type="question_ref"
              className="rounded-xl border-l-2 border-indigo-400 bg-slate-50/90 dark:bg-slate-800/60 px-2.5 py-2 text-[11px] text-slate-600 dark:text-slate-300"
            >
              <div className="font-semibold text-slate-700 dark:text-slate-200 mb-0.5">题目摘录</div>
              <div className="line-clamp-4">{blk.stemPreview}</div>
            </div>
          );
        }

        if (blk.type === 'ai_quote') {
          if (!blk.markdown.trim()) return null;
          return (
            <div
              key={blk.id}
              data-block-type="ai_quote"
              className="rounded-xl border border-indigo-100 dark:border-indigo-900/60 bg-indigo-50/40 dark:bg-indigo-950/30 px-2.5 py-2 text-xs text-slate-700 dark:text-slate-200 space-y-1"
            >
              <div className="inline-flex items-center gap-1 text-[10px] font-bold text-indigo-700 dark:text-indigo-300">
                <Sparkles className="h-3 w-3" /> {blk.sourceLabel || 'AI 解析引用'}
              </div>
              <RichContent content={blk.markdown} />
            </div>
          );
        }

        return null;
      })}

      {/* Render any non-blank handwriting pages not explicitly referenced by a block */}
      {unreferencedPages.map(({ page, index }) => (
        <div key={page.id} data-block-type="handwriting">
          <HandwritingPagePreview
            page={page}
            revision={revision}
            compact
            onEditPage={
              onEditHandwritingPage ? () => onEditHandwritingPage(index, page.id) : undefined
            }
          />
        </div>
      ))}

      {zoomImageUrl &&
        createPortal(
          <div
            className="fixed inset-0 z-[105] flex items-center justify-center bg-slate-950/90 p-4"
            onClick={() => setZoomImageUrl(null)}
          >
            <button
              type="button"
              onClick={() => setZoomImageUrl(null)}
              className="absolute top-4 right-4 rounded-lg bg-slate-800 p-2 text-white hover:bg-slate-700"
            >
              <X className="h-4 w-4" />
            </button>
            <img
              src={zoomImageUrl}
              alt="放大查看"
              onClick={(e) => e.stopPropagation()}
              className="max-h-[88vh] max-w-[92vw] rounded-xl bg-white shadow-2xl"
            />
          </div>,
          document.body
        )}
    </div>
  );
};
