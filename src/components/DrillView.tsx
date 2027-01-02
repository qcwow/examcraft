import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Target,
  Sparkles,
  Loader2,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Trash2,
  Eye,
  MessageCircle,
  MessageSquareText,
  ChevronDown,
  ChevronUp,
  SlidersHorizontal,
  Maximize2,
  Minimize2,
  PanelRightClose,
  PanelRightOpen,
  ListChecks,
  NotebookPen,
  Search,
  RotateCcw,
  History,
  Play,
  SkipForward,
  Cloud,
  CloudOff,
  Clock,
  AlertTriangle,
  Flag,
  BarChart3,
  PenTool,
  X,
  CheckCircle2,
  HelpCircle,
  MoreHorizontal,
  Pin,
  Shuffle,
  Star,
} from 'lucide-react';
import {
  loadDeviceLayoutPref,
  saveDeviceLayoutPref,
  setOverlayDrawerActive,
  useResponsiveLayout,
} from '../shared/hooks/useResponsiveLayout';
import {
  applySavedQuestionOrder,
  computeSkimStats,
  drillApi,
  filterPastPaperSlots,
  getSlotKey,
  hasActivePaperFilter,
  isSkimWeakRecord,
  loadPastPaperProgress,
  QuestionAnswerReviewPanel,
  recoveredToGradeResult,
  savePastPaperProgress,
  SkimNavigatorPanel,
  SkimQuestionPanel,
  SkimSummaryModal,
  useDrillPersistence,
  useRandomDrillNavigation,
  useSkimMode,
  type PastPaperMode,
  type PastPaperScopeFilter,
} from '../features/drill';
import { examApi } from '../features/exam';
import {
  buildDrillQuestionContext,
  useAiPageContext,
  useRegisterAiPageContext,
  useRegisterQuestionContextResolver,
} from '../features/ai-agent';
import {
  QUESTION_TYPE_META,
  type ChapterSummary,
  type Course,
  type DrillDraftItem,
  type DrillFilterState,
  type DrillHistoryResponse,
  type DrillRoundSummary,
  type DrillScopeFilter,
  type FixedPaperDrillSession,
  type GradeResult,
  type PastPaperIntegrityCheck,
  type PastPaperMissingSlotSummary,
  type PastPaperSlot,
  type Question,
  type QuestionDifficulty,
  type QuestionScoreSource,
  type QuestionSharePolicy,
  type QuestionType,
  type SkimFilterMode,
} from '../types';
import { RichContent } from './RichContent';
import { MissingImageNotice, QuestionMedia } from '../shared/components/QuestionMedia';
import { StructuredTableRenderer } from '../shared/components/StructuredTableRenderer';
import { AnswerPhoto } from './AnswerMedia';
import {
  HandwritingAnswerBar,
  HandwritingWorkbenchHost,
  preloadHandwritingWorkbench,
  SubmittedHandwritingGallery,
  decodeAnswerImagesPayload,
  encodeAnswerImagesPayload,
  type WorkbenchStudyContext,
} from '../features/handwriting';

const LazyDrillNoteStudioModal = lazy(() =>
  import('../features/notes/components/NoteStudioModal').then((m) => ({
    default: m.NoteStudioModal,
  }))
);
import { QuestionNotePanel } from '../features/notes';
import { commentsApi, DiscussionPanel } from '../features/comments';
import { MaterialAnalysisInput, parseMaterialAnswers } from './MaterialAnalysisSection';
import {
  hasMeaningfulBookmarkNote,
  loadCourseBookmarks,
  makeNoteKey,
  togglePersonalBookmark,
  usePersonalNotesStore,
} from '../shared/stores/personalNotesStore';

interface DrillViewProps {
  userId: string;
  course: Course;
  isAdmin?: boolean;
  initialChapterId?: string | null;
  initialKpId?: string | null;
  initialQuestionId?: string | null;
  initialRightTab?: 'nav' | 'notes' | 'comments' | null;
  initialFocusCommentId?: string | null;
  fixedPaperSession?: FixedPaperDrillSession | null;
  onExitFixedPaper?: (destination?: 'past_papers' | 'normal_drill') => void;
  hasExternalTiku?: boolean;
  onRefreshCourse: () => void;
  onOpenChapter?: (chapterId: string) => void;
}

const ALL_TYPES: Array<{ value: QuestionType | 'all'; label: string }> = [
  { value: 'all', label: '全部题型' },
  { value: 'single_choice', label: '单选题' },
  { value: 'multiple_choice', label: '多选题' },
  { value: 'true_false', label: '判断题' },
  { value: 'fill_blank', label: '填空题' },
  { value: 'short_answer', label: '简答题' },
  { value: 'analysis', label: '分析题' },
  { value: 'material_analysis', label: '材料分析(多问)' },
  { value: 'modeling', label: 'UML建模' },
  { value: 'code_reading', label: '程序阅读' },
  { value: 'code_fill', label: '程序填空' },
  { value: 'calculation', label: '计算/推导' },
  { value: 'proof', label: '证明题' },
  { value: 'programming', label: '编程/算法' },
];

function formatAttemptTime(iso?: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace('T', ' ');
    return d.toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

export const DrillView: React.FC<DrillViewProps> = ({
  userId,
  course,
  isAdmin = false,
  initialChapterId,
  initialKpId,
  initialQuestionId,
  initialRightTab,
  initialFocusCommentId,
  fixedPaperSession,
  onExitFixedPaper,
  hasExternalTiku,
  onRefreshCourse,
  onOpenChapter,
}) => {
  const [chapters, setChapters] = useState<ChapterSummary[]>([]);
  const [filterType, setFilterType] = useState<QuestionType | 'all'>('all');
  const [filterChapter, setFilterChapter] = useState<string>(initialChapterId || 'all');
  const [filterKpId, setFilterKpId] = useState<string>(initialKpId || 'all');
  const [includeOutOfScope, setIncludeOutOfScope] = useState(false);
  const [includeUnverified, setIncludeUnverified] = useState(true);
  const [filterSource, setFilterSource] = useState<string>('all');
  const [filterDifficulty, setFilterDifficulty] = useState<QuestionDifficulty | 'all'>('all');
  const [scopeFilter, setScopeFilter] = useState<DrillScopeFilter>('all');
  const [searchKeyword, setSearchKeyword] = useState('');

  // Server-backed question pool & stable ordering
  const [questions, setQuestions] = useState<Question[]>([]);
  // Exact past-paper slots, missing manifest, integrity audit & strictly isolated per-paper state
  const [paperSlots, setPaperSlots] = useState<PastPaperSlot[]>([]);
  const [paperMissingItems, setPaperMissingItems] = useState<PastPaperMissingSlotSummary[]>([]);
  const [paperIntegrity, setPaperIntegrity] = useState<PastPaperIntegrityCheck | null>(null);
  const [paperDrillMode, setPaperDrillMode] = useState<PastPaperMode>(fixedPaperSession?.initialMode || 'normal');
  const [paperScopeFilter, setPaperScopeFilter] = useState<PastPaperScopeFilter>('all');
  const [paperSkimFilter, setPaperSkimFilter] = useState<SkimFilterMode>('all');
  const [paperTypeFilter, setPaperTypeFilter] = useState<string>('all');
  const [paperSearch, setPaperSearch] = useState<string>('');
  const [paperCurrentSlotKey, setPaperCurrentSlotKey] = useState<string | null>(null);
  const [paperNavPage, setPaperNavPage] = useState<number>(0);
  const paperHydratedKeyRef = useRef<string | null>(null);
  const [savedOrderIds, setSavedOrderIds] = useState<string[]>([]);
  const [currentQuestionId, setCurrentQuestionId] = useState<string | null>(null);
  const [lastSubmittedQuestionId, setLastSubmittedQuestionId] = useState<string | null>(null);
  const [navPage, setNavPage] = useState(0);

  // Hydration & persistence state (managed by useDrillPersistence)
  const [questionsLoaded, setQuestionsLoaded] = useState(false);
  const [pastRounds, setPastRounds] = useState<DrillRoundSummary[]>([]);
  const [recoveredCount, setRecoveredCount] = useState(0);

  // Reset confirmation & History modals
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyData, setHistoryData] = useState<DrillHistoryResponse | null>(null);
  const [skimSummaryOpen, setSkimSummaryOpen] = useState(false);
  const [formalSubsetIds, setFormalSubsetIds] = useState<string[] | null>(null);

  // Responsive layout & device-scoped workbench UI preferences (desktop prefs never crowd iPad!)
  const layout = useResponsiveLayout();
  const arenaRef = useRef<HTMLDivElement | null>(null);
  const [arenaWidth, setArenaWidth] = useState<number>(() => (typeof window !== 'undefined' ? window.innerWidth : 1280));
  const [configOpen, setConfigOpen] = useState<boolean>(() => {
    const saved = loadDeviceLayoutPref(userId, layout.bucket, 'drill_cfg_open');
    if (saved !== null) return saved === '1';
    return false;
  });
  const [immersiveMode, setImmersiveMode] = useState(false);
  const [rightPanelOpen, setRightPanelOpen] = useState<boolean>(() => {
    const saved = loadDeviceLayoutPref(userId, layout.bucket, 'drill_right_open');
    if (saved !== null) return saved === '1';
    return !layout.defaultCollapseRightPanel;
  });
  const [rightPanelPinned, setRightPanelPinned] = useState<boolean>(() => {
    const saved = loadDeviceLayoutPref(userId, layout.bucket, 'drill_right_pinned');
    if (saved !== null) return saved === '1';
    return layout.isDesktop;
  });
  const [rightTab, setRightTab] = useState<'nav' | 'notes' | 'comments'>('nav');
  const [commentCounts, setCommentCounts] = useState<Record<string, number>>({});
  const [commentRefreshTick, setCommentRefreshTick] = useState(0);
  const [rightPanelWidth, setRightPanelWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('ec_drill_right_w') || 312);
    return Number.isFinite(saved) ? Math.max(280, Math.min(380, saved)) : 312;
  });
  const [topMoreOpen, setTopMoreOpen] = useState(false);
  const [topMorePos, setTopMorePos] = useState<{ top: number; left: number } | null>(null);
  const topMoreBtnRef = useRef<HTMLButtonElement | null>(null);
  const [qMoreOpen, setQMoreOpen] = useState(false);
  const [qMorePos, setQMorePos] = useState<{ top: number; left: number } | null>(null);
  const qMoreBtnRef = useRef<HTMLButtonElement | null>(null);
  const [recoveryDismissed, setRecoveryDismissed] = useState(false);
  const rightDragRef = useRef(false);
  const { openTeacher } = useAiPageContext();

  // Generator controls
  const [genType, setGenType] = useState<QuestionType>('single_choice');
  const [genCount, setGenCount] = useState(5);
  const [genDifficulty, setGenDifficulty] = useState<'mixed' | 'easy' | 'medium' | 'hard'>('mixed');
  const [genSharePolicy, setGenSharePolicy] = useState<QuestionSharePolicy>('course_shared');
  const [genVisibilityTarget, setGenVisibilityTarget] = useState<'public' | 'private' | 'pending_review'>('public');
  const [focusKeyPointsOnly, setFocusKeyPointsOnly] = useState(true);
  const [customTopic, setCustomTopic] = useState('');
  const [generating, setGenerating] = useState(false);

  // Question feedback modal
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackReason, setFeedbackReason] = useState<
    | 'wrong_answer'
    | 'typo'
    | 'out_of_scope'
    | 'duplicate'
    | 'unclear'
    | 'missing_image'
    | 'wrong_image'
    | 'cropped_image'
    | 'answer_leaked_in_image'
    | 'blurry_image'
    | 'other'
  >('wrong_answer');
  const [feedbackDetail, setFeedbackDetail] = useState('');
  const [feedbackSuggested, setFeedbackSuggested] = useState('');
  const [submittingFeedback, setSubmittingFeedback] = useState(false);

  // Practice state per question ID
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [photos, setPhotos] = useState<Record<string, string>>({});
  const [processingPhoto, setProcessingPhoto] = useState(false);
  const [results, setResults] = useState<Record<string, GradeResult>>({});
  const [draftsMap, setDraftsMap] = useState<Record<string, DrillDraftItem>>({});
  const [manualScores, setManualScores] = useState<Record<string, number>>({});
  const [grading, setGrading] = useState(false);
  const [gradingStageHint, setGradingStageHint] = useState('');
  const [instantJudge, setInstantJudge] = useState(true);
  const [autoNextOnCorrect, setAutoNextOnCorrect] = useState(false);
  const [randomHelpOpen, setRandomHelpOpen] = useState(false);
  const [randomRoundCompleteNotice, setRandomRoundCompleteNotice] = useState(false);
  const autoNextTimerRef = useRef<number | null>(null);
  const navGenerationRef = useRef<number>(0);
  const [previewAnswer, setPreviewAnswer] = useState(false);
  const [creatingVariant, setCreatingVariant] = useState(false);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Lifted Handwriting / Scratchpad Workbench Modal (NEVER unmounts on question switch or instant grading!)
  const [drillWorkbench, setDrillWorkbench] = useState<{
    open: boolean;
    initialSheet: 'answer' | 'scratchpad';
    annotateMedia: { id: string; url: string; caption?: string } | null;
  }>({ open: false, initialSheet: 'scratchpad', annotateMedia: null });
  const drillWorkbenchOpenRef = useRef(false);
  drillWorkbenchOpenRef.current = drillWorkbench.open;
  const liftedHwExportMapRef = useRef<Map<string, Set<string>>>(new Map());
  const inFlightGradeRef = useRef<string | null>(null);

  // Idle-preload the Handwriting Workbench chunk so opening 草稿纸 / 手写答题 is instant (zero flash)
  useEffect(() => {
    preloadHandwritingWorkbench();
  }, []);

  // Unified per-user personal notes & bookmarks store (shared with Global AI, Question AI Drawer & My Notes)
  const notesStore = usePersonalNotesStore(userId);
  const [noteStudio, setNoteStudio] = useState<{
    open: boolean;
    noteId: string | null;
    mode: 'handwriting' | 'hybrid';
    pageIndex: number | null;
    appendBlankPage: boolean;
  }>({ open: false, noteId: null, mode: 'handwriting', pageIndex: null, appendBlankPage: false });

  const getQuestionBookmark = (qId: string) => {
    const key = makeNoteKey('question', qId);
    const entry = notesStore.entries[key];
    return {
      isBookmarked: Boolean(entry?.isBookmarked),
      noteMarkdown: entry?.noteMarkdown || '',
      hasNote: hasMeaningfulBookmarkNote(entry),
      noteKind: entry?.noteKind ?? null,
      updatedAt: entry?.updatedAt || '',
    };
  };

  const latestPhotosRef = useRef<Record<string, string>>({});
  latestPhotosRef.current = photos;
  const latestDraftsRef = useRef<Record<string, DrillDraftItem>>({});
  latestDraftsRef.current = draftsMap;

  // Track actual main arena width so right panel docks side-by-side ONLY when main reading area keeps >= 600px!
  useEffect(() => {
    const el = arenaRef.current;
    if (!el) return;
    const syncW = () => {
      if (el.clientWidth > 0) setArenaWidth(el.clientWidth);
    };
    syncW();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(syncW);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', syncW);
    return () => window.removeEventListener('resize', syncW);
  }, []);

  // Re-hydrate panel open/pinned defaults when viewport bucket switches (e.g. desktop <-> tablet <-> mobile)
  useEffect(() => {
    const savedOpen = loadDeviceLayoutPref(userId, layout.bucket, 'drill_right_open');
    setRightPanelOpen(savedOpen !== null ? savedOpen === '1' : !layout.defaultCollapseRightPanel);
    const savedPin = loadDeviceLayoutPref(userId, layout.bucket, 'drill_right_pinned');
    setRightPanelPinned(savedPin !== null ? savedPin === '1' : layout.isDesktop);
    const savedCfg = loadDeviceLayoutPref(userId, layout.bucket, 'drill_cfg_open');
    setConfigOpen(savedCfg !== null ? savedCfg === '1' : false);
  }, [userId, layout.bucket, layout.defaultCollapseRightPanel, layout.isDesktop]);

  const canDockRightHere =
    layout.canDockRightPanel &&
    arenaWidth - Math.min(340, Math.max(280, rightPanelWidth)) - 16 >= 600;
  const isRightDocked = canDockRightHere && rightPanelPinned;
  const isRightOverlayDrawer = rightPanelOpen && !isRightDocked;

  // Hide AI FAB while right overlay drawer is open so question numbers & stats are NEVER obscured!
  useEffect(() => {
    setOverlayDrawerActive('drill_right_drawer', isRightOverlayDrawer);
    return () => setOverlayDrawerActive('drill_right_drawer', false);
  }, [isRightOverlayDrawer]);

  const toggleConfigOpen = () => {
    setConfigOpen((prev) => {
      const next = !prev;
      saveDeviceLayoutPref(userId, layout.bucket, 'drill_cfg_open', next ? '1' : '0');
      return next;
    });
  };

  const toggleRightPanelOpen = () => {
    setRightPanelOpen((prev) => {
      const next = !prev;
      saveDeviceLayoutPref(userId, layout.bucket, 'drill_right_open', next ? '1' : '0');
      return next;
    });
  };

  const toggleRightPanelPinned = () => {
    setRightPanelPinned((prev) => {
      const next = !prev;
      saveDeviceLayoutPref(userId, layout.bucket, 'drill_right_pinned', next ? '1' : '0');
      return next;
    });
  };

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!rightDragRef.current) return;
      const nextW = Math.max(280, Math.min(620, window.innerWidth - e.clientX - 28));
      setRightPanelWidth(nextW);
      localStorage.setItem('ec_drill_right_w', String(nextW));
    };
    const onUp = () => {
      rightDragRef.current = false;
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const openRightTab = (tab: 'nav' | 'notes' | 'comments') => {
    setRightPanelOpen(true);
    setRightTab(tab);
  };

  // 1. Load static course metadata (chapters + unified personal bookmarks with explicit error state)
  useEffect(() => {
    drillApi.listChapters(course.id).then(setChapters).catch(() => {});
    void loadCourseBookmarks(userId, course.id, 'question', true);
  }, [userId, course.id]);

  // Lightweight batch comment count lookup for current question window (avoids N+1 requests)
  useEffect(() => {
    if (questions.length === 0) return;
    const ids = questions.slice(0, 120).map((q) => q.id);
    if (ids.length === 0) return;
    let cancelled = false;
    commentsApi
      .getCounts({ targetType: 'question', targetIds: ids })
      .then((res) => {
        if (!cancelled) setCommentCounts((prev) => ({ ...prev, ...res.counts }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [questions]);

  // Honor deep-link navigation to a specific question & notes tab (e.g. from Global AI "查看笔记" or "我的笔记")
  useEffect(() => {
    if (!initialQuestionId) return;
    setFilterType('all');
    setFilterChapter('all');
    setFilterKpId('all');
    setFilterSource('all');
    setFilterDifficulty('all');
    setScopeFilter('all');
    setSearchKeyword('');
    setCurrentQuestionId(initialQuestionId);
    if (initialRightTab) {
      setRightPanelOpen(true);
      setRightTab(initialRightTab);
    }
  }, [initialQuestionId, initialRightTab]);

  // 2. Round-isolated persistence, hydration, conflict rebase & multi-tab sync via useDrillPersistence
  const firstPostHydrateRef = useRef(true);
  const {
    hydrated,
    roundNo,
    syncState,
    syncErrorMsg,
    recordDraftEdit,
    recordMetaEdit,
    markQuestionSubmitted,
    flushNow,
    resetRound,
    coordinatorRef,
  } = useDrillPersistence({
    userId,
    courseId: course.id,
    initialChapterId,
    initialKpId,
    onHydrated: (data) => {
      firstPostHydrateRef.current = true;
      setQuestionsLoaded(false);
      setPastRounds(data.pastRounds);
      setRecoveredCount(data.recoveredCount);

      setFilterType(data.filters.type);
      setFilterChapter(data.filters.chapterId);
      setFilterKpId(data.filters.kpId);
      setFilterSource(data.filters.source);
      setFilterDifficulty(data.filters.difficulty);
      setSearchKeyword(data.filters.keyword);
      setIncludeOutOfScope(data.filters.includeOutOfScope);
      setScopeFilter(data.filters.scopeFilter);
      setInstantJudge(data.filters.instantJudge);
      setAutoNextOnCorrect(data.filters.autoNextOnCorrect);

      setSavedOrderIds(data.questionIds);
      setCurrentQuestionId(data.currentQuestionId);
      setLastSubmittedQuestionId(data.lastSubmittedQuestionId);
      setNavPage(data.navPage);

      setResults(data.results);
      setAnswers(data.answers);
      setPhotos(data.photos);
      setDraftsMap(data.drafts);
    },
    onOfflineFallback: (drafts) => {
      const ans: Record<string, string> = {};
      const ph: Record<string, string> = {};
      for (const [qid, d] of Object.entries(drafts)) {
        ans[qid] = d.userAnswer;
        if (d.userImageData) ph[qid] = d.userImageData;
      }
      setAnswers(ans);
      setPhotos(ph);
      setDraftsMap(drafts);
    },
    onRoundSwitched: (fresh) => {
      firstPostHydrateRef.current = true;
      setPastRounds(fresh.pastRounds || []);
      setRecoveredCount(fresh.recoveredHistoryCount || 0);
      const nextRes: Record<string, GradeResult> = {};
      const nextAns: Record<string, string> = {};
      const nextPhotos: Record<string, string> = {};
      for (const [qid, sub] of Object.entries(fresh.submissions || {})) {
        nextRes[qid] = recoveredToGradeResult(sub);
        nextAns[qid] = sub.userAnswer || '';
        if (sub.userImageData) nextPhotos[qid] = sub.userImageData;
      }
      for (const [qid, d] of Object.entries(fresh.drafts || {})) {
        if (!nextRes[qid]) {
          nextAns[qid] = d.userAnswer;
          if (d.userImageData) nextPhotos[qid] = d.userImageData;
        }
      }
      setResults(nextRes);
      setAnswers(nextAns);
      setPhotos(nextPhotos);
      setDraftsMap(fresh.drafts || {});
      setScopeFilter('all');
      setLastSubmittedQuestionId(null);
      setSavedOrderIds(fresh.questionIds || []);
      setCurrentQuestionId(fresh.currentQuestionId);
      setNavPage(fresh.navPage || 0);
      setBanner({
        type: 'ok',
        text: `检测到另一页面或设备已开启第 ${fresh.roundNo} 轮刷题，已自动同步至最新轮次（旧轮次未提交草稿已丢弃）。`,
      });
    },
    onServerMerged: (fresh, mergedDrafts) => {
      setPastRounds(fresh.pastRounds || []);
      const srvRes: Record<string, GradeResult> = {};
      const srvAns: Record<string, string> = {};
      const srvPhotos: Record<string, string> = {};
      for (const [qid, sub] of Object.entries(fresh.submissions || {})) {
        srvRes[qid] = recoveredToGradeResult(sub);
        srvAns[qid] = sub.userAnswer || '';
        if (sub.userImageData) srvPhotos[qid] = sub.userImageData;
      }
      for (const [qid, d] of Object.entries(mergedDrafts)) {
        if (!srvRes[qid]) {
          srvAns[qid] = d.userAnswer;
          if (d.userImageData) srvPhotos[qid] = d.userImageData;
        }
      }
      setResults((prev) => ({ ...prev, ...srvRes }));
      setAnswers((prev) => ({ ...prev, ...srvAns }));
      setPhotos((prev) => ({ ...prev, ...srvPhotos }));
      setDraftsMap(mergedDrafts);
    },
  });

  // 3. Load matching questions ONLY after hydration has restored server filters!
  // In past-paper mode, load EXACTLY the template's questions via `/paper-view` (NEVER fetch the entire course bank or silently skip missing questions!)
  const loadQuestions = useCallback(async () => {
    if (fixedPaperSession) {
      const view = await examApi.getPastPaperView(fixedPaperSession.templateId);
      setPaperSlots(view.slots || []);
      setPaperMissingItems(view.missingItems || []);
      setPaperIntegrity(view.integrityCheck || null);
      setQuestions((view.questions || []).map((x) => x.question));
      setQuestionsLoaded(true);
      return;
    }
    setPaperSlots([]);
    setPaperMissingItems([]);
    setPaperIntegrity(null);
    const qs = new URLSearchParams();
    if (filterType !== 'all') qs.set('type', filterType);
    if (filterChapter !== 'all') qs.set('chapterId', filterChapter);
    if (filterKpId !== 'all') qs.set('kpId', filterKpId);
    if (filterDifficulty !== 'all') qs.set('difficulty', filterDifficulty);
    if (includeOutOfScope) qs.set('includeOutOfScope', '1');
    if (!includeUnverified) qs.set('includeUnverified', '0');
    const list = await drillApi.listQuestions(course.id, qs);
    setQuestions(list);
    setQuestionsLoaded(true);
  }, [course.id, fixedPaperSession?.templateId, filterType, filterChapter, filterKpId, filterDifficulty, includeOutOfScope, includeUnverified]);

  useEffect(() => {
    if (!hydrated) return;
    setQuestionsLoaded(false);
    loadQuestions().catch(() => setQuestionsLoaded(true));
  }, [hydrated, loadQuestions]);

  // 3.5 Skim Mode (看刷模式) independent state & progressive hint manager
  const skim = useSkimMode({
    userId,
    courseId: course.id,
    currentQuestionId: fixedPaperSession ? null : currentQuestionId,
    onSyncError: (msg) => setBanner({ type: 'err', text: msg }),
  });
  // Past-paper mode uses its own isolated `paperDrillMode` so normal drill's mode preference is NEVER polluted!
  const isSkimMode = fixedPaperSession ? paperDrillMode === 'skim' : skim.drillMode === 'skim';

  // Restore saved skim question position on initial page load if user's last mode was 'skim' (normal drill ONLY)
  const restoredSkimPosRef = useRef(false);
  useEffect(() => {
    restoredSkimPosRef.current = false;
  }, [userId, course.id]);

  // Initialize isolated per-paper mode when entering or switching past paper template
  const appliedPaperKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!fixedPaperSession) {
      appliedPaperKeyRef.current = null;
      paperHydratedKeyRef.current = null;
      return;
    }
    const key = `${fixedPaperSession.templateId}:${fixedPaperSession.initialMode}`;
    if (appliedPaperKeyRef.current !== key) {
      appliedPaperKeyRef.current = key;
      setPaperDrillMode(fixedPaperSession.initialMode);
    }
  }, [fixedPaperSession?.templateId, fixedPaperSession?.initialMode]);

  // Load independent saved progress for (userId, course.id, templateId, paperDrillMode)
  useEffect(() => {
    if (!fixedPaperSession) return;
    const progKey = `${userId}:${course.id}:${fixedPaperSession.templateId}:${paperDrillMode}`;
    const saved = loadPastPaperProgress(userId, course.id, fixedPaperSession.templateId, paperDrillMode);
    paperHydratedKeyRef.current = progKey;
    setPaperCurrentSlotKey(saved.currentSlotKey);
    setPaperNavPage(saved.navPage);
    setPaperScopeFilter(saved.scopeFilter);
    setPaperSkimFilter(saved.skimFilter);
    setPaperTypeFilter(saved.typeFilter);
    setPaperSearch(saved.searchKeyword);
  }, [userId, course.id, fixedPaperSession?.templateId, paperDrillMode]);

  // Persist isolated per-paper progress whenever slot/page/filter changes inside this paper
  useEffect(() => {
    if (!fixedPaperSession) return;
    const progKey = `${userId}:${course.id}:${fixedPaperSession.templateId}:${paperDrillMode}`;
    if (paperHydratedKeyRef.current !== progKey) return;
    savePastPaperProgress(userId, course.id, fixedPaperSession.templateId, paperDrillMode, {
      currentSlotKey: paperCurrentSlotKey,
      navPage: paperNavPage,
      scopeFilter: paperScopeFilter,
      skimFilter: paperSkimFilter,
      typeFilter: paperTypeFilter,
      searchKeyword: paperSearch,
    });
  }, [
    userId,
    course.id,
    fixedPaperSession?.templateId,
    paperDrillMode,
    paperCurrentSlotKey,
    paperNavPage,
    paperScopeFilter,
    paperSkimFilter,
    paperTypeFilter,
    paperSearch,
  ]);

  const fixedPaperMetaByQid = useMemo(() => {
    const map = new Map<
      string,
      {
        rawNumber?: string;
        sectionTitle?: string;
        maxScore?: number;
        scoreSource?: QuestionScoreSource;
        outOfScope?: boolean;
      }
    >();
    if (fixedPaperSession) {
      for (const slot of paperSlots) {
        if (slot.status === 'ok') {
          map.set(slot.question.id, {
            rawNumber: slot.rawNumber,
            sectionTitle: slot.sectionTitle,
            maxScore: slot.maxScore,
            scoreSource: slot.scoreSource,
            outOfScope: slot.outOfScope,
          });
        }
      }
    }
    return map;
  }, [fixedPaperSession, paperSlots]);

  const filteredPaperSlots = useMemo(() => {
    if (!fixedPaperSession) return [];
    return filterPastPaperSlots(paperSlots, {
      mode: paperDrillMode,
      scopeFilter: paperScopeFilter,
      skimFilter: paperSkimFilter,
      typeFilter: paperTypeFilter,
      searchKeyword: paperSearch,
      results,
      skimRecords: skim.records,
    });
  }, [
    fixedPaperSession,
    paperSlots,
    paperDrillMode,
    paperScopeFilter,
    paperSkimFilter,
    paperTypeFilter,
    paperSearch,
    results,
    skim.records,
  ]);

  const isPaperFiltered = useMemo(
    () =>
      Boolean(
        fixedPaperSession &&
          hasActivePaperFilter(paperDrillMode, {
            scopeFilter: paperScopeFilter,
            skimFilter: paperSkimFilter,
            typeFilter: paperTypeFilter,
            searchKeyword: paperSearch,
          })
      ),
    [fixedPaperSession, paperDrillMode, paperScopeFilter, paperSkimFilter, paperTypeFilter, paperSearch]
  );

  // 4. Compute base filtered + stably ordered question list (shared by Normal & Skim)
  const baseFilteredQuestions = useMemo(() => {
    if (fixedPaperSession) {
      return paperSlots
        .filter((s): s is Extract<PastPaperSlot, { status: 'ok' }> => s.status === 'ok')
        .map((s) => s.question);
    }
    const kw = searchKeyword.trim().toLowerCase();
    const matched = questions.filter((q) => {
      if (filterSource !== 'all' && q.source !== filterSource) return false;
      if (!kw) return true;
      return (
        q.stem.toLowerCase().includes(kw) ||
        q.knowledgePoints.some((k) => k.toLowerCase().includes(kw)) ||
        (q.tags || []).some((t) => t.toLowerCase().includes(kw))
      );
    });
    return applySavedQuestionOrder(matched, savedOrderIds);
  }, [fixedPaperSession, paperSlots, questions, filterSource, searchKeyword, savedOrderIds]);

  const filteredQuestions = useMemo(() => {
    if (fixedPaperSession) {
      return filteredPaperSlots
        .filter((s): s is Extract<PastPaperSlot, { status: 'ok' }> => s.status === 'ok')
        .map((s) => s.question);
    }
    if (isSkimMode) {
      return baseFilteredQuestions.filter((q) => {
        const rec = skim.records[q.id];
        if (skim.skimFilter === 'unviewed') return !rec?.viewed;
        if (skim.skimFilter === 'hinted') return Boolean(rec && rec.maxHintLevel > 0);
        if (skim.skimFilter === 'revealed') return Boolean(rec?.answerRevealed);
        if (skim.skimFilter === 'important') return Boolean(rec?.isImportant);
        if (skim.skimFilter === 'weak') return isSkimWeakRecord(rec);
        return true;
      });
    }
    return baseFilteredQuestions.filter((q) => {
      if (formalSubsetIds && !formalSubsetIds.includes(q.id)) return false;
      if (scopeFilter === 'unanswered' && results[q.id]) return false;
      if (scopeFilter === 'wrong') {
        const r = results[q.id];
        if (!r || r.gradingStatus === 'pending_grade' || r.isCorrect !== false) return false;
      }
      return true;
    });
  }, [fixedPaperSession, filteredPaperSlots, baseFilteredQuestions, isSkimMode, skim.records, skim.skimFilter, formalSubsetIds, scopeFilter, results]);

  const skimStats = useMemo(
    () => computeSkimStats(filteredQuestions, skim.records),
    [filteredQuestions, skim.records]
  );

  const baseWeakSkimIds = useMemo(
    () => baseFilteredQuestions.filter((q) => isSkimWeakRecord(skim.records[q.id])).map((q) => q.id),
    [baseFilteredQuestions, skim.records]
  );

  useEffect(() => {
    if (fixedPaperSession) return;
    if (!isSkimMode || !skim.skimHydrated || !questionsLoaded || restoredSkimPosRef.current) return;
    restoredSkimPosRef.current = true;
    if (skim.savedSkimQuestionId && filteredQuestions.some((q) => q.id === skim.savedSkimQuestionId)) {
      setCurrentQuestionId(skim.savedSkimQuestionId);
    }
  }, [fixedPaperSession, isSkimMode, skim.skimHydrated, skim.savedSkimQuestionId, questionsLoaded, filteredQuestions]);

  // Resolve activeIdx purely from stable currentSlotKey (past paper) OR currentQuestionId (normal drill)!
  const activeIdx = useMemo(() => {
    if (fixedPaperSession) {
      if (filteredPaperSlots.length === 0) return 0;
      if (paperCurrentSlotKey) {
        const idx = filteredPaperSlots.findIndex((s) => getSlotKey(s) === paperCurrentSlotKey);
        if (idx >= 0) return idx;
      }
      return 0;
    }
    if (filteredQuestions.length === 0) return 0;
    if (currentQuestionId) {
      const idx = filteredQuestions.findIndex((q) => q.id === currentQuestionId);
      if (idx >= 0) return idx;
    }
    return 0;
  }, [fixedPaperSession, filteredPaperSlots, paperCurrentSlotKey, filteredQuestions, currentQuestionId]);

  const activePaperSlot: PastPaperSlot | null = fixedPaperSession ? filteredPaperSlots[activeIdx] || null : null;
  const currentQ: Question | null = fixedPaperSession
    ? activePaperSlot?.status === 'ok'
      ? activePaperSlot.question
      : null
    : filteredQuestions[activeIdx] || null;
  const currentAns = currentQ ? answers[currentQ.id] || '' : '';
  const currentRes = currentQ ? results[currentQ.id] || null : null;
  const totalDisplayCount = fixedPaperSession ? filteredPaperSlots.length : filteredQuestions.length;
  const effectiveNavPage = fixedPaperSession ? paperNavPage : navPage;

  // Balanced KP Random Next Navigation (strictly scoped to user, course, mode, round, and active filters; bypassed in fixed past papers!)
  const formalSubsetKey = useMemo(
    () => (formalSubsetIds ? `${formalSubsetIds.length}:${formalSubsetIds[0] || ''}` : ''),
    [formalSubsetIds]
  );
  const randomFilterKeyParams = useMemo(
    () => ({
      type: filterType,
      chapterId: filterChapter,
      kpId: filterKpId,
      source: filterSource,
      difficulty: filterDifficulty,
      keyword: searchKeyword,
      scopeFilter,
      skimFilter: isSkimMode ? skim.skimFilter : 'all',
      includeOutOfScope,
      includeUnverified,
      formalSubsetKey,
    }),
    [
      filterType,
      filterChapter,
      filterKpId,
      filterSource,
      filterDifficulty,
      searchKeyword,
      scopeFilter,
      isSkimMode,
      skim.skimFilter,
      includeOutOfScope,
      includeUnverified,
      formalSubsetKey,
    ]
  );
  const randomNav = useRandomDrillNavigation({
    userId,
    courseId: course.id,
    disabled: Boolean(fixedPaperSession),
    mode: isSkimMode ? 'skim' : 'normal',
    drillRoundNo: roundNo,
    candidates: filteredQuestions,
    currentQuestion: fixedPaperSession ? null : currentQ,
    preferTeacherFocus: focusKeyPointsOnly,
    filterKeyParams: randomFilterKeyParams,
  });

  // Cancel pending auto-next timer on any manual navigation or unmount (prevents double-skip races!)
  const cancelPendingAutoNext = useCallback(() => {
    navGenerationRef.current += 1;
    if (autoNextTimerRef.current !== null) {
      window.clearTimeout(autoNextTimerRef.current);
      autoNextTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => cancelPendingAutoNext(), [cancelPendingAutoNext]);

  // Clear round-complete prompt automatically whenever new candidates become available or mode/filters change
  useEffect(() => {
    if (!randomNav.isRoundComplete) {
      setRandomRoundCompleteNotice(false);
    }
  }, [randomNav.isRoundComplete]);

  // Keep currentQuestionId / paperCurrentSlotKey aligned once questions load (NEVER clear during loading!)
  useEffect(() => {
    if (!hydrated || !questionsLoaded) return;
    if (fixedPaperSession) {
      if (filteredPaperSlots.length === 0) return;
      const matchedIdx = paperCurrentSlotKey
        ? filteredPaperSlots.findIndex((s) => getSlotKey(s) === paperCurrentSlotKey)
        : -1;
      if (matchedIdx < 0) {
        setPaperCurrentSlotKey(getSlotKey(filteredPaperSlots[0]));
        setPaperNavPage(0);
      } else {
        const targetPage = Math.floor(matchedIdx / 50);
        setPaperNavPage((p) => (p === targetPage ? p : targetPage));
      }
      return;
    }
    if (filteredQuestions.length === 0) return;
    if (!currentQuestionId || !filteredQuestions.some((q) => q.id === currentQuestionId)) {
      const preferredId =
        randomNav.active &&
        randomNav.state.currentQuestionId &&
        filteredQuestions.some((q) => q.id === randomNav.state.currentQuestionId)
          ? randomNav.state.currentQuestionId
          : filteredQuestions[0].id;
      const resolvedIdx = Math.max(0, filteredQuestions.findIndex((q) => q.id === preferredId));
      setCurrentQuestionId(preferredId);
      setNavPage(Math.floor(resolvedIdx / 50));
    } else {
      const resolvedIdx = filteredQuestions.findIndex((q) => q.id === currentQuestionId);
      if (resolvedIdx >= 0) {
        const targetPage = Math.floor(resolvedIdx / 50);
        setNavPage((p) => (p === targetPage ? p : targetPage));
      }
    }
  }, [
    hydrated,
    questionsLoaded,
    fixedPaperSession,
    filteredPaperSlots,
    paperCurrentSlotKey,
    filteredQuestions,
    currentQuestionId,
    randomNav.active,
    randomNav.state.currentQuestionId,
  ]);

  // Scoped answer-sheet statistics (100% matches current filteredQuestions!)
  const scopedStats = useMemo(() => {
    let graded = 0;
    let correct = 0;
    let wrong = 0;
    let pending = 0;
    let drafted = 0;
    for (const q of filteredQuestions) {
      const r = results[q.id];
      if (r) {
        if (r.gradingStatus === 'pending_grade') {
          pending += 1;
        } else {
          graded += 1;
          if (r.isCorrect) correct += 1;
          else wrong += 1;
        }
      } else if (answers[q.id]?.trim() || photos[q.id]) {
        drafted += 1;
      }
    }
    const unanswered = Math.max(0, filteredQuestions.length - graded - pending);
    return { graded, correct, wrong, pending, drafted, unanswered, total: filteredQuestions.length };
  }, [filteredQuestions, results, answers, photos]);

  // Build canonical current filters object
  const currentFilters: DrillFilterState = useMemo(
    () => ({
      type: filterType,
      chapterId: filterChapter,
      kpId: filterKpId,
      source: filterSource,
      difficulty: filterDifficulty,
      keyword: searchKeyword,
      includeOutOfScope,
      scopeFilter,
      instantJudge,
      autoNextOnCorrect,
    }),
    [
      filterType,
      filterChapter,
      filterKpId,
      filterSource,
      filterDifficulty,
      searchKeyword,
      includeOutOfScope,
      scopeFilter,
      instantJudge,
      autoNextOnCorrect,
    ]
  );

  // Sync filter/position changes cleanly for NORMAL drill ONLY (NEVER overwrite normal drill state while practicing a past paper!)
  useEffect(() => {
    if (!hydrated || !questionsLoaded || fixedPaperSession) return;
    const orderedIds = filteredQuestions.map((q) => q.id);
    if (firstPostHydrateRef.current) {
      firstPostHydrateRef.current = false;
      // Still flush any recovered unsynced local drafts if present
      if (coordinatorRef.current?.hasPendingChanges()) {
        void flushNow();
      }
      return;
    }
    recordMetaEdit(
      {
        filters: currentFilters,
        questionIds: orderedIds.length > 0 ? orderedIds : savedOrderIds,
        currentQuestionId,
        lastSubmittedQuestionId,
        navPage,
      },
      350
    );
  }, [
    hydrated,
    questionsLoaded,
    fixedPaperSession,
    currentFilters,
    filteredQuestions,
    savedOrderIds,
    currentQuestionId,
    lastSubmittedQuestionId,
    navPage,
    recordMetaEdit,
    flushNow,
    coordinatorRef,
  ]);

  const buildContextForDrillQuestion = (qId: string, customAction?: string) => {
    const idx = filteredQuestions.findIndex((item) => item.id === qId);
    const q = idx >= 0 ? filteredQuestions[idx] : currentQ?.id === qId ? currentQ : null;
    if (!q) return null;
    const isCurrent = currentQ?.id === q.id;
    const qIndex = idx >= 0 ? idx + 1 : activeIdx + 1;
    const qRes = results[q.id];
    const qAns = answers[q.id] || '';
    const qPhoto = photos[q.id] || '';
    const skimRec = skim.records[q.id];
    const qSkimStage = isCurrent
      ? skim.currentStage
      : skimRec?.answerRevealed
        ? 3
        : Number(skimRec?.maxHintLevel || 0);
    const revealed = isSkimMode
      ? Boolean(skimRec?.answerRevealed || (isCurrent && skim.currentStage >= 3))
      : Boolean(qRes || (isCurrent && previewAnswer));

    return buildDrillQuestionContext({
      courseId: course.id,
      courseName: course.name,
      questionId: q.id,
      chapterId: q.chapterId || (filterChapter !== 'all' ? filterChapter : null),
      index: qIndex,
      total: filteredQuestions.length,
      isSkimMode,
      skimStage: qSkimStage,
      userAnswerDraft: isSkimMode ? null : qAns || null,
      userImageData: isSkimMode ? null : qPhoto || null,
      answerRevealed: revealed,
      customAction,
    });
  };

  // Register live page context for Global AI Private Teacher (unified with button + selection)
  useRegisterAiPageContext(
    currentQ
      ? buildContextForDrillQuestion(currentQ.id)
      : {
          pageId: 'drill',
          pageTitle: isSkimMode ? '专项刷题 · 看刷模式' : '专项题型刷题',
          courseId: course.id,
          courseName: course.name,
          chapterId: null,
          questionId: null,
          questionIndex: null,
          questionTotal: filteredQuestions.length,
          userAnswerDraft: null,
          userImageData: null,
          answerRevealed: false,
          currentAction: '浏览题目列表',
        }
  );

  useRegisterQuestionContextResolver((qid) => buildContextForDrillQuestion(qid));

  // Draft update helper (monotonic per-question edit sequence via coordinator!)
  const updateDraftAnswer = useCallback(
    (qId: string, nextAnswer: string, nextPhoto?: string) => {
      const now = new Date().toISOString();
      setAnswers((prev) => ({ ...prev, [qId]: nextAnswer }));
      if (nextPhoto !== undefined) {
        latestPhotosRef.current = { ...latestPhotosRef.current, [qId]: nextPhoto };
        setPhotos((prev) => ({ ...prev, [qId]: nextPhoto }));
      }
      const effectivePhoto = nextPhoto !== undefined ? nextPhoto : latestPhotosRef.current[qId] || '';
      const nextDraft: DrillDraftItem = {
        questionId: qId,
        userAnswer: nextAnswer,
        userImageData: effectivePhoto,
        userDiagramCode: latestDraftsRef.current[qId]?.userDiagramCode || '',
        updatedAt: now,
      };
      setDraftsMap((prev) => ({ ...prev, [qId]: nextDraft }));
      recordDraftEdit(qId, nextDraft, 600);
    },
    [recordDraftEdit]
  );

  const goToIndex = useCallback(
    (nextIdx: number, options?: { fromRandomEngine?: boolean }) => {
      cancelPendingAutoNext();
      if (fixedPaperSession) {
        if (filteredPaperSlots.length === 0) return;
        const clamped = Math.max(0, Math.min(filteredPaperSlots.length - 1, nextIdx));
        const targetSlot = filteredPaperSlots[clamped];
        if (!targetSlot) return;
        const nextNav = Math.floor(clamped / 50);
        if (isSkimMode && currentQ && (targetSlot.status !== 'ok' || currentQ.id !== targetSlot.question.id)) {
          // Record view telemetry for this question without overwriting normal course skim position
          skim.markViewedOnLeave(currentQ.id, null);
        } else if (!isSkimMode && coordinatorRef.current && coordinatorRef.current.getDirtyDraftIds().length > 0) {
          void flushNow();
        }
        setPaperCurrentSlotKey(getSlotKey(targetSlot));
        setPaperNavPage(nextNav);
        return;
      }
      if (filteredQuestions.length === 0) return;
      const clamped = Math.max(0, Math.min(filteredQuestions.length - 1, nextIdx));
      const target = filteredQuestions[clamped];
      if (!target) return;
      if (randomNav.active && !options?.fromRandomEngine) {
        randomNav.recordManualJump(target);
      }
      const nextNav = Math.floor(clamped / 50);
      if (isSkimMode) {
        if (currentQ && currentQ.id !== target.id) {
          skim.markViewedOnLeave(currentQ.id, target.id);
        } else {
          skim.saveCurrentSkimPosition(target.id);
        }
      } else if (coordinatorRef.current && coordinatorRef.current.getDirtyDraftIds().length > 0) {
        coordinatorRef.current.recordMetaEdit({ currentQuestionId: target.id, navPage: nextNav });
        void flushNow();
      }
      setCurrentQuestionId(target.id);
      setNavPage(nextNav);
    },
    [
      cancelPendingAutoNext,
      fixedPaperSession,
      filteredPaperSlots,
      filteredQuestions,
      randomNav,
      isSkimMode,
      currentQ,
      skim,
      coordinatorRef,
      flushNow,
    ]
  );

  const navigateToQuestionById = useCallback(
    (qId: string, options?: { fromRandomEngine?: boolean }) => {
      const idx = filteredQuestions.findIndex((q) => q.id === qId);
      if (idx >= 0) {
        goToIndex(idx, options);
      }
    },
    [filteredQuestions, goToIndex]
  );

  const canPrevQuestion = fixedPaperSession
    ? activeIdx > 0
    : randomNav.active
      ? randomNav.canGoPrev
      : activeIdx > 0;

  const canNextQuestion = fixedPaperSession
    ? activeIdx < totalDisplayCount - 1
    : randomNav.active
      ? filteredQuestions.length > 1
      : activeIdx < totalDisplayCount - 1;

  const handleGoPrev = useCallback(() => {
    cancelPendingAutoNext();
    if (!fixedPaperSession && randomNav.active) {
      const prevId = randomNav.stepPrev();
      if (prevId) {
        navigateToQuestionById(prevId, { fromRandomEngine: true });
      }
      return;
    }
    if (activeIdx > 0) {
      goToIndex(activeIdx - 1);
    }
  }, [cancelPendingAutoNext, fixedPaperSession, randomNav, navigateToQuestionById, activeIdx, goToIndex]);

  const handleGoNext = useCallback(() => {
    cancelPendingAutoNext();
    if (!fixedPaperSession && randomNav.active) {
      const res = randomNav.drawNext();
      if (res.status === 'history_forward' || res.status === 'picked') {
        setRandomRoundCompleteNotice(false);
        navigateToQuestionById(res.nextQuestionId, { fromRandomEngine: true });
      } else if (res.status === 'round_complete') {
        setRandomRoundCompleteNotice(true);
      }
      return;
    }
    if (activeIdx < totalDisplayCount - 1) {
      goToIndex(activeIdx + 1);
    }
  }, [
    cancelPendingAutoNext,
    fixedPaperSession,
    randomNav,
    navigateToQuestionById,
    activeIdx,
    totalDisplayCount,
    goToIndex,
  ]);

  const handleGoNextRef = useRef(handleGoNext);
  handleGoNextRef.current = handleGoNext;

  const handleStartNewRandomRound = useCallback(() => {
    cancelPendingAutoNext();
    randomNav.startNewRound(currentQ);
    setRandomRoundCompleteNotice(false);
    // Draw the first fresh random question right away if more than 1 candidate exists
    if (filteredQuestions.length > 1) {
      const res = randomNav.drawNext();
      if (res.status === 'picked' || res.status === 'history_forward') {
        navigateToQuestionById(res.nextQuestionId, { fromRandomEngine: true });
      }
    }
  }, [cancelPendingAutoNext, randomNav, currentQ, filteredQuestions.length, navigateToQuestionById]);

  const handleSkimHasIdeaNext = useCallback(() => {
    cancelPendingAutoNext();
    if (!currentQ) return;
    if (fixedPaperSession) {
      const isLast = activeIdx >= filteredPaperSlots.length - 1;
      const nextSlot = !isLast ? filteredPaperSlots[activeIdx + 1] : null;
      // Record skim telemetry for this question without polluting normal course skim position
      skim.markHasIdea(currentQ.id, null);
      if (nextSlot) {
        setPaperCurrentSlotKey(getSlotKey(nextSlot));
        setPaperNavPage(Math.floor((activeIdx + 1) / 50));
      } else {
        setSkimSummaryOpen(true);
      }
      return;
    }
    if (randomNav.active) {
      const res = randomNav.drawNext();
      if (res.status === 'picked' || res.status === 'history_forward') {
        const nextIdx = filteredQuestions.findIndex((q) => q.id === res.nextQuestionId);
        skim.markHasIdea(currentQ.id, res.nextQuestionId);
        setRandomRoundCompleteNotice(false);
        setCurrentQuestionId(res.nextQuestionId);
        if (nextIdx >= 0) setNavPage(Math.floor(nextIdx / 50));
      } else {
        skim.markHasIdea(currentQ.id, currentQ.id);
        setRandomRoundCompleteNotice(true);
        setSkimSummaryOpen(true);
      }
      return;
    }
    const isLast = activeIdx >= filteredQuestions.length - 1;
    const nextQ = !isLast ? filteredQuestions[activeIdx + 1] : null;
    skim.markHasIdea(currentQ.id, nextQ ? nextQ.id : currentQ.id);
    if (nextQ) {
      setCurrentQuestionId(nextQ.id);
      setNavPage(Math.floor((activeIdx + 1) / 50));
    } else {
      setSkimSummaryOpen(true);
    }
  }, [
    cancelPendingAutoNext,
    currentQ,
    fixedPaperSession,
    activeIdx,
    filteredPaperSlots,
    filteredQuestions,
    randomNav,
    skim,
  ]);

  const handleStartFormalFromSkimWeak = useCallback(
    (targetIds: string[]) => {
      if (targetIds.length === 0) {
        setBanner({ type: 'ok', text: '当前没有使用提示、看过答案或标记重点的题目，无需转入薄弱正式练习。' });
        return;
      }
      setSkimSummaryOpen(false);
      setFormalSubsetIds(targetIds);
      setScopeFilter('all');
      setPreviewAnswer(false);
      skim.setDrillMode('normal');
      setCurrentQuestionId(targetIds[0]);
      setNavPage(0);
      setBanner({
        type: 'ok',
        text: `已将 ${targetIds.length} 道看刷薄弱/重点题转为正式练习（隐藏提示与答案，独立作答评分，原看刷记录完整保留）。`,
      });
    },
    [skim]
  );

  const handleResetSkimRound = useCallback(async () => {
    if (!confirm('确定结束当前看刷轮次并开启新一轮？（原有看刷轮次将被归档保留，不影响正常刷题记录与掌握率）')) {
      return;
    }
    try {
      const fresh = await skim.resetSkimRound('all');
      setSkimSummaryOpen(false);
      if (baseFilteredQuestions[0]?.id) {
        setCurrentQuestionId(baseFilteredQuestions[0].id);
        setNavPage(0);
      }
      setBanner({ type: 'ok', text: `已开启第 ${fresh.roundNo} 轮看刷模式，可重新快速过一遍全部题目！` });
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message || '开启新一轮看刷失败' });
    }
  }, [skim, baseFilteredQuestions]);

  const handleGenerate = async () => {
    setGenerating(true);
    setBanner(null);
    try {
      const res = await drillApi.generateQuestions(course.id, {
        type: genType,
        count: genCount,
        difficulty: genDifficulty,
        chapterIds: filterChapter !== 'all' ? [filterChapter] : [],
        focusKeyPointsOnly,
        customTopic,
        sharePolicy: genSharePolicy,
        visibilityTarget: isAdmin && genSharePolicy === 'course_shared' ? genVisibilityTarget : undefined,
      });
      setFilterType(genType);
      setScopeFilter('all');
      setFormalSubsetIds(null);
      if (isSkimMode) skim.setSkimFilter('all');
      if (res.questions[0]?.id) setCurrentQuestionId(res.questions[0].id);
      setBanner({
        type: 'ok',
        text: `AI 已生成 ${res.questions.length} 道【${QUESTION_TYPE_META[genType].label}】（${genSharePolicy === 'course_shared' ? '已入本课程共享候选题库' : '已存入你的个人题库'}），${isSkimMode ? '已就绪可直接看刷！' : '立即开始刷题！'}`,
      });
      await loadQuestions();
      onRefreshCourse();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setGenerating(false);
    }
  };

  const handleSubmitFeedback = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentQ) return;
    setSubmittingFeedback(true);
    setBanner(null);
    try {
      await drillApi.submitFeedback(currentQ.id, {
        issueType: feedbackReason,
        description: feedbackDetail.trim() || '题目存在质量或答案争议',
        suggestedAnswer: feedbackSuggested.trim(),
      });
      setFeedbackOpen(false);
      setFeedbackDetail('');
      setFeedbackSuggested('');
      setBanner({ type: 'ok', text: '报错反馈已提交！该题已标记为「存在争议」并进入管理员纠错审核队列。' });
      await loadQuestions();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setSubmittingFeedback(false);
    }
  };

  const toggleMultiOption = (qId: string, letter: string) => {
    const cur = new Set((answers[qId] || '').split('').filter(Boolean));
    if (cur.has(letter)) cur.delete(letter);
    else cur.add(letter);
    const next = Array.from(cur).sort().join('');
    updateDraftAnswer(qId, next);
  };

  const getDefaultMaxScore = (q: Question): number => {
    if (['single_choice', 'multiple_choice', 'true_false', 'fill_blank'].includes(q.type)) return 2;
    if (q.type === 'material_analysis' && q.subQuestions && q.subQuestions.length > 0) {
      return q.subQuestions.reduce((s, sq) => s + (sq.score || 15), 0);
    }
    return 10;
  };

  const gradeQuestion = async (
    q: Question,
    answerOverride?: string,
    options?: { reuseExistingItem?: boolean; imageDataOverride?: string }
  ) => {
    const ansToGrade = answerOverride !== undefined ? answerOverride : answers[q.id] || '';
    const imageToGrade = options?.imageDataOverride !== undefined ? options.imageDataOverride : photos[q.id];
    const dedupeKey = `${q.id}::${ansToGrade}::${imageToGrade || ''}`;
    if (inFlightGradeRef.current === dedupeKey) return;
    inFlightGradeRef.current = dedupeKey;

    const existingRes = results[q.id];
    const maxScore = existingRes?.maxScore ?? getDefaultMaxScore(q);
    let subAnswers: Record<string, string> | undefined;
    if (q.type === 'material_analysis' && q.subQuestions && q.subQuestions.length > 0) {
      const parsed = parseMaterialAnswers(ansToGrade, q.subQuestions);
      if (!parsed.legacyText) subAnswers = parsed.map;
    }

    const isObjQ = ['single_choice', 'multiple_choice', 'true_false'].includes(q.type);
    const hasImgForGrade = Boolean(imageToGrade?.trim());
    const initialStageText = isObjQ
      ? '正在本地秒核标准答案...'
      : hasImgForGrade
        ? '正在识别手写答卷并评估步骤...'
        : q.type === 'calculation'
          ? '正在解析计算结果与评估步骤...'
          : '正在按采分点进行语义评分...';

    setGrading(true);
    setGradingStageHint(initialStageText);
    setBanner(null);
    const stageTimer =
      !isObjQ
        ? window.setTimeout(() => {
            setGradingStageHint(hasImgForGrade ? '正在评估手写公式与过程分...' : '正在核对采分点与生成点评...');
          }, 1800)
        : null;
    try {
      const res = await drillApi.gradeAnswer(q.id, {
        userAnswer: ansToGrade,
        userImageData: imageToGrade,
        subAnswers,
        maxScore,
        examItemId: options?.reuseExistingItem ? existingRes?.examItemId : undefined,
      });
      const resolvedMax = res.maxScore ?? maxScore;
      const nowStr = res.attemptedAt || new Date().toISOString();
      setResults((prev) => ({ ...prev, [q.id]: { ...res, maxScore: resolvedMax, attemptedAt: nowStr } }));
      setManualScores((prev) => ({
        ...prev,
        [q.id]: Math.round(resolvedMax * 0.75 * 2) / 2,
      }));
      // Remove unsubmitted draft now that authoritative server submission succeeded
      setDraftsMap((prev) => {
        if (!prev[q.id]) return prev;
        const copy = { ...prev };
        delete copy[q.id];
        return copy;
      });
      if (fixedPaperSession) {
        // Only clear submitted draft cleanly; NEVER overwrite normal drill's question order or current position!
        markQuestionSubmitted(q.id, {});
      } else {
        setLastSubmittedQuestionId(q.id);
        setCurrentQuestionId(q.id);
        const nextQuestionOrder = filteredQuestions.map((x) => x.id);
        markQuestionSubmitted(q.id, {
          currentQuestionId: q.id,
          questionIds: nextQuestionOrder,
        });
      }

      if (
        autoNextOnCorrect &&
        !drillWorkbenchOpenRef.current &&
        res.isCorrect &&
        ['single_choice', 'true_false'].includes(q.type)
      ) {
        cancelPendingAutoNext();
        const scheduledGen = navGenerationRef.current;
        const canAutoAdvance = fixedPaperSession
          ? (() => {
              const curIdx = filteredPaperSlots.findIndex((s) => s.status === 'ok' && s.question.id === q.id);
              return curIdx >= 0 && curIdx < filteredPaperSlots.length - 1;
            })()
          : randomNav.active
            ? randomNav.canGoNext
            : (() => {
                const curIdx = filteredQuestions.findIndex((x) => x.id === q.id);
                return curIdx >= 0 && curIdx < filteredQuestions.length - 1;
              })();

        if (canAutoAdvance) {
          autoNextTimerRef.current = window.setTimeout(() => {
            autoNextTimerRef.current = null;
            if (navGenerationRef.current !== scheduledGen || drillWorkbenchOpenRef.current) return;
            handleGoNextRef.current();
          }, 450);
        }
      }
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      if (stageTimer !== null) window.clearTimeout(stageTimer);
      if (inFlightGradeRef.current === dedupeKey) {
        inFlightGradeRef.current = null;
      }
      setGrading(false);
      setGradingStageHint('');
    }
  };

  const handleSubmitCurrent = async () => {
    if (!currentQ) return;
    await gradeQuestion(currentQ, undefined, { reuseExistingItem: Boolean(results[currentQ.id]?.examItemId) });
  };

  const handlePickInstantOption = (q: Question, value: string) => {
    setAnswers((p) => ({ ...p, [q.id]: value }));
    if (instantJudge && !grading) {
      void gradeQuestion(q, value, { reuseExistingItem: Boolean(results[q.id]?.examItemId) });
    } else {
      updateDraftAnswer(q.id, value);
    }
  };

  // Keyboard shortcuts (strictly separated between Normal Mode & Skim Mode, never hijacking inputs/AI chat)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || targetEl?.isContentEditable) return;
      if (!currentQ || resetModalOpen || historyModalOpen || feedbackOpen || skimSummaryOpen) return;
      if (document.querySelector('[data-testid="handwriting-workbench-modal"]')) return;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handleGoPrev();
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        handleGoNext();
        return;
      }

      if (isSkimMode) {
        if (tag === 'BUTTON' && (e.key === ' ' || e.key === 'Enter')) return;
        if (e.key === ' ') {
          e.preventDefault();
          if (skim.currentStage === 0) void skim.requestHint(currentQ.id, 1);
          else if (skim.currentStage === 1) void skim.requestHint(currentQ.id, 2);
          else if (skim.currentStage === 2) skim.revealAnswer(currentQ.id);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          handleSkimHasIdeaNext();
          return;
        }
        if (e.key.toLowerCase() === 'f') {
          e.preventDefault();
          skim.toggleImportant(currentQ.id);
          return;
        }
        return;
      }

      if (currentQ.type === 'single_choice') {
        const keyMap: Record<string, number> = { a: 0, b: 1, c: 2, d: 3, e: 4, f: 5, '1': 0, '2': 1, '3': 2, '4': 3 };
        const idx = keyMap[e.key.toLowerCase()];
        if (idx !== undefined && currentQ.options[idx]) {
          const opt = currentQ.options[idx];
          const letter = opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + idx);
          handlePickInstantOption(currentQ, letter);
        }
      } else if (currentQ.type === 'true_false') {
        const k = e.key.toLowerCase();
        if (k === '1' || k === 't') handlePickInstantOption(currentQ, '正确');
        else if (k === '2' || k === 'f') handlePickInstantOption(currentQ, '错误');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    currentQ,
    activeIdx,
    handleGoPrev,
    handleGoNext,
    isSkimMode,
    skim,
    handleSkimHasIdeaNext,
    instantJudge,
    autoNextOnCorrect,
    grading,
    resetModalOpen,
    historyModalOpen,
    feedbackOpen,
    skimSummaryOpen,
  ]);

  const handleVariant = async () => {
    if (!currentQ) return;
    setCreatingVariant(true);
    setBanner(null);
    try {
      const variant = await drillApi.generateVariant(currentQ.id);
      setQuestions((prev) => {
        const copy = [...prev];
        copy.splice(activeIdx + 1, 0, variant);
        return copy;
      });
      setCurrentQuestionId(variant.id);
      setBanner({ type: 'ok', text: '已针对该知识点生成 1 道同类变式巩固题，趁热打铁再做一遍！' });
      onRefreshCourse();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setCreatingVariant(false);
    }
  };

  const handleDeleteQuestion = async (id: string) => {
    if (!confirm('确定从题库中删除这道题？')) return;
    await drillApi.deleteQuestion(id);
    await loadQuestions();
    onRefreshCourse();
  };

  // Continue / First Unanswered / Reset Round / History handlers
  const handleJumpFirstUnanswered = () => {
    const idx = filteredQuestions.findIndex((q) => !results[q.id]);
    if (idx < 0) {
      setBanner({ type: 'ok', text: '当前筛选范围内所有题目均已完成作答！' });
      return;
    }
    goToIndex(idx);
  };

  const handleContinueLast = () => {
    const targetId = lastSubmittedQuestionId || currentQuestionId;
    if (!targetId) {
      handleJumpFirstUnanswered();
      return;
    }
    const idx = filteredQuestions.findIndex((q) => q.id === targetId);
    if (idx >= 0) {
      goToIndex(idx);
    } else {
      // Clear restrictive scopeFilter/keyword so we can jump straight to the last practiced question
      setScopeFilter('all');
      setSearchKeyword('');
      setCurrentQuestionId(targetId);
    }
  };

  const handleConfirmResetRound = async () => {
    setResetting(true);
    setBanner(null);
    try {
      const activeTypeLabel = ALL_TYPES.find((t) => t.value === filterType)?.label || '全部题型';
      const firstQId = filteredQuestions[0]?.id || null;
      const fresh = await resetRound({
        keepFilters: { ...currentFilters, scopeFilter: 'all' },
        filterSummaryLabel: activeTypeLabel,
        fallbackFirstQuestionId: firstQId,
      });
      setPastRounds(fresh.pastRounds || []);
      setResults({});
      setAnswers({});
      setPhotos({});
      setDraftsMap({});
      setScopeFilter('all');
      setLastSubmittedQuestionId(null);
      setSavedOrderIds([]);
      setCurrentQuestionId(firstQId);
      setNavPage(0);
      setResetModalOpen(false);
      setBanner({
        type: 'ok',
        text: `已开启第 ${fresh.roundNo} 轮专项刷题！之前的历史成绩、错题本与知识点掌握率均已完整保留。`,
      });
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message || '开启新一轮失败' });
    } finally {
      setResetting(false);
    }
  };

  const handleOpenHistory = async () => {
    setHistoryModalOpen(true);
    setHistoryLoading(true);
    try {
      const res = await drillApi.getDrillHistory(course.id);
      setHistoryData(res);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message || '加载历史记录失败' });
    } finally {
      setHistoryLoading(false);
    }
  };

  const activeTypeLabel = ALL_TYPES.find((t) => t.value === filterType)?.label || '全部题型';

  return (
    <div className={immersiveMode ? 'fixed inset-0 z-40 overflow-y-auto bg-slate-50 p-4 sm:p-6 space-y-4' : 'space-y-4'}>
      {/* Immersive Mode Top Bar */}
      {immersiveMode ? (
        <div className="mx-auto max-w-[1440px] flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-indigo-200 bg-white px-4 py-2.5 shadow-sm">
          <div className="flex items-center gap-2.5 text-xs">
            <span className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-2.5 py-1 font-bold text-white">
              <Target className="h-3.5 w-3.5" /> {isSkimMode ? '沉浸看刷模式' : '沉浸刷题模式'}
            </span>
            <div className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-100 p-0.5">
              <button
                type="button"
                onClick={() => skim.setDrillMode('normal')}
                className={`rounded-md px-2 py-0.5 text-[11px] font-bold transition ${
                  !isSkimMode ? 'bg-white text-indigo-700 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                正常刷题
              </button>
              <button
                type="button"
                onClick={() => skim.setDrillMode('skim')}
                className={`rounded-md px-2 py-0.5 text-[11px] font-bold transition ${
                  isSkimMode ? 'bg-emerald-600 text-white shadow-2xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                看刷模式
              </button>
            </div>
            <span className="font-bold text-slate-800">{course.name}</span>
            <span className="text-slate-400">·</span>
            <span className="text-slate-600">
              第 <strong>{filteredQuestions.length > 0 ? activeIdx + 1 : 0}</strong> / {filteredQuestions.length} 题（{activeTypeLabel}）
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setRightPanelOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              {rightPanelOpen ? <PanelRightClose className="h-3.5 w-3.5" /> : <PanelRightOpen className="h-3.5 w-3.5" />}
              {rightPanelOpen ? '收起侧栏' : '展开侧栏'}
            </button>
            <button
              onClick={() => setImmersiveMode(false)}
              className="inline-flex items-center gap-1 rounded-xl bg-slate-900 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-slate-800"
            >
              <Minimize2 className="h-3.5 w-3.5" /> 退出沉浸模式
            </button>
          </div>
        </div>
      ) : (
        /* Collapsible Full Practice Workbench Header & Config Panel */
        <div data-ai-target="drill-filter-bar" className="rounded-2xl border border-slate-200 bg-white shadow-xs overflow-hidden">
          {fixedPaperSession && (
            <div
              data-testid="fixed-paper-drill-banner"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-200 bg-indigo-50 px-4 py-2.5 text-xs text-indigo-950"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-md bg-indigo-600 px-2 py-0.5 text-[10px] font-bold text-white">
                  {isSkimMode ? '原卷看刷模式' : '原卷逐题练习'}
                </span>
                <span className="font-bold">《{fixedPaperSession.title}》</span>
                <span data-testid="fixed-paper-count-summary" className="text-indigo-700 font-semibold">
                  {isPaperFiltered
                    ? `当前原卷内筛选 ${filteredPaperSlots.length} / 原卷共 ${paperSlots.length} 题`
                    : `完整原卷共 ${paperSlots.length} 题（独立进度 · 不继承普通刷题筛选）`}
                </span>
                {isPaperFiltered && (
                  <button
                    type="button"
                    data-testid="reset-paper-filter-btn"
                    onClick={() => {
                      setPaperScopeFilter('all');
                      setPaperSkimFilter('all');
                      setPaperTypeFilter('all');
                      setPaperSearch('');
                    }}
                    className="rounded-md bg-white border border-indigo-300 px-2 py-0.5 text-[10px] font-bold text-indigo-700 hover:bg-indigo-100"
                  >
                    恢复完整原卷
                  </button>
                )}
              </div>
              {onExitFixedPaper && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="exit-fixed-paper-to-normal-btn"
                    onClick={() => onExitFixedPaper('normal_drill')}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-bold text-slate-700 hover:bg-slate-50"
                  >
                    恢复普通刷题
                  </button>
                  <button
                    type="button"
                    data-testid="exit-fixed-paper-btn"
                    onClick={() => onExitFixedPaper('past_papers')}
                    className="inline-flex items-center gap-1 rounded-lg border border-indigo-300 bg-white px-2.5 py-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-100"
                  >
                    <X className="h-3 w-3" /> 返回历年真题
                  </button>
                </div>
              )}
            </div>
          )}
          {fixedPaperSession && (paperMissingItems.length > 0 || (paperIntegrity?.missingGapNumbers.length || 0) > 0) && (
            <div
              data-testid="past-paper-missing-banner"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  {paperMissingItems.length > 0 && (
                    <div className="font-bold">
                      原卷清单缺题 {paperMissingItems.length} 道：{paperMissingItems.map((m) => `第${m.rawNumber}题`).join('、')}
                      （已保留原题号占位，不会静默跳题、重排题号或以 AI 补题）
                    </div>
                  )}
                  {(paperIntegrity?.missingGapNumbers.length || 0) > 0 && (
                    <div>
                      题号不连续缺口：{paperIntegrity?.missingGapNumbers.slice(0, 10).join('、')}
                      {(paperIntegrity?.missingGapNumbers.length || 0) > 10 ? ` 等共 ${paperIntegrity?.missingGapNumbers.length} 处` : ''}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
          {/* Row 0: Unified Single-Row Compact Toolbar (Zero multi-row stack on iPad!) */}
          <div
            data-testid="drill-top-toolbar"
            className="flex items-center justify-between gap-2 px-3 sm:px-4 py-2 border-b border-slate-100"
          >
            <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
              {/* Segmented Mode Control: 刷题 | 看刷 */}
              <div
                role="tablist"
                aria-label="刷题模式切换"
                className="inline-flex items-center rounded-xl border border-slate-200 bg-slate-100 p-0.5 shrink-0"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={!isSkimMode}
                  data-testid="drill-mode-normal"
                  onClick={() => {
                    if (fixedPaperSession) setPaperDrillMode('normal');
                    else skim.setDrillMode('normal');
                  }}
                  className={`rounded-lg px-2.5 sm:px-3 py-1 text-xs font-bold transition whitespace-nowrap ${
                    !isSkimMode
                      ? 'bg-white text-indigo-700 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  刷题
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={isSkimMode}
                  data-testid="drill-mode-skim"
                  onClick={() => {
                    if (fixedPaperSession) {
                      setPaperDrillMode('skim');
                    } else {
                      skim.setDrillMode('skim');
                      if (currentQ) skim.saveCurrentSkimPosition(currentQ.id);
                    }
                  }}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 sm:px-3 py-1 text-xs font-bold transition whitespace-nowrap ${
                    isSkimMode
                      ? 'bg-emerald-600 text-white shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Eye className="h-3.5 w-3.5 shrink-0" /> 看刷
                </button>
              </div>

              <span className="hidden md:inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600 whitespace-nowrap shrink-0">
                {fixedPaperSession
                  ? `原卷 ${totalDisplayCount}/${paperSlots.length}`
                  : `${activeTypeLabel} · ${filteredQuestions.length}题`}
              </span>

              {!fixedPaperSession && randomNav.active && (
                <span
                  data-testid="drill-random-badge"
                  className="inline-flex items-center gap-1 rounded-full bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 whitespace-nowrap shrink-0"
                  title="已开启知识点均衡随机下一题"
                >
                  <Shuffle className="h-3 w-3 shrink-0" />
                  <span>
                    随机 {randomNav.visitedCountInScope}/{filteredQuestions.length}
                  </span>
                </span>
              )}

              {!isSkimMode && formalSubsetIds && (
                <button
                  type="button"
                  data-testid="clear-formal-subset-btn"
                  onClick={() => setFormalSubsetIds(null)}
                  className="rounded-full bg-violet-50 border border-violet-200 px-2 py-0.5 text-[11px] font-bold text-violet-700 hover:bg-violet-100 whitespace-nowrap shrink-0"
                >
                  薄弱专练({formalSubsetIds.length}) ✕
                </button>
              )}

              {filterKpId !== 'all' && (
                <button
                  type="button"
                  onClick={() => setFilterKpId('all')}
                  className="rounded-full bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 whitespace-nowrap shrink-0"
                >
                  单考点 ✕
                </button>
              )}

              {/* Minimal Sync Status Icon (expands text ONLY on unsynced error!) */}
              {syncState === 'synced' && (
                <span
                  data-testid="drill-sync-badge"
                  className="inline-flex items-center justify-center h-6 w-6 rounded-full text-emerald-600 shrink-0"
                  title="进度已同步"
                >
                  <Cloud className="h-3.5 w-3.5" />
                </span>
              )}
              {syncState === 'syncing' && (
                <span className="inline-flex items-center justify-center h-6 w-6 rounded-full text-indigo-600 shrink-0" title="保存中">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                </span>
              )}
              {syncState === 'unsynced' && (
                <button
                  type="button"
                  onClick={() => void flushNow()}
                  className="inline-flex items-center gap-1 rounded-full bg-amber-50 border border-amber-300 px-2 py-0.5 text-[11px] font-bold text-amber-800 hover:bg-amber-100 whitespace-nowrap shrink-0"
                  title={syncErrorMsg || '点击立即重试同步'}
                >
                  <CloudOff className="h-3 w-3 shrink-0" /> 未同步·重试
                </button>
              )}
            </div>

            {/* Right Controls: 筛选 · 答题卡 · 更多 (all strictly whitespace-nowrap shrink-0!) */}
            <div className="flex items-center gap-1.5 shrink-0">
              {(() => {
                const activeFilterCount = fixedPaperSession
                  ? (paperScopeFilter !== 'all' ? 1 : 0) +
                    (paperSkimFilter !== 'all' ? 1 : 0) +
                    (paperTypeFilter !== 'all' ? 1 : 0) +
                    (paperSearch.trim() ? 1 : 0)
                  : (filterType !== 'all' ? 1 : 0) +
                    (filterSource !== 'all' ? 1 : 0) +
                    (filterDifficulty !== 'all' ? 1 : 0) +
                    (filterChapter !== 'all' ? 1 : 0) +
                    (scopeFilter !== 'all' ? 1 : 0) +
                    (isSkimMode && skim.skimFilter !== 'all' ? 1 : 0) +
                    (searchKeyword.trim() ? 1 : 0);
                return (
                  <button
                    type="button"
                    data-testid="drill-filter-btn"
                    onClick={toggleConfigOpen}
                    className={`inline-flex h-9 items-center gap-1 rounded-xl border px-2.5 sm:px-3 text-xs font-semibold transition whitespace-nowrap shrink-0 ${
                      configOpen || activeFilterCount > 0
                        ? 'border-indigo-300 bg-indigo-50 text-indigo-700'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
                    <span>筛选</span>
                    {activeFilterCount > 0 && (
                      <span className="rounded-full bg-indigo-600 px-1.5 text-[10px] font-bold text-white">
                        {activeFilterCount}
                      </span>
                    )}
                    {configOpen ? <ChevronUp className="h-3.5 w-3.5 shrink-0" /> : <ChevronDown className="h-3.5 w-3.5 shrink-0" />}
                  </button>
                );
              })()}

              <button
                type="button"
                data-testid="drill-sheet-toggle-btn"
                onClick={toggleRightPanelOpen}
                className={`inline-flex h-9 items-center gap-1.5 rounded-xl border px-2.5 sm:px-3 text-xs font-semibold transition whitespace-nowrap shrink-0 ${
                  rightPanelOpen
                    ? 'border-indigo-300 bg-indigo-50 text-indigo-700'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
                title={rightPanelOpen ? '收起答题卡与笔记' : '展开答题卡与笔记'}
              >
                <ListChecks className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden sm:inline">答题卡</span>
                <span className="font-mono text-[11px] font-bold text-slate-500">
                  {isSkimMode
                    ? `${skimStats.viewed}/${skimStats.total}`
                    : `${scopedStats.graded + scopedStats.pending}/${scopedStats.total}`}
                </span>
              </button>

              <button
                ref={topMoreBtnRef}
                type="button"
                data-testid="drill-more-menu-btn"
                aria-label="更多刷题操作"
                onClick={() => {
                  setTopMoreOpen((prev) => {
                    const next = !prev;
                    if (next && topMoreBtnRef.current) {
                      const r = topMoreBtnRef.current.getBoundingClientRect();
                      const menuW = 216;
                      setTopMorePos({
                        top: Math.min(r.bottom + 6, window.innerHeight - 280),
                        left: Math.max(8, Math.min(r.right - menuW, window.innerWidth - menuW - 8)),
                      });
                    }
                    return next;
                  });
                }}
                className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 shrink-0"
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Portal Top More Menu (never clipped by overflow!) */}
          {topMoreOpen && typeof document !== 'undefined' &&
            createPortal(
              <>
                <div
                  className="fixed inset-0 z-[84] bg-transparent"
                  onPointerDown={() => setTopMoreOpen(false)}
                />
                <div
                  data-testid="drill-more-menu"
                  style={{
                    position: 'fixed',
                    top: `${topMorePos?.top ?? 56}px`,
                    left: `${topMorePos?.left ?? 16}px`,
                    width: '216px',
                  }}
                  className="z-[85] rounded-2xl border border-slate-200 bg-white p-1.5 shadow-2xl text-xs space-y-0.5"
                >
                  {isSkimMode ? (
                    <>
                      <button
                        type="button"
                        data-testid="skim-to-formal-btn"
                        disabled={baseWeakSkimIds.length === 0}
                        onClick={() => {
                          setTopMoreOpen(false);
                          handleStartFormalFromSkimWeak(baseWeakSkimIds);
                        }}
                        className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-left font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-40 whitespace-nowrap"
                      >
                        <PenTool className="h-3.5 w-3.5 shrink-0" /> 转为正式练习 ({baseWeakSkimIds.length})
                      </button>
                      <button
                        type="button"
                        data-testid="skim-open-summary-btn"
                        onClick={() => {
                          setTopMoreOpen(false);
                          setSkimSummaryOpen(true);
                        }}
                        className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-left font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                      >
                        <BarChart3 className="h-3.5 w-3.5 text-indigo-600 shrink-0" /> 看刷总结
                      </button>
                      <button
                        type="button"
                        data-testid="skim-reset-round-btn"
                        onClick={() => {
                          setTopMoreOpen(false);
                          void handleResetSkimRound();
                        }}
                        disabled={skim.resettingSkim}
                        className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-left font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-40 whitespace-nowrap"
                      >
                        <RotateCcw className="h-3.5 w-3.5 shrink-0" /> 重新看刷全部
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setTopMoreOpen(false);
                          handleJumpFirstUnanswered();
                        }}
                        className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-left font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                      >
                        <SkipForward className="h-3.5 w-3.5 text-emerald-600 shrink-0" /> 下一未做
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setTopMoreOpen(false);
                          handleContinueLast();
                        }}
                        className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-left font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                      >
                        <Play className="h-3.5 w-3.5 text-indigo-600 shrink-0" /> 继续上次练习
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setTopMoreOpen(false);
                          void handleOpenHistory();
                        }}
                        className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-left font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                      >
                        <History className="h-3.5 w-3.5 text-indigo-600 shrink-0" /> 历史练习记录
                        {pastRounds.length > 0 && <span className="ml-auto text-[10px] text-slate-400">第{roundNo}轮</span>}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setTopMoreOpen(false);
                          setResetModalOpen(true);
                        }}
                        className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-left font-medium text-rose-700 hover:bg-rose-50 whitespace-nowrap"
                      >
                        <RotateCcw className="h-3.5 w-3.5 shrink-0" /> 重新开始本轮
                      </button>
                    </>
                  )}
                  <div className="my-1 border-t border-slate-100" />
                  <button
                    type="button"
                    onClick={() => {
                      setTopMoreOpen(false);
                      setImmersiveMode(true);
                    }}
                    className="w-full flex items-center gap-2 rounded-xl px-3 py-2 text-left font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                  >
                    <Maximize2 className="h-3.5 w-3.5 text-slate-500 shrink-0" /> 沉浸模式
                  </button>
                </div>
              </>,
              document.body
            )}

          {/* Conditional Slim Recovery Pill (only when recoverable progress exists and not dismissed!) */}
          {!isSkimMode && recoveredCount > 0 && !recoveryDismissed && lastSubmittedQuestionId && currentQ?.id !== lastSubmittedQuestionId && (
            <div className="flex items-center justify-between gap-2 px-3 sm:px-4 py-1.5 bg-indigo-50/70 border-b border-indigo-100 text-xs">
              <span className="text-indigo-900 truncate">已恢复本轮进度（已完成 {recoveredCount} 题）</span>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    handleContinueLast();
                    setRecoveryDismissed(true);
                  }}
                  className="rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-indigo-700 whitespace-nowrap"
                >
                  继续上次
                </button>
                <button
                  type="button"
                  aria-label="关闭恢复提示"
                  onClick={() => setRecoveryDismissed(true)}
                  className="rounded p-1 text-indigo-400 hover:text-indigo-700"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Expandable Filter, Search, Scope & AI Generator Panel */}
          {configOpen && (
            <div data-testid="drill-filter-panel" className="p-3.5 sm:p-4 space-y-3 bg-slate-50/60 border-b border-slate-100">
              {/* Search + Scope / Skim Quick Filters */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex-1 min-w-[180px]">
                  <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={fixedPaperSession ? paperSearch : searchKeyword}
                    onChange={(e) => (fixedPaperSession ? setPaperSearch(e.target.value) : setSearchKeyword(e.target.value))}
                    placeholder={fixedPaperSession ? '搜原卷题号或关键词...' : '搜题干或知识点...'}
                    className="w-full rounded-xl border border-slate-200 bg-white pl-8 pr-3 py-1.5 text-xs focus:border-indigo-400 focus:outline-none"
                  />
                </div>

                {isSkimMode ? (
                  <div className="inline-flex flex-wrap items-center rounded-xl border border-emerald-200 bg-white p-0.5 gap-0.5">
                    {(
                      [
                        ['all', '全部'],
                        ['unviewed', '未浏览'],
                        ['hinted', '需提示'],
                        ['revealed', '看过答案'],
                        ['important', '重点'],
                        ['weak', '薄弱'],
                      ] as const
                    ).map(([val, lbl]) => (
                      <button
                        key={val}
                        type="button"
                        data-testid={`skim-filter-${val}`}
                        onClick={() => (fixedPaperSession ? setPaperSkimFilter(val) : skim.setSkimFilter(val))}
                        className={`rounded-lg px-2 py-1 text-[11px] font-semibold transition whitespace-nowrap ${
                          (fixedPaperSession ? paperSkimFilter : skim.skimFilter) === val
                            ? 'bg-emerald-600 text-white'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="inline-flex items-center rounded-xl border border-slate-200 bg-white p-0.5">
                    {(
                      [
                        ['all', '全部'],
                        ['unanswered', '只练未做'],
                        ['wrong', '只练错题'],
                      ] as const
                    ).map(([val, lbl]) => (
                      <button
                        key={val}
                        type="button"
                        data-testid={`drill-scope-${val}`}
                        onClick={() => (fixedPaperSession ? setPaperScopeFilter(val) : setScopeFilter(val))}
                        className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition whitespace-nowrap ${
                          (fixedPaperSession ? paperScopeFilter : scopeFilter) === val
                            ? 'bg-slate-900 text-white'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {!fixedPaperSession && (
              <>
              {/* Row 1: Type Filter Pills + Source + Difficulty + Chapter + Practice Preferences */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap gap-1.5">
                  {ALL_TYPES.map((t) => (
                    <button
                      key={t.value}
                      data-testid={`drill-type-${t.value}`}
                      onClick={() => setFilterType(t.value)}
                      className={`rounded-lg px-2.5 py-1 text-xs font-medium transition whitespace-nowrap ${
                        filterType === t.value
                          ? 'bg-slate-900 text-white shadow-xs'
                          : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={filterSource}
                      onChange={(e) => setFilterSource(e.target.value)}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700"
                    >
                      <option value="all">全部题源 ({questions.length})</option>
                      <option value="extracted_past_exam">老师历年真题</option>
                      <option value="textbook_bank">书本配套题库</option>
                      <option value="generated">AI 生成新题</option>
                      <option value="variant">错题变式题</option>
                    </select>
                    <select
                      value={filterDifficulty}
                      onChange={(e) => setFilterDifficulty(e.target.value as QuestionDifficulty | 'all')}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700"
                    >
                      <option value="all">全部难度</option>
                      <option value="easy">基础</option>
                      <option value="medium">中等</option>
                      <option value="hard">拔高</option>
                    </select>
                    <select
                      value={filterChapter}
                      onChange={(e) => setFilterChapter(e.target.value)}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 max-w-[200px]"
                    >
                      <option value="all">全部章节范围</option>
                      {chapters.map((c, idx) => (
                        <option key={c.id} value={c.id}>
                          {idx + 1}. {c.title}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex flex-wrap items-center gap-3.5 text-xs text-slate-600">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer" title="单选和判断题点击选项后立即出答案与解析">
                      <input
                        type="checkbox"
                        checked={instantJudge}
                        onChange={(e) => setInstantJudge(e.target.checked)}
                        className="rounded border-slate-300 text-indigo-600"
                      />
                      点击即出答案
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer" title="单选/判断答对后 0.45 秒自动跳下一题">
                      <input
                        type="checkbox"
                        checked={autoNextOnCorrect}
                        onChange={(e) => setAutoNextOnCorrect(e.target.checked)}
                        className="rounded border-slate-300 text-emerald-600"
                      />
                      答对自动下一题
                    </label>
                    <span className="relative inline-flex items-center gap-1">
                      <label
                        className="inline-flex items-center gap-1.5 cursor-pointer"
                        title="随机切换题目，优先覆盖不同知识点，减少连续重复。"
                      >
                        <input
                          type="checkbox"
                          data-testid="drill-random-next-checkbox"
                          checked={randomNav.enabled}
                          onChange={(e) => {
                            cancelPendingAutoNext();
                            randomNav.setEnabled(e.target.checked);
                            if (!e.target.checked) setRandomRoundCompleteNotice(false);
                          }}
                          className="rounded border-slate-300 text-indigo-600"
                        />
                        随机下一题
                      </label>
                      <button
                        type="button"
                        data-testid="drill-random-help-btn"
                        aria-label="随机下一题说明"
                        title="随机切换题目，优先覆盖不同知识点，减少连续重复。"
                        onClick={() => setRandomHelpOpen((v) => !v)}
                        onBlur={() => setRandomHelpOpen(false)}
                        className="inline-flex items-center justify-center rounded-full p-0.5 text-slate-400 hover:text-indigo-600"
                      >
                        <HelpCircle className="h-3.5 w-3.5" />
                      </button>
                      {randomHelpOpen && (
                        <div
                          role="tooltip"
                          data-testid="drill-random-help-popover"
                          className="absolute bottom-full left-0 z-30 mb-1.5 w-56 rounded-xl border border-slate-200 bg-slate-900 px-2.5 py-2 text-[11px] leading-relaxed text-white shadow-lg"
                        >
                          随机切换题目，优先覆盖不同知识点，减少连续重复。
                        </div>
                      )}
                    </span>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer" title="普通练习默认包含待核验题目，取消勾选可仅刷已核验/已纠正题">
                      <input
                        type="checkbox"
                        checked={includeUnverified}
                        onChange={(e) => setIncludeUnverified(e.target.checked)}
                        className="rounded border-slate-300 text-indigo-600"
                      />
                      含待核验题
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer" title="默认仅显示考纲范围内有效题目">
                      <input
                        type="checkbox"
                        checked={includeOutOfScope}
                        onChange={(e) => setIncludeOutOfScope(e.target.checked)}
                        className="rounded border-slate-300 text-amber-600"
                      />
                      含超纲题库
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={focusKeyPointsOnly}
                        onChange={(e) => setFocusKeyPointsOnly(e.target.checked)}
                        className="rounded border-slate-300 text-indigo-600"
                      />
                      优先命中老师重点
                    </label>
                  </div>
                </div>
              </div>

              {/* Row 2: AI Targeted Question Generator */}
              <div className="grid grid-cols-2 md:grid-cols-12 gap-2 items-end pt-3 border-t border-slate-200/80">
                <div className="md:col-span-2">
                  <label className="block text-[10px] font-semibold text-slate-500 mb-1">AI 出题题型</label>
                  <select
                    value={genType}
                    onChange={(e) => setGenType(e.target.value as QuestionType)}
                    className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium bg-white"
                  >
                    {ALL_TYPES.filter((t) => t.value !== 'all').map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-3">
                  <label className="block text-[10px] font-semibold text-slate-500 mb-1">题量 & 难度</label>
                  <div className="flex gap-1.5">
                    <input
                      type="number"
                      min={1}
                      max={12}
                      value={genCount}
                      onChange={(e) => setGenCount(Number(e.target.value) || 5)}
                      className="w-16 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-center font-semibold"
                    />
                    <select
                      value={genDifficulty}
                      onChange={(e) => setGenDifficulty(e.target.value as typeof genDifficulty)}
                      className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-xs bg-white"
                    >
                      <option value="mixed">混合难度</option>
                      <option value="easy">基础</option>
                      <option value="medium">中等</option>
                      <option value="hard">拔高</option>
                    </select>
                  </div>
                </div>

                <div className="col-span-2 md:col-span-5">
                  <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                    指定出题考点 & 共享归属（默认同课程共享，降低重复出题 Token）
                  </label>
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={customTopic}
                      onChange={(e) => setCustomTopic(e.target.value)}
                      placeholder={`输入《${course.name}》想专项巩固的考点关键词...`}
                      className="flex-1 min-w-0 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs focus:border-indigo-400 focus:outline-none"
                    />
                    <select
                      data-testid="drill-share-policy-select"
                      value={genSharePolicy}
                      onChange={(e) => setGenSharePolicy(e.target.value as QuestionSharePolicy)}
                      className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-700"
                      title="选择 AI 生成题目的可见归属"
                    >
                      <option value="course_shared">同课程共享</option>
                      <option value="private">仅自己使用</option>
                    </select>
                    {isAdmin && genSharePolicy === 'course_shared' && (
                      <select
                        value={genVisibilityTarget}
                        onChange={(e) => setGenVisibilityTarget(e.target.value as 'public' | 'private' | 'pending_review')}
                        className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-700"
                        title="管理员入库选项"
                      >
                        <option value="public">入共享候选库</option>
                        <option value="pending_review">入待审核库</option>
                      </select>
                    )}
                  </div>
                </div>

                <div className="col-span-2 md:col-span-2">
                  <button
                    onClick={handleGenerate}
                    disabled={generating}
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50 whitespace-nowrap"
                  >
                    {generating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                    AI 出题
                  </button>
                </div>
              </div>
              </>
              )}
            </div>
          )}
        </div>
      )}

      {banner && (
        <div
          className={`rounded-xl border px-4 py-3 text-xs font-medium ${
            banner.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {banner.text}
        </div>
      )}

      {/* Main Practice Arena */}
      {!hydrated || !questionsLoaded ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-14 text-center text-xs text-slate-400">
          <Loader2 className="h-5 w-5 animate-spin mx-auto mb-2 text-indigo-500" />
          正在恢复你的个人刷题进度与历史作答记录...
        </div>
      ) : totalDisplayCount === 0 ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-14 text-center space-y-2">
          <Target className="h-10 w-10 text-slate-300 mx-auto" />
          <div className="text-base font-bold text-slate-700">当前筛选条件下暂无题目</div>
          <p className="text-xs text-slate-400">
            {fixedPaperSession && isPaperFiltered
              ? '当前原卷内部筛选下暂无匹配题目，点击下方按钮即可恢复显示完整原卷。'
              : isSkimMode && skim.skimFilter !== 'all'
                ? '当前看刷筛选分类下暂无题目，可切换回「全部题目」继续快速阅题。'
                : scopeFilter === 'wrong'
                  ? '本轮当前筛选下暂无错题，可以切换回「全部题目」或「只练未做题」。'
                  : scopeFilter === 'unanswered'
                    ? '恭喜！当前筛选范围内已无未做题目。'
                    : '点击上方「AI 出一组题」立刻生成专项练习，或清空搜索词/切换其他题型查看已有题库。'}
          </p>
          {fixedPaperSession && isPaperFiltered ? (
            <button
              type="button"
              onClick={() => {
                setPaperScopeFilter('all');
                setPaperSkimFilter('all');
                setPaperTypeFilter('all');
                setPaperSearch('');
              }}
              className="mt-2 rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-indigo-700"
            >
              恢复显示完整原卷
            </button>
          ) : isSkimMode && skim.skimFilter !== 'all' ? (
            <button
              type="button"
              onClick={() => skim.setSkimFilter('all')}
              className="mt-2 rounded-xl bg-emerald-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-emerald-700"
            >
              返回「全部题目」
            </button>
          ) : scopeFilter !== 'all' ? (
            <button
              type="button"
              onClick={() => setScopeFilter('all')}
              className="mt-2 rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-indigo-700"
            >
              返回「全部题目」
            </button>
          ) : null}
        </div>
      ) : (
        <div
          ref={arenaRef}
          className={
            immersiveMode
              ? 'mx-auto max-w-[1440px] flex flex-row gap-4 items-start'
              : 'flex flex-row gap-4 items-start'
          }
        >
          {/* Active Question Card (OR Explicit Missing-Question Placeholder Card for Past Papers!) */}
          <div
            data-qid={currentQ?.id || undefined}
            className="flex-1 min-w-0 w-full rounded-2xl border border-slate-200/90 bg-white p-4 sm:p-6 space-y-4 sm:space-y-5"
          >
            {fixedPaperSession && activePaperSlot?.status === 'missing' ? (
              <div data-testid="past-paper-missing-slot-card" className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-100 pb-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span data-testid="drill-position" className="text-sm font-bold text-slate-400">
                      第 {activeIdx + 1} / {totalDisplayCount} 题
                    </span>
                    {activePaperSlot.sectionTitle && (
                      <span className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-bold text-white">
                        {activePaperSlot.sectionTitle}
                      </span>
                    )}
                    <span className="rounded-md bg-amber-100 border border-amber-300 px-2 py-0.5 text-xs font-bold text-amber-900">
                      原题号 {activePaperSlot.rawNumber} · 原卷缺题占位
                    </span>
                    {activePaperSlot.maxScore > 0 && (
                      <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs text-slate-600">
                        {activePaperSlot.maxScore}分（
                        {activePaperSlot.scoreSource === 'original_paper'
                          ? '原卷标注'
                          : activePaperSlot.scoreSource === 'manual_confirmed'
                            ? '人工确认'
                            : '题型估算'}
                        ）
                      </span>
                    )}
                  </div>
                </div>
                <div className="rounded-2xl border border-dashed border-amber-300 bg-amber-50/70 p-6 space-y-2.5">
                  <div className="flex items-center gap-2 text-sm font-extrabold text-amber-950">
                    <AlertTriangle className="h-5 w-5 text-amber-600 shrink-0" />
                    原卷第 {activePaperSlot.rawNumber} 题缺失（保留原题号，不静默跳题、不自动 AI 补题）
                  </div>
                  <p className="text-xs text-amber-900/90 leading-relaxed">{activePaperSlot.missingReason}</p>
                  <p className="text-[11px] text-amber-800">
                    原始题目引用 ID：<code className="font-mono">{activePaperSlot.questionId}</code> · 你可以继续浏览其他真题，或在「历年真题」中联系管理员对照原卷补齐该题。
                  </p>
                </div>
                <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                  <button
                    type="button"
                    disabled={activeIdx <= 0}
                    onClick={() => goToIndex(activeIdx - 1)}
                    className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40"
                  >
                    ← 上一题
                  </button>
                  <button
                    type="button"
                    disabled={activeIdx >= totalDisplayCount - 1}
                    onClick={() => goToIndex(activeIdx + 1)}
                    className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-40"
                  >
                    下一题 →
                  </button>
                </div>
              </div>
            ) : currentQ && (
              <>
                {/* Clean Anti-Wrap Question Header: `35 / 714   单选题 · 中等   ✓      ☆   ✎   问AI   ⋯` */}
                <div
                  data-testid="drill-question-header"
                  className="flex items-center justify-between gap-2 border-b border-slate-100 pb-3"
                >
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0 flex-1">
                    <span
                      data-testid="drill-position"
                      className="text-sm sm:text-base font-extrabold tabular-nums text-slate-900 whitespace-nowrap"
                    >
                      {activeIdx + 1} <span className="text-slate-400 font-semibold">/ {totalDisplayCount}</span>
                    </span>
                    <span
                      className={`rounded-lg border px-2 py-0.5 text-xs font-semibold whitespace-nowrap ${
                        QUESTION_TYPE_META[currentQ.type]?.color || 'bg-slate-100 text-slate-700'
                      }`}
                    >
                      {QUESTION_TYPE_META[currentQ.type]?.label || currentQ.type}
                      {' · '}
                      {currentQ.difficulty === 'easy' ? '基础' : currentQ.difficulty === 'hard' ? '拔高' : '中等'}
                    </span>

                    {fixedPaperSession && fixedPaperMetaByQid.get(currentQ.id) && (
                      <>
                        {fixedPaperMetaByQid.get(currentQ.id)?.sectionTitle && (
                          <span className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-bold text-white whitespace-nowrap">
                            {fixedPaperMetaByQid.get(currentQ.id)?.sectionTitle}
                          </span>
                        )}
                        <span className="rounded-md bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-[11px] font-bold text-indigo-800 whitespace-nowrap">
                          原{fixedPaperMetaByQid.get(currentQ.id)?.rawNumber || activeIdx + 1}
                          {fixedPaperMetaByQid.get(currentQ.id)?.maxScore
                            ? ` · ${fixedPaperMetaByQid.get(currentQ.id)?.maxScore}分`
                            : ''}
                        </span>
                        {(fixedPaperMetaByQid.get(currentQ.id)?.outOfScope || currentQ.scopeStatus === 'out_of_scope') && (
                          <span className="rounded-md bg-amber-50 border border-amber-200 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 whitespace-nowrap">
                            超纲
                          </span>
                        )}
                      </>
                    )}

                    {currentQ.qualityStatus === 'human_verified' && (
                      <span title="人工已核验" className="inline-flex items-center text-emerald-600 shrink-0">
                        <CheckCircle2 className="h-4 w-4" />
                      </span>
                    )}
                    {currentQ.qualityStatus === 'disputed' && (
                      <span className="rounded-md bg-rose-50 border border-rose-200 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 whitespace-nowrap">
                        争议
                      </span>
                    )}
                    {currentQ.qualityStatus === 'corrected' && (
                      <span className="rounded-md bg-teal-50 border border-teal-200 px-1.5 py-0.5 text-[10px] font-semibold text-teal-700 whitespace-nowrap">
                        已纠正
                      </span>
                    )}
                  </div>

                  {/* Right Actions: Strictly whitespace-nowrap shrink-0 icon-first buttons (ZERO Chinese vertical wrap!) */}
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      aria-label={getQuestionBookmark(currentQ.id).isBookmarked ? '取消收藏' : '收藏本题'}
                      onClick={async () => {
                        try {
                          await togglePersonalBookmark(userId, {
                            courseId: course.id,
                            targetType: 'question',
                            targetId: currentQ.id,
                          });
                        } catch (err) {
                          setBanner({ type: 'err', text: `收藏状态更新失败：${(err as Error).message}` });
                        }
                      }}
                      className={`inline-flex h-9 w-9 items-center justify-center rounded-xl transition shrink-0 ${
                        getQuestionBookmark(currentQ.id).isBookmarked
                          ? 'bg-amber-50 text-amber-600 border border-amber-200'
                          : 'text-slate-400 hover:bg-slate-100 hover:text-amber-600'
                      }`}
                      title={getQuestionBookmark(currentQ.id).isBookmarked ? '已收藏（点击取消）' : '收藏本题'}
                    >
                      <Star
                        className={`h-4 w-4 ${getQuestionBookmark(currentQ.id).isBookmarked ? 'fill-amber-400 text-amber-500' : ''}`}
                      />
                    </button>

                    <button
                      type="button"
                      data-testid="drill-open-notes-btn"
                      aria-label="个人笔记"
                      onClick={() => openRightTab('notes')}
                      className={`relative inline-flex h-9 w-9 items-center justify-center rounded-xl transition shrink-0 ${
                        getQuestionBookmark(currentQ.id).hasNote
                          ? 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                          : 'text-slate-500 hover:bg-slate-100 hover:text-indigo-700'
                      }`}
                      title="个人笔记"
                    >
                      <NotebookPen className="h-4 w-4" />
                      {getQuestionBookmark(currentQ.id).hasNote && (
                        <span
                          data-testid="drill-topbar-note-dot"
                          className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-indigo-600"
                        />
                      )}
                    </button>

                    <button
                      type="button"
                      data-testid="drill-ask-teacher-btn"
                      aria-label="向 AI 私人老师提问"
                      onClick={() =>
                        openTeacher({
                          targetQuestionId: currentQ.id,
                          pageContextOverride:
                            buildContextForDrillQuestion(
                              currentQ.id,
                              currentRes?.aiFeedbackMarkdown
                                ? `复盘第 ${activeIdx + 1} 题批改与解析`
                                : `请私人老师讲解第 ${activeIdx + 1} 题`
                            ) || undefined,
                        })
                      }
                      className="inline-flex h-9 items-center gap-1 rounded-xl bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100 px-2.5 text-xs font-bold transition whitespace-nowrap shrink-0"
                      title="唤起 AI 私人老师讲解本题"
                    >
                      <MessageSquareText className="h-4 w-4 shrink-0" />
                      <span className="hidden sm:inline">问AI</span>
                    </button>

                    <button
                      ref={qMoreBtnRef}
                      type="button"
                      data-testid="drill-q-more-btn"
                      aria-label="题目详情与更多操作"
                      onClick={() => {
                        setQMoreOpen((prev) => {
                          const next = !prev;
                          if (next && qMoreBtnRef.current) {
                            const r = qMoreBtnRef.current.getBoundingClientRect();
                            const menuW = 224;
                            setQMorePos({
                              top: Math.min(r.bottom + 6, window.innerHeight - 240),
                              left: Math.max(8, Math.min(r.right - menuW, window.innerWidth - menuW - 8)),
                            });
                          }
                          return next;
                        });
                      }}
                      className="inline-flex h-9 w-9 items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 hover:text-slate-800 shrink-0"
                      title="题目详情与报错"
                    >
                      <MoreHorizontal className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {/* Portal Question More Menu (Details + Report Feedback + Admin Delete) */}
                {qMoreOpen && typeof document !== 'undefined' &&
                  createPortal(
                    <>
                      <div
                        className="fixed inset-0 z-[84] bg-transparent"
                        onPointerDown={() => setQMoreOpen(false)}
                      />
                      <div
                        data-testid="drill-q-more-menu"
                        style={{
                          position: 'fixed',
                          top: `${qMorePos?.top ?? 120}px`,
                          left: `${qMorePos?.left ?? 16}px`,
                          width: '224px',
                        }}
                        className="z-[85] rounded-2xl border border-slate-200 bg-white p-2 shadow-2xl text-xs space-y-1.5"
                      >
                        <div className="rounded-xl bg-slate-50 px-2.5 py-2 space-y-1 text-[11px] text-slate-600">
                          <div className="font-bold text-slate-800">题目详情</div>
                          <div>
                            题源：
                            {currentQ.source === 'extracted_past_exam'
                              ? '往年真题'
                              : currentQ.source === 'textbook_bank'
                                ? '书本配套题库'
                                : currentQ.source === 'variant'
                                  ? '同类变式题'
                                  : currentQ.isAiGenerated
                                    ? 'AI 生成'
                                    : '课程题库'}
                          </div>
                          <div>
                            核验：
                            {currentQ.qualityStatus === 'human_verified'
                              ? '人工已核验'
                              : currentQ.qualityStatus === 'ai_reviewed'
                                ? 'AI 已复核'
                                : currentQ.qualityStatus === 'corrected'
                                  ? '已纠正'
                                  : currentQ.qualityStatus === 'disputed'
                                    ? '存在争议'
                                    : '待核验'}
                          </div>
                          {currentRes?.attemptedAt && (
                            <div className="inline-flex items-center gap-1 text-slate-500">
                              <Clock className="h-3 w-3 shrink-0" /> {formatAttemptTime(currentRes.attemptedAt)}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          data-testid="drill-report-feedback-btn"
                          onClick={() => {
                            setQMoreOpen(false);
                            setFeedbackOpen(true);
                          }}
                          className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-left font-medium text-amber-800 hover:bg-amber-50 whitespace-nowrap"
                        >
                          <Flag className="h-3.5 w-3.5 shrink-0" /> 纠错 / 报错
                        </button>
                        {isAdmin && (
                          <button
                            type="button"
                            onClick={() => {
                              setQMoreOpen(false);
                              void handleDeleteQuestion(currentQ.id);
                            }}
                            className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-left font-medium text-rose-700 hover:bg-rose-50 whitespace-nowrap"
                          >
                            <Trash2 className="h-3.5 w-3.5 shrink-0" /> 删除此题
                          </button>
                        )}
                      </div>
                    </>,
                    document.body
                  )}

                {/* Stem (Tablet-friendly 17–18px reading size & 1.65 line-height) */}
                <div className="text-[17px] sm:text-[18px] leading-[1.65]">
                  {currentQ.paperSectionLabel && (
                    <div className="mb-1 text-[11px] font-semibold text-slate-400">
                      原卷大题：{currentQ.paperSectionLabel}
                    </div>
                  )}
                  <RichContent content={currentQ.stem} />
                  <StructuredTableRenderer
                    tables={currentQ.structuredTables}
                    rawAnswerValue={currentAns}
                    onChangeAnswerValue={
                      !isSkimMode && currentQ.type === 'fill_blank'
                        ? (nextVal) => updateDraftAnswer(currentQ.id, nextVal)
                        : undefined
                    }
                    readOnly={isSkimMode || Boolean(currentRes)}
                    showAnswers={Boolean(currentRes) || (isSkimMode && skim.currentStage >= 3)}
                  />
                  <QuestionMedia media={currentQ.media} role={['shared_material', 'stem', 'sub_question']} />
                  {currentQ.needsImage &&
                    !(currentQ.media || []).some(
                      (m) =>
                        m.role === 'stem' ||
                        m.role === 'option' ||
                        m.role === 'sub_question' ||
                        m.role === 'shared_material'
                    ) && (
                      <MissingImageNotice
                        reason={currentQ.missingImageReason}
                        onSkip={handleGoNext}
                      />
                    )}
                </div>

                {/* Mode-Specific Arena: Skim Mode vs Normal Answer Mode */}
                {isSkimMode ? (
                  <div className="space-y-2.5">
                    <div className="flex justify-end">
                      <button
                        type="button"
                        data-testid="skim-open-scratchpad-btn"
                        onClick={() =>
                          setDrillWorkbench({ open: true, initialSheet: 'scratchpad', annotateMedia: null })
                        }
                        className="inline-flex items-center gap-1 rounded-xl border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-bold text-amber-800 hover:bg-amber-100 whitespace-nowrap"
                      >
                        <NotebookPen className="h-3.5 w-3.5" /> 草稿纸
                      </button>
                    </div>
                    <SkimQuestionPanel
                    question={currentQ}
                    activeIdx={activeIdx}
                    totalCount={totalDisplayCount}
                    record={skim.records[currentQ.id]}
                    stage={skim.currentStage}
                    hintBundle={skim.currentHintBundle}
                    loadingHintLevel={skim.loadingHintLevel}
                    hintError={skim.hintError}
                    isAdmin={isAdmin}
                    hasExternalTiku={hasExternalTiku}
                    creatingVariant={creatingVariant}
                    onPrev={handleGoPrev}
                    onHasIdeaNext={handleSkimHasIdeaNext}
                    canPrev={canPrevQuestion}
                    canNext={canNextQuestion}
                    isRandomMode={randomNav.active}
                    isRandomRoundComplete={randomNav.isRoundComplete}
                    onRequestHint={(lvl) => void skim.requestHint(currentQ.id, lvl)}
                    onRevealAnswer={() => skim.revealAnswer(currentQ.id)}
                    onToggleImportant={() => skim.toggleImportant(currentQ.id)}
                    onOpenSummary={() => setSkimSummaryOpen(true)}
                    onQuestionUpdated={(updated) => {
                      setQuestions((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
                    }}
                    onOpenAiTutor={() =>
                      openTeacher({
                        targetQuestionId: currentQ.id,
                        pageContextOverride:
                          buildContextForDrillQuestion(
                            currentQ.id,
                            `看刷模式请私人老师讲解第 ${activeIdx + 1} 题`
                          ) || undefined,
                      })
                    }
                    onOpenNotes={() => openRightTab('notes')}
                    onGenerateVariant={() => void handleVariant()}
                  />
                  </div>
                ) : (
                  <>
                {/* Answer Input Area */}
                <div className="space-y-2.5 pt-1">
                  <HandwritingAnswerBar
                    userId={userId}
                    courseId={course.id}
                    question={currentQ}
                    combinedImageValue={photos[currentQ.id] || ''}
                    textAnswer={currentAns}
                    currentAnswer={currentAns}
                    onSelectObjectiveAnswer={(nextAns) => {
                      if (currentQ.type === 'multiple_choice') {
                        updateDraftAnswer(currentQ.id, nextAns);
                      } else {
                        handlePickInstantOption(currentQ, nextAns);
                      }
                    }}
                    disabled={grading || processingPhoto}
                    isObjective={['single_choice', 'multiple_choice', 'true_false'].includes(currentQ.type)}
                    questionNumberLabel={`第 ${activeIdx + 1} 题`}
                    questionIndex={activeIdx}
                    totalQuestions={totalDisplayCount}
                    onRequestOpenWorkbench={(sheet, annotateMedia) =>
                      setDrillWorkbench({ open: true, initialSheet: sheet, annotateMedia: annotateMedia ?? null })
                    }
                    onChangeCombinedImages={(encoded) => updateDraftAnswer(currentQ.id, answers[currentQ.id] || '', encoded)}
                    onSubmitDirectly={async (encoded) => {
                      await gradeQuestion(currentQ, undefined, {
                        reuseExistingItem: Boolean(results[currentQ.id]?.examItemId),
                        imageDataOverride: encoded,
                      });
                    }}
                    onPrevQuestion={canPrevQuestion ? handleGoPrev : undefined}
                    onNextQuestion={canNextQuestion ? handleGoNext : undefined}
                  />

                  {currentQ.type === 'single_choice' && (
                    <div className="space-y-2">
                      {currentQ.options.map((opt, i) => {
                        const letter = opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + i);
                        const selected = currentAns === letter;
                        const stdLetter = currentRes
                          ? (currentQ.answer || currentRes.standardAnswer || '').trim().toUpperCase().match(/[A-F]/)?.[0] || ''
                          : '';
                        const isRightOpt = Boolean(currentRes && stdLetter === letter);
                        const isWrongPicked = Boolean(currentRes && selected && !currentRes.isCorrect);

                        let cardCls = 'border-slate-200 hover:border-slate-300 hover:bg-slate-50';
                        let badgeCls = 'bg-slate-100 text-slate-600';
                        if (isRightOpt) {
                          cardCls = 'border-emerald-500 bg-emerald-50/80 ring-2 ring-emerald-100';
                          badgeCls = 'bg-emerald-600 text-white';
                        } else if (isWrongPicked) {
                          cardCls = 'border-rose-400 bg-rose-50/80 ring-2 ring-rose-100';
                          badgeCls = 'bg-rose-600 text-white';
                        } else if (selected) {
                          cardCls = 'border-indigo-500 bg-indigo-50/70 ring-2 ring-indigo-100';
                          badgeCls = 'bg-indigo-600 text-white';
                        }

                        return (
                          <button
                            key={i}
                            type="button"
                            data-testid={`drill-opt-${letter}`}
                            onClick={() => handlePickInstantOption(currentQ, letter)}
                            className={`w-full flex items-start gap-3 rounded-xl border p-3.5 text-left transition ${cardCls}`}
                          >
                            <span
                              className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${badgeCls}`}
                            >
                              {letter}
                            </span>
                            <div className="flex-1 text-sm">
                              <RichContent content={opt.replace(/^[A-F][.、\s]+/i, '')} />
                              <QuestionMedia media={currentQ.media} role="option" optionKey={letter} compact />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {currentQ.type === 'multiple_choice' && (
                    <div className="space-y-2">
                      <div className="text-xs text-slate-500">可多选（当前已选：{currentAns || '无'}）</div>
                      {currentQ.options.map((opt, i) => {
                        const letter = opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + i);
                        const selected = currentAns.includes(letter);
                        return (
                          <button
                            key={i}
                            type="button"
                            onClick={() => toggleMultiOption(currentQ.id, letter)}
                            className={`w-full flex items-start gap-3 rounded-xl border p-3.5 text-left transition ${
                              selected
                                ? 'border-violet-500 bg-violet-50/70 ring-2 ring-violet-100'
                                : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50'
                            }`}
                          >
                            <span
                              className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-xs font-bold ${
                                selected ? 'bg-violet-600 text-white' : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              {letter}
                            </span>
                            <div className="flex-1 text-sm">
                              <RichContent content={opt.replace(/^[A-F][.、\s]+/i, '')} />
                              <QuestionMedia media={currentQ.media} role="option" optionKey={letter} compact />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {currentQ.type === 'true_false' && (
                    <div className="grid grid-cols-2 gap-3">
                      {['正确', '错误'].map((val) => {
                        const selected = currentAns === val;
                        const rawStd = (currentQ.answer || currentRes?.standardAnswer || '').trim().toUpperCase();
                        const stdNorm = ['正确', '对', 'TRUE', 'T', 'YES', '√', '1'].includes(rawStd) ? '正确' : '错误';
                        const isRightOpt = Boolean(currentRes && stdNorm === val);
                        const isWrongPicked = Boolean(currentRes && selected && !currentRes.isCorrect);

                        let cls = 'border-slate-200 text-slate-700 hover:bg-slate-50';
                        if (isRightOpt) {
                          cls = 'border-emerald-500 bg-emerald-50 text-emerald-800 ring-2 ring-emerald-100';
                        } else if (isWrongPicked) {
                          cls = 'border-rose-400 bg-rose-50 text-rose-700 ring-2 ring-rose-100';
                        } else if (selected) {
                          cls = 'border-indigo-500 bg-indigo-50 text-indigo-700 ring-2 ring-indigo-100';
                        }

                        return (
                          <button
                            key={val}
                            type="button"
                            onClick={() => handlePickInstantOption(currentQ, val)}
                            className={`rounded-xl border py-3.5 text-sm font-semibold transition ${cls}`}
                          >
                            {val === '正确' ? '✓ 正确 (True)' : '✕ 错误 (False)'}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {currentQ.type === 'material_analysis' && (currentQ.subQuestions?.length || 0) > 0 && (
                    <MaterialAnalysisInput
                      subQuestions={currentQ.subQuestions!}
                      rawValue={currentAns}
                      onChange={(nextJson) => updateDraftAnswer(currentQ.id, nextJson)}
                    />
                  )}

                  {!['single_choice', 'multiple_choice', 'true_false'].includes(currentQ.type) &&
                    !(currentQ.type === 'material_analysis' && (currentQ.subQuestions?.length || 0) > 0) && (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-medium text-slate-500">
                            支持直接写推导步骤、LaTeX 公式（如 $O(n\log n)$）或代码块（草稿自动防抖保存）：
                          </span>
                          <button
                            type="button"
                            onClick={() => setPreviewAnswer((v) => !v)}
                            className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline"
                          >
                            <Eye className="h-3.5 w-3.5" /> {previewAnswer ? '返回编辑' : '公式/代码预览'}
                          </button>
                        </div>
                        {previewAnswer ? (
                          <div className="min-h-[140px] rounded-xl border border-slate-200 bg-slate-50 p-4">
                            <RichContent content={currentAns || (photos[currentQ.id] ? '见答卷照片' : '（尚未作答）')} />
                          </div>
                        ) : (
                          <textarea
                            rows={currentQ.type === 'fill_blank' ? 2 : 6}
                            value={currentAns}
                            onChange={(e) => updateDraftAnswer(currentQ.id, e.target.value)}
                            placeholder={
                              currentQ.type === 'fill_blank'
                                ? '请输入填空答案（多个空用分号隔开）...'
                                : '写下你的完整解答、公式推导或算法代码，提交后 AI 将按采分点逐项打分点评...'
                            }
                            className="w-full rounded-xl border border-slate-300 p-3.5 text-sm font-mono focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
                          />
                        )}
                      </div>
                    )}
                </div>

                {!['single_choice', 'multiple_choice', 'true_false'].includes(currentQ.type) && (
                  <div data-ai-target="drill-upload-image-btn">
                    <AnswerPhoto
                      key={currentQ.id}
                      value={photos[currentQ.id]}
                      disabled={grading || processingPhoto}
                      hideThumbnails
                      onBusy={setProcessingPhoto}
                      onChange={(data) => updateDraftAnswer(currentQ.id, answers[currentQ.id] || '', data)}
                    />
                  </div>
                )}

                {/* Random Round Completion Prompt (shown cleanly when all candidates in current filter have been visited) */}
                {!fixedPaperSession && randomNav.active && (randomRoundCompleteNotice || randomNav.isRoundComplete) && (
                  <div
                    data-testid="drill-random-round-complete"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50/80 px-3.5 py-2.5 text-xs text-indigo-900"
                  >
                    <span className="inline-flex items-center gap-1.5 font-semibold">
                      <CheckCircle2 className="h-4 w-4 text-indigo-600 shrink-0" />
                      本轮随机练习已完成（已覆盖当前范围全部 {filteredQuestions.length} 题）
                    </span>
                    <button
                      type="button"
                      data-testid="drill-random-new-round-btn"
                      onClick={handleStartNewRandomRound}
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 text-xs font-bold text-white hover:bg-indigo-700"
                    >
                      <RotateCcw className="h-3.5 w-3.5" /> 开启新一轮
                    </button>
                  </div>
                )}

                {/* Stable Compact Bottom Action Bar (safe-area aware, zero wrap!) */}
                <div
                  data-testid="drill-bottom-action-bar"
                  className="sticky bottom-0 z-20 -mx-4 sm:-mx-6 px-4 sm:px-6 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] bg-white/95 backdrop-blur-xs border-t border-slate-100 flex items-center justify-between gap-2"
                >
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!rightPanelOpen && (
                      <button
                        type="button"
                        onClick={toggleRightPanelOpen}
                        className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100 whitespace-nowrap shrink-0"
                      >
                        <ListChecks className="h-4 w-4 text-indigo-600 shrink-0" />
                        <span className="hidden sm:inline">答题卡</span>
                        <span className="font-mono text-[11px] font-bold">
                          {scopedStats.graded + scopedStats.pending}/{scopedStats.total}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="drill-prev-btn"
                      onClick={handleGoPrev}
                      disabled={!canPrevQuestion}
                      className="inline-flex h-10 items-center gap-1 rounded-xl border border-slate-200 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0"
                    >
                      <ChevronLeft className="h-4 w-4 shrink-0" />
                      <span className="hidden sm:inline">上一题</span>
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
                    {currentRes && (
                      <button
                        type="button"
                        onClick={handleVariant}
                        disabled={creatingVariant}
                        className="inline-flex h-10 items-center gap-1 rounded-xl border border-violet-200 bg-violet-50 px-3 text-xs font-semibold text-violet-700 hover:bg-violet-100 disabled:opacity-50 whitespace-nowrap shrink-0"
                      >
                        {creatingVariant ? <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" /> : <RefreshCw className="h-3.5 w-3.5 shrink-0" />}
                        同类变式
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={handleSubmitCurrent}
                      disabled={grading || processingPhoto}
                      className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-indigo-600 px-4 sm:px-5 text-xs sm:text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      {grading && <Loader2 className="h-4 w-4 animate-spin shrink-0" />}
                      {grading ? (gradingStageHint || '批改中...') : currentRes ? '重评' : '提交'}
                    </button>

                    <button
                      type="button"
                      data-testid="drill-next-btn"
                      onClick={handleGoNext}
                      disabled={!canNextQuestion}
                      className="inline-flex h-10 items-center gap-1 rounded-xl border border-slate-200 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40 whitespace-nowrap shrink-0"
                    >
                      <span className="hidden sm:inline">{randomNav.active ? '随机下一题' : '下一题'}</span>
                      <ChevronRight className="h-4 w-4 shrink-0" />
                    </button>
                  </div>
                </div>

                {/* Grading & Knowledge Review Result (shared QuestionAnswerReviewPanel) */}
                {currentRes && (
                  <>
                    <SubmittedHandwritingGallery encodedImages={photos[currentQ.id]} />
                    <QuestionAnswerReviewPanel
                    mode="normal"
                    question={currentQ}
                    gradeResult={currentRes}
                    defaultMaxScore={getDefaultMaxScore(currentQ)}
                    manualScoreDraft={manualScores[currentQ.id]}
                    onManualScoreChange={(score) => setManualScores((p) => ({ ...p, [currentQ.id]: score }))}
                    onSaveManualGrade={async () => {
                      const effectiveMax = currentRes.maxScore ?? getDefaultMaxScore(currentQ);
                      const draftScore = manualScores[currentQ.id] ?? Math.round(effectiveMax * 0.75 * 2) / 2;
                      try {
                        const res = await drillApi.manualGrade(currentQ.id, {
                          examItemId: currentRes.examItemId,
                          earnedScore: draftScore,
                          maxScore: effectiveMax,
                        });
                        setResults((p) => ({
                          ...p,
                          [currentQ.id]: {
                            ...p[currentQ.id],
                            gradingStatus: 'manual_graded',
                            earnedScore: res.earnedScore,
                            maxScore: res.maxScore,
                            isCorrect: res.isCorrect,
                            aiFeedbackMarkdown: res.aiFeedbackMarkdown,
                          },
                        }));
                        onRefreshCourse();
                      } catch (err) {
                        setBanner({ type: 'err', text: (err as Error).message });
                      }
                    }}
                    onRetryAiGrade={() => gradeQuestion(currentQ, undefined, { reuseExistingItem: true })}
                    grading={grading}
                    isAdmin={isAdmin}
                    hasExternalTiku={hasExternalTiku}
                    formatAttemptTime={formatAttemptTime}
                    onQuestionUpdated={(updated) => {
                      setQuestions((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
                      setResults((prev) =>
                        prev[updated.id]
                          ? {
                              ...prev,
                              [updated.id]: {
                                ...prev[updated.id],
                                standardAnswer: updated.answer || prev[updated.id].standardAnswer,
                                explanation: updated.explanation || prev[updated.id].explanation,
                              },
                            }
                          : prev
                      );
                    }}
                    onOpenAiTutor={() =>
                      openTeacher({
                        targetQuestionId: currentQ.id,
                        pageContextOverride:
                          buildContextForDrillQuestion(
                            currentQ.id,
                            `追问第 ${activeIdx + 1} 题解析与思路`
                          ) || undefined,
                      })
                    }
                    onOpenNotes={() => openRightTab('notes')}
                    onAppealRevisionApplied={({ earnedScore, isCorrect }) => {
                      setResults((prev) =>
                        prev[currentQ.id]
                          ? {
                              ...prev,
                              [currentQ.id]: {
                                ...prev[currentQ.id],
                                earnedScore,
                                isCorrect,
                                gradingStatus: 'graded',
                              },
                            }
                          : prev
                      );
                      onRefreshCourse();
                    }}
                  />
                  </>
                )}
                  </>
                )}
              </>
            )}
          </div>

          {/* Adaptive Right Workbench Panel: Docked Side-by-Side on Wide Desktop / Pinned Tablet, Overlay Drawer on iPad/Mobile */}
          {rightPanelOpen && (
            <>
              {isRightOverlayDrawer && (
                <div
                  data-testid="drill-right-drawer-backdrop"
                  onClick={toggleRightPanelOpen}
                  className="fixed inset-0 z-[69] bg-slate-900/35 backdrop-blur-[1px]"
                />
              )}
              <div
                data-testid="drill-right-panel"
                data-panel-mode={isRightOverlayDrawer ? 'drawer' : 'docked'}
                style={
                  isRightOverlayDrawer
                    ? { width: 'min(336px, 90vw)' }
                    : { width: `${Math.min(350, Math.max(280, rightPanelWidth))}px` }
                }
                className={
                  isRightOverlayDrawer
                    ? 'fixed inset-y-0 right-0 z-[70] bg-white shadow-2xl border-l border-slate-200 flex flex-col overflow-hidden'
                    : 'relative shrink-0 rounded-2xl border border-slate-200/90 bg-white sticky top-4 max-h-[calc(100vh-2rem)] flex flex-col overflow-hidden'
                }
              >
                {/* Desktop Width Drag Handle */}
                {!isRightOverlayDrawer && (
                  <div
                    onMouseDown={() => {
                      rightDragRef.current = true;
                      document.body.style.userSelect = 'none';
                    }}
                    title="左右拖动调整右侧面板宽度"
                    className="flex absolute left-0 top-0 bottom-0 w-2 cursor-col-resize items-center justify-center group z-10"
                  >
                    <div className="h-12 w-1 rounded-full bg-slate-200 group-hover:bg-indigo-500 transition" />
                  </div>
                )}

                {/* 3-Tab Header: 答题卡 | 笔记 | 评论 + Pin & Close */}
                <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/80 px-2 py-2 gap-1 shrink-0">
                  <div className="flex items-center gap-0.5 flex-1 min-w-0">
                    <button
                      type="button"
                      data-testid="drill-right-tab-nav"
                      onClick={() => setRightTab('nav')}
                      className={`flex-1 inline-flex items-center justify-center gap-1 rounded-lg px-1.5 py-1.5 text-xs font-bold transition whitespace-nowrap ${
                        rightTab === 'nav' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500 hover:text-slate-800'
                      }`}
                    >
                      <ListChecks className="h-3.5 w-3.5 shrink-0" /> 答题卡
                    </button>
                    <button
                      type="button"
                      data-testid="drill-right-tab-notes"
                      onClick={() => setRightTab('notes')}
                      className={`flex-1 inline-flex items-center justify-center gap-1 rounded-lg px-1.5 py-1.5 text-xs font-bold transition whitespace-nowrap ${
                        rightTab === 'notes' ? 'bg-white text-indigo-700 shadow-xs' : 'text-slate-500 hover:text-slate-800'
                      }`}
                    >
                      <NotebookPen className="h-3.5 w-3.5 shrink-0" /> 笔记
                      {currentQ && getQuestionBookmark(currentQ.id).hasNote && (
                        <span
                          data-testid="drill-right-tab-note-dot"
                          className="h-1.5 w-1.5 rounded-full bg-indigo-500 shrink-0"
                        />
                      )}
                    </button>
                    <button
                      type="button"
                      data-testid="drill-right-tab-comments"
                      onClick={() => setRightTab('comments')}
                      className={`flex-1 inline-flex items-center justify-center gap-1 rounded-lg px-1.5 py-1.5 text-xs font-bold transition whitespace-nowrap ${
                        rightTab === 'comments' ? 'bg-white text-indigo-700 shadow-xs' : 'text-slate-500 hover:text-slate-800'
                      }`}
                    >
                      <MessageCircle className="h-3.5 w-3.5 shrink-0" /> 评论
                      {currentQ && (commentCounts[currentQ.id] || 0) > 0 && (
                        <span
                          data-testid="drill-right-tab-comment-count"
                          className="rounded-full bg-indigo-100 px-1.5 py-0.2 text-[10px] font-bold text-indigo-700 tabular-nums"
                        >
                          {commentCounts[currentQ.id]}
                        </span>
                      )}
                    </button>
                  </div>
                  {canDockRightHere && (
                    <button
                      type="button"
                      data-testid="drill-right-pin-btn"
                      onClick={toggleRightPanelPinned}
                      className={`rounded-lg p-1.5 transition shrink-0 ${
                        rightPanelPinned
                          ? 'bg-indigo-50 text-indigo-700'
                          : 'text-slate-400 hover:bg-slate-200/70 hover:text-slate-700'
                      }`}
                      title={rightPanelPinned ? '切换为覆盖抽屉' : '固定并排显示'}
                    >
                      <Pin className="h-3.5 w-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="drill-right-close-btn"
                    onClick={toggleRightPanelOpen}
                    className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 shrink-0"
                    title="收起面板"
                  >
                    {isRightOverlayDrawer ? <X className="h-4 w-4" /> : <PanelRightClose className="h-3.5 w-3.5" />}
                  </button>
                </div>

                <div
                  className={
                    rightTab === 'comments'
                      ? 'min-h-0 flex-1 flex flex-col overflow-hidden'
                      : `flex-1 overflow-y-auto ${!isRightOverlayDrawer ? 'pb-16' : 'pb-6'}`
                  }
                >

              {/* Tab 1: 题目导航 (Past-Paper Slot Sheet OR Normal 6-Color Answer Sheet OR Skim 6-State Progress Sheet) */}
              {rightTab === 'nav' &&
                (fixedPaperSession ? (
                  <div className="p-4 space-y-3">
                    <div className="flex items-center justify-between text-xs font-bold text-slate-700">
                      <span>原卷题号卡 ({filteredPaperSlots.length} 题)</span>
                      {filteredPaperSlots.length > 50 && (
                        <div className="flex items-center gap-1 font-normal">
                          <button
                            onClick={() => setPaperNavPage((p) => Math.max(0, p - 1))}
                            disabled={effectiveNavPage === 0}
                            className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px] disabled:opacity-40"
                          >
                            ‹
                          </button>
                          <span className="text-[11px] text-slate-500">
                            {effectiveNavPage + 1}/{Math.ceil(filteredPaperSlots.length / 50)}
                          </span>
                          <button
                            onClick={() =>
                              setPaperNavPage((p) => Math.min(Math.ceil(filteredPaperSlots.length / 50) - 1, p + 1))
                            }
                            disabled={(effectiveNavPage + 1) * 50 >= filteredPaperSlots.length}
                            className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px] disabled:opacity-40"
                          >
                            ›
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-slate-500">
                      <span className="inline-flex items-center gap-1">
                        <span className="h-2.5 w-2.5 rounded-xs bg-emerald-500" /> {isSkimMode ? '已浏览/有思路' : '正确'}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span className="h-2.5 w-2.5 rounded-xs bg-rose-500" /> {isSkimMode ? '看过答案' : '错误'}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span className="h-2.5 w-2.5 rounded-xs border border-dashed border-amber-500 bg-amber-50" /> 缺题占位
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span className="h-2.5 w-2.5 rounded-xs ring-2 ring-blue-600 bg-white" /> 当前
                      </span>
                    </div>

                    <div className="grid grid-cols-5 gap-2 max-h-[48vh] overflow-y-auto pr-0.5">
                      {filteredPaperSlots.slice(effectiveNavPage * 50, effectiveNavPage * 50 + 50).map((slot, localIdx) => {
                        const idx = effectiveNavPage * 50 + localIdx;
                        const active = idx === activeIdx;
                        if (slot.status === 'missing') {
                          return (
                            <button
                              key={getSlotKey(slot)}
                              data-testid={`drill-nav-slot-missing-${slot.rawNumber}`}
                              data-status="原卷缺题占位"
                              title={`原题号 ${slot.rawNumber} · 缺题占位`}
                              onClick={() => goToIndex(idx)}
                              className={`h-9 rounded-lg border border-dashed border-amber-400 bg-amber-50 text-[11px] font-bold text-amber-800 hover:bg-amber-100 transition ${
                                active ? 'ring-2 ring-blue-600 ring-offset-1' : ''
                              }`}
                            >
                              {slot.rawNumber}缺
                            </button>
                          );
                        }
                        const q = slot.question;
                        let cls = 'bg-slate-100 text-slate-600 hover:bg-slate-200';
                        let statusLabel = '未作答';
                        if (isSkimMode) {
                          const rec = skim.records[q.id];
                          if (rec?.answerRevealed) {
                            cls = 'bg-rose-500 text-white';
                            statusLabel = '看过答案';
                          } else if (rec && rec.maxHintLevel > 0) {
                            cls = 'bg-amber-400 text-white';
                            statusLabel = '看过提示';
                          } else if (rec?.hasIdea || rec?.viewed) {
                            cls = 'bg-emerald-500 text-white';
                            statusLabel = '已浏览';
                          }
                        } else {
                          const res = results[q.id];
                          if (res) {
                            if (res.gradingStatus === 'pending_grade') {
                              cls = 'bg-orange-400 text-white';
                              statusLabel = 'AI待批改';
                            } else if (res.isCorrect) {
                              cls = 'bg-emerald-500 text-white';
                              statusLabel = '回答正确';
                            } else {
                              cls = 'bg-rose-500 text-white';
                              statusLabel = '回答错误';
                            }
                          } else if (answers[q.id]?.trim() || photos[q.id]) {
                            cls = 'bg-amber-200 text-amber-900 border border-amber-400';
                            statusLabel = '已填写未提交';
                          }
                        }
                        return (
                          <button
                            key={q.id}
                            data-testid={`drill-nav-q-${idx + 1}`}
                            data-raw-number={slot.rawNumber}
                            data-status={statusLabel}
                            title={`原题号 ${slot.rawNumber} · ${statusLabel}`}
                            onClick={() => goToIndex(idx)}
                            className={`h-9 rounded-lg text-xs font-bold transition ${cls} ${
                              active ? 'ring-2 ring-blue-600 ring-offset-1' : ''
                            }`}
                          >
                            {slot.rawNumber}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : isSkimMode ? (
                  <SkimNavigatorPanel
                    questions={filteredQuestions}
                    records={skim.records}
                    activeIdx={activeIdx}
                    navPage={navPage}
                    onNavPageChange={setNavPage}
                    onSelectIndex={goToIndex}
                    stats={skimStats}
                  />
                ) : (
                <div className="p-3.5 space-y-3">
                  <div className="flex items-center justify-between gap-2 text-xs font-bold text-slate-700">
                    <span className="whitespace-nowrap">答题卡 ({filteredQuestions.length})</span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          handleJumpFirstUnanswered();
                          if (isRightOverlayDrawer) toggleRightPanelOpen();
                        }}
                        className="inline-flex items-center gap-0.5 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 whitespace-nowrap"
                      >
                        <SkipForward className="h-3 w-3 shrink-0" /> 下一未做
                      </button>
                      {filteredQuestions.length > 50 && (
                        <div className="flex items-center gap-1 font-normal">
                          <button
                            onClick={() => setNavPage((p) => Math.max(0, p - 1))}
                            disabled={navPage === 0}
                            className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px] disabled:opacity-40"
                          >
                            ‹
                          </button>
                          <span className="text-[11px] text-slate-500 tabular-nums">
                            {navPage + 1}/{Math.ceil(filteredQuestions.length / 50)}
                          </span>
                          <button
                            onClick={() => setNavPage((p) => Math.min(Math.ceil(filteredQuestions.length / 50) - 1, p + 1))}
                            disabled={(navPage + 1) * 50 >= filteredQuestions.length}
                            className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px] disabled:opacity-40"
                          >
                            ›
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Calmer Soft-Toned 6-State Legend */}
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-slate-500">
                    <span className="inline-flex items-center gap-1">
                      <span className="h-2.5 w-2.5 rounded-xs bg-emerald-100 border border-emerald-400" /> 正确
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="h-2.5 w-2.5 rounded-xs bg-rose-100 border border-rose-400" /> 错误
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="h-2.5 w-2.5 rounded-xs bg-amber-100 border border-amber-400" /> 草稿
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="h-2.5 w-2.5 rounded-xs bg-orange-100 border border-orange-400" /> 待批
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="h-2.5 w-2.5 rounded-xs bg-slate-100 border border-slate-300" /> 未做
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="h-2.5 w-2.5 rounded-xs ring-2 ring-indigo-600 bg-white" /> 当前
                    </span>
                  </div>

                  <div className="grid grid-cols-5 gap-2 max-h-[54vh] overflow-y-auto pr-0.5">
                    {filteredQuestions.slice(navPage * 50, navPage * 50 + 50).map((q, localIdx) => {
                      const idx = navPage * 50 + localIdx;
                      const res = results[q.id];
                      const active = idx === activeIdx;
                      let cls = 'bg-slate-50 text-slate-600 border border-slate-200/80 hover:bg-slate-100';
                      let statusLabel = '未作答';
                      if (res) {
                        if (res.gradingStatus === 'pending_grade') {
                          cls = 'bg-orange-50 text-orange-800 border border-orange-300';
                          statusLabel = 'AI待批改';
                        } else if (res.isCorrect) {
                          cls = 'bg-emerald-50 text-emerald-800 border border-emerald-300/90';
                          statusLabel = '回答正确';
                        } else {
                          cls = 'bg-rose-50 text-rose-800 border border-rose-300/90';
                          statusLabel = '回答错误';
                        }
                      } else if (answers[q.id]?.trim() || photos[q.id]) {
                        cls = 'bg-amber-50 text-amber-800 border border-amber-300';
                        statusLabel = '已填写未提交';
                      }
                      const qHasNote = getQuestionBookmark(q.id).hasNote;
                      return (
                        <button
                          key={q.id}
                          data-testid={`drill-nav-q-${idx + 1}`}
                          data-status={statusLabel}
                          data-has-note={qHasNote ? '1' : '0'}
                          title={`第 ${idx + 1} 题 · ${statusLabel}${qHasNote ? ' · 含个人笔记' : ''}`}
                          onClick={() => {
                            goToIndex(idx);
                            if (isRightOverlayDrawer) toggleRightPanelOpen();
                          }}
                          className={`relative h-9 rounded-lg text-xs font-bold tabular-nums transition ${cls} ${
                            active ? 'ring-2 ring-indigo-600 ring-offset-1 font-extrabold' : ''
                          }`}
                        >
                          {idx + 1}
                          {qHasNote && (
                            <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-indigo-500" />
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* Scoped Stats (matches current filteredQuestions 100%) */}
                  <div
                    data-testid="drill-scoped-stats"
                    className="pt-3 border-t border-slate-100 space-y-1.5 text-[11px] text-slate-500"
                  >
                    <div className="flex items-center justify-between">
                      <span>
                        已评：<strong className="text-slate-900">{scopedStats.graded}</strong>
                      </span>
                      <span className="text-emerald-600 font-semibold">
                        对：<strong>{scopedStats.correct}</strong>
                      </span>
                      <span className="text-rose-600 font-semibold">
                        错：<strong>{scopedStats.wrong}</strong>
                      </span>
                      {scopedStats.pending > 0 && (
                        <span className="text-orange-600 font-semibold">
                          待批：<strong>{scopedStats.pending}</strong>
                        </span>
                      )}
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-slate-400">
                      <span>
                        当前筛选进度：{scopedStats.graded + scopedStats.pending} / {scopedStats.total} 题
                      </span>
                      <span>
                        正确率：
                        {scopedStats.graded > 0
                          ? `${Math.round((scopedStats.correct / scopedStats.graded) * 100)}%`
                          : '--'}
                      </span>
                    </div>
                  </div>
                </div>
                ))}

              {/* Tab 2: Unified Per-User Personal Notes (Text + Vector Handwriting + Hybrid + Auto-Save) */}
              {rightTab === 'notes' && currentQ && (
                <QuestionNotePanel
                  userId={userId}
                  courseId={course.id}
                  questionId={currentQ.id}
                  questionIndex={activeIdx}
                  questionTitle={
                    currentQ.stem
                      ? currentQ.stem.replace(/\s+/g, ' ').trim().slice(0, 48)
                      : `第 ${activeIdx + 1} 题笔记`
                  }
                  onOpenStudio={(opts) => {
                    setNoteStudio({
                      open: true,
                      noteId: opts.noteId ?? null,
                      mode: opts.mode,
                      pageIndex: opts.pageIndex ?? null,
                      appendBlankPage: Boolean(opts.appendBlankPage),
                    });
                  }}
                />
              )}

              {/* Tab 3: Shared Public Question Discussion (LeetCode + Douyin compact panel) */}
              {rightTab === 'comments' && currentQ && (
                <DiscussionPanel
                  key={`drill-comments-${currentQ.id}`}
                  targetType="question"
                  targetId={currentQ.id}
                  userId={userId}
                  compact
                  focusCommentId={initialFocusCommentId}
                  refreshTick={commentRefreshTick}
                  extraBottomClearance={!isRightOverlayDrawer}
                  onCountChange={(count) =>
                    setCommentCounts((prev) => (prev[currentQ.id] === count ? prev : { ...prev, [currentQ.id]: count }))
                  }
                />
              )}
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* Secondary Confirmation Modal for Starting a New Practice Round */}
      {resetModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-100 text-rose-600">
                  <AlertTriangle className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-extrabold text-slate-900">确认重新开始新一轮练习？</h3>
                  <p className="text-[11px] text-slate-500">当前为第 {roundNo} 轮（本筛选已评 {scopedStats.graded} 题）</p>
                </div>
              </div>
              <button onClick={() => setResetModalOpen(false)} className="rounded-lg p-1 text-slate-400 hover:bg-slate-100">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 text-xs text-slate-600 space-y-1.5 leading-relaxed">
              <p>
                • 当前第 {roundNo} 轮成绩将被<strong>自动归档保存</strong>，随时可在「历史练习记录」中查看。
              </p>
              <p>
                • 不会删除任何历史答题记录、错题本或知识点掌握率，仅清空新一轮答题卡以便二刷巩固。
              </p>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setResetModalOpen(false)}
                className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50"
              >
                取消
              </button>
              <button
                type="button"
                disabled={resetting}
                onClick={() => void handleConfirmResetRound()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-700 disabled:opacity-50"
              >
                {resetting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                确认开启第 {roundNo + 1} 轮
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Historical Practice Rounds & Attempts Modal */}
      {historyModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4">
          <div className="w-full max-w-2xl max-h-[85vh] rounded-2xl border border-slate-200 bg-white shadow-2xl flex flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5 bg-slate-50/80">
              <div className="flex items-center gap-2">
                <History className="h-4 w-4 text-indigo-600" />
                <h3 className="text-sm font-extrabold text-slate-900">《{course.name}》专项刷题历史记录</h3>
              </div>
              <button onClick={() => setHistoryModalOpen(false)} className="rounded-lg p-1 text-slate-400 hover:bg-slate-200/70">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
              {historyLoading ? (
                <div className="py-10 text-center text-slate-400">
                  <Loader2 className="h-5 w-5 animate-spin mx-auto mb-2" /> 正在加载历史记录...
                </div>
              ) : !historyData ? (
                <div className="py-10 text-center text-slate-400">暂无历史记录</div>
              ) : (
                <>
                  <div className="grid grid-cols-3 gap-2.5">
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <div className="text-[11px] text-slate-500">历史累计独立刷题</div>
                      <div className="mt-1 text-lg font-extrabold text-slate-900">{historyData.totalHistoricalAnswered} 题</div>
                    </div>
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3">
                      <div className="text-[11px] text-emerald-700">最近一次答对</div>
                      <div className="mt-1 text-lg font-extrabold text-emerald-700">{historyData.totalHistoricalCorrect} 题</div>
                    </div>
                    <div className="rounded-xl border border-rose-200 bg-rose-50/60 p-3">
                      <div className="text-[11px] text-rose-700">最近一次答错</div>
                      <div className="mt-1 text-lg font-extrabold text-rose-700">{historyData.totalHistoricalWrong} 题</div>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <div className="font-bold text-slate-700">练习轮次（{historyData.rounds.length} 轮）</div>
                    {historyData.rounds.map((r) => (
                      <div
                        key={r.id}
                        className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3.5 py-2.5"
                      >
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-slate-900">第 {r.roundNo} 轮</span>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                r.status === 'active' ? 'bg-indigo-100 text-indigo-700' : 'bg-slate-100 text-slate-500'
                              }`}
                            >
                              {r.status === 'active' ? '进行中' : '已归档'}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5">更新于 {formatAttemptTime(r.updatedAt)}</div>
                        </div>
                        <div className="flex items-center gap-3 text-[11px]">
                          <span>已评 {r.answeredCount}</span>
                          <span className="text-emerald-600 font-bold">对 {r.correctCount}</span>
                          <span className="text-rose-600 font-bold">错 {r.wrongCount}</span>
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="space-y-2">
                    <div className="font-bold text-slate-700">
                      最近专项刷题明细（仅展示专项刷题，不含模考/复测；点击可跳回该题）
                    </div>
                    {historyData.recentAttempts.length === 0 ? (
                      <div className="py-6 text-center text-slate-400">暂无专项刷题记录</div>
                    ) : (
                      <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
                        {historyData.recentAttempts.slice(0, 60).map((att) => (
                          <button
                            key={att.examItemId}
                            type="button"
                            onClick={() => {
                              setScopeFilter('all');
                              setSearchKeyword('');
                              setFilterType((att.questionType as QuestionType) || 'all');
                              setCurrentQuestionId(att.questionId);
                              setHistoryModalOpen(false);
                            }}
                            className="w-full flex items-center justify-between gap-3 px-3.5 py-2.5 text-left hover:bg-indigo-50/50 transition"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`h-2 w-2 rounded-full shrink-0 ${
                                    att.gradingStatus === 'pending_grade'
                                      ? 'bg-orange-400'
                                      : att.isCorrect
                                        ? 'bg-emerald-500'
                                        : 'bg-rose-500'
                                  }`}
                                />
                                <span className="font-medium text-slate-800 truncate">{att.stemPreview}</span>
                              </div>
                              <div className="mt-0.5 text-[10px] text-slate-400">
                                我的答案：{att.userAnswer.slice(0, 30) || '(空)'} · 标准答案：{att.standardAnswer.slice(0, 30)} ·{' '}
                                {formatAttemptTime(att.attemptedAt)}
                              </div>
                            </div>
                            <span className="shrink-0 font-bold text-slate-700">
                              {att.earnedScore ?? '-'}/{att.maxScore}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Skim Round Summary Modal */}
      <SkimSummaryModal
        open={skimSummaryOpen}
        roundNo={skim.roundNo}
        courseName={course.name}
        questions={baseFilteredQuestions}
        chapters={chapters}
        records={skim.records}
        resetting={skim.resettingSkim}
        onClose={() => setSkimSummaryOpen(false)}
        onReSkimWeak={() => {
          setSkimSummaryOpen(false);
          skim.setSkimFilter('weak');
          if (baseWeakSkimIds[0]) {
            setCurrentQuestionId(baseWeakSkimIds[0]);
            setNavPage(0);
          }
        }}
        onStartFormalWeakPractice={handleStartFormalFromSkimWeak}
        onOpenChapter={onOpenChapter}
        onContinueNextGroup={() => {
          setSkimSummaryOpen(false);
          skim.setSkimFilter('unviewed');
        }}
        onEndRound={() => void handleResetSkimRound()}
      />

      {/* Question Error Feedback Modal */}
      {feedbackOpen && currentQ && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                <Flag className="h-4 w-4 text-amber-600" /> 题目纠错与质量反馈
              </h3>
              <button onClick={() => setFeedbackOpen(false)} className="rounded-lg p-1 text-slate-400 hover:bg-slate-100">
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-slate-500">
              提交后本题将自动标记为「存在争议」并通知管理员统一审核纠正，帮助同课程同学提升题库准确度。
            </p>
            <form onSubmit={handleSubmitFeedback} className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">问题类型</label>
                <select
                  value={feedbackReason}
                  onChange={(e) => setFeedbackReason(e.target.value as typeof feedbackReason)}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs bg-white"
                >
                  <option value="wrong_answer">标准答案有误</option>
                  <option value="missing_image">题目缺图（原题应有配图但未显示）</option>
                  <option value="wrong_image">配图错误（与题干不符或复用错图）</option>
                  <option value="cropped_image">图片裁切不完整或混入邻题</option>
                  <option value="answer_leaked_in_image">题干图片泄露参考答案</option>
                  <option value="blurry_image">图片模糊看不清</option>
                  <option value="unclear">题干/选项歧义或不完整</option>
                  <option value="out_of_scope">超出本课程考试范围</option>
                  <option value="duplicate">与题库已有题目重复</option>
                  <option value="typo">公式/代码/排版错误</option>
                  <option value="other">其他质量问题</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">问题描述</label>
                <textarea
                  rows={3}
                  value={feedbackDetail}
                  onChange={(e) => setFeedbackDetail(e.target.value)}
                  placeholder="请简述错误原因或依据（如课本第几章公式）..."
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">建议修正答案（选填）</label>
                <input
                  type="text"
                  value={feedbackSuggested}
                  onChange={(e) => setFeedbackSuggested(e.target.value)}
                  placeholder="如：正确选项应为 B"
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setFeedbackOpen(false)}
                  className="rounded-xl px-3.5 py-1.5 text-xs text-slate-600 hover:bg-slate-100"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submittingFeedback}
                  data-testid="submit-question-feedback-btn"
                  className="inline-flex items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50"
                >
                  {submittingFeedback && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  提交报错反馈
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Lifted Full Split-Screen Handwriting & Scratchpad Workbench (stays open smoothly across questions & instant grading!) */}
      {drillWorkbench.open && currentQ && (() => {
        const wbIsObj = ['single_choice', 'multiple_choice', 'true_false'].includes(currentQ.type);
        const existingAll = decodeAnswerImagesPayload(photos[currentQ.id] || '');
        const prevExported = liftedHwExportMapRef.current.get(currentQ.id) || new Set<string>();
        const preservedExtraPhoto = existingAll.find((img) => !prevExported.has(img)) || '';
        const wbBookmark = getQuestionBookmark(currentQ.id);

        const applyDrillHwImages = (imgs: string[], targetQId?: string) => {
          const qid = targetQId || currentQ.id;
          const allImgs = decodeAnswerImagesPayload(latestPhotosRef.current[qid] || '');
          const prevSet = liftedHwExportMapRef.current.get(qid) || new Set<string>();
          const preserved = allImgs.filter((img) => !prevSet.has(img));
          liftedHwExportMapRef.current.set(qid, new Set(imgs));
          const merged = [...imgs, ...preserved].slice(0, 6);
          const encoded = encodeAnswerImagesPayload(merged);
          updateDraftAnswer(qid, answers[qid] || '', encoded);
          return encoded;
        };

        const wbStudyContext: WorkbenchStudyContext = {
          studyMode: isSkimMode ? 'skim' : 'drill',
          instantJudge,
          gradeResult: currentRes || null,
          grading,
          isBookmarked: wbBookmark.isBookmarked,
          isAdmin,
          hasExternalTiku,
          creatingVariant,
          onSubmitObjective: async () => {
            await gradeQuestion(currentQ, undefined, {
              reuseExistingItem: Boolean(results[currentQ.id]?.examItemId),
            });
          },
          onToggleBookmark: () => {
            void togglePersonalBookmark(userId, {
              courseId: course.id,
              targetType: 'question',
              targetId: currentQ.id,
            }).catch((err) => {
              setBanner({ type: 'err', text: `收藏状态更新失败：${(err as Error).message}` });
            });
          },
          onOpenAiTutor: () => {
            openTeacher({
              targetQuestionId: currentQ.id,
              pageContextOverride:
                buildContextForDrillQuestion(
                  currentQ.id,
                  `手写分屏请私人老师讲解第 ${activeIdx + 1} 题`
                ) || undefined,
            });
          },
          onOpenNotes: () => {
            setDrillWorkbench((prev) => ({ ...prev, open: false }));
            openRightTab('notes');
          },
          onGenerateVariant: () => void handleVariant(),
          onQuestionUpdated: (updated) => {
            setQuestions((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
          },
          onReportIssue: () => {
            setDrillWorkbench((prev) => ({ ...prev, open: false }));
            setFeedbackOpen(true);
          },
          skim: isSkimMode
            ? {
                stage: skim.currentStage,
                hintBundle: skim.currentHintBundle,
                loadingHintLevel: skim.loadingHintLevel,
                hintError: skim.hintError,
                isImportant: Boolean(skim.records[currentQ.id]?.isImportant),
                onRequestHint: (lvl) => void skim.requestHint(currentQ.id, lvl),
                onRevealAnswer: () => skim.revealAnswer(currentQ.id),
                onHasIdeaNext: handleSkimHasIdeaNext,
                onToggleImportant: () => skim.toggleImportant(currentQ.id),
              }
            : undefined,
        };

        return (
          <HandwritingWorkbenchHost
            userId={userId}
            courseId={course.id}
            question={currentQ}
            initialSheet={drillWorkbench.initialSheet}
            initialAnnotateMedia={drillWorkbench.annotateMedia}
            textAnswer={currentAns}
            currentAnswer={currentAns}
            onSelectObjectiveAnswer={(nextAns) => {
              if (currentQ.type === 'multiple_choice') {
                updateDraftAnswer(currentQ.id, nextAns);
              } else {
                handlePickInstantOption(currentQ, nextAns);
              }
            }}
            extraPhotoDataUrl={preservedExtraPhoto}
            questionNumberLabel={`第 ${activeIdx + 1} 题`}
            questionIndex={activeIdx}
            totalQuestions={totalDisplayCount}
            allowFormalAnswer={!isSkimMode && !wbIsObj && !grading && !processingPhoto}
            studyContext={wbStudyContext}
            onPrevQuestion={canPrevQuestion ? handleGoPrev : undefined}
            onNextQuestion={canNextQuestion ? handleGoNext : undefined}
            onApplyFormalImages={(imgs, meta) => {
              applyDrillHwImages(imgs, meta.targetQuestionId);
            }}
            onSubmitDirectly={async (imgs) => {
              const encoded = applyDrillHwImages(imgs, currentQ.id);
              await gradeQuestion(currentQ, undefined, {
                reuseExistingItem: Boolean(results[currentQ.id]?.examItemId),
                imageDataOverride: encoded,
              });
            }}
            onCommentShared={() => setCommentRefreshTick((t) => t + 1)}
            onClose={() => setDrillWorkbench((prev) => ({ ...prev, open: false, annotateMedia: null }))}
          />
        );
      })()}

      {/* Split-Screen / Expanded Personal Note Studio (launched from Sidebar QuestionNotePanel) */}
      {noteStudio.open && currentQ && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-[85] flex items-center justify-center bg-[#F5F6F8] dark:bg-slate-950 text-slate-700 dark:text-slate-200 text-sm gap-2">
              <Loader2 className="h-5 w-5 animate-spin text-indigo-600" /> 正在打开个人笔记工作台...
            </div>
          }
        >
          <LazyDrillNoteStudioModal
            userId={userId}
            noteId={noteStudio.noteId}
            target={
              noteStudio.noteId
                ? null
                : {
                    targetType: 'question',
                    targetId: currentQ.id,
                    courseId: course.id,
                    title: currentQ.stem
                      ? currentQ.stem.replace(/\s+/g, ' ').trim().slice(0, 48)
                      : `第 ${activeIdx + 1} 题笔记`,
                    ensureHandwritingPage: noteStudio.mode === 'handwriting',
                  }
            }
            initialMode={noteStudio.mode}
            initialPageIndex={noteStudio.pageIndex}
            appendBlankPageOnLoad={noteStudio.appendBlankPage}
            leftReferencePane={{
              title: `第 ${activeIdx + 1} 题 · ${ALL_TYPES.find((t) => t.value === currentQ.type)?.label || currentQ.type}`,
              subtitle: course.name,
              quoteMarkdown: `> **第 ${activeIdx + 1} 题题干**\n> ${currentQ.stem.slice(0, 260)}${
                currentQ.answer ? `\n\n**参考答案：** ${currentQ.answer}` : ''
              }`,
              questionNav: {
                label: `${activeIdx + 1}/${totalDisplayCount}`,
                canPrev: canPrevQuestion,
                canNext: canNextQuestion,
                onPrev: () => {
                  setNoteStudio((prev) => ({ ...prev, noteId: null, pageIndex: null, appendBlankPage: false }));
                  handleGoPrev();
                },
                onNext: () => {
                  setNoteStudio((prev) => ({ ...prev, noteId: null, pageIndex: null, appendBlankPage: false }));
                  handleGoNext();
                },
              },
              content: (
                <div className="space-y-3 text-xs leading-relaxed text-slate-800 dark:text-slate-100">
                  <RichContent content={currentQ.stem} />
                  {Array.isArray(currentQ.options) && currentQ.options.length > 0 && (
                    <div className="space-y-1.5 pt-1">
                      {currentQ.options.map((opt, oi) => (
                        <div
                          key={oi}
                          className="rounded-lg border border-slate-200/80 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/50 px-2.5 py-1.5"
                        >
                          <RichContent content={opt} />
                        </div>
                      ))}
                    </div>
                  )}
                  {currentAns && (
                    <div className="rounded-xl border border-indigo-200 bg-indigo-50/50 dark:bg-indigo-950/30 p-2.5">
                      <div className="text-[10px] font-bold text-indigo-700 dark:text-indigo-300 mb-1">我的作答</div>
                      <div className="whitespace-pre-wrap">{currentAns}</div>
                    </div>
                  )}
                  {(currentRes || (isSkimMode && skim.currentStage >= 3)) && (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 dark:bg-emerald-950/25 p-2.5 space-y-1.5">
                      <div className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300">参考答案与解析</div>
                      {currentQ.answer && (
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          <RichContent content={currentQ.answer} />
                        </div>
                      )}
                      {currentQ.explanation && <RichContent content={currentQ.explanation} />}
                    </div>
                  )}
                </div>
              ),
            }}
            onClose={() =>
              setNoteStudio({ open: false, noteId: null, mode: 'handwriting', pageIndex: null, appendBlankPage: false })
            }
          />
        </Suspense>
      )}
    </div>
  );
};
