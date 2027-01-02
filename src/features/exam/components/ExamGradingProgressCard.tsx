import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Calculator,
  CheckCircle2,
  Clock,
  FileText,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import type { ExamDetail, ExamGradingProgress } from '../../../shared/types';
import { examApi } from '../api';

interface ExamGradingProgressCardProps {
  exam: ExamDetail;
  onStatusUpdate: (snap: {
    status: ExamDetail['status'];
    earnedScore: number | null;
    confirmedScore: number;
    pendingMaxScore: number;
    pendingGradeCount: number;
    summaryStatus: NonNullable<ExamDetail['summaryStatus']>;
    summaryError: string;
    aiSummaryMarkdown?: string;
    gradingProgress: ExamGradingProgress;
  }) => void;
  onGradingSettled: () => void;
  onBackToList?: () => void;
}

export const ExamGradingProgressCard: React.FC<ExamGradingProgressCardProps> = ({
  exam,
  onStatusUpdate,
  onGradingSettled,
  onBackToList,
}) => {
  const [liveProgress, setLiveProgress] = useState<ExamGradingProgress | undefined>(exam.gradingProgress);
  const [confirmedScore, setConfirmedScore] = useState<number>(exam.confirmedScore ?? 0);
  const [elapsedSec, setElapsedSec] = useState<number>(() => {
    const startMs = exam.gradingProgress?.startedAt ? Date.parse(exam.gradingProgress.startedAt) : Date.now();
    return Math.max(0, Math.floor((Date.now() - (Number.isFinite(startMs) ? startMs : Date.now())) / 1000));
  });
  const [streamMode, setStreamMode] = useState<'sse' | 'poll'>('sse');
  const settledRef = useRef(false);

  // Live elapsed timer tick (wall-clock anchored to server grading_started_at)
  useEffect(() => {
    const anchorMs = liveProgress?.startedAt ? Date.parse(liveProgress.startedAt) : Date.now();
    const safeAnchor = Number.isFinite(anchorMs) ? anchorMs : Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - safeAnchor) / 1000)));
    }, 500);
    return () => window.clearInterval(timer);
  }, [liveProgress?.startedAt]);

  // Real-time SSE stream with automatic lightweight polling fallback
  useEffect(() => {
    settledRef.current = false;
    let closed = false;
    let es: EventSource | null = null;
    let pollTimer: number | null = null;

    const handleSnapshot = (snap: {
      status: ExamDetail['status'];
      earnedScore: number | null;
      confirmedScore: number;
      pendingMaxScore: number;
      pendingGradeCount: number;
      summaryStatus: NonNullable<ExamDetail['summaryStatus']>;
      summaryError: string;
      aiSummaryMarkdown?: string;
      gradingProgress: ExamGradingProgress;
    }) => {
      if (closed) return;
      setLiveProgress(snap.gradingProgress);
      setConfirmedScore(snap.confirmedScore);
      onStatusUpdate(snap);
      if ((snap.status === 'graded' || snap.status === 'partially_graded') && !settledRef.current) {
        settledRef.current = true;
        onGradingSettled();
      }
    };

    const startPolling = () => {
      if (closed || pollTimer !== null) return;
      setStreamMode('poll');
      const runPoll = async () => {
        if (closed) return;
        try {
          const snap = await examApi.getGradingStatus(exam.id);
          handleSnapshot(snap);
        } catch {
          // transient network error; next tick will retry
        }
      };
      void runPoll();
      pollTimer = window.setInterval(() => void runPoll(), 1600);
    };

    if (typeof EventSource !== 'undefined') {
      try {
        es = new EventSource(`/api/exams/${exam.id}/grading-stream`, { withCredentials: true });
        es.onmessage = (ev) => {
          try {
            const snap = JSON.parse(ev.data);
            handleSnapshot(snap);
          } catch {
            // ignore malformed frame
          }
        };
        es.onerror = () => {
          es?.close();
          es = null;
          startPolling();
        };
      } catch {
        startPolling();
      }
    } else {
      startPolling();
    }

    return () => {
      closed = true;
      if (es) es.close();
      if (pollTimer !== null) window.clearInterval(pollTimer);
    };
  }, [exam.id]);

  const totalItems = liveProgress?.totalItems ?? exam.items.length;
  const gradedItems = liveProgress?.gradedItems ?? exam.items.filter((i) => i.gradingStatus === 'graded' || i.gradingStatus === 'manual_graded').length;
  const failedItems = liveProgress?.failedItems ?? liveProgress?.pendingItems ?? 0;
  const retryingItems = liveProgress?.retryingItems ?? 0;
  const settledItems = gradedItems + failedItems;
  // Strictly backed by real server item completion counts (ZERO fake animation!)
  const realPercent = totalItems > 0 ? Math.min(100, Math.round((settledItems / totalItems) * 100)) : 0;

  const stages = liveProgress?.stages;
  const stageCards = [
    {
      key: 'objective',
      label: '客观题自动判分',
      icon: ListChecks,
      color: 'text-emerald-700 bg-emerald-50 border-emerald-200',
      data: stages?.objective,
    },
    {
      key: 'shortAnswer',
      label: '简答题语义评分',
      icon: FileText,
      color: 'text-indigo-700 bg-indigo-50 border-indigo-200',
      data: stages?.shortAnswer,
    },
    {
      key: 'calculation',
      label: '计算题步骤评分',
      icon: Calculator,
      color: 'text-violet-700 bg-violet-50 border-violet-200',
      data: stages?.calculation,
    },
    {
      key: 'vision',
      label: '手写图识别评分',
      icon: ImageIcon,
      color: 'text-amber-700 bg-amber-50 border-amber-200',
      data: stages?.vision,
    },
  ].filter((s) => s.data && s.data.total > 0);

  const isRecovering = liveProgress?.jobStatus === 'recovering';

  return (
    <div
      data-testid="exam-grading-progress-card"
      className="rounded-2xl border border-indigo-200 bg-gradient-to-br from-indigo-50 via-white to-violet-50/70 p-6 space-y-5 shadow-xs"
    >
      {/* Top Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-xs shrink-0">
            <Loader2 className="h-5 w-5 animate-spin" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-extrabold text-slate-900">
                {isRecovering
                  ? `检测到阅卷中断，正在自动恢复第 ${liveProgress?.retryCount ?? 1}/${liveProgress?.maxRetries ?? 3} 次阅卷`
                  : 'AI 正在批阅你的试卷'}
              </h3>
              <span className="rounded-full bg-indigo-100 px-2.5 py-0.5 text-[11px] font-bold text-indigo-700">
                {streamMode === 'sse' ? '实时推送' : '自动同步'}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-600" data-testid="grading-current-stage">
              当前阶段：{liveProgress?.currentStage || '正在并发批阅各题型作答'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <span className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 font-semibold text-slate-700 tabular-nums">
            <Clock className="h-3.5 w-3.5 text-indigo-600" />
            已用时 {elapsedSec}s
          </span>
          <span
            data-testid="grading-completed-count"
            className="rounded-xl border border-indigo-200 bg-white px-3.5 py-1.5 font-extrabold text-indigo-700 tabular-nums"
          >
            已完成 {settledItems} / {totalItems} 题（{realPercent}%）
          </span>
        </div>
      </div>

      {/* Real Overall Progress Bar */}
      <div className="space-y-1.5">
        <div className="h-2.5 w-full overflow-hidden rounded-full bg-indigo-100">
          <div
            data-testid="grading-progress-bar"
            className="h-full rounded-full bg-gradient-to-r from-indigo-600 to-violet-600 transition-all duration-300"
            style={{ width: `${realPercent}%` }}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
          <div className="flex flex-wrap items-center gap-3">
            <span>
              当前已确认得分：<strong className="text-indigo-700 tabular-nums">{confirmedScore}</strong> / {exam.totalScore} 分
            </span>
            {failedItems > 0 && (
              <span className="inline-flex items-center gap-1 font-semibold text-amber-700">
                <AlertTriangle className="h-3.5 w-3.5" /> 待人工/重试 {failedItems} 题（未计 0 分）
              </span>
            )}
            {retryingItems > 0 && (
              <span className="inline-flex items-center gap-1 font-semibold text-indigo-700">
                <RefreshCw className="h-3 w-3 animate-spin" /> 重试中 {retryingItems} 题
              </span>
            )}
          </div>
          <span>成绩出分后立即展示，考后诊断报告在后台异步生成</span>
        </div>
      </div>

      {/* Per-Stage Real Breakdown */}
      {stageCards.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          {stageCards.map((st) => {
            const Icon = st.icon;
            const d = st.data!;
            const done = d.completed + d.failed;
            const allDone = done >= d.total;
            return (
              <div
                key={st.key}
                data-testid={`grading-stage-${st.key}`}
                className={`rounded-xl border px-3 py-2.5 flex items-center justify-between gap-2 ${
                  allDone ? 'border-emerald-200 bg-emerald-50/70 text-emerald-800' : 'border-slate-200 bg-white text-slate-700'
                }`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  {allDone ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                  ) : (
                    <Icon className="h-4 w-4 text-indigo-600 shrink-0" />
                  )}
                  <span className="text-xs font-semibold truncate">{st.label}</span>
                </div>
                <span className="text-xs font-extrabold tabular-nums shrink-0">
                  {done}/{d.total}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {liveProgress?.lastError && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs text-amber-800">
          状态说明：{liveProgress.lastError}
        </div>
      )}

      {/* Leave & Recover Assurance */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200/80 bg-white/80 px-4 py-2.5 text-xs text-slate-600">
        <span>
          你可以放心离开当前页面继续复习其他课程；后台会持续并发阅卷并保存每道题成绩，刷新或返回即可恢复最新进度，不会重复扣费。
        </span>
        {onBackToList && (
          <button
            type="button"
            onClick={onBackToList}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1 font-semibold text-slate-700 hover:bg-slate-50 shrink-0"
          >
            先去复习其他内容
          </button>
        )}
      </div>
    </div>
  );
};
