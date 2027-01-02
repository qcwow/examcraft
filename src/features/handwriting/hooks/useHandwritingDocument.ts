import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  HandwritingConflictInfo,
  HandwritingDocument,
  HandwritingPage,
  HandwritingSheetKind,
  HandwritingSyncStatus,
  PaperOrientation,
  PaperTemplateStyle,
} from '../../../../shared/contracts/index.ts';
import { handwritingApi } from '../api';
import {
  createBlankPage,
  createEmptyDocument,
  loadLocalHandwritingDoc,
  makeLocalId,
  saveLocalHandwritingDoc,
} from '../storage/handwritingStorage';
import {
  HandwritingSyncCoordinator,
  type HandwritingConflictResolutionStrategy,
} from '../utils/handwritingSyncCoordinator';

interface UseHandwritingDocumentOptions {
  userId: string;
  courseId: string;
  questionId: string | null;
  examId?: string | null;
  examItemId?: string | null;
  scopeKey: string;
  sheetKind: HandwritingSheetKind;
  defaultTemplate?: PaperTemplateStyle;
  defaultOrientation?: PaperOrientation;
  enabled?: boolean;
}

const MAX_UNDO_DEPTH = 40;
const LOCAL_SAVE_DEBOUNCE_MS = 200;
const SERVER_SYNC_DEBOUNCE_MS = 1200;

/** O(1) shallow page snapshot for undo/redo stacks (elements are immutable once committed). */
function shallowClonePage(page: HandwritingPage): HandwritingPage {
  return {
    ...page,
    strokes: [...page.strokes],
    shapes: [...page.shapes],
    texts: [...page.texts],
  };
}

export function useHandwritingDocument(opts: UseHandwritingDocumentOptions) {
  const {
    userId,
    courseId,
    questionId,
    examId = null,
    examItemId = null,
    scopeKey,
    sheetKind,
    defaultTemplate,
    defaultOrientation,
    enabled = true,
  } = opts;

  const makeBlankDoc = useCallback(
    () =>
      createEmptyDocument({
        scopeKey,
        courseId,
        questionId,
        examId,
        examItemId,
        sheetKind,
        template: defaultTemplate,
        orientation: defaultOrientation,
      }),
    [scopeKey, courseId, questionId, examId, examItemId, sheetKind, defaultTemplate, defaultOrientation]
  );

  const [doc, setDoc] = useState<HandwritingDocument>(makeBlankDoc);
  const [hydrated, setHydrated] = useState(false);
  const [syncStatus, setSyncStatus] = useState<HandwritingSyncStatus>('idle');
  const [syncError, setSyncError] = useState('');
  const [storageWarning, setStorageWarning] = useState('');
  const [conflictInfo, setConflictInfo] = useState<HandwritingConflictInfo | null>(null);
  const [editSeq, setEditSeq] = useState(0);
  const [savedSeq, setSavedSeq] = useState(0);

  // Per-page undo / redo stacks (each page maintains independent history!)
  const undoStacksRef = useRef<Map<string, HandwritingPage[]>>(new Map());
  const redoStacksRef = useRef<Map<string, HandwritingPage[]>>(new Map());
  const [, setHistoryTick] = useState(0);

  const coordinatorRef = useRef<HandwritingSyncCoordinator | null>(null);
  const docRef = useRef<HandwritingDocument>(doc);
  docRef.current = doc;
  const localSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = useCallback(() => {
    if (localSaveTimerRef.current) {
      clearTimeout(localSaveTimerRef.current);
      localSaveTimerRef.current = null;
    }
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
  }, []);

  // Hydrate strictly per userId + scopeKey via single-flight coordinator
  useEffect(() => {
    if (!enabled || !userId || !scopeKey) return;

    clearTimers();
    undoStacksRef.current.clear();
    redoStacksRef.current.clear();
    setHistoryTick((t) => t + 1);

    const blankDoc = makeBlankDoc();
    docRef.current = blankDoc;
    setDoc(blankDoc);
    setHydrated(false);
    setSyncStatus('idle');
    setSyncError('');
    setStorageWarning('');
    setConflictInfo(null);
    setEditSeq(0);
    setSavedSeq(0);

    const coord = new HandwritingSyncCoordinator({
      userId,
      scopeKey,
      initialDoc: blankDoc,
      adapter: {
        getDoc: (sk) => handwritingApi.getDoc(sk),
        saveDoc: (d, expectedVersion, force, options) =>
          handwritingApi.saveDoc(d, expectedVersion, force, options),
        loadLocal: (uid, sk) => loadLocalHandwritingDoc(uid, sk),
        saveLocal: (uid, d, dirty, meta) => saveLocalHandwritingDoc(uid, d, dirty, meta),
      },
    });
    coordinatorRef.current = coord;

    const unsub = coord.subscribe((snap) => {
      if (coordinatorRef.current !== coord) return;
      docRef.current = snap.doc;
      setDoc(snap.doc);
      setHydrated(snap.hydrated);
      setSyncStatus(snap.syncStatus);
      setSyncError(snap.syncError);
      setStorageWarning(snap.storageWarning);
      setConflictInfo(snap.conflictInfo);
      setEditSeq(snap.editSeq);
      setSavedSeq(snap.savedSeq);
    });

    void coord.hydrate();

    return () => {
      clearTimers();
      unsub();
      if (coordinatorRef.current === coord) {
        coordinatorRef.current = null;
      }
      // Flush any unsaved strokes of the outgoing scope cleanly via its own serialized coordinator,
      // then dispose UI listeners so late responses never leak into the next question or account!
      const snap = coord.getSnapshot();
      coord.dispose();
      if (snap.isDirty) {
        void coord.flush().catch(() => {});
      }
    };
  }, [enabled, userId, scopeKey, makeBlankDoc, clearTimers]);

  const flushNow = useCallback(async (): Promise<HandwritingDocument> => {
    clearTimers();
    const coord = coordinatorRef.current;
    if (!coord) return docRef.current;
    return coord.flush();
  }, [clearTimers]);

  const retrySync = useCallback(() => {
    clearTimers();
    const coord = coordinatorRef.current;
    if (!coord) return;
    void coord.syncNow();
  }, [clearTimers]);

  const resolveConflict = useCallback(async (strategy: HandwritingConflictResolutionStrategy) => {
    clearTimers();
    const coord = coordinatorRef.current;
    if (!coord) return { ok: false, doc: docRef.current };
    const result = await coord.resolveConflict(strategy);
    if (strategy === 'use_server' || strategy === 'save_conflict_copy') {
      // Clear stale page undo stacks after adopting canonical server strokes
      undoStacksRef.current.clear();
      redoStacksRef.current.clear();
      setHistoryTick((t) => t + 1);
    }
    return result;
  }, [clearTimers]);

  // Save when page goes to background / tab hides / online reconnects
  useEffect(() => {
    if (!enabled) return;
    const onHide = () => {
      const coord = coordinatorRef.current;
      if (coord && coord.getSnapshot().isDirty) {
        void coord.persistLocalNow();
        void coord.flush();
      }
    };
    const onOnline = () => {
      const coord = coordinatorRef.current;
      if (coord && coord.getSnapshot().isDirty && !coord.getSnapshot().conflictInfo) {
        void coord.syncNow();
      }
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onHide);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('online', onOnline);
    };
  }, [enabled]);

  const schedulePersistence = useCallback(
    (nextDoc: HandwritingDocument) => {
      const coord = coordinatorRef.current;
      if (!coord) {
        docRef.current = nextDoc;
        setDoc(nextDoc);
        return;
      }

      coord.recordLocalEdit(nextDoc);

      if (localSaveTimerRef.current) clearTimeout(localSaveTimerRef.current);
      localSaveTimerRef.current = setTimeout(() => {
        localSaveTimerRef.current = null;
        if (coordinatorRef.current === coord) {
          void coord.persistLocalNow();
        }
      }, LOCAL_SAVE_DEBOUNCE_MS);

      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
      syncTimerRef.current = setTimeout(() => {
        syncTimerRef.current = null;
        if (coordinatorRef.current === coord && !coord.getSnapshot().conflictInfo) {
          void coord.syncNow();
        }
      }, SERVER_SYNC_DEBOUNCE_MS);
    },
    []
  );

  const activePage =
    doc.pages.find((p) => p.id === doc.activePageId) || doc.pages[0] || createBlankPage({ order: 0 });

  const mutateActivePage = useCallback(
    (mutator: (page: HandwritingPage) => HandwritingPage, recordUndo = true) => {
      const curDoc = docRef.current;
      const idx = curDoc.pages.findIndex((p) => p.id === curDoc.activePageId);
      const targetIdx = idx >= 0 ? idx : 0;
      const oldPage = curDoc.pages[targetIdx];
      if (!oldPage) return;

      if (recordUndo) {
        const stack = undoStacksRef.current.get(oldPage.id) || [];
        stack.push(shallowClonePage(oldPage));
        if (stack.length > MAX_UNDO_DEPTH) stack.shift();
        undoStacksRef.current.set(oldPage.id, stack);
        redoStacksRef.current.set(oldPage.id, []);
        setHistoryTick((t) => t + 1);
      }

      const updatedPage: HandwritingPage = {
        ...mutator(oldPage),
        updatedAt: new Date().toISOString(),
      };
      const nextPages = curDoc.pages.map((p, i) => (i === targetIdx ? updatedPage : p));
      schedulePersistence({
        ...curDoc,
        pages: nextPages,
        updatedAt: updatedPage.updatedAt,
      });
    },
    [schedulePersistence]
  );

  const undo = useCallback(() => {
    const curDoc = docRef.current;
    const pid = curDoc.activePageId;
    const stack = undoStacksRef.current.get(pid);
    if (!stack || stack.length === 0) return;
    const prevPage = stack.pop()!;
    const curPage = curDoc.pages.find((p) => p.id === pid);
    if (curPage) {
      const redoStack = redoStacksRef.current.get(pid) || [];
      redoStack.push(shallowClonePage(curPage));
      redoStacksRef.current.set(pid, redoStack);
    }
    setHistoryTick((t) => t + 1);
    const nextPages = curDoc.pages.map((p) => (p.id === pid ? prevPage : p));
    schedulePersistence({ ...curDoc, pages: nextPages, updatedAt: new Date().toISOString() });
  }, [schedulePersistence]);

  const redo = useCallback(() => {
    const curDoc = docRef.current;
    const pid = curDoc.activePageId;
    const rStack = redoStacksRef.current.get(pid);
    if (!rStack || rStack.length === 0) return;
    const nextPage = rStack.pop()!;
    const curPage = curDoc.pages.find((p) => p.id === pid);
    if (curPage) {
      const uStack = undoStacksRef.current.get(pid) || [];
      uStack.push(shallowClonePage(curPage));
      undoStacksRef.current.set(pid, uStack);
    }
    setHistoryTick((t) => t + 1);
    const nextPages = curDoc.pages.map((p) => (p.id === pid ? nextPage : p));
    schedulePersistence({ ...curDoc, pages: nextPages, updatedAt: new Date().toISOString() });
  }, [schedulePersistence]);

  const clearActivePage = useCallback(() => {
    mutateActivePage((p) => ({ ...p, strokes: [], shapes: [], texts: [] }), true);
  }, [mutateActivePage]);

  const selectPage = useCallback((pageId: string) => {
    const coord = coordinatorRef.current;
    if (coord) {
      coord.selectActivePage(pageId);
      return;
    }
    const curDoc = docRef.current;
    if (!curDoc.pages.some((p) => p.id === pageId)) return;
    const next = { ...curDoc, activePageId: pageId };
    docRef.current = next;
    setDoc(next);
  }, []);

  const addPage = useCallback(
    (options?: {
      label?: string;
      subQuestionId?: string | null;
      template?: PaperTemplateStyle;
      orientation?: PaperOrientation;
      backgroundImageUrl?: string | null;
      backgroundMediaId?: string | null;
      cloneFromPage?: HandwritingPage;
    }) => {
      const curDoc = docRef.current;
      const nextOrder = curDoc.pages.length;
      const base = options?.cloneFromPage
        ? {
            ...structuredClone(options.cloneFromPage),
            id: makeLocalId('pg'),
            order: nextOrder,
            label: options.label || `${options.cloneFromPage.label || `第 ${nextOrder} 页`} (副本)`,
            updatedAt: new Date().toISOString(),
          }
        : createBlankPage({
            order: nextOrder,
            label: options?.label || `${curDoc.sheetKind === 'scratchpad' ? '草稿' : '答题纸'}第 ${nextOrder + 1} 页`,
            subQuestionId: options?.subQuestionId ?? null,
            template: options?.template || activePage.template,
            orientation: options?.orientation || activePage.orientation,
            backgroundImageUrl: options?.backgroundImageUrl ?? null,
            backgroundMediaId: options?.backgroundMediaId ?? null,
          });
      schedulePersistence({
        ...curDoc,
        pages: [...curDoc.pages, base],
        activePageId: base.id,
        updatedAt: base.updatedAt,
      });
      return base;
    },
    [activePage.orientation, activePage.template, schedulePersistence]
  );

  const deletePage = useCallback(
    (pageId: string) => {
      const curDoc = docRef.current;
      if (curDoc.pages.length <= 1) {
        clearActivePage();
        return;
      }
      const remaining = curDoc.pages
        .filter((p) => p.id !== pageId)
        .map((p, i) => ({ ...p, order: i }));
      const nextActive = curDoc.activePageId === pageId ? remaining[0].id : curDoc.activePageId;
      schedulePersistence({
        ...curDoc,
        pages: remaining,
        activePageId: nextActive,
        updatedAt: new Date().toISOString(),
      });
    },
    [clearActivePage, schedulePersistence]
  );

  const movePage = useCallback(
    (pageId: string, dir: -1 | 1) => {
      const curDoc = docRef.current;
      const idx = curDoc.pages.findIndex((p) => p.id === pageId);
      const target = idx + dir;
      if (idx < 0 || target < 0 || target >= curDoc.pages.length) return;
      const copy = [...curDoc.pages];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      const reindexed = copy.map((p, i) => ({ ...p, order: i }));
      schedulePersistence({ ...curDoc, pages: reindexed, updatedAt: new Date().toISOString() });
    },
    [schedulePersistence]
  );

  const appendElementsToPage = useCallback(
    (
      pageId: string,
      payload: {
        strokes?: HandwritingPage['strokes'];
        shapes?: HandwritingPage['shapes'];
        texts?: HandwritingPage['texts'];
      }
    ) => {
      const curDoc = docRef.current;
      const targetPage = curDoc.pages.find((p) => p.id === pageId) || curDoc.pages[0];
      if (!targetPage) return;
      const stack = undoStacksRef.current.get(targetPage.id) || [];
      stack.push(structuredClone(targetPage));
      undoStacksRef.current.set(targetPage.id, stack);
      setHistoryTick((t) => t + 1);

      const now = new Date().toISOString();
      const updated: HandwritingPage = {
        ...targetPage,
        strokes: [
          ...targetPage.strokes,
          ...(payload.strokes || []).map((s) => ({ ...structuredClone(s), id: makeLocalId('st') })),
        ],
        shapes: [
          ...targetPage.shapes,
          ...(payload.shapes || []).map((s) => ({ ...structuredClone(s), id: makeLocalId('sh') })),
        ],
        texts: [
          ...targetPage.texts,
          ...(payload.texts || []).map((t) => ({ ...structuredClone(t), id: makeLocalId('tx') })),
        ],
        updatedAt: now,
      };
      schedulePersistence({
        ...curDoc,
        pages: curDoc.pages.map((p) => (p.id === targetPage.id ? updated : p)),
        updatedAt: now,
      });
    },
    [schedulePersistence]
  );

  const canUndo = (undoStacksRef.current.get(activePage.id)?.length || 0) > 0;
  const canRedo = (redoStacksRef.current.get(activePage.id)?.length || 0) > 0;

  return {
    doc,
    activePage,
    hydrated,
    syncStatus,
    syncError,
    storageWarning,
    conflictInfo,
    editSeq,
    savedSeq,
    isDirty: editSeq > savedSeq,
    canUndo,
    canRedo,
    mutateActivePage,
    undo,
    redo,
    clearActivePage,
    selectPage,
    addPage,
    deletePage,
    movePage,
    appendElementsToPage,
    flushNow,
    retrySync,
    resolveConflict,
  };
}
