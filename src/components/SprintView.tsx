import React, { useEffect, useState } from 'react';
import { Flame, Printer, Download, AlertTriangle, CheckCircle2, FileText, Loader2, Sparkles } from 'lucide-react';
import { studyPlanApi } from '../features/study-plan';
import { QUESTION_TYPE_META, type Course, type QuestionType } from '../types';
import { RichContent } from './RichContent';

interface SprintPayload {
  courseId: string;
  courseName: string;
  examDate: string;
  daysLeft: number | null;
  mode: '7d' | '3d' | '1d' | '2h';
  modeTitle: string;
  modeFocus: string;
  examScopeSummary: string;
  mustKnowList: Array<{
    id: string;
    name: string;
    summary: string;
    formulas: string;
    textbookRef: string;
    scopeStatus: string;
    mastery: { masteryLevel: number; masteryStatus: string; explanation: string };
  }>;
  unmasteredImportant: Array<{ id: string; name: string; masteryLevel: number; summary: string }>;
  formulas: Array<{ name: string; formulas: string; ref: string }>;
  templatesAndPitfalls: Array<{
    id: string;
    title: string;
    badge: string;
    coreFormulas: string;
    solvingSteps: string[];
    workedExample: { problem: string; derivation: string; answer: string } | null;
    unitReminders: string[];
    commonMistakes: string[];
  }>;
  highFreqPastExams: Array<{
    id: string;
    type: QuestionType;
    stem: string;
    answer: string;
    commonMistake: string;
    sourceBasis: string;
    isAiGenerated: boolean;
  }>;
  personalMistakes: Array<{
    questionId: string;
    type: QuestionType;
    wrongCount: number;
    errorCategory: string;
    errorReason: string;
    stem: string;
    answer: string;
  }>;
  onePageMarkdown: string;
}

interface SprintViewProps {
  course: Course;
  onJumpToDrill: (kpId?: string) => void;
}

export const SprintView: React.FC<SprintViewProps> = ({ course, onJumpToDrill }) => {
  const [mode, setMode] = useState<'auto' | '7d' | '3d' | '1d' | '2h'>('auto');
  const [layout, setLayout] = useState<'detailed' | 'onepage'>('detailed');
  const [data, setData] = useState<SprintPayload | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    studyPlanApi
      .getSprint<SprintPayload>(course.id, mode)
      .then(setData)
      .finally(() => setLoading(false));
  }, [course.id, mode]);

  const handleDownloadMd = () => {
    if (!data) return;
    const blob = new Blob([data.onePageMarkdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${data.courseName}-${data.modeTitle}-速记讲义.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (loading && !data) {
    return (
      <div className="py-20 text-center text-sm text-slate-400">
        <Loader2 className="h-5 w-5 animate-spin inline mr-2" /> 正在按考纲与真实作答记录装配考前冲刺讲义...
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="space-y-5">
      {/* Mode Switcher & Print Controls */}
      <div className="no-print rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Flame className="h-5 w-5 text-amber-500" />
              <h1 className="text-lg font-extrabold text-slate-900">《{data.courseName}》考前冲刺中心</h1>
              {data.daysLeft !== null && (
                <span className="rounded-full bg-rose-100 px-2.5 py-0.5 text-xs font-bold text-rose-700">
                  距考试 {data.daysLeft} 天
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 mt-1">
              {data.modeTitle}：{data.modeFocus}（所有内容均基于老师重点、课本考纲与你的真实作答数据生成）
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={handleDownloadMd}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <Download className="h-3.5 w-3.5" /> 导出速记版 MD
            </button>
            <button
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-600"
            >
              <Printer className="h-3.5 w-3.5" /> 打印 / 另存 PDF
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
          <div className="flex flex-wrap gap-1.5">
            {[
              { id: '7d', label: '考前 7 天模式' },
              { id: '3d', label: '考前 3 天模式' },
              { id: '1d', label: '考前最后 1 天模式' },
              { id: '2h', label: '⚡考前 2 小时模式' },
            ].map((m) => {
              const active = data.mode === m.id;
              return (
                <button
                  key={m.id}
                  onClick={() => setMode(m.id as typeof mode)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                    active ? 'bg-amber-500 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {m.label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1">
            <button
              onClick={() => setLayout('detailed')}
              className={`rounded-lg px-3 py-1 text-xs font-bold ${
                layout === 'detailed' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'
              }`}
            >
              详细冲刺版
            </button>
            <button
              onClick={() => setLayout('onepage')}
              className={`rounded-lg px-3 py-1 text-xs font-bold ${
                layout === 'onepage' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600'
              }`}
            >
              <FileText className="h-3.5 w-3.5 inline mr-1" /> 一页纸速记版
            </button>
          </div>
        </div>
      </div>

      {/* VIEW 1: ONE-PAGE CHEAT SHEET */}
      {layout === 'onepage' ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-8">
          <RichContent content={data.onePageMarkdown} className="text-sm" />
        </div>
      ) : (
        /* VIEW 2: DETAILED SPRINT PACK */
        <div className="space-y-5">
          {/* Unmastered Important Alert */}
          {data.unmasteredImportant.length > 0 && (
            <div className="rounded-2xl border border-rose-200 bg-rose-50/70 p-5 space-y-3">
              <div className="flex items-center gap-2 text-sm font-extrabold text-rose-800">
                <AlertTriangle className="h-4 w-4 text-rose-600" />
                尚未掌握的必考内容（共 {data.unmasteredImportant.length} 项，考前必须优先消灭）
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {data.unmasteredImportant.map((u) => (
                  <div
                    key={u.id}
                    className="rounded-xl border border-rose-200 bg-white p-3 flex items-start justify-between gap-2 text-xs"
                  >
                    <div>
                      <div className="font-bold text-slate-900">
                        {u.name} <span className="text-rose-600">（掌握率 {u.masteryLevel}%）</span>
                      </div>
                      <p className="text-slate-500 mt-0.5">{u.summary}</p>
                    </div>
                    <button
                      onClick={() => onJumpToDrill(u.id)}
                      className="no-print shrink-0 rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-rose-700"
                    >
                      突击
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Must-Know Checklist & Formulas */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
            <h2 className="text-sm font-extrabold text-slate-900 flex items-center gap-1.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" /> 必背知识清单与核心公式（依据老师考纲）
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {data.mustKnowList.map((k) => (
                <div key={k.id} className="rounded-xl border border-slate-200 bg-slate-50/50 p-3.5 text-xs space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-slate-900">{k.name}</span>
                    <span className="text-[10px] text-slate-400">{k.textbookRef}</span>
                  </div>
                  <p className="text-slate-600">{k.summary}</p>
                  {k.formulas && (
                    <div className="rounded bg-white border border-slate-200 p-2">
                      <RichContent content={k.formulas} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Solving Templates, Worked Examples & Pitfalls */}
          {data.templatesAndPitfalls.length > 0 && (
            <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
              <h2 className="text-sm font-extrabold text-slate-900 flex items-center gap-1.5">
                <Sparkles className="h-4 w-4 text-indigo-600" /> 答题模板、必会公式与高频易错坑
              </h2>
              <div className="space-y-3">
                {data.templatesAndPitfalls.map((sp) => (
                  <div key={sp.id} className="rounded-xl border border-slate-200 p-4 text-xs space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-slate-900 text-sm">{sp.title}</span>
                      <span className="rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-bold text-indigo-700">{sp.badge}</span>
                    </div>
                    {sp.coreFormulas && <RichContent content={sp.coreFormulas} />}
                    <ul className="list-disc pl-5 text-slate-700 space-y-0.5">
                      {sp.solvingSteps.map((s, i) => (
                        <li key={i}>{s}</li>
                      ))}
                    </ul>
                    <div className="text-rose-700 bg-rose-50 rounded-lg px-3 py-1.5">
                      ⚠️ 易错提醒：{sp.commonMistakes.join('；')}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Personal Mistakes */}
          <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
            <h2 className="text-sm font-extrabold text-slate-900">个人历史错题速览 ({data.personalMistakes.length})</h2>
            {data.personalMistakes.length === 0 ? (
              <div className="text-xs text-slate-400">暂无未攻克错题记录。</div>
            ) : (
              <div className="divide-y divide-slate-100">
                {data.personalMistakes.map((m, idx) => (
                  <div key={m.questionId} className="py-3 text-xs space-y-1.5">
                    <div className="flex items-center gap-2">
                      <span className="rounded bg-rose-100 px-2 py-0.5 font-bold text-rose-700">错 {m.wrongCount} 次</span>
                      <span className="rounded bg-slate-100 px-2 py-0.5 text-slate-600">
                        {QUESTION_TYPE_META[m.type]?.short || m.type}
                      </span>
                      {m.errorReason && <span className="text-amber-700">错因：{m.errorReason}</span>}
                    </div>
                    <RichContent content={`${idx + 1}. ${m.stem}`} />
                    <div className="rounded bg-emerald-50/70 px-3 py-2 text-emerald-900">
                      <strong>标准答案：</strong>
                      <RichContent content={m.answer} className="inline" />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* High-Freq Past Exam Highlights */}
          {data.highFreqPastExams.length > 0 && (
            <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3">
              <h2 className="text-sm font-extrabold text-slate-900">高频真题与考纲校核题速览 ({data.highFreqPastExams.length})</h2>
              <div className="divide-y divide-slate-100">
                {data.highFreqPastExams.map((q, idx) => (
                  <div key={q.id} className="py-3 text-xs space-y-1.5">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-slate-400">#{idx + 1}</span>
                      <span className="rounded bg-amber-50 border border-amber-200 px-2 py-0.5 font-semibold text-amber-800">
                        {q.isAiGenerated ? 'AI推断参考' : q.sourceBasis}
                      </span>
                    </div>
                    <RichContent content={q.stem} />
                    <div className="rounded bg-slate-50 p-2.5">
                      <strong>参考答案：</strong>
                      <RichContent content={q.answer} />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
