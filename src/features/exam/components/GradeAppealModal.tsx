import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Scale,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import type { GradeAppealRecord, GradeAppealType } from '../../../../shared/contracts/grading';
import { RichContent } from '../../../components/RichContent';
import { examApi } from '../api';
import { drillApi } from '../../drill/api';

interface GradeAppealModalProps {
  open: boolean;
  onClose: () => void;
  questionId: string;
  questionLabel: string;
  examId?: string | null;
  examItemId?: string | null;
  currentScore: number | null;
  originalScore?: number | null;
  maxScore: number;
  isObjective: boolean;
  onRevisionApplied?: (payload: {
    appeal: GradeAppealRecord;
    examSummary: { earnedScore: number; totalScore: number; pendingCount: number; status: string };
  }) => void;
}

export const GradeAppealModal: React.FC<GradeAppealModalProps> = ({
  open,
  onClose,
  questionId,
  questionLabel,
  examId,
  examItemId,
  currentScore,
  originalScore,
  maxScore,
  isObjective,
  onRevisionApplied,
}) => {
  const [selectedMode, setSelectedMode] = useState<GradeAppealType>(
    isObjective ? 'verify_reference_answer' : 'review_my_score'
  );
  const [running, setRunning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const [history, setHistory] = useState<GradeAppealRecord[]>([]);
  const [activeAppeal, setActiveAppeal] = useState<GradeAppealRecord | null>(null);

  useEffect(() => {
    if (!open) return;
    setError('');
    setSelectedMode(isObjective ? 'verify_reference_answer' : 'review_my_score');
    const loader =
      examId && examItemId
        ? examApi.listItemAppeals(examId, examItemId)
        : drillApi.listAppeals(questionId, examItemId || undefined);
    loader
      .then((res) => {
        setHistory(res.appeals || []);
        setActiveAppeal(res.appeals?.[0] || null);
      })
      .catch(() => {
        setHistory([]);
        setActiveAppeal(null);
      });
  }, [open, questionId, examId, examItemId, isObjective]);

  if (!open) return null;

  const handleRunAppeal = async (force = false) => {
    setRunning(true);
    setError('');
    try {
      const record =
        examId && examItemId
          ? await examApi.appealItem(examId, examItemId, selectedMode, force)
          : await drillApi.appealGrade(questionId, {
              examId: examId || null,
              examItemId: examItemId || null,
              appealType: selectedMode,
              force,
            });
      setActiveAppeal(record);
      setHistory((prev) => [record, ...prev.filter((p) => p.id !== record.id)]);
    } catch (err) {
      setError((err as Error).message || '独立 AI 复核失败，请稍后重试');
    } finally {
      setRunning(false);
    }
  };

  const handleApplyRevision = async () => {
    if (!activeAppeal || applying) return;
    setApplying(true);
    setError('');
    try {
      const res =
        examId && examItemId
          ? await examApi.applyItemAppeal(examId, examItemId, activeAppeal.id)
          : await drillApi.applyAppeal(activeAppeal.id);
      setActiveAppeal(res.appeal);
      setHistory((prev) => prev.map((h) => (h.id === res.appeal.id ? res.appeal : h)));
      onRevisionApplied?.(res);
    } catch (err) {
      setError((err as Error).message || '应用成绩修订失败');
    } finally {
      setApplying(false);
    }
  };

  const verdictMeta = (ap: GradeAppealRecord) => {
    if (ap.verdict === 'discrepancy_found') {
      return { label: '发现参考答案争议', cls: 'bg-amber-100 text-amber-800 border-amber-300' };
    }
    if (ap.verdict === 'score_up') {
      return { label: '建议调增得分', cls: 'bg-emerald-100 text-emerald-800 border-emerald-300' };
    }
    if (ap.verdict === 'score_down') {
      return { label: '盲审得分更低', cls: 'bg-rose-100 text-rose-800 border-rose-300' };
    }
    return { label: '盲审结论一致', cls: 'bg-slate-100 text-slate-700 border-slate-300' };
  };

  return (
    <div
      data-testid="grade-appeal-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[88vh] overflow-y-auto rounded-2xl border border-slate-200 bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-slate-200 bg-white px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Scale className="h-5 w-5 text-indigo-600 shrink-0" />
            <div>
              <h3 className="text-sm font-extrabold text-slate-900">独立 AI 盲审复核 · {questionLabel}</h3>
              <p className="text-[11px] text-slate-500">
                屏蔽原答案/原得分消除确认偏误，优先调用独立推理模型重新审定
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {/* Score Audit Summary */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-2.5 text-xs">
            <div className="flex items-center gap-3">
              <span className="text-slate-600">
                当前得分：<strong className="text-slate-900 tabular-nums">{currentScore ?? '待批改'} / {maxScore}</strong>
              </span>
              {originalScore !== null && originalScore !== undefined && originalScore !== currentScore && (
                <span className="text-slate-500">
                  （原始初评：<span className="line-through">{originalScore}</span> 分）
                </span>
              )}
            </div>
            <span className="text-[11px] text-slate-500">同题 24 小时内自动去重，不重复扣费</span>
          </div>

          {/* Two Independent Blind Modes */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              data-testid="appeal-mode-verify-ref"
              onClick={() => setSelectedMode('verify_reference_answer')}
              className={`rounded-xl border p-3.5 text-left transition ${
                selectedMode === 'verify_reference_answer'
                  ? 'border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-500'
                  : 'border-slate-200 bg-white hover:border-slate-300'
              }`}
            >
              <div className="flex items-center gap-1.5 text-xs font-extrabold text-slate-900">
                <ShieldCheck className="h-4 w-4 text-indigo-600 shrink-0" />
                模式 1：复核参考答案
              </div>
              <p className="mt-1 text-[11px] text-slate-600 leading-relaxed">
                仅向独立模型提供题干、选项与原图（隐藏原标准答案与你的作答），独立求解并比对。如确有争议，自动提交超管复核修正公共题库。
              </p>
            </button>

            <button
              type="button"
              data-testid="appeal-mode-review-score"
              disabled={!examItemId}
              onClick={() => setSelectedMode('review_my_score')}
              className={`rounded-xl border p-3.5 text-left transition disabled:opacity-50 ${
                selectedMode === 'review_my_score'
                  ? 'border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-500'
                  : 'border-slate-200 bg-white hover:border-slate-300'
              }`}
            >
              <div className="flex items-center gap-1.5 text-xs font-extrabold text-slate-900">
                <Sparkles className="h-4 w-4 text-violet-600 shrink-0" />
                模式 2：复核我的得分
              </div>
              <p className="mt-1 text-[11px] text-slate-600 leading-relaxed">
                隐藏原分数与原评语，由独立模型结合你的完整文字与手写答卷按采分点重新盲审打分，支持采纳修订并同步掌握度与错题本。
              </p>
            </button>
          </div>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              data-testid="run-blind-appeal-btn"
              onClick={() => void handleRunAppeal(false)}
              disabled={running}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {running && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {running
                ? '独立模型正在盲审推理中...'
                : selectedMode === 'verify_reference_answer'
                  ? '发起参考答案独立盲审'
                  : '发起我的得分独立盲审'}
            </button>
          </div>

          {error && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700 flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {error}
            </div>
          )}

          {/* Active Blind Appeal Result */}
          {activeAppeal && (
            <div
              data-testid="blind-appeal-result"
              className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${verdictMeta(activeAppeal).cls}`}
                  >
                    {verdictMeta(activeAppeal).label}
                  </span>
                  <span className="text-[11px] text-slate-500 font-mono">
                    {activeAppeal.verifierProvider}/{activeAppeal.verifierModel} · {(activeAppeal.durationMs / 1000).toFixed(1)}s
                    {activeAppeal.cached ? ' · 已复用24h内复核结果' : ''}
                  </span>
                </div>
                {activeAppeal.appliedRevision && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-700">
                    <CheckCircle2 className="h-3.5 w-3.5" /> 已采纳修订
                  </span>
                )}
              </div>

              {/* Score / Answer Comparison */}
              {activeAppeal.appealType === 'review_my_score' ? (
                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div className="rounded-lg border border-slate-200 bg-white p-3">
                    <div className="text-[11px] text-slate-500">原始得分</div>
                    <div className="mt-0.5 text-lg font-extrabold text-slate-700 tabular-nums">
                      {activeAppeal.originalScore ?? '待批改'} / {activeAppeal.maxScore}
                    </div>
                  </div>
                  <div className="rounded-lg border border-indigo-200 bg-indigo-50/60 p-3">
                    <div className="text-[11px] text-indigo-600 font-semibold">盲审建议得分</div>
                    <div className="mt-0.5 text-lg font-extrabold text-indigo-700 tabular-nums">
                      {activeAppeal.suggestedScore ?? '—'} / {activeAppeal.maxScore}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="rounded-lg border border-slate-200 bg-white p-3">
                    <div className="text-[11px] text-slate-500">原题库参考答案</div>
                    <div className="mt-1 font-bold text-slate-800 break-words">
                      {activeAppeal.originalAnswer || '（空）'}
                    </div>
                  </div>
                  <div className="rounded-lg border border-indigo-200 bg-indigo-50/60 p-3">
                    <div className="text-[11px] text-indigo-600 font-semibold">独立盲审求解答案</div>
                    <div className="mt-1 font-bold text-indigo-900 break-words">
                      {activeAppeal.independentAnswer || '—'}
                    </div>
                  </div>
                </div>
              )}

              {activeAppeal.discrepancyReason && (
                <div className="rounded-lg bg-white border border-slate-200 px-3 py-2 text-xs text-slate-700">
                  <strong>复核结论：</strong>
                  {activeAppeal.discrepancyReason}
                </div>
              )}

              {activeAppeal.publicFeedbackId && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  已自动向超级管理员提交公共题库修正建议（单号：{activeAppeal.publicFeedbackId.slice(0, 8)}），不会未经审核直接改动公共题库。
                </div>
              )}

              {activeAppeal.rubricBreakdown.length > 0 && (
                <div className="rounded-lg bg-white border border-slate-200 p-3 space-y-1">
                  <div className="text-[11px] font-bold text-slate-500">独立盲审采分点明细</div>
                  {activeAppeal.rubricBreakdown.map((rb, i) => (
                    <div key={i} className="flex justify-between gap-2 text-xs">
                      <span className="text-slate-700">
                        • {rb.point} <span className="text-slate-400">({rb.comment})</span>
                      </span>
                      <span className="font-bold text-indigo-700 shrink-0 tabular-nums">
                        {rb.earned}/{rb.max}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {activeAppeal.derivationMarkdown && (
                <div className="rounded-lg bg-white border border-slate-200 p-3">
                  <div className="text-[11px] font-bold text-slate-500 mb-1">
                    {activeAppeal.appealType === 'verify_reference_answer' ? '独立推导过程' : '盲审综合评语'}
                  </div>
                  <RichContent content={activeAppeal.derivationMarkdown} className="text-xs" />
                </div>
              )}

              {/* Apply Score Revision Action */}
              {activeAppeal.examItemId &&
                activeAppeal.suggestedScore !== null &&
                !activeAppeal.appliedRevision &&
                activeAppeal.suggestedScore !== currentScore && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <span className="text-[11px] text-slate-500">
                      采纳后将保留原始初评记录，同步更新本卷总分、错题本与知识点掌握度（不重复计数）。
                    </span>
                    <button
                      type="button"
                      data-testid="apply-appeal-revision-btn"
                      onClick={() => void handleApplyRevision()}
                      disabled={applying}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      {applying && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      采纳复核建议成绩（{activeAppeal.suggestedScore} / {activeAppeal.maxScore} 分）
                    </button>
                  </div>
                )}
            </div>
          )}

          {/* Appeal History Tabs if > 1 */}
          {history.length > 1 && (
            <div className="border-t border-slate-100 pt-3 space-y-1.5">
              <div className="text-[11px] font-bold text-slate-500">本题复核历史（{history.length} 条）</div>
              <div className="flex flex-wrap gap-1.5">
                {history.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() => setActiveAppeal(h)}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                      activeAppeal?.id === h.id
                        ? 'border-indigo-500 bg-indigo-50 text-indigo-700'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    {h.appealType === 'verify_reference_answer' ? '参考答案复核' : '得分盲审'} · {verdictMeta(h).label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
