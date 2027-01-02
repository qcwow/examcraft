import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  CloudOff,
  Copy,
  Eye,
  FileText,
  Image as ImageIcon,
  Layers,
  Loader2,
  Merge,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Save,
  Scissors,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { RichContent } from '../../../components/RichContent';
import { StructuredTableRenderer } from '../../../shared/components/StructuredTableRenderer';
import {
  QUESTION_TYPE_META,
  type ImportMediaRef,
  type ImportPublishMode,
  type ImportRecommendedKp,
  type QuestionDifficulty,
  type QuestionImportDraftItem,
  type QuestionImportJobDetail,
  type QuestionMediaRole,
  type QuestionType,
} from '../../../shared/types';
import { api } from '../../../shared/api/client';
import { getUserStorageItem, setUserStorageItem } from '../../../shared/storage/userStorage';
import { patchUrlRouteParams, readUrlRouteParams } from '../../../shared/utils/urlRouteState';
import { questionImportApi } from '../api';
import { useImportDraftStore, type ItemDraftSaveStatus } from '../hooks/useImportDraftStore';

const ANSWER_SOURCE_LABELS: Record<string, { label: string; cls: string }> = {
  original_paper: { label: '原卷答案', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  teacher_provided: { label: '教师提供', cls: 'bg-sky-50 text-sky-700 border-sky-200' },
  manual_entry: { label: '人工录入', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  ai_completed: { label: 'AI 补全答案', cls: 'bg-violet-50 text-violet-700 border-violet-200' },
  ai_verified: { label: 'AI 交叉复核一致', cls: 'bg-teal-50 text-teal-700 border-teal-200' },
  human_verified: { label: '人工核验', cls: 'bg-emerald-600 text-white border-emerald-600' },
  missing: { label: '缺少答案', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
};

const ALL_TYPES: QuestionType[] = [
  'single_choice',
  'multiple_choice',
  'true_false',
  'fill_blank',
  'short_answer',
  'analysis',
  'calculation',
  'material_analysis',
  'modeling',
  'code_reading',
  'code_fill',
  'programming',
  'proof',
];

type IssueFilter =
  | 'all'
  | 'needs_confirm'
  | 'suspected_error'
  | 'missing_answer'
  | 'missing_image'
  | 'completed'
  | 'duplicate'
  | 'unlinked_kp'
  | 'disputed'
  | 'deferred'
  | 'blocked'
  | 'rejected'
  | 'published';

const VALID_ISSUE_FILTERS = new Set<IssueFilter>([
  'all',
  'needs_confirm',
  'suspected_error',
  'missing_answer',
  'missing_image',
  'completed',
  'duplicate',
  'unlinked_kp',
  'disputed',
  'deferred',
  'blocked',
  'rejected',
  'published',
]);

interface SavedWorkbenchPosition {
  selectedItemId?: string | null;
  issueFilter?: IssueFilter;
  activeFileIdx?: number;
  activePageIdx?: number;
  sourceScrollTop?: number;
  editorScrollTop?: number;
}

function readSavedWorkbenchPosition(userId: string, jobId: string): SavedWorkbenchPosition {
  const url = readUrlRouteParams();
  let stored: SavedWorkbenchPosition = {};
  try {
    const raw = getUserStorageItem(userId, `qimport_wb_${jobId}`);
    if (raw) stored = JSON.parse(raw) as SavedWorkbenchPosition;
  } catch {
    stored = {};
  }
  const urlMatchesJob = !url.jobId || url.jobId === jobId;
  const rawFilter = (urlMatchesJob && url.filter) || stored.issueFilter || 'all';
  const issueFilter: IssueFilter = VALID_ISSUE_FILTERS.has(rawFilter as IssueFilter)
    ? (rawFilter as IssueFilter)
    : 'all';
  const urlFileIdx = urlMatchesJob && url.fileIdx !== undefined ? Number(url.fileIdx) : NaN;
  const urlPageIdx = urlMatchesJob && url.pageIdx !== undefined ? Number(url.pageIdx) : NaN;
  return {
    selectedItemId: (urlMatchesJob && url.itemId) || stored.selectedItemId || null,
    issueFilter,
    activeFileIdx: Number.isFinite(urlFileIdx) ? urlFileIdx : stored.activeFileIdx ?? 0,
    activePageIdx: Number.isFinite(urlPageIdx) ? urlPageIdx : stored.activePageIdx ?? 0,
    sourceScrollTop: stored.sourceScrollTop ?? 0,
    editorScrollTop: stored.editorScrollTop ?? 0,
  };
}

function renderSaveStatusBadge(status: ItemDraftSaveStatus, lastSavedAt: number | null, onRetry?: () => void) {
  if (status === 'saving') {
    return (
      <span
        data-testid="draft-save-status"
        data-status="saving"
        className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-2 py-0.5 text-[10px] font-bold text-indigo-700"
      >
        <Loader2 className="h-3 w-3 animate-spin" /> 正在保存...
      </span>
    );
  }
  if (status === 'saved') {
    const timeStr = lastSavedAt
      ? new Date(lastSavedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      : '';
    return (
      <span
        data-testid="draft-save-status"
        data-status="saved"
        className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-700"
      >
        <CheckCircle2 className="h-3 w-3" /> 已保存{timeStr ? ` ${timeStr}` : ''}
      </span>
    );
  }
  if (status === 'local_only') {
    return (
      <span
        data-testid="draft-save-status"
        data-status="local_only"
        className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-0.5 text-[10px] font-bold text-amber-800 border border-amber-200"
      >
        已保存至本地（待同步）
      </span>
    );
  }
  if (status === 'sync_error') {
    return (
      <span
        data-testid="draft-save-status"
        data-status="sync_error"
        className="inline-flex items-center gap-1 rounded-md bg-rose-50 px-2 py-0.5 text-[10px] font-bold text-rose-700 border border-rose-200"
      >
        <CloudOff className="h-3 w-3" /> 同步失败（本地已保留）
        {onRetry && (
          <button type="button" onClick={onRetry} className="underline ml-1 hover:text-rose-900">
            重试
          </button>
        )}
      </span>
    );
  }
  if (status === 'conflict') {
    return (
      <span
        data-testid="draft-save-status"
        data-status="conflict"
        className="inline-flex items-center gap-1 rounded-md bg-orange-100 px-2 py-0.5 text-[10px] font-bold text-orange-900 border border-orange-300"
      >
        <AlertTriangle className="h-3 w-3" /> 存在版本冲突
      </span>
    );
  }
  return null;
}

interface ImportReviewWorkbenchProps {
  jobId: string;
  currentUserId?: string;
  isAdmin: boolean;
  onBack?: () => void;
  onPublished?: () => void;
  onOpenPublishedPaperAction?: (action: 'view' | 'exam' | 'drill' | 'skim', courseId: string, templateId: string) => void;
}

export const ImportReviewWorkbench: React.FC<ImportReviewWorkbenchProps> = ({
  jobId,
  currentUserId = 'anon',
  isAdmin,
  onBack,
  onPublished,
  onOpenPublishedPaperAction,
}) => {
  const initialPos = useMemo(() => readSavedWorkbenchPosition(currentUserId, jobId), [currentUserId, jobId]);

  const [detail, setDetail] = useState<QuestionImportJobDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [issueFilter, setIssueFilter] = useState<IssueFilter>(initialPos.issueFilter || 'all');
  const [selectedItemId, setSelectedItemId] = useState<string | null>(initialPos.selectedItemId || null);
  const [previewMode, setPreviewMode] = useState(false);

  // Left source viewer state
  const [activeFileIdx, setActiveFileIdx] = useState(initialPos.activeFileIdx ?? 0);
  const [activePageIdx, setActivePageIdx] = useState(initialPos.activePageIdx ?? 0);
  const [zoomPct, setZoomPct] = useState(100);
  const [showConflictDiff, setShowConflictDiff] = useState(false);
  const [rawOptionsMode, setRawOptionsMode] = useState(false);
  const [reRecognizePreview, setReRecognizePreview] = useState<{
    addedCount: number;
    updatedCount: number;
    preservedHumanCount: number;
    diffs: Array<{ action: 'add' | 'update' | 'preserve_human'; sectionTitle: string; rawNumber: string; summary: string }>;
    params: { pageNo?: number; missingNumbers?: string[]; onlyAnomalous?: boolean; useAi?: boolean };
  } | null>(null);

  // Interactive box-select crop state for fixing missing/cropped/table figures directly from original page
  const [cropMode, setCropMode] = useState(false);
  const [cropRole, setCropRole] = useState<QuestionMediaRole>('stem');
  const [cropOptionKey, setCropOptionKey] = useState('');
  const [cropRect, setCropRect] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [cropDragging, setCropDragging] = useState(false);
  const sourcePageImgRef = useRef<HTMLImageElement | null>(null);

  // Right editor auxiliary inputs
  const [newKpAddId, setNewKpAddId] = useState('');
  const [suggestedKpInput, setSuggestedKpInput] = useState('');
  const [batchChapterId, setBatchChapterId] = useState('');
  const [batchKpId, setBatchKpId] = useState('');
  const [publishMode, setPublishMode] = useState<ImportPublishMode>('bank_only');
  const [createSuggestedKps, setCreateSuggestedKps] = useState(true);
  const [reviewNote, setReviewNote] = useState('');

  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [publishedPaperCard, setPublishedPaperCard] = useState<{
    templateId: string;
    courseId: string;
    importedCount: number;
    completenessPct: number | null;
  } | null>(null);

  const actionLockRef = useRef(false);
  const wbHydratedRef = useRef(false);
  const scrollRestoredRef = useRef(false);
  const sourceScrollRef = useRef<HTMLDivElement | null>(null);
  const editorScrollRef = useRef<HTMLDivElement | null>(null);
  const bboxHighlightRef = useRef<HTMLDivElement | null>(null);
  const lastBboxScrollKeyRef = useRef('');

  // Re-initialize persisted position whenever user or job changes
  useEffect(() => {
    wbHydratedRef.current = false;
    scrollRestoredRef.current = false;
    const pos = readSavedWorkbenchPosition(currentUserId, jobId);
    setIssueFilter(pos.issueFilter || 'all');
    setSelectedItemId(pos.selectedItemId || null);
    setActiveFileIdx(pos.activeFileIdx ?? 0);
    setActivePageIdx(pos.activePageIdx ?? 0);
  }, [currentUserId, jobId]);

  const handleServerItemSynced = useCallback((savedItem: QuestionImportDraftItem) => {
    setDetail((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        items: prev.items.map((it) => (it.id === savedItem.id ? savedItem : it)),
      };
    });
  }, []);

  // Durable per-item draft store (userId + courseId + jobId + itemId), 800ms auto-save, sequence guard, non-destructive conflicts
  const {
    draftsById,
    hasAnyUnsaved,
    updateItemFields,
    updateItemType,
    updateItemOptionsText,
    updateItemRubricText,
    syncItemNow,
    flushAllDirtyItems,
    acceptServerItemOverwrite,
    mergeConflictItem,
    confirmExtractionFlags,
  } = useImportDraftStore({
    userId: currentUserId,
    courseId: detail?.job.courseId || '',
    jobId,
    serverItems: detail?.items || [],
    onServerItemSaved: handleServerItemSynced,
  });

  const loadDetail = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await questionImportApi.getJobDetail(jobId);
      setDetail(res);
      setPublishMode((prev) => (silent ? prev : res.job.publishMode || 'bank_only'));
      setSelectedItemId((prev) => {
        if (prev && res.items.some((i) => i.id === prev)) return prev;
        const saved = readSavedWorkbenchPosition(currentUserId, jobId);
        if (saved.selectedItemId && res.items.some((i) => i.id === saved.selectedItemId)) {
          return saved.selectedItemId;
        }
        return res.items[0]?.id || null;
      });
      if (!silent) {
        wbHydratedRef.current = true;
      }
    } catch (err) {
      setBanner({ type: 'err', text: `加载录题审核工作台失败：${(err as Error).message}` });
    } finally {
      if (!silent) setLoading(false);
    }
  }, [jobId, currentUserId]);

  useEffect(() => {
    void loadDetail(false);
  }, [loadDetail]);

  // Restore scroll positions once after initial load
  useEffect(() => {
    if (!wbHydratedRef.current || scrollRestoredRef.current || !detail) return;
    scrollRestoredRef.current = true;
    const saved = readSavedWorkbenchPosition(currentUserId, jobId);
    window.requestAnimationFrame(() => {
      if (sourceScrollRef.current && saved.sourceScrollTop) {
        sourceScrollRef.current.scrollTop = saved.sourceScrollTop;
      }
      if (editorScrollRef.current && saved.editorScrollTop) {
        editorScrollRef.current.scrollTop = saved.editorScrollTop;
      }
    });
  }, [detail, currentUserId, jobId]);

  // Persist exact workbench position to URL query params + account-scoped localStorage
  const persistWorkbenchPosition = useCallback(
    (overrides?: Partial<SavedWorkbenchPosition>) => {
      if (!wbHydratedRef.current) return;
      const next: SavedWorkbenchPosition = {
        selectedItemId: overrides?.selectedItemId !== undefined ? overrides.selectedItemId : selectedItemId,
        issueFilter: overrides?.issueFilter !== undefined ? overrides.issueFilter : issueFilter,
        activeFileIdx: overrides?.activeFileIdx !== undefined ? overrides.activeFileIdx : activeFileIdx,
        activePageIdx: overrides?.activePageIdx !== undefined ? overrides.activePageIdx : activePageIdx,
        sourceScrollTop:
          overrides?.sourceScrollTop !== undefined
            ? overrides.sourceScrollTop
            : sourceScrollRef.current?.scrollTop ?? 0,
        editorScrollTop:
          overrides?.editorScrollTop !== undefined
            ? overrides.editorScrollTop
            : editorScrollRef.current?.scrollTop ?? 0,
      };
      setUserStorageItem(currentUserId, `qimport_wb_${jobId}`, JSON.stringify(next));
      patchUrlRouteParams({
        jobId,
        itemId: next.selectedItemId || null,
        filter: next.issueFilter && next.issueFilter !== 'all' ? next.issueFilter : null,
        fileIdx: next.activeFileIdx ? String(next.activeFileIdx) : null,
        pageIdx: next.activePageIdx ? String(next.activePageIdx) : null,
      });
    },
    [currentUserId, jobId, selectedItemId, issueFilter, activeFileIdx, activePageIdx]
  );

  useEffect(() => {
    persistWorkbenchPosition();
  }, [persistWorkbenchPosition]);

  // Poll live progress while job is queued/parsing
  const isRunning = detail?.job.status === 'queued' || detail?.job.status === 'parsing';
  useEffect(() => {
    if (!isRunning) return;
    const t = window.setInterval(() => {
      void loadDetail(true);
    }, 2200);
    return () => window.clearInterval(t);
  }, [isRunning, loadDetail]);

  const filteredItems = useMemo(() => {
    if (!detail) return [];
    return detail.items.filter((it) => {
      const effective = draftsById[it.id]?.draft || it;
      const meta = effective.extractionMeta;
      if (issueFilter === 'needs_confirm') {
        return (
          effective.status !== 'published' &&
          effective.status !== 'rejected' &&
          effective.status !== 'approved' &&
          (effective.status === 'pending_contributor' ||
            effective.status === 'pending_admin' ||
            effective.status === 'draft' ||
            effective.status === 'disputed' ||
            effective.status === 'needs_revision' ||
            Boolean(meta?.typeUncertain) ||
            Boolean(meta?.figureHasUnremovableAnnotations) ||
            effective.issues.length > 0)
        );
      }
      if (issueFilter === 'suspected_error') {
        return (
          Boolean(meta?.typeUncertain) ||
          Boolean(meta?.suspectedRecognitionError) ||
          effective.aiVerify.status === 'conflict' ||
          effective.duplicate.kind === 'answer_conflict' ||
          effective.issues.some((iss) => /粘连|选项|题型|冲突|模糊|复核/.test(iss))
        );
      }
      if (issueFilter === 'completed') {
        return effective.status === 'approved' || effective.status === 'published';
      }
      if (issueFilter === 'missing_answer') return !effective.answer.trim();
      if (issueFilter === 'missing_image') return effective.needsImage && effective.mediaItems.length === 0;
      if (issueFilter === 'duplicate') return effective.duplicate.kind !== 'none';
      if (issueFilter === 'unlinked_kp') return !effective.recommendedKps.some((k) => k.confirmed);
      if (issueFilter === 'disputed')
        return (
          effective.status === 'disputed' ||
          effective.aiVerify.status === 'conflict' ||
          effective.duplicate.kind === 'answer_conflict'
        );
      if (issueFilter === 'deferred')
        return (
          effective.status !== 'published' &&
          effective.status !== 'rejected' &&
          effective.duplicate.actionOnPublish === 'skip'
        );
      if (issueFilter === 'blocked')
        return (
          effective.status !== 'published' &&
          effective.status !== 'rejected' &&
          effective.duplicate.actionOnPublish !== 'skip' &&
          effective.issues.some((iss) => !iss.includes('待关联知识点') && !iss.includes('疑似重复题'))
        );
      if (issueFilter === 'rejected') return effective.status === 'rejected' || effective.status === 'disabled';
      if (issueFilter === 'published') return effective.status === 'published';
      return true;
    });
  }, [detail, draftsById, issueFilter]);

  const currentItem = useMemo(
    () => detail?.items.find((i) => i.id === selectedItemId) || filteredItems[0] || null,
    [detail, selectedItemId, filteredItems]
  );

  const currentDraftEntry = currentItem ? draftsById[currentItem.id] : undefined;
  const draft = currentDraftEntry?.draft || currentItem || null;
  const optionsText = currentDraftEntry ? currentDraftEntry.optionsText : (currentItem?.options || []).join('\n');
  const rubricText = currentDraftEntry ? currentDraftEntry.rubricText : (currentItem?.scoringRubric || []).join('\n');
  const isDirty = Boolean(currentDraftEntry && currentDraftEntry.editSeq > currentDraftEntry.savedSeq);

  const updateDraftLocal = useCallback(
    (updater: QuestionImportDraftItem | ((prev: QuestionImportDraftItem) => QuestionImportDraftItem)) => {
      if (!currentItem) return;
      updateItemFields(currentItem.id, (prev) => (typeof updater === 'function' ? updater(prev) : updater));
    },
    [currentItem, updateItemFields]
  );

  // Instant, non-blocking switching between questions/filters:
  // Local edits for the previous item stay safely in draftsById + localStorage AND trigger an immediate background sync.
  const switchToItem = useCallback(
    (nextItemId: string | null) => {
      if (currentDraftEntry && currentDraftEntry.editSeq > currentDraftEntry.savedSeq && currentDraftEntry.status !== 'conflict') {
        void syncItemNow(currentDraftEntry.itemId).catch(() => {});
      }
      setShowConflictDiff(false);
      setSelectedItemId(nextItemId);
    },
    [currentDraftEntry, syncItemNow]
  );

  const switchIssueFilter = useCallback(
    (nextFilter: IssueFilter) => {
      if (currentDraftEntry && currentDraftEntry.editSeq > currentDraftEntry.savedSeq && currentDraftEntry.status !== 'conflict') {
        void syncItemNow(currentDraftEntry.itemId).catch(() => {});
      }
      setIssueFilter(nextFilter);
    },
    [currentDraftEntry, syncItemNow]
  );

  // Auto-sync left source file/page & smoothly scroll sourceBbox highlight into view when selecting a question
  useEffect(() => {
    if (!currentItem || !detail) return;
    if (currentItem.sourcePage) {
      const fIdx = currentItem.sourceFileId ? detail.files.findIndex((f) => f.id === currentItem.sourceFileId) : 0;
      if (fIdx >= 0) {
        setActiveFileIdx(fIdx);
        const f = detail.files[fIdx];
        const pIdx = f?.pagesPreview.findIndex((p) => p.pageNo === currentItem.sourcePage) ?? -1;
        if (pIdx >= 0) setActivePageIdx(pIdx);
      }
    }
    const bbox = currentItem.extractionMeta?.sourceBbox;
    const key = `${currentItem.id}:${bbox ? bbox.join(',') : ''}`;
    if (bbox && lastBboxScrollKeyRef.current !== key) {
      lastBboxScrollKeyRef.current = key;
      window.setTimeout(() => {
        bboxHighlightRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      }, 90);
    }
  }, [currentItem?.id, detail]);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!hasAnyUnsaved) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasAnyUnsaved]);

  const currentIndex = currentItem ? filteredItems.findIndex((i) => i.id === currentItem.id) : -1;

  // Unified draft consistency guard for ALL workbench mutations (batch confirm, publish, submit, AI complete, dual verify, split, merge, batch update)
  const ensureDraftsSyncedOrAbort = useCallback(
    async (opts: { targetItemIds?: string[]; actionLabel: string }): Promise<boolean> => {
      try {
        const ok = await flushAllDirtyItems({
          targetItemIds: opts.targetItemIds,
          throwOnError: true,
        });
        if (!ok) {
          setBanner({
            type: 'err',
            text: `已中止「${opts.actionLabel}」：存在尚未同步成功或存在版本冲突的草稿，请先处理后再重试。`,
          });
          return false;
        }
        return true;
      } catch (err) {
        setBanner({
          type: 'err',
          text: `已中止「${opts.actionLabel}」：${(err as Error).message || '存在未同步草稿，请检查网络或处理版本冲突'}`,
        });
        return false;
      }
    },
    [flushAllDirtyItems]
  );

  const handleSaveDraft = async () => {
    if (!draft || actionLockRef.current) return;
    actionLockRef.current = true;
    setBusy('save');
    setBanner(null);
    try {
      const saved = await syncItemNow(draft.id, { force: true, saveMode: 'manual' });
      if (saved) {
        setBanner({ type: 'ok', text: `已保存第 ${saved.rawNumber || '#'} 题全部字段，查重与质检状态已刷新。` });
      }
      await loadDetail(true);
    } catch (err) {
      setBanner({ type: 'err', text: `保存草稿失败（已保留本地草稿）：${(err as Error).message}` });
    } finally {
      setBusy(null);
      actionLockRef.current = false;
    }
  };

  const handleBatchConfirmHighConfidence = async () => {
    if (!detail || actionLockRef.current) return;
    actionLockRef.current = true;
    setBusy('confirm-hc');
    setBanner(null);
    try {
      // Strictly verify ALL dirty / conflicted / failed drafts sync cleanly BEFORE batch confirming!
      const synced = await ensureDraftsSyncedOrAbort({ actionLabel: '批量确认高置信度题' });
      if (!synced) return;

      const res = await questionImportApi.confirmHighConfidence(detail.job.id);
      const skipHint =
        res.skippedReasons && res.skippedReasons.length > 0
          ? `（已跳过 ${res.skippedCount} 道异常/待核对题，例如：${res.skippedReasons
              .slice(0, 2)
              .map((s) => `第${s.rawNumber}题：${s.reason}`)
              .join('；')}）`
          : '';
      setBanner({
        type: 'ok',
        text:
          res.confirmedCount > 0
            ? `已一键确认 ${res.confirmedCount} 道高置信度无异常题目为「就绪」${skipHint}`
            : `当前没有新增可批量确认的高置信度待审题${skipHint}`,
      });
      await loadDetail(true);
    } catch (err) {
      setBanner({ type: 'err', text: `批量确认失败：${(err as Error).message}` });
    } finally {
      setBusy(null);
      actionLockRef.current = false;
    }
  };

  const handleAiComplete = async () => {
    if (!draft || actionLockRef.current) return;
    actionLockRef.current = true;
    setBusy('ai-complete');
    setBanner(null);
    try {
      const synced = await ensureDraftsSyncedOrAbort({ targetItemIds: [draft.id], actionLabel: 'AI 补全答案与解析' });
      if (!synced) return;
      const res = await questionImportApi.aiCompleteItem(draft.id);
      acceptServerItemOverwrite(res.item.id, res.item);
      setBanner({ type: 'ok', text: 'AI 补全参考答案与分步解析完成（原卷答案已保护未覆盖）。' });
      await loadDetail(true);
    } catch (err) {
      setBanner({ type: 'err', text: `AI 补全失败：${(err as Error).message}` });
    } finally {
      setBusy(null);
      actionLockRef.current = false;
    }
  };

  const handleDualVerify = async () => {
    if (!draft || actionLockRef.current) return;
    actionLockRef.current = true;
    setBusy('dual-verify');
    setBanner(null);
    try {
      const synced = await ensureDraftsSyncedOrAbort({ targetItemIds: [draft.id], actionLabel: '双模型交叉复核' });
      if (!synced) return;
      const res = await questionImportApi.dualVerifyItem(draft.id);
      acceptServerItemOverwrite(res.item.id, res.item);
      setBanner({
        type: res.item.aiVerify.status === 'consistent' ? 'ok' : 'err',
        text: res.item.aiVerify.conflictSummary || '双模型独立交叉复核完成。',
      });
      await loadDetail(true);
    } catch (err) {
      setBanner({ type: 'err', text: `双模型复核失败：${(err as Error).message}` });
    } finally {
      setBusy(null);
      actionLockRef.current = false;
    }
  };

  const handleSplit = async () => {
    if (!draft || actionLockRef.current) return;
    actionLockRef.current = true;
    setBusy('split');
    setBanner(null);
    try {
      const synced = await ensureDraftsSyncedOrAbort({ targetItemIds: [draft.id], actionLabel: '拆分题目' });
      if (!synced) return;
      await questionImportApi.splitItem(draft.id);
      setBanner({ type: 'ok', text: '已将当前题拆分为 2 道独立待审题目。' });
      await loadDetail(true);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
      actionLockRef.current = false;
    }
  };

  const handleMergeNext = async () => {
    if (!draft || currentIndex < 0 || currentIndex >= filteredItems.length - 1 || actionLockRef.current) return;
    const nextItem = filteredItems[currentIndex + 1];
    if (!confirm(`确定将第 ${draft.rawNumber} 题与下一题（第 ${nextItem.rawNumber} 题）合并为同一道跨页题？`)) return;
    actionLockRef.current = true;
    setBusy('merge');
    setBanner(null);
    try {
      const synced = await ensureDraftsSyncedOrAbort({
        targetItemIds: [draft.id, nextItem.id],
        actionLabel: '合并跨页题目',
      });
      if (!synced) return;
      await questionImportApi.mergeItems(draft.id, nextItem.id);
      setBanner({ type: 'ok', text: '已合并两道跨页题目。' });
      await loadDetail(true);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
      actionLockRef.current = false;
    }
  };

  const handleDeleteItem = async () => {
    if (!draft) return;
    if (!confirm(`确定删除草稿题（第 ${draft.rawNumber} 题）？`)) return;
    setBusy('delete');
    try {
      await questionImportApi.deleteItem(draft.id);
      setSelectedItemId(null);
      await loadDetail(true);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const handleAttachMedia = (
    m: { id: string; url: string; caption: string; pageNumber: number | null },
    target: 'stem' | 'answer' = 'stem'
  ) => {
    if (!draft) return;
    const nextRef: ImportMediaRef = {
      id: `ref_${target}_${m.id}`,
      url: m.url,
      role: target === 'answer' ? 'reference_answer' : 'stem',
      caption: m.caption || (target === 'answer' ? '参考答案图' : '题目原图'),
      pageNumber: m.pageNumber,
      materialMediaId: m.id,
      sourceKind: 'original',
    };
    if (target === 'answer') {
      if (draft.answerMediaItems.some((x) => x.materialMediaId === m.id)) return;
      updateDraftLocal((prev) => ({ ...prev, answerMediaItems: [...prev.answerMediaItems, nextRef] }));
    } else {
      if (draft.mediaItems.some((x) => x.materialMediaId === m.id)) return;
      updateDraftLocal((prev) => ({ ...prev, mediaItems: [...prev.mediaItems, nextRef], needsImage: false }));
    }
  };

  const handleBatchApply = async () => {
    if (!detail || filteredItems.length === 0 || actionLockRef.current) return;
    if (!batchChapterId && !batchKpId) return;
    actionLockRef.current = true;
    setBusy('batch');
    setBanner(null);
    try {
      const synced = await ensureDraftsSyncedOrAbort({
        targetItemIds: filteredItems.map((i) => i.id),
        actionLabel: '批量设置章节/考点',
      });
      if (!synced) return;
      const res = await questionImportApi.batchUpdateItems(detail.job.id, {
        itemIds: filteredItems.map((i) => i.id),
        chapterId: batchChapterId || undefined,
        addKpId: batchKpId || undefined,
      });
      setBanner({ type: 'ok', text: `已批量更新当前列表中的 ${res.updatedCount} 道题目。` });
      await loadDetail(true);
    } catch (err) {
      setBanner({ type: 'err', text: `批量设置失败：${(err as Error).message}` });
    } finally {
      setBusy(null);
      actionLockRef.current = false;
    }
  };

  const handleStudentSubmit = async () => {
    if (!detail || actionLockRef.current) return;
    actionLockRef.current = true;
    setBusy('submit');
    setBanner(null);
    try {
      const synced = await ensureDraftsSyncedOrAbort({ actionLabel: '提交管理员审核' });
      if (!synced) return;
      await questionImportApi.submitForReview(detail.job.id);
      setBanner({ type: 'ok', text: '已提交至管理员审核队列！审核通过后将自动进入课程公共题库（你的原始上传文件与个人身份不会公开）。' });
      await loadDetail(true);
    } catch (err) {
      setBanner({ type: 'err', text: `提交失败（未提交审核）：${(err as Error).message}` });
    } finally {
      setBusy(null);
      actionLockRef.current = false;
    }
  };

  const handleAdminPublish = async (onlyCurrent: boolean) => {
    if (!detail || actionLockRef.current) return;
    actionLockRef.current = true;
    setBusy(onlyCurrent ? 'publish-one' : 'publish-all');
    setBanner(null);
    try {
      const targetDraftId = currentItem?.id;
      const synced = await ensureDraftsSyncedOrAbort({
        targetItemIds: onlyCurrent && targetDraftId ? [targetDraftId] : undefined,
        actionLabel: onlyCurrent ? '审核发布本题' : '批量审核并发布合格题',
      });
      if (!synced) return;

      const res = await questionImportApi.publishJob(detail.job.id, {
        itemIds: onlyCurrent && targetDraftId ? [targetDraftId] : undefined,
        publishMode,
        createSuggestedKps,
        reviewNote,
      });

      const warnText = [
        res.skippedDeferredCount > 0 ? `暂不发布 ${res.skippedDeferredCount} 题` : '',
        res.blockedItems.length > 0
          ? `质量/冲突拦截 ${res.blockedItems.length} 题（${res.blockedItems.slice(0, 2).map((b) => `${b.rawNumber || '#'}题：${b.reason}`).join('；')}）`
          : '',
        ...res.paperAuditWarnings,
      ]
        .filter(Boolean)
        .join('；');

      setBanner({
        type: res.publishedCount > 0 || res.reusedDuplicateCount > 0 ? 'ok' : 'err',
        text: `发布完成：新入公共题库 ${res.publishedCount} 题，复用重复题并补充来源 ${res.reusedDuplicateCount} 题${
          res.skippedAlreadyPublished > 0 ? `，已跳过重复发布 ${res.skippedAlreadyPublished} 题` : ''
        }${res.publishedTemplateId ? '，已建立历年真题试卷模板' : ''}${warnText ? `。提示：${warnText}` : ''}`,
      });
      if (res.publishedTemplateId) {
        const comp = res.paperCompleteness;
        const pct = comp && comp.expectedCount > 0 ? Math.min(100, Math.round((comp.publishedCount / comp.expectedCount) * 100)) : 100;
        setPublishedPaperCard({
          templateId: res.publishedTemplateId,
          courseId: detail.job.courseId,
          importedCount: (comp?.publishedCount ?? (res.publishedCount + res.reusedDuplicateCount)),
          completenessPct: pct,
        });
      }
      await loadDetail(true);
      onPublished?.();
    } catch (err) {
      setBanner({ type: 'err', text: `发布失败：${(err as Error).message}` });
    } finally {
      setBusy(null);
      actionLockRef.current = false;
    }
  };

  const handleAdminRejectOrRevise = async (action: 'needs_revision' | 'rejected') => {
    if (!detail) return;
    const note = reviewNote.trim() || (action === 'needs_revision' ? '请补充缺失答案或题目配图后重新提交' : '内容不符合本课程考纲');
    setBusy(action);
    try {
      await questionImportApi.reviewDecision(detail.job.id, { action, reviewNote: note });
      setBanner({ type: 'ok', text: action === 'needs_revision' ? '已退回贡献者修改。' : '已拒绝本批次导入。' });
      await loadDetail(true);
    } finally {
      setBusy(null);
    }
  };

  if (loading && !detail) {
    return (
      <div className="flex h-[460px] items-center justify-center rounded-2xl border border-slate-200 bg-white text-sm text-slate-500">
        <Loader2 className="mr-2 h-5 w-5 animate-spin text-indigo-600" />
        正在加载录题审核工作台...
      </div>
    );
  }

  if (!detail) return null;

  const { job, files, availableMedia, courseKps, courseChapters } = detail;
  const stats = job.stats;
  const activeFile = files[activeFileIdx] || null;
  const activePage = activeFile?.pagesPreview[activePageIdx] || null;

  return (
    <div data-testid="import-review-workbench" className="space-y-3">
      {/* Post-Publish Past Paper Quick Action Card (Section VII) */}
      {(publishedPaperCard || (job.publishedTemplateId && stats.publishedCount > 0)) && onOpenPublishedPaperAction && (
        <div
          data-testid="workbench-published-paper-actions"
          className="rounded-2xl border border-emerald-200 bg-emerald-50/80 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-emerald-950"
        >
          <div className="space-y-0.5">
            <div className="font-extrabold">
              已成功导入 {publishedPaperCard?.importedCount ?? stats.publishedCount} 道题 · 已建立历年真题试卷
              {publishedPaperCard?.completenessPct !== null && publishedPaperCard?.completenessPct !== undefined
                ? ` · 试卷完整度 ${publishedPaperCard.completenessPct}%`
                : stats.totalExtracted > 0
                  ? ` · 试卷完整度 ${Math.min(100, Math.round((stats.publishedCount / stats.totalExtracted) * 100))}%`
                  : ''}
            </div>
            <div className="text-[11px] text-emerald-800">
              所有同课程授权用户现可在「整套模拟考试 → 历年真题」中按原卷顺序开考、逐题练习或看刷。
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                onOpenPublishedPaperAction('view', job.courseId, publishedPaperCard?.templateId || job.publishedTemplateId!)
              }
              className="rounded-lg border border-emerald-300 bg-white px-3 py-1.5 font-bold text-emerald-800 hover:bg-emerald-100"
            >
              立即查看原卷
            </button>
            <button
              type="button"
              onClick={() =>
                onOpenPublishedPaperAction('exam', job.courseId, publishedPaperCard?.templateId || job.publishedTemplateId!)
              }
              className="rounded-lg bg-indigo-600 px-3 py-1.5 font-bold text-white hover:bg-indigo-700"
            >
              开始原卷考试
            </button>
            <button
              type="button"
              onClick={() =>
                onOpenPublishedPaperAction('drill', job.courseId, publishedPaperCard?.templateId || job.publishedTemplateId!)
              }
              className="rounded-lg bg-emerald-600 px-3 py-1.5 font-bold text-white hover:bg-emerald-700"
            >
              逐题练习
            </button>
            <button
              type="button"
              onClick={() =>
                onOpenPublishedPaperAction('skim', job.courseId, publishedPaperCard?.templateId || job.publishedTemplateId!)
              }
              className="rounded-lg bg-amber-600 px-3 py-1.5 font-bold text-white hover:bg-amber-700"
            >
              原卷看刷
            </button>
          </div>
        </div>
      )}

      {/* Retroactive Build Original Paper Template for Previously bank_only Published Jobs */}
      {isAdmin && stats.publishedCount > 0 && !job.publishedTemplateId && !publishedPaperCard && (
        <div className="rounded-2xl border border-indigo-200 bg-indigo-50/60 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-indigo-950">
          <span>
            本批次已入公共题库 <strong>{stats.publishedCount}</strong> 题，但尚未建立历年真题原卷模板。
          </span>
          <button
            type="button"
            disabled={busy === 'build-tpl'}
            data-testid="workbench-build-template-btn"
            onClick={async () => {
              setBusy('build-tpl');
              try {
                const tpl = await api.post<{ id: string; questionCount: number }>(
                  `/api/exams/past-papers/from-import-job/${job.id}`,
                  {}
                );
                setPublishedPaperCard({
                  templateId: tpl.id,
                  courseId: job.courseId,
                  importedCount: tpl.questionCount,
                  completenessPct: stats.totalExtracted > 0 ? Math.min(100, Math.round((tpl.questionCount / stats.totalExtracted) * 100)) : 100,
                });
                setBanner({ type: 'ok', text: `已零 Token 建立历年真题原卷模板（共 ${tpl.questionCount} 题）。` });
                await loadDetail(true);
                onPublished?.();
              } catch (err) {
                setBanner({ type: 'err', text: `建立原卷模板失败：${(err as Error).message}` });
              } finally {
                setBusy(null);
              }
            }}
            className="rounded-lg bg-indigo-600 px-3 py-1.5 font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {busy === 'build-tpl' ? '建卷中...' : '建立原卷模板（0 Token）'}
          </button>
        </div>
      )}

      {/* Top Batch Summary & Control Header */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {onBack && (
              <button
                type="button"
                onClick={() => {
                  patchUrlRouteParams({ itemId: null, filter: null, fileIdx: null, pageIdx: null });
                  onBack();
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-semibold text-slate-600 hover:bg-slate-50"
              >
                <ArrowLeft className="h-3.5 w-3.5" /> 返回
              </button>
            )}
            <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
              {job.paperName || `${job.courseName || '课程'} 录题批次`}
            </h3>
            <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-bold text-indigo-700">
              {job.courseName}
              {job.courseSchool ? ` · ${job.courseSchool}` : ''}
            </span>
            {job.examYear && (
              <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
                {job.examYear} {job.semester} {job.paperVariant ? `${job.paperVariant}卷` : ''}
              </span>
            )}
            <span className="rounded-md bg-slate-900 px-2 py-0.5 text-[10px] font-bold text-white">
              状态：{job.status}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {isRunning && (
              <button
                type="button"
                onClick={() => void questionImportApi.pauseJob(job.id).then(() => loadDetail(true))}
                className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-bold text-amber-800"
              >
                <Pause className="h-3.5 w-3.5" /> 暂停
              </button>
            )}
            {(job.status === 'paused' || job.status === 'failed' || job.status === 'review_ready') && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={async () => {
                  setBusy('reparse-ai');
                  try {
                    await questionImportApi.resumeJob(job.id, { useAiExtraction: true });
                    await loadDetail(true);
                  } finally {
                    setBusy(null);
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-xs font-bold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
              >
                {busy === 'reparse-ai' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                {job.status === 'paused' ? '断点继续解析' : 'AI 增强重新识别'}
              </button>
            )}
            {!isAdmin && job.status !== 'published' && (
              <button
                type="button"
                data-testid="student-submit-review-btn"
                disabled={busy !== null || detail.items.length === 0}
                onClick={handleStudentSubmit}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {busy === 'submit' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                提交管理员审核 ({detail.items.length} 题)
              </button>
            )}
          </div>
        </div>

        {/* Recognition Engine & Vision Telemetry Strip */}
        {job.progress.recognition && (
          <div
            data-testid="recognition-telemetry-bar"
            className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-1.5 text-[11px] ${
              job.progress.recognition.engine === 'gemini_vision' || job.progress.recognition.engine === 'openai_vision'
                ? 'border-indigo-200 bg-indigo-50/70 text-indigo-900'
                : job.progress.recognition.engine === 'ocr_fallback'
                  ? 'border-amber-300 bg-amber-50 text-amber-900'
                  : 'border-slate-200 bg-slate-50 text-slate-700'
            }`}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-bold inline-flex items-center gap-1">
                <Sparkles className="h-3.5 w-3.5" />
                识别引擎：
                {job.progress.recognition.engine === 'gemini_vision'
                  ? 'Gemini 多模态视觉理解'
                  : job.progress.recognition.engine === 'openai_vision'
                    ? '多模态视觉理解'
                    : job.progress.recognition.engine === 'ocr_fallback'
                      ? 'OCR 降级识别'
                      : job.progress.recognition.engine === 'local_structured'
                        ? '文档结构解析'
                        : job.progress.recognition.engine === 'manual'
                          ? '手动录入'
                          : '本地规则解析'}
              </span>
              {job.progress.recognition.providerId && (
                <span className="rounded bg-white/80 px-1.5 py-0.5 font-mono text-[10px]">
                  {job.progress.recognition.providerId}
                  {job.progress.recognition.model ? ` / ${job.progress.recognition.model}` : ''}
                </span>
              )}
              {job.progress.recognition.thinkingMode && job.progress.recognition.thinkingMode !== 'off' && (
                <span className="rounded bg-violet-100 px-1.5 py-0.5 text-[10px] font-bold text-violet-800">
                  推理强度：{job.progress.recognition.thinkingMode}
                </span>
              )}
              {(job.progress.recognition.stage2RefinedCount ?? 0) > 0 && (
                <span className="rounded bg-teal-100 px-1.5 py-0.5 text-[10px] font-bold text-teal-800">
                  二阶段复核 {job.progress.recognition.stage2RefinedCount} 题
                </span>
              )}
              {job.progress.recognition.fallbackReason && (
                <span className="font-semibold text-amber-800">
                  降级原因：{job.progress.recognition.fallbackReason}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] opacity-80">
              {(job.progress.recognition.durationMs ?? 0) > 0 && (
                <span>耗时 {((job.progress.recognition.durationMs ?? 0) / 1000).toFixed(1)}s</span>
              )}
              {(job.progress.recognition.totalTokens ?? 0) > 0 && (
                <span>{(job.progress.recognition.totalTokens ?? 0).toLocaleString('zh-CN')} Tok</span>
              )}
              {job.progress.recognition.estimatedCost !== null && job.progress.recognition.estimatedCost !== undefined && (
                <span>
                  {job.progress.recognition.currency === 'USD' ? '$' : '¥'}
                  {job.progress.recognition.estimatedCost.toFixed(4)}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Clickable Batch Stats Pills (One-click Jump to Problem Items!) */}
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {(
            [
              { id: 'all', label: `全部题目 ${stats.totalExtracted}`, cls: 'bg-slate-100 text-slate-700' },
              {
                id: 'needs_confirm',
                label: `需要确认 ${stats.needsConfirmCount ?? Math.max(0, stats.totalExtracted - stats.publishedCount - stats.rejectedCount)}`,
                cls: 'bg-indigo-50 text-indigo-700 border border-indigo-200',
              },
              {
                id: 'suspected_error',
                label: `疑似识别错误 ${stats.suspectedErrorCount ?? stats.disputedCount}`,
                cls: (stats.suspectedErrorCount ?? stats.disputedCount) > 0 ? 'bg-orange-50 text-orange-800 border border-orange-200' : 'bg-slate-50 text-slate-500',
              },
              { id: 'missing_answer', label: `缺失答案 ${stats.missingAnswer}`, cls: stats.missingAnswer > 0 ? 'bg-rose-50 text-rose-700 border border-rose-200' : 'bg-slate-50 text-slate-500' },
              { id: 'missing_image', label: `缺失图片 ${stats.missingImage}`, cls: stats.missingImage > 0 ? 'bg-amber-50 text-amber-800 border border-amber-200' : 'bg-slate-50 text-slate-500' },
              { id: 'completed', label: `已完成 ${stats.completedCount ?? stats.publishedCount}`, cls: 'bg-emerald-50 text-emerald-700 border border-emerald-200' },
              { id: 'duplicate', label: `疑似重复 ${stats.suspectedDuplicate}`, cls: stats.suspectedDuplicate > 0 ? 'bg-violet-50 text-violet-700 border border-violet-200' : 'bg-slate-50 text-slate-500' },
              { id: 'unlinked_kp', label: `未关联考点 ${stats.unlinkedKp}`, cls: stats.unlinkedKp > 0 ? 'bg-sky-50 text-sky-700 border border-sky-200' : 'bg-slate-50 text-slate-500' },
              { id: 'deferred', label: `暂不发布 ${stats.skippedDeferredCount ?? 0}`, cls: (stats.skippedDeferredCount ?? 0) > 0 ? 'bg-slate-200 text-slate-800 border border-slate-300' : 'bg-slate-50 text-slate-500' },
              { id: 'rejected', label: `已拒绝 ${stats.rejectedCount}`, cls: stats.rejectedCount > 0 ? 'bg-zinc-100 text-zinc-700 border border-zinc-300' : 'bg-slate-50 text-slate-500' },
              { id: 'published', label: `已入公共库 ${stats.publishedCount}`, cls: 'bg-emerald-100 text-emerald-800 border border-emerald-300' },
            ] as Array<{ id: IssueFilter; label: string; cls: string }>
          ).map((pill) => (
            <button
              key={pill.id}
              type="button"
              onClick={() => switchIssueFilter(pill.id)}
              className={`rounded-lg px-2.5 py-1 font-bold transition ${
                issueFilter === pill.id ? 'bg-slate-900 text-white' : pill.cls
              }`}
            >
              {pill.label}
            </button>
          ))}
          <button
            type="button"
            data-testid="batch-confirm-hc-btn"
            disabled={busy !== null || detail.items.length === 0}
            onClick={handleBatchConfirmHighConfidence}
            className="ml-auto inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1 font-bold text-emerald-800 hover:bg-emerald-100 disabled:opacity-40"
            title="将高置信度且无缺失/冲突问题的待审题一键标记为就绪，集中精力处理异常题"
          >
            {busy === 'confirm-hc' ? <Loader2 className="h-3 w-3 animate-spin" /> : <CheckCircle2 className="h-3 w-3" />}
            批量确认高置信度题
          </button>
        </div>

        {/* Real-time Staged Recognition Progress Bar */}
        {isRunning && (
          <div
            data-testid="import-stage-progress"
            className="rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs text-indigo-950 space-y-1.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold inline-flex items-center gap-1.5">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600" />
                {job.progress.phaseLabel || '正在执行分阶段试卷识别...'}
              </span>
              <span className="text-[11px] font-mono text-indigo-700">
                第 {job.progress.currentPage || 1}/{Math.max(1, job.progress.totalPages)} 页 · 已提取 {job.progress.extractedCount} 题
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1 text-[10px]">
              {(
                [
                  { id: 'parsing_files', label: '1. 分析版面与预处理' },
                  { id: 'indexing', label: '2. 建立整卷题号索引' },
                  { id: 'extracting', label: '3. 逐题提取与跨页合并' },
                  { id: 'cropping_media', label: '4. 定位与裁剪图表' },
                  { id: 'validating', label: '5. 校验遗漏与局部修复' },
                ] as const
              ).map((st) => {
                const active = job.progress.phase === st.id || (st.id === 'validating' && job.progress.phase === 'repairing');
                return (
                  <span
                    key={st.id}
                    className={`rounded-md px-2 py-0.5 font-semibold ${
                      active ? 'bg-indigo-600 text-white' : 'bg-white/80 text-indigo-700 border border-indigo-200/70'
                    }`}
                  >
                    {st.label}
                  </span>
                );
              })}
            </div>
          </div>
        )}

        {/* Whole-Paper Recognition Overview (Per-Section Audit + Clickable Anomaly Jump + Safe Local Re-Recognize) */}
        {stats.paperOverview && stats.paperOverview.sections.length > 0 && (
          <div
            data-testid="paper-recognition-overview"
            className="rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2.5 space-y-2 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-extrabold text-slate-800">整卷识别概览</span>
                <span className="rounded bg-white px-2 py-0.5 text-[11px] font-bold text-slate-700 border border-slate-200">
                  共识别 {stats.paperOverview.totalExtracted} / {stats.paperOverview.totalExpected} 题
                </span>
                {stats.paperOverview.anomalies.length === 0 ? (
                  <span className="rounded bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-700 border border-emerald-200">
                    ✓ 结构完整 · 零漏题/零粘连/零串题
                  </span>
                ) : (
                  <span className="rounded bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-800 border border-amber-200">
                    发现 {stats.paperOverview.anomalies.length} 项结构异常（点击可定位原卷）
                  </span>
                )}
              </div>
              {job.status !== 'published' && (
                <button
                  type="button"
                  data-testid="overview-rerecognize-preview-btn"
                  disabled={busy !== null}
                  onClick={async () => {
                    setBusy('rerecognize-preview');
                    setBanner(null);
                    try {
                      const synced = await ensureDraftsSyncedOrAbort({ actionLabel: '局部补漏/重识预览' });
                      if (!synced) return;
                      const res = await questionImportApi.reRecognizeJob(job.id, {
                        onlyAnomalous: true,
                        previewOnly: true,
                      });
                      setReRecognizePreview({
                        addedCount: res.addedCount,
                        updatedCount: res.updatedCount,
                        preservedHumanCount: res.preservedHumanCount,
                        diffs: res.diffs,
                        params: { onlyAnomalous: true },
                      });
                    } catch (err) {
                      setBanner({ type: 'err', text: `局部补漏预览失败：${(err as Error).message}` });
                    } finally {
                      setBusy(null);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-white px-2.5 py-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
                >
                  {busy === 'rerecognize-preview' ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                  局部补漏 / 异常重识（保护人工修改）
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
              {stats.paperOverview.sections.map((sec) => {
                const healthy =
                  sec.missingNumbers.length === 0 &&
                  sec.duplicateNumbers.length === 0 &&
                  sec.optionAnomalyCount === 0 &&
                  sec.missingImageCount === 0 &&
                  sec.suspectedMergeCount === 0;
                return (
                  <div
                    key={sec.sectionTitle}
                    data-testid={`overview-section-${sec.sectionTitle}`}
                    className={`flex flex-wrap items-center justify-between gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] ${
                      healthy ? 'border-emerald-200/80 bg-white' : 'border-amber-200 bg-amber-50/40'
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-bold text-slate-800">{sec.sectionTitle}</span>
                      <span className="font-mono font-bold text-indigo-700">
                        已识别 {sec.extractedCount}/{sec.expectedCount}
                      </span>
                      {sec.crossPageCount > 0 && (
                        <span className="rounded bg-sky-50 px-1.5 py-0.2 text-[10px] font-semibold text-sky-700">
                          跨页 {sec.crossPageCount}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1 text-[10px]">
                      {sec.missingNumbers.length > 0 && (
                        <span className="rounded bg-rose-100 px-1.5 py-0.5 font-bold text-rose-800">
                          缺少 {sec.missingNumbers.slice(0, 8).join('、')}
                        </span>
                      )}
                      {sec.duplicateNumbers.length > 0 && (
                        <span className="rounded bg-orange-100 px-1.5 py-0.5 font-bold text-orange-800">
                          重复 {sec.duplicateNumbers.join('、')}
                        </span>
                      )}
                      {sec.optionAnomalyCount > 0 && (
                        <span className="rounded bg-amber-100 px-1.5 py-0.5 font-bold text-amber-900">
                          选项异常 {sec.optionAnomalyCount}
                        </span>
                      )}
                      {sec.missingImageCount > 0 && (
                        <span className="rounded bg-amber-100 px-1.5 py-0.5 font-bold text-amber-900">
                          缺图 {sec.missingImageCount}
                        </span>
                      )}
                      {sec.suspectedMergeCount > 0 && (
                        <span className="rounded bg-rose-100 px-1.5 py-0.5 font-bold text-rose-800">
                          疑似串题 {sec.suspectedMergeCount}
                        </span>
                      )}
                      {healthy && <span className="font-semibold text-emerald-700">完整无异常</span>}
                    </div>
                  </div>
                );
              })}
            </div>

            {stats.paperOverview.anomalies.length > 0 && (
              <div className="flex flex-wrap gap-1 pt-0.5">
                {stats.paperOverview.anomalies.slice(0, 12).map((anom, idx) => (
                  <button
                    key={`${anom.kind}-${anom.sectionTitle}-${anom.rawNumber || idx}`}
                    type="button"
                    onClick={() => {
                      if (anom.pageNo && files.length > 0) {
                        const pIdx = files[activeFileIdx]?.pagesPreview.findIndex((p) => p.pageNo === anom.pageNo) ?? -1;
                        if (pIdx >= 0) setActivePageIdx(pIdx);
                      }
                      if (anom.itemId) {
                        setIssueFilter('all');
                        switchToItem(anom.itemId);
                      }
                    }}
                    className="rounded-md border border-amber-300 bg-white px-2 py-0.5 text-[10px] font-semibold text-amber-900 hover:bg-amber-100"
                    title="点击定位原卷页面与对应题目"
                  >
                    {anom.pageNo ? `P${anom.pageNo} · ` : ''}
                    {anom.message}
                  </button>
                ))}
              </div>
            )}

            {reRecognizePreview && (
              <div
                data-testid="rerecognize-diff-preview"
                className="rounded-lg border border-indigo-200 bg-white p-2.5 space-y-2 text-[11px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-indigo-900">
                    局部重识差异预览：将补漏新增 {reRecognizePreview.addedCount} 题、优化异常 {reRecognizePreview.updatedCount} 题，已保护人工修改/确认 {reRecognizePreview.preservedHumanCount} 题
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy !== null || (reRecognizePreview.addedCount === 0 && reRecognizePreview.updatedCount === 0)}
                      onClick={async () => {
                        setBusy('rerecognize-apply');
                        try {
                          const applied = await questionImportApi.reRecognizeJob(job.id, {
                            ...reRecognizePreview.params,
                            previewOnly: false,
                          });
                          setReRecognizePreview(null);
                          setBanner({
                            type: 'ok',
                            text: `局部补漏完成：新增 ${applied.addedCount} 题、优化 ${applied.updatedCount} 题，保留人工修改 ${applied.preservedHumanCount} 题。`,
                          });
                          await loadDetail(true);
                        } catch (err) {
                          setBanner({ type: 'err', text: `应用局部补漏失败：${(err as Error).message}` });
                        } finally {
                          setBusy(null);
                        }
                      }}
                      className="rounded-md bg-indigo-600 px-2.5 py-1 font-bold text-white hover:bg-indigo-700 disabled:opacity-40"
                    >
                      确认应用变更
                    </button>
                    <button
                      type="button"
                      onClick={() => setReRecognizePreview(null)}
                      className="rounded-md border border-slate-200 px-2 py-1 font-semibold text-slate-600 hover:bg-slate-50"
                    >
                      关闭
                    </button>
                  </div>
                </div>
                {reRecognizePreview.diffs.length > 0 && (
                  <div className="max-h-28 overflow-y-auto space-y-1 text-[10px] text-slate-600">
                    {reRecognizePreview.diffs.slice(0, 15).map((d, i) => (
                      <div key={i} className="flex items-center gap-1.5">
                        <span
                          className={`rounded px-1.5 py-0.2 font-bold ${
                            d.action === 'add'
                              ? 'bg-emerald-100 text-emerald-800'
                              : d.action === 'update'
                                ? 'bg-indigo-100 text-indigo-800'
                                : 'bg-slate-100 text-slate-600'
                          }`}
                        >
                          {d.action === 'add' ? '补漏' : d.action === 'update' ? '修复' : '保护'}
                        </span>
                        <span className="font-semibold text-slate-800">
                          {d.sectionTitle} #{d.rawNumber}
                        </span>
                        <span>{d.summary}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {stats.missingNumbers.length > 0 && !stats.paperOverview && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
            <span>
              <strong>题号连续性检查提醒：</strong>检测到可能遗漏题号{' '}
              <span className="font-mono font-bold">{stats.missingNumbers.slice(0, 15).join(', ')}</span>
              ，请在左侧对照原卷确认是否跨页合并或需手动补录。
            </span>
          </div>
        )}

        {/* Batch Field Assignment & Admin Publish Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-bold text-slate-500">批量设置当前列表：</span>
            <select
              value={batchChapterId}
              onChange={(e) => setBatchChapterId(e.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px]"
            >
              <option value="">选择章节...</option>
              {courseChapters.map((c) => (
                <option key={c.id} value={c.id}>{c.title}</option>
              ))}
            </select>
            <select
              value={batchKpId}
              onChange={(e) => setBatchKpId(e.target.value)}
              className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] max-w-[180px]"
            >
              <option value="">批量关联知识点...</option>
              {courseKps.map((k) => (
                <option key={k.id} value={k.id}>{k.name}</option>
              ))}
            </select>
            <button
              type="button"
              disabled={busy !== null || (!batchChapterId && !batchKpId)}
              onClick={handleBatchApply}
              className="rounded-lg bg-slate-800 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-slate-900 disabled:opacity-40"
            >
              应用 ({filteredItems.length})
            </button>
          </div>

          {isAdmin && (
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={publishMode}
                onChange={(e) => setPublishMode(e.target.value as ImportPublishMode)}
                className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-2 py-1 text-[11px] font-semibold text-emerald-900"
              >
                <option value="bank_only">仅加入课程公共题库</option>
                <option value="bank_and_paper">同时加入公共题库 + 历年试卷库</option>
                <option value="paper_only">建立历年试卷模板并关联题库</option>
              </select>
              <label className="inline-flex items-center gap-1 text-[11px] text-slate-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={createSuggestedKps}
                  onChange={(e) => setCreateSuggestedKps(e.target.checked)}
                />
                采纳新考点建议
              </label>
              <button
                type="button"
                data-testid="admin-publish-all-btn"
                disabled={busy !== null || detail.items.length === 0}
                onClick={() => handleAdminPublish(false)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {busy === 'publish-all' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                批量审核并发布合格题
              </button>
            </div>
          )}
        </div>
      </div>

      {banner && (
        <div
          className={`rounded-xl border px-3.5 py-2 text-xs font-medium ${
            banner.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {banner.text}
        </div>
      )}

      {/* Left-Right Split Workbench */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* LEFT PANE: Original Source / Page / Extracted Images Viewer */}
        <div className="xl:col-span-5 rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 flex flex-col overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/80 px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-800/60">
            <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800 dark:text-slate-100">
              <FileText className="h-4 w-4 text-indigo-600" />
              原文对照与原图提取
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setZoomPct((z) => Math.max(60, z - 15))}
                className="rounded p-1 text-slate-500 hover:bg-slate-200/70"
                title="缩小"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <span className="text-[10px] font-mono text-slate-500">{zoomPct}%</span>
              <button
                type="button"
                onClick={() => setZoomPct((z) => Math.min(180, z + 15))}
                className="rounded p-1 text-slate-500 hover:bg-slate-200/70"
                title="放大"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {files.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 border-b border-slate-100 px-3 py-2 text-[11px]">
              {files.map((f, idx) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => {
                    setActiveFileIdx(idx);
                    setActivePageIdx(0);
                  }}
                  className={`rounded-md px-2 py-1 font-semibold ${
                    activeFileIdx === idx ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  {f.role === 'answer' ? '【答案】' : ''}
                  {f.originalName.slice(0, 22)}
                </button>
              ))}
            </div>
          )}

          {/* Page Navigation & Interactive Crop Bar */}
          {activeFile && activeFile.pagesPreview.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-slate-100 px-3 py-1.5 text-[11px] text-slate-500">
              <span>
                第 {activePage?.pageNo || 1} 页 / 共 {activeFile.pagesPreview.length} 页（{activePage?.mode || 'text'}）
              </span>
              <div className="flex flex-wrap items-center gap-1">
                {activePage?.imageUrl && draft && (
                  <button
                    type="button"
                    data-testid="workbench-toggle-crop-btn"
                    onClick={() => {
                      setCropMode((v) => !v);
                      setCropRect(null);
                    }}
                    className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-semibold ${
                      cropMode
                        ? 'border-indigo-500 bg-indigo-600 text-white'
                        : 'border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100'
                    }`}
                  >
                    <Scissors className="h-3 w-3" /> {cropMode ? '退出框选裁剪' : '框选原图补图'}
                  </button>
                )}
                <button
                  type="button"
                  disabled={activePageIdx <= 0}
                  onClick={() => {
                    setActivePageIdx((p) => Math.max(0, p - 1));
                    setCropRect(null);
                  }}
                  className="rounded border border-slate-200 px-2 py-0.5 hover:bg-slate-50 disabled:opacity-40"
                >
                  上一页
                </button>
                <button
                  type="button"
                  disabled={activePageIdx >= activeFile.pagesPreview.length - 1}
                  onClick={() => {
                    setActivePageIdx((p) => Math.min(activeFile.pagesPreview.length - 1, p + 1));
                    setCropRect(null);
                  }}
                  className="rounded border border-slate-200 px-2 py-0.5 hover:bg-slate-50 disabled:opacity-40"
                >
                  下一页
                </button>
              </div>
            </div>
          )}

          {cropMode && activePage?.imageUrl && draft && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-100 bg-indigo-50/70 px-3 py-1.5 text-[11px]">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-bold text-indigo-900">在下方原页拖拽框选图表/表格：</span>
                <select
                  value={cropRole}
                  onChange={(e) => setCropRole(e.target.value as QuestionMediaRole)}
                  className="rounded border border-indigo-200 bg-white px-1.5 py-0.5 text-[11px] font-semibold text-slate-700"
                >
                  <option value="stem">题干图/表格图</option>
                  <option value="shared_material">公共材料图</option>
                  <option value="option">选项图</option>
                  <option value="sub_question">子问图</option>
                  <option value="reference_answer">参考答案图</option>
                  <option value="explanation">解析图</option>
                </select>
                {cropRole === 'option' && (
                  <input
                    value={cropOptionKey}
                    onChange={(e) => setCropOptionKey(e.target.value.toUpperCase().slice(0, 1))}
                    placeholder="选项A/B"
                    className="w-16 rounded border border-indigo-200 bg-white px-1.5 py-0.5 text-[11px]"
                  />
                )}
              </div>
              <button
                type="button"
                disabled={!cropRect || busy === 'crop'}
                onClick={async () => {
                  if (!cropRect || !activePage?.imageUrl || !draft) return;
                  const matMatch = activePage.imageUrl.match(/\/api\/media\/materials\/([^/?#]+)/);
                  const sourceMaterialMediaId = matMatch?.[1] || availableMedia.find((m) => m.pageNumber === activePage.pageNo)?.id;
                  if (!sourceMaterialMediaId) {
                    setBanner({ type: 'err', text: '无法定位当前页原图资源 ID，请先使用下方原图列表关联。' });
                    return;
                  }
                  const x = Math.round(Math.min(cropRect.x0, cropRect.x1) * 1000);
                  const y = Math.round(Math.min(cropRect.y0, cropRect.y1) * 1000);
                  const w = Math.round(Math.abs(cropRect.x1 - cropRect.x0) * 1000);
                  const h = Math.round(Math.abs(cropRect.y1 - cropRect.y0) * 1000);
                  if (w < 30 || h < 30) {
                    setBanner({ type: 'err', text: '框选区域过小，请拖动框选完整图表或表格区域。' });
                    return;
                  }
                  setBusy('crop');
                  try {
                    await questionImportApi.cropItemMedia(draft.id, {
                      sourceMaterialMediaId,
                      bbox: [x, y, w, h],
                      role: cropRole,
                      optionKey: cropRole === 'option' ? cropOptionKey || undefined : undefined,
                      caption: `第${draft.rawNumber || '#'}题原页裁剪图`,
                      pageNumber: activePage.pageNo,
                    });
                    setCropRect(null);
                    setCropMode(false);
                    setBanner({ type: 'ok', text: '已高清裁剪并关联到当前题目！' });
                    await loadDetail(true);
                  } catch (err) {
                    setBanner({ type: 'err', text: `裁剪失败：${(err as Error).message}` });
                  } finally {
                    setBusy(null);
                  }
                }}
                className="rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-indigo-700 disabled:opacity-40"
              >
                {busy === 'crop' ? '裁剪中...' : '确认裁剪并关联'}
              </button>
            </div>
          )}

          {/* Source Preview Canvas */}
          <div
            ref={sourceScrollRef}
            onScroll={() => persistWorkbenchPosition()}
            className="flex-1 max-h-[540px] overflow-auto p-3.5 space-y-3 bg-slate-50/40"
          >
            {activePage?.imageUrl ? (
              <div className="overflow-auto rounded-xl border border-slate-200 bg-white p-2 text-center">
                <div
                  className={`relative inline-block ${cropMode ? 'cursor-crosshair select-none' : ''}`}
                  style={{ width: `${zoomPct}%` }}
                  onMouseDown={(e) => {
                    if (!cropMode || !sourcePageImgRef.current) return;
                    const rect = sourcePageImgRef.current.getBoundingClientRect();
                    const rx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                    const ry = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
                    setCropDragging(true);
                    setCropRect({ x0: rx, y0: ry, x1: rx, y1: ry });
                  }}
                  onMouseMove={(e) => {
                    if (!cropMode || !cropDragging || !sourcePageImgRef.current) return;
                    const rect = sourcePageImgRef.current.getBoundingClientRect();
                    const rx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                    const ry = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
                    setCropRect((prev) => (prev ? { ...prev, x1: rx, y1: ry } : null));
                  }}
                  onMouseUp={() => {
                    if (cropDragging) setCropDragging(false);
                  }}
                >
                  <img
                    ref={sourcePageImgRef}
                    src={activePage.imageUrl}
                    alt={`第 ${activePage.pageNo} 页预览`}
                    draggable={false}
                    className="block w-full h-auto rounded-lg"
                  />
                  {cropMode && cropRect && (
                    <div
                      data-testid="workbench-crop-selection"
                      style={{
                        left: `${Math.min(cropRect.x0, cropRect.x1) * 100}%`,
                        top: `${Math.min(cropRect.y0, cropRect.y1) * 100}%`,
                        width: `${Math.abs(cropRect.x1 - cropRect.x0) * 100}%`,
                        height: `${Math.abs(cropRect.y1 - cropRect.y0) * 100}%`,
                      }}
                      className="pointer-events-none absolute rounded border-2 border-emerald-500 bg-emerald-500/15"
                    />
                  )}
                  {draft?.extractionMeta?.sourceBbox &&
                    (!draft.sourcePage || draft.sourcePage === activePage.pageNo) && (
                      <div
                        ref={bboxHighlightRef}
                        data-testid="source-bbox-highlight"
                        style={{
                          left: `${draft.extractionMeta.sourceBbox[0] / 10}%`,
                          top: `${draft.extractionMeta.sourceBbox[1] / 10}%`,
                          width: `${draft.extractionMeta.sourceBbox[2] / 10}%`,
                          height: `${draft.extractionMeta.sourceBbox[3] / 10}%`,
                        }}
                        className="pointer-events-none absolute rounded-lg border-2 border-indigo-500 bg-indigo-500/10 ring-2 ring-white/70 transition-all duration-200"
                      >
                        <span className="absolute -top-5 left-0 rounded bg-indigo-600 px-1.5 py-0.5 text-[10px] font-bold text-white shadow">
                          当前第 {draft.rawNumber || '#'} 题区域
                        </span>
                      </div>
                    )}
                </div>
              </div>
            ) : activePage?.textSnippet ? (
              <pre
                style={{ fontSize: `${Math.round(12 * (zoomPct / 100))}px` }}
                className="whitespace-pre-wrap break-words rounded-xl border border-slate-200 bg-white p-3 font-sans leading-relaxed text-slate-700"
              >
                {activePage.textSnippet}
              </pre>
            ) : (
              <div className="rounded-xl border border-dashed border-slate-200 bg-white p-6 text-center text-xs text-slate-400">
                当前批次为文本粘贴或手动录入，右侧可直接编辑与实时预览题目渲染效果。
              </div>
            )}

            {/* Extracted Original Media Gallery (1-click attach to active question!) */}
            {availableMedia.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-bold text-slate-600 flex items-center gap-1">
                  <ImageIcon className="h-3.5 w-3.5 text-indigo-500" />
                  本批次提取原图 ({availableMedia.length}) · 点击可关联到当前题
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {availableMedia.map((m) => {
                    const attached = Boolean(draft?.mediaItems.some((x) => x.materialMediaId === m.id));
                    return (
                      <div key={m.id} className="rounded-xl border border-slate-200 bg-white p-1.5 space-y-1">
                        <img src={m.url} alt={m.caption} className="h-24 w-full object-contain rounded bg-slate-50" />
                        <div className="flex items-center justify-between gap-1 text-[10px]">
                          <span className="truncate text-slate-500">
                            {m.pageNumber ? `P${m.pageNumber} ` : ''}
                            {m.caption}
                          </span>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              disabled={!draft || attached}
                              onClick={() => handleAttachMedia(m, 'stem')}
                              className={`rounded px-1.5 py-0.5 font-bold ${
                                attached ? 'bg-emerald-50 text-emerald-700' : 'bg-indigo-600 text-white hover:bg-indigo-700'
                              }`}
                            >
                              {attached ? '已关联' : '+题图'}
                            </button>
                            <button
                              type="button"
                              disabled={!draft || Boolean(draft.answerMediaItems.some((x) => x.materialMediaId === m.id))}
                              onClick={() => handleAttachMedia(m, 'answer')}
                              className="rounded bg-slate-100 px-1.5 py-0.5 font-bold text-slate-700 hover:bg-slate-200 disabled:opacity-40"
                            >
                              +答图
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* RIGHT PANE: Structured Question Editor + Live Preview */}
        <div className="xl:col-span-7 rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 flex flex-col overflow-hidden">
          {/* Question Number Strip */}
          <div className="border-b border-slate-100 bg-slate-50/80 px-3.5 py-2.5 space-y-2 dark:border-slate-800 dark:bg-slate-800/60">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={currentIndex <= 0}
                  onClick={() => switchToItem(filteredItems[currentIndex - 1]?.id || null)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                >
                  <ArrowLeft className="h-3.5 w-3.5" /> 上一题
                </button>
                <span className="text-xs font-bold text-slate-700">
                  {currentIndex >= 0 ? `${currentIndex + 1} / ${filteredItems.length}` : '0 / 0'}
                </span>
                <button
                  type="button"
                  disabled={currentIndex < 0 || currentIndex >= filteredItems.length - 1}
                  onClick={() => switchToItem(filteredItems[currentIndex + 1]?.id || null)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                >
                  下一题 <ArrowRight className="h-3.5 w-3.5" />
                </button>
                {currentDraftEntry &&
                  renderSaveStatusBadge(currentDraftEntry.status, currentDraftEntry.lastSavedAt, () => {
                    if (currentDraftEntry) void syncItemNow(currentDraftEntry.itemId, { force: true }).catch(() => {});
                  })}
              </div>

              <button
                type="button"
                onClick={() => setPreviewMode((v) => !v)}
                className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-bold ${
                  previewMode ? 'border-indigo-500 bg-indigo-600 text-white' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                <Eye className="h-3.5 w-3.5" /> {previewMode ? '返回编辑' : '实时刷题预览'}
              </button>
            </div>

            {/* Compact Question Pills */}
            <div className="flex flex-wrap gap-1 max-h-20 overflow-y-auto">
              {filteredItems.map((it, idx) => {
                const entry = draftsById[it.id];
                const effective = entry?.draft || it;
                const active = it.id === currentItem?.id;
                const itemDirty = Boolean(entry && entry.editSeq > entry.savedSeq);
                const itemConflict = entry?.status === 'conflict';
                const hasCritical =
                  (effective.needsImage && effective.mediaItems.length === 0) ||
                  !effective.answer.trim() ||
                  effective.duplicate.kind === 'answer_conflict' ||
                  Boolean(effective.extractionMeta?.typeUncertain);
                return (
                  <button
                    key={it.id}
                    type="button"
                    data-testid={`review-item-pill-${idx + 1}`}
                    data-item-id={it.id}
                    onClick={() => switchToItem(it.id)}
                    className={`relative h-6 min-w-[28px] rounded-md px-1.5 text-[11px] font-bold transition ${
                      active
                        ? 'bg-indigo-600 text-white ring-2 ring-indigo-300'
                        : itemConflict
                          ? 'bg-orange-100 text-orange-900 border border-orange-300'
                          : effective.status === 'published'
                            ? 'bg-emerald-100 text-emerald-800'
                            : effective.status === 'approved'
                              ? 'bg-teal-50 text-teal-800 border border-teal-200'
                              : hasCritical
                                ? 'bg-rose-100 text-rose-800'
                                : effective.duplicate.kind !== 'none'
                                  ? 'bg-violet-100 text-violet-800'
                                  : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {effective.rawNumber || idx + 1}
                    {itemDirty && (
                      <span
                        title="有未同步的本地编辑"
                        className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-amber-500 ring-1 ring-white"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {!draft ? (
            <div className="p-10 text-center text-xs text-slate-400">当前筛选条件下暂无待审核题目。</div>
          ) : previewMode ? (
            /* Live Student Drill Preview */
            <div className="p-5 space-y-4 overflow-y-auto max-h-[620px]">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="rounded-md bg-indigo-50 px-2 py-0.5 font-bold text-indigo-700">
                  {QUESTION_TYPE_META[draft.type]?.label || draft.type}
                </span>
                {draft.paperScore && <span className="rounded-md bg-amber-50 px-2 py-0.5 font-bold text-amber-800">{draft.paperScore} 分</span>}
                {draft.recommendedKps.filter((k) => k.confirmed).map((k) => (
                  <span key={k.kpId} className="rounded-md bg-slate-100 px-2 py-0.5 text-slate-600">
                    {k.kpName}
                  </span>
                ))}
              </div>
              {draft.sharedMaterial && (
                <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-3 text-xs">
                  <div className="font-bold text-amber-800 mb-1">公共材料</div>
                  <RichContent content={draft.sharedMaterial} />
                </div>
              )}
              <div className="text-sm text-slate-900">
                {draft.paperSectionLabel && (
                  <div className="mb-1 text-[11px] font-semibold text-slate-400">
                    原卷大题：{draft.paperSectionLabel}
                  </div>
                )}
                <RichContent content={draft.stem} />
                <StructuredTableRenderer tables={draft.structuredTables} readOnly showAnswers />
              </div>
              {draft.mediaItems.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {draft.mediaItems.map((m) => (
                    <img key={m.id} src={m.url} alt={m.caption} className="max-h-56 rounded-xl border border-slate-200" />
                  ))}
                </div>
              )}
              {draft.options.length > 0 && (
                <div className="space-y-1.5">
                  {draft.options.map((opt, idx) => (
                    <div key={idx} className="rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2 text-xs">
                      <RichContent content={opt} />
                    </div>
                  ))}
                </div>
              )}
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-3 space-y-1.5 text-xs">
                <div className="font-bold text-emerald-800">标准答案：{draft.answer || '（未填）'}</div>
                {draft.explanation && <RichContent content={draft.explanation} />}
              </div>
            </div>
          ) : (
            /* Structured Question Editor */
            <div
              ref={editorScrollRef}
              onScroll={() => persistWorkbenchPosition()}
              className="p-4 space-y-3.5 overflow-y-auto max-h-[640px] text-xs"
            >
              {/* Version Conflict Resolution Banner (NEVER silently deletes local draft!) */}
              {currentDraftEntry?.status === 'conflict' && currentDraftEntry.conflictServerItem && (
                <div
                  data-testid="draft-conflict-banner"
                  className="rounded-xl border border-orange-300 bg-orange-50 p-3 space-y-2 text-orange-950"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold inline-flex items-center gap-1.5">
                      <AlertTriangle className="h-4 w-4 text-orange-600" />
                      版本冲突保护：检测到服务端已有较新版本，你的本地草稿已安全保留
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setShowConflictDiff((v) => !v)}
                        className="rounded-md border border-orange-300 bg-white px-2 py-0.5 text-[11px] font-bold text-orange-800 hover:bg-orange-100"
                      >
                        {showConflictDiff ? '收起对比' : '对比差异'}
                      </button>
                      <button
                        type="button"
                        data-testid="conflict-merge-btn"
                        onClick={async () => {
                          try {
                            const res = await mergeConflictItem(draft.id);
                            if (res) {
                              setBanner({
                                type: res.conflictFields.length === 0 ? 'ok' : 'err',
                                text:
                                  res.conflictFields.length === 0
                                    ? `已智能合并双方非冲突修改并同步成功（${res.mergedFieldLabels.join('；') || '已对齐最新版本'}）。`
                                    : `已合并非冲突字段，但「${res.conflictFields.join('、')}」在两个窗口均被修改，已保留你的修改，请核对后点击「保存草稿」。`,
                              });
                            }
                          } catch (err) {
                            setBanner({ type: 'err', text: `合并保存失败：${(err as Error).message}` });
                          }
                        }}
                        className="rounded-md bg-indigo-600 px-2.5 py-0.5 text-[11px] font-bold text-white hover:bg-indigo-700"
                      >
                        智能合并非冲突字段
                      </button>
                      <button
                        type="button"
                        data-testid="conflict-overwrite-btn"
                        onClick={() =>
                          void syncItemNow(draft.id, { force: true, resolveConflict: true, saveMode: 'manual' })
                            .then(() => {
                              setBanner({ type: 'ok', text: '已明确使用你的本地修改覆盖服务端版本。' });
                              void loadDetail(true);
                            })
                            .catch((err) => setBanner({ type: 'err', text: `覆盖失败：${(err as Error).message}` }))
                        }
                        className="rounded-md bg-orange-600 px-2.5 py-0.5 text-[11px] font-bold text-white hover:bg-orange-700"
                      >
                        保留我的本地修改并覆盖服务端
                      </button>
                      <button
                        type="button"
                        data-testid="conflict-adopt-server-btn"
                        onClick={() => acceptServerItemOverwrite(draft.id, currentDraftEntry.conflictServerItem!)}
                        className="rounded-md border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-bold text-slate-700 hover:bg-slate-50"
                      >
                        采纳服务端最新内容
                      </button>
                    </div>
                  </div>
                  {showConflictDiff && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 rounded-lg border border-orange-200 bg-white p-2 text-[11px]">
                      <div>
                        <div className="font-bold text-indigo-700 mb-1">我的本地草稿</div>
                        <div className="text-slate-700 whitespace-pre-wrap break-words">{draft.stem}</div>
                        <div className="mt-1 text-slate-500">答案：{draft.answer || '（空）'}</div>
                      </div>
                      <div className="border-t sm:border-t-0 sm:border-l border-orange-100 pt-2 sm:pt-0 sm:pl-2">
                        <div className="font-bold text-emerald-700 mb-1">服务端最新版本</div>
                        <div className="text-slate-700 whitespace-pre-wrap break-words">
                          {currentDraftEntry.conflictServerItem.stem}
                        </div>
                        <div className="mt-1 text-slate-500">
                          答案：{currentDraftEntry.conflictServerItem.answer || '（空）'}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Lecture Screenshot Cleaning & Candidate Answer Clues */}
              {(draft.extractionMeta?.candidateAnswerEvidence ||
                (draft.extractionMeta?.removedAnnotations && draft.extractionMeta.removedAnnotations.length > 0) ||
                draft.extractionMeta?.typeUncertain ||
                draft.extractionMeta?.suspectedRecognitionError ||
                draft.extractionMeta?.figureHasUnremovableAnnotations) && (
                <div
                  data-testid="extraction-cleaning-banner"
                  className="rounded-xl border border-sky-200 bg-sky-50/70 p-2.5 space-y-1.5 text-sky-950"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-bold text-sky-800">视觉理解与识别异常提示：</span>
                      {draft.extractionMeta?.typeUncertain && (
                        <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900 border border-amber-300">
                          题型待人工确认
                        </span>
                      )}
                      {draft.extractionMeta?.suspectedRecognitionError && (
                        <span className="rounded bg-orange-100 px-1.5 py-0.5 text-[10px] font-bold text-orange-900 border border-orange-300">
                          疑似识别异常（需人工复核）
                        </span>
                      )}
                      {draft.extractionMeta?.figureHasUnremovableAnnotations && (
                        <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-800 border border-rose-200">
                          配图含难以自动抹除的板书/批注，请从左侧核对原图
                        </span>
                      )}
                      {draft.extractionMeta?.removedAnnotations && draft.extractionMeta.removedAnnotations.length > 0 && (
                        <span className="text-[10px] text-sky-700">
                          已自动过滤教学批注：{draft.extractionMeta.removedAnnotations.slice(0, 4).join('、')}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      {draft.extractionMeta?.typeUncertain && (
                        <button
                          type="button"
                          data-testid="confirm-type-btn"
                          disabled={busy !== null}
                          onClick={async () => {
                            try {
                              await confirmExtractionFlags(draft.id, { confirmType: true });
                              setBanner({ type: 'ok', text: `已人工确认第 ${draft.rawNumber || '#'} 题题型无误（保留原始 AI 判断依据）。` });
                              await loadDetail(true);
                            } catch (err) {
                              setBanner({ type: 'err', text: `确认题型失败：${(err as Error).message}` });
                            }
                          }}
                          className="rounded-md border border-amber-400 bg-white px-2 py-0.5 text-[10px] font-bold text-amber-900 hover:bg-amber-100"
                        >
                          确认题型无误
                        </button>
                      )}
                      {(draft.extractionMeta?.suspectedRecognitionError || draft.extractionMeta?.candidateAnswerEvidence) && (
                        <button
                          type="button"
                          data-testid="confirm-recognition-btn"
                          disabled={busy !== null}
                          onClick={async () => {
                            try {
                              await confirmExtractionFlags(draft.id, { confirmRecognition: true });
                              setBanner({ type: 'ok', text: `已人工复核确认第 ${draft.rawNumber || '#'} 题识别内容无误（保留原始置信度与 AI 依据）。` });
                              await loadDetail(true);
                            } catch (err) {
                              setBanner({ type: 'err', text: `确认识别内容失败：${(err as Error).message}` });
                            }
                          }}
                          className="rounded-md bg-sky-600 px-2 py-0.5 text-[10px] font-bold text-white hover:bg-sky-700"
                        >
                          人工确认识别无误
                        </button>
                      )}
                    </div>
                  </div>
                  {draft.extractionMeta?.candidateAnswerEvidence && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white/80 border border-sky-200 px-2.5 py-1.5 text-[11px]">
                      <span>
                        <strong>候选答案线索（教师勾选/批注，未自动作为正式标准答案）：</strong>
                        {draft.extractionMeta.candidateAnswerEvidence}
                      </span>
                      {!draft.answer.trim() && (
                        <button
                          type="button"
                          onClick={() => {
                            const ev = draft.extractionMeta?.candidateAnswerEvidence || '';
                            const m = ev.match(/\b([A-F]{1,4}|正确|错误|对|错)\b/i);
                            updateDraftLocal((prev) => ({
                              ...prev,
                              answer: m ? m[1].toUpperCase() : ev.slice(0, 60),
                              answerSource: 'teacher_provided',
                            }));
                          }}
                          className="shrink-0 rounded-md bg-sky-600 px-2 py-0.5 text-[10px] font-bold text-white hover:bg-sky-700"
                        >
                          核对并采纳
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Diagnostic Alerts: Duplicate / Dual-Verify / Missing Image */}
              {draft.duplicate.kind !== 'none' && (
                <div className="rounded-xl border border-violet-200 bg-violet-50/70 p-2.5 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-violet-900 inline-flex items-center gap-1">
                      <Copy className="h-3.5 w-3.5" /> 查重检测：{draft.duplicate.reason}
                    </span>
                    <select
                      data-testid="duplicate-action-select"
                      value={draft.duplicate.actionOnPublish || ''}
                      onChange={(e) => {
                        const val = e.target.value as '' | 'reuse_existing' | 'create_new' | 'skip';
                        updateDraftLocal((prev) => ({
                          ...prev,
                          duplicate: {
                            ...prev.duplicate,
                            actionOnPublish: val || undefined,
                            decisionConfirmed: Boolean(val),
                          },
                        }));
                      }}
                      className="rounded-md border border-violet-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-violet-900"
                    >
                      {draft.duplicate.kind === 'answer_conflict' && (
                        <option value="">请选择冲突处理方式（必选）</option>
                      )}
                      <option value="reuse_existing">发布时复用已有题（补充年份来源）</option>
                      <option value="create_new">作为独立新题入库</option>
                      <option value="skip">暂不发布</option>
                    </select>
                  </div>
                  {draft.duplicate.matchedStemPreview && (
                    <div className="text-[11px] text-violet-700 truncate">
                      库中已有题：{draft.duplicate.matchedStemPreview}（答案：{draft.duplicate.matchedAnswer || '无'}）
                    </div>
                  )}
                </div>
              )}

              {draft.aiVerify.status !== 'not_run' && (
                <div
                  className={`rounded-xl border p-2.5 space-y-1 ${
                    draft.aiVerify.status === 'consistent'
                      ? 'border-teal-200 bg-teal-50/70 text-teal-900'
                      : 'border-rose-200 bg-rose-50/80 text-rose-900'
                  }`}
                >
                  <div className="font-bold">{draft.aiVerify.conflictSummary}</div>
                  {draft.aiVerify.verifyAnswer && (
                    <div className="text-[11px]">
                      复核模型（{draft.aiVerify.verifyProvider}）独立结论：<strong>{draft.aiVerify.verifyAnswer}</strong>
                      {draft.aiVerify.verifyReasoning ? ` — ${draft.aiVerify.verifyReasoning}` : ''}
                    </div>
                  )}
                </div>
              )}

              {draft.needsImage && draft.mediaItems.length === 0 && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-2.5 flex items-center justify-between gap-2 text-amber-900">
                  <span className="font-semibold">
                    ⚠️ 缺图拦截：{draft.imageIssueNote || '题干提及图表但尚未关联原图'}（请从左侧原图点击「+题图」后方可发布）
                  </span>
                  <button
                    type="button"
                    onClick={() => updateDraftLocal((prev) => ({ ...prev, needsImage: false }))}
                    className="shrink-0 rounded-md border border-amber-400 bg-white px-2 py-0.5 text-[10px] font-bold text-amber-800"
                  >
                    确认无需配图
                  </button>
                </div>
              )}

              {/* Meta Row: RawNumber / SectionTitle / Type / Difficulty / Score / Chapter */}
              <div className="grid grid-cols-2 sm:grid-cols-6 gap-2">
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 mb-0.5">原题号</label>
                  <input
                    type="text"
                    value={draft.rawNumber}
                    onChange={(e) => updateDraftLocal((prev) => ({ ...prev, rawNumber: e.target.value }))}
                    className="w-full rounded-lg border border-slate-200 px-2 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 mb-0.5">所属大题</label>
                  <input
                    type="text"
                    value={draft.sectionTitle}
                    onChange={(e) => updateDraftLocal((prev) => ({ ...prev, sectionTitle: e.target.value }))}
                    placeholder="如 一、选择题"
                    className="w-full rounded-lg border border-slate-200 px-2 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 mb-0.5">题型</label>
                  <select
                    value={draft.type}
                    onChange={(e) => {
                      const nextType = e.target.value as QuestionType;
                      updateItemType(draft.id, nextType);
                    }}
                    className="w-full rounded-lg border border-slate-200 px-2 py-1.5 bg-white"
                  >
                    {ALL_TYPES.map((t) => (
                      <option key={t} value={t}>{QUESTION_TYPE_META[t]?.label || t}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 mb-0.5">难度</label>
                  <select
                    value={draft.difficulty}
                    onChange={(e) => updateDraftLocal((prev) => ({ ...prev, difficulty: e.target.value as QuestionDifficulty }))}
                    className="w-full rounded-lg border border-slate-200 px-2 py-1.5 bg-white"
                  >
                    <option value="easy">基础</option>
                    <option value="medium">中等</option>
                    <option value="hard">压轴/综合</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 mb-0.5">原始分值</label>
                  <input
                    type="number"
                    value={draft.paperScore ?? ''}
                    onChange={(e) =>
                      updateDraftLocal((prev) => ({ ...prev, paperScore: e.target.value ? Number(e.target.value) : null }))
                    }
                    placeholder="如 2"
                    className="w-full rounded-lg border border-slate-200 px-2 py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 mb-0.5">所属章节</label>
                  <select
                    value={draft.chapterId || ''}
                    onChange={(e) => updateDraftLocal((prev) => ({ ...prev, chapterId: e.target.value || null }))}
                    className="w-full rounded-lg border border-slate-200 px-2 py-1.5 bg-white"
                  >
                    <option value="">未指定</option>
                    {courseChapters.map((c) => (
                      <option key={c.id} value={c.id}>{c.title}</option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Shared Material (for material_analysis / shared context) */}
              {(draft.type === 'material_analysis' || draft.sharedMaterial) && (
                <div>
                  <label className="block text-[10px] font-bold text-slate-500 mb-0.5">公共材料</label>
                  <textarea
                    rows={2}
                    value={draft.sharedMaterial}
                    onChange={(e) => updateDraftLocal((prev) => ({ ...prev, sharedMaterial: e.target.value }))}
                    className="w-full rounded-xl border border-slate-200 p-2 font-mono text-xs"
                  />
                </div>
              )}

              {/* Stem */}
              <div>
                <label className="block text-[10px] font-bold text-slate-500 mb-0.5">题干（支持 Markdown / LaTeX / 代码块）</label>
                <textarea
                  rows={4}
                  data-testid="review-item-stem"
                  value={draft.stem}
                  onChange={(e) => updateDraftLocal((prev) => ({ ...prev, stem: e.target.value }))}
                  className="w-full rounded-xl border border-slate-200 p-2.5 leading-relaxed"
                />
              </div>

              {/* Structured Complex Tables Preview */}
              {draft.structuredTables && draft.structuredTables.length > 0 && (
                <div className="rounded-xl border border-indigo-200/80 bg-indigo-50/25 p-2.5 space-y-1.5">
                  <div className="flex items-center justify-between text-[10px] font-bold text-indigo-800">
                    <span>结构化复杂表格预览（支持跨行/跨列合并单元格与多空填空，共 {draft.structuredTables.length} 张）</span>
                    <button
                      type="button"
                      onClick={() => updateDraftLocal((prev) => ({ ...prev, structuredTables: [] }))}
                      className="text-rose-600 hover:underline"
                    >
                      清空表格结构
                    </button>
                  </div>
                  <StructuredTableRenderer tables={draft.structuredTables} readOnly showAnswers compact />
                </div>
              )}

              {/* Attached Stem & Answer Media Chips */}
              {(draft.mediaItems.length > 0 || draft.answerMediaItems.length > 0) && (
                <div className="space-y-1.5">
                  {draft.mediaItems.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {draft.mediaItems.map((m) => (
                        <div key={m.id} className="relative rounded-lg border border-slate-200 p-1 bg-slate-50">
                          <img src={m.url} alt={m.caption} className="h-16 w-24 object-contain rounded" />
                          <span className="block text-[9px] text-center text-slate-500 truncate max-w-[96px]">题图</span>
                          <button
                            type="button"
                            onClick={() =>
                              updateDraftLocal((prev) => ({ ...prev, mediaItems: prev.mediaItems.filter((x) => x.id !== m.id) }))
                            }
                            className="absolute -right-1.5 -top-1.5 rounded-full bg-rose-600 p-0.5 text-white"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  {draft.answerMediaItems.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {draft.answerMediaItems.map((m) => (
                        <div key={m.id} className="relative rounded-lg border border-emerald-200 p-1 bg-emerald-50/40">
                          <img src={m.url} alt={m.caption} className="h-16 w-24 object-contain rounded" />
                          <span className="block text-[9px] text-center text-emerald-700 truncate max-w-[96px]">答案图</span>
                          <button
                            type="button"
                            onClick={() =>
                              updateDraftLocal((prev) => ({
                                ...prev,
                                answerMediaItems: prev.answerMediaItems.filter((x) => x.id !== m.id),
                              }))
                            }
                            className="absolute -right-1.5 -top-1.5 rounded-full bg-rose-600 p-0.5 text-white"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Structured Independent Choice Options Editor (with 1-click re-split & raw text toggle) */}
              {(draft.type === 'single_choice' || draft.type === 'multiple_choice' || optionsText.trim()) && (() => {
                const optionLines = optionsText
                  .split('\n')
                  .map((l) => l.trim())
                  .filter(Boolean);
                const updateOptionRow = (rowIdx: number, nextFullLine: string) => {
                  const next = [...optionLines];
                  next[rowIdx] = nextFullLine;
                  updateItemOptionsText(draft.id, next.join('\n'));
                };
                const removeOptionRow = (rowIdx: number) => {
                  const next = optionLines.filter((_, i) => i !== rowIdx);
                  updateItemOptionsText(draft.id, next.join('\n'));
                };
                const addOptionRow = () => {
                  const nextLetter = String.fromCharCode(65 + Math.min(7, optionLines.length));
                  const next = [...optionLines, `${nextLetter}. `];
                  updateItemOptionsText(draft.id, next.join('\n'));
                };
                return (
                  <div data-testid="choice-options-editor" className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="text-[10px] font-bold text-slate-500">
                        选择题选项（独立编辑 · 当前 {optionLines.length} 项）
                      </label>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          data-testid="resplit-options-btn"
                          disabled={busy !== null}
                          onClick={async () => {
                            setBusy('resplit');
                            setBanner(null);
                            try {
                              await syncItemNow(draft.id, { force: true, saveMode: 'manual' });
                              const res = await questionImportApi.resplitOptions(draft.id);
                              acceptServerItemOverwrite(res.item.id, res.item);
                              setBanner({
                                type: 'ok',
                                text: res.changed
                                  ? `已智能重拆选项（${res.notes.join('；')}）。`
                                  : res.notes[0] || '当前选项已是规范独立结构。',
                              });
                              await loadDetail(true);
                            } catch (err) {
                              setBanner({ type: 'err', text: `重拆选项失败：${(err as Error).message}` });
                            } finally {
                              setBusy(null);
                            }
                          }}
                          className="inline-flex items-center gap-1 rounded border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-bold text-indigo-700 hover:bg-indigo-100 disabled:opacity-40"
                        >
                          <Scissors className="h-3 w-3" /> 智能重拆选项
                        </button>
                        <button
                          type="button"
                          onClick={addOptionRow}
                          className="inline-flex items-center gap-0.5 rounded border border-slate-200 bg-white px-2 py-0.5 text-[10px] font-bold text-slate-700 hover:bg-slate-50"
                        >
                          <Plus className="h-3 w-3" /> 添加选项
                        </button>
                        <button
                          type="button"
                          onClick={() => setRawOptionsMode((v) => !v)}
                          className="rounded border border-slate-200 bg-white px-2 py-0.5 text-[10px] font-semibold text-slate-500 hover:bg-slate-50"
                        >
                          {rawOptionsMode ? '切回独立行' : '纯文本编辑'}
                        </button>
                      </div>
                    </div>

                    {rawOptionsMode ? (
                      <textarea
                        rows={4}
                        data-testid="choice-options-textarea"
                        value={optionsText}
                        onChange={(e) => {
                          updateItemOptionsText(draft.id, e.target.value);
                        }}
                        className="w-full rounded-xl border border-slate-200 p-2 font-mono text-xs"
                      />
                    ) : (
                      <div className="space-y-1.5">
                        {optionLines.length === 0 ? (
                          <div className="rounded-xl border border-dashed border-amber-300 bg-amber-50/50 px-3 py-2 text-[11px] text-amber-800 flex items-center justify-between">
                            <span>尚未提取到独立选项，可点击「智能重拆选项」或「添加选项」。</span>
                          </div>
                        ) : (
                          optionLines.map((line, idx) => {
                            const labelM = line.match(/^([A-Ha-h])\s*[.．。、:：\)]\s*([\s\S]*)$/);
                            const badgeLetter = labelM ? labelM[1].toUpperCase() : String.fromCharCode(65 + Math.min(7, idx));
                            const bodyVal = labelM ? labelM[2] : line;
                            return (
                              <div
                                key={`${draft.id}-opt-${idx}`}
                                data-testid={`choice-option-row-${idx}`}
                                className="flex items-center gap-1.5"
                              >
                                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-indigo-200 bg-indigo-50 text-xs font-extrabold text-indigo-700">
                                  {badgeLetter}
                                </span>
                                <input
                                  type="text"
                                  data-testid={`choice-option-input-${idx}`}
                                  value={bodyVal}
                                  onChange={(e) => updateOptionRow(idx, `${badgeLetter}. ${e.target.value}`)}
                                  placeholder={`输入选项 ${badgeLetter} 内容`}
                                  className="flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs focus:border-indigo-400 focus:outline-none"
                                />
                                <button
                                  type="button"
                                  onClick={() => removeOptionRow(idx)}
                                  title="删除该选项"
                                  className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Sub-questions editor (for material_analysis or multi-part questions) */}
              {(draft.type === 'material_analysis' || draft.subQuestions.length > 0) && (
                <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-2.5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-bold text-slate-600">小问结构（{draft.subQuestions.length} 问）</span>
                    <button
                      type="button"
                      onClick={() =>
                        updateDraftLocal((prev) => ({
                          ...prev,
                          subQuestions: [
                            ...prev.subQuestions,
                            { label: `(${prev.subQuestions.length + 1})`, prompt: '', score: undefined, answer: '' },
                          ],
                        }))
                      }
                      className="rounded border border-indigo-200 bg-white px-2 py-0.5 text-[10px] font-bold text-indigo-700"
                    >
                      + 添加小问
                    </button>
                  </div>
                  {draft.subQuestions.map((sq, idx) => (
                    <div key={idx} className="grid grid-cols-12 gap-1.5 items-start rounded-lg border border-slate-200 bg-white p-2">
                      <input
                        type="text"
                        value={sq.label}
                        onChange={(e) =>
                          updateDraftLocal((prev) => ({
                            ...prev,
                            subQuestions: prev.subQuestions.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)),
                          }))
                        }
                        className="col-span-2 rounded border border-slate-200 px-1.5 py-1 text-[11px]"
                        placeholder="(1)"
                      />
                      <input
                        type="text"
                        value={sq.prompt}
                        onChange={(e) =>
                          updateDraftLocal((prev) => ({
                            ...prev,
                            subQuestions: prev.subQuestions.map((x, i) => (i === idx ? { ...x, prompt: e.target.value } : x)),
                          }))
                        }
                        className="col-span-5 rounded border border-slate-200 px-1.5 py-1 text-[11px]"
                        placeholder="小问题干"
                      />
                      <input
                        type="text"
                        value={sq.answer || ''}
                        onChange={(e) =>
                          updateDraftLocal((prev) => ({
                            ...prev,
                            subQuestions: prev.subQuestions.map((x, i) => (i === idx ? { ...x, answer: e.target.value } : x)),
                          }))
                        }
                        className="col-span-3 rounded border border-slate-200 px-1.5 py-1 text-[11px]"
                        placeholder="小问参考答案"
                      />
                      <input
                        type="number"
                        value={sq.score ?? ''}
                        onChange={(e) =>
                          updateDraftLocal((prev) => ({
                            ...prev,
                            subQuestions: prev.subQuestions.map((x, i) =>
                              i === idx ? { ...x, score: e.target.value ? Number(e.target.value) : undefined } : x
                            ),
                          }))
                        }
                        className="col-span-1 rounded border border-slate-200 px-1 py-1 text-[11px]"
                        placeholder="分"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          updateDraftLocal((prev) => ({
                            ...prev,
                            subQuestions: prev.subQuestions.filter((_, i) => i !== idx),
                          }))
                        }
                        className="col-span-1 text-rose-500 hover:text-rose-700 pt-1 text-center"
                      >
                        <X className="h-3.5 w-3.5 mx-auto" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Answer + Answer Source Badge */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div className="sm:col-span-2">
                  <div className="flex items-center justify-between mb-0.5">
                    <label className="text-[10px] font-bold text-slate-500">标准答案</label>
                    <span
                      className={`rounded border px-1.5 py-0.2 text-[10px] font-bold ${
                        (ANSWER_SOURCE_LABELS[draft.answerSource] || ANSWER_SOURCE_LABELS.missing).cls
                      }`}
                    >
                      {(ANSWER_SOURCE_LABELS[draft.answerSource] || ANSWER_SOURCE_LABELS.missing).label}
                    </span>
                  </div>
                  <input
                    type="text"
                    data-testid="review-item-answer"
                    value={draft.answer}
                    onChange={(e) => updateDraftLocal((prev) => ({ ...prev, answer: e.target.value }))}
                    placeholder="填写标准答案（如 A / AC / 正确 / 详细推导结论）"
                    className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 font-semibold"
                  />
                </div>
                <div className="flex items-end gap-1.5">
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={handleAiComplete}
                    className="flex-1 inline-flex items-center justify-center gap-1 rounded-lg border border-violet-200 bg-violet-50 px-2 py-1.5 text-[11px] font-bold text-violet-700 hover:bg-violet-100 disabled:opacity-50"
                  >
                    {busy === 'ai-complete' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
                    AI补全
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={handleDualVerify}
                    className="flex-1 inline-flex items-center justify-center gap-1 rounded-lg border border-teal-200 bg-teal-50 px-2 py-1.5 text-[11px] font-bold text-teal-700 hover:bg-teal-100 disabled:opacity-50"
                  >
                    {busy === 'dual-verify' ? <Loader2 className="h-3 w-3 animate-spin" /> : <CheckCircle2 className="h-3 w-3" />}
                    双模复核
                  </button>
                </div>
              </div>

              {/* Explanation */}
              <div>
                <label className="block text-[10px] font-bold text-slate-500 mb-0.5">答案解析</label>
                <textarea
                  rows={3}
                  value={draft.explanation}
                  onChange={(e) => updateDraftLocal((prev) => ({ ...prev, explanation: e.target.value }))}
                  className="w-full rounded-xl border border-slate-200 p-2 leading-relaxed"
                />
              </div>

              {/* Scoring Rubric */}
              <div>
                <label className="block text-[10px] font-bold text-slate-500 mb-0.5">评分标准 / 采分点（每行一条，选填）</label>
                <textarea
                  rows={2}
                  value={rubricText}
                  onChange={(e) => {
                    updateItemRubricText(draft.id, e.target.value);
                  }}
                  placeholder="如：写出正确公式（2分）"
                  className="w-full rounded-xl border border-slate-200 p-2 font-mono text-xs"
                />
              </div>

              {/* Knowledge Point Associations */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-2.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-slate-700 inline-flex items-center gap-1">
                    <Layers className="h-3.5 w-3.5 text-indigo-600" /> 知识点关联（核心 / 辅助）
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {draft.recommendedKps.map((kp) => (
                    <span
                      key={kp.kpId}
                      className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-semibold ${
                        kp.confirmed
                          ? 'border-indigo-300 bg-indigo-50 text-indigo-800'
                          : 'border-slate-200 bg-white text-slate-500'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          updateDraftLocal((prev) => ({
                            ...prev,
                            recommendedKps: prev.recommendedKps.map((k) =>
                              k.kpId === kp.kpId ? { ...k, confirmed: !k.confirmed } : k
                            ),
                          }))
                        }
                        title={kp.reason}
                      >
                        {kp.confirmed ? '✓ ' : '+ '}
                        {kp.kpName} ({Math.round(kp.confidence * 100)}%)
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          updateDraftLocal((prev) => ({
                            ...prev,
                            recommendedKps: prev.recommendedKps.filter((k) => k.kpId !== kp.kpId),
                          }))
                        }
                        className="text-slate-400 hover:text-rose-600"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                  {draft.suggestedNewKps.map((sk) => (
                    <span key={sk} className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800">
                      建议新考点：{sk}
                      <button
                        type="button"
                        onClick={() =>
                          updateDraftLocal((prev) => ({
                            ...prev,
                            suggestedNewKps: prev.suggestedNewKps.filter((x) => x !== sk),
                          }))
                        }
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <select
                    value={newKpAddId}
                    onChange={(e) => {
                      const val = e.target.value;
                      setNewKpAddId('');
                      const found = courseKps.find((k) => k.id === val);
                      if (!found || draft.recommendedKps.some((k) => k.kpId === found.id)) return;
                      const nextKp: ImportRecommendedKp = {
                        kpId: found.id,
                        kpName: found.name,
                        chapterTitle: found.chapterTitle,
                        confidence: 1,
                        role: draft.recommendedKps.length === 0 ? 'core' : 'auxiliary',
                        reason: '人工手动关联',
                        confirmed: true,
                      };
                      updateDraftLocal((prev) => ({ ...prev, recommendedKps: [...prev.recommendedKps, nextKp] }));
                    }}
                    className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] max-w-[200px]"
                  >
                    <option value="">+ 手动关联已有知识点...</option>
                    {courseKps.map((k) => (
                      <option key={k.id} value={k.id}>{k.name}</option>
                    ))}
                  </select>
                  <div className="flex items-center gap-1">
                    <input
                      type="text"
                      value={suggestedKpInput}
                      onChange={(e) => setSuggestedKpInput(e.target.value)}
                      placeholder="无匹配？提议新知识点..."
                      className="w-36 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px]"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const clean = suggestedKpInput.trim();
                        if (!clean) return;
                        updateDraftLocal((prev) => ({
                          ...prev,
                          suggestedNewKps: Array.from(new Set([...prev.suggestedNewKps, clean])),
                        }));
                        setSuggestedKpInput('');
                      }}
                      className="rounded-lg border border-amber-300 bg-amber-50 px-2 py-1 text-[11px] font-bold text-amber-800"
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              </div>

              {/* Action Footer */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="save-draft-item-btn"
                    disabled={busy !== null}
                    onClick={handleSaveDraft}
                    className="inline-flex items-center gap-1 rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50"
                  >
                    {busy === 'save' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                    保存草稿
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={handleSplit}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-50"
                    title="拆分为两道题"
                  >
                    <Scissors className="h-3.5 w-3.5" /> 拆分
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null || currentIndex >= filteredItems.length - 1}
                    onClick={handleMergeNext}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                    title="与下一题合并（跨页合并）"
                  >
                    <Merge className="h-3.5 w-3.5" /> 合并下题
                  </button>
                  <button
                    type="button"
                    disabled={busy !== null || draft.status === 'published'}
                    onClick={handleDeleteItem}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-2 py-1.5 text-[11px] font-semibold text-rose-600 hover:bg-rose-50 disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> 删除
                  </button>
                </div>

                {isAdmin && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <input
                      type="text"
                      value={reviewNote}
                      onChange={(e) => setReviewNote(e.target.value)}
                      placeholder="审核备注（选填）"
                      className="w-36 rounded-lg border border-slate-200 px-2 py-1 text-[11px]"
                    />
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => handleAdminRejectOrRevise('needs_revision')}
                      className="rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[11px] font-bold text-amber-800"
                    >
                      退回修改
                    </button>
                    <button
                      type="button"
                      data-testid="admin-publish-one-btn"
                      disabled={busy !== null || draft.status === 'published'}
                      onClick={() => handleAdminPublish(true)}
                      className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      <Play className="h-3 w-3" /> {draft.status === 'published' ? '已入公共库' : '审核发布本题'}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
