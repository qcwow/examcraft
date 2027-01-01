import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { AiPageContext, ControlledUiAction, TeachingMode } from '../../../shared/types';

export interface OpenTeacherRequest {
  message?: string;
  quotedText?: string;
  teachingMode?: TeachingMode;
  includeQuestionImage?: boolean;
  autoSend?: boolean;
  lockContext?: boolean;
  pageContextOverride?: Partial<AiPageContext>;
}

interface PageContextValue {
  pageContext: AiPageContext;
  contextLocked: boolean;
  setContextLocked: (locked: boolean) => void;
  lockedContext: AiPageContext | null;
  setLockedContext: (ctx: AiPageContext | null) => void;
  restoreContextLock: (locked: boolean, ctx: AiPageContext | null) => void;
  updatePageContext: (partial: Partial<AiPageContext>) => void;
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
  const [teacherOpen, setTeacherOpen] = useState(false);
  const [pendingRequest, setPendingRequest] = useState<OpenTeacherRequest | null>(null);
  const [highlightNotice, setHighlightNotice] = useState<{ targetId: string; hint: string } | null>(null);
  const highlightTimerRef = useRef<number | null>(null);

  // Strictly reset ALL personal AI page-context & lock state whenever authenticated user changes
  useEffect(() => {
    if (highlightTimerRef.current) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    setViewPatch({});
    setContextLockedState(false);
    setLockedContext(null);
    setTeacherOpen(false);
    setPendingRequest(null);
    setHighlightNotice(null);
  }, [userId]);

  // Clear view-level context patch whenever top-level pageId or courseId changes
  useEffect(() => {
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

  const updatePageContext = useCallback((partial: Partial<AiPageContext>) => {
    setViewPatch((prev) => {
      const next = { ...prev, ...partial };
      // Shallow equality check to avoid unnecessary re-renders
      const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
      let changed = false;
      for (const k of keys) {
        if ((prev as Record<string, unknown>)[k] !== (next as Record<string, unknown>)[k]) {
          changed = true;
          break;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const setContextLocked = useCallback(
    (locked: boolean) => {
      setContextLockedState(locked);
      if (locked) {
        setLockedContext(pageContext);
      } else {
        setLockedContext(null);
      }
    },
    [pageContext]
  );

  const restoreContextLock = useCallback((locked: boolean, ctx: AiPageContext | null) => {
    if (locked && ctx) {
      setContextLockedState(true);
      setLockedContext(ctx);
    } else {
      setContextLockedState(false);
      setLockedContext(null);
    }
  }, []);

  const openTeacher = useCallback(
    (req?: OpenTeacherRequest) => {
      if (req?.pageContextOverride) {
        updatePageContext(req.pageContextOverride);
        // When user explicitly opens the teacher from a specific question/page action,
        // ensure an older locked context does not shadow the newly requested question context!
        if (!req.lockContext) {
          setContextLockedState(false);
          setLockedContext(null);
        }
      }
      if (req?.lockContext) {
        setContextLockedState(true);
        setLockedContext({ ...pageContext, ...(req.pageContextOverride || {}) });
      }
      if (req) {
        setPendingRequest({ ...req });
      }
      setTeacherOpen(true);
    },
    [pageContext, updatePageContext]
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
      updatePageContext,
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
      updatePageContext,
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
      updatePageContext: () => {},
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
