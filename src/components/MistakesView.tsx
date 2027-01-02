import React, { Suspense, lazy, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  Loader2,
  ClipboardList,
  X,
  Calendar,
  BookMarked,
  Clock,
  MessageCircle,
  MessageSquareText,
  NotebookPen,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { DiscussionPanel } from '../features/comments';
import { drillApi } from '../features/drill';
import { examApi } from '../features/exam';
import { mistakesApi } from '../features/mistakes';
import {
  buildMistakeQuestionContext,
  buildMistakesOverviewContext,
  useAiPageContext,
  useRegisterAiPageContext,
  useRegisterQuestionContextResolver,
} from '../features/ai-agent';
import {
  ERROR_CATEGORY_LABELS,
  QUESTION_TYPE_META,
  type Course,
  type EnhancedMistakeRecord,
  type ErrorCategory,
  type Question,
} from '../types';
import { RichContent } from './RichContent';
import { MissingImageNotice, QuestionMedia } from '../shared/components/QuestionMedia';
import { StructuredTableRenderer } from '../shared/components/StructuredTableRenderer';
import { QuestionVerifyBar } from './QuestionVerifyBar';
import { MaterialSubScoresView, parseMaterialAnswers } from './MaterialAnalysisSection';

const LazyMistakeNoteStudio = lazy(() =>
  import('../features/notes/components/NoteStudioModal').then((m) => ({ default: m.NoteStudioModal }))
);

interface MistakesViewProps {
  userId?: string;
  course: Course;
  isAdmin?: boolean;
  hasExternalTiku?: boolean;
  onOpenWeaknessExam: (examId: string) => void;
  onRefreshCourse: () => void;
}

export const MistakesView: React.FC<MistakesViewProps> = ({
  userId = '',
  course,
  isAdmin = false,
  hasExternalTiku,
  onOpenWeaknessExam,
  onRefreshCourse,
}) => {
  const [records, setRecords] = useState<EnhancedMistakeRecord[]>([]);
  const [statusFilter, setStatusFilter] = useState<'active_or_reviewing' | 'active' | 'reviewing' | 'graduated' | 'all'>(
    'active_or_reviewing'
  );
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [dueOnly, setDueOnly] = useState(false);

  const [variantLoadingId, setVariantLoadingId] = useState<string | null>(null);
  const [variantModalQ, setVariantModalQ] = useState<Question | null>(null);
  const [showVariantAns, setShowVariantAns] = useState(false);
  const [editingReason, setEditingReason] = useState<Record<string, string>>({});
  const [editingRef, setEditingRef] = useState<Record<string, string>>({});
  const [noteMistake, setNoteMistake] = useState<EnhancedMistakeRecord | null>(null);
  const [commentMistakeQId, setCommentMistakeQId] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const { openTeacher } = useAiPageContext();

  const buildContextForMistakeId = (qid: string) => {
    const idx = records.findIndex((r) => r.question.id === qid || r.questionId === qid);
    if (idx < 0) return null;
    const m = records[idx];
    return buildMistakeQuestionContext({
      courseId: course.id,
      courseName: course.name,
      questionId: m.question.id,
      chapterId: m.question.chapterId || null,
      index: idx + 1,
      total: records.length,
      lastUserAnswer: m.lastUserAnswer || null,
      errorCategoryLabel: ERROR_CATEGORY_LABELS[m.errorCategory] || m.errorCategory,
      errorReason: editingReason[m.id] ?? m.errorReason ?? '',
      typeLabel: QUESTION_TYPE_META[m.question.type]?.label || m.question.type,
    });
  };

  // Do NOT default to records[0] when user has not explicitly selected a mistake!
  useRegisterAiPageContext(
    buildMistakesOverviewContext({
      courseId: course.id,
      courseName: course.name,
      count: records.length,
    })
  );

  // Unified resolver shared by both "问私人老师" button and GlobalSelectionPopover text selection
  useRegisterQuestionContextResolver(buildContextForMistakeId);

  const loadMistakes = () => {
    mistakesApi
      .listByCourse(course.id, { status: statusFilter, category: categoryFilter, dueOnly })
      .then((list) => {
        setRecords(list);
        const rMap: Record<string, string> = {};
        const refMap: Record<string, string> = {};
        for (const item of list) {
          rMap[item.id] = item.errorReason || '';
          refMap[item.id] = item.textbookRef || '';
        }
        setEditingReason(rMap);
        setEditingRef(refMap);
      })
      .catch(() => {});
  };

  useEffect(() => {
    loadMistakes();
  }, [course.id, statusFilter, categoryFilter, dueOnly]);

  const handleUpdateMistake = async (
    id: string,
    patch: { errorCategory?: ErrorCategory; errorReason?: string; textbookRef?: string; nextRetestAt?: string | null; status?: 'active' | 'reviewing' | 'graduated' }
  ) => {
    await mistakesApi.update(id, patch);
    setMsg('已更新错题归因与复测安排');
    loadMistakes();
  };

  const handleCreateRetestExam = async (onlyDue: boolean) => {
    const nowMs = Date.now();
    const targetIds = records
      .filter((r) => r.status !== 'graduated')
      .filter((r) => !onlyDue || !r.nextRetestAt || new Date(r.nextRetestAt).getTime() <= nowMs)
      .map((r) => r.questionId);
    const uniqueIds = Array.from(new Set(targetIds));
    if (uniqueIds.length === 0) {
      setMsg(onlyDue ? '当前没有到期需复测的错题' : '当前没有活跃错题');
      return;
    }
    const res = await examApi.createWeaknessExam(course.id, {
      questionIds: uniqueIds.slice(0, 20),
      mode: 'retest_drill',
      title: `《${course.name}》${onlyDue ? '到期错题间隔复测卷' : '错题攻坚重刷卷'}`,
    });
    onOpenWeaknessExam(res.id);
  };

  const handleGenerateVariant = async (questionId: string) => {
    setVariantLoadingId(questionId);
    setMsg('');
    try {
      const q = await drillApi.generateVariant(questionId);
      setVariantModalQ(q);
      setShowVariantAns(false);
      onRefreshCourse();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setVariantLoadingId(null);
    }
  };

  const activeOrReviewingCount = records.filter((r) => r.status !== 'graduated').length;
  const dueCount = records.filter(
    (r) => r.status !== 'graduated' && (!r.nextRetestAt || new Date(r.nextRetestAt).getTime() <= Date.now())
  ).length;

  return (
    <div className="space-y-5">
      {/* Header & Controls */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-extrabold text-slate-900 flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-rose-600" /> 《{course.name}》错题归因与间隔复测系统
            </h1>
            <p className="text-xs text-slate-500 mt-0.5">
              规则：一道错题仅重做对 1 次会进入「复测巩固中」并安排间隔复测；需连续多次间隔复测通过后才移出重点错题并保留完整历史。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {dueCount > 0 && (
              <button
                onClick={() => handleCreateRetestExam(true)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-bold text-white hover:bg-amber-600"
              >
                <Clock className="h-3.5 w-3.5" /> 立即复测到期错题 ({dueCount})
              </button>
            )}
            {activeOrReviewingCount > 0 && (
              <button
                onClick={() => handleCreateRetestExam(false)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-rose-700"
              >
                <ClipboardList className="h-3.5 w-3.5" /> 组错题攻坚复测卷 ({activeOrReviewingCount})
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
          <div className="flex flex-wrap gap-1.5">
            {[
              { id: 'active_or_reviewing', label: '重点待攻克 & 复测中' },
              { id: 'active', label: '尚未做对(高危)' },
              { id: 'reviewing', label: '已对1次·待间隔复测' },
              { id: 'graduated', label: '已多次复测通过(历史)' },
              { id: 'all', label: '全部历史' },
            ].map((s) => (
              <button
                key={s.id}
                onClick={() => setStatusFilter(s.id as typeof statusFilter)}
                className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${
                  statusFilter === s.id ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs"
            >
              <option value="all">全部错误类型</option>
              {Object.entries(ERROR_CATEGORY_LABELS).map(([k, lbl]) => (
                <option key={k} value={k}>
                  {lbl}
                </option>
              ))}
            </select>
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer">
              <input type="checkbox" checked={dueOnly} onChange={(e) => setDueOnly(e.target.checked)} className="rounded" />
              仅看到期需复测
            </label>
          </div>
        </div>
      </div>

      {msg && <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2 text-xs text-indigo-800">{msg}</div>}

      {/* Mistake Cards */}
      {records.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-14 text-center">
          <CheckCircle2 className="h-10 w-10 text-emerald-400 mx-auto mb-2" />
          <div className="text-base font-bold text-slate-700">当前筛选下没有错题记录</div>
          <p className="text-xs text-slate-400 mt-1">在专项刷题或模拟考试中失分的题目（不含AI批改失败的待批改题）会自动进入此处。</p>
        </div>
      ) : (
        <div className="space-y-4">
          {records.map((m, mIdx) => {
            const isDue = m.status !== 'graduated' && (!m.nextRetestAt || new Date(m.nextRetestAt).getTime() <= Date.now());
            return (
              <div key={m.id} data-qid={m.question.id} className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span
                      className={`rounded-md border px-2 py-0.5 font-semibold ${
                        QUESTION_TYPE_META[m.question.type]?.color || 'bg-slate-100'
                      }`}
                    >
                      {QUESTION_TYPE_META[m.question.type]?.label || m.question.type}
                    </span>
                    <span className="rounded bg-rose-50 px-2 py-0.5 font-bold text-rose-700">
                      累计错 {m.wrongCount} 次
                    </span>
                    <span
                      className={`rounded px-2 py-0.5 font-bold ${
                        m.status === 'graduated'
                          ? 'bg-emerald-100 text-emerald-800'
                          : m.status === 'reviewing'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-rose-100 text-rose-800'
                      }`}
                    >
                      {m.status === 'graduated'
                        ? '已复测毕业'
                        : m.status === 'reviewing'
                          ? `复测中（连续对 ${m.consecutiveCorrect} 次，还需间隔复测）`
                          : '重点高危错题'}
                    </span>
                    {isDue && (
                      <span className="rounded bg-orange-500 px-2 py-0.5 text-[11px] font-bold text-white">
                        今日到期需复测
                      </span>
                    )}
                    <span className="text-[11px] text-slate-400">
                      首错：{new Date(m.firstWrongAt).toLocaleDateString('zh-CN')}
                    </span>
                    {m.nextRetestAt && m.status !== 'graduated' && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-indigo-600 font-semibold">
                        <Calendar className="h-3 w-3" /> 下次复测：{new Date(m.nextRetestAt).toLocaleDateString('zh-CN')}
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {userId && (
                      <button
                        type="button"
                        data-testid={`mistake-open-note-btn-${m.id}`}
                        onClick={() => setNoteMistake(m)}
                        className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-100 whitespace-nowrap shrink-0"
                      >
                        <NotebookPen className="h-3.5 w-3.5 shrink-0" /> 手写笔记
                      </button>
                    )}
                    <button
                      onClick={() => handleGenerateVariant(m.questionId)}
                      disabled={variantLoadingId === m.questionId}
                      className="inline-flex items-center gap-1 rounded-lg border border-violet-200 bg-violet-50 px-2.5 py-1.5 text-xs font-semibold text-violet-700 hover:bg-violet-100 whitespace-nowrap shrink-0"
                    >
                      {variantLoadingId === m.questionId ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5 shrink-0" />
                      )}
                      同类变式
                    </button>
                    <button
                      onClick={() => {
                        const tomorrow = new Date(Date.now() + 86400000).toISOString();
                        handleUpdateMistake(m.id, { nextRetestAt: tomorrow, status: 'reviewing' });
                      }}
                      className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                      title="安排明天再次复测"
                    >
                      明日复测
                    </button>
                  </div>
                </div>

                {/* Stem */}
                <RichContent content={m.question.stem} />
                <StructuredTableRenderer tables={m.question.structuredTables} readOnly compact />
                <QuestionMedia media={m.question.media} role={['shared_material', 'stem', 'option', 'sub_question']} compact />
                {m.question.needsImage &&
                  !(m.question.media || []).some(
                    (x) =>
                      x.role === 'stem' ||
                      x.role === 'option' ||
                      x.role === 'sub_question' ||
                      x.role === 'shared_material'
                  ) && (
                    <MissingImageNotice reason={m.question.missingImageReason} />
                  )}

                {/* Error Attribution Editor */}
                <div className="grid grid-cols-1 md:grid-cols-12 gap-2 rounded-xl bg-slate-50 border border-slate-200/80 p-3 text-xs items-center">
                  <div className="md:col-span-3">
                    <select
                      value={m.errorCategory}
                      onChange={(e) => handleUpdateMistake(m.id, { errorCategory: e.target.value as ErrorCategory })}
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 font-semibold"
                    >
                      {Object.entries(ERROR_CATEGORY_LABELS).map(([k, lbl]) => (
                        <option key={k} value={k}>
                          错因分类：{lbl}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="md:col-span-5">
                    <input
                      type="text"
                      value={editingReason[m.id] ?? ''}
                      onChange={(e) => setEditingReason((p) => ({ ...p, [m.id]: e.target.value }))}
                      onBlur={() => {
                        if ((editingReason[m.id] || '') !== m.errorReason) {
                          handleUpdateMistake(m.id, { errorReason: editingReason[m.id] || '' });
                        }
                      }}
                      placeholder="记录具体错因（如：30dB忘记换算成1000）..."
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5"
                    />
                  </div>
                  <div className="md:col-span-4 flex items-center gap-1.5">
                    <BookMarked className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                    <input
                      type="text"
                      value={editingRef[m.id] ?? ''}
                      onChange={(e) => setEditingRef((p) => ({ ...p, [m.id]: e.target.value }))}
                      onBlur={() => {
                        if ((editingRef[m.id] || '') !== m.textbookRef) {
                          handleUpdateMistake(m.id, { textbookRef: editingRef[m.id] || '' });
                        }
                      }}
                      placeholder="课本页码/章节位置（如：第4章 P142）"
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5"
                    />
                  </div>
                </div>

                {/* History Timeline Pills */}
                {m.history.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="text-slate-400 font-semibold">作答轨迹：</span>
                    {m.history.slice(-8).map((h, i) => (
                      <span
                        key={i}
                        className={`rounded px-1.5 py-0.5 font-mono font-bold ${
                          h.isCorrect ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'
                        }`}
                      >
                        {new Date(h.at).toLocaleDateString('zh-CN')} {h.isCorrect ? '✓' : '✕'}
                      </span>
                    ))}
                  </div>
                )}

                {m.question.type === 'material_analysis' && (m.question.subQuestions?.length || 0) > 0 ? (
                  <div className="space-y-3 text-xs">
                    {(() => {
                      const parsed = parseMaterialAnswers(m.lastUserAnswer || '', m.question.subQuestions!);
                      return (
                        <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-3.5 space-y-2">
                          <div className="font-bold text-rose-700">最近错误作答（分问）：</div>
                          {parsed.legacyText ? (
                            <RichContent content={parsed.legacyText} />
                          ) : (
                            m.question.subQuestions!.map((sq, si) => (
                              <div key={sq.id} className="rounded-lg bg-white/80 p-2 border border-rose-100">
                                <div className="font-semibold text-slate-700 mb-0.5">第({si + 1})问：</div>
                                <RichContent content={parsed.map[sq.id]?.trim() || '（未作答）'} />
                              </div>
                            ))
                          )}
                        </div>
                      );
                    })()}
                    <MaterialSubScoresView
                      subQuestions={m.question.subQuestions!}
                      showReferenceAnswers={true}
                    />
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                    <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-3.5">
                      <div className="font-bold text-rose-700 mb-1">最近错误作答</div>
                      <RichContent content={m.lastUserAnswer || '（未作答）'} />
                    </div>
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-3.5 space-y-2">
                      <div className="font-bold text-emerald-700 mb-1">标准答案</div>
                      <RichContent content={m.question.answer || ''} />
                      <QuestionMedia media={m.question.media} role="reference_answer" compact />
                      <QuestionMedia media={m.question.media} role="explanation" compact />
                    </div>
                  </div>
                )}

                {m.question.knowledgePoints.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 text-[11px]">
                    <span className="text-slate-400">关联考点：</span>
                    {m.question.knowledgePoints.map((kp, i) => (
                      <span key={i} className="rounded bg-indigo-50 px-2 py-0.5 font-semibold text-indigo-700">
                        #{kp}
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex-1 min-w-[260px]">
                    <QuestionVerifyBar
                      question={m.question}
                      isAdmin={isAdmin}
                      hasExternalTiku={hasExternalTiku}
                      onQuestionUpdated={() => loadMistakes()}
                    />
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      data-testid={`mistake-discussion-btn-${m.question.id}`}
                      onClick={() => setCommentMistakeQId(m.question.id)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-white px-3 py-2 text-xs font-bold text-indigo-700 hover:bg-indigo-50"
                      title="查看和参与本题公开评论"
                    >
                      <MessageCircle className="h-3.5 w-3.5" /> 讨论
                    </button>
                    <button
                      type="button"
                      data-testid="mistake-ask-teacher-btn"
                      onClick={() =>
                        openTeacher({
                          targetQuestionId: m.question.id,
                          pageContextOverride: buildContextForMistakeId(m.question.id) || undefined,
                        })
                      }
                      className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-indigo-700"
                      title="唤起右下角全局 AI 私人老师精讲本题"
                    >
                      <MessageSquareText className="h-3.5 w-3.5" /> 问私人老师
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Variant Modal */}
      {commentMistakeQId &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed inset-0 z-[1300] flex justify-end bg-slate-950/40 backdrop-blur-[2px]"
            onClick={() => setCommentMistakeQId(null)}
          >
            <div
              className="flex h-full w-full max-w-md flex-col border-l border-slate-200 bg-white shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
                <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
                  <MessageCircle className="h-4 w-4 text-indigo-600" /> 本题公开讨论
                </div>
                <button
                  type="button"
                  onClick={() => setCommentMistakeQId(null)}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="min-h-0 flex-1">
                <DiscussionPanel targetType="question" targetId={commentMistakeQId} userId={userId} compact />
              </div>
            </div>
          </div>,
          document.body
        )}

      {variantModalQ && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-2xl max-h-[85vh] flex flex-col rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <h3 className="text-base font-bold text-slate-900">同类变式巩固题（已加入题库并自动关联考点）</h3>
              <button onClick={() => setVariantModalQ(null)} className="text-slate-400 hover:text-slate-600">
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="p-6 overflow-y-auto space-y-4">
              <RichContent content={variantModalQ.stem} />
              <QuestionMedia
                media={variantModalQ.media}
                role={['stem', 'option', 'sub_question']}
                hideAnswerMedia={!showVariantAns}
                compact
              />
              {variantModalQ.needsImage &&
                !(variantModalQ.media || []).some(
                  (x) => x.role === 'stem' || x.role === 'option' || x.role === 'sub_question'
                ) && <MissingImageNotice reason={variantModalQ.missingImageReason} />}
              {!showVariantAns ? (
                <button
                  onClick={() => setShowVariantAns(true)}
                  className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
                >
                  查看标准答案与解析
                </button>
              ) : (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 space-y-2 text-sm">
                  <div className="font-bold text-emerald-800">标准答案：</div>
                  <RichContent content={variantModalQ.answer || ''} />
                  <QuestionMedia media={variantModalQ.media} role="reference_answer" compact />
                  {variantModalQ.explanation && <RichContent content={variantModalQ.explanation} className="text-xs pt-2" />}
                  <QuestionMedia media={variantModalQ.media} role="explanation" compact />
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      {noteMistake && userId && (
        <Suspense fallback={null}>
          <LazyMistakeNoteStudio
            userId={userId}
            target={{
              targetType: 'question',
              targetId: noteMistake.questionId,
              courseId: course.id,
              title: `错题复盘 · ${noteMistake.question.stem.replace(/\s+/g, ' ').slice(0, 32)}`,
              ensureHandwritingPage: true,
            }}
            initialMode="handwriting"
            leftReferencePane={{
              title: '错题复盘对照',
              subtitle: `${course.name} · 错因记录`,
              quoteMarkdown: `**标准答案：**\n${noteMistake.question.answer}\n\n**详细解析：**\n${noteMistake.question.explanation}`,
              content: (
                <div className="space-y-3 text-xs">
                  <RichContent content={noteMistake.question.stem} />
                  {noteMistake.errorReason && (
                    <div className="rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-amber-900">
                      <strong>个人错因：</strong>
                      {noteMistake.errorReason}
                    </div>
                  )}
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3 space-y-1">
                    <div className="font-bold text-emerald-800">标准答案与解析</div>
                    <RichContent content={noteMistake.question.answer || '（暂无标准答案）'} />
                    <RichContent content={noteMistake.question.explanation || ''} />
                  </div>
                </div>
              ),
            }}
            onClose={() => setNoteMistake(null)}
          />
        </Suspense>
      )}
    </div>
  );
};
