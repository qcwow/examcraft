import React, { useMemo } from 'react';
import {
  ArrowRight,
  BarChart3,
  BookOpen,
  CheckCircle2,
  Clock,
  PenTool,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import type { ChapterSummary, Question, SkimQuestionRecord } from '../../../shared/types';
import { computeSkimStats, isSkimWeakRecord } from '../useSkimMode';

interface SkimSummaryModalProps {
  open: boolean;
  roundNo: number;
  courseName: string;
  questions: Question[];
  chapters: ChapterSummary[];
  records: Record<string, SkimQuestionRecord>;
  resetting?: boolean;
  onClose: () => void;
  onReSkimWeak: () => void;
  onStartFormalWeakPractice: (weakIds: string[]) => void;
  onOpenChapter?: (chapterId: string) => void;
  onContinueNextGroup: () => void;
  onEndRound: () => void;
}

function formatSeconds(sec: number): string {
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

export const SkimSummaryModal: React.FC<SkimSummaryModalProps> = ({
  open,
  roundNo,
  courseName,
  questions,
  chapters,
  records,
  resetting = false,
  onClose,
  onReSkimWeak,
  onStartFormalWeakPractice,
  onOpenChapter,
  onContinueNextGroup,
  onEndRound,
}) => {
  const stats = useMemo(() => computeSkimStats(questions, records), [questions, records]);

  const { weakIds, topWeakKps, topWeakChapter } = useMemo(() => {
    const wIds: string[] = [];
    const kpCounts = new Map<string, number>();
    const chapterCounts = new Map<string, number>();

    for (const q of questions) {
      const rec = records[q.id];
      if (!isSkimWeakRecord(rec)) continue;
      wIds.push(q.id);
      for (const kp of q.knowledgePoints || []) {
        if (kp) kpCounts.set(kp, (kpCounts.get(kp) || 0) + 1);
      }
      if (q.chapterId) {
        chapterCounts.set(q.chapterId, (chapterCounts.get(q.chapterId) || 0) + 1);
      }
    }

    const sortedKps = Array.from(kpCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([name, count]) => ({ name, count }));

    let bestChap: ChapterSummary | null = null;
    let bestChapCount = 0;
    for (const [cid, cnt] of chapterCounts.entries()) {
      if (cnt > bestChapCount) {
        const found = chapters.find((c) => c.id === cid) || null;
        if (found) {
          bestChap = found;
          bestChapCount = cnt;
        }
      }
    }

    return { weakIds: wIds, topWeakKps: sortedKps, topWeakChapter: bestChap };
  }, [questions, records, chapters]);

  if (!open) return null;

  const avgSec = stats.viewed > 0 ? Math.round(stats.totalThinkingSeconds / stats.viewed) : 0;

  return (
    <div data-testid="skim-summary-modal" className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="w-full max-w-xl rounded-2xl border border-slate-200 bg-white shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 px-5 py-4 text-white">
          <div className="flex items-center gap-2">
            <BarChart3 className="h-5 w-5 text-emerald-300" />
            <div>
              <h3 className="text-sm font-extrabold">第 {roundNo} 轮看刷总结 · {courseName}</h3>
              <p className="text-[11px] text-slate-300">看刷记录独立保存，绝不污染正常成绩、错题本与掌握率</p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-lg p-1 text-slate-300 hover:bg-white/10 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {/* Core Metrics Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-center">
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
              <div className="text-lg font-extrabold text-slate-900">{stats.viewed}</div>
              <div className="text-[11px] text-slate-500">本轮浏览题量</div>
            </div>
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3">
              <div className="text-lg font-extrabold text-emerald-700">{stats.hasIdea}</div>
              <div className="text-[11px] text-emerald-700">独立有思路</div>
            </div>
            <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3">
              <div className="text-lg font-extrabold text-amber-700">{stats.hinted}</div>
              <div className="text-[11px] text-amber-700">依赖提示</div>
            </div>
            <div className="rounded-xl border border-orange-200 bg-orange-50/70 p-3">
              <div className="text-lg font-extrabold text-orange-700">{stats.revealed}</div>
              <div className="text-[11px] text-orange-700">查看完整答案</div>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2.5 text-xs">
            <div className="rounded-xl border border-violet-200 bg-violet-50/60 px-3 py-2 flex items-center justify-between">
              <span className="text-violet-800">重点标记</span>
              <strong className="text-violet-900">{stats.important} 题</strong>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white px-3 py-2 flex items-center justify-between">
              <span className="text-slate-500 inline-flex items-center gap-1">
                <Clock className="h-3 w-3" /> 总耗时
              </span>
              <strong className="text-slate-800">{formatSeconds(stats.totalThinkingSeconds)}</strong>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white px-3 py-2 flex items-center justify-between">
              <span className="text-slate-500">平均每题</span>
              <strong className="text-slate-800">{avgSec} 秒</strong>
            </div>
          </div>

          {/* Weak Knowledge Points */}
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-2">
            <div className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
              <Sparkles className="h-3.5 w-3.5 text-indigo-600" />
              需要重点复习的知识点（基于本轮提示 / 看答案 / 标记重点）
            </div>
            {topWeakKps.length === 0 ? (
              <div className="text-xs text-slate-400">
                太棒了！本轮暂未发现明显薄弱知识点，可继续看刷下一组或直接模拟测验。
              </div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {topWeakKps.map((kp) => (
                  <span
                    key={kp.name}
                    className="rounded-lg border border-indigo-200 bg-white px-2.5 py-1 text-xs font-semibold text-indigo-800"
                  >
                    #{kp.name} <span className="text-[10px] text-rose-600">({kp.count}题)</span>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* 5 Quick Actions from Section 12 */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
            <button
              type="button"
              disabled={weakIds.length === 0}
              data-testid="skim-summary-formal-weak-btn"
              onClick={() => onStartFormalWeakPractice(weakIds)}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-40"
            >
              <PenTool className="h-3.5 w-3.5" /> 正式练习薄弱题 ({weakIds.length} 题)
            </button>
            <button
              type="button"
              disabled={weakIds.length === 0}
              data-testid="skim-summary-reskim-weak-btn"
              onClick={onReSkimWeak}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs font-bold text-amber-800 hover:bg-amber-100 disabled:opacity-40"
            >
              <RotateCcw className="h-3.5 w-3.5" /> 重新看刷薄弱题 ({weakIds.length} 题)
            </button>

            {onOpenChapter && topWeakChapter && (
              <button
                type="button"
                onClick={() => onOpenChapter(topWeakChapter.id)}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <BookOpen className="h-3.5 w-3.5 text-indigo-600" /> 查看相关章节：{topWeakChapter.title.slice(0, 14)}
              </button>
            )}

            <button
              type="button"
              onClick={onContinueNextGroup}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs font-bold text-emerald-800 hover:bg-emerald-100"
            >
              <ArrowRight className="h-3.5 w-3.5" /> 继续下一组（剩余 {stats.remaining} 题）
            </button>
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl px-3.5 py-1.5 text-xs text-slate-500 hover:bg-slate-100"
            >
              返回当前题目
            </button>
            <button
              type="button"
              disabled={resetting}
              data-testid="skim-summary-end-round-btn"
              onClick={onEndRound}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-slate-900 px-4 py-1.5 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <CheckCircle2 className="h-3.5 w-3.5" /> {resetting ? '归档中...' : '结束本轮并开启新一轮'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
