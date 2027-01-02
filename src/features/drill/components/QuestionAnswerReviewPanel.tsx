import React, { useState } from 'react';
import {
  AlertCircle,
  BookMarked,
  BookmarkPlus,
  Check,
  CheckCircle2,
  Eye,
  KeyRound,
  Loader2,
  MessageSquareText,
  NotebookPen,
  RefreshCw,
  Scale,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { GradeResult, Question } from '../../../shared/types';
import { RichContent } from '../../../components/RichContent';
import { ReferenceDiagram } from '../../../components/AnswerMedia';
import { QuestionMedia } from '../../../shared/components/QuestionMedia';
import { QuestionVerifyBar } from '../../../components/QuestionVerifyBar';
import { MaterialSubScoresView } from '../../../components/MaterialAnalysisSection';
import { emitPersonalNoteChanged, personalNotesApi } from '../../notes';
import { drillApi } from '../api';
import { GradeAppealModal } from '../../exam/components/GradeAppealModal';

export interface QuestionAnswerReviewPanelProps {
  mode: 'normal' | 'skim';
  /** Compact embedded mode for narrow split-screen panes (e.g., Handwriting Workbench left pane) */
  compact?: boolean;
  question: Question;
  gradeResult?: GradeResult | null;
  /** Optional user answer string so compact objective summaries can display "我的答案 / 正确答案 / 得分" cleanly in one row */
  userAnswer?: string;
  defaultMaxScore?: number;
  manualScoreDraft?: number;
  onManualScoreChange?: (score: number) => void;
  onSaveManualGrade?: () => Promise<void> | void;
  onRetryAiGrade?: () => Promise<void> | void;
  grading?: boolean;
  isAdmin?: boolean;
  hasExternalTiku?: boolean;
  onQuestionUpdated: (updated: Question) => void;
  onOpenAiTutor: () => void;
  onOpenNotes?: () => void;
  onGenerateVariant?: () => void;
  creatingVariant?: boolean;
  formatAttemptTime?: (iso?: string) => string;
  onAppealRevisionApplied?: (updated: { earnedScore: number; isCorrect: boolean }) => void;
}

export const QuestionAnswerReviewPanel: React.FC<QuestionAnswerReviewPanelProps> = ({
  mode,
  compact = false,
  question,
  gradeResult,
  userAnswer,
  defaultMaxScore = 10,
  manualScoreDraft,
  onManualScoreChange,
  onSaveManualGrade,
  onRetryAiGrade,
  grading = false,
  isAdmin = false,
  hasExternalTiku,
  onQuestionUpdated,
  onOpenAiTutor,
  onOpenNotes,
  onGenerateVariant,
  creatingVariant = false,
  formatAttemptTime,
  onAppealRevisionApplied,
}) => {
  const isSkim = mode === 'skim';
  const [savingExplanationToNote, setSavingExplanationToNote] = useState(false);
  const [savedExplanationOk, setSavedExplanationOk] = useState(false);
  const [appealOpen, setAppealOpen] = useState(false);
  const [loadingDetailExplain, setLoadingDetailExplain] = useState(false);
  const [onDemandDetail, setOnDemandDetail] = useState('');
  const standardAnswer = question.answer || gradeResult?.standardAnswer || '（本题暂未录入标准答案）';
  const explanation = onDemandDetail || question.explanation || gradeResult?.explanation || '';

  const handleGenerateOnDemandDetail = async () => {
    if (loadingDetailExplain) return;
    setLoadingDetailExplain(true);
    try {
      const res = await drillApi.explainGrade(question.id, {
        examItemId: gradeResult?.examItemId,
        userAnswer,
        earnedScore: gradeResult?.earnedScore,
        maxScore: gradeResult?.maxScore ?? defaultMaxScore,
      });
      setOnDemandDetail(res.explanationMarkdown);
    } catch {
      // non-fatal
    } finally {
      setLoadingDetailExplain(false);
    }
  };

  const handleSaveExplanationToNote = async () => {
    if (savingExplanationToNote) return;
    setSavingExplanationToNote(true);
    try {
      const res = await personalNotesApi.getByTarget({
        targetType: 'question',
        targetId: question.id,
        courseId: question.courseId,
        createIfMissing: true,
      });
      const note = res.note;
      if (!note) return;
      const snippet = `**标准答案：**\n${standardAnswer}${explanation ? `\n\n**详细解析：**\n${explanation}` : ''}`;
      const alreadyHas = note.contentBlocks.some(
        (b) => b.type === 'ai_quote' && b.markdown.includes(standardAnswer.slice(0, 24))
      );
      if (!alreadyHas) {
        const saved = await personalNotesApi.save(note.id, {
          contentBlocks: [
            ...note.contentBlocks,
            {
              id: `blk_${Date.now().toString(36)}`,
              type: 'ai_quote',
              sourceLabel: '标准答案与解析',
              markdown: snippet,
            },
          ],
          force: true,
        });
        emitPersonalNoteChanged({ userId: saved.note.userId, note: saved.note, reason: 'ai_append' });
      }
      setSavedExplanationOk(true);
      window.setTimeout(() => setSavedExplanationOk(false), 2600);
    } catch {
      // non-fatal
    } finally {
      setSavingExplanationToNote(false);
    }
  };
  const kps =
    (gradeResult?.knowledgePoints && gradeResult.knowledgePoints.length > 0
      ? gradeResult.knowledgePoints
      : question.knowledgePoints) || [];

  const containerCls = isSkim
    ? 'border-indigo-200 bg-indigo-50/40 dark:border-indigo-900/60 dark:bg-indigo-950/30'
    : gradeResult?.gradingStatus === 'pending_grade'
      ? 'border-orange-300 bg-orange-50/70 dark:border-orange-900/60 dark:bg-orange-950/30'
      : gradeResult?.isCorrect
        ? 'border-emerald-200 bg-emerald-50/60 dark:border-emerald-900/60 dark:bg-emerald-950/30'
        : 'border-rose-200 bg-rose-50/60 dark:border-rose-900/60 dark:bg-rose-950/30';

  const effectiveMax = gradeResult?.maxScore ?? defaultMaxScore;
  const draftScore = manualScoreDraft ?? Math.round(effectiveMax * 0.75 * 2) / 2;

  const isSimpleObjective = ['single_choice', 'multiple_choice', 'true_false'].includes(question.type);
  const rawAiFeedback = (gradeResult?.aiFeedbackMarkdown || '').trim();
  // Detect deterministic boilerplate objective messages (e.g. "回答有误。你的答案是 A，标准答案是 C。") so we don't repeat them 3 times!
  const isBoilerplateObjectiveFeedback =
    isSimpleObjective &&
    rawAiFeedback.length > 0 &&
    rawAiFeedback.length <= 80 &&
    /回答(正确|有误|错误)|标准答案|你的答案/.test(rawAiFeedback);
  const isBoilerplateObjectiveRubric =
    isSimpleObjective &&
    Boolean(gradeResult?.rubricBreakdown?.length) &&
    gradeResult!.rubricBreakdown.length === 1 &&
    /标准答案|误选|回答正确/.test(`${gradeResult!.rubricBreakdown[0].point} ${gradeResult!.rubricBreakdown[0].comment}`);
  const useCompactObjectiveLayout = !isSkim && isSimpleObjective && Boolean(gradeResult);

  return (
    <div
      data-testid={isSkim ? 'skim-answer-review-panel' : 'normal-answer-review-panel'}
      className={`rounded-xl border ${compact ? 'p-3 space-y-2.5' : 'p-5 space-y-4'} ${
        useCompactObjectiveLayout && compact
          ? 'border-[#E5E7EB] dark:border-slate-700 bg-[#F9FAFB] dark:bg-slate-900/70'
          : containerCls
      }`}
    >
      {/* Header: Neutral in Skim Mode, Single-Row Calm Summary for Objective Questions, Full Status for Subjective */}
      {isSkim ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Eye className="h-4 w-4 text-[#5546F5] shrink-0" />
            <span className="font-bold text-sm text-slate-800 dark:text-slate-100">答案与解析</span>
          </div>
          <span className="rounded-full bg-white border border-slate-200 px-2.5 py-0.5 text-[11px] font-medium text-slate-600 whitespace-nowrap">
            看刷不计分
          </span>
        </div>
      ) : useCompactObjectiveLayout ? (
        gradeResult && (
          <div
            data-testid="compact-objective-result-bar"
            className="flex flex-wrap items-center justify-between gap-2 text-xs"
          >
            <div className="flex flex-wrap items-center gap-2.5">
              {gradeResult.isCorrect ? (
                <span className="inline-flex items-center gap-1 font-bold text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" /> 回答正确
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 font-bold text-rose-600 dark:text-rose-400">
                  <XCircle className="h-4 w-4 text-rose-500 shrink-0" /> 回答错误
                </span>
              )}
              {userAnswer !== undefined && (
                <span className="text-[#64748B] dark:text-slate-300">
                  我的答案 <strong className="text-[#1F2937] dark:text-white">{userAnswer || '未选'}</strong>
                </span>
              )}
              <span className="text-[#64748B] dark:text-slate-300">
                正确答案 <strong className="text-emerald-700 dark:text-emerald-400">{standardAnswer}</strong>
              </span>
            </div>
            {gradeResult.earnedScore !== null && (
              <span className="rounded-md bg-white dark:bg-slate-800 border border-[#E5E7EB] dark:border-slate-700 px-2 py-0.5 font-mono text-xs font-bold text-[#1F2937] dark:text-slate-100 tabular-nums">
                {gradeResult.earnedScore}/{effectiveMax}
              </span>
            )}
          </div>
        )
      ) : (
        gradeResult && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {gradeResult.gradingStatus === 'pending_grade' ? (
                <span className="font-bold text-sm text-orange-800">
                  ⏳ 待批改（未判 0 分，可自评或重试）
                </span>
              ) : gradeResult.isCorrect ? (
                <>
                  <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0" />
                  <span className="font-bold text-sm text-emerald-800">回答正确</span>
                </>
              ) : (
                <>
                  <XCircle className="h-5 w-5 text-rose-600 shrink-0" />
                  <span className="font-bold text-sm text-rose-800">存在失分（已收错题本）</span>
                </>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {gradeResult.gradingBasis?.methodLabel && (
                <span
                  data-testid="drill-grading-tier-badge"
                  className="rounded-full bg-white border border-slate-200 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600"
                >
                  {gradeResult.gradingBasis.methodLabel}
                  {gradeResult.gradingDurationMs !== undefined
                    ? ` · ${gradeResult.gradingDurationMs < 1000 ? `${gradeResult.gradingDurationMs}ms` : `${(gradeResult.gradingDurationMs / 1000).toFixed(1)}s`}`
                    : ''}
                </span>
              )}
              {gradeResult.attemptedAt && formatAttemptTime && (
                <span className="text-[11px] text-slate-500">提交时间：{formatAttemptTime(gradeResult.attemptedAt)}</span>
              )}
              {gradeResult.earnedScore !== null && (
                <span className="rounded-lg bg-white px-3 py-1 text-sm font-bold text-slate-900 shadow-2xs">
                  得分：{gradeResult.earnedScore} / {effectiveMax}
                </span>
              )}
            </div>
          </div>
        )
      )}

      {/* Normal Mode Only: Manual Self-Grade Bar */}
      {!isSkim &&
        gradeResult &&
        onManualScoreChange &&
        onSaveManualGrade &&
        (gradeResult.gradingStatus === 'pending_grade' ||
          !['single_choice', 'multiple_choice', 'true_false'].includes(question.type)) && (
          <div className="rounded-xl bg-white border border-amber-200 p-3.5 flex flex-wrap items-center gap-2 text-xs">
            <span className="font-bold text-slate-700">
              {gradeResult.gradingStatus === 'pending_grade' ? '人工自评得分' : '手动修正自评'}（满分 {effectiveMax} 分）：
            </span>
            <input
              type="number"
              min={0}
              max={effectiveMax}
              step={0.5}
              value={draftScore}
              onChange={(e) => onManualScoreChange(Number(e.target.value))}
              className="w-20 rounded-lg border border-slate-300 px-2 py-1 font-bold"
            />
            <span className="text-slate-400">/ {effectiveMax} 分</span>
            <button
              type="button"
              onClick={() => void onSaveManualGrade()}
              className="rounded-lg bg-indigo-600 px-3 py-1 font-bold text-white hover:bg-indigo-700"
            >
              保存自评
            </button>
            {gradeResult.gradingStatus === 'pending_grade' && onRetryAiGrade && (
              <button
                type="button"
                onClick={() => void onRetryAiGrade()}
                disabled={grading}
                className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-1 font-bold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
              >
                重新 AI 批改
              </button>
            )}
          </div>
        )}

      {/* Material Analysis Sub-Questions Reference Answers (both Normal & Skim!) */}
      {question.type === 'material_analysis' && (question.subQuestions?.length || 0) > 0 && (
        <MaterialSubScoresView
          subQuestions={question.subQuestions!}
          subScores={isSkim ? undefined : gradeResult?.subScores}
          showReferenceAnswers={true}
        />
      )}

      {/* Normal Mode Only: Stage-1 Handwriting Recognition Transcript + Deduction Reason Breakdown */}
      {!isSkim && gradeResult?.recognizedAnswerMarkdown && (
        <div
          data-testid="handwriting-recognized-box"
          className="rounded-xl bg-slate-50 dark:bg-slate-900/70 p-3.5 border border-slate-200 dark:border-slate-700 space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-bold text-slate-700 dark:text-slate-200">AI 识别出的手写内容</span>
            <div className="flex items-center gap-1.5">
              {gradeResult.recognitionLegibility && (
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    gradeResult.recognitionLegibility === 'clear'
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      : gradeResult.recognitionLegibility === 'partial'
                        ? 'bg-amber-50 text-amber-700 border border-amber-200'
                        : 'bg-rose-50 text-rose-700 border border-rose-200'
                  }`}
                >
                  {gradeResult.recognitionLegibility === 'clear'
                    ? '字迹清晰'
                    : gradeResult.recognitionLegibility === 'partial'
                      ? '局部存疑'
                      : gradeResult.recognitionLegibility === 'blank'
                        ? '空白答题纸'
                        : '模糊难辨'}
                </span>
              )}
              {gradeResult.gradingMeta && (
                <span className="text-[10px] text-slate-400 font-mono">
                  {gradeResult.gradingMeta.model} · {(gradeResult.gradingMeta.durationMs / 1000).toFixed(1)}s
                </span>
              )}
            </div>
          </div>
          <RichContent content={gradeResult.recognizedAnswerMarkdown} className={compact ? 'text-xs' : 'text-sm'} />
          {gradeResult.recognitionWarnings && gradeResult.recognitionWarnings.length > 0 && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1.5 text-[11px] text-amber-800">
              识别提示：{gradeResult.recognitionWarnings.join('；')}
            </div>
          )}
        </div>
      )}

      {/* Normal Mode Only: Substantive AI Scoring Feedback (suppress redundant boilerplate on simple objective questions!) */}
      {!isSkim && rawAiFeedback && !isBoilerplateObjectiveFeedback && (
        <div className="rounded-xl bg-white dark:bg-slate-900/90 p-3.5 border border-[#E5E7EB] dark:border-slate-700 space-y-2">
          <div className="text-xs font-bold text-[#64748B]">AI 评分点评</div>
          <RichContent content={rawAiFeedback} className={compact ? 'text-xs' : 'text-sm'} />
          {gradeResult?.deductionReasons && gradeResult.deductionReasons.length > 0 && (
            <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-1">
              <div className="text-[11px] font-bold text-rose-700 dark:text-rose-400">扣分原因分类</div>
              {gradeResult.deductionReasons.map((d, i) => (
                <div key={i} className="flex items-start gap-2 text-xs text-slate-700 dark:text-slate-300">
                  <span className="shrink-0 rounded bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                    {d.errorType === 'calculation_error'
                      ? '计算失误'
                      : d.errorType === 'conceptual_error'
                        ? '概念错误'
                        : d.errorType === 'missing_point'
                          ? '遗漏要点'
                          : d.errorType === 'recognition_uncertain'
                            ? '识别存疑'
                            : '其他扣分'}
                    {d.deducted > 0 ? ` -${d.deducted}` : ''}
                  </span>
                  <span>
                    <strong>{d.point}：</strong>
                    {d.reason}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {!isSkim && gradeResult && gradeResult.rubricBreakdown.length > 0 && !isBoilerplateObjectiveRubric && (
        <div className="rounded-xl bg-white dark:bg-slate-900/90 p-3.5 border border-[#E5E7EB] dark:border-slate-700">
          <div className="text-xs font-bold text-[#64748B] mb-2">采分点拆解</div>
          <div className="space-y-1.5">
            {gradeResult.rubricBreakdown.map((rb, idx) => (
              <div
                key={idx}
                className="flex items-start justify-between gap-3 text-xs border-b border-slate-100 dark:border-slate-800 last:border-0 pb-1.5 last:pb-0"
              >
                <div>
                  <div className="font-medium text-slate-800 dark:text-slate-100">{rb.point}</div>
                  <div className="text-slate-500">{rb.comment}</div>
                </div>
                <span className="shrink-0 font-bold text-[#5546F5] dark:text-indigo-400">
                  {rb.earned} / {rb.max} 分
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Unified Standard Answer + UML/Mermaid Reference Diagram + Detailed Explanation */}
      <div className={`rounded-xl bg-white dark:bg-slate-900/90 ${compact ? 'p-3 space-y-2' : 'p-4 space-y-2.5'} border border-[#E5E7EB] dark:border-slate-700`}>
        {!useCompactObjectiveLayout && (
          <>
            <div className="text-xs font-bold text-emerald-700 dark:text-emerald-400">标准答案</div>
            <RichContent content={standardAnswer} className={compact ? 'text-xs' : 'text-sm'} />
          </>
        )}
        <QuestionMedia media={question.media} role="reference_answer" />
        <ReferenceDiagram key={question.id} question={question} />

        {question.conciseAnswer && (
          <div className="rounded-lg bg-emerald-50/70 border border-emerald-200/70 p-2.5 space-y-1">
            <div className="text-[11px] font-bold text-emerald-800">考场精简背诵版</div>
            <RichContent content={question.conciseAnswer} className="text-xs text-slate-800" />
          </div>
        )}

        {explanation ? (
          <>
            <div className={`text-xs font-bold text-[#64748B] ${useCompactObjectiveLayout ? '' : 'pt-1.5'}`}>
              {useCompactObjectiveLayout ? '答案解析' : '详细解析与完整过程'}
            </div>
            <RichContent content={explanation} className={compact ? 'text-xs' : 'text-sm'} />
            <QuestionMedia media={question.media} role="explanation" />
          </>
        ) : (
          useCompactObjectiveLayout && (
            <div className="text-xs text-[#64748B]">暂无详细解析，可点击下方「问 AI」获取讲解。</div>
          )
        )}

        {/* Rubric points for Skim Mode (or when Normal mode didn't return breakdown) */}
        {(isSkim || !gradeResult?.rubricBreakdown?.length) && question.rubric && question.rubric.length > 0 && (
          <div className="pt-2 border-t border-slate-100 space-y-1.5">
            <div className="text-xs font-bold text-indigo-700">采分点与评分标准</div>
            <ul className="list-disc pl-4 space-y-1 text-xs text-slate-700">
              {question.rubric.map((pt, i) => (
                <li key={i}>
                  <RichContent content={pt} className="inline text-xs" />
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Keywords & Memory Tip (especially useful for 习思想 / UML 简答) */}
        {((question.keywords && question.keywords.length > 0) || question.memoryTip) && (
          <div className="pt-2 border-t border-slate-100 space-y-1.5">
            {question.keywords && question.keywords.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-violet-700">
                  <KeyRound className="h-3 w-3" /> 核心关键词：
                </span>
                {question.keywords.map((kw, i) => (
                  <span key={i} className="rounded-md bg-violet-50 border border-violet-200 px-2 py-0.5 text-[11px] font-medium text-violet-800">
                    {kw}
                  </span>
                ))}
              </div>
            )}
            {question.memoryTip && (
              <div className="flex items-start gap-1.5 text-xs text-amber-800 bg-amber-50/70 border border-amber-200/70 rounded-lg px-3 py-2">
                <Sparkles className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-600" />
                <span>
                  <strong>记忆提示：</strong>
                  {question.memoryTip}
                </span>
              </div>
            )}
          </div>
        )}

        {question.commonMistake && (
          <div className="flex items-start gap-1.5 text-xs text-rose-800 bg-rose-50/70 border border-rose-200/70 rounded-lg px-3 py-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-rose-600" />
            <span>
              <strong>易错原因：</strong>
              {question.commonMistake}
            </span>
          </div>
        )}
      </div>

      {/* Unified Verify Bar + AI Tutor + Variant + Personal Notes */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className={compact ? 'w-full' : 'flex-1 min-w-[260px]'}>
          <QuestionVerifyBar
            question={question}
            isAdmin={isAdmin}
            hasExternalTiku={hasExternalTiku}
            onQuestionUpdated={onQuestionUpdated}
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {!isSkim && gradeResult && (
            <button
              type="button"
              data-testid="drill-grade-appeal-btn"
              onClick={() => setAppealOpen(true)}
              className={`inline-flex items-center gap-1 rounded-xl border border-amber-300 bg-amber-50 ${
                compact ? 'px-2.5 py-1.5' : 'px-3 py-2'
              } text-xs font-bold text-amber-800 hover:bg-amber-100 whitespace-nowrap shrink-0`}
              title="对本题参考答案或评分有异议？发起独立 AI 盲审"
            >
              <Scale className="h-3.5 w-3.5" /> 对评分有异议
            </button>
          )}
          {onGenerateVariant && (
            <button
              type="button"
              onClick={onGenerateVariant}
              disabled={creatingVariant}
              className={`inline-flex items-center gap-1 rounded-xl border border-violet-200 bg-violet-50 ${
                compact ? 'px-2.5 py-1.5' : 'px-3 py-2'
              } text-xs font-semibold text-violet-700 hover:bg-violet-100 disabled:opacity-50 whitespace-nowrap shrink-0`}
            >
              {creatingVariant ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              同类变式
            </button>
          )}
          <button
            type="button"
            data-testid="review-save-to-note-btn"
            disabled={savingExplanationToNote}
            onClick={() => void handleSaveExplanationToNote()}
            className={`inline-flex items-center gap-1 rounded-xl border border-emerald-200 bg-emerald-50 ${
              compact ? 'px-2.5 py-1.5' : 'px-3 py-2'
            } text-xs font-semibold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50 whitespace-nowrap shrink-0`}
            title="将标准答案与解析一键存入本题个人笔记"
          >
            {savingExplanationToNote ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : savedExplanationOk ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <BookmarkPlus className="h-3.5 w-3.5" />
            )}
            {savedExplanationOk ? '已存笔记' : '存解析到笔记'}
          </button>
          {onOpenNotes && (
            <button
              type="button"
              onClick={onOpenNotes}
              className={`inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white ${
                compact ? 'px-2.5 py-1.5' : 'px-3 py-2'
              } text-xs font-semibold text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0`}
            >
              <NotebookPen className="h-3.5 w-3.5 text-indigo-600" /> 笔记
            </button>
          )}
          <button
            type="button"
            data-testid={compact ? 'hw-ask-ai-tutor-btn' : 'review-ask-ai-tutor-btn'}
            onClick={onOpenAiTutor}
            className={`inline-flex items-center gap-1 rounded-xl bg-indigo-600 ${
              compact ? 'px-2.5 py-1.5' : 'px-3.5 py-2'
            } text-xs font-bold text-white hover:bg-indigo-700 shadow-xs whitespace-nowrap shrink-0`}
            title="唤起全局 AI 私人老师精讲本题"
          >
            <MessageSquareText className="h-3.5 w-3.5" /> {compact ? 'AI 追问' : '问私人老师 / 追问解析'}
          </button>
        </div>
      </div>

      {/* Knowledge Points Review */}
      <div className={`rounded-xl bg-indigo-50/90 dark:bg-indigo-950/40 ${compact ? 'p-3' : 'p-4'} border border-indigo-200/70 dark:border-indigo-900/60 space-y-1.5`}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-bold text-indigo-800">
            <BookMarked className="h-3.5 w-3.5" /> 知识点解析回顾
          </div>
          {question.textbookRef && <span className="text-[11px] text-indigo-600">出处：{question.textbookRef}</span>}
        </div>
        {kps.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pb-1">
            {kps.map((kp) => (
              <span key={kp} className="rounded bg-white px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                #{kp}
              </span>
            ))}
          </div>
        )}
        {gradeResult?.knowledgeReviewMarkdown || onDemandDetail ? (
          <RichContent content={onDemandDetail || gradeResult?.knowledgeReviewMarkdown || ''} className="text-xs" />
        ) : !isSkim && gradeResult?.canGenerateDetail ? (
          <div className="pt-1">
            <button
              type="button"
              onClick={() => void handleGenerateOnDemandDetail()}
              disabled={loadingDetailExplain}
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
            >
              {loadingDetailExplain ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              按需生成详细讲解与避坑指南
            </button>
          </div>
        ) : question.sourceBasis ? (
          <div className="text-xs text-indigo-900/80">来源依据：{question.sourceBasis}</div>
        ) : null}
      </div>

      {appealOpen && gradeResult && (
        <GradeAppealModal
          open={appealOpen}
          onClose={() => setAppealOpen(false)}
          questionId={question.id}
          questionLabel="当前练习题"
          examId={gradeResult.examId || null}
          examItemId={gradeResult.examItemId || null}
          currentScore={gradeResult.earnedScore}
          originalScore={gradeResult.earnedScore}
          maxScore={effectiveMax}
          isObjective={isSimpleObjective}
          onRevisionApplied={({ appeal }) => {
            if (appeal.suggestedScore !== null && onAppealRevisionApplied) {
              const threshold = Math.round(effectiveMax * 0.6 * 2) / 2;
              onAppealRevisionApplied({
                earnedScore: appeal.suggestedScore,
                isCorrect: appeal.suggestedScore >= threshold,
              });
            }
          }}
        />
      )}
    </div>
  );
};
