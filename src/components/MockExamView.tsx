import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import {
  ClipboardList,
  Sparkles,
  Loader2,
  Clock,
  Flag,
  Send,
  Printer,
  Download,
  Trash2,
  ArrowLeft,
  CheckCircle2,
  XCircle,
  Pause,
  Play,
  Save,
  Eye,
  MessageCircle,
  MessageSquareText,
  AlertTriangle,
  Share2,
  Library,
  ShieldCheck,
  Coins,
  FileText,
  FileSearch,
  History,
  Lock,
  ListChecks,
  RefreshCw,
  Scale,
  X,
} from 'lucide-react';
import { setOverlayDrawerActive } from '../shared/hooks/useResponsiveLayout';
import {
  examApi,
  examDraftStorage,
  ExamAutoSaveCoordinator,
  ExamGradingProgressCard,
  GradeAppealModal,
  getTemplatePaperKindMeta,
  invalidatePastPaperListCache,
  mergeExamSnapshotsThreeWay,
  OriginalPaperViewerModal,
  PastPapersTabView,
  submitExamSafely,
  type AutoSaveStatus,
  type ConflictResolutionChoice,
  type ExamDraftConflict,
  type ExamSnapshotData,
  type LatestServerDraft,
  type MockPreflightResult,
  type ExamPublishPreflightResult,
} from '../features/exam';
import { drillApi } from '../features/drill';
import {
  QUESTION_TYPE_META,
  type Course,
  type ExamDetail,
  type ExamListItem,
  type ExamTemplateItemSummary,
  type PastPaperListCardItem,
  type QuestionSharePolicy,
} from '../types';
import { RichContent } from './RichContent';
import { MissingImageNotice, QuestionMedia } from '../shared/components/QuestionMedia';
import { StructuredTableRenderer } from '../shared/components/StructuredTableRenderer';
import { AnswerPhoto, ReferenceDiagram } from './AnswerMedia';
import {
  buildAnswerScopeKey,
  countNonBlankPages,
  decodeAnswerImagesPayload,
  encodeAnswerImagesPayload,
  findScratchpadOnlyExamItemLabels,
  HandwritingAnswerBar,
  loadLocalHandwritingDoc,
  SubmittedHandwritingGallery,
} from '../features/handwriting';

const LazyExamHandwritingWorkbenchModal = lazy(() =>
  import('../features/handwriting/components/HandwritingWorkbenchModal').then((m) => ({
    default: m.HandwritingWorkbenchModal,
  }))
);
import { QuestionVerifyBar } from './QuestionVerifyBar';
import { MaterialAnalysisInput, MaterialSubScoresView } from './MaterialAnalysisSection';
import {
  buildMockExamQuestionContext,
  useAiPageContext,
  useRegisterAiPageContext,
  useRegisterQuestionContextResolver,
} from '../features/ai-agent';
import { commentsApi, DiscussionPanel } from '../features/comments';

interface MockExamViewProps {
  course: Course;
  userId?: string;
  isAdmin?: boolean;
  initialExamId?: string | null;
  initialSubTab?: 'past_papers' | 'smart_generate' | 'history' | null;
  initialOpenViewerTemplateId?: string | null;
  initialFocusCommentId?: string | null;
  hasExternalTiku?: boolean;
  onRefreshCourse: () => void;
  onGoMaterials: () => void;
  onStartPastPaperDrill?: (tpl: PastPaperListCardItem | ExamTemplateItemSummary, mode: 'normal' | 'skim') => void;
  onOpenImportWithMaterial?: (materialId?: string | null) => void;
  onClearInitialIntent?: () => void;
}

export const MockExamView: React.FC<MockExamViewProps> = ({
  course,
  userId,
  isAdmin = false,
  initialExamId,
  initialSubTab,
  initialOpenViewerTemplateId,
  initialFocusCommentId,
  hasExternalTiku,
  onRefreshCourse,
  onGoMaterials,
  onStartPastPaperDrill,
  onOpenImportWithMaterial,
  onClearInitialIntent,
}) => {
  const [subTab, setSubTab] = useState<'past_papers' | 'smart_generate' | 'history'>(initialSubTab || 'past_papers');
  const [activePaperViewerId, setActivePaperViewerId] = useState<string | null>(initialOpenViewerTemplateId || null);
  const [exams, setExams] = useState<ExamListItem[]>([]);
  const [templates, setTemplates] = useState<ExamTemplateItemSummary[]>([]);
  const [pastPaperTotalCount, setPastPaperTotalCount] = useState<number | null>(null);
  const [activeExam, setActiveExam] = useState<ExamDetail | null>(null);

  // Generator options
  const [customTitle, setCustomTitle] = useState('');
  const [sourceMode, setSourceMode] = useState<'ai_fresh' | 'hybrid' | 'bank_only'>('hybrid');
  const [sharePolicy, setSharePolicy] = useState<QuestionSharePolicy>('course_shared');
  const [timingMode, setTimingMode] = useState<'timed' | 'untimed'>('timed');
  const [preferUnpracticed, setPreferUnpracticed] = useState(true);
  const [preflight, setPreflight] = useState<MockPreflightResult | null>(null);
  const [generating, setGenerating] = useState(false);
  const [startingTemplateId, setStartingTemplateId] = useState<string | null>(null);
  const [publishingExamId, setPublishingExamId] = useState<string | null>(null);
  const [publishGuard, setPublishGuard] = useState<{
    examId: string;
    title?: string;
    preflight: ExamPublishPreflightResult;
    authorizeChecked: boolean;
  } | null>(null);
  const [templateNotice, setTemplateNotice] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [regrading, setRegrading] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [saveStatus, setSaveStatus] = useState<AutoSaveStatus>('idle');
  const [lastSavedText, setLastSavedText] = useState('');
  const [recoveredLocalDraft, setRecoveredLocalDraft] = useState(false);
  const [saveNotice, setSaveNotice] = useState('');
  const [draftConflicts, setDraftConflicts] = useState<ExamDraftConflict[]>([]);
  const [conflictChoices, setConflictChoices] = useState<Record<string, ConflictResolutionChoice>>({});
  const [resolvingConflicts, setResolvingConflicts] = useState(false);
  const [manualScoreDraft, setManualScoreDraft] = useState<Record<string, number>>({});
  const [manualNoteDraft, setManualNoteDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const { openTeacher } = useAiPageContext();

  // Exam runner local state
  const [localAnswers, setLocalAnswers] = useState<Record<string, string>>({});
  const [photos, setPhotos] = useState<Record<string, string>>({});
  const [processingPhoto, setProcessingPhoto] = useState(false);
  const [localFlags, setLocalFlags] = useState<Record<string, boolean>>({});
  const [previewMap, setPreviewMap] = useState<Record<string, boolean>>({});
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [timerPaused, setTimerPaused] = useState(false);
  const [expiresAtMs, setExpiresAtMs] = useState<number | null>(null);
  // Lifted single persistent handwriting workbench for seamless in-exam question switching (no remount/flicker!)
  const [activeWorkbench, setActiveWorkbench] = useState<{
    itemIndex: number;
    initialSheet: 'answer' | 'scratchpad';
    annotateMedia: { id: string; url: string; caption?: string } | null;
  } | null>(null);
  const [focusedExamItemIdx, setFocusedExamItemIdx] = useState<number | null>(null);
  const [examSheetDrawerOpen, setExamSheetDrawerOpen] = useState(false);
  const [paperDiscussionOpen, setPaperDiscussionOpen] = useState(false);
  const [examPaperCommentCount, setExamPaperCommentCount] = useState(0);
  const [examQuestionCommentCounts, setExamQuestionCommentCounts] = useState<Record<string, number>>({});
  const [openQuestionComments, setOpenQuestionComments] = useState<Record<string, boolean>>({});
  const [retryingSummary, setRetryingSummary] = useState(false);
  const [explainingItems, setExplainingItems] = useState<Record<string, boolean>>({});
  const [onDemandExplanations, setOnDemandExplanations] = useState<Record<string, string>>({});
  const [appealTarget, setAppealTarget] = useState<{
    questionId: string;
    questionLabel: string;
    examId: string;
    examItemId: string;
    currentScore: number | null;
    originalScore: number | null;
    maxScore: number;
    isObjective: boolean;
  } | null>(null);
  const liftedHwExportMapRef = useRef<Map<string, Set<string>>>(new Map());

  useEffect(() => {
    setOverlayDrawerActive('mock_sheet_drawer', examSheetDrawerOpen);
    return () => setOverlayDrawerActive('mock_sheet_drawer', false);
  }, [examSheetDrawerOpen]);

  // Post-submit ONLY: fetch shared question & paper comment counts (strictly skipped while exam is in_progress!)
  useEffect(() => {
    if (!activeExam || activeExam.status === 'in_progress') {
      setPaperDiscussionOpen(false);
      setOpenQuestionComments({});
      setExamPaperCommentCount(0);
      setExamQuestionCommentCounts({});
      return;
    }
    if (initialFocusCommentId) {
      setPaperDiscussionOpen(true);
    }
    let cancelled = false;
    const qIds = activeExam.items.map((it) => it.questionId);
    Promise.all([
      commentsApi.getCounts({ targetType: 'paper', examId: activeExam.id }),
      qIds.length > 0 ? commentsApi.getCounts({ targetType: 'question', targetIds: qIds }) : Promise.resolve({ counts: {} }),
    ])
      .then(([paperRes, qRes]) => {
        if (cancelled) return;
        const paperVal = Object.values(paperRes.counts)[0] || 0;
        setExamPaperCommentCount(paperVal);
        setExamQuestionCommentCounts(qRes.counts);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeExam?.id, activeExam?.status, initialFocusCommentId]);

  // Race-safe auto-save coordinator & latest snapshot refs
  const coordinatorRef = useRef<ExamAutoSaveCoordinator | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestAnswersRef = useRef<Record<string, string>>({});
  const latestPhotosRef = useRef<Record<string, string>>({});
  const latestFlagsRef = useRef<Record<string, boolean>>({});
  latestAnswersRef.current = localAnswers;
  latestPhotosRef.current = photos;
  latestFlagsRef.current = localFlags;

  const disposeCoordinator = () => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    coordinatorRef.current?.dispose();
    coordinatorRef.current = null;
  };

  useEffect(() => () => disposeCoordinator(), []);

  const loadExams = () => {
    examApi.listByCourse(course.id).then(setExams).catch(() => {});
  };

  const loadTemplates = () => {
    // Only fetch lightweight mock-only templates here; PastPapersTabView manages its own paginated SWR cache!
    examApi.listTemplates(course.id, { lite: true, kind: 'mock_only' }).then(setTemplates).catch(() => setTemplates([]));
  };

  const activeExamSessionKey = userId ? `ec_mock_active_${userId}_${course.id}` : null;

  const rememberActiveExam = (examId: string | null) => {
    if (!activeExamSessionKey) return;
    try {
      if (examId) sessionStorage.setItem(activeExamSessionKey, examId);
      else sessionStorage.removeItem(activeExamSessionKey);
    } catch {
      // ignore storage restrictions
    }
  };

  useEffect(() => {
    disposeCoordinator();
    setActiveExam(null);
    loadExams();
    loadTemplates();
    examApi
      .preflight(course.id)
      .then(setPreflight)
      .catch(() => setPreflight(null));

    // Auto-restore active in-progress or grading exam on page refresh (strictly scoped by userId & course.id)
    if (!initialExamId && activeExamSessionKey) {
      try {
        const savedId = sessionStorage.getItem(activeExamSessionKey);
        if (savedId) {
          void openExam(savedId).catch(() => rememberActiveExam(null));
        }
      } catch {
        // ignore
      }
    }
  }, [course.id, userId]);

  const extractServerSnapshot = (detail: ExamDetail): ExamSnapshotData => {
    const answers: Record<string, string> = {};
    const photosMap: Record<string, string> = {};
    const flags: Record<string, boolean> = {};
    detail.items.forEach((it) => {
      answers[it.id] = it.userAnswer || '';
      photosMap[it.id] = it.userImageData || '';
      flags[it.id] = it.flagged;
    });
    return { answers, photos: photosMap, flags };
  };

  const snapshotsEqual = (itemIds: string[], a: ExamSnapshotData, b: ExamSnapshotData): boolean =>
    itemIds.every(
      (id) =>
        (a.answers[id] || '') === (b.answers[id] || '') &&
        (a.photos[id] || '') === (b.photos[id] || '') &&
        Boolean(a.flags[id]) === Boolean(b.flags[id])
    );

  const openExam = async (examId: string) => {
    disposeCoordinator();
    setDraftConflicts([]);
    setConflictChoices({});
    setSaveNotice('');

    const detail = await examApi.getDetail(examId);
    setActiveWorkbench(null);
    setFocusedExamItemIdx(null);
    liftedHwExportMapRef.current.clear();
    setActiveExam(detail);
    rememberActiveExam(detail.status === 'submitted' || detail.status === 'in_progress' ? detail.id : null);

    const itemIds = detail.items.map((it) => it.id);
    const serverSnap = extractServerSnapshot(detail);

    // Clock-skew-safe offline draft recovery supporting both `mock_draft_` and legacy `exam_draft_` keys
    let nextSnap: ExamSnapshotData = serverSnap;
    let recovered = false;
    let initialConflicts: ExamDraftConflict[] = [];
    let initialNotice = '';

    if (detail.status === 'in_progress' && userId) {
      const localDraft = examDraftStorage.load(userId, examId);
      if (localDraft) {
        const localSnap: ExamSnapshotData = {
          answers: { ...serverSnap.answers, ...localDraft.answers },
          photos: { ...serverSnap.photos, ...localDraft.photos },
          flags: { ...serverSnap.flags, ...localDraft.flags },
        };

        if (snapshotsEqual(itemIds, localSnap, serverSnap)) {
          examDraftStorage.clear(userId, examId);
        } else {
          const baseSnap: ExamSnapshotData = localDraft.baseSnapshot
            ? localDraft.baseSnapshot
            : (localDraft.baseDraftVersion ?? localDraft.draftVersion) === (detail.draftVersion ?? 0)
              ? serverSnap
              : { answers: {}, photos: {}, flags: {} };

          const mergeRes = mergeExamSnapshotsThreeWay(itemIds, baseSnap, localSnap, serverSnap);
          nextSnap = mergeRes.merged;
          initialConflicts = mergeRes.conflicts;
          recovered = true;
          if (mergeRes.conflicts.length > 0) {
            const initChoices: Record<string, ConflictResolutionChoice> = {};
            mergeRes.conflicts.forEach((c) => {
              initChoices[c.itemId] = 'local';
            });
            setDraftConflicts(mergeRes.conflicts);
            setConflictChoices(initChoices);
          } else if (mergeRes.autoMergedItemIds.length > 0 && (localDraft.baseDraftVersion ?? localDraft.draftVersion ?? 0) < (detail.draftVersion ?? 0)) {
            initialNotice = '已自动合并本地离线草稿与服务端最新进度';
          }
        }
      }
    } else if (userId && detail.status !== 'in_progress') {
      examDraftStorage.clear(userId, examId);
    }

    setLocalAnswers(nextSnap.answers);
    setPhotos(nextSnap.photos);
    setLocalFlags(nextSnap.flags);
    latestAnswersRef.current = nextSnap.answers;
    latestPhotosRef.current = nextSnap.photos;
    latestFlagsRef.current = nextSnap.flags;
    setRecoveredLocalDraft(recovered);
    setSaveNotice(initialNotice);
    setSaveStatus(initialConflicts.length > 0 ? 'conflict' : recovered ? 'error' : 'idle');
    setLastSavedText(detail.draftUpdatedAt ? new Date(detail.draftUpdatedAt).toLocaleTimeString('zh-CN') : '');

    if (detail.status === 'in_progress') {
      const coord = new ExamAutoSaveCoordinator({
        examId: detail.id,
        userId,
        itemIds,
        initialDraftVersion: detail.draftVersion ?? 0,
        initialDirty: recovered,
        storage: examDraftStorage,
        saveToServer: (id, payload) => examApi.saveProgress(id, payload),
        fetchLatestServerDraft: async (id): Promise<LatestServerDraft> => {
          const latest = await examApi.getDetail(id);
          return {
            status: latest.status,
            draftVersion: latest.draftVersion ?? 0,
            draftUpdatedAt: latest.draftUpdatedAt || '',
            snapshot: extractServerSnapshot(latest),
          };
        },
        onStatusChange: (status, meta) => {
          setSaveStatus(status);
          if (status === 'saved') {
            setRecoveredLocalDraft(false);
            if (meta?.lastSavedIso) {
              setLastSavedText(new Date(meta.lastSavedIso).toLocaleTimeString('zh-CN'));
            }
          } else if (meta?.message && status === 'error') {
            setError(meta.message);
          }
        },
        onMergedSnapshot: (snapshot, _ver, autoMergedIds) => {
          setLocalAnswers(snapshot.answers);
          setPhotos(snapshot.photos);
          setLocalFlags(snapshot.flags);
          latestAnswersRef.current = snapshot.answers;
          latestPhotosRef.current = snapshot.photos;
          latestFlagsRef.current = snapshot.flags;
          if (autoMergedIds.length > 0) {
            setSaveNotice(`已自动合并另一页面/设备对 ${autoMergedIds.length} 道题的修改`);
          }
        },
        onConflictsDetected: (conflicts, nonConflictingMerged) => {
          setLocalAnswers(nonConflictingMerged.answers);
          setPhotos(nonConflictingMerged.photos);
          setLocalFlags(nonConflictingMerged.flags);
          latestAnswersRef.current = nonConflictingMerged.answers;
          latestPhotosRef.current = nonConflictingMerged.photos;
          latestFlagsRef.current = nonConflictingMerged.flags;
          setDraftConflicts(conflicts);
          setConflictChoices((prev) => {
            const next = { ...prev };
            for (const c of conflicts) {
              if (!next[c.itemId]) next[c.itemId] = 'local';
            }
            return next;
          });
        },
        onAlreadySubmitted: () => {
          void openExam(detail.id).then(() => {
            setSaveNotice('检测到试卷已在另一页面或设备完成交卷，已同步最新状态。');
          });
        },
      });
      coord.hydrate(nextSnap, detail.draftVersion ?? 0, {
        markDirty: recovered,
        baseSnapshot: serverSnap,
        initialConflicts,
      });
      coordinatorRef.current = coord;
      if (recovered && initialConflicts.length === 0) {
        debounceTimerRef.current = setTimeout(() => {
          void coord.flush();
        }, 1200);
      }
    }

    // Authoritative persistent timer from server (never resets to full 120 minutes!)
    setTimerPaused(Boolean(detail.isPaused));
    if (detail.timingMode === 'untimed' || detail.remainingSeconds === null || detail.remainingSeconds === undefined) {
      setSecondsLeft(null);
      setExpiresAtMs(null);
    } else {
      setSecondsLeft(detail.remainingSeconds);
      setExpiresAtMs(detail.expiresAt ? new Date(detail.expiresAt).getTime() : Date.now() + detail.remainingSeconds * 1000);
    }

    setError('');
  };

  useEffect(() => {
    if (initialExamId) {
      openExam(initialExamId).catch(() => {});
    }
  }, [initialExamId]);

  // Lightweight background polling ONLY while decoupled post-exam AI diagnostic summary is generating
  useEffect(() => {
    if (!activeExam || (activeExam.status !== 'graded' && activeExam.status !== 'partially_graded')) return;
    if (activeExam.summaryStatus !== 'generating') return;
    let cancelled = false;
    const examId = activeExam.id;
    const pollSummary = async () => {
      try {
        const snap = await examApi.getGradingStatus(examId);
        if (cancelled) return;
        setActiveExam((prev) =>
          prev && prev.id === examId
            ? {
                ...prev,
                summaryStatus: snap.summaryStatus,
                summaryError: snap.summaryError,
                aiSummaryMarkdown: snap.aiSummaryMarkdown ?? prev.aiSummaryMarkdown,
              }
            : prev
        );
      } catch {
        // non-fatal
      }
    };
    const timer = window.setInterval(() => void pollSummary(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeExam?.id, activeExam?.status, activeExam?.summaryStatus]);

  const handleRetrySummary = async () => {
    if (!activeExam || retryingSummary) return;
    setRetryingSummary(true);
    try {
      const snap = await examApi.retrySummary(activeExam.id);
      setActiveExam((prev) =>
        prev
          ? {
              ...prev,
              summaryStatus: snap.summaryStatus,
              summaryError: snap.summaryError,
              aiSummaryMarkdown: snap.aiSummaryMarkdown ?? prev.aiSummaryMarkdown,
            }
          : prev
      );
    } catch (err) {
      setError((err as Error).message || '重试生成考后诊断报告失败');
    } finally {
      setRetryingSummary(false);
    }
  };

  const handleGenerateItemExplanation = async (item: ExamDetail['items'][number]) => {
    if (explainingItems[item.id]) return;
    setExplainingItems((p) => ({ ...p, [item.id]: true }));
    try {
      const res = await drillApi.explainGrade(item.questionId, {
        examItemId: item.id,
        userAnswer: item.userAnswer,
        earnedScore: item.earnedScore,
        maxScore: item.maxScore,
      });
      setOnDemandExplanations((p) => ({ ...p, [item.id]: res.explanationMarkdown }));
    } catch (err) {
      setError((err as Error).message || '按需生成详细解析失败');
    } finally {
      setExplainingItems((p) => ({ ...p, [item.id]: false }));
    }
  };

  // Drift-free countdown anchored to server `expiresAtMs` (survives background tabs & sleep)
  useEffect(() => {
    if (!activeExam || activeExam.status !== 'in_progress' || timerPaused || expiresAtMs === null) return;
    const syncRemaining = () => {
      const rem = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
      setSecondsLeft(rem);
    };
    syncRemaining();
    const timer = setInterval(syncRemaining, 1000);
    return () => clearInterval(timer);
  }, [activeExam?.id, activeExam?.status, timerPaused, expiresAtMs]);

  const buildPayloadItems = () =>
    (activeExam?.items || []).map((it) => ({
      id: it.id,
      userAnswer: latestAnswersRef.current[it.id] || '',
      userImageData: latestPhotosRef.current[it.id] || '',
      flagged: Boolean(latestFlagsRef.current[it.id]),
    }));

  const scheduleAutoSave = (nextAnswers: Record<string, string>, nextPhotos: Record<string, string>, nextFlags: Record<string, boolean>) => {
    const coord = coordinatorRef.current;
    if (!coord || !activeExam || activeExam.status !== 'in_progress' || submitting) return;
    coord.recordEdit({ answers: nextAnswers, photos: nextPhotos, flags: nextFlags });
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      void coord.flush();
    }, 1200);
  };

  const handleTogglePause = async () => {
    if (!activeExam || activeExam.status !== 'in_progress') return;
    try {
      const res = timerPaused ? await examApi.resume(activeExam.id) : await examApi.pause(activeExam.id);
      setTimerPaused(res.isPaused);
      setSecondsLeft(res.remainingSeconds);
      setExpiresAtMs(res.expiresAt ? new Date(res.expiresAt).getTime() : null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleGenerateMock = async () => {
    setGenerating(true);
    setError('');
    setTemplateNotice('');
    try {
      const res = await examApi.generateMock(course.id, {
        title: customTitle.trim() || undefined,
        sourceMode,
        sharePolicy,
        timingMode,
        preferUnpracticed,
      });
      setCustomTitle('');
      if (res.reusedQuestionCount !== undefined || res.generatedQuestionCount !== undefined) {
        setTemplateNotice(
          `组卷完成：复用题库 ${res.reusedQuestionCount ?? 0} 题 · AI 新增 ${res.generatedQuestionCount ?? 0} 题 · 本次出题消耗 ${(res.generationTokens ?? 0).toLocaleString()} Tokens`
        );
      }
      loadExams();
      onRefreshCourse();
      await openExam(res.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setGenerating(false);
    }
  };

  const handlePublishTemplate = async (examId: string, title?: string) => {
    setPublishingExamId(examId);
    setError('');
    setTemplateNotice('');
    try {
      const pf = await examApi.publishPreflight(examId);
      if (!pf.canPublishDirectly) {
        setPublishGuard({ examId, title, preflight: pf, authorizeChecked: false });
        return;
      }
      const res = await examApi.publishTemplate(examId, title ? { title } : undefined);
      setTemplateNotice(`已发布至课程模拟试卷库（共 ${res.questionCount} 题 · ${res.totalScore} 分），同课程同学可直接独立开考！`);
      loadTemplates();
      onRefreshCourse();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPublishingExamId(null);
    }
  };

  const handleConfirmPublishGuard = async (action: 'replace_with_public' | 'submit_for_review') => {
    if (!publishGuard) return;
    if (action === 'submit_for_review' && !publishGuard.authorizeChecked) {
      setError('请先勾选明确授权确认，再提交私人题目进入超级管理员审核。');
      return;
    }
    setPublishingExamId(publishGuard.examId);
    setError('');
    setTemplateNotice('');
    try {
      const res = await examApi.publishTemplate(publishGuard.examId, {
        ...(publishGuard.title ? { title: publishGuard.title } : {}),
        privateQuestionAction: action,
        ...(action === 'submit_for_review' ? { authorizePrivateShare: true } : {}),
      });
      setPublishGuard(null);
      if (res.published) {
        const replacedNote =
          res.replacedPrivateCount && res.replacedPrivateCount > 0
            ? `（已用 ${res.replacedPrivateCount} 道同题型公共题替换私人题，原个人试卷与成绩不受影响）`
            : '';
        setTemplateNotice(
          `已发布至课程模拟试卷库（共 ${res.questionCount} 题 · ${res.totalScore} 分）${replacedNote}！`
        );
        loadTemplates();
        onRefreshCourse();
      } else {
        setTemplateNotice(
          res.message ||
            `已提交 ${res.pendingQuestionCount || 0} 道私人题目至超级管理员审核；审核通过前仍保持私有，通过后即可发布本共享试卷。`
        );
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPublishingExamId(null);
    }
  };

  useEffect(() => {
    if (initialSubTab) {
      setSubTab(initialSubTab);
      onClearInitialIntent?.();
    }
  }, [initialSubTab]);

  useEffect(() => {
    if (initialOpenViewerTemplateId) {
      setSubTab('past_papers');
      setActivePaperViewerId(initialOpenViewerTemplateId);
      onClearInitialIntent?.();
    }
  }, [initialOpenViewerTemplateId]);

  const handleStartFromTemplate = async (
    tpl: PastPaperListCardItem | ExamTemplateItemSummary,
    overrideTimingMode?: 'timed' | 'untimed',
    options?: { allowPartial?: boolean }
  ) => {
    setStartingTemplateId(tpl.id);
    setError('');
    setTemplateNotice('');
    try {
      const useTiming = overrideTimingMode || timingMode;
      const res = await examApi.startFromTemplate(tpl.id, {
        timingMode: useTiming,
        allowPartial: Boolean(options?.allowPartial),
      });
      setTemplateNotice(
        `已从${tpl.isPastExam ? '历年真题原卷' : '课程试卷库'}创建独立考试实例《${res.title}》（严格保留原题顺序共 ${res.reusedQuestionCount} 题 · 0 出题 Token${
          res.isPartialPaper ? ' · 部分原卷得分不代表完整原卷成绩' : ''
        }）`
      );
      invalidatePastPaperListCache(course.id);
      loadExams();
      loadTemplates();
      await openExam(res.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setStartingTemplateId(null);
    }
  };

  const handleToggleTemplateVerify = async (tpl: PastPaperListCardItem | ExamTemplateItemSummary) => {
    const next = tpl.verifiedStatus === 'human_verified' ? 'unverified' : 'human_verified';
    try {
      await examApi.updateTemplateStatus(tpl.id, next);
      invalidatePastPaperListCache(course.id);
      loadTemplates();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleRegradePending = async (itemId?: string) => {
    if (!activeExam) return;
    setRegrading(true);
    setError('');
    try {
      await examApi.regrade(activeExam.id, itemId);
      await openExam(activeExam.id);
      loadExams();
      onRefreshCourse();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRegrading(false);
    }
  };

  const handleManualGradeItem = async (itemId: string, maxScore: number) => {
    if (!activeExam) return;
    const score = manualScoreDraft[itemId] ?? Math.round(maxScore * 0.8 * 2) / 2;
    const comment = manualNoteDraft[itemId] || '';
    try {
      await examApi.manualGradeItem(activeExam.id, itemId, score, comment);
      await openExam(activeExam.id);
      loadExams();
      onRefreshCourse();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleResolveConflicts = async () => {
    const coord = coordinatorRef.current;
    if (!coord || draftConflicts.length === 0) return;
    setResolvingConflicts(true);
    setError('');
    try {
      const { resolvedSnapshot, synced } = await coord.resolveConflicts(conflictChoices);
      setLocalAnswers(resolvedSnapshot.answers);
      setPhotos(resolvedSnapshot.photos);
      setLocalFlags(resolvedSnapshot.flags);
      latestAnswersRef.current = resolvedSnapshot.answers;
      latestPhotosRef.current = resolvedSnapshot.photos;
      latestFlagsRef.current = resolvedSnapshot.flags;
      setDraftConflicts([]);
      setConflictChoices({});
      if (synced) {
        setSaveNotice('草稿冲突已解决并同步至服务端');
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setResolvingConflicts(false);
    }
  };

  const handleSaveDraft = async () => {
    const coord = coordinatorRef.current;
    if (!coord || !activeExam || activeExam.status !== 'in_progress' || submitting) return;
    if (draftConflicts.length > 0) {
      setError('请先在下方选择冲突题目的保留版本，再保存草稿。');
      return;
    }
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setSavingDraft(true);
    setError('');
    try {
      await coord.flush();
    } finally {
      setSavingDraft(false);
    }
  };

  const handleSubmitExam = async () => {
    if (!activeExam || submitting) return;
    if (draftConflicts.length > 0) {
      setError('检测到未处理的跨设备/多页面草稿冲突，请先选择保留版本后再交卷。');
      return;
    }

    // Recover any unsynced formal handwriting sheets stored locally in IndexedDB before checking unanswered / submitting
    if (userId) {
      let rendererMod: typeof import('../features/handwriting/engine/canvasRenderer') | null = null;
      for (const it of activeExam.items) {
        if (['single_choice', 'multiple_choice', 'true_false'].includes(it.question.type)) continue;
        if (latestPhotosRef.current[it.id]?.trim()) continue;
        const scopeKey = buildAnswerScopeKey({
          courseId: course.id,
          questionId: it.questionId,
          examId: activeExam.id,
          examItemId: it.id,
        });
        const rec = await loadLocalHandwritingDoc(userId, scopeKey).catch(() => null);
        if (rec?.doc && countNonBlankPages(rec.doc) > 0) {
          if (!rendererMod) rendererMod = await import('../features/handwriting/engine/canvasRenderer');
          const imgs = await rendererMod.exportAnswerDocToHdImages(rec.doc).catch(() => []);
          if (imgs.length > 0) {
            const enc = encodeAnswerImagesPayload(imgs);
            latestPhotosRef.current = { ...latestPhotosRef.current, [it.id]: enc };
            setPhotos((prev) => ({ ...prev, [it.id]: enc }));
          }
        }
      }
    }

    const unanswered = activeExam.items.filter(it => !latestPhotosRef.current[it.id] && !latestAnswersRef.current[it.id]?.trim()).length;
    const scratchpadOnlyItems = await findScratchpadOnlyExamItemLabels({
      userId,
      courseId: course.id,
      examId: activeExam.id,
      items: activeExam.items,
      localAnswers: latestAnswersRef.current,
      photos: latestPhotosRef.current,
    });
    const scratchpadWarn =
      scratchpadOnlyItems.length > 0
        ? `⚠️ ${scratchpadOnlyItems.slice(0, 6).join('、')}${scratchpadOnlyItems.length > 6 ? ' 等' : ''} 仅草稿有内容，正式答题纸为空（草稿不参与批改）。\n\n`
        : '';
    const tip =
      unanswered > 0
        ? `${scratchpadWarn}还有 ${unanswered} 道题未作答，确定现在交卷并启动 AI 全卷阅卷吗？`
        : `${scratchpadWarn}确定交卷并启动 AI 全卷评分与考情诊断吗？`;
    if (!confirm(tip)) return;

    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    setSubmitting(true);
    setError('');
    setSaveNotice('');
    try {
      const result = await submitExamSafely({
        examId: activeExam.id,
        userId,
        items: buildPayloadItems(),
        draftVersion: coordinatorRef.current?.getState().serverDraftVersion ?? activeExam.draftVersion ?? 0,
        coordinator: coordinatorRef.current,
        storage: examDraftStorage,
        submitToServer: (id, items, draftVersion) => examApi.submit(id, items, draftVersion),
        fetchExamDetail: (id) => examApi.getDetail(id),
      });

      if (result.outcome === 'submitted') {
        coordinatorRef.current = null;
        invalidatePastPaperListCache(course.id);
        await openExam(activeExam.id);
        loadExams();
        loadTemplates();
        onRefreshCourse();
      } else if (result.outcome === 'already_submitted_on_server') {
        coordinatorRef.current = null;
        invalidatePastPaperListCache(course.id);
        await openExam(activeExam.id);
        setSaveNotice(
          result.serverDetail.status === 'submitted'
            ? '试卷已提交，AI 正在后台全卷阅卷中，页面将自动刷新最终成绩。'
            : '检测到试卷已在服务端完成交卷，已同步最新阅卷结果（未重复提交）。'
        );
        loadExams();
        loadTemplates();
        onRefreshCourse();
      } else if (result.outcome === 'draft_conflict') {
        setError('检测到另一设备已更新本试卷草稿，已阻止旧版本覆盖。正在为你同步并合并最新草稿，请核对后再交卷。');
        void coordinatorRef.current?.flush();
      } else {
        setSaveStatus('error');
        setError(`交卷失败：${result.errorMessage}。你的作答已安全保留，网络恢复后可继续作答、自动保存或重新交卷。`);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteExam = async (id: string) => {
    if (!confirm('确定删除这套模拟试卷记录？（该试卷的答题记录与统计也将同步清理）')) return;
    await examApi.deleteExam(id);
    examDraftStorage.clear(userId, id);
    loadExams();
    loadTemplates();
    onRefreshCourse();
  };

  const formatClock = (secs: number) => {
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const updateAnswer = (itemId: string, value: string) => {
    const nextAnswers = { ...latestAnswersRef.current, [itemId]: value };
    latestAnswersRef.current = nextAnswers;
    setLocalAnswers(nextAnswers);
    scheduleAutoSave(nextAnswers, latestPhotosRef.current, latestFlagsRef.current);
  };

  const updateFlag = (itemId: string) => {
    const nextFlags = { ...latestFlagsRef.current, [itemId]: !latestFlagsRef.current[itemId] };
    latestFlagsRef.current = nextFlags;
    setLocalFlags(nextFlags);
    scheduleAutoSave(latestAnswersRef.current, latestPhotosRef.current, nextFlags);
  };

  const updatePhoto = (itemId: string, data: string) => {
    const nextPhotos = { ...latestPhotosRef.current, [itemId]: data };
    latestPhotosRef.current = nextPhotos;
    setPhotos(nextPhotos);
    scheduleAutoSave(latestAnswersRef.current, nextPhotos, latestFlagsRef.current);
  };

  const toggleMulti = (itemId: string, letter: string) => {
    const cur = new Set((localAnswers[itemId] || '').split('').filter(Boolean));
    if (cur.has(letter)) cur.delete(letter);
    else cur.add(letter);
    updateAnswer(itemId, Array.from(cur).sort().join(''));
  };

  const buildContextForMockQuestion = (qid: string) => {
    if (!activeExam) return null;
    const idx = activeExam.items.findIndex((it) => it.questionId === qid || it.question.id === qid);
    if (idx < 0) return null;
    const item = activeExam.items[idx];
    return buildMockExamQuestionContext({
      courseId: course.id,
      courseName: course.name,
      examId: activeExam.id,
      examTitle: activeExam.title,
      examStatus: activeExam.status,
      questionId: item.questionId,
      chapterId: item.question.chapterId || null,
      index: idx + 1,
      total: activeExam.items.length,
      userAnswerDraft: item.userAnswer || localAnswers[item.id] || null,
      userImageData: item.userImageData || photos[item.id] || null,
      typeLabel: QUESTION_TYPE_META[item.question.type]?.label || item.question.type,
      isCorrect: item.isCorrect,
      earnedScore: item.earnedScore,
      maxScore: item.maxScore,
    });
  };

  useRegisterAiPageContext({
    pageId: 'mock',
    pageTitle: '整套模拟考试',
    courseId: course.id,
    courseName: course.name,
    examId: activeExam?.id || null,
    examStatus: activeExam?.status || null,
    questionId: null,
    answerRevealed: false,
    currentAction: activeExam
      ? activeExam.status === 'in_progress'
        ? `正在进行正式模考：${activeExam.title}`
        : `查看模考成绩与解析：${activeExam.title}`
      : '模拟考试列表与组卷',
  });

  useRegisterQuestionContextResolver(buildContextForMockQuestion);

  const publishGuardModal = publishGuard ? (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
      <div className="w-full max-w-xl rounded-2xl border border-slate-200 bg-white shadow-2xl overflow-hidden">
        <div className="border-b border-amber-200 bg-amber-50 px-5 py-4">
          <div className="flex items-center gap-2 text-amber-900">
            <AlertTriangle className="h-5 w-5 shrink-0 text-amber-600" />
            <h3 className="text-sm font-extrabold">
              检测到本试卷包含 {publishGuard.preflight.unauthorizedPrivateCount} 道私人题目
            </h3>
          </div>
          <p className="mt-1.5 text-xs text-amber-800 leading-relaxed">
            {publishGuard.preflight.impactSummary}
          </p>
        </div>

        <div className="p-5 space-y-4 max-h-[65vh] overflow-y-auto">
          <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 text-xs">
            {publishGuard.preflight.privateQuestions.map((pq) => (
              <div key={pq.examItemId} className="p-3 flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-bold text-slate-800">第 {pq.idx + 1} 题</span>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                      {pq.typeLabel}
                    </span>
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
                      {pq.shareStatus === 'pending'
                        ? '审核中'
                        : pq.approvedPublicQuestionId
                          ? '已有已审公共副本'
                          : '私人题目'}
                    </span>
                  </div>
                  <div className="text-slate-600 truncate">{pq.stemPreview}</div>
                </div>
                <span
                  className={`shrink-0 text-[10px] font-semibold ${
                    pq.canReplaceWithPublic ? 'text-emerald-700' : 'text-rose-600'
                  }`}
                >
                  {pq.canReplaceWithPublic ? '有公共题可替换' : '暂无同型公共题'}
                </span>
              </div>
            ))}
          </div>

          <div className="rounded-xl border border-indigo-100 bg-indigo-50/50 p-3.5 space-y-2 text-xs text-slate-700">
            <div className="font-bold text-indigo-950">可选发布方式（原私人题目、个人历史作答与成绩均完整保留）：</div>
            <label className="flex items-start gap-2 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={publishGuard.authorizeChecked}
                onChange={(e) =>
                  setPublishGuard((prev) => (prev ? { ...prev, authorizeChecked: e.target.checked } : null))
                }
                className="mt-0.5 rounded border-slate-300"
              />
              <span>
                我明确授权将上述私人题目（仅题目本身，不含个人作答、照片、笔记与对话）提交至<strong>超级管理员审核</strong>，审核通过前保持私有。
              </span>
            </label>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 bg-slate-50 px-5 py-3.5 text-xs">
          <button
            type="button"
            onClick={() => setPublishGuard(null)}
            className="rounded-xl border border-slate-200 bg-white px-3.5 py-2 font-semibold text-slate-600 hover:bg-slate-100"
          >
            取消发布
          </button>
          <button
            type="button"
            disabled={!publishGuard.preflight.canReplaceAllWithPublic || publishingExamId === publishGuard.examId}
            onClick={() => void handleConfirmPublishGuard('replace_with_public')}
            className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2 font-bold text-emerald-800 hover:bg-emerald-100 disabled:opacity-40"
            title={
              publishGuard.preflight.canReplaceAllWithPublic
                ? '使用同题型公共题目替换私人题并发布共享模板'
                : '当前公共题库缺少足够的同题型替换题'
            }
          >
            用同题型公共题替换并发布
          </button>
          <button
            type="button"
            disabled={!publishGuard.authorizeChecked || publishingExamId === publishGuard.examId}
            onClick={() => void handleConfirmPublishGuard('submit_for_review')}
            className="rounded-xl bg-indigo-600 px-3.5 py-2 font-bold text-white hover:bg-indigo-700 disabled:opacity-40"
          >
            授权并提交超管审核
          </button>
        </div>
      </div>
    </div>
  ) : null;

  // === VIEW 1: Active Exam Paper (Taking, Read-Only Grading, or Graded Report) ===
  if (activeExam) {
    const isSubmitted = activeExam.status === 'submitted';
    const isGraded = activeExam.status === 'graded' || activeExam.status === 'partially_graded';
    const isReadOnly = isGraded || isSubmitted;
    const gradedItemCount = activeExam.items.filter((i) => i.gradingStatus !== 'not_graded').length;
    const pendingCount = activeExam.items.filter((i) => i.gradingStatus === 'pending_grade').length;
    const answeredCount = activeExam.items.filter(it => photos[it.id] || localAnswers[it.id]?.trim()).length;

    return (
      <div className="space-y-5">
        {/* Sticky Exam Header */}
        <div className="no-print sticky top-0 z-20 rounded-2xl border border-slate-200 bg-white/95 backdrop-blur-xs px-5 py-3.5 shadow-xs flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button
              onClick={() => {
                rememberActiveExam(null);
                setActiveExam(null);
                loadExams();
                loadTemplates();
              }}
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"
              title="返回模拟卷列表"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div>
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 className="text-sm font-bold text-slate-900">{activeExam.title}</h2>
                {activeExam.isPastExam && (
                  <span className="rounded-md bg-indigo-100 border border-indigo-200 px-2 py-0.5 text-[10px] font-bold text-indigo-800">
                    历年真题原卷
                  </span>
                )}
                {activeExam.examYear && (
                  <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                    {activeExam.examYear}{activeExam.paperVariant ? ` ${activeExam.paperVariant}卷` : ''}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                <span>
                  共 {activeExam.items.length} 题 · 总分 {activeExam.totalScore} 分 · 已答 {answeredCount}/{activeExam.items.length}
                </span>
                {(activeExam.reusedQuestionCount !== undefined || activeExam.generatedQuestionCount !== undefined) && (
                  <span className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-[11px] text-slate-600">
                    复用 {activeExam.reusedQuestionCount ?? 0} 题 · AI 新增 {activeExam.generatedQuestionCount ?? 0} 题
                    {(activeExam.generationTokens ?? 0) > 0 && ` · ${(activeExam.generationTokens ?? 0).toLocaleString()} Tokens`}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              data-testid="mock-sheet-toggle-btn"
              onClick={() => setExamSheetDrawerOpen((v) => !v)}
              className="xl:hidden inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              <ListChecks className="h-3.5 w-3.5 text-indigo-600 shrink-0" />
              答题卡 {answeredCount}/{activeExam.items.length}
            </button>
            {activeExam.templateId && activeExam.hasOriginalFile && (
              <button
                type="button"
                data-testid="active-exam-view-original-btn"
                onClick={() => setActivePaperViewerId(activeExam.templateId || null)}
                className={`inline-flex items-center gap-1 rounded-xl border px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 ${
                  activeExam.originalFileBlockedDuringExam
                    ? 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
                    : 'border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100'
                }`}
                title={
                  activeExam.originalFileBlockedDuringExam
                    ? '原卷含答案，正式考试期间已锁定原文件，交卷后开放查看'
                    : '查看原始试卷文件'
                }
              >
                {activeExam.originalFileBlockedDuringExam ? (
                  <Lock className="h-3.5 w-3.5" />
                ) : (
                  <FileSearch className="h-3.5 w-3.5" />
                )}
                {activeExam.originalFileBlockedDuringExam ? '原卷含答案(已锁)' : '查看原卷'}
              </button>
            )}
            {isSubmitted ? (
              <>
                <span className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-50 border border-indigo-200 px-3 py-1.5 text-xs font-bold text-indigo-700">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  AI 阅卷中（只读）· 已完成 {gradedItemCount}/{activeExam.items.length} 题
                </span>
                <button
                  type="button"
                  data-testid="mock-paper-discussion-btn"
                  onClick={() => setPaperDiscussionOpen((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
                    paperDiscussionOpen
                      ? 'border-indigo-500 bg-indigo-600 text-white'
                      : 'border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100'
                  }`}
                >
                  <MessageCircle className="h-3.5 w-3.5" />
                  全卷讨论
                  {examPaperCommentCount > 0 && (
                    <span className="rounded-full bg-white/25 px-1.5 text-[10px] font-bold tabular-nums">
                      {examPaperCommentCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void openExam(activeExam.id)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  立即刷新进度
                </button>
              </>
            ) : !isGraded ? (
              <>
                {secondsLeft !== null ? (
                  <div
                    className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-mono font-bold ${
                      secondsLeft <= 300 ? 'bg-rose-100 text-rose-700' : 'bg-slate-100 text-slate-800'
                    }`}
                  >
                    <Clock className="h-3.5 w-3.5 text-indigo-600" />
                    {formatClock(secondsLeft)}
                    {timerPaused && <span className="text-[10px] font-sans text-amber-700">(已暂停)</span>}
                    <button
                      onClick={() => void handleTogglePause()}
                      className="ml-1 text-slate-500 hover:text-slate-800"
                      title={timerPaused ? '恢复计时' : '暂停计时（持久保存）'}
                    >
                      {timerPaused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
                    </button>
                  </div>
                ) : (
                  <span className="rounded-xl bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-600">
                    自由练习模式（不限时）
                  </span>
                )}
                <span className="text-[11px] text-slate-500 hidden sm:inline">
                  {saveStatus === 'saving'
                    ? '自动保存中...'
                    : saveStatus === 'saved'
                      ? `✓ 已保存 ${lastSavedText}`
                      : saveStatus === 'conflict'
                        ? `⚠ 存在 ${draftConflicts.length} 题冲突待选择`
                        : saveStatus === 'error'
                          ? '⚠ 保存失败（已本地暂存）'
                          : recoveredLocalDraft
                            ? '已恢复离线草稿'
                            : ''}
                </span>
                <button
                  onClick={handleSaveDraft}
                  disabled={savingDraft || processingPhoto || submitting || draftConflicts.length > 0}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" /> {savingDraft ? '保存中...' : '立即保存'}
                </button>
                <button
                  onClick={handleSubmitExam}
                  disabled={submitting || processingPhoto || savingDraft || draftConflicts.length > 0}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                  {submitting ? 'AI 正在全卷阅卷...' : '交卷并 AI 评分'}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  data-testid="mock-paper-discussion-btn"
                  onClick={() => setPaperDiscussionOpen((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
                    paperDiscussionOpen
                      ? 'border-indigo-500 bg-indigo-600 text-white'
                      : 'border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100'
                  }`}
                >
                  <MessageCircle className="h-3.5 w-3.5" />
                  全卷讨论
                  {examPaperCommentCount > 0 && (
                    <span className="rounded-full bg-white/25 px-1.5 text-[10px] font-bold tabular-nums">
                      {examPaperCommentCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void handlePublishTemplate(activeExam.id, activeExam.title)}
                  disabled={publishingExamId === activeExam.id}
                  data-testid="publish-active-exam-template-btn"
                  className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
                >
                  {publishingExamId === activeExam.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Share2 className="h-3.5 w-3.5" />}
                  发布到课程试卷库
                </button>
                <a
                  href={`/api/exams/${activeExam.id}/export?answers=1`}
                  download={`${activeExam.title}-含解析.md`}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  <Download className="h-3.5 w-3.5" /> 导出 Markdown
                </a>
                <button
                  onClick={() => window.print()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                >
                  <Printer className="h-3.5 w-3.5" /> 打印 / 另存 PDF
                </button>
              </>
            )}
          </div>
        </div>

        {templateNotice && (
          <div className="no-print rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs text-emerald-800 flex items-center justify-between gap-2">
            <span>{templateNotice}</span>
            <button onClick={() => setTemplateNotice('')} className="text-emerald-600 hover:text-emerald-900 font-semibold">
              关闭
            </button>
          </div>
        )}

        {saveNotice && (
          <div className="no-print rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-2.5 text-xs text-indigo-800 flex items-center justify-between gap-2">
            <span>{saveNotice}</span>
            <button onClick={() => setSaveNotice('')} className="text-indigo-500 hover:text-indigo-800 font-semibold">
              关闭
            </button>
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">{error}</div>
        )}

        {/* Shared Paper-Level Discussion (Strictly unlocked ONLY after submit!) */}
        {isReadOnly && paperDiscussionOpen && (
          <div
            data-testid="mock-paper-discussion-panel"
            className="no-print overflow-hidden rounded-2xl border border-indigo-200/80 bg-white shadow-sm"
          >
            <div className="flex items-center justify-between border-b border-indigo-100 bg-indigo-50/70 px-4 py-2.5">
              <div className="flex items-center gap-2 text-xs font-bold text-indigo-900">
                <MessageCircle className="h-4 w-4 text-indigo-600" />
                <span>全卷讨论 · 《{activeExam.title}》</span>
                <span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-semibold text-indigo-600">
                  同套试卷用户共享
                </span>
              </div>
              <button
                type="button"
                onClick={() => setPaperDiscussionOpen(false)}
                className="rounded-lg p-1 text-indigo-500 hover:bg-indigo-100"
                title="收起全卷讨论"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="h-[380px]">
              <DiscussionPanel
                key={`paper-discussion-${activeExam.id}`}
                targetType="paper"
                examId={activeExam.id}
                userId={userId}
                focusCommentId={initialFocusCommentId}
                onCountChange={setExamPaperCommentCount}
              />
            </div>
          </div>
        )}

        {activeExam?.isPartialPaper && (
          <div
            data-testid="partial-paper-exam-disclaimer"
            className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900 flex items-start gap-2"
          >
            <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <strong>部分还原原卷说明：</strong>
              当前试卷缺少 {activeExam.missingQuestionCount || 0} 道原卷题目
              {activeExam.missingQuestionNumbers && activeExam.missingQuestionNumbers.length > 0
                ? `（${activeExam.missingQuestionNumbers.slice(0, 8).join('、')}${
                    activeExam.missingQuestionNumbers.length > 8 ? ' 等' : ''
                  }）`
                : ''}
              。本次考试满分为当前可作答题目合计 <strong>{activeExam.totalScore}</strong> 分
              {activeExam.originalTotalScore ? `（原卷完整满分 ${activeExam.originalTotalScore} 分）` : ''}
              ，得分不代表完整原卷成绩，绝未用 AI 自动补题。
            </div>
          </div>
        )}

        {/* Multi-Tab / Multi-Device Same-Question Conflict Resolution Panel */}
        {!isReadOnly && draftConflicts.length > 0 && (
          <div className="no-print rounded-2xl border-2 border-amber-300 bg-amber-50/90 p-5 space-y-4 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-amber-900">
                <AlertTriangle className="h-5 w-5 text-amber-600 shrink-0" />
                <div>
                  <h3 className="text-sm font-bold">
                    检测到 {draftConflicts.length} 道题在另一页面或设备同时被修改
                  </h3>
                  <p className="text-xs text-amber-800/90 mt-0.5">
                    其他不冲突的题目已自动保留并合并。以下冲突题目请逐题选择要保留的版本（不会自动覆盖）。
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleResolveConflicts()}
                disabled={resolvingConflicts}
                className="inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-50"
              >
                {resolvingConflicts && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                应用选择并同步草稿
              </button>
            </div>

            <div className="space-y-3">
              {draftConflicts.map((c) => {
                const qIndex = activeExam.items.findIndex((it) => it.id === c.itemId);
                const selectedChoice = conflictChoices[c.itemId] || 'local';
                const fieldLabels = c.fields.map((f) =>
                  f === 'answer' ? '文字答案' : f === 'photo' ? '手写照片' : '存疑标记'
                );
                return (
                  <div key={c.itemId} className="rounded-xl border border-amber-200 bg-white p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-xs font-bold text-slate-900">
                        第 {qIndex >= 0 ? qIndex + 1 : '?'} 题 · 冲突字段：{fieldLabels.join('、')}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(
                          [
                            ['local', '保留本机版本'],
                            ['server', '采用另一设备版本'],
                            ...(c.fields.includes('answer') ? ([['merge_text', '合并双方文字']] as const) : []),
                          ] as ReadonlyArray<readonly [ConflictResolutionChoice, string]>
                        ).map(([choiceKey, label]) => (
                          <button
                            key={choiceKey}
                            type="button"
                            onClick={() => setConflictChoices((prev) => ({ ...prev, [c.itemId]: choiceKey }))}
                            className={`rounded-lg border px-2.5 py-1 text-xs font-semibold transition ${
                              selectedChoice === choiceKey
                                ? 'border-indigo-600 bg-indigo-600 text-white'
                                : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                      <div className="rounded-lg border border-indigo-200 bg-indigo-50/40 p-3 space-y-1.5">
                        <div className="font-bold text-indigo-800">本机当前版本</div>
                        {c.fields.includes('answer') && (
                          <div className="whitespace-pre-wrap break-words text-slate-700 bg-white/80 rounded-md p-2 border border-indigo-100 max-h-28 overflow-auto">
                            {c.local.answer || '（空）'}
                          </div>
                        )}
                        {c.fields.includes('photo') && (
                          <div className="text-slate-600">照片：{c.local.photo ? '已上传本机照片' : '无照片'}</div>
                        )}
                        {c.fields.includes('flag') && (
                          <div className="text-slate-600">存疑标记：{c.local.flag ? '已标记存疑' : '未标记'}</div>
                        )}
                      </div>
                      <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-3 space-y-1.5">
                        <div className="font-bold text-emerald-800">另一页面 / 设备服务端版本</div>
                        {c.fields.includes('answer') && (
                          <div className="whitespace-pre-wrap break-words text-slate-700 bg-white/80 rounded-md p-2 border border-emerald-100 max-h-28 overflow-auto">
                            {c.server.answer || '（空）'}
                          </div>
                        )}
                        {c.fields.includes('photo') && (
                          <div className="text-slate-600">照片：{c.server.photo ? '已上传服务端照片' : '无照片'}</div>
                        )}
                        {c.fields.includes('flag') && (
                          <div className="text-slate-600">存疑标记：{c.server.flag ? '已标记存疑' : '未标记'}</div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Submitted Read-Only Real-Time Grading Progress Card (SSE + Polling Fallback) */}
        {isSubmitted && (
          <ExamGradingProgressCard
            exam={activeExam}
            onStatusUpdate={(snap) => {
              setActiveExam((prev) =>
                prev && prev.id === activeExam.id
                  ? {
                      ...prev,
                      status: snap.status,
                      earnedScore: snap.earnedScore ?? prev.earnedScore,
                      confirmedScore: snap.confirmedScore,
                      pendingMaxScore: snap.pendingMaxScore,
                      pendingGradeCount: snap.pendingGradeCount,
                      summaryStatus: snap.summaryStatus,
                      summaryError: snap.summaryError,
                      aiSummaryMarkdown: snap.aiSummaryMarkdown ?? prev.aiSummaryMarkdown,
                      gradingProgress: snap.gradingProgress,
                    }
                  : prev
              );
            }}
            onGradingSettled={() => {
              rememberActiveExam(null);
              void openExam(activeExam.id);
              loadExams();
              onRefreshCourse();
            }}
            onBackToList={() => {
              setActiveExam(null);
              loadExams();
            }}
          />
        )}

        {/* Graded Summary Banner (Scores immediately visible; AI Diagnostic Report decoupled in background!) */}
        {isGraded && (
          <div
            data-testid="exam-graded-summary-banner"
            className="rounded-2xl border border-indigo-200 bg-gradient-to-br from-indigo-50 via-white to-emerald-50/50 p-6 space-y-4"
          >
            {activeExam.gradingProgress?.jobStatus === 'needs_manual_review' && activeExam.gradingProgress.lastError && (
              <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs text-amber-900">
                <strong>阅卷恢复提示：</strong>
                {activeExam.gradingProgress.lastError}
              </div>
            )}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-indigo-100 pb-4">
              <div>
                <div className="text-xs font-semibold text-indigo-600">
                  {pendingCount > 0
                    ? `已确认得分 ${activeExam.confirmedScore ?? activeExam.earnedScore ?? 0} 分（尚有 ${pendingCount} 题 / ${activeExam.pendingMaxScore ?? 0} 分待批改，未计 0 分）`
                    : '全卷阅卷已完成 · 成绩已实时统计'}
                </div>
                <h3 className="text-xl font-bold text-slate-900 mt-0.5">{activeExam.title}</h3>
              </div>
              <div className="flex items-center gap-3">
                {pendingCount > 0 && (
                  <button
                    onClick={() => handleRegradePending()}
                    disabled={regrading}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-bold text-white hover:bg-amber-600 disabled:opacity-50"
                  >
                    {regrading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    重试 AI 批改 ({pendingCount} 题)
                  </button>
                )}
                <div className="flex items-baseline gap-1.5 rounded-2xl bg-white border border-indigo-100 px-5 py-3 shadow-xs">
                  <span className="text-3xl font-extrabold text-indigo-600 tabular-nums">{activeExam.earnedScore ?? 0}</span>
                  <span className="text-sm font-medium text-slate-400">/ {activeExam.totalScore} 分</span>
                  <span className="ml-2 rounded-full bg-indigo-100 px-2.5 py-0.5 text-xs font-bold text-indigo-700 tabular-nums">
                    {Math.round(((activeExam.earnedScore || 0) / Math.max(1, activeExam.totalScore)) * 100)}%
                  </span>
                </div>
              </div>
            </div>

            {/* Decoupled Post-Exam AI Diagnostic Report Section */}
            <div data-testid="exam-diagnostic-report-section" className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-slate-600">
                  <span>考后诊断与提分处方</span>
                  {activeExam.summaryStatus === 'generating' && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-indigo-100 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-700">
                      <Loader2 className="h-3 w-3 animate-spin" /> 后台生成中（不影响查阅成绩）
                    </span>
                  )}
                  {activeExam.summaryStatus === 'failed' && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800">
                      生成失败（不影响成绩）
                    </span>
                  )}
                </div>
                {activeExam.summaryStatus === 'failed' && (
                  <button
                    type="button"
                    onClick={() => void handleRetrySummary()}
                    disabled={retryingSummary}
                    className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-white px-2.5 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
                  >
                    {retryingSummary ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                    重试生成诊断报告
                  </button>
                )}
              </div>
              {activeExam.summaryStatus === 'failed' && activeExam.summaryError && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800">
                  {activeExam.summaryError}
                </div>
              )}
              {activeExam.aiSummaryMarkdown && (
                <RichContent content={activeExam.aiSummaryMarkdown} className="text-sm" />
              )}
            </div>
          </div>
        )}

        {/* Paper Grid: Full-width on Tablet/Mobile + Docked Answer Sheet on XL Desktop (>=1280px) */}
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
          <div className="xl:col-span-9 space-y-4 min-w-0">
            {activeExam.items.map((item, idx) => {
              const q = item.question;
              const ans = localAnswers[item.id] || '';
              const prevSection = idx > 0 ? activeExam.items[idx - 1].sectionTitle || '' : '';
              const showSectionBanner = Boolean(item.sectionTitle && item.sectionTitle !== prevSection);
              const isOutOfScope = Boolean(item.outOfScope || q.scopeStatus === 'out_of_scope');
              return (
                <React.Fragment key={item.id}>
                  {showSectionBanner && (
                    <div className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-bold text-white flex items-center justify-between">
                      <span>{item.sectionTitle}</span>
                      {activeExam.isPastExam && <span className="text-[10px] font-normal text-slate-300">原卷大题分组</span>}
                    </div>
                  )}
                  <div
                    id={`exam-q-${idx}`}
                    data-qid={item.questionId}
                    className="rounded-2xl border border-slate-200 bg-white p-6 space-y-4 scroll-mt-24"
                  >
                    <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="flex h-7 min-w-7 px-1.5 items-center justify-center rounded-lg bg-slate-900 text-xs font-bold text-white">
                          {activeExam.isPastExam && item.rawNumber ? item.rawNumber : idx + 1}
                        </span>
                        {activeExam.isPastExam && item.rawNumber && item.rawNumber !== String(idx + 1) && (
                          <span className="text-[10px] text-slate-400">（卷内第 {idx + 1} 题）</span>
                        )}
                        <span
                          className={`rounded-md border px-2 py-0.5 text-xs font-semibold ${
                            QUESTION_TYPE_META[q.type]?.color || 'bg-slate-100 text-slate-700'
                          }`}
                        >
                          {QUESTION_TYPE_META[q.type]?.label || q.type}
                        </span>
                        <span className="text-xs font-semibold text-slate-500">（{item.maxScore} 分）</span>
                        {isOutOfScope && (
                          <span className="rounded-md bg-amber-100 border border-amber-200 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                            超纲题（原卷保留）
                          </span>
                        )}
                      </div>

                    <div className="flex items-center gap-2">
                      {isGraded ? (
                        item.gradingStatus === 'pending_grade' ? (
                          <span className="inline-flex items-center gap-1 rounded-lg bg-amber-100 px-2.5 py-1 text-xs font-bold text-amber-800">
                            ⏳ 待批改（不计 0 分）
                          </span>
                        ) : (
                          <span
                            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold ${
                              item.isCorrect
                                ? 'bg-emerald-50 text-emerald-700'
                                : (item.earnedScore || 0) > 0
                                  ? 'bg-amber-50 text-amber-700'
                                  : 'bg-rose-50 text-rose-700'
                            }`}
                          >
                            {item.isCorrect ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
                            {item.gradingStatus === 'manual_graded' ? '人工自评 ' : '得分 '}
                            {item.earnedScore ?? 0} / {item.maxScore}
                          </span>
                        )
                      ) : isSubmitted ? (
                        item.gradingStatus !== 'not_graded' ? (
                          <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 px-2.5 py-1 text-xs font-bold text-emerald-700">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {item.gradingStatus === 'pending_grade' ? '待人工复核' : `已阅 ${item.earnedScore ?? 0} / ${item.maxScore}`}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 px-2.5 py-1 text-xs font-semibold text-indigo-700">
                            <Loader2 className="h-3 w-3 animate-spin" /> AI 阅卷中...
                          </span>
                        )
                      ) : (
                        <button
                          type="button"
                          onClick={() => updateFlag(item.id)}
                          className={`no-print inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium ${
                            localFlags[item.id]
                              ? 'bg-amber-100 text-amber-800'
                              : 'text-slate-400 hover:bg-slate-100 hover:text-slate-700'
                          }`}
                        >
                          <Flag className="h-3.5 w-3.5" /> {localFlags[item.id] ? '已标存疑' : '标记'}
                        </button>
                      )}
                    </div>
                  </div>

                  <RichContent content={q.stem} />
                  <StructuredTableRenderer
                    tables={q.structuredTables}
                    rawAnswerValue={ans}
                    onChangeAnswerValue={
                      !isReadOnly && q.type === 'fill_blank'
                        ? (nextVal) => updateAnswer(item.id, nextVal)
                        : undefined
                    }
                    readOnly={isReadOnly}
                    showAnswers={isGraded}
                  />
                  <QuestionMedia media={q.media} role={['shared_material', 'stem', 'sub_question']} hideAnswerMedia={!isGraded} />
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

                  {/* Options / Answer input */}
                  {!isReadOnly && (
                    <div className="no-print">
                      <HandwritingAnswerBar
                        userId={userId || 'anon'}
                        courseId={course.id}
                        question={q}
                        examId={activeExam.id}
                        examItemId={item.id}
                        combinedImageValue={photos[item.id] || ''}
                        textAnswer={ans}
                        currentAnswer={ans}
                        disabled={isReadOnly || submitting || savingDraft || processingPhoto}
                        isObjective={['single_choice', 'multiple_choice', 'true_false'].includes(q.type)}
                        timerText={
                          secondsLeft !== null
                            ? `${formatClock(secondsLeft)}${timerPaused ? ' (已暂停)' : ''}`
                            : null
                        }
                        questionNumberLabel={
                          activeExam.isPastExam && item.rawNumber ? `第 ${item.rawNumber} 题` : `第 ${idx + 1} 题`
                        }
                        questionIndex={idx}
                        totalQuestions={activeExam.items.length}
                        onRequestOpenWorkbench={(sheet, annotateMedia) => {
                          setFocusedExamItemIdx(idx);
                          setActiveWorkbench({
                            itemIndex: idx,
                            initialSheet: sheet,
                            annotateMedia: annotateMedia || null,
                          });
                        }}
                        onChangeCombinedImages={(encoded) => updatePhoto(item.id, encoded)}
                      />
                    </div>
                  )}

                  {q.type === 'single_choice' && (
                    <div className="space-y-2">
                      {q.options.map((opt, oi) => {
                        const letter = opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + oi);
                        const selected = ans === letter;
                        return (
                          <button
                            key={oi}
                            type="button"
                            disabled={isReadOnly}
                            onClick={() => updateAnswer(item.id, letter)}
                            className={`w-full flex items-start gap-3 rounded-xl border p-3 text-left text-sm transition ${
                              selected
                                ? 'border-indigo-500 bg-indigo-50/70'
                                : 'border-slate-200 hover:bg-slate-50'
                            } disabled:cursor-default`}
                          >
                            <span
                              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                                selected ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              {letter}
                            </span>
                            <div className="flex-1">
                              <RichContent content={opt.replace(/^[A-F][.、\s]+/i, '')} />
                              <QuestionMedia
                                media={q.media}
                                role="option"
                                optionKey={letter}
                                compact
                                hideAnswerMedia={!isGraded}
                              />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {q.type === 'multiple_choice' && (
                    <div className="space-y-2">
                      {q.options.map((opt, oi) => {
                        const letter = opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + oi);
                        const selected = ans.includes(letter);
                        return (
                          <button
                            key={oi}
                            type="button"
                            disabled={isReadOnly}
                            onClick={() => toggleMulti(item.id, letter)}
                            className={`w-full flex items-start gap-3 rounded-xl border p-3 text-left text-sm transition ${
                              selected ? 'border-violet-500 bg-violet-50/70' : 'border-slate-200 hover:bg-slate-50'
                            } disabled:cursor-default`}
                          >
                            <span
                              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-xs font-bold ${
                                selected ? 'bg-violet-600 text-white' : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              {letter}
                            </span>
                            <div className="flex-1">
                              <RichContent content={opt.replace(/^[A-F][.、\s]+/i, '')} />
                              <QuestionMedia
                                media={q.media}
                                role="option"
                                optionKey={letter}
                                compact
                                hideAnswerMedia={!isGraded}
                              />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {q.type === 'true_false' && (
                    <div className="grid grid-cols-2 gap-3">
                      {['正确', '错误'].map((val) => (
                        <button
                          key={val}
                          type="button"
                          disabled={isReadOnly}
                          onClick={() => updateAnswer(item.id, val)}
                          className={`rounded-xl border py-2.5 text-sm font-semibold ${
                            ans === val ? 'border-indigo-500 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-700'
                          }`}
                        >
                          {val}
                        </button>
                      ))}
                    </div>
                  )}

                  {q.type === 'material_analysis' && (q.subQuestions?.length || 0) > 0 && (
                    <MaterialAnalysisInput
                      subQuestions={q.subQuestions!}
                      rawValue={ans}
                      disabled={isReadOnly}
                      onChange={(nextJson) => updateAnswer(item.id, nextJson)}
                    />
                  )}

                  {!['single_choice', 'multiple_choice', 'true_false'].includes(q.type) &&
                    !(q.type === 'material_analysis' && (q.subQuestions?.length || 0) > 0) && (
                    <div className="space-y-1.5">
                      {!isReadOnly && (
                        <div className="flex justify-end no-print">
                          <button
                            type="button"
                            onClick={() => setPreviewMap((p) => ({ ...p, [item.id]: !p[item.id] }))}
                            className="inline-flex items-center gap-1 text-xs text-indigo-600 hover:underline"
                          >
                            <Eye className="h-3 w-3" /> {previewMap[item.id] ? '返回编辑' : '公式/代码预览'}
                          </button>
                        </div>
                      )}
                      {isReadOnly || previewMap[item.id] ? (
                        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-sm">
                          <div className="text-[11px] font-semibold text-slate-400 mb-1">你的作答：</div>
                          <RichContent content={ans || (photos[item.id] ? '见答卷照片' : '（未作答）')} />
                        </div>
                      ) : (
                        <textarea
                          rows={q.type === 'fill_blank' ? 2 : 5}
                          value={ans}
                          onChange={(e) => updateAnswer(item.id, e.target.value)}
                          placeholder="在此作答（支持 LaTeX 公式与代码块）..."
                          className="w-full rounded-xl border border-slate-300 p-3 text-sm font-mono focus:border-indigo-500 focus:outline-none"
                        />
                      )}
                    </div>
                  )}

                  {!['single_choice', 'multiple_choice', 'true_false'].includes(q.type) && !isReadOnly && (
                    <AnswerPhoto value={photos[item.id]} disabled={isReadOnly || submitting || savingDraft || processingPhoto}
                      hideThumbnails
                      onBusy={setProcessingPhoto}
                      onChange={data => updatePhoto(item.id, data)} />
                  )}
                  {/* Post-Submit Question Comment Unlock (while AI grading is still running) */}
                  {isSubmitted && (
                    <div className="no-print space-y-2 border-t border-slate-100 pt-2">
                      <button
                        type="button"
                        data-testid={`mock-question-comment-btn-${item.questionId}`}
                        onClick={() =>
                          setOpenQuestionComments((prev) => ({ ...prev, [item.questionId]: !prev[item.questionId] }))
                        }
                        className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
                          openQuestionComments[item.questionId]
                            ? 'border-indigo-500 bg-indigo-600 text-white'
                            : 'border-slate-200 bg-white text-slate-700 hover:border-indigo-300 hover:text-indigo-700'
                        }`}
                      >
                        <MessageCircle className="h-3.5 w-3.5" />
                        本题评论
                        {(examQuestionCommentCounts[item.questionId] || 0) > 0 && (
                          <span className="rounded-full bg-indigo-100 px-1.5 text-[10px] font-bold text-indigo-700 tabular-nums">
                            {examQuestionCommentCounts[item.questionId]}
                          </span>
                        )}
                      </button>
                      {openQuestionComments[item.questionId] && (
                        <div className="h-[340px] overflow-hidden rounded-xl border border-slate-200 bg-white">
                          <DiscussionPanel
                            key={`mock-q-sub-${item.questionId}`}
                            targetType="question"
                            targetId={item.questionId}
                            userId={userId}
                            compact
                            title={`第 ${item.rawNumber || idx + 1} 题公共评论`}
                            onCountChange={(cnt) =>
                              setExamQuestionCommentCounts((prev) =>
                                prev[item.questionId] === cnt ? prev : { ...prev, [item.questionId]: cnt }
                              )
                            }
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {/* Graded Feedback & Standard Answer */}
                  {isGraded && (
                    <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-4 space-y-3 text-sm">
                      <SubmittedHandwritingGallery
                        encodedImages={photos[item.id] || item.userImageData}
                        title="你的手写 / 拍照答卷"
                      />
                      {item.gradingStatus === 'pending_grade' && (
                        <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 space-y-2 text-xs">
                          <div className="font-bold text-amber-900">
                            AI 批改暂未完成（本题未判 0 分，不会影响掌握率或错题本）。你可以重试 AI 批改，或直接对照下方标准答案人工自评：
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              onClick={() => handleRegradePending(item.id)}
                              disabled={regrading}
                              className="rounded-lg bg-amber-500 px-3 py-1 font-bold text-white hover:bg-amber-600 disabled:opacity-50"
                            >
                              重试 AI 批改此题
                            </button>
                            <span className="text-slate-500">或人工自评：</span>
                            <input
                              type="number"
                              min={0}
                              max={item.maxScore}
                              step={0.5}
                              value={manualScoreDraft[item.id] ?? Math.round(item.maxScore * 0.8)}
                              onChange={(e) => setManualScoreDraft((p) => ({ ...p, [item.id]: Number(e.target.value) }))}
                              className="w-20 rounded-lg border border-slate-300 bg-white px-2 py-1 font-bold"
                            />
                            <span className="text-slate-500">/ {item.maxScore} 分</span>
                            <input
                              type="text"
                              value={manualNoteDraft[item.id] || ''}
                              onChange={(e) => setManualNoteDraft((p) => ({ ...p, [item.id]: e.target.value }))}
                              placeholder="自评备注(可选)"
                              className="flex-1 min-w-[140px] rounded-lg border border-slate-300 bg-white px-2.5 py-1"
                            />
                            <button
                              onClick={() => handleManualGradeItem(item.id, item.maxScore)}
                              className="rounded-lg bg-indigo-600 px-3 py-1 font-bold text-white hover:bg-indigo-700"
                            >
                              保存自评
                            </button>
                          </div>
                        </div>
                      )}

                      {q.type === 'material_analysis' && (q.subQuestions?.length || 0) > 0 && (
                        <MaterialSubScoresView
                          subQuestions={q.subQuestions!}
                          subScores={item.subScores}
                          showReferenceAnswers={true}
                        />
                      )}

                      {item.aiFeedbackMarkdown && (
                        <div>
                          <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                            <div className="text-xs font-bold text-indigo-700">阅卷点评</div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {item.gradingBasis?.methodLabel && (
                                <span
                                  data-testid="item-grading-tier-badge"
                                  className="rounded-full bg-white border border-slate-200 px-2 py-0.5 text-[10px] font-semibold text-slate-600"
                                >
                                  {item.gradingBasis.methodLabel}
                                  {item.gradingDurationMs !== null && item.gradingDurationMs !== undefined
                                    ? ` · ${item.gradingDurationMs < 1000 ? `${item.gradingDurationMs}ms` : `${(item.gradingDurationMs / 1000).toFixed(1)}s`}`
                                    : ''}
                                </span>
                              )}
                              {(item.appealRevisionCount || 0) > 0 && item.originalEarnedScore !== null && item.originalEarnedScore !== undefined && (
                                <span className="rounded-full bg-emerald-100 border border-emerald-200 px-2 py-0.5 text-[10px] font-bold text-emerald-700">
                                  盲审修订（原 {item.originalEarnedScore} → {item.earnedScore} 分）
                                </span>
                              )}
                            </div>
                          </div>
                          <RichContent content={item.aiFeedbackMarkdown} className="text-xs" />
                        </div>
                      )}

                      {item.rubricBreakdown.length > 0 && (
                        <div className="rounded-lg bg-white p-3 border border-slate-200/80 space-y-1">
                          <div className="text-[11px] font-bold text-slate-500">采分点细则</div>
                          {item.rubricBreakdown.map((rb, rIdx) => (
                            <div key={rIdx} className="flex justify-between gap-2 text-xs">
                              <span className="text-slate-700">
                                • {rb.point} <span className="text-slate-400">({rb.comment})</span>
                              </span>
                              <span className="font-semibold text-indigo-700 shrink-0">
                                {rb.earned}/{rb.max}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="border-t border-slate-200 pt-2.5">
                        <div className="text-xs font-bold text-emerald-700 mb-1">标准答案</div>
                        <RichContent content={q.answer || ''} className="text-xs" />
                        <QuestionMedia media={q.media} role="reference_answer" />
                        <ReferenceDiagram key={q.id} question={q} />
                      </div>

                      {(item.knowledgeReviewMarkdown || q.explanation || onDemandExplanations[item.id]) ? (
                        <div className="border-t border-slate-200 pt-2.5">
                          <div className="text-xs font-bold text-slate-600 mb-1">解析与知识点回顾</div>
                          <RichContent
                            content={onDemandExplanations[item.id] || q.explanation || item.knowledgeReviewMarkdown || ''}
                            className="text-xs"
                          />
                          <QuestionMedia media={q.media} role="explanation" />
                        </div>
                      ) : item.gradingBasis?.canGenerateDetail ? (
                        <div className="border-t border-slate-200 pt-2.5">
                          <button
                            type="button"
                            onClick={() => void handleGenerateItemExplanation(item)}
                            disabled={explainingItems[item.id]}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
                          >
                            {explainingItems[item.id] ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Sparkles className="h-3.5 w-3.5" />
                            )}
                            按需生成详细解题讲解
                          </button>
                        </div>
                      ) : null}

                      <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex-1 min-w-[260px]">
                          <QuestionVerifyBar
                            question={q}
                            isAdmin={isAdmin}
                            hasExternalTiku={hasExternalTiku}
                            onQuestionUpdated={(updated) => {
                              setActiveExam((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      items: prev.items.map((it) =>
                                        it.questionId === updated.id
                                          ? {
                                              ...it,
                                              question: {
                                                ...it.question,
                                                answer: updated.answer,
                                                explanation: updated.explanation,
                                                verifiedStatus: updated.verifiedStatus,
                                                verifyNote: updated.verifyNote,
                                              },
                                            }
                                          : it
                                      ),
                                    }
                                  : prev
                              );
                            }}
                          />
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <button
                            type="button"
                            data-testid={`mock-question-comment-btn-${item.questionId}`}
                            onClick={() =>
                              setOpenQuestionComments((prev) => ({ ...prev, [item.questionId]: !prev[item.questionId] }))
                            }
                            className={`no-print inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-bold whitespace-nowrap shrink-0 transition ${
                              openQuestionComments[item.questionId]
                                ? 'border-indigo-500 bg-indigo-600 text-white'
                                : 'border-indigo-200 bg-white text-indigo-700 hover:bg-indigo-50'
                            }`}
                          >
                            <MessageCircle className="h-3.5 w-3.5 shrink-0" />
                            本题评论
                            {(examQuestionCommentCounts[item.questionId] || 0) > 0 && (
                              <span
                                className={`rounded-full px-1.5 text-[10px] font-bold tabular-nums ${
                                  openQuestionComments[item.questionId]
                                    ? 'bg-white/25 text-white'
                                    : 'bg-indigo-100 text-indigo-700'
                                }`}
                              >
                                {examQuestionCommentCounts[item.questionId]}
                              </span>
                            )}
                          </button>
                          <button
                            type="button"
                            data-testid="mock-grade-appeal-btn"
                            onClick={() =>
                              setAppealTarget({
                                questionId: item.questionId,
                                questionLabel: `第 ${item.rawNumber || idx + 1} 题`,
                                examId: activeExam.id,
                                examItemId: item.id,
                                currentScore: item.earnedScore,
                                originalScore: item.originalEarnedScore ?? item.earnedScore,
                                maxScore: item.maxScore,
                                isObjective: ['single_choice', 'multiple_choice', 'true_false'].includes(q.type),
                              })
                            }
                            className="no-print inline-flex items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-800 hover:bg-amber-100 whitespace-nowrap shrink-0"
                            title="发起独立 AI 盲审复核标准答案或我的得分"
                          >
                            <Scale className="h-3.5 w-3.5 shrink-0" /> 对评分有异议
                          </button>
                          <button
                            type="button"
                            data-testid="mock-ask-teacher-btn"
                            onClick={() =>
                              openTeacher({
                                targetQuestionId: item.questionId,
                                pageContextOverride: buildContextForMockQuestion(item.questionId) || undefined,
                              })
                            }
                            className="no-print inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700 whitespace-nowrap shrink-0"
                            title="唤起 AI 私人老师精讲本题"
                          >
                            <MessageSquareText className="h-3.5 w-3.5 shrink-0" /> 问AI
                          </button>
                        </div>
                      </div>

                      {openQuestionComments[item.questionId] && (
                        <div
                          data-testid={`mock-question-comment-panel-${item.questionId}`}
                          className="no-print mt-2 h-[360px] overflow-hidden rounded-xl border border-indigo-200/70 bg-white"
                        >
                          <DiscussionPanel
                            key={`mock-q-graded-${item.questionId}`}
                            targetType="question"
                            targetId={item.questionId}
                            userId={userId}
                            compact
                            title={`第 ${item.rawNumber || idx + 1} 题公共评论（与专项刷题互通）`}
                            onCountChange={(cnt) =>
                              setExamQuestionCommentCounts((prev) =>
                                prev[item.questionId] === cnt ? prev : { ...prev, [item.questionId]: cnt }
                              )
                            }
                          />
                        </div>
                      )}
                    </div>
                  )}
                  </div>
                </React.Fragment>
              );
            })}
          </div>

          {/* Right Answer Sheet Navigator (Docked on XL >=1280px; Overlay Drawer on Tablet/Mobile) */}
          <div className="no-print hidden xl:block xl:col-span-3">
            <div className="sticky top-24 rounded-2xl border border-slate-200 bg-white p-4 pb-16 space-y-3">
              <div className="text-xs font-bold text-slate-800">答题卡 ({answeredCount}/{activeExam.items.length})</div>
              <div className="grid grid-cols-5 gap-2">
                {activeExam.items.map((item, idx) => {
                  const answered = Boolean(photos[item.id] || localAnswers[item.id]?.trim());
                  const flagged = localFlags[item.id];
                  let cls = 'bg-slate-50 text-slate-600 border border-slate-200/80 hover:bg-slate-100';
                  if (isGraded) {
                    cls = item.isCorrect
                      ? 'bg-emerald-50 text-emerald-800 border border-emerald-300'
                      : (item.earnedScore || 0) > 0
                        ? 'bg-amber-50 text-amber-800 border border-amber-300'
                        : 'bg-rose-50 text-rose-800 border border-rose-300';
                  } else if (flagged) {
                    cls = 'bg-amber-50 text-amber-800 border border-amber-300';
                  } else if (answered) {
                    cls = 'bg-indigo-50 text-indigo-800 border border-indigo-300';
                  }
                  return (
                    <a
                      key={item.id}
                      href={`#exam-q-${idx}`}
                      onClick={() => setFocusedExamItemIdx(idx)}
                      className={`flex h-9 items-center justify-center rounded-lg text-xs font-bold tabular-nums transition ${cls} ${
                        focusedExamItemIdx === idx ? 'ring-2 ring-indigo-600 ring-offset-1' : ''
                      }`}
                    >
                      {idx + 1}
                    </a>
                  );
                })}
              </div>
              <div className="pt-2 border-t border-slate-100 text-[11px] text-slate-500 flex flex-wrap gap-2">
                {!isGraded ? (
                  <>
                    <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-xs bg-indigo-100 border border-indigo-400" /> 已答</span>
                    <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-xs bg-amber-100 border border-amber-400" /> 存疑</span>
                    <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-xs bg-slate-100 border border-slate-300" /> 未答</span>
                  </>
                ) : (
                  <>
                    <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-xs bg-emerald-100 border border-emerald-400" /> 达标</span>
                    <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-xs bg-amber-100 border border-amber-400" /> 部分</span>
                    <span className="inline-flex items-center gap-1"><i className="h-2.5 w-2.5 rounded-xs bg-rose-100 border border-rose-400" /> 失分</span>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Tablet/Mobile Overlay Answer Sheet Drawer */}
        {examSheetDrawerOpen && (
          <div data-testid="mock-sheet-drawer" className="no-print xl:hidden fixed inset-0 z-[70] flex justify-end">
            <div className="flex-1 bg-slate-900/35 backdrop-blur-[1px]" onClick={() => setExamSheetDrawerOpen(false)} />
            <div className="w-[312px] max-w-[88vw] bg-white h-full shadow-2xl border-l border-slate-200 flex flex-col">
              <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
                <span className="text-xs font-bold text-slate-900">
                  答题卡 ({answeredCount}/{activeExam.items.length})
                </span>
                <button
                  type="button"
                  onClick={() => setExamSheetDrawerOpen(false)}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-4 space-y-3">
                <div className="grid grid-cols-5 gap-2">
                  {activeExam.items.map((item, idx) => {
                    const answered = Boolean(photos[item.id] || localAnswers[item.id]?.trim());
                    const flagged = localFlags[item.id];
                    let cls = 'bg-slate-50 text-slate-600 border border-slate-200/80';
                    if (isGraded) {
                      cls = item.isCorrect
                        ? 'bg-emerald-50 text-emerald-800 border border-emerald-300'
                        : (item.earnedScore || 0) > 0
                          ? 'bg-amber-50 text-amber-800 border border-amber-300'
                          : 'bg-rose-50 text-rose-800 border border-rose-300';
                    } else if (flagged) {
                      cls = 'bg-amber-50 text-amber-800 border border-amber-300';
                    } else if (answered) {
                      cls = 'bg-indigo-50 text-indigo-800 border border-indigo-300';
                    }
                    return (
                      <a
                        key={item.id}
                        href={`#exam-q-${idx}`}
                        onClick={() => {
                          setFocusedExamItemIdx(idx);
                          setExamSheetDrawerOpen(false);
                        }}
                        className={`flex h-9 items-center justify-center rounded-lg text-xs font-bold tabular-nums transition ${cls} ${
                          focusedExamItemIdx === idx ? 'ring-2 ring-indigo-600 ring-offset-1' : ''
                        }`}
                      >
                        {idx + 1}
                      </a>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}

        {publishGuardModal}
        {activePaperViewerId && (
          <OriginalPaperViewerModal
            templateId={activePaperViewerId}
            onClose={() => setActivePaperViewerId(null)}
          />
        )}

        {appealTarget && (
          <GradeAppealModal
            open={true}
            onClose={() => setAppealTarget(null)}
            questionId={appealTarget.questionId}
            questionLabel={appealTarget.questionLabel}
            examId={appealTarget.examId}
            examItemId={appealTarget.examItemId}
            currentScore={appealTarget.currentScore}
            originalScore={appealTarget.originalScore}
            maxScore={appealTarget.maxScore}
            isObjective={appealTarget.isObjective}
            onRevisionApplied={() => {
              void openExam(activeExam.id);
              loadExams();
              onRefreshCourse();
            }}
          />
        )}

        {/* Single Persistent Lifted Exam Handwriting Workbench — stays open seamlessly across question switches! */}
        {!isReadOnly && activeWorkbench && activeExam.items[activeWorkbench.itemIndex] && (() => {
          const wbIdx = activeWorkbench.itemIndex;
          const wbItem = activeExam.items[wbIdx];
          const wbQ = wbItem.question;
          const wbIsObj = ['single_choice', 'multiple_choice', 'true_false'].includes(wbQ.type);
          const wbAllImages = decodeAnswerImagesPayload(photos[wbItem.id] || '');
          const wbPrevSet = liftedHwExportMapRef.current.get(wbItem.id) || new Set<string>();
          const wbExtraPhoto = wbAllImages.find((img) => !wbPrevSet.has(img)) || '';
          const navigateExamItem = (nextIdx: number) => {
            if (nextIdx < 0 || nextIdx >= activeExam.items.length) return;
            setFocusedExamItemIdx(nextIdx);
            setActiveWorkbench((prev) =>
              prev ? { ...prev, itemIndex: nextIdx, annotateMedia: null } : null
            );
            window.requestAnimationFrame(() => {
              document.getElementById(`exam-q-${nextIdx}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
          };
          return (
            <Suspense
              fallback={
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 text-white text-sm gap-2">
                  <Loader2 className="h-5 w-5 animate-spin" /> 加载手写板...
                </div>
              }
            >
              <LazyExamHandwritingWorkbenchModal
                userId={userId || 'anon'}
                courseId={course.id}
                question={wbQ}
                examId={activeExam.id}
                examItemId={wbItem.id}
                initialSheet={activeWorkbench.initialSheet}
                initialAnnotateMedia={activeWorkbench.annotateMedia}
                textAnswer={localAnswers[wbItem.id] || ''}
                currentAnswer={localAnswers[wbItem.id] || ''}
                onSelectObjectiveAnswer={(nextAns) => updateAnswer(wbItem.id, nextAns)}
                extraPhotoDataUrl={wbExtraPhoto}
                timerText={
                  secondsLeft !== null
                    ? `${formatClock(secondsLeft)}${timerPaused ? ' (已暂停)' : ''}`
                    : null
                }
                questionNumberLabel={
                  activeExam.isPastExam && wbItem.rawNumber ? `第 ${wbItem.rawNumber} 题` : `第 ${wbIdx + 1} 题`
                }
                questionIndex={wbIdx}
                totalQuestions={activeExam.items.length}
                allowFormalAnswer={!wbIsObj && !submitting && !savingDraft}
                studyContext={{ studyMode: 'formal_exam' }}
                onPrevQuestion={wbIdx > 0 ? () => navigateExamItem(wbIdx - 1) : undefined}
                onNextQuestion={wbIdx < activeExam.items.length - 1 ? () => navigateExamItem(wbIdx + 1) : undefined}
                onApplyFormalImages={(imgs, meta) => {
                  const targetId = meta.targetExamItemId || wbItem.id;
                  const existingAll = decodeAnswerImagesPayload(latestPhotosRef.current[targetId] || '');
                  const prevExported = liftedHwExportMapRef.current.get(targetId) || new Set<string>();
                  const preserved = existingAll.filter((img) => !prevExported.has(img));
                  liftedHwExportMapRef.current.set(targetId, new Set(imgs));
                  const merged = [...imgs, ...preserved].slice(0, 6);
                  updatePhoto(targetId, encodeAnswerImagesPayload(merged));
                }}
                onClose={() => setActiveWorkbench(null)}
              />
            </Suspense>
          );
        })()}
      </div>
    );
  }

  // === VIEW 2: Past Papers / Smart Generator / Exam History Tabs ===
  const totalScore = course.examBlueprint.sections.reduce((s, x) => s + x.count * x.scorePerQuestion, 0);
  const totalCount = course.examBlueprint.sections.reduce((s, x) => s + x.count, 0);
  const pastPaperCount = pastPaperTotalCount ?? templates.filter((t) => t.isPastExam).length;
  const mockTemplates = templates.filter((t) => !t.isPastExam);

  return (
    <div className="space-y-5">
      {/* Top Tab Bar: 历年真题 | 智能组卷 | 考试记录 */}
      <div className="rounded-2xl border border-slate-200 bg-white px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <ClipboardList className="h-5 w-5 text-violet-600" />
          <h1 className="text-lg font-extrabold text-slate-900">整套模拟考试与历年真题</h1>
        </div>
        <div role="tablist" className="inline-flex rounded-xl border border-slate-200 bg-slate-100 p-1 gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'past_papers'}
            data-testid="mock-tab-past-papers"
            onClick={() => setSubTab('past_papers')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-bold transition ${
              subTab === 'past_papers'
                ? 'bg-white text-indigo-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <FileText className="h-3.5 w-3.5" />
            历年真题
            <span className="rounded-full bg-indigo-100 px-1.5 py-0.2 text-[10px] font-extrabold text-indigo-700">
              {pastPaperCount}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'smart_generate'}
            data-testid="mock-tab-smart-generate"
            onClick={() => setSubTab('smart_generate')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-bold transition ${
              subTab === 'smart_generate'
                ? 'bg-white text-violet-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Sparkles className="h-3.5 w-3.5" />
            智能组卷
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'history'}
            data-testid="mock-tab-history"
            onClick={() => setSubTab('history')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-bold transition ${
              subTab === 'history'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <History className="h-3.5 w-3.5" />
            考试记录
            <span className="rounded-full bg-slate-200 px-1.5 py-0.2 text-[10px] font-bold text-slate-700">
              {exams.length}
            </span>
          </button>
        </div>
      </div>

      {subTab === 'past_papers' && (
        <PastPapersTabView
          course={course}
          userId={userId || ''}
          templates={templates}
          isAdmin={isAdmin}
          startingTemplateId={startingTemplateId}
          onStartExam={(tpl, prefTiming, opts) => void handleStartFromTemplate(tpl, prefTiming, opts)}
          onStartDrill={(tpl, mode) => onStartPastPaperDrill?.(tpl, mode)}
          onToggleVerify={(tpl) => void handleToggleTemplateVerify(tpl)}
          onRefreshTemplates={() => {
            invalidatePastPaperListCache(course.id);
            loadTemplates();
            loadExams();
          }}
          onOpenImportWithMaterial={onOpenImportWithMaterial}
          onTotalCountChange={setPastPaperTotalCount}
        />
      )}

      {subTab === 'smart_generate' && (
        <div className="space-y-6">
          {/* Generator Card */}
          <div className="rounded-2xl border border-slate-200 bg-white p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <Sparkles className="h-5 w-5 text-violet-600" />
                  <h2 className="text-lg font-bold text-slate-900">智能蓝图模拟组卷</h2>
                </div>
                <p className="text-xs text-slate-500 mt-1">
                  严格遵循你在「资料中心」设定的题型与分值蓝图，支持智能混合、共享题库和 AI 全新原创三种模式。
                </p>
              </div>
              <button
                onClick={onGoMaterials}
                className="text-xs font-semibold text-indigo-600 hover:underline shrink-0"
              >
                调整试卷题型蓝图 →
              </button>
            </div>

        {/* Blueprint Preview Pills */}
        <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
            <span className="text-xs font-bold text-slate-700">当前试卷蓝图结构</span>
            <span className="text-xs text-slate-500">
              共 <strong>{totalCount}</strong> 题 · 满分 <strong className="text-indigo-700">{totalScore}</strong> 分 · 限时{' '}
              <strong>{course.examBlueprint.durationMinutes}</strong> 分钟
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            {course.examBlueprint.sections.map((sec, i) => {
              const pf = preflight?.sections[i];
              return (
                <span
                  key={i}
                  className={`rounded-lg border px-3 py-1.5 text-xs ${
                    pf && pf.gap > 0 ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-slate-200 bg-white text-slate-700'
                  }`}
                >
                  <strong>{sec.label}</strong> {sec.count}题 × {sec.scorePerQuestion}分
                  {pf && (
                    <span className="ml-1.5 text-[11px] opacity-80">
                      (考纲可用 {pf.availableInScope}{pf.gap > 0 ? ` · 缺${pf.gap}` : ' ✓'})
                    </span>
                  )}
                </span>
              );
            })}
          </div>
          {preflight && (
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] pt-2 border-t border-slate-200/70">
              <span className={preflight.canBuildCompleteFromBank ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
                {preflight.canBuildCompleteFromBank
                  ? `✓ 本地考纲题库已满足完整 ${preflight.blueprintTotalScore} 分组卷要求（自动过滤超纲与重复题）`
                  : `⚠️ 纯本地题库尚缺 ${preflight.totalGap} 题，建议使用「智能混合组卷」由 AI 按考纲补齐缺口`}
              </span>
              <label className="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={preferUnpracticed}
                  onChange={(e) => setPreferUnpracticed(e.target.checked)}
                  className="rounded border-slate-300"
                />
                优先抽取未做过题目
              </label>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div className="md:col-span-3">
            <label className="block text-xs font-medium text-slate-600 mb-1">试卷名称（可选）</label>
            <input
              type="text"
              value={customTitle}
              onChange={(e) => setCustomTitle(e.target.value)}
              placeholder={`《${course.name}》期末全真模拟卷 A`}
              className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm"
            />
          </div>
          <div className="md:col-span-3">
            <label className="block text-xs font-medium text-slate-600 mb-1">智能组卷模式</label>
            <select
              data-testid="mock-source-mode-select"
              value={sourceMode}
              onChange={(e) => setSourceMode(e.target.value as typeof sourceMode)}
              className="w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm bg-white"
            >
              <option value="hybrid">智能混合组卷（推荐默认：复用题库 + AI补齐）</option>
              <option value="bank_only">共享题库组卷（0 出题 Token）</option>
              <option value="ai_fresh">AI 全新原创组卷</option>
            </select>
          </div>
          <div className="md:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1">AI 补题归属</label>
            <select
              data-testid="mock-share-policy-select"
              value={sharePolicy}
              onChange={(e) => setSharePolicy(e.target.value as QuestionSharePolicy)}
              disabled={sourceMode === 'bank_only'}
              className="w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm bg-white disabled:opacity-50"
            >
              <option value="course_shared">同课程共享（默认省 Token）</option>
              <option value="private">仅自己使用（私人题库）</option>
            </select>
          </div>
          <div className="md:col-span-2">
            <label className="block text-xs font-medium text-slate-600 mb-1">计时规则</label>
            <select
              value={timingMode}
              onChange={(e) => setTimingMode(e.target.value as 'timed' | 'untimed')}
              className="w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm bg-white"
            >
              <option value="timed">限时模考</option>
              <option value="untimed">不限时练习</option>
            </select>
          </div>
          <div className="md:col-span-2">
            <button
              onClick={handleGenerateMock}
              disabled={generating}
              data-testid="mock-generate-btn"
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-violet-600 px-3.5 py-2.5 text-sm font-semibold text-white hover:bg-violet-700 disabled:opacity-50"
            >
              {generating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              {generating ? '组卷中...' : '生成并开考'}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-indigo-50/60 border border-indigo-100 px-3.5 py-2 text-[11px] text-indigo-800">
          <span>
            💡 <strong>AI 费用与共享说明：</strong>
            优先复用同课程未做过的高质量题库（0 出题 Token），仅缺口部分调用 AI 补题并向发起人计费；默认进入本课程共享候选题库，其他同学复用免重复出题。
          </span>
        </div>

        {templateNotice && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs text-emerald-800 flex items-center justify-between gap-2">
            <span>{templateNotice}</span>
            <button onClick={() => setTemplateNotice('')} className="text-emerald-600 hover:text-emerald-900 font-semibold">
              关闭
            </button>
          </div>
        )}

        {generating && (
          <div className="rounded-xl bg-violet-50 border border-violet-200 px-4 py-3 text-xs text-violet-800">
            AI 正在按大题逐段命制整套试卷（含标准答案、采分点与公式排版），大卷通常需要 20~50 秒，请耐心等待...
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">{error}</div>
        )}
      </div>

      {/* Shared Course Mock Exam Paper Library */}
      <div data-testid="course-exam-template-library" className="rounded-2xl border border-slate-200 bg-white overflow-hidden">
        <div className="border-b border-slate-100 px-6 py-4 flex flex-wrap items-center justify-between gap-2 bg-slate-50/60">
          <div className="flex items-center gap-2">
            <Library className="h-4 w-4 text-indigo-600" />
            <h2 className="text-base font-bold text-slate-900">课程共享模拟试卷库 ({mockTemplates.length})</h2>
            <span className="rounded-full bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
              同课程共享 · 独立作答 · 0 出题 Token
            </span>
          </div>
          <span className="text-xs text-slate-500">
            历年真题原卷已独立归类至「历年真题」标签页；所有作答与成绩完全个人隔离
          </span>
        </div>

        {mockTemplates.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-400">
            本课程模拟试卷库暂无共享模拟卷模板。你可以先生成一套模拟卷，在「考试记录」中点击「发布到试卷库」分享给同课程同学复用。
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {mockTemplates.map((tpl) => {
              const diffLabel = tpl.difficultyLabel === 'easy' ? '基础' : tpl.difficultyLabel === 'hard' ? '拔高' : '中等';
              const kindMeta = getTemplatePaperKindMeta(tpl);
              const isVerified = tpl.verifiedStatus === 'human_verified' || tpl.verifiedStatus === 'ai_reviewed';
              return (
                <div
                  key={tpl.id}
                  data-testid={`exam-template-row-${tpl.id}`}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-6 py-4 hover:bg-slate-50/70"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-bold text-slate-900">{tpl.title}</span>
                      {isVerified ? (
                        <span className="inline-flex items-center gap-0.5 rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-bold text-emerald-700">
                          <ShieldCheck className="h-3 w-3" /> {tpl.verifiedStatus === 'human_verified' ? '人工已核验' : 'AI 已复核'}
                        </span>
                      ) : (
                        <span className="rounded-md bg-amber-50 border border-amber-200 px-2 py-0.5 text-[10px] font-semibold text-amber-700">
                          待核验
                        </span>
                      )}
                      <span className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold ${kindMeta.badgeClass}`}>
                        {kindMeta.label} · {diffLabel}
                      </span>
                      {tpl.myAttemptCount > 0 && (
                        <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
                          我已考 {tpl.myAttemptCount} 次{tpl.myBestScore !== null ? ` · 最高 ${tpl.myBestScore}/${tpl.totalScore}` : ''}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                      <span>共 {tpl.questionCount} 题 · 满分 {tpl.totalScore} 分 · 限时 {tpl.durationMinutes} 分钟</span>
                      <span>已有 {tpl.usageCount} 人次开考</span>
                      <span>发布者：{tpl.creatorName || '同学共享'}</span>
                    </div>
                    {tpl.scopeCoverage && (
                      <div className="text-[11px] text-slate-400">
                        考纲覆盖：考纲内 {tpl.scopeCoverage.inScopeCount} 题 · 已核验 {tpl.scopeCoverage.verifiedCount} 题 · 覆盖 {tpl.scopeCoverage.kpCount} 个考点
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {isAdmin && (
                      <button
                        type="button"
                        onClick={() => void handleToggleTemplateVerify(tpl)}
                        className="rounded-xl border border-slate-200 px-2.5 py-1.5 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
                      >
                        {tpl.verifiedStatus === 'human_verified' ? '取消核验' : '标为已核验'}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={startingTemplateId === tpl.id}
                      data-testid={`start-template-btn-${tpl.id}`}
                      onClick={() => void handleStartFromTemplate(tpl)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {startingTemplateId === tpl.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                      开始独立模考
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
        </div>
      )}

      {/* History List Tab */}
      {subTab === 'history' && (
      <div className="rounded-2xl border border-slate-200 bg-white overflow-hidden">
        <div className="border-b border-slate-100 px-6 py-4 flex items-center justify-between">
          <h2 className="text-base font-bold text-slate-900">我的历史模拟试卷 ({exams.length})</h2>
        </div>

        {exams.length === 0 ? (
          <div className="p-12 text-center text-sm text-slate-400">
            还没有生成过模拟卷，点击上方按钮立刻生成你的第一套全真期末模拟卷！
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {exams.map((ex) => (
              <div key={ex.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-6 py-4 hover:bg-slate-50/70">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-bold text-slate-800">{ex.title}</span>
                    {ex.status === 'graded' || ex.status === 'partially_graded' ? (
                      <span className="rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-xs font-bold text-emerald-700">
                        {ex.earned_score} / {ex.total_score} 分
                        {ex.status === 'partially_graded' ? ' (部分待批)' : ''}
                      </span>
                    ) : ex.status === 'submitted' ? (
                      <span className="inline-flex items-center gap-1 rounded-md bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-xs font-semibold text-indigo-700">
                        <Loader2 className="h-3 w-3 animate-spin" /> AI 阅卷中
                      </span>
                    ) : (
                      <span className="rounded-md bg-amber-50 border border-amber-200 px-2 py-0.5 text-xs font-semibold text-amber-700">
                        作答中
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400">
                    <span>
                      共 {ex.question_count} 题 · 限时 {ex.duration_minutes} 分钟 · 创建于{' '}
                      {new Date(ex.started_at).toLocaleString('zh-CN')}
                    </span>
                    {(ex.reused_question_count !== undefined || ex.generated_question_count !== undefined) && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
                        <Coins className="h-3 w-3 text-indigo-400" />
                        复用 {ex.reused_question_count ?? 0} 题 · AI 新增 {ex.generated_question_count ?? 0} 题
                        {(ex.generation_tokens ?? 0) > 0 ? ` · 出题 ${(ex.generation_tokens ?? 0).toLocaleString()} Tokens` : ' · 0 出题 Token'}
                      </span>
                    )}
                    {ex.template_id && (
                      <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600">
                        来自共享试卷库
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  {!ex.template_id && (
                    <button
                      type="button"
                      disabled={publishingExamId === ex.id}
                      data-testid={`publish-exam-template-${ex.id}`}
                      onClick={() => void handlePublishTemplate(ex.id, ex.title)}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:border-indigo-300 hover:text-indigo-700 disabled:opacity-50"
                      title="发布为课程共享试卷模板（不泄露你的个人作答与成绩）"
                    >
                      {publishingExamId === ex.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Share2 className="h-3 w-3" />}
                      发布到试卷库
                    </button>
                  )}
                  <button
                    onClick={() => openExam(ex.id)}
                    className="rounded-xl bg-indigo-50 border border-indigo-200 px-3.5 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                  >
                    {ex.status === 'graded' || ex.status === 'partially_graded'
                      ? '查看阅卷报告'
                      : ex.status === 'submitted'
                        ? '查看阅卷进度'
                        : '继续作答'}
                  </button>
                  <a
                    href={`/api/exams/${ex.id}/export?answers=${ex.status === 'graded' ? '1' : '0'}`}
                    download={`${ex.title}.md`}
                    className="rounded-xl border border-slate-200 p-2 text-slate-500 hover:bg-slate-100"
                    title="导出 Markdown 试卷"
                  >
                    <Download className="h-3.5 w-3.5" />
                  </a>
                  <button
                    onClick={() => handleDeleteExam(ex.id)}
                    className="rounded-xl p-2 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      )}
      {publishGuardModal}
      {activePaperViewerId && (
        <OriginalPaperViewerModal
          templateId={activePaperViewerId}
          onClose={() => setActivePaperViewerId(null)}
          onStartExam={(tpl, prefTiming, opts) => void handleStartFromTemplate(tpl, prefTiming, opts)}
          onStartDrill={(tpl, mode) => onStartPastPaperDrill?.(tpl, mode)}
        />
      )}
    </div>
  );
};
