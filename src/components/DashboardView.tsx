import React, { useEffect, useState } from 'react';
import {
  BookOpen,
  FileText,
  Target,
  ClipboardList,
  Sparkles,
  AlertTriangle,
  ArrowRight,
  Calendar,
  Loader2,
  CheckCircle2,
  Brain,
} from 'lucide-react';
import { api } from '../lib/api';
import { MATERIAL_CATEGORY_META, QUESTION_TYPE_META, type Course, type DashboardData, type MaterialCategory } from '../types';

interface DashboardViewProps {
  course: Course;
  onNavigate: (tab: string) => void;
  onRefreshCourse: () => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({ course, onNavigate, onRefreshCourse }) => {
  const [data, setData] = useState<DashboardData | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const load = () => {
    api.get<DashboardData>(`/api/analytics/course/${course.id}/dashboard`).then(setData).catch(() => {});
  };

  useEffect(() => {
    load();
  }, [course.id]);

  const daysLeft = (() => {
    if (!course.examDate) return null;
    const raw = course.examDate.trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
    const todaySh = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const tTarget = new Date(`${raw}T12:00:00+08:00`).getTime();
    const tToday = new Date(`${todaySh}T12:00:00+08:00`).getTime();
    return Math.round((tTarget - tToday) / (24 * 3600 * 1000));
  })();

  const getMatCount = (cat: MaterialCategory) =>
    data?.materialBreakdown.find((m) => m.category === cat)?.count || 0;

  const handleExtractKPs = async () => {
    setExtracting(true);
    setMsg(null);
    try {
      const res = await api.post<{ inserted: number; totalExtracted: number }>(
        `/api/courses/${course.id}/extract-knowledge`
      );
      setMsg({
        type: 'ok',
        text: `已从课本与重点中提取 ${res.totalExtracted} 个核心考点（新增 ${res.inserted} 个至知识点图谱）！`,
      });
      load();
      onRefreshCourse();
    } catch (err) {
      setMsg({ type: 'err', text: (err as Error).message });
    } finally {
      setExtracting(false);
    }
  };

  const blueprintTotalScore = course.examBlueprint.sections.reduce(
    (sum, s) => sum + s.count * s.scorePerQuestion,
    0
  );
  const blueprintTotalCount = course.examBlueprint.sections.reduce((sum, s) => sum + s.count, 0);

  return (
    <div className="space-y-6">
      {/* Hero Banner */}
      <div className="rounded-2xl bg-gradient-to-br from-indigo-600 via-indigo-700 to-slate-900 p-6 text-white shadow-lg">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="space-y-1.5">
            <div className="inline-flex items-center gap-2 rounded-full bg-white/15 px-3 py-1 text-xs font-medium text-indigo-100">
              <Sparkles className="h-3.5 w-3.5" />
              理工/计算机期末一体化备考工作台
            </div>
            <h1 className="text-2xl font-bold tracking-tight">{course.name}</h1>
            {course.description && <p className="text-sm text-indigo-100/85 max-w-2xl">{course.description}</p>}
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {daysLeft !== null && (
              <div className="rounded-xl bg-white/10 border border-white/20 px-4 py-2.5 text-center backdrop-blur-xs">
                <div className="flex items-center justify-center gap-1 text-xs text-indigo-200">
                  <Calendar className="h-3.5 w-3.5" /> 距期末考
                </div>
                <div className="text-2xl font-extrabold mt-0.5">
                  {daysLeft > 0 ? `${daysLeft} 天` : daysLeft === 0 ? '今天开考' : '已过考期'}
                </div>
              </div>
            )}
            <button
              onClick={handleExtractKPs}
              disabled={extracting}
              className="inline-flex items-center gap-2 rounded-xl bg-white px-4 py-3 text-sm font-semibold text-indigo-700 shadow-xs hover:bg-indigo-50 transition disabled:opacity-60"
            >
              {extracting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Brain className="h-4 w-4" />}
              AI 提取核心考点图谱
            </button>
          </div>
        </div>

        {msg && (
          <div
            className={`mt-4 rounded-xl px-4 py-2.5 text-xs font-medium ${
              msg.type === 'ok' ? 'bg-emerald-500/20 text-emerald-100 border border-emerald-300/30' : 'bg-rose-500/25 text-rose-100 border border-rose-300/30'
            }`}
          >
            {msg.text}
          </div>
        )}
      </div>

      {/* Key Metrics */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div
          onClick={() => onNavigate('textbook')}
          className="cursor-pointer rounded-2xl border border-slate-200 bg-white p-5 hover:border-indigo-300 hover:shadow-sm transition"
        >
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>课本精讲进度</span>
            <BookOpen className="h-4 w-4 text-indigo-500" />
          </div>
          <div className="mt-2 flex items-baseline gap-1.5">
            <span className="text-2xl font-bold text-slate-900">{data?.chapterStats.explained ?? 0}</span>
            <span className="text-sm text-slate-400">/ {data?.chapterStats.total ?? 0} 章已精讲</span>
          </div>
          <div className="mt-3 h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
            <div
              className="h-full rounded-full bg-indigo-600 transition-all"
              style={{
                width: `${
                  data?.chapterStats.total
                    ? Math.round((data.chapterStats.explained / data.chapterStats.total) * 100)
                    : 0
                }%`,
              }}
            />
          </div>
        </div>

        <div
          onClick={() => onNavigate('drill')}
          className="cursor-pointer rounded-2xl border border-slate-200 bg-white p-5 hover:border-emerald-300 hover:shadow-sm transition"
        >
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>专属题库总量</span>
            <Target className="h-4 w-4 text-emerald-500" />
          </div>
          <div className="mt-2 flex items-baseline gap-1.5">
            <span className="text-2xl font-bold text-slate-900">{course.stats.questionCount}</span>
            <span className="text-sm text-slate-400">道结构化题目</span>
          </div>
          <p className="mt-2 text-xs text-slate-500">支持按题型专项刷题与 AI 实时扩充</p>
        </div>

        <div
          onClick={() => onNavigate('mock')}
          className="cursor-pointer rounded-2xl border border-slate-200 bg-white p-5 hover:border-violet-300 hover:shadow-sm transition"
        >
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>模拟卷配置</span>
            <ClipboardList className="h-4 w-4 text-violet-500" />
          </div>
          <div className="mt-2 flex items-baseline gap-1.5">
            <span className="text-2xl font-bold text-slate-900">{blueprintTotalScore}</span>
            <span className="text-sm text-slate-400">分 · {blueprintTotalCount} 题</span>
          </div>
          <p className="mt-2 text-xs text-slate-500">已完成 {data?.recentExams.length ?? 0} 套模拟测试</p>
        </div>

        <div
          onClick={() => onNavigate('mistakes')}
          className="cursor-pointer rounded-2xl border border-slate-200 bg-white p-5 hover:border-rose-300 hover:shadow-sm transition"
        >
          <div className="flex items-center justify-between text-slate-500 text-xs font-medium">
            <span>待攻坚错题 / 考点掌握</span>
            <AlertTriangle className="h-4 w-4 text-rose-500" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-rose-600">{data?.activeMistakeCount ?? 0}</span>
            <span className="text-xs text-slate-500">错题 ｜ 掌握率 {data?.kpSummary.avgMastery ?? 0}%</span>
          </div>
          <p className="mt-2 text-xs text-slate-500">已梳理 {data?.kpSummary.total ?? 0} 个考点（{data?.kpSummary.highCount ?? 0} 个高频）</p>
        </div>
      </div>

      {/* 4-Step Workflow Readiness */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 rounded-2xl border border-slate-200 bg-white p-6">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="text-base font-bold text-slate-900">四维资料准备度</h2>
              <p className="text-xs text-slate-500">把课本、真题、重点、题型全部喂给系统，AI 出题和讲解才会精准命中考点</p>
            </div>
            <button
              onClick={() => onNavigate('materials')}
              className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-700"
            >
              前往资料中心 <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            {(['textbook', 'past_exam', 'key_points', 'question_types'] as MaterialCategory[]).map((cat) => {
              const count = getMatCount(cat);
              const meta = MATERIAL_CATEGORY_META[cat];
              return (
                <div
                  key={cat}
                  onClick={() => onNavigate('materials')}
                  className="cursor-pointer rounded-xl border border-slate-200 p-4 hover:border-indigo-300 hover:bg-slate-50/60 transition"
                >
                  <div className="flex items-center justify-between">
                    <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-semibold ${meta.badge}`}>
                      {meta.label}
                    </span>
                    {count > 0 ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600">
                        <CheckCircle2 className="h-3.5 w-3.5" /> 已导入 {count} 份
                      </span>
                    ) : (
                      <span className="text-xs text-slate-400">待导入</span>
                    )}
                  </div>
                  <p className="mt-2 text-xs text-slate-500 leading-relaxed">{meta.subtitle}</p>
                </div>
              );
            })}
          </div>
        </div>

        {/* Quick Actions */}
        <div className="rounded-2xl border border-slate-200 bg-white p-6 flex flex-col justify-between">
          <div>
            <h2 className="text-base font-bold text-slate-900 mb-1">今日复习快捷入口</h2>
            <p className="text-xs text-slate-500 mb-4">推荐复习路径：精讲吃透 → 分题型刷题 → 全真模拟 → 错题复盘</p>

            <div className="space-y-2.5">
              <button
                onClick={() => onNavigate('textbook')}
                className="w-full flex items-center justify-between rounded-xl border border-slate-200 px-4 py-3 text-left hover:border-indigo-300 hover:bg-indigo-50/40 transition"
              >
                <div className="flex items-center gap-3">
                  <BookOpen className="h-5 w-5 text-indigo-600" />
                  <div>
                    <div className="text-sm font-semibold text-slate-800">课本逐章全面精讲</div>
                    <div className="text-xs text-slate-500">公式推导 + 导图 + 随时追问</div>
                  </div>
                </div>
                <ArrowRight className="h-4 w-4 text-slate-400" />
              </button>

              <button
                onClick={() => onNavigate('drill')}
                className="w-full flex items-center justify-between rounded-xl border border-slate-200 px-4 py-3 text-left hover:border-emerald-300 hover:bg-emerald-50/40 transition"
              >
                <div className="flex items-center gap-3">
                  <Target className="h-5 w-5 text-emerald-600" />
                  <div>
                    <div className="text-sm font-semibold text-slate-800">专项题型刷题</div>
                    <div className="text-xs text-slate-500">单选/多选/填空/计算/编程定向突破</div>
                  </div>
                </div>
                <ArrowRight className="h-4 w-4 text-slate-400" />
              </button>

              <button
                onClick={() => onNavigate('mock')}
                className="w-full flex items-center justify-between rounded-xl border border-slate-200 px-4 py-3 text-left hover:border-violet-300 hover:bg-violet-50/40 transition"
              >
                <div className="flex items-center gap-3">
                  <ClipboardList className="h-5 w-5 text-violet-600" />
                  <div>
                    <div className="text-sm font-semibold text-slate-800">生成整套模拟试卷</div>
                    <div className="text-xs text-slate-500">限时作答 + 答题卡 + AI 全卷阅卷</div>
                  </div>
                </div>
                <ArrowRight className="h-4 w-4 text-slate-400" />
              </button>
            </div>
          </div>

          {data && data.questionBreakdown.length > 0 && (
            <div className="mt-5 pt-4 border-t border-slate-100">
              <div className="text-xs font-medium text-slate-500 mb-2">题库题型分布</div>
              <div className="flex flex-wrap gap-1.5">
                {data.questionBreakdown.map((item) => (
                  <span
                    key={item.type}
                    className="rounded-md bg-slate-100 px-2 py-0.5 text-xs text-slate-700"
                  >
                    {QUESTION_TYPE_META[item.type]?.short || item.type} {item.count}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Recent Mock Exams */}
      {data && data.recentExams.length > 0 && (
        <div className="rounded-2xl border border-slate-200 bg-white p-6">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-base font-bold text-slate-900">最近模拟考试记录</h2>
            <button onClick={() => onNavigate('mock')} className="text-xs font-semibold text-indigo-600 hover:underline">
              查看全部
            </button>
          </div>
          <div className="divide-y divide-slate-100">
            {data.recentExams.map((ex) => (
              <div key={ex.id} className="flex items-center justify-between py-3">
                <div className="flex items-center gap-3">
                  <FileText className="h-4 w-4 text-slate-400" />
                  <div>
                    <div className="text-sm font-medium text-slate-800">{ex.title}</div>
                    <div className="text-xs text-slate-400">{new Date(ex.started_at).toLocaleString('zh-CN')}</div>
                  </div>
                </div>
                <div className="text-right">
                  {ex.status === 'graded' ? (
                    <span className="inline-flex items-center rounded-lg bg-emerald-50 px-2.5 py-1 text-sm font-bold text-emerald-700">
                      {ex.earned_score} / {ex.total_score} 分
                    </span>
                  ) : (
                    <span className="inline-flex items-center rounded-lg bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-700">
                      作答中
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
