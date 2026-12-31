import React, { useEffect, useState } from 'react';
import {
  Calendar,
  Clock,
  AlertTriangle,
  CheckCircle2,
  Play,
  RefreshCw,
  Sparkles,
  Target,
  ShieldCheck,
  ArrowRight,
  BookOpen,
  Layers,
  Flame,
  Loader2,
  DatabaseBackup,
  Network,
  GitBranch,
  Code2,
  GraduationCap,
  ChevronDown,
  ChevronUp,
  SlidersHorizontal,
  TrendingUp,
  ClipboardList,
  History,
  Compass,
  Info,
  Orbit,
} from 'lucide-react';
import { masteryApi } from '../features/mastery';
import { studyPlanApi } from '../features/study-plan';

interface CourseSummary {
  courseId: string;
  name: string;
  profileKey: string;
  examDate: string;
  daysLeft: number | null;
  targetScore: number;
  examScopeSummary: string;
  blueprintTotalScore: number;
  totalKps: number;
  kpLitCount?: number;
  kpTotalCount?: number;
  kpLearningCoverageRate?: number;
  syllabusCoverageRate: number;
  avgMastery: number;
  practicedQuestionCount: number;
  totalAttempts?: number;
  todayAttempts?: number;
  correctAttempts?: number;
  overallAccuracyRate?: number | null;
  bankCompletionRate?: number;
  inScopeQuestionCount: number;
  outOfScopeQuestionCount: number;
  unpracticedMustExamCount: number;
  unpracticedMustExamList: Array<{ id: string; name: string }>;
  weakKpCount: number;
  weakKpList: Array<{ id: string; name: string; mastery: number }>;
  needsReviewKpCount: number;
  activeMistakes: number;
  dueRetestMistakes: number;
  dueFlashcards: number;
  studyMinutes?: number;
  todayStudyMinutes?: number;
  lastActivityText?: string;
  lastActivityAt?: string;
  lastActivityTab?: string;
  lastActivityParams?: Record<string, unknown>;
  nextAction?: { label: string; tab: string; params?: Record<string, unknown> };
  latestMock: {
    id: string;
    title: string;
    earnedScore: number;
    totalScore: number;
    status: string;
    submittedAt: string;
  } | null;
  bankCompletenessScore: number | null;
  bankCompletenessBreakdown?: {
    mockReadinessPct: number;
    targetReadinessPct: number;
    kpCoveragePct: number;
    formula: string;
  };
  kpAssociationRate: number | null;
  kpConfirmedQuestionCount?: number;
  kpValidQuestionCount?: number;
  kpPendingReviewCount?: number;
  kpUnlinkedCount?: number;
  kpNoMatchCount?: number;
  kpCoverageRate?: number | null;
  kpEmptyCount?: number;
  publicBankStats?: {
    validQuestions: number;
    confirmedQuestions: number;
    associationRate: number | null;
  };
  privateBankStats?: {
    validQuestions: number;
    confirmedQuestions: number;
    associationRate: number | null;
  };
  suggestedMinutes: number;
}

interface PlanTask {
  id: string;
  courseId: string;
  courseName: string;
  taskType: string;
  title: string;
  description: string;
  estimatedMinutes: number;
  targetTab: string;
  targetParams: Record<string, unknown>;
  priorityScore: number;
  status: 'pending' | 'in_progress' | 'completed' | 'rescheduled' | 'skipped';
  completedAt: string | null;
}

interface StudyPlan {
  id: string;
  planDate: string;
  availableHours: number;
  priorityCourseId: string;
  targetScores: Record<string, number>;
  tasks: PlanTask[];
}

interface CommandCenterData {
  generatedAt: string;
  user?: { id: string; username: string; displayName: string; role: 'admin' | 'student' };
  studySummary?: {
    todayMinutes: number;
    todayQuestions: number;
    totalAttempts?: number;
    correctAttempts?: number;
    overallAccuracyRate?: number | null;
    streakDays?: number;
    todayPlanCompletionRate?: number;
    totalMinutes: number;
    todayTokens?: number;
    todayCost?: number;
    todayCostByCurrency?: Record<string, number>;
    todayUnknownCalls?: number;
  };
  lastActivity?: {
    courseId: string;
    courseName: string;
    tab: string;
    label: string;
    timestamp: string;
    params?: Record<string, unknown>;
  } | null;
  courses: CourseSummary[];
  omittedMustExam: Array<{
    courseId: string;
    courseName: string;
    daysLeft: number | null;
    kpId: string;
    kpName: string;
  }>;
  todayPlan: StudyPlan | null;
  trends7d?: {
    daily: Array<{
      date: string;
      studyMinutes: number;
      questionsPracticed: number;
      accuracyRate: number | null;
    }>;
    courseTimeDistribution: Array<{
      courseId: string;
      courseName: string;
      profileKey: string;
      studyMinutes: number;
      practicedQuestionCount: number;
      sharePercent: number;
    }>;
    mockScoreTrend: Array<{
      examId: string;
      courseId: string;
      courseName: string;
      title: string;
      date: string;
      earnedScore: number;
      totalScore: number;
      scorePercent: number;
    }>;
  };
}

interface CommandCenterViewProps {
  activeCourseId: string | null;
  isAdmin?: boolean;
  onSelectCourse: (courseId: string) => void;
  onJump: (courseId: string, tab: string, params?: Record<string, unknown>) => void;
  onRefreshCourses: () => void;
}

interface SubjectTheme {
  icon: React.FC<{ className?: string }>;
  iconBg: string;
  iconText: string;
  barColor: string;
  accentBorder: string;
  softBg: string;
  badgeText: string;
  hex: string;
}

function getSubjectTheme(profileKey: string): SubjectTheme {
  switch (profileKey) {
    case 'xi_thought':
    case 'xishixiang':
      return {
        icon: BookOpen,
        iconBg: 'bg-rose-100',
        iconText: 'text-rose-700',
        barColor: 'bg-rose-500',
        accentBorder: 'border-t-rose-500',
        softBg: 'bg-rose-50/70',
        badgeText: 'text-rose-700',
        hex: '#f43f5e',
      };
    case 'network':
      return {
        icon: Network,
        iconBg: 'bg-sky-100',
        iconText: 'text-sky-700',
        barColor: 'bg-sky-500',
        accentBorder: 'border-t-sky-500',
        softBg: 'bg-sky-50/70',
        badgeText: 'text-sky-700',
        hex: '#0ea5e9',
      };
    case 'uml':
      return {
        icon: GitBranch,
        iconBg: 'bg-violet-100',
        iconText: 'text-violet-700',
        barColor: 'bg-violet-500',
        accentBorder: 'border-t-violet-500',
        softBg: 'bg-violet-50/70',
        badgeText: 'text-violet-700',
        hex: '#8b5cf6',
      };
    case 'stl':
      return {
        icon: Code2,
        iconBg: 'bg-emerald-100',
        iconText: 'text-emerald-700',
        barColor: 'bg-emerald-500',
        accentBorder: 'border-t-emerald-500',
        softBg: 'bg-emerald-50/70',
        badgeText: 'text-emerald-700',
        hex: '#10b981',
      };
    default:
      return {
        icon: GraduationCap,
        iconBg: 'bg-indigo-100',
        iconText: 'text-indigo-700',
        barColor: 'bg-indigo-500',
        accentBorder: 'border-t-indigo-500',
        softBg: 'bg-indigo-50/70',
        badgeText: 'text-indigo-700',
        hex: '#6366f1',
      };
  }
}

function stripDuplicateCoursePrefix(title: string, courseName: string): string {
  const prefix1 = `${courseName}：`;
  const prefix2 = `${courseName}:`;
  if (title.startsWith(prefix1)) return title.slice(prefix1.length).trim();
  if (title.startsWith(prefix2)) return title.slice(prefix2.length).trim();
  return title;
}

export const CommandCenterView: React.FC<CommandCenterViewProps> = ({
  activeCourseId,
  isAdmin = false,
  onSelectCourse,
  onJump,
  onRefreshCourses,
}) => {
  const [data, setData] = useState<CommandCenterData | null>(null);
  const [loading, setLoading] = useState(true);
  const [availableHours, setAvailableHours] = useState(4);
  const [priorityCourseId, setPriorityCourseId] = useState('');
  const [targetScores, setTargetScores] = useState<Record<string, number>>({});
  const [generatingPlan, setGeneratingPlan] = useState(false);
  const [planConfigOpen, setPlanConfigOpen] = useState(false);
  const [showAllOmitted, setShowAllOmitted] = useState(false);
  const [repairingId, setRepairingId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await studyPlanApi.getCommandCenter<CommandCenterData>();
      setData(res);
      const scores: Record<string, number> = {};
      for (const c of res.courses) scores[c.courseId] = c.targetScore || 88;
      setTargetScores((prev) => ({ ...scores, ...prev }));
      if (res.todayPlan) {
        setAvailableHours(res.todayPlan.availableHours || 4);
        setPriorityCourseId(res.todayPlan.priorityCourseId || '');
      }
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleGeneratePlan = async (replanRemainingOnly = false) => {
    setGeneratingPlan(true);
    setBanner(null);
    try {
      const plan = await studyPlanApi.generateDailyPlan<StudyPlan>({
        availableHours,
        priorityCourseId,
        targetScores,
        replanRemainingOnly,
      });
      setData((prev) => (prev ? { ...prev, todayPlan: plan } : prev));
      setPlanConfigOpen(false);
      setBanner({
        type: 'ok',
        text: replanRemainingOnly
          ? `已根据剩余时间重新规划未完成任务（共 ${plan.tasks.length} 项）！`
          : `已结合考试倒计时、考纲薄弱点与遗忘曲线生成今日计划（共 ${plan.tasks.length} 项，总计 ${plan.tasks.reduce((s, t) => s + t.estimatedMinutes, 0)} 分钟）！`,
      });
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setGeneratingPlan(false);
    }
  };

  const handleToggleTask = async (task: PlanTask) => {
    const nextStatus = task.status === 'completed' ? 'pending' : 'completed';
    await studyPlanApi.updateTaskStatus(task.id, nextStatus);
    setData((prev) =>
      prev && prev.todayPlan
        ? {
            ...prev,
            todayPlan: {
              ...prev.todayPlan,
              tasks: prev.todayPlan.tasks.map((t) =>
                t.id === task.id
                  ? { ...t, status: nextStatus, completedAt: nextStatus === 'completed' ? new Date().toISOString() : null }
                  : t
              ),
            },
          }
        : prev
    );
  };

  const handleRescheduleTask = async (task: PlanTask) => {
    await studyPlanApi.updateTaskStatus(task.id, 'rescheduled');
    setData((prev) =>
      prev && prev.todayPlan
        ? {
            ...prev,
            todayPlan: {
              ...prev.todayPlan,
              tasks: prev.todayPlan.tasks.map((t) => (t.id === task.id ? { ...t, status: 'rescheduled' } : t)),
            },
          }
        : prev
    );
  };

  const handleRepairCourse = async (courseId: string, courseName: string) => {
    setRepairingId(courseId);
    setBanner(null);
    try {
      const res = await masteryApi.repairAll<{ report: { associationRate: number | null }; tax: { totalKPs: number }; outOfScope: number }>(courseId);
      setBanner({
        type: 'ok',
        text: `《${courseName}》一键检查修复完成：知识点 ${res.tax.totalKPs} 个，有效题关联率 ${res.report.associationRate !== null ? `${res.report.associationRate}%` : '暂无数据'}，已过滤超纲题 ${res.outOfScope} 道。`,
      });
      await load();
      onRefreshCourses();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setRepairingId(null);
    }
  };

  const handleBackup = async () => {
    try {
      const res = await masteryApi.createSystemBackup();
      setBanner({ type: 'ok', text: `数据库一致性备份已创建：${res.backupPath}` });
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    }
  };

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center py-24 text-slate-400 text-sm">
        <Loader2 className="h-5 w-5 animate-spin mr-2" /> 正在聚合我的复习书架考情与真实作答数据...
      </div>
    );
  }

  const courses = data?.courses || [];
  const plan = data?.todayPlan;
  const totalPlanMins = (plan?.tasks || []).reduce((s, t) => s + t.estimatedMinutes, 0);
  const completedPlanCount = (plan?.tasks || []).filter((t) => t.status === 'completed').length;
  const totalPlanCount = plan?.tasks?.length || 0;
  const planProgressPct = totalPlanCount > 0 ? Math.round((completedPlanCount / totalPlanCount) * 100) : 0;

  // Earliest upcoming exam for dark banner countdown
  const nearestExam = [...courses]
    .filter((c) => c.daysLeft !== null && c.daysLeft >= 0)
    .sort((a, b) => (a.daysLeft ?? 999) - (b.daysLeft ?? 999))[0];

  const omittedAll = data?.omittedMustExam || [];
  const visibleOmitted = showAllOmitted ? omittedAll : omittedAll.slice(0, 3);

  const daily7d = data?.trends7d?.daily || [];
  const courseTimeDist = data?.trends7d?.courseTimeDistribution || [];
  const mockScoreTrend = data?.trends7d?.mockScoreTrend || [];

  return (
    <div className="space-y-5">
      {/* 1. Original Dark Gradient Hero Banner — Enriched with Resume, Task Progress & Nearest Exam */}
      <div className="rounded-2xl bg-gradient-to-br from-slate-900 via-indigo-950 to-slate-900 p-5 sm:p-6 text-white shadow-md space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-0.5 text-[11px] font-semibold text-indigo-200">
                <Flame className="h-3.5 w-3.5 text-amber-400" /> 期末冲刺 85～90+ 作战中心
              </span>
              {nearestExam && (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-400/20 border border-amber-300/30 px-3 py-0.5 text-[11px] font-bold text-amber-200">
                  <Calendar className="h-3 w-3" /> 最近开考：{nearestExam.name} ·{' '}
                  {nearestExam.daysLeft === 0 ? '今日开考' : `倒计时 ${nearestExam.daysLeft} 天`}（{nearestExam.examDate}）
                </span>
              )}
            </div>
            <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight">
              {data?.user?.displayName ? `${data.user.displayName} 的` : ''}全科复习态势与今日提分作战图
            </h1>
            <p className="text-xs text-slate-300">
              当前账号独立进度 ｜ 累计刷题{' '}
              <strong className="text-white">{data?.studySummary?.totalAttempts ?? 0} 次</strong>（今日{' '}
              <strong className="text-emerald-300">{data?.studySummary?.todayQuestions ?? 0} 次</strong>）· 总正确率{' '}
              <strong className="text-sky-300">
                {data?.studySummary?.overallAccuracyRate !== null && data?.studySummary?.overallAccuracyRate !== undefined
                  ? `${data.studySummary.overallAccuracyRate}%`
                  : '暂无数据'}
              </strong>
              {' · '}连续学习 <strong className="text-amber-300">{data?.studySummary?.streakDays ?? 0} 天</strong> · 今日{' '}
              <strong className="text-amber-200">{data?.studySummary?.todayMinutes ?? 0} 分钟</strong>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {isAdmin && (
              <button
                onClick={handleBackup}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/20 bg-white/10 px-3 py-2 text-xs font-semibold text-white hover:bg-white/20 transition"
              >
                <DatabaseBackup className="h-3.5 w-3.5" /> 立即备份数据库
              </button>
            )}
            <button
              onClick={load}
              className="inline-flex items-center gap-1.5 rounded-xl bg-white/15 border border-white/20 px-3 py-2 text-xs font-semibold text-white hover:bg-white/25 transition"
            >
              <RefreshCw className="h-3.5 w-3.5" /> 刷新实时统计
            </button>
          </div>
        </div>

        {/* Embedded Quick-Resume + Today Task Progress Bar */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 rounded-xl bg-white/10 border border-white/15 p-3.5 backdrop-blur-xs">
          <div className="lg:col-span-7 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-indigo-200">
                <History className="h-3.5 w-3.5" /> 最近学习内容
              </div>
              <div className="mt-0.5 text-sm font-bold text-white truncate">
                {data?.lastActivity?.label || '尚未记录学习足迹，选择下方任意科目即可开始'}
              </div>
            </div>
            {data?.lastActivity && (
              <button
                onClick={() => onJump(data.lastActivity!.courseId, data.lastActivity!.tab, data.lastActivity!.params)}
                className="shrink-0 inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 px-4 py-2 text-xs font-bold text-white shadow-sm transition"
              >
                <Play className="h-3.5 w-3.5 fill-white" /> 继续上次学习
              </button>
            )}
          </div>

          <div className="lg:col-span-5 lg:border-l lg:border-white/15 lg:pl-4 flex flex-col justify-center gap-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-semibold text-indigo-200">今日任务完成进度</span>
              <span className="font-bold text-white">
                {totalPlanCount > 0 ? `${completedPlanCount} / ${totalPlanCount} 项（${planProgressPct}%）` : '尚未生成今日计划'}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-white/15">
              <div
                className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-teal-300 transition-all duration-300"
                style={{ width: `${planProgressPct}%` }}
              />
            </div>
          </div>
        </div>
      </div>

      {banner && (
        <div
          className={`rounded-xl border px-4 py-2.5 text-xs font-medium ${
            banner.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {banner.text}
        </div>
      )}

      {/* 2. Compact Today's Actionable Review Plan right below Hero Banner */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-sm font-extrabold text-slate-900 flex items-center gap-1.5">
              <Clock className="h-4 w-4 text-indigo-600" /> 今日可执行复习计划
            </h2>
            {plan && plan.tasks.length > 0 && (
              <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-700">
                已完成 {completedPlanCount}/{plan.tasks.length} · 预计 {totalPlanMins} 分钟
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              onClick={() => setPlanConfigOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              {planConfigOpen ? '收起参数' : `时长 ${availableHours}h / 参数`}
            </button>
            <button
              onClick={() => handleGeneratePlan(false)}
              disabled={generatingPlan}
              className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {generatingPlan ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              {plan && plan.tasks.length > 0 ? '重新生成' : '生成今日计划'}
            </button>
            {plan && plan.tasks.some((t) => t.status !== 'completed') && (
              <button
                onClick={() => handleGeneratePlan(true)}
                disabled={generatingPlan}
                className="rounded-xl border border-indigo-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-50"
                title="保留已完成任务，重新规划剩余可用时间"
              >
                重排剩余
              </button>
            )}
          </div>
        </div>

        {/* Collapsible Plan Generator Controls */}
        {planConfigOpen && (
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3 rounded-xl bg-slate-50 border border-slate-200/80 p-3.5 text-xs">
            <div className="md:col-span-2">
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">今日可用时长 (小时)</label>
              <input
                type="number"
                min={0.5}
                max={12}
                step={0.5}
                value={availableHours}
                onChange={(e) => setAvailableHours(Number(e.target.value) || 3)}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-bold"
              />
            </div>

            <div className="md:col-span-3">
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">希望优先冲刺课程</label>
              <select
                value={priorityCourseId}
                onChange={(e) => setPriorityCourseId(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5"
              >
                <option value="">自动按最近考试时间优先</option>
                {courses.map((c) => (
                  <option key={c.courseId} value={c.courseId}>
                    {c.name} {c.examDate ? `(${c.examDate})` : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="md:col-span-7">
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">各科目标分数</label>
              <div className="flex flex-wrap gap-2">
                {courses.map((c) => (
                  <div
                    key={c.courseId}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1"
                  >
                    <span className="text-slate-700 font-medium whitespace-nowrap">{c.name}</span>
                    <input
                      type="number"
                      min={60}
                      max={100}
                      value={targetScores[c.courseId] ?? c.targetScore ?? 88}
                      onChange={(e) =>
                        setTargetScores((p) => ({ ...p, [c.courseId]: Number(e.target.value) || 88 }))
                      }
                      className="w-11 text-center font-bold text-indigo-700 border-l border-slate-100 pl-1 focus:outline-none"
                    />
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Compact Task List */}
        {!plan || plan.tasks.length === 0 ? (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-xl border border-dashed border-slate-200 bg-slate-50/60 px-4 py-3 text-xs text-slate-500">
            <span>综合考试日期紧迫度、分值权重、未练必考点与遗忘曲线自动排程，严格不超时。</span>
            <button
              onClick={() => handleGeneratePlan(false)}
              className="shrink-0 font-bold text-indigo-600 hover:underline"
            >
              立即生成今日清单 →
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
            {plan.tasks.map((task) => {
              const done = task.status === 'completed';
              const rescheduled = task.status === 'rescheduled';
              const cleanTitle = stripDuplicateCoursePrefix(task.title, task.courseName);
              return (
                <div
                  key={task.id}
                  className={`flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 transition ${
                    done
                      ? 'border-slate-100 bg-slate-50/70 opacity-60'
                      : 'border-slate-200/80 bg-white hover:border-indigo-200'
                  }`}
                >
                  <div className="flex items-start gap-2.5 min-w-0">
                    <button
                      onClick={() => handleToggleTask(task)}
                      className={`mt-0.5 flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-md border transition ${
                        done
                          ? 'border-emerald-500 bg-emerald-500 text-white'
                          : 'border-slate-300 bg-white hover:border-indigo-500'
                      }`}
                      title={done ? '标为未完成' : '标为已完成'}
                    >
                      {done && <CheckCircle2 className="h-3 w-3" />}
                    </button>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-bold text-indigo-700 shrink-0">
                          {task.courseName}
                        </span>
                        <span className={`text-xs font-bold truncate ${done ? 'line-through text-slate-400' : 'text-slate-900'}`}>
                          {cleanTitle}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 text-[11px] text-slate-500">
                        <span className="font-mono text-slate-600">约 {task.estimatedMinutes} 分钟</span>
                        {rescheduled && <span className="text-amber-700 font-semibold">· 已延后</span>}
                        <span className="truncate hidden sm:inline">· {task.description}</span>
                      </div>
                    </div>
                  </div>

                  {!done && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => onJump(task.courseId, task.targetTab, task.targetParams)}
                        className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-indigo-600 transition"
                      >
                        <Play className="h-3 w-3" /> 开始
                      </button>
                      <button
                        onClick={() => handleRescheduleTask(task)}
                        className="rounded-lg border border-slate-200 px-2 py-1.5 text-[11px] text-slate-500 hover:bg-slate-100"
                        title="延后重排"
                      >
                        延后
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 3. Softened Omitted Must-Exam Alert (Default Top 3 + Total Count + Expand All) */}
      {omittedAll.length > 0 && (
        <div className="rounded-2xl border border-slate-200 border-l-4 border-l-rose-500 bg-white px-4 py-3.5 shadow-xs space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold text-slate-800">
              <AlertTriangle className="h-4 w-4 text-rose-500 shrink-0" />
              <span>必考知识点遗漏预警</span>
              <span className="rounded-full bg-rose-50 border border-rose-200 px-2 py-0.5 text-[11px] font-extrabold text-rose-700">
                共 {omittedAll.length} 项未做题检验
              </span>
            </div>
            {omittedAll.length > 3 && (
              <button
                onClick={() => setShowAllOmitted((v) => !v)}
                className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-700"
              >
                {showAllOmitted ? (
                  <>
                    收起 <ChevronUp className="h-3.5 w-3.5" />
                  </>
                ) : (
                  <>
                    展开全部 ({omittedAll.length}) <ChevronDown className="h-3.5 w-3.5" />
                  </>
                )}
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            {visibleOmitted.map((item) => (
              <button
                key={`${item.courseId}-${item.kpId}`}
                onClick={() => onJump(item.courseId, 'drill', { kpId: item.kpId })}
                className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-rose-50/35 px-3 py-2 text-left text-xs hover:border-rose-300 hover:bg-rose-50/70 transition"
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-700 shrink-0">
                    {item.courseName}
                  </span>
                  <span className="font-semibold text-slate-800 truncate">{item.kpName}</span>
                </div>
                <ArrowRight className="h-3.5 w-3.5 text-rose-500 shrink-0" />
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 4. Four-Course Side-by-Side Cards (Subject Themes, Progress Bars, Uniform Height, Full Data) */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-stretch">
        {courses.map((c) => {
          const isSelected = c.courseId === activeCourseId;
          const theme = getSubjectTheme(c.profileKey);
          const SubjectIcon = theme.icon;
          const urgencyBadge =
            c.daysLeft === null
              ? '未设日期'
              : c.daysLeft < 0
                ? '已过考期'
                : c.daysLeft === 0
                  ? '今日开考'
                  : `距考 ${c.daysLeft} 天`;

          const masteryBarColor =
            c.avgMastery >= 75 ? 'bg-emerald-500' : c.avgMastery >= 45 ? 'bg-amber-500' : 'bg-rose-500';
          const masteryTextColor =
            c.avgMastery >= 75 ? 'text-emerald-600' : c.avgMastery >= 45 ? 'text-amber-600' : 'text-rose-600';

          return (
            <div
              key={c.courseId}
              className={`flex flex-col h-full rounded-2xl border border-t-4 ${theme.accentBorder} bg-white p-5 shadow-xs transition ${
                isSelected ? 'border-indigo-300 ring-2 ring-indigo-100/80' : 'border-slate-200 hover:border-slate-300'
              }`}
            >
              {/* Card Header */}
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-3 min-w-0">
                  <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${theme.iconBg} ${theme.iconText}`}>
                    <SubjectIcon className="h-5 w-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h2
                        onClick={() => onSelectCourse(c.courseId)}
                        className="text-base font-extrabold text-slate-900 cursor-pointer hover:text-indigo-600"
                      >
                        {c.name}
                      </h2>
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold ${
                          c.daysLeft !== null && c.daysLeft <= 7
                            ? 'bg-rose-100 text-rose-700'
                            : `${theme.softBg} ${theme.badgeText}`
                        }`}
                      >
                        <Calendar className="h-3 w-3" /> {c.examDate || '未设'} · {urgencyBadge}
                      </span>
                      <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                        目标 {c.targetScore} 分
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 mt-1 line-clamp-1" title={c.examScopeSummary}>
                      范围：{c.examScopeSummary || '请在「考点地图 → 考试范围」确认考纲'}
                    </p>
                  </div>
                </div>

                {isAdmin && (
                  <button
                    onClick={() => handleRepairCourse(c.courseId, c.name)}
                    disabled={repairingId === c.courseId}
                    className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-indigo-50 hover:text-indigo-700 hover:border-indigo-200 disabled:opacity-50"
                    title="同步考纲知识点、执行范围过滤、批量修复题目关联并重算掌握率"
                  >
                    {repairingId === c.courseId ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                    )}
                    体检修复
                  </button>
                )}
              </div>

              {/* Visual Progress Bars: Distinct Personal Mastery vs Bank Resource Quality */}
              <div className="mt-4 space-y-3">
                {/* 1. Personal Study Progress (Strictly per-user) */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                    <span>我的学习进度</span>
                    <span>仅统计当前账号</span>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div
                      className="space-y-1"
                      title="个人考纲覆盖率：当前账号至少练过 1 道题的知识点占全部考点的比例"
                    >
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-slate-600 font-medium">考纲覆盖</span>
                        <span className="font-extrabold text-slate-900">{c.syllabusCoverageRate}%</span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                        <div className={`h-full rounded-full ${theme.barColor}`} style={{ width: `${Math.min(100, c.syllabusCoverageRate)}%` }} />
                      </div>
                    </div>

                    <div
                      className="space-y-1"
                      title="个人综合掌握度：基于当前账号有效作答的正确率、独立做题覆盖面、间隔复测与遗忘曲线加权计算"
                    >
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-slate-600 font-medium">知识掌握</span>
                        <span className={`font-extrabold ${masteryTextColor}`}>{c.avgMastery}%</span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                        <div className={`h-full rounded-full ${masteryBarColor}`} style={{ width: `${Math.min(100, c.avgMastery)}%` }} />
                      </div>
                    </div>
                  </div>
                  {(c.kpTotalCount ?? c.totalKps) > 0 && (
                    <button
                      type="button"
                      onClick={() => onJump(c.courseId, 'kpmap', { subTab: 'constellation' })}
                      className="group flex w-full items-center justify-between gap-2 rounded-lg border border-violet-100 bg-violet-50/55 px-2.5 py-1.5 text-[11px] hover:border-violet-300 hover:bg-violet-50 transition"
                      title="点击打开交互式知识星图：统计当前账号已通过阅读、看刷或正式做题点亮的知识点进度"
                    >
                      <span className="inline-flex items-center gap-1.5 font-semibold text-violet-800">
                        <Orbit className="h-3.5 w-3.5 text-violet-600" />
                        知识星图已点亮 {c.kpLitCount ?? 0}/{c.kpTotalCount ?? c.totalKps}
                      </span>
                      <span className="inline-flex items-center gap-1 font-bold text-violet-700 group-hover:translate-x-0.5 transition">
                        {c.kpLearningCoverageRate ?? 0}% · 进入星图 <ArrowRight className="h-3 w-3" />
                      </span>
                    </button>
                  )}
                </div>

                {/* 2. Bank Resource Quality: Two Independent Clickable Progress Bars */}
                {(() => {
                  const completenessVal = c.bankCompletenessScore;
                  const assocVal = c.kpAssociationRate;
                  const validCnt = c.kpValidQuestionCount ?? c.inScopeQuestionCount;
                  const confirmedCnt = c.kpConfirmedQuestionCount ?? 0;
                  const bd = c.bankCompletenessBreakdown;
                  const completenessTooltip =
                    completenessVal === null
                      ? '当前课程有效题库为空（暂无数据）。点击进入题库健康中心导入或补齐题目。'
                      : `题库完整度 ${completenessVal}%（点击进入题库健康中心）\n计算口径：${bd?.formula || '模考组卷能力 60% + 专项目标储备 25% + 重点知识点覆盖 15%'}${
                          bd ? `\n当前明细：组卷就绪 ${bd.mockReadinessPct}% · 专项储备 ${bd.targetReadinessPct}% · 必考覆盖 ${bd.kpCoveragePct}%` : ''
                        }`;
                  const assocTooltip =
                    assocVal === null
                      ? '当前课程有效题库为空（暂无数据）。点击进入知识点关联管理中心。'
                      : `知识点关联率 ${assocVal}%（${confirmedCnt}/${validCnt}，点击进入知识点关联管理中心）\n计算口径：至少关联 1 个已确认知识点的有效题数 ÷ 有效考纲题总数（一题多点仅计 1 次，已排除超纲与停用题）\n当前明细：待审核 ${c.kpPendingReviewCount ?? 0} 题 · 未关联 ${c.kpUnlinkedCount ?? 0} 题 · 无对应考点 ${c.kpNoMatchCount ?? 0} 题${
                          c.publicBankStats ? `\n分库统计：公共题库 ${c.publicBankStats.confirmedQuestions}/${c.publicBankStats.validQuestions}` : ''
                        }${
                          c.privateBankStats && c.privateBankStats.validQuestions > 0
                            ? ` · 我的私人题库 ${c.privateBankStats.confirmedQuestions}/${c.privateBankStats.validQuestions}`
                            : ''
                        }`;

                  const completenessBarCls =
                    completenessVal === null
                      ? 'bg-slate-300'
                      : completenessVal >= 85
                        ? 'bg-slate-700'
                        : completenessVal >= 60
                          ? 'bg-amber-500'
                          : 'bg-rose-500';
                  const assocBarCls =
                    assocVal === null
                      ? 'bg-slate-300'
                      : assocVal >= 90
                        ? 'bg-emerald-500'
                        : assocVal >= 65
                          ? 'bg-indigo-500'
                          : 'bg-amber-500';

                  return (
                    <div className="rounded-xl border border-slate-100 bg-slate-50/75 px-3 py-2.5 space-y-2">
                      <div className="flex items-center justify-between text-[10px] font-semibold text-slate-400">
                        <span>题库资源质量（点击可管理）</span>
                        <span>
                          公共 {c.publicBankStats?.validQuestions ?? validCnt} 题
                          {(c.privateBankStats?.validQuestions ?? 0) > 0 ? ` · 私人 ${c.privateBankStats!.validQuestions} 题` : ''}
                        </span>
                      </div>

                      {/* Bar 1: Bank Completeness */}
                      <button
                        type="button"
                        onClick={() => onJump(c.courseId, 'kpmap', { subTab: 'health' })}
                        title={completenessTooltip}
                        className="group block w-full text-left space-y-1 rounded-lg -mx-1 px-1 py-0.5 hover:bg-white/90 transition"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="inline-flex items-center gap-1 text-slate-600 font-semibold group-hover:text-indigo-700">
                            题库完整度
                            <Info className="h-3 w-3 text-slate-400 group-hover:text-indigo-500" />
                          </span>
                          <span className="font-extrabold tabular-nums text-slate-800">
                            {completenessVal !== null ? `${completenessVal}%` : '暂无数据'}
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-slate-200/80 overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all duration-300 ${completenessBarCls}`}
                            style={{ width: `${completenessVal !== null ? Math.min(100, completenessVal) : 0}%` }}
                          />
                        </div>
                      </button>

                      {/* Bar 2: Knowledge Point Association Rate */}
                      <button
                        type="button"
                        onClick={() => onJump(c.courseId, 'kpmap', { subTab: 'links' })}
                        title={assocTooltip}
                        className="group block w-full text-left space-y-1 rounded-lg -mx-1 px-1 py-0.5 hover:bg-white/90 transition"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="inline-flex items-center gap-1 text-slate-600 font-semibold group-hover:text-indigo-700">
                            知识点关联率
                            <Info className="h-3 w-3 text-slate-400 group-hover:text-indigo-500" />
                          </span>
                          <span className="inline-flex items-center gap-2 tabular-nums">
                            {validCnt > 0 && (
                              <span className="text-[11px] font-semibold text-slate-500">
                                {confirmedCnt}/{validCnt}
                              </span>
                            )}
                            <span
                              className={`font-extrabold ${
                                assocVal === null
                                  ? 'text-slate-400'
                                  : assocVal >= 90
                                    ? 'text-emerald-600'
                                    : assocVal >= 65
                                      ? 'text-indigo-700'
                                      : 'text-amber-600'
                              }`}
                            >
                              {assocVal !== null ? `${assocVal}%` : '暂无数据'}
                            </span>
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-slate-200/80 overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all duration-300 ${assocBarCls}`}
                            style={{ width: `${assocVal !== null ? Math.min(100, assocVal) : 0}%` }}
                          />
                        </div>
                      </button>
                    </div>
                  );
                })()}
              </div>

              {/* Clean Borderless 5-Metric Key Strip */}
              <div className="mt-3.5 grid grid-cols-5 divide-x divide-slate-100 rounded-xl bg-slate-50/90 py-2 text-center">
                <div className="px-1">
                  <div className="text-[10px] text-slate-500">已练/考纲</div>
                  <div className="text-xs font-extrabold text-slate-900 mt-0.5">
                    {c.practicedQuestionCount}/{c.inScopeQuestionCount}
                  </div>
                </div>
                <div className="px-1">
                  <div className="text-[10px] text-slate-500">正确率</div>
                  <div className="text-xs font-extrabold text-sky-700 mt-0.5">
                    {c.overallAccuracyRate !== null && c.overallAccuracyRate !== undefined ? `${c.overallAccuracyRate}%` : '暂无数据'}
                  </div>
                </div>
                <div className="px-1">
                  <div className="text-[10px] text-slate-500">待复测错题</div>
                  <div className={`text-xs font-extrabold mt-0.5 ${c.activeMistakes > 0 ? 'text-rose-600' : 'text-slate-700'}`}>
                    {c.activeMistakes}
                  </div>
                </div>
                <div className="px-1">
                  <div className="text-[10px] text-slate-500">最近模考</div>
                  <div className="text-xs font-extrabold text-slate-800 mt-0.5">
                    {c.latestMock ? `${c.latestMock.earnedScore}/${c.latestMock.totalScore}` : '未考'}
                  </div>
                </div>
                <div className="px-1">
                  <div className="text-[10px] text-slate-500">今日/建议</div>
                  <div className="text-xs font-extrabold text-indigo-700 mt-0.5">
                    {c.todayStudyMinutes ?? 0}/{c.suggestedMinutes}m
                  </div>
                </div>
              </div>

              {/* Recent Study & Next Recommended Action */}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 border-t border-slate-100 pt-2.5">
                <span className="truncate max-w-[55%]" title={c.lastActivityText}>
                  最近：<strong className="font-medium text-slate-700">{c.lastActivityText || '尚未开始'}</strong>
                </span>
                {c.nextAction && (
                  <button
                    onClick={() => onJump(c.courseId, c.nextAction!.tab, c.nextAction!.params)}
                    className={`inline-flex items-center gap-1 rounded-lg ${theme.softBg} px-2 py-0.5 font-bold ${theme.badgeText} hover:opacity-85 transition`}
                  >
                    下一步：{c.nextAction.label} <ArrowRight className="h-3 w-3" />
                  </button>
                )}
              </div>

              {/* Colorful Quick-Action Footer (Pinned to bottom for uniform alignment) */}
              <div className="mt-auto pt-3 flex flex-wrap gap-1.5">
                <button
                  onClick={() => onJump(c.courseId, 'specialty')}
                  className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                >
                  <Compass className="h-3.5 w-3.5" /> 提分专项
                </button>
                <button
                  onClick={() => onJump(c.courseId, 'drill')}
                  className="inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1.5 text-xs font-semibold text-sky-800 hover:bg-sky-100"
                >
                  <Target className="h-3.5 w-3.5 text-sky-600" /> 刷题
                </button>
                <button
                  onClick={() => onJump(c.courseId, 'kpmap')}
                  className="inline-flex items-center gap-1 rounded-lg border border-violet-200 bg-violet-50 px-2.5 py-1.5 text-xs font-semibold text-violet-800 hover:bg-violet-100"
                >
                  <Layers className="h-3.5 w-3.5 text-violet-600" /> 考点地图
                </button>
                <button
                  onClick={() => onJump(c.courseId, 'memorize')}
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
                >
                  <BookOpen className="h-3.5 w-3.5 text-emerald-600" /> 背诵
                  {c.dueFlashcards > 0 && (
                    <span className="rounded bg-emerald-200/80 px-1 text-[10px] font-bold text-emerald-900">{c.dueFlashcards}</span>
                  )}
                </button>
                <button
                  onClick={() => onJump(c.courseId, 'mistakes')}
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs font-semibold text-rose-800 hover:bg-rose-100"
                >
                  <AlertTriangle className="h-3.5 w-3.5 text-rose-600" /> 错题
                  {c.dueRetestMistakes > 0 && (
                    <span className="rounded bg-rose-200/80 px-1 text-[10px] font-bold text-rose-900">{c.dueRetestMistakes}</span>
                  )}
                </button>
                <button
                  onClick={() => onJump(c.courseId, 'mock')}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                >
                  <ClipboardList className="h-3.5 w-3.5 text-slate-500" /> 模考
                </button>
                <button
                  onClick={() => onJump(c.courseId, 'sprint')}
                  className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
                >
                  <Flame className="h-3.5 w-3.5 text-amber-600" /> 冲刺
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* 5. 7-Day Learning Trend, Accuracy Curve, Subject Time Distribution & Mock Score Trend */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* 7-Day Study + Accuracy Dual Chart */}
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-extrabold text-slate-800 flex items-center gap-1.5">
              <TrendingUp className="h-4 w-4 text-indigo-600" /> 近 7 天学习与正确率趋势
            </h3>
            <span className="text-[10px] text-slate-400">柱=题量 · 线=正确率</span>
          </div>

          {daily7d.every((d) => d.questionsPracticed === 0 && d.studyMinutes === 0) ? (
            <div className="flex h-36 items-center justify-center rounded-xl border border-dashed border-slate-200 text-xs text-slate-400">
              近 7 天暂无刷题或学习时长记录
            </div>
          ) : (
            <div className="w-full">
              {(() => {
                const maxQ = Math.max(...daily7d.map((d) => Math.max(d.questionsPracticed, d.studyMinutes)), 1);
                const w = 320;
                const h = 128;
                const padX = 20;
                const padBottom = 20;
                const plotH = h - padBottom - 14;
                const step = (w - padX * 2) / Math.max(1, daily7d.length);
                const accPoints = daily7d
                  .map((d, i) =>
                    d.accuracyRate !== null
                      ? {
                          x: padX + i * step + step / 2,
                          y: 14 + plotH - (d.accuracyRate / 100) * plotH,
                          rate: d.accuracyRate,
                          date: d.date,
                        }
                      : null
                  )
                  .filter((p): p is NonNullable<typeof p> => Boolean(p));

                return (
                  <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-36">
                    {daily7d.map((d, i) => {
                      const cx = padX + i * step + step / 2;
                      const barH = (Math.max(d.questionsPracticed, d.studyMinutes) / maxQ) * plotH;
                      return (
                        <g key={d.date}>
                          <rect
                            x={cx - 10}
                            y={14 + plotH - barH}
                            width={20}
                            height={Math.max(2, barH)}
                            rx={4}
                            fill="#c7d2fe"
                          >
                            <title>{`${d.date}: 刷题 ${d.questionsPracticed} 题 · 学习 ${d.studyMinutes} 分钟${d.accuracyRate !== null ? ` · 正确率 ${d.accuracyRate}%` : ''}`}</title>
                          </rect>
                          <text x={cx} y={h - 4} textAnchor="middle" fontSize="9" fill="#64748b">
                            {d.date.slice(5)}
                          </text>
                        </g>
                      );
                    })}
                    {accPoints.length > 1 && (
                      <path
                        d={accPoints.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')}
                        fill="none"
                        stroke="#10b981"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                      />
                    )}
                    {accPoints.map((p) => (
                      <circle key={p.date} cx={p.x} cy={p.y} r="3.5" fill="#fff" stroke="#10b981" strokeWidth="2">
                        <title>{`${p.date} 正确率: ${p.rate}%`}</title>
                      </circle>
                    ))}
                  </svg>
                );
              })()}
            </div>
          )}
        </div>

        {/* Course Time Distribution */}
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-extrabold text-slate-800 flex items-center gap-1.5">
              <Clock className="h-4 w-4 text-sky-600" /> 各科学习投入分布
            </h3>
            <span className="text-[10px] text-slate-400">累计时长 & 已练题数</span>
          </div>

          <div className="space-y-2.5">
            {courseTimeDist.map((item) => {
              const t = getSubjectTheme(item.profileKey);
              const maxPracticed = Math.max(...courseTimeDist.map((x) => x.practicedQuestionCount), 1);
              const barPct = item.sharePercent > 0 ? item.sharePercent : Math.round((item.practicedQuestionCount / maxPracticed) * 100);
              return (
                <div key={item.courseId} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-700 truncate">{item.courseName}</span>
                    <span className="text-[11px] text-slate-500 shrink-0">
                      <strong className="text-slate-800">{item.studyMinutes}</strong> 分钟 · {item.practicedQuestionCount} 题
                    </span>
                  </div>
                  <div className="h-2 w-full rounded-full bg-slate-100 overflow-hidden">
                    <div className={`h-full rounded-full ${t.barColor}`} style={{ width: `${Math.max(item.studyMinutes > 0 || item.practicedQuestionCount > 0 ? 6 : 0, barPct)}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Mock Exam Score Trend */}
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-extrabold text-slate-800 flex items-center gap-1.5">
              <ClipboardList className="h-4 w-4 text-violet-600" /> 模拟考试成绩趋势
            </h3>
            <span className="text-[10px] text-slate-400">得分率 %</span>
          </div>

          {mockScoreTrend.length === 0 ? (
            <div className="flex h-36 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-200 text-xs text-slate-400">
              <span>尚未完成全真模拟卷</span>
              {courses[0] && (
                <button
                  onClick={() => onJump(courses[0].courseId, 'mock')}
                  className="rounded-lg bg-indigo-50 px-3 py-1 font-bold text-indigo-700 hover:bg-indigo-100"
                >
                  去考第一套模拟卷 →
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-2 max-h-36 overflow-y-auto pr-1">
              {mockScoreTrend.slice(-5).reverse().map((m) => (
                <button
                  key={m.examId}
                  onClick={() => onJump(m.courseId, 'mock', { examId: m.examId })}
                  className="w-full flex items-center justify-between gap-2 rounded-xl border border-slate-100 bg-slate-50/70 px-3 py-2 text-left hover:border-indigo-200 hover:bg-indigo-50/30 transition"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
                      <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] text-indigo-700 shrink-0">
                        {m.courseName}
                      </span>
                      <span className="truncate">{m.title}</span>
                    </div>
                    <div className="text-[10px] text-slate-400 mt-0.5">{m.date}</div>
                  </div>
                  <div className="text-right shrink-0">
                    <div
                      className={`text-sm font-extrabold ${
                        m.scorePercent >= 85 ? 'text-emerald-600' : m.scorePercent >= 60 ? 'text-amber-600' : 'text-rose-600'
                      }`}
                    >
                      {m.earnedScore}/{m.totalScore}
                    </div>
                    <div className="text-[10px] text-slate-500">{m.scorePercent}%</div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
