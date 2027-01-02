import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  Check,
  CheckCircle2,
  Coins,
  Database,
  Flag,
  Globe,
  Loader2,
  Lock,
  Settings,
  Shield,
  Sparkles,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { adminApi } from '../api';
import { RichContent } from '../../../components/RichContent';
import type { QuestionFeedbackItem } from '../../../shared/types';
import { AdminCommentModerationPanel, commentsApi } from '../../comments';

const REASON_LABELS: Record<string, string> = {
  wrong_answer: '标准答案有误',
  unclear: '题干/选项歧义',
  out_of_scope: '超出考纲范围',
  duplicate: '重复题目',
  typo: '公式/排版错误',
  other: '其他问题',
};

interface AdminHubViewProps {
  onOpenSettings: () => void;
  onOpenUsersModal: () => void;
  onOpenAiUsage: () => void;
  onRefreshShelf: () => Promise<void> | void;
}

type AdminOverviewData = Awaited<ReturnType<typeof adminApi.getCoursesOverview>>;
type CourseMemberItem = Awaited<ReturnType<typeof adminApi.listCourseMembers>>[number];

export const AdminHubView: React.FC<AdminHubViewProps> = ({
  onOpenSettings,
  onOpenUsersModal,
  onOpenAiUsage,
  onRefreshShelf,
}) => {
  const [tab, setTab] = useState<'courses' | 'publish_queue' | 'question_queue' | 'feedback_queue' | 'comments_mod' | 'accounts'>('courses');
  const [data, setData] = useState<AdminOverviewData | null>(null);
  const [feedbacks, setFeedbacks] = useState<QuestionFeedbackItem[]>([]);
  const [openFeedbackCount, setOpenFeedbackCount] = useState(0);
  const [openCommentReportCount, setOpenCommentReportCount] = useState(0);
  const [correctionDrafts, setCorrectionDrafts] = useState<Record<string, { answer: string; explanation: string; note: string }>>({});
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Member modal
  const [memberCourse, setMemberCourse] = useState<{ id: string; name: string } | null>(null);
  const [members, setMembers] = useState<CourseMemberItem[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [addUserId, setAddUserId] = useState('');
  const [addRole, setAddRole] = useState<'member' | 'editor'>('member');

  const load = async () => {
    setLoading(true);
    try {
      const [res, fbList, reportRes] = await Promise.all([
        adminApi.getCoursesOverview(),
        adminApi.listQuestionFeedbacks({ status: 'open' }).catch(() => [] as QuestionFeedbackItem[]),
        commentsApi.adminListReports('open').catch(() => ({ items: [] })),
      ]);
      setData(res);
      setFeedbacks(fbList);
      setOpenFeedbackCount(fbList.length);
      setOpenCommentReportCount(reportRes.items.length);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setLoading(false);
    }
  };

  const handleResolveFeedback = async (
    fb: QuestionFeedbackItem,
    action: 'correct' | 'verify' | 'disable' | 'dismiss'
  ) => {
    setBusyId(fb.id);
    setBanner(null);
    const draft = correctionDrafts[fb.id];
    try {
      const res = await adminApi.resolveQuestionFeedback(fb.id, {
        action,
        answer: action === 'correct' ? draft?.answer || fb.suggestedAnswer || undefined : undefined,
        explanation: action === 'correct' ? draft?.explanation || undefined : undefined,
        adminNote: draft?.note || undefined,
      });
      const actionMsg: Record<string, string> = {
        correct: '题目答案已纠正并标为「已纠正」',
        verify: '已核验无误并标为「人工已核验」',
        disable: '已停用该题目（不再进入练习与模考）',
        dismiss: '已忽略驳回该反馈',
      };
      setBanner({ type: 'ok', text: `${actionMsg[action]}（状态：${res.qualityStatus || '已更新'}）` });
      await load();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleReviewPublish = async (
    courseId: string,
    decision: 'approve' | 'reject',
    targetVisibility: 'public' | 'school' = 'public'
  ) => {
    setBusyId(courseId);
    setBanner(null);
    try {
      await adminApi.reviewCoursePublish(courseId, {
        decision,
        targetVisibility,
        note: decision === 'approve' ? '管理员审核通过' : '内容暂未满足共享标准',
      });
      setBanner({ type: 'ok', text: decision === 'approve' ? '已批准该课程发布到课程图书馆' : '已驳回该发布申请' });
      await Promise.all([load(), onRefreshShelf()]);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleReviewQuestion = async (questionId: string, decision: 'approve' | 'reject') => {
    setBusyId(questionId);
    setBanner(null);
    try {
      await adminApi.reviewQuestionShare(questionId, {
        decision,
        note: decision === 'approve' ? '经去重与质量核验发布至公共题库' : '重复或质量暂不符合公共题库要求',
      });
      setBanner({
        type: 'ok',
        text: decision === 'approve' ? '审核通过！已仅提取干净题目内容发布至公共题库（零个人数据泄露）' : '已驳回该共享题目申请',
      });
      await load();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const openMembersModal = async (courseId: string, courseName: string) => {
    setMemberCourse({ id: courseId, name: courseName });
    setLoadingMembers(true);
    try {
      const list = await adminApi.listCourseMembers(courseId);
      setMembers(list);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setLoadingMembers(false);
    }
  };

  const handleAddMember = async () => {
    if (!memberCourse || !addUserId) return;
    setBusyId(addUserId);
    try {
      await adminApi.addCourseMember(memberCourse.id, addUserId, addRole);
      const list = await adminApi.listCourseMembers(memberCourse.id);
      setMembers(list);
      setAddUserId('');
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleRemoveMember = async (targetUserId: string) => {
    if (!memberCourse) return;
    setBusyId(targetUserId);
    try {
      await adminApi.removeCourseMember(memberCourse.id, targetUserId);
      const list = await adminApi.listCourseMembers(memberCourse.id);
      setMembers(list);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="rounded-2xl bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 p-5 text-white shadow-sm">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Shield className="h-5 w-5 text-indigo-300" />
              <h1 className="text-lg font-extrabold tracking-tight">管理员运营与审核后台</h1>
            </div>
            <p className="text-xs text-slate-300">
              统一管理全站多校课程、学校分类、课程发布审核、共享题目审核、课程成员与各课程/各账号 AI 消耗统计。
            </p>
          </div>
          <div className="flex flex-wrap gap-2 shrink-0">
            <button onClick={onOpenUsersModal} className="inline-flex items-center gap-1.5 rounded-xl bg-white/10 hover:bg-white/20 px-3 py-1.5 text-xs font-semibold">
              <Users className="h-3.5 w-3.5" /> 账号与学校管理
            </button>
            <button onClick={onOpenSettings} className="inline-flex items-center gap-1.5 rounded-xl bg-white/10 hover:bg-white/20 px-3 py-1.5 text-xs font-semibold">
              <Settings className="h-3.5 w-3.5" /> DeepSeek/Gemini 密钥
            </button>
            <button onClick={onOpenAiUsage} className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 px-3 py-1.5 text-xs font-semibold">
              <Coins className="h-3.5 w-3.5" /> 完整 AI 用量明细
            </button>
          </div>
        </div>
      </div>

      {banner && (
        <div
          className={`flex items-center justify-between rounded-xl border px-4 py-2.5 text-xs ${
            banner.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-700'
          }`}
        >
          <span>{banner.text}</span>
          <button onClick={() => setBanner(null)} className="p-0.5 opacity-60 hover:opacity-100">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Tabs */}
      <div className="flex flex-wrap gap-2">
        {[
          { id: 'courses' as const, label: '全部课程与分类', count: data?.courses.length ?? 0 },
          { id: 'publish_queue' as const, label: '课程发布审核', count: data?.pendingPublishCourses.length ?? 0 },
          { id: 'question_queue' as const, label: '共享题目审核', count: data?.pendingShareQuestions.length ?? 0 },
          { id: 'feedback_queue' as const, label: '题目报错纠错', count: openFeedbackCount },
          { id: 'comments_mod' as const, label: '评论审核管理', count: openCommentReportCount },
          { id: 'accounts' as const, label: '各账号 AI 消耗', count: data?.userAiSummary.length ?? 0 },
        ].map((t) => (
          <button
            key={t.id}
            data-testid={`admin-tab-${t.id}`}
            onClick={() => setTab(t.id)}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-semibold transition ${
              tab === t.id
                ? 'border-indigo-600 bg-indigo-600 text-white'
                : 'border-slate-200 bg-white text-slate-600 hover:border-indigo-300'
            }`}
          >
            {t.label}
            <span className={`rounded-md px-1.5 py-0.5 text-[10px] ${tab === t.id ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600'}`}>
              {t.count}
            </span>
          </button>
        ))}
      </div>

      {loading || !data ? (
        <div className="flex items-center justify-center py-14 text-sm text-slate-400">
          <Loader2 className="h-5 w-5 animate-spin mr-2" /> 加载后台数据...
        </div>
      ) : (
        <>
          {tab === 'comments_mod' && <AdminCommentModerationPanel />}

          {tab === 'courses' && (
            <div className="space-y-4">
              {/* Schools & Categories summary */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="rounded-2xl border border-slate-200 bg-white p-4">
                  <h3 className="text-xs font-bold text-slate-700 mb-2 flex items-center gap-1.5">
                    <Building2 className="h-3.5 w-3.5 text-indigo-600" /> 学校分布 ({data.schoolsSummary.length})
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {data.schoolsSummary.map((s) => (
                      <span key={s.school} className="rounded-lg bg-slate-100 px-2.5 py-1 text-xs text-slate-700">
                        {s.school} <strong>({s.count})</strong>
                      </span>
                    ))}
                  </div>
                </div>
                <div className="rounded-2xl border border-slate-200 bg-white p-4">
                  <h3 className="text-xs font-bold text-slate-700 mb-2 flex items-center gap-1.5">
                    <Database className="h-3.5 w-3.5 text-violet-600" /> 课程分类 ({data.categoriesSummary.length})
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {data.categoriesSummary.map((c) => (
                      <span key={c.category} className="rounded-lg bg-indigo-50 px-2.5 py-1 text-xs text-indigo-700">
                        {c.category} <strong>({c.count})</strong>
                      </span>
                    ))}
                  </div>
                </div>
              </div>

              {/* All Courses Table */}
              <div className="rounded-2xl border border-slate-200 bg-white overflow-x-auto shadow-xs">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                    <tr>
                      <th className="px-4 py-3 font-semibold">课程 / 学校 / 分类</th>
                      <th className="px-3 py-3 font-semibold">可见范围</th>
                      <th className="px-3 py-3 font-semibold">资源（资料/章/题/考点）</th>
                      <th className="px-3 py-3 font-semibold">在读人数</th>
                      <th className="px-3 py-3 font-semibold">课程 AI 消耗</th>
                      <th className="px-3 py-3 font-semibold text-right">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.courses.map((c) => (
                      <tr key={c.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3">
                          <div className="font-bold text-slate-900">{c.name}</div>
                          <div className="text-[11px] text-slate-400">
                            {[c.school || '未指定学校', c.major, c.category, `创建者：${c.creatorName || '系统'}`].filter(Boolean).join(' · ')}
                          </div>
                        </td>
                        <td className="px-3 py-3">
                          <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                            {c.visibility === 'public' ? <Globe className="h-3 w-3 text-emerald-600" /> : <Lock className="h-3 w-3 text-slate-500" />}
                            {c.visibility === 'public' ? '公共' : c.visibility === 'school' ? '校级' : c.visibility === 'invite' ? '邀请' : '私人'}
                          </span>
                        </td>
                        <td className="px-3 py-3 text-slate-600 font-mono text-[11px]">
                          {c.stats.materialCount} / {c.stats.chapterCount} / {c.stats.questionCount} / {c.stats.kpCount}
                        </td>
                        <td className="px-3 py-3 font-semibold text-indigo-700">{c.stats.memberCount ?? 0} 人</td>
                        <td className="px-3 py-3 text-[11px] text-slate-600">
                          <div>{c.aiUsage.totalTokens.toLocaleString()} Tok（{c.aiUsage.calls} 次）</div>
                          <div className="text-slate-400">
                            {c.aiUsage.costCny > 0 ? `¥${c.aiUsage.costCny.toFixed(4)} ` : ''}
                            {c.aiUsage.costUsd > 0 ? `$${c.aiUsage.costUsd.toFixed(4)}` : c.aiUsage.costCny === 0 ? '¥0.00' : ''}
                          </div>
                        </td>
                        <td className="px-3 py-3 text-right">
                          <button
                            onClick={() => openMembersModal(c.id, c.name)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                          >
                            <Users className="h-3 w-3" /> 成员管理
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {tab === 'publish_queue' && (
            <div className="space-y-3">
              {data.pendingPublishCourses.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-xs text-slate-400">
                  暂无待审核的课程发布申请
                </div>
              ) : (
                data.pendingPublishCourses.map((c) => (
                  <div key={c.id} className="rounded-2xl border border-slate-200 bg-white p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div className="space-y-1">
                      <div className="text-sm font-bold text-slate-900">{c.name}</div>
                      <div className="text-xs text-slate-500">
                        {[c.school, c.major, c.semester, c.textbookName].filter(Boolean).join(' · ')} · 申请人：{c.creatorName}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        资源：资料 {c.stats.materialCount} · 章节 {c.stats.chapterCount} · 题库 {c.stats.questionCount} · 知识点 {c.stats.kpCount}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        disabled={busyId === c.id}
                        onClick={() => handleReviewPublish(c.id, 'approve', 'public')}
                        data-testid={`approve-course-public-${c.id}`}
                        className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                      >
                        <Check className="h-3.5 w-3.5" /> 批准为公共课
                      </button>
                      <button
                        disabled={busyId === c.id}
                        onClick={() => handleReviewPublish(c.id, 'approve', 'school')}
                        className="inline-flex items-center gap-1 rounded-xl bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
                      >
                        批准为校级课
                      </button>
                      <button
                        disabled={busyId === c.id}
                        onClick={() => handleReviewPublish(c.id, 'reject')}
                        className="rounded-xl border border-rose-200 px-3 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-50 disabled:opacity-50"
                      >
                        驳回
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {tab === 'question_queue' && (
            <div className="space-y-3">
              {data.pendingShareQuestions.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-xs text-slate-400">
                  暂无待审核的共享题目贡献
                </div>
              ) : (
                data.pendingShareQuestions.map((q) => (
                  <div key={q.id} className="rounded-2xl border border-slate-200 bg-white p-4 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-semibold text-indigo-700">{q.courseName}</span>
                        <span className="rounded-md bg-slate-100 px-2 py-0.5 text-slate-600">{q.type} · {q.difficulty}</span>
                        {q.isAiGenerated && (
                          <span className="inline-flex items-center gap-0.5 rounded-md bg-violet-50 px-2 py-0.5 text-violet-700">
                            <Sparkles className="h-3 w-3" /> AI生成 {q.generationModel}
                          </span>
                        )}
                        {q.hasDuplicateInPublic && (
                          <span className="inline-flex items-center gap-0.5 rounded-md bg-rose-100 px-2 py-0.5 font-semibold text-rose-700">
                            <AlertTriangle className="h-3 w-3" /> 检测到公共题库存在相同题干
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] text-slate-400">贡献者：{q.creatorName} · {q.shareSubmittedAt.slice(0, 10)}</span>
                    </div>
                    <div className="text-sm text-slate-800">
                      <RichContent content={q.stem} />
                    </div>
                    <div className="rounded-xl bg-slate-50 p-3 text-xs space-y-1">
                      <div><strong className="text-emerald-700">标准答案：</strong>{q.answer}</div>
                      {q.explanation && <div><strong>解析：</strong>{q.explanation.slice(0, 300)}</div>}
                    </div>
                    <div className="flex justify-end gap-2">
                      <button
                        disabled={busyId === q.id}
                        onClick={() => handleReviewQuestion(q.id, 'reject')}
                        className="rounded-xl border border-rose-200 px-3 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-50 disabled:opacity-50"
                      >
                        驳回
                      </button>
                      <button
                        disabled={busyId === q.id || q.hasDuplicateInPublic}
                        onClick={() => handleReviewQuestion(q.id, 'approve')}
                        data-testid={`approve-share-q-${q.id}`}
                        className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" /> 审核通过并发布至公共题库
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {tab === 'feedback_queue' && (
            <div className="space-y-3">
              {feedbacks.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-xs text-slate-400">
                  暂无待处理的题目纠错反馈
                </div>
              ) : (
                feedbacks.map((fb) => {
                  const draft = correctionDrafts[fb.id] || {
                    answer: fb.suggestedAnswer || fb.questionAnswer || '',
                    explanation: '',
                    note: '',
                  };
                  const setDraft = (patch: Partial<typeof draft>) =>
                    setCorrectionDrafts((prev) => ({ ...prev, [fb.id]: { ...draft, ...patch } }));
                  return (
                    <div
                      key={fb.id}
                      data-testid={`admin-feedback-card-${fb.id}`}
                      className="rounded-2xl border border-amber-200 bg-white p-4 space-y-3 shadow-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-semibold text-indigo-700">{fb.courseName || '课程'}</span>
                          <span className="inline-flex items-center gap-1 rounded-md bg-rose-50 px-2 py-0.5 font-semibold text-rose-700">
                            <Flag className="h-3 w-3" /> {REASON_LABELS[fb.issueType] || fb.issueType}
                          </span>
                          <span className="rounded-md bg-slate-100 px-2 py-0.5 text-slate-600">
                            当前状态：{fb.qualityStatus || 'disputed'}
                          </span>
                        </div>
                        <span className="text-[11px] text-slate-400">
                          反馈人：{fb.reporterName || fb.userId} · {fb.createdAt.slice(0, 16).replace('T', ' ')}
                        </span>
                      </div>

                      <div className="text-sm text-slate-800">
                        <RichContent content={fb.questionStem || '(题干缺失)'} />
                      </div>

                      <div className="rounded-xl bg-slate-50 border border-slate-100 p-3 text-xs space-y-1">
                        <div><strong className="text-slate-700">当前答案：</strong>{fb.questionAnswer || '（空）'}</div>
                        {fb.description && <div><strong className="text-amber-800">用户反馈说明：</strong>{fb.description}</div>}
                        {fb.suggestedAnswer && <div><strong className="text-emerald-700">用户建议答案：</strong>{fb.suggestedAnswer}</div>}
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                        <input
                          type="text"
                          value={draft.answer}
                          onChange={(e) => setDraft({ answer: e.target.value })}
                          placeholder="修正后的标准答案（点击纠正时生效）"
                          className="rounded-xl border border-slate-200 px-3 py-1.5 text-xs"
                        />
                        <input
                          type="text"
                          value={draft.explanation}
                          onChange={(e) => setDraft({ explanation: e.target.value })}
                          placeholder="补充或覆盖解析（选填）"
                          className="rounded-xl border border-slate-200 px-3 py-1.5 text-xs"
                        />
                        <input
                          type="text"
                          value={draft.note}
                          onChange={(e) => setDraft({ note: e.target.value })}
                          placeholder="处理备注（选填）"
                          className="rounded-xl border border-slate-200 px-3 py-1.5 text-xs"
                        />
                      </div>

                      <div className="flex flex-wrap justify-end gap-2">
                        <button
                          disabled={busyId === fb.id}
                          onClick={() => void handleResolveFeedback(fb, 'dismiss')}
                          className="rounded-xl border border-slate-200 px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                        >
                          忽略驳回
                        </button>
                        <button
                          disabled={busyId === fb.id}
                          onClick={() => void handleResolveFeedback(fb, 'disable')}
                          data-testid={`feedback-disable-btn-${fb.id}`}
                          className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                        >
                          停用题目
                        </button>
                        <button
                          disabled={busyId === fb.id}
                          onClick={() => void handleResolveFeedback(fb, 'verify')}
                          className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
                        >
                          核验无误
                        </button>
                        <button
                          disabled={busyId === fb.id}
                          onClick={() => void handleResolveFeedback(fb, 'correct')}
                          data-testid={`feedback-correct-btn-${fb.id}`}
                          className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" /> 纠正并更新题目
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {tab === 'accounts' && (
            <div className="rounded-2xl border border-slate-200 bg-white overflow-x-auto shadow-xs">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="px-4 py-3 font-semibold">用户 / 学校</th>
                    <th className="px-3 py-3 font-semibold">角色</th>
                    <th className="px-3 py-3 font-semibold">书架在读课程</th>
                    <th className="px-3 py-3 font-semibold">AI 调用次数</th>
                    <th className="px-3 py-3 font-semibold">累计 Token</th>
                    <th className="px-3 py-3 font-semibold">分币种预估费用</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.userAiSummary.map((u) => (
                    <tr key={u.userId} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <div className="font-bold text-slate-900">{u.displayName} <span className="font-normal text-slate-400">(@{u.username})</span></div>
                        <div className="text-[11px] text-slate-400">{u.school || '未填写学校'}</div>
                      </td>
                      <td className="px-3 py-3">{u.role === 'admin' ? '管理员' : '学生'}</td>
                      <td className="px-3 py-3 font-semibold text-indigo-700">{u.activeCourseCount} 门</td>
                      <td className="px-3 py-3">{u.calls}</td>
                      <td className="px-3 py-3 font-mono">{u.totalTokens.toLocaleString()}</td>
                      <td className="px-3 py-3 font-mono">
                        {u.costCny > 0 ? `¥${u.costCny.toFixed(4)} ` : ''}
                        {u.costUsd > 0 ? `$${u.costUsd.toFixed(4)}` : u.costCny === 0 ? '¥0.00' : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {/* Course Members Modal */}
      {memberCourse && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white p-5 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900">课程成员管理 · {memberCourse.name}</h3>
              <button onClick={() => setMemberCourse(null)} className="rounded-lg p-1 text-slate-400 hover:bg-slate-100">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex gap-2">
              <select
                value={addUserId}
                onChange={(e) => setAddUserId(e.target.value)}
                className="flex-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs"
              >
                <option value="">选择要授权的用户...</option>
                {(data?.userAiSummary || []).map((u) => (
                  <option key={u.userId} value={u.userId}>
                    {u.displayName} (@{u.username}){u.school ? ` · ${u.school}` : ''}
                  </option>
                ))}
              </select>
              <select
                value={addRole}
                onChange={(e) => setAddRole(e.target.value as 'member' | 'editor')}
                className="rounded-xl border border-slate-200 px-2.5 py-1.5 text-xs"
              >
                <option value="member">学习成员</option>
                <option value="editor">协管编辑</option>
              </select>
              <button
                onClick={handleAddMember}
                disabled={!addUserId}
                className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                <UserPlus className="h-3.5 w-3.5" /> 添加
              </button>
            </div>

            {loadingMembers ? (
              <div className="py-6 text-center text-xs text-slate-400">加载成员中...</div>
            ) : (
              <div className="max-h-60 overflow-y-auto divide-y divide-slate-100 border border-slate-100 rounded-xl">
                {members.map((m) => (
                  <div key={m.userId} className="flex items-center justify-between px-3 py-2 text-xs">
                    <div>
                      <span className="font-semibold text-slate-800">{m.displayName}</span>{' '}
                      <span className="text-slate-400">@{m.username}</span>
                      <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">{m.memberRole}</span>
                    </div>
                    {m.memberRole !== 'owner' && (
                      <button
                        disabled={busyId === m.userId}
                        onClick={() => handleRemoveMember(m.userId)}
                        className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                        title="移除授权成员"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
                {members.length === 0 && <div className="p-4 text-center text-xs text-slate-400">暂无显式授权成员</div>}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
