import React, { useState } from 'react';
import {
  ArrowRight,
  BookmarkCheck,
  BookmarkPlus,
  Check,
  CheckCircle2,
  Eye,
  Flag,
  Image as ImageIcon,
  Lightbulb,
  Loader2,
  MessageSquareText,
  MoreHorizontal,
  NotebookPen,
  Send,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import {
  QUESTION_TYPE_META,
  type GradeResult,
  type Question,
  type SkimHintLevel,
} from '../../../shared/types';
import type { QuestionHintBundle } from '../../drill/useSkimMode';
import { QuestionAnswerReviewPanel } from '../../drill/components/QuestionAnswerReviewPanel';
import { RichContent } from '../../../components/RichContent';
import { QuestionMedia } from '../../../shared/components/QuestionMedia';
import { StructuredTableRenderer } from '../../../shared/components/StructuredTableRenderer';

export type WorkbenchStudyMode =
  | 'drill'
  | 'skim'
  | 'specialty'
  | 'mistakes'
  | 'formal_exam'
  | 'exam_review';

export interface WorkbenchSkimContext {
  stage: 0 | 1 | 2 | 3;
  hintBundle: QuestionHintBundle;
  loadingHintLevel: SkimHintLevel | null;
  hintError?: string;
  isImportant?: boolean;
  onRequestHint: (level: SkimHintLevel) => void;
  onRevealAnswer: () => void;
  onHasIdeaNext: () => void;
  onToggleImportant: () => void;
}

export interface WorkbenchStudyContext {
  studyMode: WorkbenchStudyMode;
  instantJudge?: boolean;
  gradeResult?: GradeResult | null;
  grading?: boolean;
  isBookmarked?: boolean;
  isAdmin?: boolean;
  hasExternalTiku?: boolean;
  creatingVariant?: boolean;
  onSubmitObjective?: () => Promise<void> | void;
  onToggleBookmark?: () => void;
  onOpenAiTutor?: () => void;
  onOpenNotes?: () => void;
  onGenerateVariant?: () => void;
  onQuestionUpdated?: (updated: Question) => void;
  onReportIssue?: () => void;
  skim?: WorkbenchSkimContext;
}

interface WorkbenchQuestionPaneProps {
  question: Question;
  questionNumberLabel?: string;
  currentAnswer: string;
  allowFormalAnswer: boolean;
  studyContext?: WorkbenchStudyContext;
  onSelectObjectiveAnswer?: (nextAnswer: string) => void;
  onAnnotateMedia?: (media: { id: string; url: string; caption?: string }) => void;
  onAddSubQuestionPage?: (label: string, subQuestionId: string) => void;
}

function extractOptionLetters(raw?: string | null): Set<string> {
  const s = String(raw || '').trim().toUpperCase();
  const matches = s.match(/[A-F]/g);
  return new Set(matches || []);
}

function normalizeTrueFalse(raw?: string | null): '正确' | '错误' | '' {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return '';
  if (['正确', '对', 'TRUE', 'T', 'YES', '√', '1'].includes(s)) return '正确';
  if (['错误', '错', 'FALSE', 'F', 'NO', '×', '✕', '0'].includes(s)) return '错误';
  return '';
}

export const WorkbenchQuestionPane: React.FC<WorkbenchQuestionPaneProps> = ({
  question,
  questionNumberLabel,
  currentAnswer,
  allowFormalAnswer,
  studyContext,
  onSelectObjectiveAnswer,
  onAnnotateMedia,
  onAddSubQuestionPage,
}) => {
  const [moreOpen, setMoreOpen] = useState(false);

  const studyMode = studyContext?.studyMode ?? 'drill';
  const isFormalExam = studyMode === 'formal_exam';
  const isSkim = studyMode === 'skim';
  const gradeResult = isFormalExam ? null : studyContext?.gradeResult ?? null;
  const grading = Boolean(studyContext?.grading);
  const instantJudge = studyContext?.instantJudge ?? true;
  const isObjective = ['single_choice', 'multiple_choice', 'true_false'].includes(question.type);

  const skim = studyContext?.skim;
  const skimAnswerVisible = isSkim && Boolean(skim && skim.stage >= 3);
  const revealFeedback = !isFormalExam && (Boolean(gradeResult) || skimAnswerVisible);

  const stdAnswerRaw = question.answer || gradeResult?.standardAnswer || '';
  const stdLetters = extractOptionLetters(stdAnswerRaw);
  const stdSingleLetter = Array.from(stdLetters)[0] || '';
  const stdTf = normalizeTrueFalse(stdAnswerRaw);
  const pickedMultiLetters = extractOptionLetters(currentAnswer);

  const handleToggleObjectiveOption = (val: string) => {
    if (!onSelectObjectiveAnswer || isSkim) return;
    if (question.type === 'multiple_choice') {
      const cur = new Set((currentAnswer || '').split('').filter(Boolean));
      if (cur.has(val)) cur.delete(val);
      else cur.add(val);
      onSelectObjectiveAnswer(Array.from(cur).sort().join(''));
    } else {
      onSelectObjectiveAnswer(val);
    }
  };

  // Determine whether an explicit Submit button is needed for objective questions
  const showManualObjectiveSubmit =
    !isFormalExam &&
    !isSkim &&
    isObjective &&
    Boolean(studyContext?.onSubmitObjective) &&
    (question.type === 'multiple_choice' || !instantJudge || studyMode === 'specialty' || studyMode === 'mistakes');

  const difficultyLabel =
    question.difficulty === 'hard' ? '难题' : question.difficulty === 'easy' ? '基础' : '中等';

  return (
    <div
      data-qid={question.id}
      data-testid="hw-question-pane-content"
      data-handwriting-allow-select="true"
      className="ec-hw-allow-select space-y-3 text-sm text-slate-800 dark:text-slate-100"
    >
      {/* Compact Anti-Wrap Question Header (calm low-saturation pills & transparent icons) */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          {questionNumberLabel && (
            <span className="rounded-md bg-[#EEF0FF] dark:bg-indigo-500/20 px-2 py-0.5 text-xs font-bold text-[#5546F5] dark:text-indigo-300 whitespace-nowrap shrink-0">
              {questionNumberLabel}
            </span>
          )}
          <span className="rounded-md bg-[#F3F4F6] dark:bg-slate-800 px-2 py-0.5 text-[11px] font-medium text-[#64748B] dark:text-slate-300 whitespace-nowrap shrink-0">
            {QUESTION_TYPE_META[question.type]?.label || question.type} · {difficultyLabel}
          </span>
          {isFormalExam && isObjective && currentAnswer && (
            <span className="rounded-md bg-emerald-50 dark:bg-emerald-950/50 px-2 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300 whitespace-nowrap shrink-0">
              已选 {currentAnswer}
            </span>
          )}
        </div>

        {/* Right Quick Actions: Lightweight Transparent Icons */}
        {!isFormalExam && (
          <div className="relative flex items-center gap-0.5 shrink-0">
            {studyContext?.onToggleBookmark && (
              <button
                type="button"
                data-testid="hw-bookmark-btn"
                aria-label={studyContext.isBookmarked ? '取消收藏' : '收藏题目'}
                title={studyContext.isBookmarked ? '取消收藏' : '收藏题目'}
                onClick={studyContext.onToggleBookmark}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition ${
                  studyContext.isBookmarked
                    ? 'bg-amber-50 dark:bg-amber-500/20 text-amber-500'
                    : 'text-[#64748B] hover:bg-[#F3F4F6] hover:text-amber-500 dark:text-slate-400 dark:hover:bg-slate-800'
                }`}
              >
                <Star className={`h-3.5 w-3.5 ${studyContext.isBookmarked ? 'fill-amber-400' : ''}`} />
              </button>
            )}

            {(studyContext?.onOpenNotes || studyContext?.onReportIssue || studyContext?.onOpenAiTutor) && (
              <>
                <button
                  type="button"
                  data-testid="hw-q-more-btn"
                  aria-label="题目更多操作"
                  onClick={() => setMoreOpen((v) => !v)}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[#64748B] hover:bg-[#F3F4F6] hover:text-[#1F2937] dark:text-slate-400 dark:hover:bg-slate-800 transition"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>
                {moreOpen && (
                  <>
                    <div className="fixed inset-0 z-30" onClick={() => setMoreOpen(false)} />
                    <div className="absolute right-0 top-8 z-40 w-36 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-1 shadow-xl text-xs">
                      {studyContext?.onOpenAiTutor && (
                        <button
                          type="button"
                          onClick={() => {
                            setMoreOpen(false);
                            studyContext.onOpenAiTutor?.();
                          }}
                          className="w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-medium text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 whitespace-nowrap"
                        >
                          <MessageSquareText className="h-3.5 w-3.5 shrink-0" /> AI 追问
                        </button>
                      )}
                      {studyContext?.onOpenNotes && (
                        <button
                          type="button"
                          onClick={() => {
                            setMoreOpen(false);
                            studyContext.onOpenNotes?.();
                          }}
                          className="w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                        >
                          <NotebookPen className="h-3.5 w-3.5 shrink-0" /> 个人笔记
                        </button>
                      )}
                      {studyContext?.onReportIssue && (
                        <button
                          type="button"
                          onClick={() => {
                            setMoreOpen(false);
                            studyContext.onReportIssue?.();
                          }}
                          className="w-full flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/50 whitespace-nowrap"
                        >
                          <Flag className="h-3.5 w-3.5 shrink-0" /> 纠错 / 报错
                        </button>
                      )}
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Stem */}
      <div className="text-[15px] leading-[1.65]">
        <RichContent content={question.stem} />
        <StructuredTableRenderer tables={question.structuredTables} readOnly showAnswers={revealFeedback} compact />
      </div>

      {/* Question Media + Annotate on Original Diagram */}
      {question.media && question.media.length > 0 && (
        <div className="space-y-1.5">
          <QuestionMedia
            media={question.media}
            role={['shared_material', 'stem', 'sub_question']}
            hideAnswerMedia={!revealFeedback}
          />
          {allowFormalAnswer && onAnnotateMedia && (
            <div className="flex flex-wrap gap-1.5">
              {question.media
                .filter((m) => !m.role || m.role === 'stem' || m.role === 'sub_question' || m.role === 'shared_material')
                .map((m, idx) => (
                  <button
                    key={m.id}
                    type="button"
                    data-testid={`hw-annotate-media-${idx}`}
                    onClick={() => onAnnotateMedia({ id: m.id, url: m.url, caption: m.caption })}
                    className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-100 whitespace-nowrap"
                  >
                    <ImageIcon className="h-3.5 w-3.5" /> 图{idx + 1}标注
                  </button>
                ))}
            </div>
          )}
        </div>
      )}

      {/* Single Choice Options */}
      {question.type === 'single_choice' && question.options && question.options.length > 0 && (
        <div className="space-y-1.5">
          {question.options.map((opt, idx) => {
            const letter =
              opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + idx);
            const selected = !isSkim && currentAnswer === letter;
            const isRightOpt = revealFeedback && stdSingleLetter === letter;
            const isWrongPicked = Boolean(gradeResult && selected && !gradeResult.isCorrect && !isRightOpt);

            let cardCls =
              'border-slate-200 bg-slate-50/70 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800/60';
            let badgeCls = 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300';
            if (isRightOpt) {
              cardCls =
                'border-emerald-500 bg-emerald-50/90 text-emerald-950 ring-1 ring-emerald-300 dark:bg-emerald-950/50 dark:text-emerald-100';
              badgeCls = 'bg-emerald-600 text-white';
            } else if (isWrongPicked) {
              cardCls =
                'border-rose-400 bg-rose-50/90 text-rose-950 ring-1 ring-rose-300 dark:bg-rose-950/50 dark:text-rose-100';
              badgeCls = 'bg-rose-600 text-white';
            } else if (selected) {
              cardCls =
                'border-indigo-500 bg-indigo-50 text-indigo-900 font-semibold ring-1 ring-indigo-300 dark:bg-indigo-950/60 dark:text-indigo-100';
              badgeCls = 'bg-indigo-600 text-white';
            }

            return (
              <button
                key={idx}
                type="button"
                disabled={isSkim || !onSelectObjectiveAnswer}
                data-testid={`hw-opt-${letter}`}
                data-opt-state={isRightOpt ? 'correct' : isWrongPicked ? 'wrong' : selected ? 'selected' : 'idle'}
                onClick={() => handleToggleObjectiveOption(letter)}
                className={`w-full flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left text-xs transition ${cardCls} ${
                  isSkim ? 'cursor-default' : ''
                }`}
              >
                <span
                  className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${badgeCls}`}
                >
                  {letter}
                </span>
                <div className="flex-1 min-w-0 leading-relaxed">
                  <RichContent content={opt.replace(/^[A-F][.、\s]+/i, '')} />
                  <QuestionMedia media={question.media} role="option" optionKey={letter} compact />
                </div>
                {isRightOpt && <Check className="h-4 w-4 shrink-0 text-emerald-600 mt-0.5" />}
                {isWrongPicked && <X className="h-4 w-4 shrink-0 text-rose-600 mt-0.5" />}
              </button>
            );
          })}
        </div>
      )}

      {/* Multiple Choice Options */}
      {question.type === 'multiple_choice' && question.options && question.options.length > 0 && (
        <div className="space-y-1.5">
          {!isSkim && (
            <div className="text-[11px] text-slate-500">
              可多选（当前已选：{currentAnswer || '无'}）
            </div>
          )}
          {question.options.map((opt, idx) => {
            const letter =
              opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + idx);
            const selected = !isSkim && pickedMultiLetters.has(letter);
            const inStd = stdLetters.has(letter);
            const isCorrectPicked = revealFeedback && inStd && (selected || isSkim);
            const isMissed = Boolean(gradeResult && inStd && !selected);
            const isWrongPicked = Boolean(gradeResult && selected && !inStd);

            let cardCls =
              'border-slate-200 bg-slate-50/70 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800/60';
            let badgeCls = 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300';
            if (isCorrectPicked) {
              cardCls = 'border-emerald-500 bg-emerald-50/90 text-emerald-950 ring-1 ring-emerald-300';
              badgeCls = 'bg-emerald-600 text-white';
            } else if (isMissed) {
              cardCls = 'border-amber-400 bg-amber-50/90 text-amber-950 ring-1 ring-amber-300';
              badgeCls = 'bg-amber-500 text-white';
            } else if (isWrongPicked) {
              cardCls = 'border-rose-400 bg-rose-50/90 text-rose-950 ring-1 ring-rose-300';
              badgeCls = 'bg-rose-600 text-white';
            } else if (selected) {
              cardCls = 'border-violet-500 bg-violet-50 text-violet-900 font-semibold ring-1 ring-violet-300';
              badgeCls = 'bg-violet-600 text-white';
            }

            return (
              <button
                key={idx}
                type="button"
                disabled={isSkim || !onSelectObjectiveAnswer}
                data-testid={`hw-opt-${letter}`}
                data-opt-state={
                  isCorrectPicked
                    ? 'correct'
                    : isMissed
                      ? 'missed'
                      : isWrongPicked
                        ? 'wrong'
                        : selected
                          ? 'selected'
                          : 'idle'
                }
                onClick={() => handleToggleObjectiveOption(letter)}
                className={`w-full flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left text-xs transition ${cardCls}`}
              >
                <span
                  className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[11px] font-bold ${badgeCls}`}
                >
                  {letter}
                </span>
                <div className="flex-1 min-w-0 leading-relaxed">
                  <RichContent content={opt.replace(/^[A-F][.、\s]+/i, '')} />
                  <QuestionMedia media={question.media} role="option" optionKey={letter} compact />
                </div>
                {isCorrectPicked && (
                  <span className="text-[10px] font-bold text-emerald-700 whitespace-nowrap shrink-0">✓ 正确</span>
                )}
                {isMissed && (
                  <span className="text-[10px] font-bold text-amber-700 whitespace-nowrap shrink-0">漏选</span>
                )}
                {isWrongPicked && (
                  <span className="text-[10px] font-bold text-rose-700 whitespace-nowrap shrink-0">× 错选</span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* True / False Options */}
      {question.type === 'true_false' && (
        <div className="grid grid-cols-2 gap-2">
          {(['正确', '错误'] as const).map((val) => {
            const selected = !isSkim && currentAnswer === val;
            const isRightOpt = revealFeedback && stdTf === val;
            const isWrongPicked = Boolean(gradeResult && selected && !gradeResult.isCorrect && !isRightOpt);

            let cls =
              'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200';
            if (isRightOpt) {
              cls = 'border-emerald-500 bg-emerald-50 text-emerald-800 ring-1 ring-emerald-300';
            } else if (isWrongPicked) {
              cls = 'border-rose-400 bg-rose-50 text-rose-700 ring-1 ring-rose-300';
            } else if (selected) {
              cls = 'border-indigo-500 bg-indigo-50 text-indigo-700 ring-1 ring-indigo-300';
            }

            return (
              <button
                key={val}
                type="button"
                disabled={isSkim || !onSelectObjectiveAnswer}
                data-testid={`hw-opt-${val}`}
                data-opt-state={isRightOpt ? 'correct' : isWrongPicked ? 'wrong' : selected ? 'selected' : 'idle'}
                onClick={() => handleToggleObjectiveOption(val)}
                className={`rounded-xl border py-2.5 text-xs font-bold transition ${cls}`}
              >
                {val === '正确' ? '✓ 正确' : '✕ 错误'}
              </button>
            );
          })}
        </div>
      )}

      {/* Explicit Manual Submit Bar for Multi-Choice or Instant-Judge-OFF Mode */}
      {showManualObjectiveSubmit && (
        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-[11px] text-slate-500">
            {currentAnswer ? `已选：${currentAnswer}` : '请先选择答案后提交'}
          </span>
          <button
            type="button"
            data-testid="hw-submit-objective-btn"
            disabled={grading || !currentAnswer.trim()}
            onClick={() => void studyContext?.onSubmitObjective?.()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-45 whitespace-nowrap shrink-0"
          >
            {grading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
            {gradeResult ? '重新判题' : '提交判题'}
          </button>
        </div>
      )}

      {/* Grading Spinner */}
      {grading && !showManualObjectiveSubmit && (
        <div className="flex items-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs font-semibold text-indigo-700">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在判题并加载解析...
        </div>
      )}

      {/* Skim Mode Progressive Hints & Controls inside Split-Screen! */}
      {isSkim && skim && (
        <div data-testid="hw-skim-controls" className="space-y-2.5 pt-1 border-t border-slate-100 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-1.5">
            {skim.stage < 1 && (
              <button
                type="button"
                data-testid="hw-skim-hint-l1-btn"
                disabled={skim.loadingHintLevel === 1}
                onClick={() => skim.onRequestHint(1)}
                className="inline-flex items-center gap-1 rounded-xl border border-sky-300 bg-sky-50 px-2.5 py-1.5 text-xs font-bold text-sky-800 hover:bg-sky-100 whitespace-nowrap"
              >
                {skim.loadingHintLevel === 1 ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Lightbulb className="h-3.5 w-3.5" />}
                知识点提示
              </button>
            )}
            {skim.stage === 1 && (
              <button
                type="button"
                data-testid="hw-skim-hint-l2-btn"
                disabled={skim.loadingHintLevel === 2}
                onClick={() => skim.onRequestHint(2)}
                className="inline-flex items-center gap-1 rounded-xl border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs font-bold text-amber-800 hover:bg-amber-100 whitespace-nowrap"
              >
                {skim.loadingHintLevel === 2 ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                进一步提示
              </button>
            )}
            {skim.stage < 3 && (
              <button
                type="button"
                data-testid="hw-skim-reveal-btn"
                onClick={skim.onRevealAnswer}
                className="inline-flex items-center gap-1 rounded-xl border border-orange-300 bg-orange-50 px-2.5 py-1.5 text-xs font-bold text-orange-800 hover:bg-orange-100 whitespace-nowrap"
              >
                <Eye className="h-3.5 w-3.5" /> 查看答案
              </button>
            )}
            <button
              type="button"
              data-testid="hw-skim-important-btn"
              onClick={skim.onToggleImportant}
              className={`inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-xs font-bold whitespace-nowrap ${
                skim.isImportant
                  ? 'border-violet-400 bg-violet-600 text-white'
                  : 'border-violet-200 bg-violet-50 text-violet-700'
              }`}
            >
              {skim.isImportant ? <BookmarkCheck className="h-3.5 w-3.5" /> : <BookmarkPlus className="h-3.5 w-3.5" />}
              {skim.isImportant ? '已标重点' : '标重点'}
            </button>
            <button
              type="button"
              data-testid="hw-skim-idea-next-btn"
              onClick={skim.onHasIdeaNext}
              className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 whitespace-nowrap"
            >
              有思路，下一题 <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {skim.hintError && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {skim.hintError}
            </div>
          )}

          {skim.stage >= 1 && skim.hintBundle.level1 && (
            <div data-testid="hw-skim-l1-card" className="rounded-xl border border-sky-200 bg-sky-50/70 p-3 space-y-1.5 text-xs">
              <div className="font-bold text-sky-900">一级 · 知识点提示</div>
              <div className="flex flex-wrap gap-1">
                {skim.hintBundle.level1.knowledgePoints.map((kp) => (
                  <span key={kp} className="rounded bg-white border border-sky-200 px-1.5 py-0.5 text-[11px] font-semibold text-sky-800">
                    #{kp}
                  </span>
                ))}
              </div>
              {skim.hintBundle.level1.direction && (
                <div className="text-slate-700">
                  <strong>思路方向：</strong>
                  <RichContent content={skim.hintBundle.level1.direction} className="inline text-xs" />
                </div>
              )}
            </div>
          )}

          {skim.stage >= 2 && skim.hintBundle.level2 && (
            <div data-testid="hw-skim-l2-card" className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 space-y-1.5 text-xs">
              <div className="font-bold text-amber-900">二级 · 进一步突破口</div>
              {skim.hintBundle.level2.breakthrough && (
                <div className="text-slate-800">
                  <strong>突破口：</strong>
                  <RichContent content={skim.hintBundle.level2.breakthrough} className="inline text-xs" />
                </div>
              )}
              {skim.hintBundle.level2.firstStep && (
                <div className="text-slate-800">
                  <strong>第一步：</strong>
                  <RichContent content={skim.hintBundle.level2.firstStep} className="inline text-xs" />
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Split-Screen Deduplicated Compact Grading Summary + Full Explanation Review Panel */}
      {!isFormalExam && (gradeResult || skimAnswerVisible) && (
        <div data-testid="hw-split-review-section" className="pt-1">
          <QuestionAnswerReviewPanel
            mode={isSkim ? 'skim' : 'normal'}
            compact
            question={question}
            gradeResult={gradeResult}
            userAnswer={currentAnswer}
            isAdmin={studyContext?.isAdmin}
            hasExternalTiku={studyContext?.hasExternalTiku}
            creatingVariant={studyContext?.creatingVariant}
            onQuestionUpdated={(updated) => studyContext?.onQuestionUpdated?.(updated)}
            onOpenAiTutor={() => studyContext?.onOpenAiTutor?.()}
            onOpenNotes={studyContext?.onOpenNotes}
            onGenerateVariant={studyContext?.onGenerateVariant}
          />
        </div>
      )}

      {/* Formal Exam Anti-Spoiler Notice */}
      {isFormalExam && (
        <div
          data-testid="hw-formal-exam-notice"
          className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-3 py-2 text-[11px] text-slate-500 dark:text-slate-400"
        >
          正式考试进行中，答案与解析将在交卷后统一公布。
        </div>
      )}

      {/* Sub-questions for Material Analysis */}
      {question.subQuestions && question.subQuestions.length > 0 && (
        <div className="space-y-1.5 pt-2 border-t border-slate-200 dark:border-slate-800">
          {question.subQuestions.map((sq, idx) => (
            <div
              key={sq.id}
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 p-2.5 text-xs space-y-1"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold text-slate-800 dark:text-slate-100">
                  ({idx + 1}) {sq.score}分
                </span>
                {allowFormalAnswer && onAddSubQuestionPage && (
                  <button
                    type="button"
                    onClick={() => onAddSubQuestionPage(`(${idx + 1})`, sq.id)}
                    className="rounded-md border border-indigo-200 bg-white px-2 py-0.5 text-[10px] font-bold text-indigo-700 hover:bg-indigo-50 whitespace-nowrap"
                  >
                    + 新页
                  </button>
                )}
              </div>
              <RichContent content={sq.prompt} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
