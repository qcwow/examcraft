import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bookmark,
  BookMarked,
  Bot,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Coins,
  Copy,
  EyeOff,
  GraduationCap,
  GripVertical,
  History,
  ImagePlus,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  PanelRight,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Unlock,
  Wrench,
  X,
} from 'lucide-react';
import { RichContent } from '../../../components/RichContent';
import { mediaApi } from '../../../shared/api/media';
import { syncBookmarkFromServerResult } from '../../../shared/stores/personalNotesStore';
import { emitPersonalNoteChanged } from '../../notes';
import { QuestionMedia } from '../../../shared/components/QuestionMedia';
import type { QuestionMediaItem } from '../../../../shared/contracts/index';
import type {
  AiPageContext,
  AiProviderId,
  ControlledUiAction,
  PendingToolConfirmation,
  PublicAiTeacherInfo,
  TeachingMode,
} from '../../../shared/types';
import {
  aiAgentApi,
  type GlobalConversationItem,
  type GlobalMessageItem,
  type TeachersStateResponse,
} from '../api';
import { useAiPageContext } from '../context/PageContextProvider';
import { useFloatingWindow, type ResizeDirection } from '../hooks/useFloatingWindow';
import { resolveConversationContextLock } from '../utils/teacherContextState';

const RESIZE_HANDLES: Array<{ dir: ResizeDirection; className: string; label: string }> = [
  { dir: 'n', className: 'top-0 left-3 right-3 h-1.5 cursor-ns-resize', label: '上边缘缩放' },
  { dir: 's', className: 'bottom-0 left-3 right-3 h-1.5 cursor-ns-resize', label: '下边缘缩放' },
  { dir: 'e', className: 'right-0 top-3 bottom-3 w-1.5 cursor-ew-resize', label: '右边缘缩放' },
  { dir: 'w', className: 'left-0 top-3 bottom-3 w-1.5 cursor-ew-resize', label: '左边缘缩放' },
  { dir: 'nw', className: 'top-0 left-0 h-3.5 w-3.5 cursor-nwse-resize', label: '左上角缩放' },
  { dir: 'ne', className: 'top-0 right-0 h-3.5 w-3.5 cursor-nesw-resize', label: '右上角缩放' },
  { dir: 'sw', className: 'bottom-0 left-0 h-3.5 w-3.5 cursor-nesw-resize', label: '左下角缩放' },
  { dir: 'se', className: 'bottom-0 right-0 h-3.5 w-3.5 cursor-nwse-resize', label: '右下角缩放' },
];

interface PendingImageAttachment {
  id: string;
  mimeType: string;
  data: string;
  previewUrl: string;
  label: string;
}

const TEACHING_MODES: Array<{ value: TeachingMode; label: string; desc: string }> = [
  { value: 'auto', label: '自动判断', desc: '按场景自动切换提示/精讲/速解' },
  { value: 'hint', label: '提示引导', desc: '分步启发，不直接泄答案' },
  { value: 'detailed', label: '详细讲解', desc: '完整不跳步推导与解析' },
  { value: 'exam_fast', label: '考场速解', desc: '30 秒拿分技巧与踩分点' },
  { value: 'diagram', label: '图解模式', desc: '流程图/表格/结构图直观讲' },
  { value: 'system_help', label: '系统帮助', desc: '查询 ExamCraft 真实操作与跳转' },
];

function getQuickPromptsForPage(ctx: AiPageContext): string[] {
  if (ctx.examStatus === 'in_progress') {
    return ['交卷前草稿会自动保存吗？', '模考时间到了怎么处理？', '在哪里查看我的 AI Token 消耗？'];
  }
  switch (ctx.pageId) {
    case 'drill':
      return ctx.answerRevealed
        ? ['为什么我错了？', '其他选项为什么错？', '总结这类题的考场套路', '换一种更简单的解法']
        : ['给我一点思路提示（别直接说答案）', '这道题考的是什么知识点？', '第一步应该怎么下手？'];
    case 'textbook':
      return ['通俗解释这一章核心概念', '这个公式期末怎么考？', '帮我梳理本章高频考点', '举个具体计算/应用场景例子'];
    case 'kpmap':
      return ['为什么这个知识点掌握率低？', '帮我查一下本课最薄弱的 5 个知识点', '我接下来应该先练哪些题？'];
    case 'mistakes':
      return ['帮我查询当前课程的错题并总结高频错因', '为什么我总在这类题上丢分？', '给我规划错题复测建议'];
    case 'memorize':
      return ['帮我提炼这张卡片的核心采分关键词', '给我一个好记的口诀或记忆钩子', '考场简答题怎么写能拿满分？'];
    case 'mock':
      return ['帮我分析刚才模拟卷的主要失分点', '如何创建一套符合考纲的模拟卷？', '接下来怎么补齐丢分模块？'];
    case 'materials':
      return ['怎么导入往年真题和上传教材？', '这个页面有哪些功能？', '查一下本课程已确认的考试范围'];
    case 'ai_usage':
      return ['帮我查一下我今天和本月的 AI Token 消耗', 'DeepSeek 和 Gemini 怎么分别计费？', '如何切换 AI 老师？'];
    default:
      return ['我今天应该先复习哪门课？', '帮我查一下我的书架课程整体进度和薄弱点', '怎么切换成 Gemini 老师？', '带我去错题本'];
  }
}

function formatCurrencyCost(cost: number | null | undefined, currency?: string): string {
  if (cost === null || cost === undefined) return '费用未知';
  const cur = (currency || 'CNY').toUpperCase();
  const sym = cur === 'USD' ? '$' : cur === 'CNY' ? '¥' : `${cur} `;
  return `${sym}${cost.toFixed(4)}`;
}

function providerShortBadge(providerId: string): { code: string; label: string; color: string } {
  const id = (providerId || '').toLowerCase();
  if (id === 'gemini') {
    return { code: 'GM', label: 'Gemini 老师', color: 'bg-sky-500 text-white' };
  }
  return { code: 'DS', label: 'DeepSeek 老师', color: 'bg-indigo-600 text-white' };
}

export const GlobalAiTeacher: React.FC<{
  userId: string;
  isAdmin: boolean;
  onUsageUpdated?: () => void;
}> = ({ userId, isAdmin, onUsageUpdated }) => {
  const {
    pageContext,
    contextLocked,
    setContextLocked,
    lockedContext,
    restoreContextLock,
    lockSwitchNotice,
    clearLockSwitchNotice,
    teacherOpen,
    setTeacherOpen,
    pendingRequest,
    consumePendingRequest,
    executeUiAction,
    highlightNotice,
    clearHighlightNotice,
  } = useAiPageContext();

  // Teacher & provider state (loaded lazily when opened or on first mount light fetch)
  const [teachersState, setTeachersState] = useState<TeachersStateResponse | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<AiProviderId>('deepseek');
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [teachingMode, setTeachingMode] = useState<TeachingMode>('auto');
  const [teacherMenuOpen, setTeacherMenuOpen] = useState(false);

  // Reusable floating window / docked panel / floating ball geometry hook (per-user persisted, rAF smooth)
  const {
    panelRef,
    ballWrapRef,
    isMobile,
    layout,
    setLayout,
    floatingRect,
    dockWidth,
    ballPos,
    ballHidden,
    setBallHidden,
    isDraggingWindow,
    resetWindow,
    toggleFullscreenFromHeader,
    clearStalePanelInlineStyles,
    handleWindowDragStart,
    handleHeaderDoubleClick,
    createResizeStartHandler,
    handleDockResizeStart,
    handleBallPointerDown,
  } = useFloatingWindow({
    userId,
    onBallClick: () => setTeacherOpen(!teacherOpen),
  });

  // Conversation & messages state
  const [conversations, setConversations] = useState<GlobalConversationItem[]>([]);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [messages, setMessages] = useState<GlobalMessageItem[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  // Composer & streaming state
  const [input, setInput] = useState('');
  const [quotedText, setQuotedText] = useState('');
  const [images, setImages] = useState<PendingImageAttachment[]>([]);
  const [contextQuestionMedia, setContextQuestionMedia] = useState<QuestionMediaItem[]>([]);
  const [includeQuestionImage, setIncludeQuestionImage] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [streamingReasoning, setStreamingReasoning] = useState('');
  const [streamingTools, setStreamingTools] = useState<Array<{ name: string; label: string; status: 'running' | 'ok' | 'error' }>>([]);
  const [pendingConfirmations, setPendingConfirmations] = useState<PendingToolConfirmation[]>([]);
  const [confirmRunning, setConfirmRunning] = useState<string | null>(null);
  const [confirmResults, setConfirmResults] = useState<
    Record<
      string,
      {
        ok: boolean;
        text: string;
        savedNote?: { courseId: string; targetType: 'question' | 'chapter' | 'kp'; targetId: string };
      }
    >
  >({});
  const [addedNoteTargets, setAddedNoteTargets] = useState<
    Record<string, { courseId: string; targetType: 'question' | 'chapter' | 'kp'; targetId: string }>
  >({});
  const [errorBanner, setErrorBanner] = useState<{ message: string; code?: string } | null>(null);
  const [expandedUsageMsgId, setExpandedUsageMsgId] = useState<string | null>(null);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [examLockNotice, setExamLockNotice] = useState<string | null>(null);
  const [pageSnapshotPreview, setPageSnapshotPreview] = useState<string | null>(null);
  const [handwritingActive, setHandwritingActive] = useState<boolean>(
    () => typeof document !== 'undefined' && document.documentElement.dataset.handwritingActive === 'true'
  );
  const [activeOverlayDrawers, setActiveOverlayDrawers] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const onHwToggle = (ev: Event) => {
      const active = Boolean((ev as CustomEvent<{ active?: boolean }>).detail?.active);
      setHandwritingActive(active);
    };
    const onDrawerToggle = (ev: Event) => {
      const detail = (ev as CustomEvent<{ drawerId?: string; active?: boolean }>).detail;
      if (!detail?.drawerId) return;
      setActiveOverlayDrawers((prev) => {
        const next = new Set(prev);
        if (detail.active) next.add(detail.drawerId!);
        else next.delete(detail.drawerId!);
        return next;
      });
    };
    window.addEventListener('ec:handwriting-active', onHwToggle);
    window.addEventListener('ec:overlay-drawer-active', onDrawerToggle);
    return () => {
      window.removeEventListener('ec:handwriting-active', onHwToggle);
      window.removeEventListener('ec:overlay-drawer-active', onDrawerToggle);
    };
  }, []);
  const fabSuppressedByOverlay = handwritingActive || activeOverlayDrawers.size > 0;

  const abortRef = useRef<AbortController | null>(null);
  const activeRequestTokenRef = useRef<number>(0);
  const prevQuestionCtxKeyRef = useRef<string>('');
  const convLoadAbortRef = useRef<AbortController | null>(null);
  const convLoadSeqRef = useRef<number>(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const listSeqRef = useRef<number>(0);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const isAtBottomRef = useRef<boolean>(true);
  const scrollRatioRef = useRef<number>(1);
  const [panelContentWidth, setPanelContentWidth] = useState<number>(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // Global keyboard shortcut: Alt + A toggles AI teacher
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault();
        setBallHidden(false);
        setTeacherOpen(!teacherOpen);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [teacherOpen, setTeacherOpen]);

  // Load authorized teachers (lightweight, zero LLM calls)
  const loadTeachers = useCallback(async () => {
    try {
      const res = await aiAgentApi.getTeachers();
      setTeachersState(res);
      setSelectedProvider((prev) => {
        if (prev && res.teachers.some((t) => t.providerId === prev && t.enabled)) return prev;
        return res.preferredProvider || res.defaultProvider || 'deepseek';
      });
      setSelectedModel((prev) => prev || res.preferredModel || '');
    } catch {
      // ignore transient error
    }
  }, []);

  useEffect(() => {
    void loadTeachers();
  }, [loadTeachers]);

  // Load conversations lazily with AbortController + sequence guard so stale searches never overwrite newer results
  const loadConversations = useCallback(async (searchKw?: string) => {
    listAbortRef.current?.abort();
    const ac = new AbortController();
    listAbortRef.current = ac;
    const seq = ++listSeqRef.current;
    setLoadingHistory(true);
    try {
      const res = await aiAgentApi.listConversations({ search: searchKw, limit: 40 }, { signal: ac.signal });
      if (seq !== listSeqRef.current || ac.signal.aborted) return;
      setConversations(res.items || []);
    } catch {
      // ignore abort or transient error
    } finally {
      if (seq === listSeqRef.current) {
        setLoadingHistory(false);
        if (listAbortRef.current === ac) listAbortRef.current = null;
      }
    }
  }, []);

  useEffect(() => {
    if (teacherOpen) {
      void loadTeachers();
      void loadConversations(historySearch);
    }
  }, [teacherOpen, loadTeachers, loadConversations, historySearch]);

  // Strict per-account reset whenever userId changes: abort in-flight calls and wipe all personal AI state
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    convLoadAbortRef.current?.abort();
    convLoadAbortRef.current = null;
    listAbortRef.current?.abort();
    listAbortRef.current = null;
    activeRequestTokenRef.current += 1;
    convLoadSeqRef.current += 1;
    listSeqRef.current += 1;

    setConversations([]);
    setActiveConvId(null);
    setMessages([]);
    setHistoryOpen(false);
    setHistorySearch('');
    setInput('');
    setQuotedText('');
    setImages([]);
    setIncludeQuestionImage(false);
    setPageSnapshotPreview(null);
    setStreaming(false);
    setStreamingText('');
    setStreamingReasoning('');
    setStreamingTools([]);
    setPendingConfirmations([]);
    setConfirmResults({});
    setErrorBanner(null);
    setExamLockNotice(null);
    restoreContextLock(false, null);
  }, [userId, restoreContextLock]);

  // Cleanup all active requests on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      convLoadAbortRef.current?.abort();
      listAbortRef.current?.abort();
    };
  }, []);

  const currentTeacherInfo: PublicAiTeacherInfo | undefined = useMemo(() => {
    const list = teachersState?.teachers || [];
    return list.find((t) => t.providerId === selectedProvider) || list[0];
  }, [teachersState, selectedProvider]);

  const otherReadyTeacher: PublicAiTeacherInfo | undefined = useMemo(() => {
    const list = teachersState?.teachers || [];
    return list.find((t) => t.providerId !== selectedProvider && t.ready);
  }, [teachersState, selectedProvider]);

  const effectiveContext = contextLocked && lockedContext ? lockedContext : pageContext;

  // When switching to a different question (or leaving a question), clear stale question-bound
  // composer state (question image toggle, snapshots, uploaded question images, stale quote, mode)
  // so no transient data from Question A can ever bleed into Question B.
  useEffect(() => {
    const nextKey = `${effectiveContext.pageId}:${effectiveContext.courseId || ''}:${effectiveContext.questionId || ''}:${effectiveContext.contextVersion ?? 0}`;
    if (prevQuestionCtxKeyRef.current && prevQuestionCtxKeyRef.current !== nextKey) {
      setIncludeQuestionImage(false);
      setPageSnapshotPreview(null);
      setImages([]);
      if (!pendingRequest) {
        setQuotedText('');
        setTeachingMode('auto');
      }
    }
    prevQuestionCtxKeyRef.current = nextKey;
  }, [
    effectiveContext.pageId,
    effectiveContext.courseId,
    effectiveContext.questionId,
    effectiveContext.contextVersion,
    pendingRequest,
  ]);

  const contextDisplayLabel = useMemo(() => {
    const parts: string[] = [];
    if (effectiveContext.courseName) parts.push(effectiveContext.courseName);
    if (effectiveContext.questionId) {
      parts.push(effectiveContext.questionIndex ? `第 ${effectiveContext.questionIndex} 题` : '当前题目');
    } else if (effectiveContext.chapterTitle) {
      parts.push(effectiveContext.chapterTitle);
    } else if (effectiveContext.knowledgePointName) {
      parts.push(effectiveContext.knowledgePointName);
    } else {
      parts.push(effectiveContext.pageTitle || '期末作战中心');
    }
    return parts.join(' · ');
  }, [effectiveContext]);

  const sessionTotalTokens = useMemo(() => {
    return messages.reduce((acc, m) => acc + Number(m.usageSummary?.totalTokens || 0), 0);
  }, [messages]);

  const handleMessagesScroll = useCallback(() => {
    const el = messagesScrollRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const distFromBottom = maxScroll - el.scrollTop;
    isAtBottomRef.current = distFromBottom <= 56;
    scrollRatioRef.current = maxScroll > 0 ? el.scrollTop / maxScroll : 1;
  }, []);

  // Re-sync inline geometry and preserve scroll position cleanly across floating / docked / fullscreen switches
  useLayoutEffect(() => {
    if (!teacherOpen) return;
    clearStalePanelInlineStyles(layout, isMobile);
    const scroller = messagesScrollRef.current;
    if (!scroller) return;
    const restoreScroll = () => {
      const el = messagesScrollRef.current;
      if (!el) return;
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      if (isAtBottomRef.current) {
        el.scrollTop = maxScroll;
      } else {
        el.scrollTop = Math.round(scrollRatioRef.current * maxScroll);
      }
    };
    restoreScroll();
    const rafId = window.requestAnimationFrame(restoreScroll);
    return () => window.cancelAnimationFrame(rafId);
  }, [teacherOpen, layout, isMobile, clearStalePanelInlineStyles]);

  // Observe message viewport size changes so Markdown tables, KaTeX, code & Mermaid reflow cleanly
  useEffect(() => {
    if (!teacherOpen || historyOpen) return;
    const scroller = messagesScrollRef.current;
    if (!scroller || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const nextW = Math.round(entry.contentRect.width);
      setPanelContentWidth((prev) => (Math.abs(prev - nextW) > 8 ? nextW : prev));
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (isAtBottomRef.current) {
        scroller.scrollTop = maxScroll;
      }
    });
    ro.observe(scroller);
    return () => ro.disconnect();
  }, [teacherOpen, historyOpen, layout]);

  useEffect(() => {
    if (isAtBottomRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: streaming ? 'auto' : 'smooth', block: 'end' });
    }
  }, [messages.length, streamingText, pendingConfirmations.length, streaming]);

  const handleSelectTeacher = async (providerId: AiProviderId, model?: string) => {
    const teacher = teachersState?.teachers.find((t) => t.providerId === providerId);
    const nextModel = model || teacher?.defaultModel || '';
    // Cancel any in-flight stream cleanly so old tokens never leak into new provider choice
    if (streaming && abortRef.current) {
      abortRef.current.abort();
    }
    setSelectedProvider(providerId);
    setSelectedModel(nextModel);
    setTeacherMenuOpen(false);
    setErrorBanner(null);
    try {
      const updated = await aiAgentApi.saveTeacherPreference(providerId, nextModel);
      setTeachersState(updated);
    } catch {
      // keep local selection even if preference save fails
    }
  };

  const handleOpenConversation = async (convId: string) => {
    // Cancel any active stream or earlier history fetch so out-of-order responses NEVER overwrite the newly selected conversation
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    activeRequestTokenRef.current += 1;
    setStreaming(false);
    setStreamingText('');
    setStreamingReasoning('');
    setStreamingTools([]);

    convLoadAbortRef.current?.abort();
    const ac = new AbortController();
    convLoadAbortRef.current = ac;
    const seq = ++convLoadSeqRef.current;

    setErrorBanner(null);
    setPendingConfirmations([]);
    setConfirmResults({});
    try {
      const res = await aiAgentApi.getConversationMessages(convId, { signal: ac.signal });
      if (seq !== convLoadSeqRef.current || ac.signal.aborted) return;

      setActiveConvId(res.conversation.id);
      setMessages(res.messages || []);
      const lock = resolveConversationContextLock(res.conversation);
      restoreContextLock(lock.contextLocked, lock.lockedContext);
      setExamLockNotice(null);
      setHistoryOpen(false);
    } catch (err) {
      if (seq !== convLoadSeqRef.current || ac.signal.aborted) return;
      setErrorBanner({ message: (err as Error).message || '加载历史对话失败' });
    } finally {
      if (convLoadAbortRef.current === ac) {
        convLoadAbortRef.current = null;
      }
    }
  };

  const handleNewConversation = () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    convLoadAbortRef.current?.abort();
    convLoadAbortRef.current = null;
    activeRequestTokenRef.current += 1;
    convLoadSeqRef.current += 1;

    setActiveConvId(null);
    setMessages([]);
    setStreaming(false);
    setStreamingText('');
    setStreamingReasoning('');
    setStreamingTools([]);
    setPendingConfirmations([]);
    setConfirmResults({});
    setErrorBanner(null);
    setExamLockNotice(null);
    // New conversation ALWAYS defaults to following current live page context (clears any previous lock!)
    restoreContextLock(false, null);
    setHistoryOpen(false);
  };

  const sendMessage = useCallback(
    async (opts?: {
      overrideMessage?: string;
      overrideQuotedText?: string;
      overrideProviderId?: AiProviderId;
      overrideModel?: string;
      overrideMode?: TeachingMode;
      overridePageContext?: AiPageContext;
      overrideContextLocked?: boolean;
      overrideConversationId?: string | null;
      compareMessageId?: string;
    }) => {
      const msgText = (opts?.overrideMessage !== undefined ? opts.overrideMessage : input).trim();
      const qText = (opts?.overrideQuotedText !== undefined ? opts.overrideQuotedText : quotedText).trim();
      const provId = opts?.overrideProviderId || selectedProvider;
      const modelName = opts?.overrideModel !== undefined ? opts.overrideModel : selectedModel;
      const modeToUse = opts?.overrideMode || teachingMode;
      const contextToSend = opts?.overridePageContext || effectiveContext;
      const lockedToSend = opts?.overrideContextLocked !== undefined ? opts.overrideContextLocked : contextLocked;
      const targetConvId =
        opts?.overrideConversationId !== undefined ? opts.overrideConversationId : activeConvId;

      if (!msgText && !qText && images.length === 0 && !includeQuestionImage && !opts?.compareMessageId) {
        return;
      }

      // Abort any previous stream cleanly
      if (abortRef.current) {
        abortRef.current.abort();
      }
      const ac = new AbortController();
      abortRef.current = ac;
      const reqToken = ++activeRequestTokenRef.current;

      setErrorBanner(null);
      setStreaming(true);
      setStreamingText('');
      setStreamingReasoning('');
      setStreamingTools([]);

      const outgoingImages = images.map((im) => ({ mimeType: im.mimeType, data: im.data, label: im.label }));
      const snapshotText = pageSnapshotPreview
        ? `\n[用户附加页面当前视图状态]\n${pageSnapshotPreview}`
        : '';

      if (opts?.overrideMessage === undefined) setInput('');
      setQuotedText('');
      setImages([]);
      setIncludeQuestionImage(false);
      setPageSnapshotPreview(null);

      // Optimistic user bubble
      const tempUserId = `temp_u_${Date.now()}`;
      const optimisticUser: GlobalMessageItem = {
        id: tempUserId,
        conversationId: targetConvId || 'pending',
        userId,
        role: 'user',
        content: msgText || (opts?.compareMessageId ? '请换一种方式重新讲解上面的问题' : '请帮我分析引用内容'),
        providerId: provId,
        model: modelName,
        teachingMode: modeToUse,
        quotedText: qText,
        contextSnapshot: contextToSend,
        attachments: outgoingImages.map((i) => ({ type: 'image', mimeType: i.mimeType, label: i.label })),
        toolCalls: [],
        uiActions: [],
        usageLogId: null,
        usageSummary: null,
        isBookmarked: false,
        addedToNote: false,
        status: 'completed',
        createdAt: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, optimisticUser]);

      try {
        await aiAgentApi.streamGlobalChat(
          {
            // Passing a legacy_q:* id lets backend carry over its read-only summary into a new unified global conversation
            conversationId: targetConvId || null,
            message: `${msgText}${snapshotText}`.trim(),
            providerId: provId,
            model: modelName || undefined,
            teachingMode: modeToUse,
            quotedText: qText,
            pageContext: contextToSend,
            contextLocked: lockedToSend,
            images: outgoingImages.length > 0 ? outgoingImages : undefined,
            includeQuestionImage,
            compareMessageId: opts?.compareMessageId,
          },
          {
            signal: ac.signal,
            onDelta: (chunk) => {
              if (activeRequestTokenRef.current !== reqToken) return;
              setStreamingText((prev) => prev + chunk);
            },
            onEvent: (evt) => {
              if (activeRequestTokenRef.current !== reqToken) return;
              if (evt.type === 'meta' && evt.meta) {
                if (typeof evt.meta.conversationId === 'string') {
                  setActiveConvId(evt.meta.conversationId);
                }
                if (evt.meta.examLockActive) {
                  setExamLockNotice('正式模拟考试进行中：已暂停解题与参考答案提示，交卷后自动恢复。');
                } else {
                  setExamLockNotice(null);
                }
              } else if (evt.type === 'reasoning' && evt.content) {
                setStreamingReasoning((prev) => prev + evt.content);
              } else if (evt.type === 'tool_start' && evt.meta) {
                const name = String(evt.meta.name || '');
                const label = String(evt.meta.label || name);
                setStreamingTools((prev) => [...prev, { name, label, status: 'running' }]);
              } else if (evt.type === 'tool_result' && evt.meta) {
                const name = String(evt.meta.name || '');
                const ok = Boolean(evt.meta.ok);
                setStreamingTools((prev) =>
                  prev.map((t) => (t.name === name && t.status === 'running' ? { ...t, status: ok ? 'ok' : 'error' } : t))
                );
              } else if (evt.type === 'confirm_required' && evt.meta) {
                const conf = evt.meta as unknown as PendingToolConfirmation;
                setPendingConfirmations((prev) => [...prev, conf]);
              } else if ((evt.type === 'done' || evt.type === 'aborted') && evt.meta) {
                const conv = evt.meta.conversation as GlobalConversationItem | undefined;
                const uMsg = evt.meta.userMessage as GlobalMessageItem | undefined;
                const aMsg = evt.meta.assistantMessage as GlobalMessageItem | undefined;
                if (conv) setActiveConvId(conv.id);
                if (uMsg && aMsg) {
                  setMessages((prev) => [
                    ...prev.filter((m) => m.id !== tempUserId),
                    uMsg,
                    aMsg,
                  ]);
                }
                setStreamingText('');
                setStreamingReasoning('');
                setStreamingTools([]);
                void loadConversations(historySearch);
                onUsageUpdated?.();
              }
            },
            onError: (errMsg) => {
              if (activeRequestTokenRef.current !== reqToken) return;
              setErrorBanner({ message: errMsg });
              // Restore user draft if message failed immediately
              if (msgText && opts?.overrideMessage === undefined) setInput(msgText);
            },
          }
        );
      } catch (err) {
        if (activeRequestTokenRef.current !== reqToken) return;
        const msg = (err as Error).message || 'AI 老师响应失败，请重试或切换另一位老师';
        setErrorBanner({ message: msg });
        if (msgText && opts?.overrideMessage === undefined) setInput(msgText);
      } finally {
        if (activeRequestTokenRef.current === reqToken) {
          setStreaming(false);
          abortRef.current = null;
        }
      }
    },
    [
      input,
      quotedText,
      selectedProvider,
      selectedModel,
      teachingMode,
      images,
      includeQuestionImage,
      pageSnapshotPreview,
      activeConvId,
      userId,
      effectiveContext,
      contextLocked,
      historySearch,
      loadConversations,
      onUsageUpdated,
    ]
  );

  // Consume external openTeacher(...) requests (from selection popover, drill view, textbook view, etc.)
  useEffect(() => {
    if (!pendingRequest) return;
    // Always replace transient composer context so previous question's quote/image/mode NEVER leaks
    setQuotedText(pendingRequest.quotedText ?? '');
    setTeachingMode(pendingRequest.teachingMode ?? 'auto');
    setIncludeQuestionImage(Boolean(pendingRequest.includeQuestionImage));
    setPageSnapshotPreview(null);
    setImages([]);
    if (pendingRequest.message && !pendingRequest.autoSend) {
      setInput(pendingRequest.message);
    }
    const req = pendingRequest;
    // If currently viewing a read-only legacy archive and user opens a new explicit question, don't attach the old legacy archive
    const shouldDetachLegacy =
      Boolean(activeConvId?.startsWith('legacy_q:')) &&
      Boolean(req.targetQuestionId || req.pageContextOverride?.questionId);
    if (shouldDetachLegacy) {
      setActiveConvId(null);
      setMessages([]);
    }
    consumePendingRequest();
    if (req.autoSend && (req.message || req.quotedText)) {
      window.setTimeout(() => {
        void sendMessage({
          overrideMessage: req.message || '',
          overrideQuotedText: req.quotedText || '',
          overrideMode: req.teachingMode ?? 'auto',
          overridePageContext: req.resolvedContext,
          overrideContextLocked: Boolean(req.lockContext),
          overrideConversationId: shouldDetachLegacy ? null : undefined,
        });
      }, 40);
    } else {
      window.setTimeout(() => inputRef.current?.focus(), 60);
    }
  }, [pendingRequest, activeConvId, consumePendingRequest, sendMessage]);

  const handleOpenSavedNote = (target: {
    courseId: string;
    targetType: 'question' | 'chapter' | 'kp';
    targetId: string;
  }) => {
    if (target.targetType === 'question') {
      executeUiAction({
        id: `view-note-${target.targetId}`,
        type: 'navigate',
        label: '查看笔记',
        tab: 'drill',
        courseId: target.courseId,
        targetElementId: `open_notes:${target.targetId}`,
      });
    } else if (target.targetType === 'chapter') {
      executeUiAction({
        id: `view-note-${target.targetId}`,
        type: 'navigate',
        label: '查看笔记',
        tab: 'textbook',
        courseId: target.courseId,
        chapterId: target.targetId,
      });
    } else {
      executeUiAction({
        id: `view-note-${target.targetId}`,
        type: 'navigate',
        label: '查看笔记',
        tab: 'my_notes',
        courseId: target.courseId,
        kpId: target.targetId,
      });
    }
  };

  const handleConfirmTool = async (conf: PendingToolConfirmation) => {
    const key = `${conf.toolName}:${JSON.stringify(conf.args)}`;
    setConfirmRunning(key);
    try {
      const res = await aiAgentApi.executeAgentTool(conf.toolName, conf.args, true);
      let savedNote: { courseId: string; targetType: 'question' | 'chapter' | 'kp'; targetId: string } | undefined;
      if (conf.toolName === 'save_personal_note' && res.data && typeof res.data === 'object') {
        const d = res.data as {
          courseId?: string;
          targetType?: 'question' | 'chapter' | 'kp';
          targetId?: string;
          isBookmarked?: boolean;
          noteMarkdown?: string;
          updatedAt?: string;
        };
        syncBookmarkFromServerResult(userId, d);
        if (d.targetId) {
          const effTargetType = d.targetType || (conf.args.targetType as 'question' | 'chapter' | 'kp') || 'question';
          const effCourseId = d.courseId || String(conf.args.courseId || '');
          emitPersonalNoteChanged({
            userId,
            targetType: effTargetType,
            targetId: d.targetId,
            courseId: effCourseId,
            reason: 'ai_append',
          });
          savedNote = {
            courseId: effCourseId,
            targetType: effTargetType,
            targetId: d.targetId,
          };
        }
      }
      setConfirmResults((prev) => ({
        ...prev,
        [key]: { ok: true, text: `已成功执行「${conf.title}」（耗时 ${res.durationMs}ms）`, savedNote },
      }));
      onUsageUpdated?.();
    } catch (err) {
      setConfirmResults((prev) => ({
        ...prev,
        [key]: { ok: false, text: (err as Error).message || '执行失败' },
      }));
    } finally {
      setConfirmRunning(null);
    }
  };

  const handleAddImageFiles = (files: FileList | File[]) => {
    const list = Array.from(files).slice(0, 4 - images.length);
    for (const file of list) {
      if (!file.type.startsWith('image/')) continue;
      if (file.size > 6 * 1024 * 1024) {
        setErrorBanner({ message: '单张图片大小请控制在 6MB 以内' });
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || '');
        const match = dataUrl.match(/^data:(image\/[^;]+);base64,(.+)$/);
        if (match) {
          setImages((prev) => [
            ...prev,
            {
              id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
              mimeType: match[1],
              data: match[2],
              previewUrl: dataUrl,
              label: file.name || '粘贴图片',
            },
          ]);
        }
      };
      reader.readAsDataURL(file);
    }
  };

  const handleCaptureSafePageSnapshot = () => {
    // Capture a clean, previewable, privacy-safe summary of current visible workspace (never passwords/keys/inputs)
    const lines = [
      `页面：${effectiveContext.pageTitle} (${effectiveContext.pageId})`,
      effectiveContext.courseName ? `课程：${effectiveContext.courseName}` : '',
      effectiveContext.chapterTitle ? `章节：${effectiveContext.chapterTitle}` : '',
      effectiveContext.knowledgePointName ? `知识点：${effectiveContext.knowledgePointName}` : '',
      effectiveContext.questionIndex ? `题号：第 ${effectiveContext.questionIndex}/${effectiveContext.questionTotal || '?'} 题` : '',
    ].filter(Boolean);
    setPageSnapshotPreview(lines.join(' | '));
  };

  const badge = providerShortBadge(selectedProvider);
  const quickPrompts = useMemo(() => getQuickPromptsForPage(effectiveContext), [effectiveContext]);
  const visionBlocked = (images.length > 0 || includeQuestionImage) && currentTeacherInfo && !currentTeacherInfo.supportsVision;

  useEffect(() => {
    const qId = effectiveContext.questionId;
    if (!qId) {
      setContextQuestionMedia([]);
      return;
    }
    let cancelled = false;
    mediaApi
      .listQuestionMedia(qId, false)
      .then((res) => {
        if (!cancelled) {
          setContextQuestionMedia(
            (res.items || []).filter((m) => m.role === 'stem' || m.role === 'option' || m.role === 'sub_question')
          );
        }
      })
      .catch(() => {
        if (!cancelled) setContextQuestionMedia([]);
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveContext.questionId]);

  const isDesktopFloating = layout === 'floating' && !isMobile;
  const isFullscreenLayout = layout === 'fullscreen';

  const panelClasses = useMemo(() => {
    if (layout === 'fullscreen') {
      return 'fixed inset-3 sm:inset-5 z-[68] w-auto h-auto rounded-2xl border border-slate-200 bg-white shadow-2xl flex flex-col overflow-hidden';
    }
    if (layout === 'docked' && !isMobile) {
      return 'fixed top-0 right-0 bottom-0 z-[68] border-l border-slate-200 bg-white shadow-2xl flex flex-col overflow-hidden max-w-[100vw]';
    }
    if (isMobile) {
      return 'fixed inset-x-2 bottom-2 top-16 z-[68] rounded-2xl border border-slate-200 bg-white shadow-2xl flex flex-col overflow-hidden';
    }
    return 'fixed z-[68] rounded-2xl border border-slate-200 bg-white shadow-2xl flex flex-col overflow-hidden';
  }, [layout, isMobile]);

  const panelStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (layout === 'fullscreen' || isMobile) return undefined;
    if (layout === 'docked') return { width: `${dockWidth}px` };
    return {
      left: `${floatingRect.x}px`,
      top: `${floatingRect.y}px`,
      width: `${floatingRect.width}px`,
      height: `${floatingRect.height}px`,
    };
  }, [layout, isMobile, dockWidth, floatingRect]);

  return (
    <>
      {/* Controlled Element Highlight Banner */}
      {highlightNotice && (
        <div className="no-print fixed top-4 left-1/2 -translate-x-1/2 z-[80] flex items-center gap-2 rounded-full border border-indigo-300 bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xl">
          <Sparkles className="h-3.5 w-3.5 shrink-0" />
          <span>{highlightNotice.hint}</span>
          <button onClick={clearHighlightNotice} className="ml-1 rounded-full p-0.5 hover:bg-white/20">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Hidden Restore Pill */}
      {ballHidden && !teacherOpen && !fabSuppressedByOverlay && (
        <button
          type="button"
          onClick={() => {
            setBallHidden(false);
            setTeacherOpen(true);
          }}
          className="no-print fixed right-3 bottom-4 z-[65] inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white/95 px-3 py-1.5 text-[11px] font-bold text-slate-700 shadow-lg hover:border-indigo-300 hover:text-indigo-700 transition"
          title="恢复全局 AI 私人教师（Alt+A）"
        >
          <Sparkles className="h-3.5 w-3.5 text-indigo-600" /> AI 老师
        </button>
      )}

      {/* Draggable Floating AI Ball (52px) — auto-hidden while handwriting workbench or overlay drawer is open */}
      {!ballHidden && (!fabSuppressedByOverlay || teacherOpen) && (
        <div
          ref={ballWrapRef}
          style={{ right: `${ballPos.right}px`, bottom: `${ballPos.bottom}px` }}
          className="no-print fixed z-[66] group flex flex-col items-end gap-1.5"
        >
          {!teacherOpen && (
            <button
              type="button"
              onClick={() => setBallHidden(true)}
              className="opacity-0 group-hover:opacity-100 rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[10px] text-slate-500 shadow-xs hover:text-slate-800 transition inline-flex items-center gap-1"
              title="临时隐藏悬浮球"
            >
              <EyeOff className="h-2.5 w-2.5" /> 隐藏
            </button>
          )}
          <button
            type="button"
            data-testid="global-ai-fab"
            aria-label="打开全局 AI 私人教师"
            title={`${badge.label} · 点击提问 / 拖动移位 (Alt+A)`}
            onPointerDown={handleBallPointerDown}
            className="relative flex h-[52px] w-[52px] items-center justify-center rounded-full bg-gradient-to-br from-indigo-600 via-indigo-700 to-violet-700 text-white shadow-xl ring-2 ring-white/80 hover:scale-105 active:scale-95 transition select-none touch-none cursor-pointer"
          >
            {streaming ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : teacherOpen ? (
              <X className="h-5 w-5" />
            ) : (
              <GraduationCap className="h-6 w-6" />
            )}
            <span
              className={`absolute -top-1 -right-1 rounded-full px-1.5 py-0.5 text-[9px] font-black shadow-xs ring-2 ring-white ${
                selectedProvider === 'gemini' ? 'bg-sky-500 text-white' : 'bg-emerald-500 text-white'
              }`}
            >
              {badge.code}
            </span>
          </button>
        </div>
      )}

      {/* Non-blocking Global AI Private Teacher Panel */}
      {teacherOpen && (
        <section
          ref={panelRef}
          data-testid="global-ai-panel"
          data-layout={layout}
          style={panelStyle}
          className={`no-print ${panelClasses}`}
        >
          {/* 8-Direction Resize Handles in Desktop Floating Mode */}
          {isDesktopFloating &&
            RESIZE_HANDLES.map((h) => (
              <div
                key={h.dir}
                data-testid={`ai-resize-${h.dir}`}
                aria-label={h.label}
                title={h.label}
                onPointerDown={createResizeStartHandler(h.dir)}
                className={`absolute z-20 touch-none select-none ${h.className}`}
              />
            ))}

          {/* Subtle Bottom-Right Corner Resize Visual Cue */}
          {isDesktopFloating && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute right-1 bottom-1 z-10 h-2.5 w-2.5 border-r-2 border-b-2 border-slate-300/80 rounded-br-[3px]"
            />
          )}

          {/* Left resize handle when docked */}
          {layout === 'docked' && !isMobile && (
            <div
              data-testid="ai-resize-dock"
              onPointerDown={handleDockResizeStart}
              title="拖动调整停靠面板宽度"
              className="absolute left-0 top-0 bottom-0 w-2 cursor-col-resize hover:bg-indigo-400/50 transition z-20 touch-none select-none"
            />
          )}

          {/* Header: Draggable Title Bar (Double-Click Toggles Fullscreen) + Teacher Switcher + Layout Controls */}
          <div
            data-testid="ai-window-header"
            onPointerDown={handleWindowDragStart}
            onDoubleClick={handleHeaderDoubleClick}
            title={isDesktopFloating ? '按住拖动移动窗口，双击切换全屏' : '双击切换全屏与还原'}
            className={`flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-900 px-3 py-2.5 text-white shrink-0 select-none touch-none ${
              isDesktopFloating ? (isDraggingWindow ? 'cursor-grabbing' : 'cursor-grab') : ''
            }`}
          >
            <div className="relative flex items-center gap-1.5 min-w-0">
              {isDesktopFloating && (
                <span
                  aria-hidden="true"
                  className="inline-flex items-center text-slate-400 hover:text-slate-200 shrink-0 -ml-0.5"
                >
                  <GripVertical className="h-4 w-4" />
                </span>
              )}
              <button
                type="button"
                data-testid="teacher-switcher-btn"
                onClick={() => setTeacherMenuOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-white/10 hover:bg-white/20 px-2.5 py-1.5 text-xs font-bold transition min-w-0 cursor-pointer"
              >
                <span className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[10px] font-black ${badge.color}`}>
                  {badge.code}
                </span>
                <span className="truncate">{currentTeacherInfo?.displayName || badge.label}</span>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-80" />
              </button>

              {selectedModel && (
                <span className="hidden sm:inline-block rounded-md bg-white/10 px-1.5 py-0.5 text-[10px] font-mono text-slate-200 truncate max-w-[130px]">
                  {selectedModel}
                </span>
              )}

              {/* Teacher & Model Dropdown */}
              {teacherMenuOpen && (
                <div
                  data-no-drag="true"
                  className="absolute left-0 top-10 z-30 w-72 rounded-2xl border border-slate-200 bg-white p-2 text-slate-900 shadow-2xl space-y-2 cursor-default"
                >
                  <div className="px-2 pt-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    选择 AI 私人教师（按账号独立记忆）
                  </div>
                  {(teachersState?.teachers || []).map((t) => {
                    const active = t.providerId === selectedProvider;
                    const tBadge = providerShortBadge(t.providerId);
                    return (
                      <div
                        key={t.providerId}
                        className={`rounded-xl border p-2 transition ${
                          active ? 'border-indigo-300 bg-indigo-50/70' : 'border-slate-100 hover:bg-slate-50'
                        }`}
                      >
                        <button
                          type="button"
                          disabled={!t.ready}
                          onClick={() => void handleSelectTeacher(t.providerId, t.defaultModel)}
                          className="w-full flex items-center justify-between gap-2 text-left disabled:opacity-50"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[10px] font-black ${tBadge.color}`}>
                              {tBadge.code}
                            </span>
                            <div className="min-w-0">
                              <div className="text-xs font-bold text-slate-900 truncate">{t.displayName}</div>
                              <div className="text-[10px] text-slate-500 truncate">{t.statusNote}</div>
                            </div>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {t.supportsVision && (
                              <span className="rounded bg-sky-100 px-1 py-0.5 text-[9px] font-bold text-sky-700">看图</span>
                            )}
                            {active && <Check className="h-3.5 w-3.5 text-indigo-600" />}
                          </div>
                        </button>

                        {t.ready && t.allowedModels.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1 pl-8">
                            {t.allowedModels.map((m) => (
                              <button
                                key={m}
                                type="button"
                                onClick={() => void handleSelectTeacher(t.providerId, m)}
                                className={`rounded-md px-1.5 py-0.5 text-[10px] font-mono transition ${
                                  active && selectedModel === m
                                    ? 'bg-indigo-600 text-white font-bold'
                                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                                }`}
                              >
                                {m}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={() => {
                        setTeacherMenuOpen(false);
                        executeUiAction({ id: 'open-settings', type: 'open_modal', label: '打开系统设置', targetElementId: 'settings' });
                      }}
                      className="w-full rounded-xl border border-dashed border-slate-300 py-1.5 text-[11px] font-semibold text-indigo-600 hover:bg-indigo-50"
                    >
                      管理员配置 DeepSeek / Gemini API Key →
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => setHistoryOpen((v) => !v)}
                className={`rounded-lg p-1.5 transition ${historyOpen ? 'bg-white/25' : 'hover:bg-white/15'}`}
                title="历史对话"
              >
                <History className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={handleNewConversation}
                className="rounded-lg p-1.5 hover:bg-white/15 transition"
                title="开启新对话"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                data-testid="ai-window-reset-btn"
                onClick={resetWindow}
                className="hidden sm:inline-flex rounded-lg p-1.5 hover:bg-white/15 transition cursor-pointer"
                title="恢复默认窗口位置和大小"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                data-testid="ai-window-dock-btn"
                onClick={() => setLayout((l) => (l === 'docked' ? 'floating' : 'docked'))}
                className={`hidden sm:inline-flex rounded-lg p-1.5 transition cursor-pointer ${layout === 'docked' ? 'bg-white/25' : 'hover:bg-white/15'}`}
                title={layout === 'docked' ? '切换悬浮小窗' : '右侧停靠分屏'}
              >
                <PanelRight className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                data-testid="ai-window-fullscreen-btn"
                onClick={toggleFullscreenFromHeader}
                className="rounded-lg p-1.5 hover:bg-white/15 transition cursor-pointer"
                title={layout === 'fullscreen' ? '还原窗口' : '全屏展开'}
              >
                {layout === 'fullscreen' ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                data-testid="ai-window-close-btn"
                onClick={() => setTeacherOpen(false)}
                className="rounded-lg p-1.5 hover:bg-white/15 transition cursor-pointer"
                title="最小化为悬浮球"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* Live Context Bar: Auto-Follow vs Lock + Teaching Mode */}
          <div
            data-testid="global-ai-context-bar"
            data-context-page={effectiveContext.pageId}
            data-context-qid={effectiveContext.questionId || ''}
            data-context-answer-revealed={effectiveContext.answerRevealed ? 'true' : 'false'}
            data-context-draft={effectiveContext.userAnswerDraft || ''}
            data-context-action={effectiveContext.currentAction || ''}
            className="flex flex-wrap items-center justify-between gap-1.5 border-b border-slate-200 bg-slate-50 px-3 py-1.5 text-[11px] shrink-0"
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
              <span className="text-slate-500 shrink-0">{contextLocked ? '已锁定：' : '正在查看：'}</span>
              <span
                data-testid="global-ai-context-label"
                className={`font-semibold text-slate-800 truncate ${
                  isFullscreenLayout ? 'max-w-[42vw]' : 'max-w-[175px]'
                }`}
                title={contextDisplayLabel}
              >
                {contextDisplayLabel}
              </span>
              <button
                type="button"
                data-testid="global-ai-lock-btn"
                onClick={() => setContextLocked(!contextLocked)}
                className={`inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] font-bold border transition shrink-0 ${
                  contextLocked
                    ? 'border-amber-300 bg-amber-50 text-amber-800'
                    : 'border-slate-200 bg-white text-slate-600 hover:border-indigo-300'
                }`}
                title={contextLocked ? '锁定模式：切换页面仍围绕当前上下文追问' : '自动跟随模式：新问题自动关联当前页面/题目'}
              >
                {contextLocked ? <Lock className="h-2.5 w-2.5" /> : <Unlock className="h-2.5 w-2.5" />}
                {contextLocked ? '已锁定' : '跟随'}
              </button>
            </div>

            <select
              value={teachingMode}
              onChange={(e) => setTeachingMode(e.target.value as TeachingMode)}
              className="rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 outline-none focus:border-indigo-400"
              title="选择教学模式"
            >
              {TEACHING_MODES.map((m) => (
                <option key={m.value} value={m.value}>
                  模式：{m.label}
                </option>
              ))}
            </select>
          </div>

          {/* Context Switch Unlock Notice */}
          {lockSwitchNotice && (
            <div className="flex items-center justify-between gap-2 border-b border-indigo-200 bg-indigo-50 px-3 py-1 text-[11px] text-indigo-800 shrink-0">
              <span>{lockSwitchNotice}</span>
              <button type="button" onClick={clearLockSwitchNotice} className="rounded p-0.5 hover:bg-indigo-100">
                <X className="h-3 w-3" />
              </button>
            </div>
          )}

          {/* Read-only Legacy Archive Banner */}
          {activeConvId?.startsWith('legacy_q:') && !historyOpen && (
            <div
              data-testid="legacy-archive-banner"
              className="flex items-center justify-between gap-2 border-b border-sky-200 bg-sky-50 px-3 py-1.5 text-[11px] text-sky-900 shrink-0"
            >
              <span>历史题目对话归档（只读）· 支持复制、收藏与加入笔记；直接发问将自动转入全局私人老师新对话继续追问。</span>
            </div>
          )}

          {/* Formal Mock Exam Protection Banner */}
          {(examLockNotice || effectiveContext.examStatus === 'in_progress') && (
            <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-900 shrink-0">
              <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-600" />
              <span>{examLockNotice || '正式模拟考试进行中：禁止解题与查询答案，仍可咨询系统操作帮助。'}</span>
            </div>
          )}

          {/* History Drawer Overlay */}
          {historyOpen ? (
            <div className="flex-1 flex flex-col min-h-0 bg-slate-50/50">
              <div className="p-2.5 border-b border-slate-200 bg-white flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                    placeholder="搜索我的历史对话（含历史题目对话）..."
                    className="w-full rounded-lg border border-slate-200 pl-8 pr-3 py-1.5 text-xs outline-none focus:border-indigo-400"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleNewConversation}
                  className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                >
                  <Plus className="h-3.5 w-3.5" /> 新对话
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-2.5 space-y-1.5">
                {loadingHistory ? (
                  <div className="py-10 text-center text-xs text-slate-400">
                    <Loader2 className="h-4 w-4 animate-spin inline mr-1.5" /> 加载历史记录...
                  </div>
                ) : conversations.length === 0 ? (
                  <div className="py-10 text-center text-xs text-slate-400">暂无对话记录，直接提问即可自动保存。</div>
                ) : (
                  conversations.map((c) => {
                    const active = c.id === activeConvId;
                    const cBadge = providerShortBadge(c.providerId);
                    return (
                      <div
                        key={c.id}
                        onClick={() => void handleOpenConversation(c.id)}
                        className={`group rounded-xl border p-2.5 cursor-pointer transition ${
                          active ? 'border-indigo-300 bg-indigo-50/70' : 'border-slate-200 bg-white hover:border-slate-300'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            {renamingId === c.id ? (
                              <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                                <input
                                  value={renameDraft}
                                  onChange={(e) => setRenameDraft(e.target.value)}
                                  className="flex-1 rounded border border-indigo-300 px-1.5 py-0.5 text-xs"
                                  autoFocus
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      void aiAgentApi.patchConversation(c.id, { title: renameDraft }).then(() => {
                                        setRenamingId(null);
                                        void loadConversations(historySearch);
                                      });
                                    }
                                  }}
                                />
                                <button
                                  type="button"
                                  onClick={() => {
                                    void aiAgentApi.patchConversation(c.id, { title: renameDraft }).then(() => {
                                      setRenamingId(null);
                                      void loadConversations(historySearch);
                                    });
                                  }}
                                  className="rounded bg-indigo-600 px-1.5 py-0.5 text-[10px] text-white"
                                >
                                  存
                                </button>
                              </div>
                            ) : (
                              <div className="flex items-center gap-1.5">
                                {c.isPinned && <Pin className="h-3 w-3 text-amber-500 shrink-0" />}
                                <span className="text-xs font-bold text-slate-900 truncate">{c.title}</span>
                              </div>
                            )}
                            <div className="mt-1 flex items-center gap-2 text-[10px] text-slate-400">
                              <span className={`rounded px-1 py-0.5 text-[9px] font-bold ${cBadge.color}`}>{cBadge.code}</span>
                              {c.legacySource && (
                                <span className="rounded bg-sky-100 px-1 py-0.5 text-[9px] font-semibold text-sky-700">
                                  历史归档
                                </span>
                              )}
                              <span>{c.messageCount} 条消息</span>
                              {c.totalTokens > 0 && <span>{c.totalTokens.toLocaleString('zh-CN')} Tok</span>}
                              <span className="truncate">{c.updatedAt.slice(5, 16).replace('T', ' ')}</span>
                            </div>
                          </div>

                          <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition" onClick={(e) => e.stopPropagation()}>
                            {!c.legacySource && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    void aiAgentApi.patchConversation(c.id, { isPinned: !c.isPinned }).then(() => {
                                      void loadConversations(historySearch);
                                    });
                                  }}
                                  className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-amber-600"
                                  title={c.isPinned ? '取消置顶' : '置顶对话'}
                                >
                                  <Pin className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setRenamingId(c.id);
                                    setRenameDraft(c.title);
                                  }}
                                  className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-indigo-600 text-[10px]"
                                  title="重命名"
                                >
                                  改名
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (!confirm('确定删除这条个人对话吗？')) return;
                                    void aiAgentApi.deleteConversation(c.id).then(() => {
                                      if (activeConvId === c.id) handleNewConversation();
                                      void loadConversations(historySearch);
                                    });
                                  }}
                                  className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                                  title="删除对话"
                                >
                                  <Trash2 className="h-3 w-3" />
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          ) : (
            /* Main Chat Message Area */
            <div
              ref={messagesScrollRef}
              onScroll={handleMessagesScroll}
              data-testid="global-ai-messages"
              data-content-width={panelContentWidth}
              className={`flex-1 min-h-0 w-full overflow-y-auto overflow-x-hidden bg-slate-50/40 ${
                isFullscreenLayout ? 'px-5 sm:px-8 py-5' : 'px-3 py-3'
              }`}
            >
              <div className={`w-full min-w-0 ${isFullscreenLayout ? 'space-y-4' : 'space-y-3'}`}>
              {messages.length === 0 && !streaming && (
                <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3">
                  <div className="flex items-center gap-2.5">
                    <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${badge.color}`}>
                      <Bot className="h-5 w-5" />
                    </div>
                    <div>
                      <div className="text-sm font-extrabold text-slate-900">
                        你好！我是你的 {currentTeacherInfo?.displayName || badge.label}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        已感知当前页面「{contextDisplayLabel}」，可直接提问、划词追问或让我查你的真实学习数据。
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {quickPrompts.map((qp) => (
                      <button
                        key={qp}
                        type="button"
                        onClick={() => void sendMessage({ overrideMessage: qp })}
                        className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] font-medium text-slate-700 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 transition text-left"
                      >
                        {qp}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {messages.map((m) => {
                const isUser = m.role === 'user';
                const mBadge = providerShortBadge(m.providerId || selectedProvider);
                const usageOpen = expandedUsageMsgId === m.id;
                const anotherTeacher = (teachersState?.teachers || []).find(
                  (t) => t.ready && t.providerId !== (m.providerId || selectedProvider)
                );

                return (
                  <div
                    key={m.id}
                    data-testid={isUser ? 'ai-msg-user' : 'ai-msg-assistant'}
                    className={`flex flex-col w-full min-w-0 ${isUser ? 'items-end' : 'items-stretch'}`}
                  >
                    <div
                      className={`min-w-0 rounded-2xl shadow-2xs leading-relaxed ${
                        isFullscreenLayout ? 'px-5 py-3.5 text-[13px]' : 'px-3.5 py-2.5 text-xs'
                      } ${
                        isUser
                          ? `bg-indigo-600 text-white rounded-br-sm ${
                              isFullscreenLayout ? 'max-w-[min(80%,52rem)]' : 'max-w-[92%]'
                            }`
                          : 'bg-white border border-slate-200 text-slate-800 rounded-bl-sm w-full max-w-full'
                      }`}
                    >
                      {!isUser && (
                        <div className="mb-1.5 flex items-center justify-between gap-2 text-[10px]">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className={`rounded px-1.5 py-0.5 font-bold ${mBadge.color}`}>{mBadge.label}</span>
                            {m.model && <span className="font-mono text-slate-400 truncate">{m.model}</span>}
                          </div>
                          {m.toolCalls && m.toolCalls.length > 0 && (
                            <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                              <Wrench className="h-2.5 w-2.5" /> {m.toolCalls.length} 个工具
                            </span>
                          )}
                        </div>
                      )}

                      {m.quotedText && (
                        <div
                          className={`mb-2 rounded-lg border-l-2 px-2 py-1 text-[11px] ${
                            isUser
                              ? 'border-indigo-200 bg-white/15 text-indigo-50'
                              : 'border-indigo-400 bg-indigo-50 text-slate-700'
                          }`}
                        >
                          <div className="text-[10px] opacity-75">引用内容</div>
                          <div className="line-clamp-3">{m.quotedText}</div>
                        </div>
                      )}

                      {m.attachments && m.attachments.length > 0 && (
                        <div className="mb-1.5 flex flex-wrap gap-1.5">
                          {m.attachments.map((att, idx) => (
                            <span
                              key={idx}
                              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] ${
                                isUser ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600'
                              }`}
                            >
                              <ImagePlus className="h-3 w-3" /> {att.label || '图片附件'}
                            </span>
                          ))}
                        </div>
                      )}

                      {isUser ? (
                        <div className="whitespace-pre-wrap break-words">{m.content}</div>
                      ) : (
                        <RichContent content={m.content} />
                      )}

                      {/* Controlled Clickable UI Actions */}
                      {!isUser && m.uiActions && m.uiActions.length > 0 && (
                        <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-slate-100 pt-2">
                          {m.uiActions.map((act) => (
                            <button
                              key={act.id}
                              type="button"
                              onClick={() => executeUiAction(act)}
                              className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-100 transition"
                            >
                              <ArrowRight className="h-3 w-3" />
                              {act.label}
                            </button>
                          ))}
                        </div>
                      )}

                      {/* Assistant Footer: Token Pill + Action Buttons */}
                      {!isUser && (
                        <div className="mt-2.5 border-t border-slate-100 pt-2 space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            {/* Expandable real Token usage summary */}
                            {m.usageSummary ? (
                              <button
                                type="button"
                                onClick={() => setExpandedUsageMsgId(usageOpen ? null : m.id)}
                                className="inline-flex items-center gap-1 text-[10px] text-slate-500 hover:text-indigo-600 font-mono"
                              >
                                {usageOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                                <span>
                                  {mBadge.code} ·{' '}
                                  {m.usageSummary.totalTokens !== null && m.usageSummary.totalTokens !== undefined
                                    ? `输入 ${m.usageSummary.promptTokens ?? '-'} · 输出 ${m.usageSummary.completionTokens ?? '-'} · 合计 ${m.usageSummary.totalTokens} Tokens`
                                    : '用量未知'}
                                </span>
                              </button>
                            ) : (
                              <span />
                            )}

                            {/* Per-message interactive controls */}
                            <div className="flex flex-wrap items-center gap-1">
                              <button
                                type="button"
                                onClick={() => {
                                  navigator.clipboard?.writeText(m.content);
                                  setCopiedMsgId(m.id);
                                  window.setTimeout(() => setCopiedMsgId(null), 1500);
                                }}
                                className="rounded-md px-1.5 py-0.5 text-[10px] text-slate-500 hover:bg-slate-100 hover:text-slate-800 inline-flex items-center gap-0.5"
                                title="复制回答"
                              >
                                {copiedMsgId === m.id ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                                {copiedMsgId === m.id ? '已复制' : '复制'}
                              </button>

                              <button
                                type="button"
                                data-testid="ai-msg-bookmark-btn"
                                onClick={async () => {
                                  try {
                                    const res = await aiAgentApi.toggleGlobalMessageBookmark(m.id);
                                    setMessages((prev) =>
                                      prev.map((x) => (x.id === m.id ? { ...x, isBookmarked: res.isBookmarked } : x))
                                    );
                                  } catch (err) {
                                    setErrorBanner({ message: `收藏状态更新失败：${(err as Error).message}` });
                                  }
                                }}
                                className={`rounded-md px-1.5 py-0.5 text-[10px] inline-flex items-center gap-0.5 ${
                                  m.isBookmarked
                                    ? 'bg-amber-50 text-amber-700 font-bold'
                                    : 'text-slate-500 hover:bg-slate-100'
                                }`}
                              >
                                <Bookmark className="h-3 w-3" /> {m.isBookmarked ? '已收藏' : '收藏'}
                              </button>

                              <button
                                type="button"
                                data-testid="ai-msg-add-note-btn"
                                onClick={async () => {
                                  try {
                                    const added = await aiAgentApi.addGlobalMessageToNote(m.id);
                                    syncBookmarkFromServerResult(userId, added);
                                    if (added.targetId) {
                                      emitPersonalNoteChanged({
                                        userId,
                                        targetType: added.targetType,
                                        targetId: added.targetId,
                                        courseId: added.courseId || effectiveContext.courseId || '',
                                        reason: 'ai_append',
                                      });
                                    }
                                    setMessages((prev) =>
                                      prev.map((x) => (x.id === m.id ? { ...x, addedToNote: true } : x))
                                    );
                                    if (added.targetId) {
                                      setAddedNoteTargets((prev) => ({
                                        ...prev,
                                        [m.id]: {
                                          courseId: added.courseId || effectiveContext.courseId || '',
                                          targetType: added.targetType,
                                          targetId: added.targetId,
                                        },
                                      }));
                                    }
                                  } catch (err) {
                                    setErrorBanner({ message: `加入笔记失败：${(err as Error).message}` });
                                  }
                                }}
                                className={`rounded-md px-1.5 py-0.5 text-[10px] inline-flex items-center gap-0.5 ${
                                  m.addedToNote
                                    ? 'bg-emerald-50 text-emerald-700 font-bold'
                                    : 'text-slate-500 hover:bg-slate-100'
                                }`}
                              >
                                <BookMarked className="h-3 w-3" /> {m.addedToNote ? '已入笔记' : '加入笔记'}
                              </button>
                              {addedNoteTargets[m.id] && (
                                <button
                                  type="button"
                                  data-testid="ai-msg-view-note-btn"
                                  onClick={() => handleOpenSavedNote(addedNoteTargets[m.id])}
                                  className="rounded-md bg-indigo-50 px-1.5 py-0.5 text-[10px] font-bold text-indigo-700 hover:bg-indigo-100"
                                >
                                  查看笔记
                                </button>
                              )}

                              {!m.id.startsWith('legacy_m:') && (
                                <>
                                  <button
                                    type="button"
                                    disabled={streaming}
                                    onClick={() => {
                                      void sendMessage({
                                        overrideMessage: '请重新换一种更清晰易懂的方式讲解刚才的问题。',
                                        overrideProviderId: (m.providerId || selectedProvider) as AiProviderId,
                                      });
                                    }}
                                    className="rounded-md px-1.5 py-0.5 text-[10px] text-slate-500 hover:bg-slate-100 inline-flex items-center gap-0.5 disabled:opacity-40"
                                  >
                                    <RefreshCw className="h-3 w-3" /> 重答
                                  </button>

                                  {anotherTeacher && (
                                    <button
                                      type="button"
                                      disabled={streaming}
                                      onClick={() => {
                                        void sendMessage({
                                          overrideMessage: `请让 ${anotherTeacher.displayName} 换一种思路重新讲解刚才的问题，并补充关键考点。`,
                                          overrideProviderId: anotherTeacher.providerId,
                                          overrideModel: anotherTeacher.defaultModel,
                                          compareMessageId: m.id,
                                        });
                                      }}
                                      className="rounded-md bg-indigo-600 px-2 py-0.5 text-[10px] font-bold text-white hover:bg-indigo-700 inline-flex items-center gap-0.5 disabled:opacity-40 shadow-2xs"
                                      title="由用户主动触发，请另一位老师给出对比讲解"
                                    >
                                      <Sparkles className="h-3 w-3" /> 让{anotherTeacher.displayName}解答
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          </div>

                          {usageOpen && m.usageSummary && (
                            <div className="rounded-lg bg-slate-50 border border-slate-200/80 px-2.5 py-1.5 text-[10px] font-mono text-slate-600 grid grid-cols-2 gap-x-3 gap-y-0.5">
                              <span>模型：{m.usageSummary.model || m.model}</span>
                              <span>预估费用：{formatCurrencyCost(m.usageSummary.estimatedCost, m.usageSummary.currency)}</span>
                              <span>输入 Token：{m.usageSummary.promptTokens ?? '未知'}</span>
                              <span>输出 Token：{m.usageSummary.completionTokens ?? '未知'}</span>
                              <span>缓存命中：{m.usageSummary.cacheHitTokens ?? 0}</span>
                              <span>推理 Token：{m.usageSummary.reasoningTokens ?? 0}</span>
                              <span>耗时：{m.usageSummary.durationMs ? `${m.usageSummary.durationMs}ms` : '-'}</span>
                              <span>来源：{m.usageSummary.usageSource || 'unknown'}</span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {/* Pending Write-Tool Confirmation Cards */}
              {pendingConfirmations.map((conf, idx) => {
                const key = `${conf.toolName}:${JSON.stringify(conf.args)}`;
                const res = confirmResults[key];
                const running = confirmRunning === key;
                return (
                  <div
                    key={`${key}-${idx}`}
                    className="rounded-2xl border border-amber-300 bg-amber-50/90 p-3 text-xs space-y-2 shadow-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-bold text-amber-900">
                        <AlertTriangle className="h-4 w-4 text-amber-600" /> 待你确认的操作：{conf.title}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          conf.riskLevel === 'high' ? 'bg-rose-100 text-rose-700' : 'bg-amber-200/70 text-amber-900'
                        }`}
                      >
                        {conf.riskLevel === 'high' ? '涉及 AI 生成' : '写入个人数据'}
                      </span>
                    </div>
                    <p className="text-[11px] text-amber-900/90">{conf.description}</p>
                    <pre className="rounded-lg bg-white/80 border border-amber-200 p-2 text-[10px] font-mono text-slate-700 overflow-x-auto">
                      {JSON.stringify(conf.args, null, 2)}
                    </pre>
                    {res ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <div
                          className={`rounded-lg px-2.5 py-1.5 text-[11px] font-semibold inline-flex items-center gap-1.5 ${
                            res.ok ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-800'
                          }`}
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" /> {res.text}
                        </div>
                        {res.ok && res.savedNote && (
                          <button
                            type="button"
                            onClick={() => handleOpenSavedNote(res.savedNote!)}
                            className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-indigo-700 shadow-2xs"
                          >
                            <BookMarked className="h-3.5 w-3.5" /> 查看笔记
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={running}
                          onClick={() => void handleConfirmTool(conf)}
                          className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-[11px] font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                        >
                          {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                          确认执行
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setPendingConfirmations((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-50"
                        >
                          取消
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Active Streaming Bubble */}
              {streaming && (
                <div
                  data-testid="ai-msg-streaming"
                  className={`w-full max-w-full min-w-0 rounded-2xl border border-indigo-200 bg-white shadow-2xs space-y-2 ${
                    isFullscreenLayout ? 'px-5 py-3.5 text-[13px]' : 'px-3.5 py-2.5 text-xs'
                  }`}
                >
                  <div className="flex items-center justify-between text-[10px] text-indigo-700 font-bold">
                    <span className="inline-flex items-center gap-1.5">
                      <Loader2 className="h-3 w-3 animate-spin" /> {currentTeacherInfo?.displayName || badge.label} 正在思考与解答...
                    </span>
                    <span className="font-mono text-slate-400">{selectedModel}</span>
                  </div>

                  {streamingTools.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {streamingTools.map((t, i) => (
                        <span
                          key={`${t.name}-${i}`}
                          className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-medium ${
                            t.status === 'running'
                              ? 'bg-indigo-50 text-indigo-700'
                              : t.status === 'ok'
                                ? 'bg-emerald-50 text-emerald-700'
                                : 'bg-rose-50 text-rose-700'
                          }`}
                        >
                          {t.status === 'running' ? <Loader2 className="h-2.5 w-2.5 animate-spin" /> : <Wrench className="h-2.5 w-2.5" />}
                          {t.label}
                        </span>
                      ))}
                    </div>
                  )}

                  {streamingReasoning && (
                    <details className="rounded-lg bg-slate-50 border border-slate-200 p-2 text-[11px] text-slate-600">
                      <summary className="cursor-pointer font-semibold text-slate-500">推理过程</summary>
                      <div className="mt-1 whitespace-pre-wrap">{streamingReasoning}</div>
                    </details>
                  )}

                  {streamingText && <RichContent content={streamingText} streaming />}
                </div>
              )}

              {/* Error Banner (with retry & switch-teacher shortcut, NEVER silent fallback!) */}
              {errorBanner && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800 space-y-2">
                  <div className="font-semibold flex items-start gap-1.5">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-rose-600" />
                    <span>{errorBanner.message}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void sendMessage()}
                      className="rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-rose-700"
                    >
                      重试
                    </button>
                    {otherReadyTeacher && (
                      <button
                        type="button"
                        onClick={() => {
                          void handleSelectTeacher(otherReadyTeacher.providerId, otherReadyTeacher.defaultModel);
                        }}
                        className="rounded-lg border border-indigo-300 bg-white px-2.5 py-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-50"
                      >
                        手动切换至 {otherReadyTeacher.displayName}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setErrorBanner(null)}
                      className="text-[11px] text-rose-600 hover:underline ml-auto"
                    >
                      关闭
                    </button>
                  </div>
                </div>
              )}

              <div ref={messagesEndRef} />
              </div>
            </div>
          )}

          {/* Composer Area */}
          {!historyOpen && (
            <div
              data-ai-composer="true"
              className={`border-t border-slate-200 bg-white space-y-2 shrink-0 w-full ${
                isFullscreenLayout ? 'px-5 sm:px-8 py-3' : 'p-2.5'
              }`}
            >
              {/* Cancellable Quoted Text */}
              {quotedText && (
                <div className="flex items-start justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50/70 px-2.5 py-1.5 text-[11px] text-indigo-900">
                  <div className="min-w-0">
                    <div className="text-[10px] font-bold text-indigo-600">正在引用选中内容：</div>
                    <div className="line-clamp-2">{quotedText}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setQuotedText('')}
                    className="rounded p-0.5 text-indigo-500 hover:bg-indigo-100 shrink-0"
                    title="取消引用"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {/* Page Snapshot Preview */}
              {pageSnapshotPreview && (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[10px] text-emerald-800">
                  <span className="truncate">已附加页面上下文快照：{pageSnapshotPreview}</span>
                  <button type="button" onClick={() => setPageSnapshotPreview(null)} className="hover:text-rose-600">
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}

              {/* Auto-attached Question Original Stem Media Preview + Vision Capability Notice */}
              {contextQuestionMedia.length > 0 && (
                <div className="rounded-lg border border-indigo-200/80 bg-indigo-50/40 px-2.5 py-2 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-[10px]">
                    <span className="font-bold text-indigo-800">
                      当前题含 {contextQuestionMedia.length} 张原图（{currentTeacherInfo?.supportsVision ? '提问时自动附带识图' : '当前模型不支持看图'}）
                    </span>
                    {!currentTeacherInfo?.supportsVision && teachersState?.teachers.find((t) => t.ready && t.supportsVision) && (
                      <button
                        type="button"
                        onClick={() => {
                          const vt = teachersState.teachers.find((t) => t.ready && t.supportsVision);
                          if (vt) void handleSelectTeacher(vt.providerId, vt.defaultModel);
                        }}
                        className="rounded bg-indigo-600 px-2 py-0.5 font-bold text-white shrink-0"
                      >
                        切换识图老师
                      </button>
                    )}
                  </div>
                  <QuestionMedia media={contextQuestionMedia} compact />
                </div>
              )}

              {/* Image Attachments Preview + Vision Check Warning */}
              {(images.length > 0 || includeQuestionImage) && (
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {includeQuestionImage && (
                      <span className="inline-flex items-center gap-1 rounded-lg border border-sky-200 bg-sky-50 px-2 py-1 text-[10px] font-bold text-sky-700">
                        <ImagePlus className="h-3 w-3" /> 当前题目作答图
                        <button type="button" onClick={() => setIncludeQuestionImage(false)}>
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    )}
                    {images.map((im) => (
                      <div key={im.id} className="relative h-12 w-12 rounded-lg border border-slate-200 overflow-hidden group">
                        <img src={im.previewUrl} alt={im.label} className="h-full w-full object-cover" />
                        <button
                          type="button"
                          onClick={() => setImages((prev) => prev.filter((x) => x.id !== im.id))}
                          className="absolute top-0 right-0 rounded-bl bg-slate-900/80 p-0.5 text-white"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                  {visionBlocked && (
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[10px] text-amber-900">
                      <span>当前「{currentTeacherInfo?.displayName}」不支持识图，发送前请切换兼容视觉的老师。</span>
                      {teachersState?.teachers.find((t) => t.ready && t.supportsVision) && (
                        <button
                          type="button"
                          onClick={() => {
                            const vt = teachersState.teachers.find((t) => t.ready && t.supportsVision);
                            if (vt) void handleSelectTeacher(vt.providerId, vt.defaultModel);
                          }}
                          className="rounded bg-indigo-600 px-2 py-0.5 font-bold text-white shrink-0"
                        >
                          一键切换识图老师
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Multiline Input */}
              <div className="flex items-end gap-1.5">
                <textarea
                  ref={inputRef}
                  rows={2}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onPaste={(e) => {
                    const files = Array.from(e.clipboardData?.files || []).filter((f) => f.type.startsWith('image/'));
                    if (files.length > 0) {
                      e.preventDefault();
                      handleAddImageFiles(files);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      if (!streaming) void sendMessage();
                    }
                  }}
                  placeholder={`向 ${currentTeacherInfo?.displayName || badge.label} 提问（Enter 发送，Shift+Enter 换行，支持粘贴图片）...`}
                  className="flex-1 resize-none rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-xs text-slate-900 outline-none focus:border-indigo-400 focus:bg-white"
                />

                {streaming ? (
                  <button
                    type="button"
                    onClick={() => abortRef.current?.abort()}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-600 text-white hover:bg-rose-700 transition"
                    title="停止生成"
                  >
                    <Square className="h-4 w-4 fill-current" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void sendMessage()}
                    disabled={Boolean(visionBlocked)}
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-40 transition"
                    title="发送问题"
                  >
                    <Send className="h-4 w-4" />
                  </button>
                )}
              </div>

              {/* Bottom Utility Bar: Upload Image, Quote Answer Image, Snapshot, Session Tokens */}
              <div className="flex items-center justify-between gap-2 text-[10px] text-slate-500">
                <div className="flex items-center gap-1">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files) handleAddImageFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 hover:bg-slate-100 hover:text-slate-800 transition"
                    title="上传手写计算、截图或 UML 草图"
                  >
                    <ImagePlus className="h-3.5 w-3.5" /> 图片
                  </button>
                  {effectiveContext.questionId && (
                    <button
                      type="button"
                      onClick={() => setIncludeQuestionImage((v) => !v)}
                      className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 transition ${
                        includeQuestionImage ? 'bg-sky-50 text-sky-700 font-bold' : 'hover:bg-slate-100 hover:text-slate-800'
                      }`}
                      title="引用当前题目的作答图片"
                    >
                      作答图
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleCaptureSafePageSnapshot}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 hover:bg-slate-100 hover:text-slate-800 transition"
                    title="主动附加当前页面结构化视图状态（不含密钥与隐私）"
                  >
                    <Camera className="h-3.5 w-3.5" /> 页面状态
                  </button>
                </div>

                <div className="inline-flex items-center gap-1 font-mono text-slate-400">
                  <Coins className="h-3 w-3 text-indigo-400" />
                  <span>本会话 {sessionTotalTokens.toLocaleString('zh-CN')} Tok</span>
                </div>
              </div>
            </div>
          )}
        </section>
      )}
    </>
  );
};
