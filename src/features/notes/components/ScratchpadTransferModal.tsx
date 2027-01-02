import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, Loader2, NotebookPen, X } from 'lucide-react';
import type {
  HandwritingPage,
  HandwritingShapeElement,
  HandwritingStroke,
  HandwritingTextElement,
  PersonalNoteDetail,
  PersonalNoteSummary,
  ScratchpadTransferMode,
} from '../../../../shared/contracts/index.ts';
import { isPageNonBlank } from '../../handwriting/engine/geometry';
import { makeLocalId } from '../../handwriting/storage/handwritingStorage';
import { personalNotesApi } from '../api';
import { renderHandwritingPageThumbnail } from '../utils/noteExporter';
import { emitPersonalNoteChanged } from '../utils/noteSyncBus';

export interface ScratchpadTransferContext {
  courseId?: string | null;
  questionId?: string | null;
  questionTitle?: string;
  chapterId?: string | null;
  chapterTitle?: string;
  kps?: Array<{ id: string; name: string }>;
}

export interface ScratchpadTransferModalProps {
  open: boolean;
  initialMode: ScratchpadTransferMode;
  allPages: HandwritingPage[];
  activePage: HandwritingPage;
  selection?: {
    strokes: HandwritingStroke[];
    shapes: HandwritingShapeElement[];
    texts: HandwritingTextElement[];
  } | null;
  context: ScratchpadTransferContext;
  onSuccess?: (note: PersonalNoteDetail, addedPageCount: number) => void;
  onClose: () => void;
}

type DestinationKind = 'question' | 'chapter' | 'kp' | 'existing_note' | 'new_note';

export const ScratchpadTransferModal: React.FC<ScratchpadTransferModalProps> = ({
  open,
  initialMode,
  allPages,
  activePage,
  selection,
  context,
  onSuccess,
  onClose,
}) => {
  const [mode, setMode] = useState<ScratchpadTransferMode>(initialMode);
  const [selectedPageIds, setSelectedPageIds] = useState<Set<string>>(() => new Set([activePage.id]));
  const [destination, setDestination] = useState<DestinationKind>(
    context.questionId ? 'question' : context.chapterId ? 'chapter' : 'new_note'
  );
  const [selectedKpId, setSelectedKpId] = useState<string>(context.kps?.[0]?.id || '');
  const [existingNotes, setExistingNotes] = useState<PersonalNoteSummary[]>([]);
  const [existingNoteId, setExistingNoteId] = useState<string>('');
  const [newTitle, setNewTitle] = useState<string>(
    context.questionTitle ? `${context.questionTitle.slice(0, 24)} · 笔记` : '草稿转存笔记'
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const idempotencyKey = useMemo(() => (open ? makeLocalId('xfer') : ''), [open]);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setSelectedPageIds(new Set([activePage.id]));
    setDestination(context.questionId ? 'question' : context.chapterId ? 'chapter' : 'new_note');
    setSelectedKpId(context.kps?.[0]?.id || '');
    setNewTitle(context.questionTitle ? `${context.questionTitle.slice(0, 24)} · 笔记` : '草稿转存笔记');
    setError('');
    void personalNotesApi
      .list({ courseId: context.courseId || 'all' })
      .then((res) => {
        const usable = res.items.filter((x) => !x.isLegacyBookmark);
        setExistingNotes(usable);
        if (usable[0]) setExistingNoteId(usable[0].id);
      })
      .catch(() => {});
  }, [open, initialMode, activePage.id, context.courseId, context.questionId, context.chapterId]);

  if (!open || typeof document === 'undefined') return null;

  const hasSelection = Boolean(
    selection &&
      ((selection.strokes?.length || 0) > 0 ||
        (selection.shapes?.length || 0) > 0 ||
        (selection.texts?.length || 0) > 0)
  );

  const toggleMultiPage = (pid: string) => {
    setSelectedPageIds((prev) => {
      const next = new Set(prev);
      if (next.has(pid)) next.delete(pid);
      else next.add(pid);
      return next;
    });
  };

  const handleSave = async () => {
    if (submitting) return;
    setError('');

    let pagesToSend: HandwritingPage[] | undefined;
    let thumb: string | null = null;
    if (mode === 'current_page') {
      pagesToSend = [activePage];
      thumb = renderHandwritingPageThumbnail(activePage);
    } else if (mode === 'multi_page') {
      const picked = allPages.filter((p) => selectedPageIds.has(p.id));
      if (picked.length === 0) {
        setError('请至少选择 1 页草稿');
        return;
      }
      pagesToSend = picked;
      thumb = renderHandwritingPageThumbnail(picked.find((p) => isPageNonBlank(p)) || picked[0]);
    } else if (!hasSelection) {
      setError('当前没有套索选中的笔迹');
      return;
    }

    let targetId: string | null = null;
    if (destination === 'question') targetId = context.questionId || null;
    else if (destination === 'chapter') targetId = context.chapterId || null;
    else if (destination === 'kp') targetId = selectedKpId || context.kps?.[0]?.id || null;

    if ((destination === 'question' || destination === 'chapter' || destination === 'kp') && !targetId) {
      setError('缺少关联目标，请选择其他保存位置');
      return;
    }
    if (destination === 'existing_note' && !existingNoteId) {
      setError('请选择目标已有笔记');
      return;
    }

    setSubmitting(true);
    try {
      const res = await personalNotesApi.transfer({
        mode,
        destination,
        courseId: context.courseId || null,
        targetId,
        existingNoteId: destination === 'existing_note' ? existingNoteId : null,
        newTitle: destination === 'new_note' ? newTitle.trim() || '草稿转存笔记' : undefined,
        chapterId: context.chapterId || null,
        kpIds: context.kps?.map((k) => k.id) || [],
        pages: pagesToSend,
        selection:
          mode === 'selection' && selection
            ? {
                strokes: selection.strokes,
                shapes: selection.shapes,
                texts: selection.texts,
                template: activePage.template,
                orientation: activePage.orientation,
                pageWidth: activePage.width,
                pageHeight: activePage.height,
              }
            : undefined,
        thumbnailDataUrl: thumb,
        idempotencyKey,
      });
      emitPersonalNoteChanged({ userId: res.note.userId, note: res.note, reason: 'transfer' });
      onSuccess?.(res.note, res.addedPageCount);
      onClose();
    } catch (err) {
      setError((err as Error).message || '保存到个人笔记失败');
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      data-testid="scratchpad-transfer-modal"
      data-handwriting-no-select="true"
      onPointerDown={(e) => e.stopPropagation()}
      className="fixed inset-0 z-[95] flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-xs"
    >
      <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden text-xs">
        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-4 py-3">
          <div className="flex items-center gap-2 font-extrabold text-sm text-slate-900 dark:text-slate-100">
            <NotebookPen className="h-4 w-4 text-indigo-600" /> 保存到个人笔记
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-1 text-slate-400 hover:text-slate-600">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-4 space-y-3.5 max-h-[72dvh] overflow-y-auto">
          {/* Transfer Content Scope */}
          <div className="space-y-1.5">
            <div className="font-bold text-slate-700 dark:text-slate-200">保存内容</div>
            <div className="grid grid-cols-3 gap-1.5">
              <button
                type="button"
                data-testid="xfer-mode-current"
                onClick={() => setMode('current_page')}
                className={`rounded-xl border py-1.5 font-semibold ${
                  mode === 'current_page'
                    ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
                    : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                }`}
              >
                当前整页
              </button>
              <button
                type="button"
                data-testid="xfer-mode-selection"
                disabled={!hasSelection}
                onClick={() => setMode('selection')}
                className={`rounded-xl border py-1.5 font-semibold disabled:opacity-40 ${
                  mode === 'selection'
                    ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
                    : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                }`}
              >
                选中区域
              </button>
              <button
                type="button"
                data-testid="xfer-mode-multi"
                onClick={() => setMode('multi_page')}
                className={`rounded-xl border py-1.5 font-semibold ${
                  mode === 'multi_page'
                    ? 'border-indigo-500 bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
                    : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                }`}
              >
                多页选择 ({allPages.length})
              </button>
            </div>

            {mode === 'multi_page' && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {allPages.map((p, idx) => {
                  const checked = selectedPageIds.has(p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => toggleMultiPage(p.id)}
                      className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 font-semibold ${
                        checked
                          ? 'border-indigo-500 bg-indigo-600 text-white'
                          : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      P{idx + 1}
                      {isPageNonBlank(p) && <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Target Destination Picker */}
          <div className="space-y-1.5">
            <div className="font-bold text-slate-700 dark:text-slate-200">保存到</div>
            <div className="space-y-1.5">
              {context.questionId && (
                <label className="flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">
                  <input
                    type="radio"
                    name="xfer-dest"
                    data-testid="xfer-dest-question"
                    checked={destination === 'question'}
                    onChange={() => setDestination('question')}
                  />
                  <span className="font-semibold text-slate-800 dark:text-slate-100">当前题目笔记（默认）</span>
                </label>
              )}

              {context.chapterId && (
                <label className="flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800">
                  <input
                    type="radio"
                    name="xfer-dest"
                    data-testid="xfer-dest-chapter"
                    checked={destination === 'chapter'}
                    onChange={() => setDestination('chapter')}
                  />
                  <span className="font-semibold text-slate-800 dark:text-slate-100">
                    当前章节笔记{context.chapterTitle ? `（${context.chapterTitle}）` : ''}
                  </span>
                </label>
              )}

              {context.kps && context.kps.length > 0 && (
                <div className="rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 space-y-1.5">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="xfer-dest"
                      data-testid="xfer-dest-kp"
                      checked={destination === 'kp'}
                      onChange={() => setDestination('kp')}
                    />
                    <span className="font-semibold text-slate-800 dark:text-slate-100">当前考点笔记</span>
                  </label>
                  {destination === 'kp' && context.kps.length > 1 && (
                    <select
                      value={selectedKpId}
                      onChange={(e) => setSelectedKpId(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2 py-1 text-xs"
                    >
                      {context.kps.map((k) => (
                        <option key={k.id} value={k.id}>
                          {k.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}

              <div className="rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 space-y-1.5">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="xfer-dest"
                    data-testid="xfer-dest-existing"
                    checked={destination === 'existing_note'}
                    disabled={existingNotes.length === 0}
                    onChange={() => setDestination('existing_note')}
                  />
                  <span className="font-semibold text-slate-800 dark:text-slate-100">
                    追加到已有笔记 {existingNotes.length === 0 ? '（暂无）' : ''}
                  </span>
                </label>
                {destination === 'existing_note' && existingNotes.length > 0 && (
                  <select
                    value={existingNoteId}
                    onChange={(e) => setExistingNoteId(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2 py-1 text-xs"
                  >
                    {existingNotes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.title} ({n.courseName})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 space-y-1.5">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="xfer-dest"
                    data-testid="xfer-dest-new"
                    checked={destination === 'new_note'}
                    onChange={() => setDestination('new_note')}
                  />
                  <span className="font-semibold text-slate-800 dark:text-slate-100">新建独立笔记</span>
                </label>
                {destination === 'new_note' && (
                  <input
                    type="text"
                    data-testid="xfer-new-title-input"
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder="输入新笔记标题..."
                    className="ec-hw-allow-select w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-xs"
                  />
                )}
              </div>
            </div>
          </div>

          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/70 px-3 py-2 text-[11px] text-slate-500 dark:text-slate-400">
            将生成独立的可编辑矢量笔迹副本；后续清空草稿或修改笔记均互不影响。
          </div>

          {error && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-rose-700 font-semibold">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 px-4 py-2.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3.5 py-1.5 font-semibold text-slate-600 dark:text-slate-300"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="xfer-confirm-btn"
            disabled={submitting}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-1.5 font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
            保存
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
};
