import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Eye,
  FileSearch,
  FileText,
  Info,
  Loader2,
  MessageSquareWarning,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import type {
  Course,
  ExamCompletenessStatus,
  ExamTemplateItemSummary,
  HistoricalPaperCandidate,
  LegacyReviewStatusMigrationPreview,
  PaperSourceCategory,
  PastPaperEdition,
  PastPaperFeedbackType,
  PastPaperIntegrityCheck,
  PastPaperListCardItem,
  PastPaperReviewStatus,
} from '../../../shared/types';
import { examApi } from '../api';
import { invalidatePastPaperListCache, usePastPaperListCache } from '../hooks/usePastPaperListCache';
import { OriginalPaperViewerModal } from './OriginalPaperViewerModal';
import { PAPER_EDITION_META, PastPaperReviewWorkbench, REVIEW_STATUS_META } from './PastPaperReviewWorkbench';

export function getPaperSourceCategoryMeta(category?: PaperSourceCategory): {
  label: string;
  shortLabel: string;
  badgeClass: string;
} {
  switch (category) {
    case 'textbook_paper':
      return {
        label: '教材配套试卷',
        shortLabel: '教材配套',
        badgeClass: 'bg-teal-50 text-teal-800 border-teal-200',
      };
    case 'teacher_paper':
      return {
        label: '老师提供的试卷',
        shortLabel: '老师提供',
        badgeClass: 'bg-amber-50 text-amber-900 border-amber-200',
      };
    case 'practice_set':
      return {
        label: '其他成套练习',
        shortLabel: '成套练习',
        badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
      };
    case 'past_exam':
    default:
      return {
        label: '历年考试真题',
        shortLabel: '历年真题',
        badgeClass: 'bg-indigo-100 text-indigo-800 border-indigo-200',
      };
  }
}

export function getTemplatePaperKindMeta(
  tpl: Pick<PastPaperListCardItem, 'paperKind' | 'sourceMode'> & { paperSourceCategory?: PaperSourceCategory }
): {
  label: string;
  badgeClass: string;
} {
  const kind =
    tpl.paperKind || (tpl.sourceMode === 'bank_only' ? 'bank_only' : tpl.sourceMode === 'ai_fresh' ? 'ai_fresh' : 'hybrid');
  switch (kind) {
    case 'past_exam': {
      const catMeta = getPaperSourceCategoryMeta(tpl.paperSourceCategory);
      return { label: catMeta.label, badgeClass: catMeta.badgeClass };
    }
    case 'ai_fresh':
      return { label: 'AI 原创模拟卷', badgeClass: 'bg-violet-100 text-violet-800 border-violet-200' };
    case 'bank_only':
      return { label: '题库模拟卷', badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-200' };
    case 'user_shared':
      return { label: '用户共享模拟卷', badgeClass: 'bg-sky-100 text-sky-800 border-sky-200' };
    default:
      return { label: '智能混合模拟卷', badgeClass: 'bg-slate-100 text-slate-700 border-slate-200' };
  }
}

export function getCompletenessMeta(status: ExamCompletenessStatus): {
  label: string;
  badgeClass: string;
} {
  switch (status) {
    case 'complete':
      return { label: '完整原卷', badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
    case 'partial':
      return { label: '部分收录', badgeClass: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'needs_manual_confirm':
      return { label: '待人工确认', badgeClass: 'bg-orange-50 text-orange-800 border-orange-200' };
    case 'missing_image':
      return { label: '部分缺图', badgeClass: 'bg-rose-50 text-rose-700 border-rose-200' };
    case 'missing_answer':
      return { label: '部分缺答案', badgeClass: 'bg-rose-50 text-rose-700 border-rose-200' };
  }
}

function getStudentStatusBadge(tpl: PastPaperListCardItem): { label: string; badgeClass: string } {
  if (tpl.paperEdition !== 'full_original') {
    return PAPER_EDITION_META[tpl.paperEdition];
  }
  if (tpl.audit.isPartialPaper) {
    return { label: '部分收录', badgeClass: 'bg-amber-50 text-amber-800 border-amber-200' };
  }
  return { label: '完整原卷', badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
}

interface PastPapersTabViewProps {
  course: Course;
  userId?: string;
  templates?: ExamTemplateItemSummary[];
  isAdmin: boolean;
  startingTemplateId: string | null;
  onStartExam: (tpl: PastPaperListCardItem, timingMode: 'timed' | 'untimed', options?: { allowPartial?: boolean }) => void;
  onStartDrill: (tpl: PastPaperListCardItem, mode: 'normal' | 'skim') => void;
  onToggleVerify?: (tpl: PastPaperListCardItem) => void;
  onRefreshTemplates: () => void;
  onOpenImportWithMaterial?: (materialId?: string | null) => void;
  onTotalCountChange?: (total: number) => void;
}

export const PastPapersTabView: React.FC<PastPapersTabViewProps> = ({
  course,
  userId = '',
  isAdmin,
  startingTemplateId,
  onStartExam,
  onStartDrill,
  onRefreshTemplates,
  onOpenImportWithMaterial,
  onTotalCountChange,
}) => {
  // Server-side paginated filter state
  const [page, setPage] = useState(1);
  const pageSize = 16;
  const [sourceCategoryFilter, setSourceCategoryFilter] = useState<'all' | PaperSourceCategory>('all');
  const [yearFilter, setYearFilter] = useState('all');
  const [semesterFilter, setSemesterFilter] = useState('all');
  const [variantFilter, setVariantFilter] = useState<'all' | 'A' | 'B'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | ExamCompletenessStatus>('all');
  const [reviewStatusFilter, setReviewStatusFilter] = useState<'all' | PastPaperReviewStatus>('all');
  const [editionFilter, setEditionFilter] = useState<'all' | PastPaperEdition>('all');
  const [keywordInput, setKeywordInput] = useState('');
  const [debouncedKeyword, setDebouncedKeyword] = useState('');
  const [examTimingPref, setExamTimingPref] = useState<'timed' | 'untimed'>('timed');

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedKeyword(keywordInput);
      setPage(1);
    }, 220);
    return () => clearTimeout(t);
  }, [keywordInput]);

  useEffect(() => {
    setSourceCategoryFilter('all');
    setYearFilter('all');
    setSemesterFilter('all');
    setVariantFilter('all');
    setStatusFilter('all');
    setReviewStatusFilter('all');
    setEditionFilter('all');
    setKeywordInput('');
    setDebouncedKeyword('');
    setPage(1);
  }, [course.id]);

  // Lightweight paginated list with user-scoped SWR cache + request deduplication
  const { data: listResp, loading, revalidating, error: listError, refresh } = usePastPaperListCache(
    userId,
    course.id,
    {
      page,
      pageSize,
      sourceCategory: sourceCategoryFilter,
      year: yearFilter,
      semester: semesterFilter,
      variant: variantFilter,
      status: statusFilter,
      reviewStatus: reviewStatusFilter,
      edition: editionFilter,
      keyword: debouncedKeyword,
    }
  );

  const items = listResp?.items || [];
  const facets = listResp?.facets;
  const totalCount = listResp?.total ?? 0;
  const totalPages = listResp?.totalPages ?? 1;

  useEffect(() => {
    if (facets && typeof facets.total === 'number') {
      onTotalCountChange?.(facets.total);
    }
  }, [facets?.total, onTotalCountChange]);

  // Modals: Original Viewer, Admin Review Workbench, Student Detail Modal, Student Feedback Modal, Pre-exam Integrity Modal
  const [viewerTemplateId, setViewerTemplateId] = useState<string | null>(null);
  const [workbenchTemplateId, setWorkbenchTemplateId] = useState<string | null>(null);
  const [detailModalPaper, setDetailModalPaper] = useState<PastPaperListCardItem | null>(null);
  const [feedbackPaper, setFeedbackPaper] = useState<PastPaperListCardItem | null>(null);
  const [feedbackType, setFeedbackType] = useState<PastPaperFeedbackType>('missing_question');
  const [feedbackRawNo, setFeedbackRawNo] = useState('');
  const [feedbackDetail, setFeedbackDetail] = useState('');
  const [submittingFeedback, setSubmittingFeedback] = useState(false);

  const [preflight, setPreflight] = useState<{
    tpl: PastPaperListCardItem;
    timingMode: 'timed' | 'untimed';
    integrity: PastPaperIntegrityCheck;
  } | null>(null);
  const [checkingPreflightId, setCheckingPreflightId] = useState<string | null>(null);

  // Admin ON-DEMAND candidate scanner (NEVER auto-fired on mount!)
  const [candidatesOpen, setCandidatesOpen] = useState(false);
  const [candidates, setCandidates] = useState<HistoricalPaperCandidate[]>([]);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const [restoringKey, setRestoringKey] = useState<string | null>(null);

  // Admin Legacy Verification Audit Migration modal (previewable & reversible)
  const [legacyPreview, setLegacyPreview] = useState<LegacyReviewStatusMigrationPreview | null>(null);
  const [legacyBatchId, setLegacyBatchId] = useState<string | null>(null);
  const [legacyBusy, setLegacyBusy] = useState(false);

  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const handleRequestStartExam = async (tpl: PastPaperListCardItem, timingMode: 'timed' | 'untimed') => {
    setCheckingPreflightId(tpl.id);
    setNotice(null);
    try {
      const view = await examApi.getPastPaperView(tpl.id);
      if (view.integrityCheck?.hasAnomalies) {
        setPreflight({ tpl, timingMode, integrity: view.integrityCheck });
        return;
      }
      onStartExam(tpl, timingMode, { allowPartial: false });
    } catch {
      onStartExam(tpl, timingMode, { allowPartial: false });
    } finally {
      setCheckingPreflightId(null);
    }
  };

  const handleScanCandidatesOnDemand = async () => {
    if (!isAdmin) return;
    setCandidatesOpen(true);
    setLoadingCandidates(true);
    setNotice(null);
    try {
      const res = await examApi.getPastPaperCandidates(course.id);
      setCandidates((res.candidates || []).filter((c) => c.category !== 'existing_template'));
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '扫描待还原试卷失败' });
    } finally {
      setLoadingCandidates(false);
    }
  };

  const handleQuickRestoreCandidate = async (c: HistoricalPaperCandidate) => {
    if (c.matchedQuestions.length === 0) return;
    setRestoringKey(c.candidateKey);
    setNotice(null);
    try {
      const restored = await examApi.restorePastPaper(course.id, {
        title: c.title,
        examYear: c.examYear,
        semester: c.semester,
        schoolName: c.schoolName,
        paperVariant: c.paperVariant,
        sourceMaterialId: c.sourceMaterialId,
        importJobId: c.importJobId,
        originalFileContainsAnswers: c.originalFileContainsAnswers,
        completenessStatus: c.legacyCapSuspected ? 'partial' : 'complete',
        items: c.matchedQuestions.map((q, i) => ({
          questionId: q.questionId,
          rawNumber: q.rawNumber || String(i + 1),
          sectionTitle: q.sectionTitle || '',
          maxScore: q.score,
          scoreSource: q.score && q.score > 0 ? 'original_paper' : 'estimated_by_type',
        })),
      });
      setNotice({
        type: 'ok',
        text: `已零 Token 还原《${restored.title}》（复用 ${restored.questionCount} 道真题，当前状态为「待复核」，可点击「复核原卷」逐题核对）。`,
      });
      invalidatePastPaperListCache(course.id);
      await refresh(true);
      onRefreshTemplates();
      setCandidates((prev) => prev.filter((x) => x.candidateKey !== c.candidateKey));
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '还原失败' });
    } finally {
      setRestoringKey(null);
    }
  };

  const handleSubmitFeedback = async () => {
    if (!feedbackPaper || !feedbackDetail.trim()) return;
    setSubmittingFeedback(true);
    setNotice(null);
    try {
      await examApi.submitPastPaperFeedback(feedbackPaper.id, {
        feedbackType,
        rawNumber: feedbackRawNo.trim(),
        detail: feedbackDetail.trim(),
      });
      setNotice({ type: 'ok', text: `已提交关于《${feedbackPaper.title}》的反馈，管理员将在原卷复核工作台统一核实处理。` });
      setFeedbackPaper(null);
      setFeedbackRawNo('');
      setFeedbackDetail('');
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '提交反馈失败' });
    } finally {
      setSubmittingFeedback(false);
    }
  };

  const handleOpenLegacyAuditPreview = async () => {
    setLegacyBusy(true);
    setNotice(null);
    try {
      const prev = await examApi.previewLegacyReviewMigration(course.id);
      setLegacyPreview(prev);
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '加载历史核验审计失败' });
    } finally {
      setLegacyBusy(false);
    }
  };

  const handleApplyLegacyMigration = async () => {
    setLegacyBusy(true);
    try {
      const res = await examApi.applyLegacyReviewMigration(course.id);
      setLegacyBatchId(res.batchId);
      setLegacyPreview(null);
      await refresh(true);
      setNotice({
        type: 'ok',
        text: `已将 ${res.migratedCount} 份缺乏人工复核依据的历史原卷重置为「待复核」（批次 ${res.batchId}，支持一键回滚）。`,
      });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '迁移失败' });
    } finally {
      setLegacyBusy(false);
    }
  };

  const handleRollbackLegacyMigration = async () => {
    if (!legacyBatchId) return;
    setLegacyBusy(true);
    try {
      const res = await examApi.rollbackLegacyReviewMigration(course.id, legacyBatchId);
      setLegacyBatchId(null);
      await refresh(true);
      setNotice({ type: 'ok', text: `已回滚 ${res.restoredCount} 份历史原卷的核验状态。` });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '回滚失败' });
    } finally {
      setLegacyBusy(false);
    }
  };

  return (
    <div data-testid="past-papers-tab-view" className="space-y-4">
      {/* Compact Header & Filter Bar */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-slate-900 flex items-center gap-2">
              <FileText className="h-4 w-4 text-indigo-600" />
              原卷资源库（{facets?.total ?? totalCount} 套）
              {revalidating && <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-500" />}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              保留原卷题号、顺序、大题分组与配图，支持原卷考试、逐题练习、原卷看刷与原卷对照。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={examTimingPref}
              onChange={(e) => setExamTimingPref(e.target.value as 'timed' | 'untimed')}
              className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700"
            >
              <option value="timed">原卷开考：限时模式</option>
              <option value="untimed">原卷开考：不限时练习</option>
            </select>
            {isAdmin && (
              <>
                <button
                  type="button"
                  data-testid="admin-scan-candidates-btn"
                  onClick={() => void handleScanCandidatesOnDemand()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  <FileSearch className="h-3.5 w-3.5 text-indigo-600" /> 扫描待还原原卷
                </button>
                <button
                  type="button"
                  data-testid="admin-legacy-audit-btn"
                  onClick={() => void handleOpenLegacyAuditPreview()}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                >
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" /> 历史核验审计
                </button>
              </>
            )}
            {onOpenImportWithMaterial && (
              <button
                type="button"
                onClick={() => onOpenImportWithMaterial(null)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
              >
                <Sparkles className="h-3.5 w-3.5" /> 导入新真题试卷
              </button>
            )}
          </div>
        </div>

        {/* Source Category Filter Pills (Full-Dataset Facet Counts!) */}
        <div data-testid="paper-source-category-filters" className="flex flex-wrap items-center gap-2">
          {(
            [
              { key: 'all', label: '全部原卷' },
              { key: 'past_exam', label: '历年考试真题' },
              { key: 'textbook_paper', label: '教材配套试卷' },
              { key: 'teacher_paper', label: '老师提供的试卷' },
              { key: 'practice_set', label: '其他成套练习' },
            ] as const
          ).map((tab) => {
            const active = sourceCategoryFilter === tab.key;
            const count = facets?.bySourceCategory[tab.key] ?? 0;
            return (
              <button
                key={tab.key}
                type="button"
                data-testid={`paper-category-filter-${tab.key}`}
                onClick={() => {
                  setSourceCategoryFilter(tab.key);
                  setPage(1);
                }}
                className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors ${
                  active
                    ? 'border-indigo-600 bg-indigo-600 text-white shadow-xs'
                    : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`rounded-full px-1.5 text-[10px] font-bold ${
                    active ? 'bg-white/20 text-white' : 'bg-white text-slate-600 border border-slate-200'
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Search & Filters */}
        <div className={`grid grid-cols-1 sm:grid-cols-2 ${isAdmin ? 'lg:grid-cols-6' : 'lg:grid-cols-5'} gap-2`}>
          <div className="relative lg:col-span-2">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              data-testid="past-paper-search-input"
              value={keywordInput}
              onChange={(e) => setKeywordInput(e.target.value)}
              placeholder="搜索试卷名称、年份、学校..."
              className="w-full rounded-xl border border-slate-200 pl-8 pr-3 py-2 text-xs"
            />
          </div>
          <select
            value={yearFilter}
            onChange={(e) => {
              setYearFilter(e.target.value);
              setPage(1);
            }}
            className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs"
          >
            <option value="all">全部年份</option>
            {(facets?.byYear || []).map((y) => (
              <option key={y.value} value={y.value}>
                {y.value} 年 ({y.count})
              </option>
            ))}
          </select>
          <select
            value={variantFilter}
            onChange={(e) => {
              setVariantFilter(e.target.value as 'all' | 'A' | 'B');
              setPage(1);
            }}
            className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs"
          >
            <option value="all">全部卷别</option>
            <option value="A">A 卷 ({facets?.byVariant.A ?? 0})</option>
            <option value="B">B 卷 ({facets?.byVariant.B ?? 0})</option>
          </select>
          <select
            value={editionFilter}
            onChange={(e) => {
              setEditionFilter(e.target.value as 'all' | PastPaperEdition);
              setPage(1);
            }}
            className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs"
          >
            <option value="all">全部版本</option>
            <option value="full_original">完整原卷 ({facets?.byEdition.full_original ?? 0})</option>
            <option value="partial_original">部分收录 ({facets?.byEdition.partial_original ?? 0})</option>
            <option value="recall_edition">回忆版 ({facets?.byEdition.recall_edition ?? 0})</option>
            <option value="excerpt">节选版 ({facets?.byEdition.excerpt ?? 0})</option>
            <option value="teacher_selected">老师选题 ({facets?.byEdition.teacher_selected ?? 0})</option>
          </select>
          {isAdmin && (
            <select
              data-testid="admin-review-status-filter"
              value={reviewStatusFilter}
              onChange={(e) => {
                setReviewStatusFilter(e.target.value as 'all' | PastPaperReviewStatus);
                setPage(1);
              }}
              className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-xs"
            >
              <option value="all">全部审核状态</option>
              <option value="pending_review">待复核 ({facets?.byReviewStatus.pending_review ?? 0})</option>
              <option value="ai_prereviewed">AI已预审 ({facets?.byReviewStatus.ai_prereviewed ?? 0})</option>
              <option value="in_review">人工复核中 ({facets?.byReviewStatus.in_review ?? 0})</option>
              <option value="partially_verified">部分已核验 ({facets?.byReviewStatus.partially_verified ?? 0})</option>
              <option value="human_verified">人工已核验 ({facets?.byReviewStatus.human_verified ?? 0})</option>
            </select>
          )}
        </div>

        {(notice || listError) && (
          <div
            className={`rounded-xl border px-3.5 py-2.5 text-xs flex items-center justify-between gap-2 ${
              notice?.type === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-rose-200 bg-rose-50 text-rose-800'
            }`}
          >
            <span>{notice?.text || listError}</span>
            <div className="flex items-center gap-2">
              {legacyBatchId && (
                <button
                  type="button"
                  disabled={legacyBusy}
                  onClick={() => void handleRollbackLegacyMigration()}
                  className="rounded bg-amber-600 px-2 py-0.5 text-[11px] font-bold text-white"
                >
                  回滚迁移
                </button>
              )}
              <button type="button" onClick={() => setNotice(null)} className="font-semibold underline">
                关闭
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Paginated Past Paper Cards — Streamlined & Clean! */}
      {loading && items.length === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-12 flex items-center justify-center gap-2 text-xs text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin text-indigo-600" /> 正在加载原卷列表...
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center space-y-2">
          <BookOpen className="h-8 w-8 text-slate-300 mx-auto" />
          <div className="text-sm font-bold text-slate-700">
            {(facets?.total ?? 0) === 0 ? '本课程尚未建立原卷模板' : '没有符合当前筛选条件的原卷'}
          </div>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            {isAdmin
              ? '可点击上方「扫描待还原原卷」从历史资料零 Token 建卷，或通过「导入新真题试卷」上传整套试卷。'
              : '请调整搜索或筛选条件后重试。'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5">
          {items.map((tpl) => {
            const kindMeta = getTemplatePaperKindMeta(tpl);
            const studentBadge = getStudentStatusBadge(tpl);
            const reviewMeta = REVIEW_STATUS_META[tpl.reviewStatus];

            return (
              <div
                key={tpl.id}
                data-testid={`past-paper-card-${tpl.id}`}
                className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs hover:border-indigo-200 transition-colors space-y-3"
              >
                {/* Row 1: Compact Badges + Title + Admin Entry */}
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={`rounded-md border px-2 py-0.5 text-[10px] font-bold ${kindMeta.badgeClass}`}>
                        {kindMeta.label}
                      </span>
                      <span className={`rounded-md border px-2 py-0.5 text-[10px] font-bold ${studentBadge.badgeClass}`}>
                        {studentBadge.label}
                        {tpl.audit.hasReliableCompleteness && tpl.audit.completenessPercent !== null
                          ? ` · ${tpl.audit.completenessPercent}%`
                          : ''}
                      </span>
                      {tpl.examYear && (
                        <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-700">
                          {tpl.examYear}
                        </span>
                      )}
                      {tpl.semester && (
                        <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                          {tpl.semester}
                        </span>
                      )}
                      {tpl.paperVariant && (
                        <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[10px] font-bold text-indigo-700">
                          {tpl.paperVariant} 卷
                        </span>
                      )}
                      {/* Admin-only Review Status & Feedback Counter */}
                      {isAdmin && (
                        <>
                          <span className={`inline-flex items-center gap-0.5 rounded-md border px-2 py-0.5 text-[10px] font-bold ${reviewMeta.badgeClass}`}>
                            <ShieldCheck className="h-3 w-3" />
                            {tpl.reviewStatus === 'human_verified' && tpl.audit.isPartialPaper
                              ? '已核验 · 部分收录'
                              : reviewMeta.label}
                          </span>
                          {(tpl.openFeedbackCount || 0) > 0 && (
                            <span className="inline-flex items-center gap-0.5 rounded-md bg-rose-50 border border-rose-200 px-2 py-0.5 text-[10px] font-bold text-rose-700">
                              <MessageSquareWarning className="h-3 w-3" />
                              {tpl.openFeedbackCount} 条待处理反馈
                            </span>
                          )}
                        </>
                      )}
                    </div>

                    <h3 className="text-sm sm:text-base font-extrabold text-slate-900 leading-snug">{tpl.title}</h3>

                    {/* Streamlined Core Facts Row (NO verbose audit walls!) */}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
                      <span>
                        已收录 <strong>{tpl.audit.restoredCount}</strong> 题
                        {tpl.audit.hasReliableCompleteness && tpl.audit.expectedCount !== null && tpl.audit.expectedCount > tpl.audit.restoredCount && (
                          <span className="text-slate-400"> / {tpl.audit.expectedCount} 题</span>
                        )}
                      </span>
                      <span>
                        总分 <strong>{tpl.audit.originalTotalScore ?? tpl.audit.actualTotalScore}</strong> 分
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3 text-slate-400" />
                        {tpl.audit.originalDurationMinutes !== null ? `${tpl.audit.originalDurationMinutes} 分钟` : '参考 120 分钟'}
                      </span>
                      <span>
                        {tpl.myAttemptCount > 0 ? (
                          <strong className="text-indigo-700">
                            我已考 {tpl.myAttemptCount} 次
                            {tpl.myBestScore !== null ? ` · 最高 ${tpl.myBestScore} 分` : ''}
                          </strong>
                        ) : (
                          <span className="text-slate-400">尚未开考</span>
                        )}
                      </span>
                    </div>
                  </div>

                  {/* Admin Primary Entry: 「复核原卷」 */}
                  {isAdmin && (
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        data-testid={`review-past-paper-btn-${tpl.id}`}
                        onClick={() => setWorkbenchTemplateId(tpl.id)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 shadow-xs"
                      >
                        <Wrench className="h-3.5 w-3.5" /> 复核原卷
                      </button>
                    </div>
                  )}
                </div>

                {/* Row 2: 4 Primary Learning Buttons + Compact Secondary Links (Details & Feedback) */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={startingTemplateId === tpl.id || checkingPreflightId === tpl.id}
                      data-testid={`past-paper-start-exam-${tpl.id}`}
                      onClick={() => void handleRequestStartExam(tpl, examTimingPref)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {startingTemplateId === tpl.id || checkingPreflightId === tpl.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Play className="h-3.5 w-3.5" />
                      )}
                      原卷考试
                    </button>
                    <button
                      type="button"
                      data-testid={`past-paper-start-drill-${tpl.id}`}
                      onClick={() => onStartDrill(tpl, 'normal')}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" /> 逐题练习
                    </button>
                    <button
                      type="button"
                      data-testid={`past-paper-start-skim-${tpl.id}`}
                      onClick={() => onStartDrill(tpl, 'skim')}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100"
                    >
                      <Eye className="h-3.5 w-3.5" /> 原卷看刷
                    </button>
                    <button
                      type="button"
                      data-testid={`past-paper-view-original-${tpl.id}`}
                      onClick={() => setViewerTemplateId(tpl.id)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      <FileText className="h-3.5 w-3.5 text-indigo-600" /> 查看原卷
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      data-testid={`past-paper-details-btn-${tpl.id}`}
                      onClick={() => setDetailModalPaper(tpl)}
                      className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                    >
                      <Info className="h-3.5 w-3.5" /> 查看详情
                    </button>
                    <button
                      type="button"
                      data-testid={`past-paper-feedback-btn-${tpl.id}`}
                      onClick={() => {
                        setFeedbackPaper(tpl);
                        setFeedbackType('missing_question');
                        setFeedbackRawNo('');
                        setFeedbackDetail('');
                      }}
                      className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium text-slate-500 hover:bg-rose-50 hover:text-rose-700"
                    >
                      <MessageSquareWarning className="h-3.5 w-3.5" /> 反馈问题
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Server-Side Pagination Controls */}
      {totalPages > 1 && (
        <div
          data-testid="past-paper-pagination"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-5 py-3 text-xs"
        >
          <span className="text-slate-500">
            共 <strong>{totalCount}</strong> 套匹配原卷 · 当前第 <strong>{page}</strong> / {totalPages} 页
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-1.5 font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
            >
              <ChevronLeft className="h-3.5 w-3.5" /> 上一页
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-1.5 font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
            >
              下一页 <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Admin On-Demand Historical Candidate Drawer */}
      {isAdmin && candidatesOpen && (
        <div className="rounded-2xl border border-indigo-200 bg-white overflow-hidden">
          <div className="border-b border-indigo-100 bg-indigo-50/60 px-5 py-3.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
              <FileSearch className="h-4 w-4 text-indigo-600" />
              历史试卷扫描结果（{candidates.length} 份待还原）
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleScanCandidatesOnDemand()}
                className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-white px-2.5 py-1 text-xs font-semibold text-indigo-700"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loadingCandidates ? 'animate-spin' : ''}`} /> 重新扫描
              </button>
              <button type="button" onClick={() => setCandidatesOpen(false)} className="text-slate-400 hover:text-slate-700">
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
          {loadingCandidates ? (
            <div className="p-6 text-center text-xs text-slate-500">正在按需扫描历史资料与公共题库...</div>
          ) : candidates.length === 0 ? (
            <div className="p-6 text-center text-xs text-emerald-700">所有可识别的历史原卷均已建立模板 ✓</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {candidates.map((c) => (
                <div key={c.candidateKey} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                  <div className="space-y-1 min-w-0">
                    <div className="font-bold text-slate-900">{c.title}</div>
                    <div className="text-slate-500">{c.reason}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {c.matchedQuestions.length > 0 && (
                      <button
                        type="button"
                        disabled={restoringKey === c.candidateKey}
                        onClick={() => void handleQuickRestoreCandidate(c)}
                        className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-3 py-1.5 font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                      >
                        {restoringKey === c.candidateKey ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        )}
                        0 Token 建卷（{c.matchedQuestionCount} 题）
                      </button>
                    )}
                    {c.hasOriginalFile && onOpenImportWithMaterial && (
                      <button
                        type="button"
                        onClick={() => onOpenImportWithMaterial(c.sourceMaterialId)}
                        className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-700"
                      >
                        <Sparkles className="h-3.5 w-3.5" /> 重新完整解析
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Modal: Streamlined「查看详情」On-Demand Audit Breakdown */}
      {detailModalPaper && (
        <div
          data-testid="past-paper-detail-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
        >
          <div className="w-full max-w-lg rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div className="text-sm font-bold text-slate-900 truncate pr-4">原卷详情 · {detailModalPaper.title}</div>
              <button type="button" onClick={() => setDetailModalPaper(null)} className="text-slate-400 hover:text-slate-700">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-2.5">
                {[
                  { title: '题目完整度', dim: detailModalPaper.audit.questionCompleteness },
                  { title: '答案完整度', dim: detailModalPaper.audit.answerCompleteness },
                  { title: '配图完整度', dim: detailModalPaper.audit.imageCompleteness },
                  { title: '分值完整度', dim: detailModalPaper.audit.scoreCompleteness },
                ].map((d) => (
                  <div key={d.title} className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                    <div className="text-[11px] text-slate-500">{d.title}</div>
                    <div className="text-sm font-extrabold text-slate-900 mt-0.5">
                      {d.dim.percent !== null ? `${d.dim.percent}%` : '待确认'}
                    </div>
                    <div className="text-[11px] text-slate-600 mt-0.5">{d.dim.label}</div>
                  </div>
                ))}
              </div>

              <div className="rounded-xl border border-slate-200 p-3 space-y-1 text-slate-600">
                <div>
                  <strong>版本类型：</strong>
                  {PAPER_EDITION_META[detailModalPaper.paperEdition].label}
                </div>
                <div>
                  <strong>分值说明：</strong>当前可得分 {detailModalPaper.audit.actualTotalScore} 分
                  {detailModalPaper.audit.originalTotalScore !== null
                    ? `（原卷满分 ${detailModalPaper.audit.originalTotalScore} 分）`
                    : '（原卷满分待核验）'}
                  {detailModalPaper.audit.estimatedScoreItemCount > 0 &&
                    `；含 ${detailModalPaper.audit.estimatedScoreItemCount} 道按题型估算分值（共 ${detailModalPaper.audit.estimatedScoreSum} 分）`}
                </div>
                <div>
                  <strong>原卷文件：</strong>
                  {detailModalPaper.originalFile.hasOriginalFile
                    ? `${detailModalPaper.originalFile.fileName}${
                        detailModalPaper.originalFile.containsAnswers ? '（含参考答案，考试期间自动锁定）' : ''
                      }`
                    : '未关联原卷扫描文件'}
                </div>
              </div>

              {detailModalPaper.audit.warnings.length > 0 && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 space-y-1 text-amber-900">
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 text-amber-600" /> 数据完整度说明
                  </div>
                  {detailModalPaper.audit.warnings.map((w, i) => (
                    <div key={i}>• {w}</div>
                  ))}
                </div>
              )}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const p = detailModalPaper;
                    setDetailModalPaper(null);
                    setFeedbackPaper(p);
                  }}
                  className="rounded-xl border border-slate-200 px-3.5 py-2 font-semibold text-slate-700 hover:bg-slate-50"
                >
                  反馈原卷问题
                </button>
                <button
                  type="button"
                  onClick={() => setDetailModalPaper(null)}
                  className="rounded-xl bg-slate-900 px-4 py-2 font-semibold text-white"
                >
                  知道了
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Student Feedback Submission */}
      {feedbackPaper && (
        <div
          data-testid="past-paper-feedback-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
        >
          <div className="w-full max-w-md rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div className="text-sm font-bold text-slate-900">反馈原卷问题</div>
              <button type="button" onClick={() => setFeedbackPaper(null)} className="text-slate-400 hover:text-slate-700">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <div className="text-slate-600">
                目标试卷：<strong className="text-slate-900">{feedbackPaper.title}</strong>
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block font-semibold text-slate-600 mb-1">问题类型</label>
                  <select
                    data-testid="feedback-type-select"
                    value={feedbackType}
                    onChange={(e) => setFeedbackType(e.target.value as PastPaperFeedbackType)}
                    className="w-full rounded-xl border border-slate-200 bg-white px-2.5 py-2"
                  >
                    <option value="missing_question">缺题 / 漏题</option>
                    <option value="wrong_question">题目文字或题号错误</option>
                    <option value="wrong_answer">参考答案错误</option>
                    <option value="missing_image">配图缺失或不清晰</option>
                    <option value="other">其他建议</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-600 mb-1">涉及题号（可选）</label>
                  <input
                    data-testid="feedback-raw-number-input"
                    type="text"
                    value={feedbackRawNo}
                    onChange={(e) => setFeedbackRawNo(e.target.value)}
                    placeholder="如 第3题"
                    className="w-full rounded-xl border border-slate-200 px-2.5 py-2"
                  />
                </div>
              </div>
              <div>
                <label className="block font-semibold text-slate-600 mb-1">详细说明 *</label>
                <textarea
                  data-testid="feedback-detail-input"
                  rows={3}
                  value={feedbackDetail}
                  onChange={(e) => setFeedbackDetail(e.target.value)}
                  placeholder="请简述具体问题，管理员将在原卷复核工作台统一核实修复..."
                  className="w-full rounded-xl border border-slate-200 p-2.5"
                />
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setFeedbackPaper(null)}
                  className="rounded-xl border border-slate-200 px-4 py-2 font-semibold text-slate-600"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="feedback-submit-btn"
                  disabled={submittingFeedback || !feedbackDetail.trim()}
                  onClick={() => void handleSubmitFeedback()}
                  className="rounded-xl bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {submittingFeedback ? '提交中...' : '提交反馈'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Admin Previewable Legacy Review Status Audit Migration */}
      {isAdmin && legacyPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div className="text-sm font-bold text-slate-900">历史原卷核验状态审计预览</div>
              <button type="button" onClick={() => setLegacyPreview(null)} className="text-slate-400 hover:text-slate-700">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <p className="text-slate-600 leading-relaxed">
                共发现 <strong>{legacyPreview.affectedCount}</strong> 份历史自动建卷标记为「人工已核验」但缺乏实际审核人记录的原卷。可安全重置为「待复核」（保留所有题目、历史成绩与个人记录，并支持一键回滚）。
              </p>
              {legacyPreview.templates.length > 0 && (
                <div className="max-h-56 overflow-y-auto rounded-xl border border-slate-200 divide-y divide-slate-100">
                  {legacyPreview.templates.map((t) => (
                    <div key={t.id} className="px-3 py-2 flex items-center justify-between gap-2">
                      <span className="font-medium text-slate-800 truncate">{t.title}</span>
                      <span className="text-[11px] text-amber-700 shrink-0">{t.questionCount} 题 · 待复核</span>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setLegacyPreview(null)}
                  className="rounded-xl border border-slate-200 px-4 py-2 font-semibold text-slate-600"
                >
                  取消
                </button>
                {legacyPreview.affectedCount > 0 && (
                  <button
                    type="button"
                    disabled={legacyBusy}
                    onClick={() => void handleApplyLegacyMigration()}
                    className="rounded-xl bg-amber-600 px-4 py-2 font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
                  >
                    确认重置为待复核（可回滚）
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Pre-Exam Integrity Check Modal */}
      {preflight && (
        <div
          data-testid="past-paper-preflight-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
        >
          <div className="w-full max-w-lg rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-amber-100 bg-amber-50 px-5 py-3.5">
              <div className="flex items-center gap-2 text-amber-900">
                <AlertTriangle className="h-4 w-4 text-amber-600" />
                <h3 className="text-sm font-bold">开考前原卷完整性检查</h3>
              </div>
              <button type="button" onClick={() => setPreflight(null)} className="text-amber-700 hover:text-amber-900">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-5 space-y-3 text-xs text-slate-700">
              <div className="font-bold text-slate-900">{preflight.tpl.title}</div>
              <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 space-y-1 text-amber-900">
                {preflight.integrity.missingSlotCount > 0 && (
                  <div>• 缺失原卷题目：{preflight.integrity.missingSlotCount} 题（{preflight.integrity.missingSlotNumbers.join('、')}）</div>
                )}
                {preflight.integrity.missingGapNumbers.length > 0 && (
                  <div>• 疑似跳号题号：{preflight.integrity.missingGapNumbers.slice(0, 8).join('、')}</div>
                )}
                {preflight.integrity.missingImageCount > 0 && (
                  <div>• 缺少原卷配图：{preflight.integrity.missingImageCount} 题</div>
                )}
                {preflight.integrity.missingAnswerCount > 0 && (
                  <div>• 缺少标准答案：{preflight.integrity.missingAnswerCount} 题</div>
                )}
                {preflight.integrity.estimatedScoreCount > 0 && (
                  <div>• 含 {preflight.integrity.estimatedScoreCount} 道系统估算分值题目</div>
                )}
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setPreflight(null)}
                  className="rounded-xl border border-slate-200 px-3.5 py-2 font-semibold text-slate-600 hover:bg-slate-50"
                >
                  取消开考
                </button>
                <button
                  type="button"
                  data-testid="past-paper-preflight-confirm-btn"
                  onClick={() => {
                    const { tpl, timingMode, integrity } = preflight;
                    setPreflight(null);
                    onStartExam(tpl, timingMode, { allowPartial: integrity.missingSlotCount > 0 });
                  }}
                  className="rounded-xl bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-700"
                >
                  确认以现有 {preflight.integrity.availableCount} 题开考
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Original Paper Side-by-Side Viewer Modal */}
      {viewerTemplateId && (
        <OriginalPaperViewerModal
          templateId={viewerTemplateId}
          onClose={() => setViewerTemplateId(null)}
          onStartExam={onStartExam}
          onStartDrill={onStartDrill}
        />
      )}

      {/* Super-Admin Past Paper Review Workbench Modal */}
      {isAdmin && workbenchTemplateId && (
        <PastPaperReviewWorkbench
          templateId={workbenchTemplateId}
          onClose={() => setWorkbenchTemplateId(null)}
          onUpdated={() => {
            invalidatePastPaperListCache(course.id);
            void refresh(true);
            onRefreshTemplates();
          }}
        />
      )}
    </div>
  );
};
