import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Crop,
  Edit3,
  FileText,
  History,
  Image as ImageIcon,
  Link2,
  Loader2,
  MessageSquareWarning,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  QUESTION_TYPE_META,
  type ExpectedCountSource,
  type PastPaperAiReviewEstimate,
  type PastPaperAnomalyFilter,
  type PastPaperEdition,
  type PastPaperReviewStatus,
  type PastPaperReviewWorkbenchPayload,
  type PastPaperWorkbenchSlot,
  type QuestionScoreSource,
  type QuestionType,
} from '../../../shared/types';
import { RichContent } from '../../../components/RichContent';
import { QuestionMedia } from '../../../shared/components/QuestionMedia';
import { StructuredTableRenderer } from '../../../shared/components/StructuredTableRenderer';
import { examApi } from '../api';

export const REVIEW_STATUS_META: Record<
  PastPaperReviewStatus,
  { label: string; badgeClass: string }
> = {
  pending_review: { label: '待复核', badgeClass: 'bg-amber-50 text-amber-800 border-amber-200' },
  ai_prereviewed: { label: 'AI已预审', badgeClass: 'bg-violet-50 text-violet-800 border-violet-200' },
  in_review: { label: '人工复核中', badgeClass: 'bg-sky-50 text-sky-800 border-sky-200' },
  partially_verified: { label: '部分已核验', badgeClass: 'bg-teal-50 text-teal-800 border-teal-200' },
  human_verified: { label: '人工已核验', badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
};

export const PAPER_EDITION_META: Record<
  PastPaperEdition,
  { label: string; badgeClass: string }
> = {
  full_original: { label: '完整原卷', badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  partial_original: { label: '部分收录', badgeClass: 'bg-amber-50 text-amber-800 border-amber-200' },
  recall_edition: { label: '回忆版', badgeClass: 'bg-purple-50 text-purple-800 border-purple-200' },
  excerpt: { label: '节选版', badgeClass: 'bg-sky-50 text-sky-800 border-sky-200' },
  teacher_selected: { label: '老师选题', badgeClass: 'bg-indigo-50 text-indigo-800 border-indigo-200' },
};

const ANOMALY_TABS: Array<{ key: PastPaperAnomalyFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'suspected_missing', label: '疑似缺题' },
  { key: 'missing_image', label: '缺失配图' },
  { key: 'missing_answer', label: '缺失答案' },
  { key: 'score_unverified', label: '分值待核验' },
  { key: 'duplicate', label: '重复题目' },
  { key: 'number_anomaly', label: '题号异常' },
  { key: 'low_confidence', label: '低置信度' },
  { key: 'verified', label: '已确认' },
];

const SCORE_SOURCE_OPTIONS: Array<{ value: QuestionScoreSource; label: string }> = [
  { value: 'original_paper', label: '原卷标注' },
  { value: 'manual_confirmed', label: '人工确认' },
  { value: 'estimated_by_type', label: '系统估算' },
  { value: 'none', label: '暂无分值' },
];

const QUESTION_TYPES: QuestionType[] = [
  'single_choice',
  'multiple_choice',
  'true_false',
  'fill_blank',
  'short_answer',
  'calculation',
  'analysis',
  'programming',
  'code_reading',
  'code_fill',
  'modeling',
  'proof',
  'material_analysis',
];

interface PastPaperReviewWorkbenchProps {
  templateId: string;
  onClose: () => void;
  onUpdated: () => void;
}

export const PastPaperReviewWorkbench: React.FC<PastPaperReviewWorkbenchProps> = ({
  templateId,
  onClose,
  onUpdated,
}) => {
  const [data, setData] = useState<PastPaperReviewWorkbenchPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Left pane viewer state
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [pageIdx, setPageIdx] = useState(0);
  const [zoom, setZoom] = useState(100);
  const [rotation, setRotation] = useState(0);
  const [cropMode, setCropMode] = useState(false);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [dragRect, setDragRect] = useState<[number, number, number, number] | null>(null);
  const [extractingRegion, setExtractingRegion] = useState(false);
  const pageImgRef = useRef<HTMLImageElement | null>(null);

  // Right pane state
  const [rightTab, setRightTab] = useState<'slots' | 'feedbacks' | 'logs'>('slots');
  const [anomalyFilter, setAnomalyFilter] = useState<PastPaperAnomalyFilter>('all');
  const [selectedSlotKey, setSelectedSlotKey] = useState<string | null>(null);

  // Edition & meta controls
  const [paperEdition, setPaperEdition] = useState<PastPaperEdition>('full_original');
  const [expectedCountInput, setExpectedCountInput] = useState('');
  const [origTotalInput, setOrigTotalInput] = useState('');
  const [origDurationInput, setOrigDurationInput] = useState('');
  const [reviewStatusDraft, setReviewStatusDraft] = useState<PastPaperReviewStatus>('pending_review');
  const [reviewNoteDraft, setReviewNoteDraft] = useState('');

  // Missing-question / slot resolution modals & drawers
  const [resolveTarget, setResolveTarget] = useState<{
    mode: 'link_bank' | 'replace_bank' | 'manual_create' | 'confirm_skip' | 'edit_slot';
    slot: PastPaperWorkbenchSlot;
  } | null>(null);

  // Bank search state
  const [bankQuery, setBankQuery] = useState('');
  const [bankType, setBankType] = useState('all');
  const [bankResults, setBankResults] = useState<
    Array<{
      id: string;
      type: string;
      stem: string;
      answer: string;
      sourceBasis: string;
      sourceQuestionNo: string;
      needsImage: boolean;
      alreadyInPaper: boolean;
    }>
  >([]);
  const [searchingBank, setSearchingBank] = useState(false);

  // Manual create / AI-cropped question draft
  const [createDraft, setCreateDraft] = useState<{
    rawNumber: string;
    sectionTitle: string;
    score: string;
    type: QuestionType;
    stem: string;
    optionsText: string;
    answer: string;
    explanation: string;
    sourcePage: number | null;
    bbox: [number, number, number, number] | null;
  }>({
    rawNumber: '',
    sectionTitle: '',
    score: '',
    type: 'single_choice',
    stem: '',
    optionsText: 'A. \nB. \nC. \nD. ',
    answer: '',
    explanation: '',
    sourcePage: null,
    bbox: null,
  });

  // Skip confirmation draft
  const [skipReason, setSkipReason] = useState('原卷本身跳号（已核对原始试卷确认无此题）');
  const [skipStatus, setSkipStatus] = useState<'normal_skip' | 'unconfirmed'>('normal_skip');

  // Slot edit draft
  const [slotEditDraft, setSlotEditDraft] = useState<{
    rawNumber: string;
    sectionTitle: string;
    maxScore: string;
    scoreSource: QuestionScoreSource;
    itemReviewStatus: 'pending' | 'ai_checked' | 'verified' | 'flagged';
    reviewNote: string;
  }>({
    rawNumber: '',
    sectionTitle: '',
    maxScore: '',
    scoreSource: 'manual_confirmed',
    itemReviewStatus: 'verified',
    reviewNote: '',
  });

  // AI pre-review state
  const [aiPanelOpen, setAiPanelOpen] = useState(false);
  const [aiEstimate, setAiEstimate] = useState<PastPaperAiReviewEstimate | null>(null);
  const [loadingAiEstimate, setLoadingAiEstimate] = useState(false);
  const [runningAiReview, setRunningAiReview] = useState(false);

  const syncFromPayload = (payload: PastPaperReviewWorkbenchPayload) => {
    setData(payload);
    setPaperEdition(payload.template.paperEdition);
    setExpectedCountInput(
      payload.template.audit.expectedCount !== null ? String(payload.template.audit.expectedCount) : ''
    );
    setOrigTotalInput(
      payload.template.audit.originalTotalScore !== null ? String(payload.template.audit.originalTotalScore) : ''
    );
    setOrigDurationInput(
      payload.template.audit.originalDurationMinutes !== null
        ? String(payload.template.audit.originalDurationMinutes)
        : ''
    );
    setReviewStatusDraft(payload.template.reviewStatus);
    setReviewNoteDraft(payload.template.reviewNote || '');
    if (!selectedSlotKey && payload.slots[0]) {
      setSelectedSlotKey(payload.slots[0].slotKey);
    }
  };

  const loadWorkbench = async () => {
    setLoading(true);
    setNotice(null);
    try {
      const res = await examApi.getPastPaperReviewWorkbench(templateId);
      syncFromPayload(res);
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '加载原卷复核工作台失败' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadWorkbench();
  }, [templateId]);

  useEffect(() => {
    const previewUrl = data?.template.originalFile.previewUrl;
    if (!previewUrl) {
      setBlobUrl(null);
      return;
    }
    let active = true;
    let url: string | null = null;
    fetch(previewUrl, { credentials: 'include' })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error('load failed'))))
      .then((blob) => {
        if (!active) return;
        url = URL.createObjectURL(blob);
        setBlobUrl(url);
      })
      .catch(() => {
        if (active) setBlobUrl(null);
      });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [data?.template.originalFile.previewUrl]);

  const selectedSlot = useMemo(
    () => data?.slots.find((s) => s.slotKey === selectedSlotKey) || null,
    [data, selectedSlotKey]
  );

  const filteredSlots = useMemo(() => {
    if (!data) return [];
    if (anomalyFilter === 'all') return data.slots;
    return data.slots.filter((s) => s.anomalies.includes(anomalyFilter));
  }, [data, anomalyFilter]);

  const handleSelectSlot = (slot: PastPaperWorkbenchSlot) => {
    setSelectedSlotKey(slot.slotKey);
    if (slot.sourcePage && data?.pageImages.length) {
      const idx = data.pageImages.findIndex((p) => p.pageNumber === slot.sourcePage);
      if (idx >= 0) setPageIdx(idx);
    }
  };

  const handleSaveEditionMeta = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const nextExpected = expectedCountInput.trim() ? Number(expectedCountInput) : null;
      const expectedCountSource: ExpectedCountSource = nextExpected ? 'manual_confirmed' : 'unknown';
      const updated = await examApi.updatePastPaperEdition(templateId, {
        paperEdition,
        expectedQuestionCount: nextExpected,
        expectedCountSource,
        originalTotalScore: origTotalInput.trim() ? Number(origTotalInput) : null,
        originalDurationMinutes: origDurationInput.trim() ? Number(origDurationInput) : null,
      });
      syncFromPayload(updated);
      onUpdated();
      setNotice({ type: 'ok', text: '已保存原卷版本、人工确认总题数与元信息（重扫不会覆盖人工确认值）。' });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '保存失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveReviewStatus = async (statusOverride?: PastPaperReviewStatus) => {
    setBusy(true);
    setNotice(null);
    try {
      const targetStatus = statusOverride || reviewStatusDraft;
      const updated = await examApi.updatePastPaperReviewStatus(templateId, {
        reviewStatus: targetStatus,
        note: reviewNoteDraft.trim() || undefined,
      });
      syncFromPayload(updated);
      onUpdated();
      setNotice({
        type: 'ok',
        text: `已更新审核状态为「${REVIEW_STATUS_META[targetStatus].label}」并写入审核日志。`,
      });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '更新审核状态失败' });
    } finally {
      setBusy(false);
    }
  };

  const runBankSearch = async (q = bankQuery, type = bankType) => {
    setSearchingBank(true);
    try {
      const res = await examApi.searchPastPaperBank(templateId, { q, type, limit: 25 });
      setBankResults(res.items || []);
    } catch {
      setBankResults([]);
    } finally {
      setSearchingBank(false);
    }
  };

  const openResolveModal = (
    mode: 'link_bank' | 'replace_bank' | 'manual_create' | 'confirm_skip' | 'edit_slot',
    slot: PastPaperWorkbenchSlot
  ) => {
    setSelectedSlotKey(slot.slotKey);
    setResolveTarget({ mode, slot });
    if (mode === 'link_bank' || mode === 'replace_bank') {
      const seedQ = slot.rawNumber ? `第${slot.rawNumber}题` : '';
      setBankQuery(seedQ);
      setBankType('all');
      void runBankSearch(seedQ, 'all');
    } else if (mode === 'manual_create') {
      setCreateDraft({
        rawNumber: slot.rawNumber || '',
        sectionTitle: slot.sectionTitle || '',
        score: slot.maxScore > 0 ? String(slot.maxScore) : '',
        type: 'single_choice',
        stem: '',
        optionsText: 'A. \nB. \nC. \nD. ',
        answer: '',
        explanation: '',
        sourcePage: slot.sourcePage ?? (data?.pageImages[pageIdx]?.pageNumber || null),
        bbox: slot.bbox ?? null,
      });
    } else if (mode === 'confirm_skip') {
      setSkipReason('原卷本身跳号（已核对原始试卷确认无此题）');
      setSkipStatus('normal_skip');
    } else if (mode === 'edit_slot') {
      setSlotEditDraft({
        rawNumber: slot.rawNumber,
        sectionTitle: slot.sectionTitle,
        maxScore: slot.scoreSource === 'none' ? '' : String(slot.maxScore),
        scoreSource: slot.scoreSource,
        itemReviewStatus: slot.itemReviewStatus,
        reviewNote: slot.reviewNote || '',
      });
    }
  };

  const handleLinkBankQuestion = async (questionId: string) => {
    if (!resolveTarget) return;
    setBusy(true);
    setNotice(null);
    try {
      const isReplace = resolveTarget.mode === 'replace_bank' || resolveTarget.slot.kind === 'missing_slot';
      const updated = await examApi.linkPastPaperSlotQuestion(templateId, {
        questionId,
        replaceOrder: isReplace ? resolveTarget.slot.order : undefined,
        insertAtOrder: !isReplace ? resolveTarget.slot.order : undefined,
        rawNumber: resolveTarget.slot.rawNumber,
        sectionTitle: resolveTarget.slot.sectionTitle,
        score: resolveTarget.slot.maxScore > 0 ? resolveTarget.slot.maxScore : undefined,
      });
      syncFromPayload(updated);
      onUpdated();
      setResolveTarget(null);
      setNotice({ type: 'ok', text: `已将公共题库题目关联至第 ${resolveTarget.slot.rawNumber} 题位置并刷新完整度。` });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '关联题目失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitManualCreate = async () => {
    if (!resolveTarget) return;
    setBusy(true);
    setNotice(null);
    try {
      const opts =
        createDraft.type === 'single_choice' || createDraft.type === 'multiple_choice'
          ? createDraft.optionsText
              .split('\n')
              .map((l) => l.trim())
              .filter(Boolean)
          : [];
      const updated = await examApi.createPastPaperSlotQuestion(templateId, {
        replaceOrder: resolveTarget.slot.kind === 'missing_slot' ? resolveTarget.slot.order : undefined,
        insertAtOrder: resolveTarget.slot.kind !== 'missing_slot' ? resolveTarget.slot.order : undefined,
        rawNumber: createDraft.rawNumber.trim() || resolveTarget.slot.rawNumber,
        sectionTitle: createDraft.sectionTitle.trim(),
        score: createDraft.score.trim() ? Number(createDraft.score) : null,
        scoreSource: createDraft.score.trim() ? 'manual_confirmed' : 'estimated_by_type',
        type: createDraft.type,
        stem: createDraft.stem.trim(),
        options: opts,
        answer: createDraft.answer.trim(),
        explanation: createDraft.explanation.trim(),
        sourcePage: createDraft.sourcePage,
        bbox: createDraft.bbox,
      });
      syncFromPayload(updated);
      onUpdated();
      setResolveTarget(null);
      setNotice({ type: 'ok', text: `已补录第 ${createDraft.rawNumber || resolveTarget.slot.rawNumber} 题并精确插入原卷对应位置。` });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '补录题目失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmSkip = async () => {
    if (!resolveTarget) return;
    setBusy(true);
    setNotice(null);
    try {
      const updated = await examApi.confirmPastPaperSkip(templateId, {
        rawNumber: resolveTarget.slot.rawNumber,
        sectionTitle: resolveTarget.slot.sectionTitle,
        reason: skipReason.trim() || '原卷本身跳号',
        status: skipStatus,
      });
      syncFromPayload(updated);
      onUpdated();
      setResolveTarget(null);
      setNotice({
        type: 'ok',
        text: `已保存题号「${resolveTarget.slot.rawNumber}」的${skipStatus === 'normal_skip' ? '正常跳号确认' : '暂无法确认标记'}，后续重扫将保留该人工决策。`,
      });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '确认跳号失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveConfirmedSkip = async (rawNumber: string, sectionTitle: string) => {
    setBusy(true);
    try {
      const updated = await examApi.confirmPastPaperSkip(templateId, {
        rawNumber,
        sectionTitle,
        remove: true,
      });
      syncFromPayload(updated);
      onUpdated();
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '撤销失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSlotEdit = async () => {
    if (!resolveTarget) return;
    setBusy(true);
    setNotice(null);
    try {
      const updated = await examApi.patchPastPaperSlot(templateId, {
        order: resolveTarget.slot.order,
        rawNumber: slotEditDraft.rawNumber.trim(),
        sectionTitle: slotEditDraft.sectionTitle.trim(),
        maxScore: slotEditDraft.scoreSource === 'none' ? null : slotEditDraft.maxScore.trim() ? Number(slotEditDraft.maxScore) : null,
        scoreSource: slotEditDraft.scoreSource,
        itemReviewStatus: slotEditDraft.itemReviewStatus,
        reviewNote: slotEditDraft.reviewNote.trim(),
      });
      syncFromPayload(updated);
      onUpdated();
      setResolveTarget(null);
      setNotice({ type: 'ok', text: `已更新第 ${slotEditDraft.rawNumber} 题属性并重新计算总分。` });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '保存题位修改失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleQuickVerifySlot = async (slot: PastPaperWorkbenchSlot) => {
    setBusy(true);
    try {
      const updated = await examApi.patchPastPaperSlot(templateId, {
        order: slot.order,
        itemReviewStatus: slot.itemReviewStatus === 'verified' ? 'pending' : 'verified',
      });
      syncFromPayload(updated);
      onUpdated();
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '操作失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveDuplicateSlot = async (slot: PastPaperWorkbenchSlot) => {
    if (!confirm(`确定移除第 ${slot.order} 位（题号 ${slot.rawNumber}）的重复/无效引用？（不会删除公共题库原题）`)) return;
    setBusy(true);
    try {
      const updated = await examApi.patchPastPaperSlot(templateId, { order: slot.order, remove: true });
      syncFromPayload(updated);
      onUpdated();
      setNotice({ type: 'ok', text: `已移除重复引用并重新计算分值。` });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '移除失败' });
    } finally {
      setBusy(false);
    }
  };

  // Interactive Bbox Drag-Select + Crop + Gemini Multimodal Extract
  const handleImageMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!cropMode) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    setDragStart({ x, y });
    setDragRect([x, y, 0, 0]);
  };

  const handleImageMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!cropMode || !dragStart) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const curX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const curY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const x = Math.min(dragStart.x, curX);
    const y = Math.min(dragStart.y, curY);
    const w = Math.abs(curX - dragStart.x);
    const h = Math.abs(curY - dragStart.y);
    setDragRect([x, y, w, h]);
  };

  const handleImageMouseUp = () => {
    if (!cropMode) return;
    setDragStart(null);
  };

  const handleExtractCroppedRegion = async () => {
    if (!dragRect || dragRect[2] < 0.02 || dragRect[3] < 0.02 || !pageImgRef.current) {
      setNotice({ type: 'err', text: '请先在左侧原卷图片上拖动框选一道题目区域' });
      return;
    }
    setExtractingRegion(true);
    setNotice(null);
    try {
      const img = pageImgRef.current;
      const sx = Math.round(dragRect[0] * img.naturalWidth);
      const sy = Math.round(dragRect[1] * img.naturalHeight);
      const sw = Math.max(24, Math.round(dragRect[2] * img.naturalWidth));
      const sh = Math.max(24, Math.round(dragRect[3] * img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 初始化失败');
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
      const base64 = canvas.toDataURL('image/png');

      const targetSlot = selectedSlot || data?.slots.find((s) => s.kind === 'suspected_gap') || data?.slots[0];
      const extracted = await examApi.extractPastPaperRegion(templateId, {
        imageBase64: base64,
        mimeType: 'image/png',
        rawNumber: targetSlot?.rawNumber,
        sectionTitle: targetSlot?.sectionTitle,
        sourcePage: data?.pageImages[pageIdx]?.pageNumber || 1,
        bbox: dragRect,
      });

      setCreateDraft({
        rawNumber: extracted.rawNumber || targetSlot?.rawNumber || '',
        sectionTitle: extracted.sectionTitle || targetSlot?.sectionTitle || '',
        score: extracted.score ? String(extracted.score) : '',
        type: extracted.type,
        stem: extracted.stem,
        optionsText: extracted.options.join('\n'),
        answer: extracted.answer,
        explanation: extracted.explanation,
        sourcePage: data?.pageImages[pageIdx]?.pageNumber || 1,
        bbox: dragRect,
      });
      if (targetSlot) {
        setResolveTarget({ mode: 'manual_create', slot: targetSlot });
      }
      setCropMode(false);
      setNotice({ type: 'ok', text: `视觉模型（${extracted.modelUsed}）已识别框选区域，请核对后点击「保存并插入原卷」。` });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '框选识别失败' });
    } finally {
      setExtractingRegion(false);
    }
  };

  // AI Pre-Review controls (Admin-triggered ONLY)
  const handleOpenAiReviewPanel = async () => {
    setAiPanelOpen(true);
    setLoadingAiEstimate(true);
    try {
      const est = await examApi.estimatePastPaperAiReview(templateId);
      setAiEstimate(est);
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '获取 AI 预审预估失败' });
    } finally {
      setLoadingAiEstimate(false);
    }
  };

  const handleStartOrResumeAiReview = async (resumeJobId?: string) => {
    setRunningAiReview(true);
    setNotice(null);
    try {
      await examApi.startPastPaperAiReview(templateId, resumeJobId);
      await loadWorkbench();
      onUpdated();
      setNotice({ type: 'ok', text: 'AI 原卷预审已完成，请在下方审阅建议并选择性采纳。' });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || 'AI 原卷预审失败' });
    } finally {
      setRunningAiReview(false);
    }
  };

  const handleApplyAiFindings = async (jobId: string, findingIds?: string[]) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await examApi.applyPastPaperAiReviewFindings(jobId, {
        findingIds,
        minConfidence: findingIds ? undefined : 0.85,
      });
      await loadWorkbench();
      onUpdated();
      setNotice({ type: 'ok', text: `已应用 ${res.appliedCount} 条 AI 预审建议并更新完整度。` });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '应用建议失败' });
    } finally {
      setBusy(false);
    }
  };

  const handleResolveFeedback = async (feedbackId: string, status: 'resolved' | 'dismissed') => {
    setBusy(true);
    try {
      await examApi.resolvePastPaperFeedback(feedbackId, {
        status,
        resolvedNote: status === 'resolved' ? '已在原卷复核工作台核实处理' : '核对原卷无误，已关闭',
      });
      await loadWorkbench();
      onUpdated();
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message || '处理反馈失败' });
    } finally {
      setBusy(false);
    }
  };

  const tpl = data?.template;
  const origFile = tpl?.originalFile;
  const currentPage = data?.pageImages[pageIdx] || null;

  return (
    <div
      data-testid="past-paper-review-workbench"
      className="fixed inset-0 z-50 flex flex-col bg-slate-950/70 backdrop-blur-xs p-2 sm:p-4"
    >
      <div className="flex-1 min-h-0 flex flex-col rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
        {/* Top Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-900 px-4 py-3 text-white shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <ShieldCheck className="h-4 w-4 text-emerald-400 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-bold truncate">
                超管原卷复核工作台 · {tpl?.title || '加载中...'}
              </div>
              {tpl && (
                <div className="text-[11px] text-slate-300 flex flex-wrap items-center gap-2">
                  <span>{tpl.audit.questionCompleteness.label}</span>
                  <span>·</span>
                  <span>当前审核：{REVIEW_STATUS_META[tpl.reviewStatus].label}</span>
                  {tpl.reviewStatus === 'human_verified' && tpl.audit.isPartialPaper && (
                    <span className="rounded bg-emerald-500/20 px-1.5 py-0.2 text-emerald-200 font-semibold">
                      已核验 · 部分收录
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="workbench-ai-prereview-btn"
              onClick={() => void handleOpenAiReviewPanel()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-500"
            >
              <Sparkles className="h-3.5 w-3.5" /> AI 复核原卷
            </button>
            <button
              type="button"
              onClick={() => void loadWorkbench()}
              className="inline-flex items-center gap-1 rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
            >
              <RefreshCw className="h-3.5 w-3.5" /> 刷新
            </button>
            <button
              type="button"
              data-testid="workbench-close-btn"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-300 hover:bg-slate-800 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {notice && (
          <div
            className={`px-4 py-2 text-xs flex items-center justify-between gap-2 shrink-0 border-b ${
              notice.type === 'ok'
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : 'bg-rose-50 text-rose-800 border-rose-200'
            }`}
          >
            <span>{notice.text}</span>
            <button type="button" onClick={() => setNotice(null)} className="font-semibold underline">
              关闭
            </button>
          </div>
        )}

        {loading || !data || !tpl ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-sm text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin text-indigo-600" /> 正在加载原卷复核数据...
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col md:flex-row divide-y md:divide-y-0 md:divide-x divide-slate-200">
            {/* LEFT PANE: Original Paper Viewer + Rotate + Zoom + Bbox Crop */}
            <div className="md:w-[44%] flex flex-col min-h-[280px] bg-slate-100">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-3 py-2 text-xs">
                <div className="flex items-center gap-1.5 min-w-0">
                  <FileText className="h-3.5 w-3.5 text-indigo-600 shrink-0" />
                  <span className="font-semibold text-slate-800 truncate max-w-[180px]">
                    {origFile?.fileName || '未关联原卷文件'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {data.pageImages.length > 1 && (
                    <>
                      <button
                        type="button"
                        disabled={pageIdx <= 0}
                        onClick={() => setPageIdx((i) => Math.max(0, i - 1))}
                        className="rounded border border-slate-200 p-1 text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                        title="上一页"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                      </button>
                      <span className="font-mono text-[11px] px-1 text-slate-600">
                        {pageIdx + 1}/{data.pageImages.length}
                      </span>
                      <button
                        type="button"
                        disabled={pageIdx >= data.pageImages.length - 1}
                        onClick={() => setPageIdx((i) => Math.min(data.pageImages.length - 1, i + 1))}
                        className="rounded border border-slate-200 p-1 text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                        title="下一页"
                      >
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => setZoom((z) => Math.max(60, z - 20))}
                    className="rounded border border-slate-200 p-1 text-slate-600 hover:bg-slate-50"
                    title="缩小"
                  >
                    <ZoomOut className="h-3.5 w-3.5" />
                  </button>
                  <span className="font-mono text-[11px] w-9 text-center text-slate-600">{zoom}%</span>
                  <button
                    type="button"
                    onClick={() => setZoom((z) => Math.min(220, z + 20))}
                    className="rounded border border-slate-200 p-1 text-slate-600 hover:bg-slate-50"
                    title="放大"
                  >
                    <ZoomIn className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    data-testid="workbench-rotate-btn"
                    onClick={() => setRotation((r) => (r + 90) % 360)}
                    className="inline-flex items-center gap-0.5 rounded border border-slate-200 px-1.5 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                    title="顺时针旋转 90°"
                  >
                    <RotateCw className="h-3.5 w-3.5" />
                    {rotation > 0 ? `${rotation}°` : ''}
                  </button>
                  {currentPage && (
                    <button
                      type="button"
                      data-testid="workbench-crop-toggle-btn"
                      onClick={() => {
                        setCropMode((v) => !v);
                        setDragRect(null);
                      }}
                      className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-semibold border ${
                        cropMode
                          ? 'bg-indigo-600 text-white border-indigo-600'
                          : 'bg-white text-indigo-700 border-indigo-200 hover:bg-indigo-50'
                      }`}
                    >
                      <Crop className="h-3 w-3" /> {cropMode ? '退出框选' : '框选识题'}
                    </button>
                  )}
                </div>
              </div>

              {selectedSlot && (
                <div className="bg-indigo-50/80 border-b border-indigo-100 px-3 py-1.5 text-[11px] text-indigo-900 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    当前定位：<strong>{selectedSlot.sectionTitle ? `${selectedSlot.sectionTitle} · ` : ''}第 {selectedSlot.rawNumber} 题</strong>
                    {selectedSlot.originalScore ? ` · 原卷 ${selectedSlot.originalScore} 分` : selectedSlot.maxScore > 0 ? ` · ${selectedSlot.maxScore} 分` : ''}
                  </span>
                  {cropMode && dragRect && dragRect[2] > 0.02 && (
                    <button
                      type="button"
                      disabled={extractingRegion}
                      onClick={() => void handleExtractCroppedRegion()}
                      className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {extractingRegion ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
                      识别框选区域
                    </button>
                  )}
                </div>
              )}

              <div className="flex-1 overflow-auto p-3 flex items-center justify-center">
                {currentPage ? (
                  <div
                    className={`relative inline-block select-none bg-white rounded-lg shadow-xs border border-slate-200 ${
                      cropMode ? 'cursor-crosshair' : ''
                    }`}
                    style={{
                      width: `${zoom}%`,
                      transform: rotation ? `rotate(${rotation}deg)` : undefined,
                      transformOrigin: 'center center',
                    }}
                    onMouseDown={handleImageMouseDown}
                    onMouseMove={handleImageMouseMove}
                    onMouseUp={handleImageMouseUp}
                  >
                    <img
                      ref={pageImgRef}
                      src={currentPage.url}
                      alt={`原卷第 ${currentPage.pageNumber} 页`}
                      className="w-full h-auto block rounded-lg pointer-events-none"
                      crossOrigin="anonymous"
                    />
                    {/* Highlight selected question bbox */}
                    {selectedSlot?.bbox && selectedSlot.sourcePage === currentPage.pageNumber && (
                      <div
                        className="absolute border-2 border-indigo-500 bg-indigo-500/15 pointer-events-none rounded"
                        style={{
                          left: `${selectedSlot.bbox[0] * 100}%`,
                          top: `${selectedSlot.bbox[1] * 100}%`,
                          width: `${selectedSlot.bbox[2] * 100}%`,
                          height: `${selectedSlot.bbox[3] * 100}%`,
                        }}
                      >
                        <span className="absolute -top-5 left-0 rounded bg-indigo-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
                          第 {selectedSlot.rawNumber} 题
                        </span>
                      </div>
                    )}
                    {/* Active crop drag rectangle */}
                    {cropMode && dragRect && (
                      <div
                        className="absolute border-2 border-dashed border-rose-500 bg-rose-500/15 pointer-events-none"
                        style={{
                          left: `${dragRect[0] * 100}%`,
                          top: `${dragRect[1] * 100}%`,
                          width: `${dragRect[2] * 100}%`,
                          height: `${dragRect[3] * 100}%`,
                        }}
                      />
                    )}
                  </div>
                ) : origFile?.fileType === 'pdf' && blobUrl ? (
                  <div
                    className="w-full h-full min-h-[420px]"
                    style={{
                      transform: rotation ? `rotate(${rotation}deg)` : undefined,
                      transformOrigin: 'center center',
                    }}
                  >
                    <iframe
                      src={`${blobUrl}#zoom=${zoom}`}
                      title={origFile.fileName}
                      className="w-full h-full min-h-[420px] rounded-xl border border-slate-200 bg-white"
                    />
                  </div>
                ) : (
                  <div className="max-w-sm rounded-2xl border border-dashed border-slate-300 bg-white p-6 text-center space-y-2">
                    <ImageIcon className="h-7 w-7 text-slate-300 mx-auto" />
                    <div className="text-xs font-bold text-slate-700">当前原卷未关联原始扫描页</div>
                    <p className="text-[11px] text-slate-500">
                      仍可在右侧完成逐题复核、公共题库关联、手动补题、正常跳号确认及审核状态更新。
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* RIGHT PANE: Edition, 4D Completeness, Review Lifecycle, Anomaly Filters & Actionable Slots */}
            <div className="md:w-[56%] flex flex-col min-h-0 bg-slate-50/70">
              {/* Top Control Strip: Edition + Expected Count + Independent Review Status */}
              <div className="border-b border-slate-200 bg-white p-3.5 space-y-3 shrink-0">
                {/* 4-Dimension Completeness Cards */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                  {[
                    { title: '题目完整度', dim: tpl.audit.questionCompleteness },
                    { title: '答案完整度', dim: tpl.audit.answerCompleteness },
                    { title: '配图完整度', dim: tpl.audit.imageCompleteness },
                    { title: '分值完整度', dim: tpl.audit.scoreCompleteness },
                  ].map((item) => (
                    <div key={item.title} className="rounded-xl border border-slate-200 bg-slate-50/80 px-2.5 py-2">
                      <div className="text-[10px] text-slate-500 font-medium">{item.title}</div>
                      <div className="text-xs font-extrabold text-slate-900 mt-0.5">
                        {item.dim.percent !== null ? `${item.dim.percent}%` : '待确认'}
                      </div>
                      <div className="text-[10px] text-slate-500 truncate">{item.dim.label}</div>
                    </div>
                  ))}
                </div>

                {/* Edition & Confirmed Metadata Controls */}
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 items-end text-xs">
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">原卷版本属性</label>
                    <select
                      data-testid="workbench-edition-select"
                      value={paperEdition}
                      onChange={(e) => setPaperEdition(e.target.value as PastPaperEdition)}
                      className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs"
                    >
                      <option value="full_original">完整原卷</option>
                      <option value="partial_original">部分收录 / 残缺版</option>
                      <option value="recall_edition">回忆版</option>
                      <option value="excerpt">节选版</option>
                      <option value="teacher_selected">老师选题</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">人工确认总题数</label>
                    <input
                      data-testid="workbench-expected-count-input"
                      type="number"
                      min={1}
                      value={expectedCountInput}
                      onChange={(e) => setExpectedCountInput(e.target.value)}
                      placeholder="未知留空"
                      className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">原卷满分</label>
                    <input
                      type="number"
                      min={1}
                      value={origTotalInput}
                      onChange={(e) => setOrigTotalInput(e.target.value)}
                      placeholder="待核验"
                      className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-semibold text-slate-500 mb-0.5">原卷时长(分)</label>
                    <input
                      type="number"
                      min={10}
                      value={origDurationInput}
                      onChange={(e) => setOrigDurationInput(e.target.value)}
                      placeholder="未标注"
                      className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs"
                    />
                  </div>
                  <button
                    type="button"
                    data-testid="workbench-save-edition-btn"
                    disabled={busy}
                    onClick={() => void handleSaveEditionMeta()}
                    className="inline-flex items-center justify-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                  >
                    <Save className="h-3.5 w-3.5" /> 保存属性
                  </button>
                </div>

                {/* Independent Review Status Transition Bar */}
                <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-100">
                  <span className="text-[11px] font-bold text-slate-600">审核状态：</span>
                  <select
                    data-testid="workbench-review-status-select"
                    value={reviewStatusDraft}
                    onChange={(e) => setReviewStatusDraft(e.target.value as PastPaperReviewStatus)}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold"
                  >
                    <option value="pending_review">待复核</option>
                    <option value="ai_prereviewed">AI已预审</option>
                    <option value="in_review">人工复核中</option>
                    <option value="partially_verified">部分已核验</option>
                    <option value="human_verified">
                      {tpl.audit.isPartialPaper ? '人工已核验（显示：已核验 · 部分收录）' : '人工已核验'}
                    </option>
                  </select>
                  <input
                    type="text"
                    value={reviewNoteDraft}
                    onChange={(e) => setReviewNoteDraft(e.target.value)}
                    placeholder="复核备注（可选，写入审计日志）"
                    className="flex-1 min-w-[140px] rounded-lg border border-slate-200 px-2.5 py-1 text-xs"
                  />
                  <button
                    type="button"
                    data-testid="workbench-save-review-status-btn"
                    disabled={busy}
                    onClick={() => void handleSaveReviewStatus()}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" /> 确认状态
                  </button>
                </div>

                {/* Confirmed Normal Skips Summary Pills */}
                {tpl.audit.confirmedNormalSkips.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="text-slate-500 font-semibold">已确认正常跳号：</span>
                    {tpl.audit.confirmedNormalSkips.map((sk) => (
                      <span
                        key={`${sk.sectionTitle}:${sk.rawNumber}`}
                        className="inline-flex items-center gap-1 rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-emerald-800"
                        title={sk.reason}
                      >
                        {sk.sectionTitle ? `${sk.sectionTitle} ` : ''}#{sk.rawNumber}
                        {sk.status === 'unconfirmed' ? '(暂无法确认)' : '(正常跳号)'}
                        <button
                          type="button"
                          onClick={() => void handleRemoveConfirmedSkip(sk.rawNumber, sk.sectionTitle)}
                          className="text-emerald-600 hover:text-rose-600"
                          title="撤销确认"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* AI Pre-Review Collapsible Drawer */}
              {aiPanelOpen && (
                <div className="border-b border-violet-200 bg-violet-50/70 p-3.5 space-y-2.5 text-xs shrink-0">
                  <div className="flex items-center justify-between">
                    <div className="font-bold text-violet-900 flex items-center gap-1.5">
                      <Bot className="h-4 w-4 text-violet-600" /> AI 自动预审原卷（费用透明 · 按需触发）
                    </div>
                    <button type="button" onClick={() => setAiPanelOpen(false)} className="text-violet-600 hover:text-violet-900">
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  {loadingAiEstimate ? (
                    <div className="text-violet-700 flex items-center gap-1.5">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在估算页数与 Token 费用...
                    </div>
                  ) : aiEstimate && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white border border-violet-200 px-3 py-2">
                      <div className="space-y-0.5">
                        <div className="text-slate-800 font-semibold">
                          模型：{aiEstimate.modelName} · 共 {aiEstimate.totalPages} 页（复用文本缓存 {aiEstimate.cachedOcrPages} 页，需视觉识图 {aiEstimate.visionPagesNeeded} 页）
                        </div>
                        <div className="text-[11px] text-slate-500">
                          预估约 {aiEstimate.estimatedTokens} Tokens
                          {aiEstimate.estimatedCost !== null ? `（约 ${aiEstimate.estimatedCost} ${aiEstimate.currency}）` : ''}
                          · {aiEstimate.reason}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {data.latestAiJob?.status === 'paused' && (
                          <button
                            type="button"
                            disabled={runningAiReview}
                            onClick={() => void handleStartOrResumeAiReview(data.latestAiJob!.id)}
                            className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
                          >
                            <Play className="h-3.5 w-3.5" /> 继续预审
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={runningAiReview}
                          onClick={() => void handleStartOrResumeAiReview()}
                          className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-700 disabled:opacity-50"
                        >
                          {runningAiReview ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                          {runningAiReview ? 'AI 预审中...' : '确认发起 AI 预审'}
                        </button>
                      </div>
                    </div>
                  )}

                  {data.latestAiJob && (
                    <div className="rounded-xl bg-white border border-violet-200 p-2.5 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-slate-800">
                          最近预审任务：{data.latestAiJob.status}（{data.latestAiJob.processedPages}/{data.latestAiJob.totalPages} 页 · {data.latestAiJob.findings.length} 条建议 · 实耗 {data.latestAiJob.actualTokens} Tokens）
                        </span>
                        <div className="flex items-center gap-1.5">
                          {data.latestAiJob.status === 'running' && (
                            <button
                              type="button"
                              onClick={() => void examApi.pausePastPaperAiReview(data.latestAiJob!.id).then(() => loadWorkbench())}
                              className="inline-flex items-center gap-1 rounded bg-slate-100 px-2 py-1 text-[11px] font-semibold text-slate-700"
                            >
                              <Pause className="h-3 w-3" /> 暂停
                            </button>
                          )}
                          {data.latestAiJob.findings.some((f) => !f.applied && f.confidence >= 0.85) && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleApplyAiFindings(data.latestAiJob!.id)}
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                            >
                              <Check className="h-3 w-3" /> 批量确认高置信度建议 (≥85%)
                            </button>
                          )}
                        </div>
                      </div>
                      {data.latestAiJob.findings.length > 0 && (
                        <div className="max-h-36 overflow-y-auto space-y-1.5">
                          {data.latestAiJob.findings.map((f) => (
                            <div
                              key={f.id}
                              className="flex items-center justify-between gap-2 rounded-lg border border-slate-100 bg-slate-50 px-2.5 py-1.5"
                            >
                              <div className="min-w-0">
                                <span className="font-bold text-indigo-700">#{f.rawNumber || '?'}</span>{' '}
                                <span className="text-slate-700">{f.summary}</span>{' '}
                                <span className="text-[10px] text-slate-400">({Math.round(f.confidence * 100)}%)</span>
                              </div>
                              {f.applied ? (
                                <span className="text-[10px] font-bold text-emerald-700 shrink-0">已采纳</span>
                              ) : (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleApplyAiFindings(data.latestAiJob!.id, [f.id])}
                                  className="rounded bg-indigo-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-indigo-700 shrink-0"
                                >
                                  采纳
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Right Sub-Tabs & Anomaly Filter Bar */}
              <div className="border-b border-slate-200 bg-white px-3.5 py-2 space-y-2 shrink-0">
                <div className="flex items-center gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() => setRightTab('slots')}
                    className={`rounded-lg px-2.5 py-1 font-bold ${
                      rightTab === 'slots' ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    逐题复核 ({data.slots.length})
                  </button>
                  <button
                    type="button"
                    data-testid="workbench-feedbacks-tab"
                    onClick={() => setRightTab('feedbacks')}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-bold ${
                      rightTab === 'feedbacks' ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    <MessageSquareWarning className="h-3.5 w-3.5" />
                    学生反馈 ({data.feedbacks.filter((f) => f.status === 'open').length} 待处理)
                  </button>
                  <button
                    type="button"
                    data-testid="workbench-logs-tab"
                    onClick={() => setRightTab('logs')}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-bold ${
                      rightTab === 'logs' ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    <History className="h-3.5 w-3.5" />
                    审核日志 ({data.reviewLogs.length})
                  </button>
                </div>

                {rightTab === 'slots' && (
                  <div data-testid="workbench-anomaly-filters" className="flex flex-wrap gap-1.5">
                    {ANOMALY_TABS.map((t) => {
                      const cnt = data.anomalyCounts[t.key] || 0;
                      const active = anomalyFilter === t.key;
                      return (
                        <button
                          key={t.key}
                          type="button"
                          data-testid={`anomaly-filter-${t.key}`}
                          onClick={() => setAnomalyFilter(t.key)}
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold transition-colors ${
                            active
                              ? 'border-indigo-600 bg-indigo-600 text-white'
                              : cnt > 0 && t.key !== 'all' && t.key !== 'verified'
                                ? 'border-amber-200 bg-amber-50 text-amber-900 hover:bg-amber-100'
                                : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100'
                          }`}
                        >
                          <span>{t.label}</span>
                          <span className="font-mono text-[10px] opacity-80">{cnt}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Right Main Scroll Area */}
              <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
                {rightTab === 'slots' && (
                  <>
                    {filteredSlots.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-500">
                        当前异常筛选下无对应条目 ✓
                      </div>
                    ) : (
                      filteredSlots.map((slot, idx, arr) => {
                        const prevSec = idx > 0 ? arr[idx - 1].sectionTitle : '';
                        const showSec = slot.sectionTitle && slot.sectionTitle !== prevSec;
                        const isSelected = slot.slotKey === selectedSlotKey;
                        const isGap = slot.kind === 'suspected_gap' || slot.kind === 'missing_slot';

                        return (
                          <React.Fragment key={slot.slotKey}>
                            {showSec && (
                              <div className="rounded-lg bg-slate-800 px-3 py-1 text-[11px] font-bold text-white">
                                {slot.sectionTitle}
                              </div>
                            )}
                            <div
                              data-testid={`workbench-slot-${slot.kind}-${slot.rawNumber}`}
                              onClick={() => handleSelectSlot(slot)}
                              className={`rounded-xl border p-3.5 space-y-2 transition-all cursor-pointer ${
                                isGap
                                  ? isSelected
                                    ? 'border-amber-500 bg-amber-50/90 ring-2 ring-amber-200'
                                    : 'border-dashed border-amber-300 bg-amber-50/60 hover:border-amber-400'
                                  : isSelected
                                    ? 'border-indigo-400 bg-white ring-2 ring-indigo-100'
                                    : 'border-slate-200 bg-white hover:border-slate-300'
                              }`}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className={`rounded px-2 py-0.5 font-bold ${
                                      isGap ? 'bg-amber-200 text-amber-950' : 'bg-indigo-50 text-indigo-700'
                                    }`}
                                  >
                                    {slot.kind === 'suspected_gap'
                                      ? `疑似缺题 · 第 ${slot.rawNumber} 题`
                                      : slot.kind === 'missing_slot'
                                        ? `缺失槽位 · 第 ${slot.rawNumber} 题`
                                        : `第 ${slot.rawNumber} 题`}
                                  </span>
                                  {slot.question && (
                                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                                      {QUESTION_TYPE_META[slot.question.type]?.label || slot.question.type}
                                    </span>
                                  )}
                                  {!isGap && (
                                    <span
                                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                        slot.scoreSource === 'original_paper' || slot.scoreSource === 'manual_confirmed'
                                          ? 'bg-emerald-50 text-emerald-700'
                                          : 'bg-amber-50 text-amber-800'
                                      }`}
                                    >
                                      {slot.scoreSource === 'none'
                                        ? '暂无分值'
                                        : `${slot.maxScore}分 · ${
                                            SCORE_SOURCE_OPTIONS.find((o) => o.value === slot.scoreSource)?.label || ''
                                          }`}
                                    </span>
                                  )}
                                  {slot.matchConfidence !== null && (
                                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                                      匹配 {Math.round(slot.matchConfidence * 100)}%
                                    </span>
                                  )}
                                  {slot.itemReviewStatus === 'verified' && (
                                    <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800">
                                      已确认
                                    </span>
                                  )}
                                </div>

                                {/* Executable Actions per Slot */}
                                <div className="flex flex-wrap items-center gap-1" onClick={(e) => e.stopPropagation()}>
                                  {isGap ? (
                                    <>
                                      <button
                                        type="button"
                                        data-testid={`gap-link-bank-btn-${slot.rawNumber}`}
                                        onClick={() => openResolveModal('link_bank', slot)}
                                        className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700"
                                      >
                                        <Link2 className="h-3 w-3" /> 题库关联
                                      </button>
                                      <button
                                        type="button"
                                        data-testid={`gap-manual-create-btn-${slot.rawNumber}`}
                                        onClick={() => openResolveModal('manual_create', slot)}
                                        className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                                      >
                                        <Plus className="h-3 w-3" /> 手动补录
                                      </button>
                                      {currentPage && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setSelectedSlotKey(slot.slotKey);
                                            setCropMode(true);
                                          }}
                                          className="inline-flex items-center gap-1 rounded-md bg-violet-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-violet-700"
                                        >
                                          <Crop className="h-3 w-3" /> 框选识题
                                        </button>
                                      )}
                                      {slot.kind === 'suspected_gap' && (
                                        <button
                                          type="button"
                                          data-testid={`gap-confirm-skip-btn-${slot.rawNumber}`}
                                          onClick={() => openResolveModal('confirm_skip', slot)}
                                          className="inline-flex items-center gap-1 rounded-md border border-amber-400 bg-white px-2 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
                                        >
                                          <Check className="h-3 w-3" /> 标记正常跳号
                                        </button>
                                      )}
                                    </>
                                  ) : (
                                    <>
                                      <button
                                        type="button"
                                        data-testid={`slot-edit-btn-${slot.rawNumber}`}
                                        onClick={() => openResolveModal('edit_slot', slot)}
                                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                                      >
                                        <Edit3 className="h-3 w-3" /> 题号/分值
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => openResolveModal('replace_bank', slot)}
                                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                                      >
                                        <Link2 className="h-3 w-3" /> 替换题目
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => void handleQuickVerifySlot(slot)}
                                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-semibold ${
                                          slot.itemReviewStatus === 'verified'
                                            ? 'border-emerald-300 bg-emerald-50 text-emerald-700'
                                            : 'border-slate-200 bg-white text-slate-600 hover:bg-emerald-50'
                                        }`}
                                      >
                                        <Check className="h-3 w-3" />
                                        {slot.itemReviewStatus === 'verified' ? '已确认' : '确认无误'}
                                      </button>
                                      {slot.anomalies.includes('duplicate') && (
                                        <button
                                          type="button"
                                          onClick={() => void handleRemoveDuplicateSlot(slot)}
                                          className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100"
                                        >
                                          <Trash2 className="h-3 w-3" /> 去重移除
                                        </button>
                                      )}
                                    </>
                                  )}
                                </div>
                              </div>

                              {/* Question Preview or Missing Guidance */}
                              {slot.question ? (
                                <div className="space-y-1.5">
                                  <div className="text-xs text-slate-800 line-clamp-3">
                                    <RichContent content={slot.question.stem} className="text-xs" />
                                  </div>
                                  <StructuredTableRenderer tables={slot.question.structuredTables} readOnly compact />
                                  {slot.question.media && slot.question.media.length > 0 && (
                                    <QuestionMedia media={slot.question.media} compact />
                                  )}
                                  <div className="text-[11px] text-slate-500 flex flex-wrap gap-3">
                                    <span>答案：{slot.question.answer ? slot.question.answer.slice(0, 40) : '⚠️ 缺失'}</span>
                                    <span>配图：{slot.question.needsImage ? (slot.question.media?.length ? '已配图 ✓' : '⚠️ 缺图') : '无需配图'}</span>
                                  </div>
                                </div>
                              ) : (
                                <div className="text-xs text-amber-900/90 space-y-1">
                                  <div>{slot.missingReason}</div>
                                  {slot.aiRecommendedMatches && slot.aiRecommendedMatches.length > 0 && (
                                    <div className="rounded-lg bg-white border border-indigo-200 p-2 space-y-1">
                                      <div className="text-[11px] font-bold text-indigo-700">AI 推荐公共题库匹配：</div>
                                      {slot.aiRecommendedMatches.map((m) => (
                                        <div key={m.questionId} className="flex items-center justify-between gap-2 text-[11px]">
                                          <span className="truncate text-slate-700">{m.stemPreview}</span>
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              setResolveTarget({ mode: 'link_bank', slot });
                                              void examApi
                                                .linkPastPaperSlotQuestion(templateId, {
                                                  questionId: m.questionId,
                                                  rawNumber: slot.rawNumber,
                                                  sectionTitle: slot.sectionTitle,
                                                  note: '采纳 AI 推荐匹配',
                                                })
                                                .then((u) => {
                                                  syncFromPayload(u);
                                                  onUpdated();
                                                  setResolveTarget(null);
                                                });
                                            }}
                                            className="rounded bg-indigo-600 px-2 py-0.5 text-[10px] font-bold text-white shrink-0"
                                          >
                                            接受推荐
                                          </button>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}

                              {slot.anomalyReasons.length > 0 && (
                                <div className="flex flex-wrap gap-1.5 text-[11px] text-amber-800">
                                  {slot.anomalyReasons.map((r, ri) => (
                                    <span key={ri} className="inline-flex items-center gap-1 rounded bg-amber-100/80 px-2 py-0.5">
                                      <AlertTriangle className="h-3 w-3 shrink-0" /> {r}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          </React.Fragment>
                        );
                      })
                    )}
                  </>
                )}

                {rightTab === 'feedbacks' && (
                  <div className="space-y-2.5">
                    {data.feedbacks.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-500">
                        暂无学生问题反馈
                      </div>
                    ) : (
                      data.feedbacks.map((fb) => (
                        <div key={fb.id} className="rounded-xl border border-slate-200 bg-white p-3.5 space-y-2 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                              <span className="rounded bg-rose-50 border border-rose-200 px-2 py-0.5 text-[10px] font-bold text-rose-700">
                                {fb.feedbackType === 'missing_question'
                                  ? '反馈缺题'
                                  : fb.feedbackType === 'wrong_question'
                                    ? '题目有误'
                                    : fb.feedbackType === 'wrong_answer'
                                      ? '答案有误'
                                      : fb.feedbackType === 'missing_image'
                                        ? '配图缺失'
                                        : '其他反馈'}
                              </span>
                              {fb.rawNumber && <span className="font-bold text-slate-800">第 {fb.rawNumber} 题</span>}
                              <span className="text-slate-400">· {fb.reporterName}</span>
                            </div>
                            <span
                              className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                                fb.status === 'open'
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-emerald-100 text-emerald-700'
                              }`}
                            >
                              {fb.status === 'open' ? '待处理' : fb.status === 'resolved' ? '已处理' : '已忽略'}
                            </span>
                          </div>
                          <div className="text-slate-700">{fb.detail}</div>
                          {fb.status === 'open' && (
                            <div className="flex items-center gap-2 pt-1">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleResolveFeedback(fb.id, 'resolved')}
                                className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                              >
                                标为已处理
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleResolveFeedback(fb.id, 'dismissed')}
                                className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
                              >
                                核对无误忽略
                              </button>
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}

                {rightTab === 'logs' && (
                  <div className="space-y-2">
                    {data.reviewLogs.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-500">
                        暂无审核变更记录
                      </div>
                    ) : (
                      data.reviewLogs.map((log) => (
                        <div key={log.id} className="rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-bold text-slate-800">
                              {log.actorName} · {log.action}
                            </span>
                            <span className="text-[10px] text-slate-400">
                              {new Date(log.createdAt).toLocaleString('zh-CN')}
                            </span>
                          </div>
                          {log.note && <div className="text-slate-600">{log.note}</div>}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Sub-Modal: Missing-Question Resolution / Slot Editor */}
      {resolveTarget && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/60 p-4">
          <div className="w-full max-w-2xl max-h-[88vh] flex flex-col rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div className="text-sm font-bold text-slate-900">
                {resolveTarget.mode === 'link_bank'
                  ? `从公共题库关联题目 · 第 ${resolveTarget.slot.rawNumber} 题`
                  : resolveTarget.mode === 'replace_bank'
                    ? `替换关联题目 · 第 ${resolveTarget.slot.rawNumber} 题`
                    : resolveTarget.mode === 'manual_create'
                      ? `补录缺题并插入原卷 · 第 ${resolveTarget.slot.rawNumber} 题`
                      : resolveTarget.mode === 'confirm_skip'
                        ? `确认跳号处理 · 第 ${resolveTarget.slot.rawNumber} 题`
                        : `编辑题位属性 · 第 ${resolveTarget.slot.rawNumber} 题`}
              </div>
              <button type="button" onClick={() => setResolveTarget(null)} className="text-slate-400 hover:text-slate-700">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
              {(resolveTarget.mode === 'link_bank' || resolveTarget.mode === 'replace_bank') && (
                <>
                  <div className="flex gap-2">
                    <div className="relative flex-1">
                      <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={bankQuery}
                        onChange={(e) => setBankQuery(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && void runBankSearch()}
                        placeholder="输入关键词、题干片段或原题号搜索公共题库..."
                        className="w-full rounded-xl border border-slate-200 pl-8 pr-3 py-2 text-xs"
                      />
                    </div>
                    <select
                      value={bankType}
                      onChange={(e) => {
                        setBankType(e.target.value);
                        void runBankSearch(bankQuery, e.target.value);
                      }}
                      className="rounded-xl border border-slate-200 px-2.5 py-2 text-xs bg-white"
                    >
                      <option value="all">全部题型</option>
                      {QUESTION_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {QUESTION_TYPE_META[t]?.label || t}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => void runBankSearch()}
                      className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
                    >
                      搜索
                    </button>
                  </div>

                  {searchingBank ? (
                    <div className="py-8 text-center text-slate-500">正在检索公共题库...</div>
                  ) : bankResults.length === 0 ? (
                    <div className="py-8 text-center text-slate-400">未搜索到匹配的公共题目，可调整关键词或改用「手动补录」</div>
                  ) : (
                    <div className="space-y-2">
                      {bankResults.map((q) => (
                        <div
                          key={q.id}
                          className="rounded-xl border border-slate-200 p-3 flex items-start justify-between gap-3 hover:border-indigo-300"
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex items-center gap-1.5">
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                                {QUESTION_TYPE_META[q.type as QuestionType]?.label || q.type}
                              </span>
                              {q.sourceQuestionNo && (
                                <span className="text-[10px] font-bold text-indigo-700">#{q.sourceQuestionNo}</span>
                              )}
                              {q.alreadyInPaper && (
                                <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                                  已在当前卷中
                                </span>
                              )}
                            </div>
                            <div className="text-slate-800 line-clamp-2">{q.stem}</div>
                            {q.sourceBasis && <div className="text-[10px] text-slate-400">来源：{q.sourceBasis}</div>}
                          </div>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleLinkBankQuestion(q.id)}
                            className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 shrink-0 disabled:opacity-50"
                          >
                            {resolveTarget.mode === 'replace_bank' ? '替换为该题' : '关联插入'}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {resolveTarget.mode === 'manual_create' && (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">原始题号</label>
                      <input
                        type="text"
                        value={createDraft.rawNumber}
                        onChange={(e) => setCreateDraft({ ...createDraft, rawNumber: e.target.value })}
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">所属大题</label>
                      <input
                        type="text"
                        value={createDraft.sectionTitle}
                        onChange={(e) => setCreateDraft({ ...createDraft, sectionTitle: e.target.value })}
                        placeholder="如 一、选择题"
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">题型</label>
                      <select
                        value={createDraft.type}
                        onChange={(e) => setCreateDraft({ ...createDraft, type: e.target.value as QuestionType })}
                        className="w-full rounded-lg border border-slate-200 px-2 py-1.5 bg-white"
                      >
                        {QUESTION_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {QUESTION_TYPE_META[t]?.label || t}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">原卷分值</label>
                      <input
                        type="number"
                        step="0.5"
                        value={createDraft.score}
                        onChange={(e) => setCreateDraft({ ...createDraft, score: e.target.value })}
                        placeholder="如 2"
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">完整题干 *</label>
                    <textarea
                      rows={3}
                      value={createDraft.stem}
                      onChange={(e) => setCreateDraft({ ...createDraft, stem: e.target.value })}
                      className="w-full rounded-lg border border-slate-200 p-2.5"
                      placeholder="输入完整题干，支持 Markdown 与 LaTeX 公式..."
                    />
                  </div>
                  {(createDraft.type === 'single_choice' || createDraft.type === 'multiple_choice') && (
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">选项（每行一个，如 A. ...）</label>
                      <textarea
                        rows={4}
                        value={createDraft.optionsText}
                        onChange={(e) => setCreateDraft({ ...createDraft, optionsText: e.target.value })}
                        className="w-full rounded-lg border border-slate-200 p-2.5 font-mono"
                      />
                    </div>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">标准答案</label>
                      <input
                        type="text"
                        value={createDraft.answer}
                        onChange={(e) => setCreateDraft({ ...createDraft, answer: e.target.value })}
                        placeholder="单选填 A，多选填 AB..."
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">解析（可选）</label>
                      <input
                        type="text"
                        value={createDraft.explanation}
                        onChange={(e) => setCreateDraft({ ...createDraft, explanation: e.target.value })}
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5"
                      />
                    </div>
                  </div>
                  <div className="flex justify-end gap-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setResolveTarget(null)}
                      className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={busy || !createDraft.stem.trim()}
                      onClick={() => void handleSubmitManualCreate()}
                      className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      保存并精确插入原卷
                    </button>
                  </div>
                </div>
              )}

              {resolveTarget.mode === 'confirm_skip' && (
                <div className="space-y-3">
                  <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 text-amber-900">
                    确认后该跳号决策将持久化到数据库，后续重新扫描原卷时绝不会再被误报为「疑似缺题」。
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">处理方式</label>
                    <select
                      value={skipStatus}
                      onChange={(e) => setSkipStatus(e.target.value as 'normal_skip' | 'unconfirmed')}
                      className="w-full rounded-lg border border-slate-200 px-3 py-2 bg-white"
                    >
                      <option value="normal_skip">标记为「原卷本身正常跳号」</option>
                      <option value="unconfirmed">标记为「暂时无法确认」</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">判断依据 / 备注</label>
                    <textarea
                      rows={3}
                      value={skipReason}
                      onChange={(e) => setSkipReason(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 p-2.5"
                    />
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setResolveTarget(null)}
                      className="rounded-lg border border-slate-200 px-4 py-2 font-semibold text-slate-600"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="confirm-skip-submit-btn"
                      disabled={busy}
                      onClick={() => void handleConfirmSkip()}
                      className="rounded-lg bg-amber-600 px-4 py-2 font-semibold text-white hover:bg-amber-700"
                    >
                      保存人工决策
                    </button>
                  </div>
                </div>
              )}

              {resolveTarget.mode === 'edit_slot' && (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">原始题号</label>
                      <input
                        type="text"
                        value={slotEditDraft.rawNumber}
                        onChange={(e) => setSlotEditDraft({ ...slotEditDraft, rawNumber: e.target.value })}
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">所属大题</label>
                      <input
                        type="text"
                        value={slotEditDraft.sectionTitle}
                        onChange={(e) => setSlotEditDraft({ ...slotEditDraft, sectionTitle: e.target.value })}
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">分值</label>
                      <input
                        type="number"
                        step="0.5"
                        disabled={slotEditDraft.scoreSource === 'none'}
                        value={slotEditDraft.maxScore}
                        onChange={(e) => setSlotEditDraft({ ...slotEditDraft, maxScore: e.target.value })}
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 disabled:bg-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">分值来源</label>
                      <select
                        value={slotEditDraft.scoreSource}
                        onChange={(e) =>
                          setSlotEditDraft({ ...slotEditDraft, scoreSource: e.target.value as QuestionScoreSource })
                        }
                        className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 bg-white"
                      >
                        {SCORE_SOURCE_OPTIONS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">单题复核备注</label>
                    <input
                      type="text"
                      value={slotEditDraft.reviewNote}
                      onChange={(e) => setSlotEditDraft({ ...slotEditDraft, reviewNote: e.target.value })}
                      className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5"
                    />
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setResolveTarget(null)}
                      className="rounded-lg border border-slate-200 px-4 py-2 font-semibold text-slate-600"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="slot-edit-submit-btn"
                      disabled={busy}
                      onClick={() => void handleSaveSlotEdit()}
                      className="rounded-lg bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-700"
                    >
                      保存修改
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
