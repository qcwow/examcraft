import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import {
  Camera,
  Image as ImageIcon,
  Keyboard,
  Loader2,
  NotebookPen,
  PenTool,
  Trash2,
} from 'lucide-react';
import type { HandwritingAnswerMode, Question } from '../../../shared/types';
import { decodeAnswerImagesPayload, encodeAnswerImagesPayload } from '../engine/geometry';
import { loadHandwritingPrefs, saveHandwritingPrefs } from '../storage/handwritingStorage';
import type { WorkbenchStudyContext } from './WorkbenchQuestionPane';

// On-demand lazy load: normal non-handwriting desktop users pay ZERO canvas bundle cost!
const LazyHandwritingWorkbenchModal = lazy(() =>
  import('./HandwritingWorkbenchModal').then((m) => ({ default: m.HandwritingWorkbenchModal }))
);

interface HandwritingAnswerBarProps {
  userId: string;
  courseId: string;
  question: Question;
  examId?: string | null;
  examItemId?: string | null;
  /** Encoded image payload stored in question's `photos[id]` (supports single photo OR multi-page handwriting JSON array) */
  combinedImageValue?: string;
  textAnswer?: string;
  currentAnswer?: string;
  onSelectObjectiveAnswer?: (nextAnswer: string) => void;
  disabled?: boolean;
  isObjective?: boolean;
  timerText?: string | null;
  questionNumberLabel?: string;
  questionIndex?: number;
  totalQuestions?: number;
  /** Split-screen instant grading, review, skim hints, or formal exam guard context */
  studyContext?: WorkbenchStudyContext;
  onChangeCombinedImages: (encoded: string) => void;
  onSubmitDirectly?: (encodedCombinedImages: string) => Promise<void> | void;
  onPrevQuestion?: () => void;
  onNextQuestion?: () => void;
  /**
   * Optional lifted workbench handler (used by MockExamView / DrillView so switching questions inside the
   * workbench NEVER unmounts or flickers the modal!).
   */
  onRequestOpenWorkbench?: (
    sheet: 'answer' | 'scratchpad',
    annotateMedia?: { id: string; url: string; caption?: string } | null
  ) => void;
  /** Optional active mode change callback for highlighting text/photo sections */
  activeMode?: HandwritingAnswerMode;
  onModeChange?: (mode: HandwritingAnswerMode) => void;
}

export const HandwritingAnswerBar: React.FC<HandwritingAnswerBarProps> = ({
  userId,
  courseId,
  question,
  examId = null,
  examItemId = null,
  combinedImageValue = '',
  textAnswer = '',
  currentAnswer = '',
  onSelectObjectiveAnswer,
  disabled = false,
  isObjective = false,
  timerText = null,
  questionNumberLabel,
  questionIndex,
  totalQuestions,
  studyContext,
  onChangeCombinedImages,
  onSubmitDirectly,
  onPrevQuestion,
  onNextQuestion,
  onRequestOpenWorkbench,
  activeMode,
  onModeChange,
}) => {
  const [prefs, setPrefs] = useState(() => loadHandwritingPrefs(userId));
  const [modalState, setModalState] = useState<{
    open: boolean;
    sheet: 'answer' | 'scratchpad';
    annotateMedia: { id: string; url: string; caption?: string } | null;
  }>({ open: false, sheet: 'answer', annotateMedia: null });

  const lastHwSetRef = useRef<Set<string>>(new Set());
  const [zoomThumb, setZoomThumb] = useState<string | null>(null);

  useEffect(() => {
    lastHwSetRef.current = new Set();
  }, [question.id, examItemId]);

  const openSheet = (
    sheet: 'answer' | 'scratchpad',
    annotateMedia: { id: string; url: string; caption?: string } | null = null
  ) => {
    if (onRequestOpenWorkbench) {
      onRequestOpenWorkbench(sheet, annotateMedia);
      return;
    }
    setModalState({ open: true, sheet, annotateMedia });
  };

  const currentMode = activeMode || prefs.preferredAnswerMode;
  const selectMode = (mode: HandwritingAnswerMode) => {
    const next = { ...prefs, preferredAnswerMode: mode };
    setPrefs(next);
    saveHandwritingPrefs(userId, next);
    onModeChange?.(mode);
    if (mode === 'handwriting' && !disabled && !isObjective) {
      openSheet('answer', null);
    }
  };

  const applyMergedImages = (hwImgs: string[]) => {
    const currentAll = decodeAnswerImagesPayload(combinedImageValue);
    const preservedPhotos = currentAll.filter((img) => !lastHwSetRef.current.has(img));
    lastHwSetRef.current = new Set(hwImgs);
    const merged = [...hwImgs, ...preservedPhotos].slice(0, 6);
    const encoded = encodeAnswerImagesPayload(merged);
    onChangeCombinedImages(encoded);
    return encoded;
  };

  const existingImages = decodeAnswerImagesPayload(combinedImageValue);
  const preservedExtraPhoto = existingImages.find((img) => !lastHwSetRef.current.has(img)) || '';

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Unified Compact Answer Mode Switcher */}
        {!isObjective ? (
          <div
            data-testid="answer-mode-switcher"
            className="inline-flex items-center rounded-xl border border-slate-200 bg-slate-100 p-0.5 text-xs"
          >
            <button
              type="button"
              disabled={disabled}
              onClick={() => selectMode('text')}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-semibold transition ${
                currentMode === 'text' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Keyboard className="h-3.5 w-3.5" /> 文字
            </button>
            <button
              type="button"
              disabled={disabled}
              data-testid="open-handwriting-btn"
              onClick={() => selectMode('handwriting')}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-bold transition ${
                currentMode === 'handwriting' || existingImages.length > 0
                  ? 'bg-indigo-600 text-white shadow-2xs'
                  : 'text-indigo-700 hover:bg-indigo-50'
              }`}
            >
              <PenTool className="h-3.5 w-3.5" /> 手写
              {existingImages.length > 0 && (
                <span className="rounded-full bg-white/25 px-1.5 text-[10px]">{existingImages.length}页</span>
              )}
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => selectMode('photo')}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-semibold transition ${
                currentMode === 'photo' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Camera className="h-3.5 w-3.5" /> 拍照
            </button>
          </div>
        ) : (
          <div />
        )}

        {/* Compact Scratchpad + Annotate on Diagram Shortcuts */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="open-scratchpad-btn"
            onClick={() => openSheet('scratchpad', null)}
            className="inline-flex items-center gap-1 rounded-xl border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-bold text-amber-800 hover:bg-amber-100"
          >
            <NotebookPen className="h-3.5 w-3.5" /> 草稿纸
          </button>

          {!isObjective && !disabled && question.media && question.media.length > 0 && (
            <button
              type="button"
              data-testid="annotate-diagram-btn"
              onClick={() =>
                openSheet('answer', {
                  id: question.media![0].id,
                  url: question.media![0].url,
                  caption: question.media![0].caption,
                })
              }
              className="inline-flex items-center gap-1 rounded-xl border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-bold text-indigo-700 hover:bg-indigo-100"
            >
              <ImageIcon className="h-3.5 w-3.5" /> 原图标注
            </button>
          )}
        </div>
      </div>

      {/* Attached Multi-Page Handwriting / Combined Image Preview Strip */}
      {!isObjective && existingImages.length > 0 && (
        <div
          data-testid="attached-handwriting-preview"
          className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-2 space-y-1.5"
        >
          <div className="flex items-center justify-between text-[11px] text-indigo-900">
            <span className="font-bold">已附 {existingImages.length} 页答卷</span>
            {!disabled && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => openSheet('answer', null)}
                  className="font-bold text-indigo-700 hover:underline"
                >
                  继续手写
                </button>
                <button
                  type="button"
                  onClick={() => {
                    lastHwSetRef.current = new Set();
                    onChangeCombinedImages('');
                  }}
                  className="inline-flex items-center gap-0.5 text-rose-600 hover:underline"
                >
                  <Trash2 className="h-3 w-3" /> 清空
                </button>
              </div>
            )}
          </div>
          <div className="flex gap-2 overflow-x-auto pb-0.5">
            {existingImages.map((img, idx) => (
              <div key={idx} className="relative shrink-0 rounded-lg border border-slate-200 bg-white overflow-hidden">
                <button type="button" onClick={() => setZoomThumb(img)} title={`查看 P${idx + 1}`}>
                  <img src={img} alt={`答卷 P${idx + 1}`} className="h-18 w-26 object-contain" />
                </button>
                {!disabled && (
                  <button
                    type="button"
                    aria-label="移除该页"
                    onClick={() => {
                      const next = existingImages.filter((_, i) => i !== idx);
                      lastHwSetRef.current.delete(img);
                      onChangeCombinedImages(encodeAnswerImagesPayload(next));
                    }}
                    className="absolute top-0.5 right-0.5 rounded bg-rose-600/90 px-1 text-[9px] font-bold text-white hover:bg-rose-700"
                  >
                    ×
                  </button>
                )}
                <span className="absolute bottom-0.5 right-0.5 rounded bg-slate-900/75 px-1 text-[9px] font-bold text-white">
                  P{idx + 1}
                </span>
              </div>
            ))}
          </div>
          {zoomThumb && (
            <div
              onClick={() => setZoomThumb(null)}
              className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4"
            >
              <img src={zoomThumb} alt="答卷预览" className="max-h-[90vh] max-w-[92vw] rounded-xl bg-white shadow-2xl" />
            </div>
          )}
        </div>
      )}

      {/* Local Lazy-Loaded Workbench Modal (used when parent does NOT lift the modal) */}
      {!onRequestOpenWorkbench && modalState.open && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 text-white text-sm gap-2">
              <Loader2 className="h-5 w-5 animate-spin" /> 加载手写板...
            </div>
          }
        >
          <LazyHandwritingWorkbenchModal
            userId={userId}
            courseId={courseId}
            question={question}
            examId={examId}
            examItemId={examItemId}
            initialSheet={modalState.sheet}
            initialAnnotateMedia={modalState.annotateMedia}
            textAnswer={textAnswer}
            currentAnswer={currentAnswer}
            onSelectObjectiveAnswer={onSelectObjectiveAnswer}
            extraPhotoDataUrl={preservedExtraPhoto}
            timerText={timerText}
            questionNumberLabel={questionNumberLabel}
            questionIndex={questionIndex}
            totalQuestions={totalQuestions}
            allowFormalAnswer={!isObjective && !disabled}
            studyContext={studyContext}
            onPrevQuestion={onPrevQuestion}
            onNextQuestion={onNextQuestion}
            onApplyFormalImages={(imgs) => {
              applyMergedImages(imgs);
            }}
            onSubmitDirectly={
              onSubmitDirectly
                ? async (imgs) => {
                    const encoded = applyMergedImages(imgs);
                    await onSubmitDirectly(encoded);
                  }
                : undefined
            }
            onClose={() => setModalState((prev) => ({ ...prev, open: false }))}
          />
        </Suspense>
      )}
    </div>
  );
};

/**
 * Post-grading side-by-side submitted handwriting gallery (supports multi-page images cleanly).
 */
export const SubmittedHandwritingGallery: React.FC<{
  encodedImages?: string | null;
  title?: string;
}> = ({ encodedImages, title = '手写 / 拍照答卷' }) => {
  const images = decodeAnswerImagesPayload(encodedImages);
  const [zoomSrc, setZoomSrc] = useState<string | null>(null);
  if (images.length === 0) return null;
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 space-y-2">
      <div className="text-xs font-bold text-slate-700">
        {title}（{images.length} 页）
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
        {images.map((src, idx) => (
          <button
            key={idx}
            type="button"
            onClick={() => setZoomSrc(src)}
            className="rounded-lg border border-slate-200 bg-white overflow-hidden hover:border-indigo-400 transition text-left"
          >
            <img src={src} alt={`提交答卷 P${idx + 1}`} className="h-32 w-full object-contain" />
            <div className="px-2 py-1 text-[10px] font-semibold text-slate-500 bg-slate-50">P{idx + 1}</div>
          </button>
        ))}
      </div>
      {zoomSrc && (
        <div
          onClick={() => setZoomSrc(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4"
        >
          <img src={zoomSrc} alt="放大查看" className="max-h-[90vh] max-w-[92vw] rounded-xl bg-white shadow-2xl" />
        </div>
      )}
    </div>
  );
};
