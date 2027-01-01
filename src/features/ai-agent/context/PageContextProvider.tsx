import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { AiPageContext, ControlledUiAction, TeachingMode } from '../../../shared/types';
import { mergeCleanPageContextPatch, shallowEqualContext } from '../utils/pageContextBuilder';

export type QuestionContextResolver = (questionId: string) => Partial<AiPageContext> | null;

export interface OpenTeacherRequest {
  message?: string;
  quotedText?: string;
  teachingMode?: TeachingMode;
  includeQuestionImage?: boolean;
  autoSend?: boolean;
  lockContext?: boolean;
  /**
   * Explicit question ID (e.g. from clicking "问私人老师" or highlighting text inside `[data-qid]`).
   * Resolved through the active view's unified QuestionContextResolver so button clicks and
   * selection-ask ALWAYS produce the exact same complete, clean question context.
   */
  targetQuestionId?: string | null;
  /** True when user highlighted text outside any question card on a page */
  fromSelection?: boolean;
  pageContextOverride?: Partial<AiPageContext>;
  /** Synchronously computed authoritative context snapshot attached by openTeacher() */
  resolvedContext?: AiPageContext;
}

interface PageContextValue {
  pageContext: AiPageContext;
  contextLocked: boolean;
  setContextLocked: (locked: boolean) => void;
  lockedContext: AiPageContext | null;
  setLockedContext: (ctx: AiPageContext | null) => void;
  restoreContextLock: (locked: boolean, ctx: AiPageContext | null) => void;
  lockSwitchNotice: string | null;
  clearLockSwitchNotice: () => void;
  updatePageContext: (partial: Partial<AiPageContext>, options?: { replace?: boolean }) => void;
  registerQuestionContextResolver: (resolver: QuestionContextResolver | null) => void;
  teacherOpen: boolean;
  setTeacherOpen: (open: boolean) => void;
  pendingRequest: OpenTeacherRequest | null;
  consumePendingRequest: () => void;
  openTeacher: (req?: OpenTeacherRequest) => void;
  executeUiAction: (action: ControlledUiAction) => void;
  highlightNotice: { targetId: string; hint: string } | null;
  clearHighlightNotice: () => void;
}

const DEFAULT_CTX: AiPageContext = {
  pageId: 'command',
  pageTitle: '期末作战中心',
  contextVersion: 0,
};

const PageContext = createContext<PageContextValue | null>(null);

export const PageContextProvider: React.FC<{
  userId?: string | null;
  baseContext: Partial<AiPageContext>;
  onNavigateAction: (action: ControlledUiAction) => void;
  children: React.ReactNode;
}> = ({ userId, baseContext, onNavigateAction, children }) => {
  const [viewPatch, setViewPatch] = useState<Partial<AiPageContext>>({});
  const [contextLocked, setContextLockedState] = useState(false);
  const [lockedContext, setLockedContext] = useState<AiPageContext | null>(null);
  const [lockSwitchNotice, setLockSwitchNotice] = useState<string | null>(null);
  const [teacherOpen, setTeacherOpen] = useState(false);
  const [pendingRequest, setPendingRequest] = useState<OpenTeacherRequest | null>(null);
  const [highlightNotice, setHighlightNotice] = useState<{ targetId: string; hint: string } | null>(null);

  const highlightTimerRef = useRef<number | null>(null);
  const lockNoticeTimerRef = useRef<number | null>(null);
  const viewPatchRef = useRef<Partial<AiPageContext>>({});
  const questionResolverRef = useRef<QuestionContextResolver | null>(null);

  viewPatchRef.current = viewPatch;

  const showLockSwitchNotice = useCallback((text: string) => {
    if (lockNoticeTimerRef.current) {
      window.clearTimeout(lockNoticeTimerRef.current);
    }
    setLockSwitchNotice(text);
    lockNoticeTimerRef.current = window.setTimeout(() => {
      setLockSwitchNotice(null);
      lockNoticeTimerRef.current = null;
    }, 5000);
  }, []);

  const clearLockSwitchNotice = useCallback(() => {
    if (lockNoticeTimerRef.current) {
      window.clearTimeout(lockNoticeTimerRef.current);
      lockNoticeTimerRef.current = null;
    }
    setLockSwitchNotice(null);
  }, []);

  // Strictly reset ALL personal AI page-context & lock state whenever authenticated user changes
  useEffect(() => {
    if (highlightTimerRef.current) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    if (lockNoticeTimerRef.current) {
      window.clearTimeout(lockNoticeTimerRef.current);
      lockNoticeTimerRef.current = null;
    }
    viewPatchRef.current = {};
    questionResolverRef.current = null;
    setViewPatch({});
    setContextLockedState(false);
    setLockedContext(null);
    setLockSwitchNotice(null);
    setTeacherOpen(false);
    setPendingRequest(null);
    setHighlightNotice(null);
  }, [userId]);

  // Clear view-level context patch & resolver whenever top-level pageId or courseId changes
  useEffect(() => {
    viewPatchRef.current = {};
    questionResolverRef.current = null;
    setViewPatch({});
  }, [baseContext.pageId, baseContext.courseId]);

  const pageContext = useMemo<AiPageContext>(
    () => ({
      ...DEFAULT_CTX,
      ...baseContext,
      ...viewPatch,
    }),
    [baseContext, viewPatch]
  );

  const registerQuestionContextResolver = useCallback((resolver: QuestionContextResolver | null) => {
    questionResolverRef.current = resolver;
  }, []);

  const updatePageContext = useCallback((partial: Partial<AiPageContext>, options?: { replace?: boolean }) => {
    setViewPatch((prev) => {
      const next = mergeCleanPageContextPatch(prev, partial, options);
      if (shallowEqualContext(prev, next)) return prev;
      viewPatchRef.current = next;
      return next;
    });
  }, []);

  const setContextLocked = useCallback(
    (locked: boolean) => {
      clearLockSwitchNotice();
      setContextLockedState(locked);
      if (locked) {
        setLockedContext(pageContext);
      } else {
        setLockedContext(null);
      }
    },
    [pageContext, clearLockSwitchNotice]
  );

  const restoreContextLock = useCallback(
    (locked: boolean, ctx: AiPageContext | null) => {
      clearLockSwitchNotice();
      if (locked && ctx) {
        setContextLockedState(true);
        setLockedContext(ctx);
      } else {
        setContextLockedState(false);
        setLockedContext(null);
      }
    },
    [clearLockSwitchNotice]
  );

  const openTeacher = useCallback(
    (req?: OpenTeacherRequest) => {
      const currentPatch = viewPatchRef.current;
      let resolvedPatch: Partial<AiPageContext> | null = null;
      let shouldReplace = false;

      if (req?.targetQuestionId) {
        const fromViewResolver = questionResolverRef.current?.(req.targetQuestionId) || null;
        if (fromViewResolver) {
          resolvedPatch = {
            ...fromViewResolver,
            ...(req.pageContextOverride || {}),
            questionId: req.targetQuestionId,
          };
          shouldReplace = true;
        } else {
          // Fallback: still switch cleanly so previous question's draft/reason/chapter/index/reveal NEVER leak
          resolvedPatch = {
            ...(req.pageContextOverride || {}),
            questionId: req.targetQuestionId,
          };
        }
      } else if (req?.pageContextOverride) {
        resolvedPatch = req.pageContextOverride;
        shouldReplace = true;
      } else if (
        req?.fromSelection &&
        req.targetQuestionId === null &&
        !contextLocked &&
        (baseContext.pageId === 'mistakes' || baseContext.pageId === 'mock') &&
        currentPatch.questionId
      ) {
        // User highlighted text outside any specific question card on a multi-question page:
        // do NOT leak a previously clicked question into this page-level highlight.
        resolvedPatch = {
          pageId: baseContext.pageId,
          pageTitle: baseContext.pageTitle || currentPatch.pageTitle || '当前页面',
          courseId: baseContext.courseId ?? currentPatch.courseId ?? null,
          courseName: baseContext.courseName ?? currentPatch.courseName ?? null,
          ...(currentPatch.examStatus === 'in_progress'
            ? { examId: currentPatch.examId ?? null, examStatus: 'in_progress' }
            : {}),
          questionId: null,
          answerRevealed: false,
          currentAction: '划词提问（页面公共内容）',
        };
        shouldReplace = true;
      }

      let nextFullContext: AiPageContext = {
        ...DEFAULT_CTX,
        ...baseContext,
        ...currentPatch,
      };

      if (resolvedPatch) {
        const nextPatch = mergeCleanPageContextPatch(currentPatch, resolvedPatch, { replace: shouldReplace });
        viewPatchRef.current = nextPatch;
        setViewPatch(nextPatch);
        nextFullContext = {
          ...DEFAULT_CTX,
          ...baseContext,
          ...nextPatch,
        };
      }

      const explicitTargetQid = req?.targetQuestionId || req?.pageContextOverride?.questionId || null;
      const hasExplicitContextTarget = Boolean(resolvedPatch);

      if (req?.lockContext) {
        clearLockSwitchNotice();
        setContextLockedState(true);
        setLockedContext(nextFullContext);
      } else if (hasExplicitContextTarget) {
        // When user explicitly clicks "问私人老师" or highlights a specific question,
        // if an older lock was pointing to a DIFFERENT question/page, unlock cleanly and notify the user.
        if (contextLocked && lockedContext) {
          const prevLockedQid = lockedContext.questionId || null;
          if (explicitTargetQid && prevLockedQid && explicitTargetQid !== prevLockedQid) {
            setContextLockedState(false);
            setLockedContext(null);
            showLockSwitchNotice('已切换至当前选中题目，并自动解除上一题的上下文锁定');
          } else if (explicitTargetQid && !prevLockedQid) {
            setContextLockedState(false);
            setLockedContext(null);
            showLockSwitchNotice('已切换至当前选中题目，并自动解除原页面锁定');
          } else if (!explicitTargetQid) {
            setContextLockedState(false);
            setLockedContext(null);
          }
        }
      }

      const effectiveForRequest: AiPageContext =
        !hasExplicitContextTarget && !req?.lockContext && contextLocked && lockedContext
          ? lockedContext
          : nextFullContext;

      if (req) {
        setPendingRequest({
          ...req,
          resolvedContext: effectiveForRequest,
        });
      }
      setTeacherOpen(true);
    },
    [baseContext, contextLocked, lockedContext, clearLockSwitchNotice, showLockSwitchNotice]
  );

  const consumePendingRequest = useCallback(() => {
    setPendingRequest(null);
  }, []);

  const triggerHighlight = useCallback((targetId: string, hint: string) => {
    if (highlightTimerRef.current) {
      window.clearTimeout(highlightTimerRef.current);
    }
    setHighlightNotice({ targetId, hint });

    const attemptHighlight = (triesLeft: number) => {
      const el = document.querySelector(`[data-ai-target="${CSS.escape(targetId)}"]`) as HTMLElement | null;
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.add('ec-ai-highlight-pulse');
        highlightTimerRef.current = window.setTimeout(() => {
          el.classList.remove('ec-ai-highlight-pulse');
          setHighlightNotice(null);
        }, 4200);
      } else if (triesLeft > 0) {
        window.setTimeout(() => attemptHighlight(triesLeft - 1), 220);
      } else {
        highlightTimerRef.current = window.setTimeout(() => setHighlightNotice(null), 3500);
      }
    };
    window.setTimeout(() => attemptHighlight(8), 150);
  }, []);

  const executeUiAction = useCallback(
    (action: ControlledUiAction) => {
      onNavigateAction(action);
      if (action.type === 'highlight' && action.targetElementId) {
        triggerHighlight(action.targetElementId, action.hint || action.label);
      }
    },
    [onNavigateAction, triggerHighlight]
  );

  const clearHighlightNotice = useCallback(() => {
    setHighlightNotice(null);
  }, []);

  const value = useMemo<PageContextValue>(
    () => ({
      pageContext,
      contextLocked,
      setContextLocked,
      lockedContext,
      setLockedContext,
      restoreContextLock,
      lockSwitchNotice,
      clearLockSwitchNotice,
      updatePageContext,
      registerQuestionContextResolver,
      teacherOpen,
      setTeacherOpen,
      pendingRequest,
      consumePendingRequest,
      openTeacher,
      executeUiAction,
      highlightNotice,
      clearHighlightNotice,
    }),
    [
      pageContext,
      contextLocked,
      setContextLocked,
      lockedContext,
      restoreContextLock,
      lockSwitchNotice,
      clearLockSwitchNotice,
      updatePageContext,
      registerQuestionContextResolver,
      teacherOpen,
      pendingRequest,
      consumePendingRequest,
      openTeacher,
      executeUiAction,
      highlightNotice,
      clearHighlightNotice,
    ]
  );

  return <PageContext.Provider value={value}>{children}</PageContext.Provider>;
};

export function useAiPageContext(): PageContextValue {
  const ctx = useContext(PageContext);
  if (!ctx) {
    return {
      pageContext: DEFAULT_CTX,
      contextLocked: false,
      setContextLocked: () => {},
      lockedContext: null,
      setLockedContext: () => {},
      restoreContextLock: () => {},
      lockSwitchNotice: null,
      clearLockSwitchNotice: () => {},
      updatePageContext: () => {},
      registerQuestionContextResolver: () => {},
      teacherOpen: false,
      setTeacherOpen: () => {},
      pendingRequest: null,
      consumePendingRequest: () => {},
      openTeacher: () => {},
      executeUiAction: () => {},
      highlightNotice: null,
      clearHighlightNotice: () => {},
    };
  }
  return ctx;
}

/**
 * Lightweight hook any business view can call to publish its current structured state
 * (questionId, chapterId, knowledgePointId, examId, userAnswerDraft, answerRevealed, etc.)
 * to the Global AI Private Teacher without triggering any LLM calls.
 */
export function useRegisterAiPageContext(partial: Partial<AiPageContext> | null) {
  const { updatePageContext } = useAiPageContext();
  const serialized = partial ? JSON.stringify(partial) : '';
  useEffect(() => {
    if (!serialized) return;
    try {
      updatePageContext(JSON.parse(serialized) as Partial<AiPageContext>);
    } catch {
      // ignore
    }
  }, [serialized, updatePageContext]);
}

/**
 * Registers a unified per-question context builder for the active view.
 * Both explicit "问私人老师" clicks and GlobalSelectionPopover text selections
 * resolve question context through this exact same builder, eliminating drift and leakage.
 */
export function useRegisterQuestionContextResolver(resolver: QuestionContextResolver) {
  const { registerQuestionContextResolver } = useAiPageContext();
  const latestRef = useRef<QuestionContextResolver>(resolver);
  latestRef.current = resolver;

  useEffect(() => {
    registerQuestionContextResolver((qid) => latestRef.current(qid));
    return () => {
      registerQuestionContextResolver(null);
    };
  }, [registerQuestionContextResolver]);
}
