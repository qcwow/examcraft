import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Edit3,
  Filter,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Undo2,
  X,
  XCircle,
} from 'lucide-react';
import { masteryApi } from '../api';
import { QUESTION_TYPE_META, type QuestionType } from '../../../types';

interface KpOption {
  id: string;
  name: string;
  chapterTitle?: string;
}

interface BankStatsBreakdown {
  validQuestions: number;
  confirmedQuestions: number;
  pendingReviewQuestions: number;
  unlinkedQuestions: number;
  noMatchQuestions: number;
  associationRate: number | null;
}

interface CourseMatchReportView {
  totalQuestions: number;
  inScopeQuestions: number;
  linkedConfirmedQuestions: number;
  pendingReviewQuestions: number;
  noMatchQuestions: number;
  unlinkedQuestions: number;
  associationRate: number | null;
  kpCoverage?: {
    totalKps: number;
    coveredKps: number;
    emptyKps: number;
    coverageRate: number | null;
    emptyKpList: Array<{
      kpId: string;
      name: string;
      scopeStatus: string;
      importance: string;
      chapterTitle: string;
    }>;
  };
  publicStats?: BankStatsBreakdown;
  privateStats?: BankStatsBreakdown;
}

interface KpLinkItem {
  questionId: string;
  courseId: string;
  chapterId: string | null;
  chapterTitle: string;
  type: string;
  source: string;
  stemPreview: string;
  visibility: 'public' | 'private';
  canManage: boolean;
  kpLinkState: 'linked' | 'pending_review' | 'no_match' | 'unlinked';
  suggestedKpName: string;
  rawKpNames: string[];
  links: Array<{
    kpId: string;
    kpName: string;
    confidence: number;
    matchMethod: string;
    status: 'confirmed' | 'pending_review' | 'rejected';
    matchedTerm: string;
    updatedAt: string;
  }>;
  maxConfidence: number | null;
}

interface SmartMatchPreview {
  courseId: string;
  courseName: string;
  scope: 'public' | 'private' | 'all';
  totalCandidates: number;
  skippedAlreadyConfirmed: number;
  localAutoConfirmCount: number;
  localPendingCount: number;
  aiCandidateCount: number;
  useAi: boolean;
  autoConfirmThreshold: number;
  batchSize: number;
  estimatedBatches: number;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
  estimatedTotalTokens: number;
  provider: string;
  model: string;
  currency: string;
  estimatedCost: number | null;
  estimatedCostCny: number | null;
  estimatedCostUsd: number | null;
  pricingNote: string;
  localPreviewSamples: Array<{
    questionId: string;
    stemPreview: string;
    proposedKpName: string;
    confidence: number;
    status: 'confirmed' | 'pending_review';
    matchMethod: string;
  }>;
}

interface SmartMatchJob {
  id: string;
  status: 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  totalItems: number;
  completedItems: number;
  failedItems: number;
  estimatedTokens: number;
  estimatedCostCny: number;
  estimatedCostUsd: number;
  actualTokens: number;
  actualCost: number;
  currency: string;
  provider: string;
  progress: {
    phase?: string;
    localConfirmed?: number;
    localPending?: number;
    aiConfirmed?: number;
    aiPending?: number;
    aiNoMatch?: number;
    skippedConfirmed?: number;
    failedQuestionIds?: string[];
    logs?: string[];
  };
  errorMessage: string;
  updatedAt: string;
}

interface KpLinkManagerPanelProps {
  courseId: string;
  isAdmin: boolean;
  kps: KpOption[];
  onChanged: () => void | Promise<void>;
}

const SOURCE_LABELS: Record<string, string> = {
  extracted_past_exam: '历年真题',
  textbook_bank: '教材题库',
  generated: 'AI生成',
  variant: '错题变式',
  curated: '考纲精选',
  manual: '手动录入',
};

const METHOD_LABELS: Record<string, string> = {
  exact_name: '精确考点名',
  exact_alias: '别名直连',
  substring_label: '标签包含',
  token_label_sim: '词元相似',
  stem_alias_rule: '题干规则',
  explanation_alias_rule: '解析规则',
  historical_confirmed_sim: '历史已确认相似',
  ai_semantic: 'AI语义分析',
  ai_assisted: 'AI辅助',
  manual: '人工确认',
};

function formatCurrency(amount: number | null | undefined, currency: string): string {
  if (amount === null || amount === undefined) return '未知费用';
  const sym = currency === 'USD' ? '$' : '¥';
  return `${sym}${amount.toFixed(4)}`;
}

export const KpLinkManagerPanel: React.FC<KpLinkManagerPanelProps> = ({ courseId, isAdmin, kps, onChanged }) => {
  const [report, setReport] = useState<CourseMatchReportView | null>(null);
  const [items, setItems] = useState<KpLinkItem[]>([]);
  const [chapters, setChapters] = useState<Array<{ id: string; title: string }>>([]);
  const [totalFiltered, setTotalFiltered] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [showEmptyKps, setShowEmptyKps] = useState(false);

  // Filters
  const [chapterId, setChapterId] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [sourceFilter, setSourceFilter] = useState('all');
  const [linkStatus, setLinkStatus] = useState<'all' | 'confirmed' | 'pending_review' | 'unlinked' | 'no_match'>('all');
  const [confidenceBand, setConfidenceBand] = useState<'all' | 'high' | 'medium' | 'low'>('all');
  const [ownership, setOwnership] = useState<'all' | 'public' | 'private'>('all');
  const [keyword, setKeyword] = useState('');

  // Batch selection (questionId::kpId pairs for pending review batch confirm/reject)
  const [selectedPairs, setSelectedPairs] = useState<Record<string, { questionId: string; kpId: string }>>({});

  // Manual KP editor modal
  const [editingItem, setEditingItem] = useState<KpLinkItem | null>(null);
  const [editSelectedKpIds, setEditSelectedKpIds] = useState<string[]>([]);
  const [editMarkNoMatch, setEditMarkNoMatch] = useState(false);
  const [editSuggestedKp, setEditSuggestedKp] = useState('');
  const [editKpSearch, setEditKpSearch] = useState('');

  // Smart batch matching workbench
  const [matchScope, setMatchScope] = useState<'public' | 'private' | 'all'>(isAdmin ? 'public' : 'private');
  const [matchTargetStatus, setMatchTargetStatus] = useState<'unconfirmed' | 'unlinked' | 'pending_review' | 'no_match'>('unconfirmed');
  const [useAi, setUseAi] = useState(true);
  const [autoThreshold, setAutoThreshold] = useState(0.82);
  const [preview, setPreview] = useState<SmartMatchPreview | null>(null);
  const [jobs, setJobs] = useState<SmartMatchJob[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const loadList = async (targetPage = page) => {
    setLoading(true);
    try {
      const [listRes, jobRes] = await Promise.all([
        masteryApi.getKpLinks<{
          report: CourseMatchReportView;
          totalFiltered: number;
          page: number;
          pageSize: number;
          items: KpLinkItem[];
          chapters: Array<{ id: string; title: string }>;
        }>(courseId, {
          chapterId,
          type: typeFilter,
          source: sourceFilter,
          linkStatus,
          confidenceBand,
          ownership,
          keyword: keyword.trim(),
          page: targetPage,
          pageSize: 25,
        }),
        masteryApi.getSmartMatchJobs<SmartMatchJob>(courseId).catch(() => []),
      ]);
      setReport(listRes.report);
      setItems(listRes.items);
      setTotalFiltered(listRes.totalFiltered);
      setChapters(listRes.chapters || []);
      setJobs(jobRes);
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setPage(1);
    setSelectedPairs({});
    void loadList(1);
  }, [courseId, chapterId, typeFilter, sourceFilter, linkStatus, confidenceBand, ownership]);

  const hasRunningJob = jobs.some((j) => j.status === 'running' || j.status === 'pending');
  useEffect(() => {
    if (!hasRunningJob) return;
    const t = setInterval(() => {
      masteryApi
        .getSmartMatchJobs<SmartMatchJob>(courseId)
        .then((nextJobs) => {
          setJobs(nextJobs);
          const stillRunning = nextJobs.some((j) => j.status === 'running' || j.status === 'pending');
          if (!stillRunning) {
            void loadList(page);
            void onChanged();
          }
        })
        .catch(() => {});
    }, 2500);
    return () => clearInterval(t);
  }, [hasRunningJob, courseId, page]);

  const handlePreviewSmartMatch = async () => {
    setBusy('preview');
    setNotice(null);
    try {
      const res = await masteryApi.previewSmartMatch<SmartMatchPreview>(courseId, {
        scope: isAdmin ? matchScope : 'private',
        chapterId: chapterId !== 'all' ? chapterId : undefined,
        type: typeFilter !== 'all' ? typeFilter : undefined,
        source: sourceFilter !== 'all' ? sourceFilter : undefined,
        targetStatus: matchTargetStatus,
        useAi,
        autoConfirmThreshold: autoThreshold,
        batchSize: 8,
      });
      setPreview(res);
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleStartSmartMatch = async () => {
    if (!preview) return;
    if (
      preview.aiCandidateCount > 0 &&
      preview.useAi &&
      !confirm(
        `确认启动分级智能关联任务？\n\n• 本地规则免费用直连：${preview.localAutoConfirmCount} 题\n• 需 AI 语义分析：${preview.aiCandidateCount} 题（分 ${preview.estimatedBatches} 批）\n• 预估 Token：~${preview.estimatedTotalTokens.toLocaleString()}\n• 预估费用：${formatCurrency(preview.estimatedCost, preview.currency)}（${preview.provider} / ${preview.model}）\n\n已人工确认的题目将被严格保护，不会覆盖。`
      )
    ) {
      return;
    }
    setBusy('start');
    setNotice(null);
    try {
      await masteryApi.startSmartMatch(courseId, {
        scope: isAdmin ? matchScope : 'private',
        chapterId: chapterId !== 'all' ? chapterId : undefined,
        type: typeFilter !== 'all' ? typeFilter : undefined,
        source: sourceFilter !== 'all' ? sourceFilter : undefined,
        targetStatus: matchTargetStatus,
        useAi,
        autoConfirmThreshold: autoThreshold,
        batchSize: 8,
      });
      setPreview(null);
      setNotice({ type: 'ok', text: '智能关联任务已启动，正在分批处理并同步进度。' });
      await loadList(page);
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleBatchLinkAction = async (status: 'confirmed' | 'rejected') => {
    const actions = Object.values(selectedPairs).map((p) => ({ ...p, status }));
    if (actions.length === 0) return;
    setBusy('batch');
    setNotice(null);
    try {
      const res = await masteryApi.batchUpdateKpLinks<{ updated: number; usersResynced: number }>(courseId, actions);
      setSelectedPairs({});
      setNotice({
        type: 'ok',
        text: `已批量${status === 'confirmed' ? '确认' : '拒绝'} ${res.updated} 条知识点关联，并同步重算 ${res.usersResynced} 位受影响用户的掌握度。`,
      });
      await loadList(page);
      await onChanged();
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleSingleLinkDecision = async (questionId: string, kpId: string, status: 'confirmed' | 'rejected') => {
    setBusy(`link-${questionId}-${kpId}`);
    setNotice(null);
    try {
      await masteryApi.batchUpdateKpLinks(courseId, [{ questionId, kpId, status }]);
      await loadList(page);
      await onChanged();
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleRevokeLink = async (questionId: string, kpId: string) => {
    setBusy(`revoke-${questionId}-${kpId}`);
    setNotice(null);
    try {
      await masteryApi.revokeQuestionKpLink(questionId, kpId);
      setNotice({ type: 'ok', text: '已撤销该知识点关联，并自动重算受影响用户的掌握度与错题归属。' });
      await loadList(page);
      await onChanged();
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleRematchQuestion = async (questionId: string, withAi: boolean) => {
    setBusy(`rematch-${questionId}`);
    setNotice(null);
    try {
      await masteryApi.rematchQuestion(questionId, { useAi: withAi });
      setNotice({ type: 'ok', text: `已对该题执行${withAi ? '本地+AI语义' : '本地规则'}重新匹配。` });
      await loadList(page);
      await onChanged();
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const openEditor = (item: KpLinkItem) => {
    setEditingItem(item);
    setEditSelectedKpIds(item.links.filter((l) => l.status === 'confirmed').map((l) => l.kpId));
    setEditMarkNoMatch(item.kpLinkState === 'no_match');
    setEditSuggestedKp(item.suggestedKpName || '');
    setEditKpSearch('');
  };

  const handleSaveManualEdit = async () => {
    if (!editingItem) return;
    setBusy('save-edit');
    setNotice(null);
    try {
      await masteryApi.setQuestionKps(editingItem.questionId, {
        kpIds: editMarkNoMatch ? [] : editSelectedKpIds,
        markNoMatch: editMarkNoMatch,
        suggestedKpName: editMarkNoMatch ? editSuggestedKp.trim() : '',
      });
      setEditingItem(null);
      setNotice({ type: 'ok', text: '已保存人工知识点关联，并同步重算相关学习数据。' });
      await loadList(page);
      await onChanged();
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const pendingPairsOnPage = useMemo(() => {
    const pairs: Array<{ key: string; questionId: string; kpId: string }> = [];
    for (const it of items) {
      if (!it.canManage) continue;
      for (const l of it.links) {
        if (l.status === 'pending_review') {
          pairs.push({ key: `${it.questionId}::${l.kpId}`, questionId: it.questionId, kpId: l.kpId });
        }
      }
    }
    return pairs;
  }, [items]);

  const selectedCount = Object.keys(selectedPairs).length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / 25));

  const filteredModalKps = useMemo(() => {
    const kw = editKpSearch.trim().toLowerCase();
    if (!kw) return kps;
    return kps.filter(
      (k) => k.name.toLowerCase().includes(kw) || (k.chapterTitle || '').toLowerCase().includes(kw)
    );
  }, [kps, editKpSearch]);

  return (
    <div className="space-y-4">
      {notice && (
        <div
          className={`rounded-xl border px-4 py-2.5 text-xs font-medium flex items-center justify-between gap-2 ${
            notice.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          <span>{notice.text}</span>
          <button onClick={() => setNotice(null)} className="opacity-60 hover:opacity-100">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 1. 7-Dimension Association Stats Dashboard */}
      {report && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
            <div className="rounded-2xl border border-slate-200 bg-white p-3.5">
              <div className="text-[11px] text-slate-500">有效题目总数</div>
              <div className="text-xl font-extrabold text-slate-900 mt-1">{report.inScopeQuestions}</div>
              <div className="text-[10px] text-slate-400 mt-0.5">
                公共 {report.publicStats?.validQuestions ?? 0} · 私人 {report.privateStats?.validQuestions ?? 0}
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-3.5">
              <div className="text-[11px] text-slate-500">已确认关联 / 关联率</div>
              <div
                className={`text-xl font-extrabold mt-1 ${
                  report.associationRate === null
                    ? 'text-slate-400'
                    : report.associationRate >= 90
                      ? 'text-emerald-600'
                      : 'text-amber-600'
                }`}
              >
                {report.associationRate !== null ? `${report.associationRate}%` : '暂无数据'}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">
                {report.linkedConfirmedQuestions} / {report.inScopeQuestions} 题（一题多点仅计1次）
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-3.5">
              <div className="text-[11px] text-slate-500">待审核关联</div>
              <div className="text-xl font-extrabold text-amber-600 mt-1">{report.pendingReviewQuestions}</div>
              <div className="text-[10px] text-slate-400 mt-0.5">中低置信度，待人工确认</div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-3.5">
              <div className="text-[11px] text-slate-500">完全未关联</div>
              <div className="text-xl font-extrabold text-rose-600 mt-1">{report.unlinkedQuestions}</div>
              <div className="text-[10px] text-slate-400 mt-0.5">尚未匹配知识点</div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-3.5">
              <div className="text-[11px] text-slate-500">无对应知识点</div>
              <div className="text-xl font-extrabold text-slate-700 mt-1">{report.noMatchQuestions}</div>
              <div className="text-[10px] text-slate-400 mt-0.5">不强行误配，可建议补充</div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-3.5">
              <div className="text-[11px] text-slate-500">知识点覆盖率</div>
              <div className="text-xl font-extrabold text-indigo-700 mt-1">
                {report.kpCoverage?.coverageRate !== null && report.kpCoverage?.coverageRate !== undefined
                  ? `${report.kpCoverage.coverageRate}%`
                  : '暂无数据'}
              </div>
              <button
                onClick={() => setShowEmptyKps((v) => !v)}
                className="text-[10px] text-indigo-600 hover:underline mt-0.5 inline-flex items-center gap-0.5"
              >
                无练习题考点 {report.kpCoverage?.emptyKps ?? 0} 个
                {showEmptyKps ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
              </button>
            </div>
          </div>

          {showEmptyKps && (report.kpCoverage?.emptyKpList?.length || 0) > 0 && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50/50 p-4 space-y-2">
              <div className="flex items-center justify-between text-xs font-bold text-amber-900">
                <span className="flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />
                  当前没有对应已确认练习题的知识点 ({report.kpCoverage!.emptyKpList.length})
                </span>
                <button onClick={() => setShowEmptyKps(false)} className="text-amber-700 hover:underline font-medium">
                  收起
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {report.kpCoverage!.emptyKpList.map((ek) => (
                  <span
                    key={ek.kpId}
                    className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-white px-2.5 py-1 text-[11px] text-slate-700"
                  >
                    <strong className="text-slate-900">{ek.name}</strong>
                    <span className="text-[10px] text-slate-400">({ek.chapterTitle})</span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 2. Tiered Smart Batch Matching Workbench (Preview + Cost Estimate + Resumable Jobs) */}
      <div className="rounded-2xl border border-indigo-200/80 bg-gradient-to-br from-indigo-50/60 via-white to-violet-50/40 p-4 sm:p-5 space-y-3.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-extrabold text-slate-900 flex items-center gap-1.5">
              <Sparkles className="h-4 w-4 text-indigo-600" /> 批量智能关联知识点（分层匹配 · 成本可控）
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              先用本地规则/关键词/章节/历史已确认题零成本匹配，仅对无法确定的题目调用 AI 语义分析；严格保护已有人工确认结果，无合适知识点绝不强行误配。
            </p>
          </div>
          <span className="self-start sm:self-center rounded-full bg-white border border-indigo-200 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-700">
            {isAdmin ? '超管：可匹配公共与私人题库' : '学生：仅匹配我的私人题库'}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 text-xs">
          {isAdmin && (
            <label className="space-y-1">
              <span className="text-[11px] font-semibold text-slate-600">匹配题库范围</span>
              <select
                value={matchScope}
                onChange={(e) => {
                  setMatchScope(e.target.value as 'public' | 'private' | 'all');
                  setPreview(null);
                }}
                className="w-full rounded-xl border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
              >
                <option value="public">公共题库</option>
                <option value="private">我的私人题库</option>
                <option value="all">公共 + 我的私人</option>
              </select>
            </label>
          )}

          <label className="space-y-1">
            <span className="text-[11px] font-semibold text-slate-600">待处理状态</span>
            <select
              value={matchTargetStatus}
              onChange={(e) => {
                setMatchTargetStatus(e.target.value as typeof matchTargetStatus);
                setPreview(null);
              }}
              className="w-full rounded-xl border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            >
              <option value="unconfirmed">全部未确认（保护已确认）</option>
              <option value="unlinked">仅完全未关联题</option>
              <option value="pending_review">仅待审核题</option>
              <option value="no_match">仅无对应知识点题</option>
            </select>
          </label>

          <label className="space-y-1">
            <span className="text-[11px] font-semibold text-slate-600">自动确认阈值</span>
            <select
              value={String(autoThreshold)}
              onChange={(e) => {
                setAutoThreshold(Number(e.target.value));
                setPreview(null);
              }}
              className="w-full rounded-xl border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            >
              <option value="0.88">严格 ≥ 88%</option>
              <option value="0.82">推荐 ≥ 82%</option>
              <option value="0.75">宽松 ≥ 75%</option>
            </select>
          </label>

          <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-1.5 cursor-pointer self-end">
            <input
              type="checkbox"
              checked={useAi}
              onChange={(e) => {
                setUseAi(e.target.checked);
                setPreview(null);
              }}
              className="rounded border-slate-300 text-indigo-600"
            />
            <span className="text-xs font-semibold text-slate-700">启用 AI 语义补全</span>
          </label>

          <div className="flex items-end gap-2">
            <button
              onClick={handlePreviewSmartMatch}
              disabled={busy !== null}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {busy === 'preview' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              预览匹配与费用估算
            </button>
          </div>
        </div>

        {/* Cost & Match Preview Card */}
        {preview && (
          <div className="rounded-xl border border-indigo-200 bg-white p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-bold text-slate-900">
                匹配预览（待扫描 {preview.totalCandidates} 题 · 已保护跳过 {preview.skippedAlreadyConfirmed} 道已确认题）
              </div>
              <div className="text-[11px] text-slate-500">{preview.pricingNote}</div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              <div className="rounded-lg bg-emerald-50 border border-emerald-200/70 p-2.5">
                <div className="text-[10px] text-emerald-700">本地规则自动确认（0 Token）</div>
                <div className="text-base font-extrabold text-emerald-800 mt-0.5">{preview.localAutoConfirmCount} 题</div>
              </div>
              <div className="rounded-lg bg-amber-50 border border-amber-200/70 p-2.5">
                <div className="text-[10px] text-amber-700">本地中低置信度待审</div>
                <div className="text-base font-extrabold text-amber-800 mt-0.5">{preview.localPendingCount} 题</div>
              </div>
              <div className="rounded-lg bg-violet-50 border border-violet-200/70 p-2.5">
                <div className="text-[10px] text-violet-700">需 AI 语义分析（分 {preview.estimatedBatches} 批）</div>
                <div className="text-base font-extrabold text-violet-800 mt-0.5">{preview.aiCandidateCount} 题</div>
              </div>
              <div className="rounded-lg bg-slate-50 border border-slate-200 p-2.5">
                <div className="text-[10px] text-slate-600">
                  预估消耗（{preview.provider} · {preview.currency}）
                </div>
                <div className="text-base font-extrabold text-slate-900 mt-0.5">
                  {preview.aiCandidateCount === 0
                    ? '¥0.0000（纯本地）'
                    : formatCurrency(preview.estimatedCost, preview.currency)}
                </div>
                <div className="text-[10px] text-slate-400">~{preview.estimatedTotalTokens.toLocaleString()} Tokens</div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                onClick={() => setPreview(null)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50"
              >
                取消预览
              </button>
              <button
                onClick={handleStartSmartMatch}
                disabled={busy !== null || preview.totalCandidates === 0}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {busy === 'start' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                确认并开始分批关联
              </button>
            </div>
          </div>
        )}

        {/* Active & Recent Smart Match Jobs */}
        {jobs.length > 0 && (
          <div className="space-y-2">
            {jobs.slice(0, 3).map((job) => {
              const pct = job.totalItems > 0 ? Math.min(100, Math.round((job.completedItems / job.totalItems) * 100)) : 0;
              return (
                <div key={job.id} className="rounded-xl border border-slate-200 bg-white p-3 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                          job.status === 'running'
                            ? 'bg-indigo-100 text-indigo-700'
                            : job.status === 'completed'
                              ? 'bg-emerald-100 text-emerald-700'
                              : job.status === 'paused'
                                ? 'bg-amber-100 text-amber-800'
                                : job.status === 'cancelled'
                                  ? 'bg-slate-200 text-slate-600'
                                  : 'bg-rose-100 text-rose-700'
                        }`}
                      >
                        {job.status}
                      </span>
                      <span className="font-semibold text-slate-800">
                        进度 {job.completedItems}/{job.totalItems}（{pct}%）
                      </span>
                      <span className="text-[11px] text-slate-500">
                        本地确认 {job.progress.localConfirmed ?? 0} · AI确认 {job.progress.aiConfirmed ?? 0} · 待审{' '}
                        {(job.progress.localPending ?? 0) + (job.progress.aiPending ?? 0)} · 无匹配{' '}
                        {job.progress.aiNoMatch ?? 0}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="text-[11px] text-slate-500">
                        实耗 {job.actualTokens.toLocaleString()} tok · {formatCurrency(job.actualCost, job.currency)}
                      </span>
                      {job.status === 'running' && (
                        <>
                          <button
                            onClick={async () => {
                              await masteryApi.pauseSmartMatchJob(job.id);
                              await loadList(page);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] font-semibold text-amber-800"
                          >
                            <Pause className="h-3 w-3" /> 暂停
                          </button>
                          <button
                            onClick={async () => {
                              await masteryApi.cancelSmartMatchJob(job.id);
                              await loadList(page);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-semibold text-rose-700"
                          >
                            <Square className="h-3 w-3" /> 取消
                          </button>
                        </>
                      )}
                      {job.status === 'paused' && (
                        <>
                          <button
                            onClick={async () => {
                              await masteryApi.resumeSmartMatchJob(job.id);
                              await loadList(page);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2 py-1 text-[11px] font-semibold text-white"
                          >
                            <Play className="h-3 w-3" /> 继续
                          </button>
                          <button
                            onClick={async () => {
                              await masteryApi.cancelSmartMatchJob(job.id);
                              await loadList(page);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-semibold text-slate-600"
                          >
                            取消
                          </button>
                        </>
                      )}
                      {(job.status === 'failed' || (job.progress.failedQuestionIds?.length || 0) > 0) && (
                        <button
                          onClick={async () => {
                            await masteryApi.retrySmartMatchJob(job.id);
                            await loadList(page);
                          }}
                          className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2 py-1 text-[11px] font-semibold text-white"
                        >
                          <RotateCcw className="h-3 w-3" /> 重试失败题 ({job.progress.failedQuestionIds?.length || job.failedItems})
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
                    <div className="h-full rounded-full bg-indigo-600 transition-all" style={{ width: `${pct}%` }} />
                  </div>
                  {job.errorMessage && <div className="text-[11px] text-rose-600">{job.errorMessage}</div>}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 3. Filterable Association Management Center */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-extrabold text-slate-900 flex items-center gap-1.5">
            <Filter className="h-4 w-4 text-slate-500" /> 题目知识点关联管理中心（共 {totalFiltered} 题）
          </h3>
          {pendingPairsOnPage.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={() => {
                  if (selectedCount === pendingPairsOnPage.length) setSelectedPairs({});
                  else {
                    const next: Record<string, { questionId: string; kpId: string }> = {};
                    for (const p of pendingPairsOnPage) next[p.key] = { questionId: p.questionId, kpId: p.kpId };
                    setSelectedPairs(next);
                  }
                }}
                className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
              >
                {selectedCount === pendingPairsOnPage.length ? '取消全选待审' : `全选本页待审 (${pendingPairsOnPage.length})`}
              </button>
              {selectedCount > 0 && (
                <>
                  <button
                    onClick={() => handleBatchLinkAction('confirmed')}
                    disabled={busy !== null}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-700"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" /> 批量确认 ({selectedCount})
                  </button>
                  <button
                    onClick={() => handleBatchLinkAction('rejected')}
                    disabled={busy !== null}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-bold text-rose-700 hover:bg-rose-100"
                  >
                    <XCircle className="h-3.5 w-3.5" /> 批量拒绝 ({selectedCount})
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* Multi-Dimensional Filters */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-2 text-xs">
          <select
            value={linkStatus}
            onChange={(e) => setLinkStatus(e.target.value as typeof linkStatus)}
            className="rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 py-1.5"
          >
            <option value="all">全部关联状态</option>
            <option value="confirmed">已确认关联</option>
            <option value="pending_review">待审核关联</option>
            <option value="unlinked">完全未关联</option>
            <option value="no_match">无对应知识点</option>
          </select>

          <select
            value={confidenceBand}
            onChange={(e) => setConfidenceBand(e.target.value as typeof confidenceBand)}
            className="rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 py-1.5"
          >
            <option value="all">全部置信度</option>
            <option value="high">高置信度 (≥82%)</option>
            <option value="medium">中置信度 (60-81%)</option>
            <option value="low">低置信度 (&lt;60%)</option>
          </select>

          <select
            value={chapterId}
            onChange={(e) => setChapterId(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 py-1.5"
          >
            <option value="all">全部章节</option>
            <option value="none">未关联章节</option>
            {chapters.map((ch) => (
              <option key={ch.id} value={ch.id}>
                {ch.title}
              </option>
            ))}
          </select>

          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 py-1.5"
          >
            <option value="all">全部题型</option>
            {Object.entries(QUESTION_TYPE_META).map(([k, v]) => (
              <option key={k} value={k}>
                {v.label}
              </option>
            ))}
          </select>

          <select
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 py-1.5"
          >
            <option value="all">全部来源</option>
            {Object.entries(SOURCE_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>

          <select
            value={ownership}
            onChange={(e) => setOwnership(e.target.value as typeof ownership)}
            className="rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 py-1.5"
          >
            <option value="all">公共 + 我的私人</option>
            <option value="public">仅公共题库</option>
            <option value="private">仅我的私人题库</option>
          </select>

          <div className="relative col-span-2 sm:col-span-3 lg:col-span-1">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-2" />
            <input
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setPage(1);
                  void loadList(1);
                }
              }}
              placeholder="搜题干回车..."
              className="w-full rounded-xl border border-slate-200 bg-slate-50/70 pl-8 pr-2.5 py-1.5 text-xs"
            />
          </div>
        </div>

        {/* Rows */}
        {loading ? (
          <div className="py-12 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" /> 加载知识点关联列表中...
          </div>
        ) : items.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-400">当前筛选条件下没有匹配的题目。</div>
        ) : (
          <div className="divide-y divide-slate-100">
            {items.map((item) => {
              const typeLabel = QUESTION_TYPE_META[item.type as QuestionType]?.label || item.type;
              return (
                <div key={item.questionId} className="py-3.5 space-y-2">
                  <div className="flex flex-col md:flex-row md:items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 font-semibold text-slate-600">{typeLabel}</span>
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-500">
                          {SOURCE_LABELS[item.source] || item.source}
                        </span>
                        <span className="rounded bg-slate-50 border border-slate-200 px-1.5 py-0.5 text-slate-500">
                          {item.chapterTitle}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 font-bold ${
                            item.visibility === 'private'
                              ? 'bg-violet-100 text-violet-700'
                              : 'bg-sky-50 text-sky-700'
                          }`}
                        >
                          {item.visibility === 'private' ? '我的私人题' : '公共题库'}
                        </span>
                        {item.kpLinkState === 'no_match' && (
                          <span className="rounded bg-slate-200 px-1.5 py-0.5 font-bold text-slate-700">
                            无对应知识点{item.suggestedKpName ? ` · 建议补充：${item.suggestedKpName}` : ''}
                          </span>
                        )}
                      </div>
                      <div className="text-xs font-medium text-slate-800 leading-relaxed">{item.stemPreview}</div>
                    </div>

                    {item.canManage && (
                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        <button
                          onClick={() => openEditor(item)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          <Edit3 className="h-3 w-3" /> 手动编辑
                        </button>
                        <button
                          onClick={() => handleRematchQuestion(item.questionId, false)}
                          disabled={busy !== null}
                          title="仅用本地规则重新匹配"
                          className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100"
                        >
                          <RefreshCw className="h-3 w-3" /> 重配
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Linked KPs chips */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.links.filter((l) => l.status !== 'rejected').length === 0 ? (
                      <span className="text-[11px] text-slate-400">
                        暂无有效关联知识点
                        {item.rawKpNames.length > 0 ? `（原文本标签：${item.rawKpNames.join('、')}）` : ''}
                      </span>
                    ) : (
                      item.links
                        .filter((l) => l.status !== 'rejected')
                        .map((l) => {
                          const pairKey = `${item.questionId}::${l.kpId}`;
                          const isPending = l.status === 'pending_review';
                          return (
                            <div
                              key={pairKey}
                              className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-[11px] ${
                                isPending
                                  ? 'border-amber-200 bg-amber-50/70 text-amber-900'
                                  : 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
                              }`}
                            >
                              {isPending && item.canManage && (
                                <input
                                  type="checkbox"
                                  checked={Boolean(selectedPairs[pairKey])}
                                  onChange={(e) => {
                                    setSelectedPairs((prev) => {
                                      const next = { ...prev };
                                      if (e.target.checked) next[pairKey] = { questionId: item.questionId, kpId: l.kpId };
                                      else delete next[pairKey];
                                      return next;
                                    });
                                  }}
                                  className="rounded border-amber-400"
                                />
                              )}
                              <span className="font-bold">{l.kpName}</span>
                              <span className="text-[10px] opacity-75">
                                {Math.round(l.confidence * 100)}% · {METHOD_LABELS[l.matchMethod] || l.matchMethod}
                              </span>
                              {item.canManage && isPending && (
                                <span className="inline-flex items-center gap-1 ml-1">
                                  <button
                                    onClick={() => handleSingleLinkDecision(item.questionId, l.kpId, 'confirmed')}
                                    className="rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-bold text-white hover:bg-emerald-700"
                                  >
                                    确认
                                  </button>
                                  <button
                                    onClick={() => handleSingleLinkDecision(item.questionId, l.kpId, 'rejected')}
                                    className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-700 hover:bg-rose-200"
                                  >
                                    拒绝
                                  </button>
                                </span>
                              )}
                              {item.canManage && !isPending && (
                                <button
                                  onClick={() => handleRevokeLink(item.questionId, l.kpId)}
                                  title="撤销此错误关联"
                                  className="ml-0.5 text-emerald-700/70 hover:text-rose-600"
                                >
                                  <Undo2 className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          );
                        })
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between pt-2 border-t border-slate-100 text-xs text-slate-600">
            <span>
              第 {page} / {totalPages} 页（共 {totalFiltered} 题）
            </span>
            <div className="flex items-center gap-1.5">
              <button
                disabled={page <= 1}
                onClick={() => {
                  const p = Math.max(1, page - 1);
                  setPage(p);
                  void loadList(p);
                }}
                className="rounded-lg border border-slate-200 px-2.5 py-1 disabled:opacity-40"
              >
                上一页
              </button>
              <button
                disabled={page >= totalPages}
                onClick={() => {
                  const p = Math.min(totalPages, page + 1);
                  setPage(p);
                  void loadList(p);
                }}
                className="rounded-lg border border-slate-200 px-2.5 py-1 disabled:opacity-40"
              >
                下一页
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 4. Manual Multi-KP Edit Modal */}
      {editingItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-lg rounded-2xl bg-white shadow-xl border border-slate-200 p-5 space-y-4 max-h-[85vh] flex flex-col">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-extrabold text-slate-900">手动编辑题目知识点关联</h4>
              <button onClick={() => setEditingItem(null)} className="text-slate-400 hover:text-slate-700">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="rounded-xl bg-slate-50 p-3 text-xs text-slate-700 line-clamp-3">{editingItem.stemPreview}</div>

            <label className="flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={editMarkNoMatch}
                onChange={(e) => setEditMarkNoMatch(e.target.checked)}
                className="rounded border-slate-300"
              />
              当前课程考纲中无合适知识点（标记为「无对应知识点」，不强行误配）
            </label>

            {editMarkNoMatch ? (
              <input
                type="text"
                value={editSuggestedKp}
                onChange={(e) => setEditSuggestedKp(e.target.value)}
                placeholder="可选：建议补充的新知识点名称..."
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
              />
            ) : (
              <>
                <input
                  type="text"
                  value={editKpSearch}
                  onChange={(e) => setEditKpSearch(e.target.value)}
                  placeholder="搜索知识点名称或章节..."
                  className="w-full rounded-xl border border-slate-300 px-3 py-1.5 text-xs"
                />
                <div className="overflow-y-auto flex-1 space-y-1 pr-1 max-h-60">
                  {filteredModalKps.map((kp) => {
                    const checked = editSelectedKpIds.includes(kp.id);
                    return (
                      <label
                        key={kp.id}
                        className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs cursor-pointer ${
                          checked ? 'border-indigo-300 bg-indigo-50/70 font-semibold text-indigo-900' : 'border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => {
                              setEditSelectedKpIds((prev) =>
                                e.target.checked ? [...prev, kp.id] : prev.filter((id) => id !== kp.id)
                              );
                            }}
                            className="rounded border-slate-300"
                          />
                          <span className="truncate">{kp.name}</span>
                        </div>
                        {kp.chapterTitle && <span className="text-[10px] text-slate-400 shrink-0">{kp.chapterTitle}</span>}
                      </label>
                    );
                  })}
                </div>
              </>
            )}

            <div className="flex items-center justify-between pt-2 border-t border-slate-100">
              <span className="text-[11px] text-slate-500">
                {editMarkNoMatch ? '将标记为无匹配知识点' : `已选 ${editSelectedKpIds.length} 个知识点`}
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setEditingItem(null)}
                  className="rounded-xl border border-slate-200 px-3.5 py-1.5 text-xs font-semibold text-slate-600"
                >
                  取消
                </button>
                <button
                  onClick={handleSaveManualEdit}
                  disabled={busy !== null}
                  className="rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  保存并重算掌握度
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
