import React, { useEffect, useState } from 'react';
import {
  Bookmark,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Database,
  FilePlus2,
  Flag,
  Globe,
  Link2,
  Loader2,
  Lock,
  Play,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { drillApi } from '../api';
import { RichContent } from '../../../components/RichContent';
import { truncateMarkdownSafely } from '../../../shared/utils/mermaidUtils';
import { AdminQuestionMediaManager, MissingImageNotice, QuestionMedia } from '../../../shared/components/QuestionMedia';
import { StructuredTableRenderer } from '../../../shared/components/StructuredTableRenderer';
import {
  QUESTION_TYPE_META,
  type AuthUser,
  type Course,
  type Question,
  type QuestionFeedbackIssueType,
  type QuestionQualityStatus,
} from '../../../shared/types';

const QUALITY_META: Record<QuestionQualityStatus, { label: string; cls: string }> = {
  unverified: { label: '待核验', cls: 'bg-amber-50 text-amber-700 border border-amber-200' },
  ai_reviewed: { label: 'AI已复核', cls: 'bg-sky-50 text-sky-700 border border-sky-200' },
  human_verified: { label: '人工已核验', cls: 'bg-emerald-50 text-emerald-700 border border-emerald-200' },
  disputed: { label: '存在争议', cls: 'bg-rose-50 text-rose-700 border border-rose-200 font-semibold' },
  corrected: { label: '已纠正', cls: 'bg-teal-50 text-teal-700 border border-teal-200 font-semibold' },
  disabled: { label: '已停用', cls: 'bg-slate-200 text-slate-500 border border-slate-300' },
};

interface QuestionBankViewProps {
  currentUser: AuthUser;
  courses: Course[];
  activeCourseId: string | null;
  onPracticeQuestion: (courseId: string, question: Question) => void;
  onOpenKpLinks?: (courseId: string) => void;
  onOpenImport?: (courseId?: string) => void;
}

const CATEGORIES: Array<{ id: string; label: string }> = [
  { id: 'all', label: '全部可见题目' },
  { id: 'course_public', label: '课程公共题库' },
  { id: 'my_ai', label: '我的 AI 生成题目' },
  { id: 'my_mock_ai', label: '我的模拟考补题' },
  { id: 'my_variants', label: '我的同类变式题' },
  { id: 'past_exam', label: '历年真题' },
  { id: 'my_bookmarks', label: '我的收藏' },
  { id: 'pending_verify', label: '待核验题目' },
  { id: 'my_contributions', label: '我贡献的题目' },
];

export const QuestionBankView: React.FC<QuestionBankViewProps> = ({
  currentUser,
  courses,
  activeCourseId,
  onPracticeQuestion,
  onOpenKpLinks,
  onOpenImport,
}) => {
  const [category, setCategory] = useState<string>('all');
  const [courseId, setCourseId] = useState<string>(activeCourseId || 'all');
  const [source, setSource] = useState<string>('all');
  const [model, setModel] = useState<string>('all');
  const [difficulty, setDifficulty] = useState<string>('all');
  const [qualityStatus, setQualityStatus] = useState<string>('all');
  const [imageFilter, setImageFilter] = useState<string>('all');
  const [keyword, setKeyword] = useState<string>('');
  const [feedbackTarget, setFeedbackTarget] = useState<Question | null>(null);
  const [feedbackReason, setFeedbackReason] = useState<QuestionFeedbackIssueType>('wrong_answer');
  const [feedbackDetail, setFeedbackDetail] = useState('');
  const [feedbackSuggested, setFeedbackSuggested] = useState('');
  const [submittingFeedback, setSubmittingFeedback] = useState(false);

  const [questions, setQuestions] = useState<Question[]>([]);
  const [categoryCounts, setCategoryCounts] = useState<Record<string, number>>({});
  const [models, setModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const loadBank = async () => {
    setLoading(true);
    try {
      const res = await drillApi.queryBank({
        category,
        courseId,
        source,
        model,
        difficulty,
        qualityStatus,
        keyword: keyword.trim(),
        limit: '100',
      });
      setQuestions(res.questions);
      setCategoryCounts(res.categoryCounts);
      setModels(res.models);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadBank();
  }, [category, courseId, source, model, difficulty, qualityStatus]);

  const handleToggleBookmark = async (q: Question) => {
    setBusyId(q.id);
    try {
      const res = await drillApi.upsertQuestionBookmark({
        courseId: q.courseId,
        targetType: 'question',
        targetId: q.id,
        isBookmarked: !q.isBookmarked,
      });
      setQuestions((prev) => prev.map((it) => (it.id === q.id ? { ...it, isBookmarked: res.isBookmarked } : it)));
      setCategoryCounts((prev) => ({
        ...prev,
        my_bookmarks: Math.max(0, (prev.my_bookmarks || 0) + (res.isBookmarked ? 1 : -1)),
      }));
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleRequestShare = async (q: Question) => {
    if (
      !confirm(
        '申请将这道高质量题目共享到课程公共题库？\n\n仅共享题干、选项、标准答案、解析与知识点，绝不会共享你的个人作答、得分、笔记或 AI 聊天记录。'
      )
    ) {
      return;
    }
    setBusyId(q.id);
    setBanner(null);
    try {
      const res = await drillApi.requestShareQuestion(q.id);
      setBanner({ type: 'ok', text: res.message });
      await loadBank();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (q: Question) => {
    if (!confirm('确定删除这道题目？删除后无法恢复。')) return;
    setBusyId(q.id);
    setBanner(null);
    try {
      await drillApi.deleteQuestion(q.id);
      setBanner({ type: 'ok', text: '题目已删除' });
      await loadBank();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleFeedbackSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!feedbackTarget) return;
    setSubmittingFeedback(true);
    setBanner(null);
    try {
      await drillApi.submitFeedback(feedbackTarget.id, {
        issueType: feedbackReason,
        description: feedbackDetail.trim() || '题目存在质量或答案争议',
        suggestedAnswer: feedbackSuggested.trim(),
      });
      setFeedbackTarget(null);
      setFeedbackDetail('');
      setFeedbackSuggested('');
      setBanner({ type: 'ok', text: '报错反馈已提交！题目已进入管理员纠错审核队列。' });
      await loadBank();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setSubmittingFeedback(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="rounded-2xl bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 p-5 text-white shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Database className="h-5 w-5 text-indigo-300" />
              <h1 className="text-lg font-extrabold tracking-tight">我的题库中心</h1>
            </div>
            <p className="text-xs text-slate-300">
              统一检索课程公共题库、你用 AI 生成的专项题/模拟考补题/变式题与收藏题目；优质个人题可一键申请共享给同课程同学（零个人数据泄露）。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 text-xs shrink-0">
            {onOpenImport && (
              <button
                onClick={() => onOpenImport(courseId !== 'all' ? courseId : activeCourseId || courses[0]?.id)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 px-3.5 py-2.5 text-xs font-bold text-white shadow-xs transition"
              >
                <FilePlus2 className="h-3.5 w-3.5" /> 添加题目
              </button>
            )}
            {onOpenKpLinks && (courseId !== 'all' || courses.length > 0) && (
              <button
                onClick={() => onOpenKpLinks(courseId !== 'all' ? courseId : activeCourseId || courses[0].id)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 px-3.5 py-2.5 text-xs font-bold text-white shadow-xs transition"
              >
                <Link2 className="h-3.5 w-3.5" /> 智能关联知识点
              </button>
            )}
            <div className="rounded-xl bg-white/10 px-3 py-2 text-center">
              <div className="text-base font-bold text-white">{categoryCounts.course_public ?? 0}</div>
              <div className="text-[10px] text-slate-300">课程公共题</div>
            </div>
            <div className="rounded-xl bg-white/10 px-3 py-2 text-center">
              <div className="text-base font-bold text-indigo-300">{categoryCounts.my_ai ?? 0}</div>
              <div className="text-[10px] text-slate-300">我的 AI 题</div>
            </div>
            <div className="rounded-xl bg-white/10 px-3 py-2 text-center">
              <div className="text-base font-bold text-amber-300">{categoryCounts.my_mock_ai ?? 0}</div>
              <div className="text-[10px] text-slate-300">模考补题</div>
            </div>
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

      {/* Category Pills */}
      <div className="flex flex-wrap gap-1.5">
        {CATEGORIES.map((cat) => {
          const active = category === cat.id;
          return (
            <button
              key={cat.id}
              data-testid={`bank-cat-${cat.id}`}
              onClick={() => setCategory(cat.id)}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                active
                  ? 'border-indigo-600 bg-indigo-600 text-white shadow-xs'
                  : 'border-slate-200 bg-white text-slate-600 hover:border-indigo-300 hover:text-indigo-700'
              }`}
            >
              <span>{cat.label}</span>
              <span className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold ${active ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500'}`}>
                {categoryCounts[cat.id] ?? 0}
              </span>
            </button>
          );
        })}
      </div>

      {/* Filters */}
      <div className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs space-y-2.5">
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
          <select value={courseId} onChange={(e) => setCourseId(e.target.value)} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs">
            <option value="all">全部有权限课程</option>
            {courses.map((c) => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
          <select value={source} onChange={(e) => setSource(e.target.value)} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs">
            <option value="all">全部来源</option>
            <option value="generated">AI 生成</option>
            <option value="variant">同类变式</option>
            <option value="extracted_past_exam">历年真题</option>
            <option value="textbook_bank">教材题库</option>
          </select>
          <select value={model} onChange={(e) => setModel(e.target.value)} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs">
            <option value="all">全部生成模型</option>
            {models.map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
          <select value={difficulty} onChange={(e) => setDifficulty(e.target.value)} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs">
            <option value="all">全部难度</option>
            <option value="easy">基础</option>
            <option value="medium">中等</option>
            <option value="hard">拔高</option>
          </select>
          <select value={qualityStatus} onChange={(e) => setQualityStatus(e.target.value)} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs">
            <option value="all">全部质量状态</option>
            <option value="human_verified">人工已核验</option>
            <option value="ai_reviewed">AI 已复核</option>
            <option value="unverified">待核验</option>
            <option value="disputed">存在争议</option>
            <option value="corrected">已纠正</option>
            <option value="disabled">已停用</option>
          </select>
          <select value={imageFilter} onChange={(e) => setImageFilter(e.target.value)} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs">
            <option value="all">全部图片状态</option>
            <option value="has_media">含配图题目</option>
            <option value="verified">图片已核验</option>
            <option value="needs_image">缺图 / 待补图</option>
            <option value="wrong_image">错图待替换</option>
            <option value="cropped_incomplete">裁切不完整</option>
            <option value="text_complete">纯文本自洽</option>
          </select>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              loadBank();
            }}
            className="flex gap-1"
          >
            <div className="relative flex-1">
              <Search className="h-3 w-3 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="搜题干/知识点"
                className="w-full rounded-lg border border-slate-200 pl-7 pr-2 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <button type="submit" className="rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800">
              查
            </button>
          </form>
        </div>
      </div>

      {/* Question List */}
      {loading ? (
        <div className="flex items-center justify-center py-14 text-sm text-slate-400">
          <Loader2 className="h-5 w-5 animate-spin mr-2" /> 正在检索题库...
        </div>
      ) : questions.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center space-y-2">
          <Database className="h-9 w-9 text-slate-300 mx-auto" />
          <div className="text-sm font-semibold text-slate-700">当前分类下暂无题目</div>
          <p className="text-xs text-slate-400">切换上方分类标签或筛选条件，或在刷题/模考页面按需生成个人 AI 题目。</p>
        </div>
      ) : (
        <div className="space-y-3">
          {questions
            .filter((q) => {
              if (imageFilter === 'all') return true;
              if (imageFilter === 'has_media') return (q.media?.length || 0) > 0;
              if (imageFilter === 'needs_image') return Boolean(q.needsImage) || q.imageReviewStatus === 'needs_image';
              return q.imageReviewStatus === imageFilter;
            })
            .map((q) => {
            const expanded = expandedId === q.id;
            const isPrivate = Boolean(q.ownerUserId);
            const canDelete = isPrivate ? q.ownerUserId === currentUser.id || currentUser.role === 'admin' : currentUser.role === 'admin';
            const canShare = isPrivate && q.ownerUserId === currentUser.id && q.shareStatus !== 'pending_review' && q.shareStatus !== 'approved';
            const typeMeta = QUESTION_TYPE_META[q.type] || { label: q.type, short: q.type, color: 'bg-slate-100 text-slate-700' };

            return (
              <div
                key={q.id}
                data-testid={`bank-question-card-${q.id}`}
                className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs hover:border-indigo-200 transition"
              >
                {/* Meta Badges Row */}
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-semibold text-indigo-700">
                      {q.courseName || '课程'}
                    </span>
                    <span className={`rounded-md px-2 py-0.5 font-medium ${typeMeta.color}`}>{typeMeta.label}</span>
                    {isPrivate ? (
                      <span className="inline-flex items-center gap-0.5 rounded-md bg-slate-100 px-2 py-0.5 text-slate-700">
                        <Lock className="h-3 w-3" /> 个人题库
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-0.5 rounded-md bg-emerald-50 px-2 py-0.5 text-emerald-700">
                        <Globe className="h-3 w-3" /> 课程公共题库
                      </span>
                    )}
                    {q.isAiGenerated && (
                      <span className="inline-flex items-center gap-0.5 rounded-md bg-violet-50 px-2 py-0.5 text-violet-700 font-medium">
                        <Sparkles className="h-3 w-3" /> AI生成{q.generationModel ? ` · ${q.generationModel}` : ''}
                      </span>
                    )}
                    {q.originExamTitle && (
                      <span className="rounded-md bg-amber-50 px-2 py-0.5 text-amber-800">
                        来源模考：{q.originExamTitle}
                      </span>
                    )}
                    {(() => {
                      const qStatus: QuestionQualityStatus =
                        q.qualityStatus ||
                        (q.verifiedStatus === 'human_verified'
                          ? 'human_verified'
                          : q.verifiedStatus === 'ai_consistent'
                            ? 'ai_reviewed'
                            : q.verifiedStatus === 'ai_conflict'
                              ? 'disputed'
                              : 'unverified');
                      const meta = QUALITY_META[qStatus] || QUALITY_META.unverified;
                      return (
                        <span className={`inline-flex items-center gap-0.5 rounded-md px-2 py-0.5 ${meta.cls}`}>
                          {qStatus === 'human_verified' || qStatus === 'corrected' ? (
                            <CheckCircle2 className="h-3 w-3" />
                          ) : (
                            <ShieldAlert className="h-3 w-3" />
                          )}
                          {meta.label}
                          {(q.feedbackCount ?? 0) > 0 ? ` (${q.feedbackCount}条反馈)` : ''}
                        </span>
                      );
                    })()}
                    {q.shareStatus === 'pending_review' && (
                      <span className="rounded-md bg-sky-100 px-2 py-0.5 font-semibold text-sky-800">共享审核中</span>
                    )}
                    {q.shareStatus === 'approved' && (
                      <span className="rounded-md bg-emerald-100 px-2 py-0.5 font-semibold text-emerald-800">已贡献至公共库</span>
                    )}
                    {q.shareStatus === 'rejected' && (
                      <span className="rounded-md bg-rose-100 px-2 py-0.5 text-rose-700">共享未通过{q.shareReviewNote ? `：${q.shareReviewNote}` : ''}</span>
                    )}
                  </div>

                  <div className="flex items-center gap-2 text-[11px] text-slate-400">
                    <span>创建者：{q.creatorName || '平台题库'}</span>
                    <span>练过 {q.usageCount ?? 0} 次</span>
                    <span>{q.createdAt?.slice(0, 10)}</span>
                  </div>
                </div>

                {/* Stem preview */}
                <div className="text-sm text-slate-800 leading-relaxed">
                  <RichContent content={expanded ? q.stem : truncateMarkdownSafely(q.stem, 260)} />
                  <StructuredTableRenderer tables={q.structuredTables} readOnly showAnswers={expanded} compact />
                  <QuestionMedia media={q.media} role={['shared_material', 'stem', 'option', 'sub_question']} compact />
                  {q.needsImage &&
                    !(q.media || []).some(
                      (m) =>
                        m.role === 'stem' ||
                        m.role === 'option' ||
                        m.role === 'sub_question' ||
                        m.role === 'shared_material'
                    ) && (
                      <MissingImageNotice reason={q.missingImageReason} />
                    )}
                </div>

                {/* Knowledge points */}
                {q.knowledgePoints && q.knowledgePoints.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {q.knowledgePoints.slice(0, 5).map((kp, i) => (
                      <span key={i} className="rounded-md bg-slate-100 px-2 py-0.5 text-[10px] text-slate-600">
                        # {kp}
                      </span>
                    ))}
                  </div>
                )}

                {/* Expanded Answer + Explanation */}
                {expanded && (
                  <div className="mt-3 rounded-xl border border-slate-100 bg-slate-50 p-3.5 space-y-2 text-xs">
                    {q.options && q.options.length > 0 && (
                      <div className="space-y-1 text-slate-700">
                        {q.options.map((opt, idx) => (
                          <div key={idx}>{opt}</div>
                        ))}
                      </div>
                    )}
                    <div className="pt-2 border-t border-slate-200">
                      <span className="font-bold text-emerald-700">标准答案：</span>
                      <span className="text-slate-800">{q.answer}</span>
                      <QuestionMedia media={q.media} role="reference_answer" compact />
                    </div>
                    {q.explanation && (
                      <div>
                        <div className="font-bold text-slate-700 mb-1">详细解析：</div>
                        <RichContent content={q.explanation} />
                        <QuestionMedia media={q.media} role="explanation" compact />
                      </div>
                    )}
                    {(currentUser.role === 'admin' || q.ownerUserId === currentUser.id) && (
                      <div className="pt-2">
                        <AdminQuestionMediaManager
                          questionId={q.id}
                          media={q.media}
                          needsImage={q.needsImage}
                          imageReviewStatus={q.imageReviewStatus}
                          sourceMaterialId={q.sourceMaterialId}
                          sourcePage={q.sourcePage}
                          isAdmin={currentUser.role === 'admin'}
                          onChanged={loadBank}
                        />
                      </div>
                    )}
                    {q.sourceBasis && (
                      <div className="text-[11px] text-slate-500">
                        <BookOpen className="h-3 w-3 inline mr-1" />
                        来源依据：{q.sourceBasis}
                      </div>
                    )}
                  </div>
                )}

                {/* Actions */}
                <div className="mt-3 pt-2.5 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                  <button
                    onClick={() => setExpandedId(expanded ? null : q.id)}
                    className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:text-indigo-800"
                  >
                    {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    {expanded ? '收起答案与解析' : '查看答案与解析'}
                  </button>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      onClick={() => onPracticeQuestion(q.courseId, q)}
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 px-2.5 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                    >
                      <Play className="h-3 w-3" /> 去刷题练习
                    </button>
                    <button
                      disabled={busyId === q.id}
                      onClick={() => handleToggleBookmark(q)}
                      className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs transition ${
                        q.isBookmarked
                          ? 'border-amber-300 bg-amber-50 text-amber-700 font-semibold'
                          : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      <Bookmark className="h-3 w-3" /> {q.isBookmarked ? '已收藏' : '收藏'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setFeedbackTarget(q)}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs text-slate-600 hover:border-amber-300 hover:bg-amber-50 hover:text-amber-700"
                    >
                      <Flag className="h-3 w-3" /> 报错
                    </button>
                    {canShare && (
                      <button
                        disabled={busyId === q.id}
                        onClick={() => handleRequestShare(q)}
                        data-testid={`share-question-btn-${q.id}`}
                        className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100"
                      >
                        <Send className="h-3 w-3" /> 申请共享至公共库
                      </button>
                    )}
                    {canDelete && (
                      <button
                        disabled={busyId === q.id}
                        onClick={() => handleDelete(q)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-xs text-slate-500 hover:border-rose-300 hover:text-rose-600"
                      >
                        <Trash2 className="h-3 w-3" /> 删除
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {feedbackTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                <Flag className="h-4 w-4 text-amber-600" /> 题目纠错反馈
              </h3>
              <button onClick={() => setFeedbackTarget(null)} className="rounded-lg p-1 text-slate-400 hover:bg-slate-100">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleFeedbackSubmit} className="space-y-3">
              <select
                value={feedbackReason}
                onChange={(e) => setFeedbackReason(e.target.value as QuestionFeedbackIssueType)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs bg-white"
              >
                <option value="wrong_answer">标准答案有误</option>
                <option value="missing_image">题目缺图（原题应有配图但未显示）</option>
                <option value="wrong_image">配图错误（与题干不符或复用错图）</option>
                <option value="cropped_image">图片裁切不完整或混入邻题</option>
                <option value="answer_leaked_in_image">题干图片泄露参考答案</option>
                <option value="blurry_image">图片模糊看不清</option>
                <option value="unclear">题干/选项歧义</option>
                <option value="out_of_scope">超出考纲范围</option>
                <option value="duplicate">与题库重复</option>
                <option value="typo">排版/公式错误</option>
                <option value="other">其他问题</option>
              </select>
              <textarea
                rows={3}
                value={feedbackDetail}
                onChange={(e) => setFeedbackDetail(e.target.value)}
                placeholder="请描述具体问题..."
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
              />
              <input
                type="text"
                value={feedbackSuggested}
                onChange={(e) => setFeedbackSuggested(e.target.value)}
                placeholder="建议答案（选填）"
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
              />
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setFeedbackTarget(null)} className="rounded-xl px-3.5 py-1.5 text-xs text-slate-600 hover:bg-slate-100">
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submittingFeedback}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
                >
                  {submittingFeedback && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  提交反馈
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
