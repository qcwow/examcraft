import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  HandwritingDocument,
  HandwritingPage,
  PaperOrientation,
  PaperTemplateStyle,
  PersonalNoteBlock,
  PersonalNoteConflictInfo,
  PersonalNoteDetail,
} from '../../../../shared/contracts/index.ts';
import { createBlankPage, makeLocalId } from '../../handwriting/storage/handwritingStorage';
import { personalNotesApi } from '../api';
import {
  loadCachedPersonalNote,
  saveCachedPersonalNote,
} from '../storage/personalNoteStorage';
import { renderFirstNonBlankNoteThumbnail } from '../utils/noteExporter';
import { emitPersonalNoteChanged, subscribePersonalNoteChanges } from '../utils/noteSyncBus';
import {
  PersonalNoteSyncCoordinator,
  type PersonalNoteConflictResolutionStrategy,
  type PersonalNoteCoordinatorSyncStatus,
} from '../utils/personalNoteSyncCoordinator';

export type PersonalNoteSyncStatus = PersonalNoteCoordinatorSyncStatus;

const LOCAL_SAVE_DEBOUNCE_MS = 200;
const SERVER_SYNC_DEBOUNCE_MS = 1100;
const MAX_UNDO_DEPTH = 40;

function shallowClonePage(page: HandwritingPage): HandwritingPage {
  return {
    ...page,
    strokes: [...page.strokes],
    shapes: [...page.shapes],
    texts: [...page.texts],
  };
}

function ensureHandwritingDoc(note: PersonalNoteDetail, defaultTemplate: PaperTemplateStyle = 'grid'): HandwritingDocument {
  if (note.handwritingDoc && note.handwritingDoc.pages.length > 0) {
    return note.handwritingDoc;
  }
  const page = createBlankPage({ order: 0, label: '第 1 页', template: defaultTemplate, orientation: 'portrait' });
  return {
    scopeKey: `note:${note.id}`,
    courseId: note.courseId || '',
    questionId: note.targetType === 'question' ? note.targetId : null,
    examId: null,
    examItemId: null,
    sheetKind: 'note',
    version: 1,
    activePageId: page.id,
    pages: [page],
    updatedAt: page.updatedAt,
  };
}

export interface UsePersonalNoteEditorOptions {
  userId: string;
  /** Either pass an explicit `noteId` OR a canonical target `{ targetType, targetId, courseId, title }` */
  noteId?: string | null;
  target?: {
    targetType: 'question' | 'chapter' | 'kp';
    targetId: string;
    courseId?: string | null;
    title?: string;
    ensureHandwritingPage?: boolean;
  } | null;
  enabled?: boolean;
  /** Optional explicit page index to jump to upon load (e.g., when clicking page 2 in sidebar preview) */
  initialPageIndex?: number | null;
  /** Optional flag to immediately add a fresh blank page once loaded */
  appendBlankPageOnLoad?: boolean;
  onSaved?: (note: PersonalNoteDetail) => void;
}

export function usePersonalNoteEditor(opts: UsePersonalNoteEditorOptions) {
  const {
    userId,
    noteId = null,
    target = null,
    enabled = true,
    initialPageIndex = null,
    appendBlankPageOnLoad = false,
    onSaved,
  } = opts;

  const [note, setNote] = useState<PersonalNoteDetail | null>(null);
  const [syncStatus, setSyncStatus] = useState<PersonalNoteSyncStatus>('idle');
  const [syncError, setSyncError] = useState('');
  const [storageWarning, setStorageWarning] = useState('');
  const [conflictInfo, setConflictInfo] = useState<PersonalNoteConflictInfo | null>(null);
  const [editSeq, setEditSeq] = useState(0);
  const [savedSeq, setSavedSeq] = useState(0);

  const coordinatorRef = useRef<PersonalNoteSyncCoordinator | null>(null);
  const noteRef = useRef<PersonalNoteDetail | null>(null);
  noteRef.current = note;
  const localTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const targetRef = useRef(target);
  targetRef.current = target;
  const initialPageIdxRef = useRef(initialPageIndex);
  initialPageIdxRef.current = initialPageIndex;
  const appendBlankPageRef = useRef(appendBlankPageOnLoad);
  appendBlankPageRef.current = appendBlankPageOnLoad;

  // Per-page undo / redo stacks for handwriting + block undo
  const undoStacksRef = useRef<Map<string, HandwritingPage[]>>(new Map());
  const redoStacksRef = useRef<Map<string, HandwritingPage[]>>(new Map());
  const blockUndoRef = useRef<PersonalNoteBlock[][]>([]);
  const [, setHistoryTick] = useState(0);

  const loadKey = noteId
    ? `id:${noteId}`
    : target
      ? `target:${target.targetType}:${target.targetId}`
      : '';

  const clearTimers = useCallback(() => {
    if (localTimerRef.current) {
      clearTimeout(localTimerRef.current);
      localTimerRef.current = null;
    }
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
  }, []);

  // Hydrate note whenever userId, noteId, or target changes via single-flight coordinator
  useEffect(() => {
    if (!enabled || !userId || !loadKey) return;
    clearTimers();
    undoStacksRef.current.clear();
    redoStacksRef.current.clear();
    blockUndoRef.current = [];
    setHistoryTick((t) => t + 1);
    setConflictInfo(null);
    setSyncError('');
    setStorageWarning('');
    setEditSeq(0);
    setSavedSeq(0);

    const fetchLatest = async (): Promise<PersonalNoteDetail | null> => {
      if (noteId) {
        const res = await personalNotesApi.get(noteId);
        return res.note;
      }
      const t = targetRef.current;
      if (!t) return null;
      const res = await personalNotesApi.getByTarget({
        targetType: t.targetType,
        targetId: t.targetId,
        courseId: t.courseId,
        title: t.title,
        ensureHandwritingPage: t.ensureHandwritingPage ?? true,
      });
      return res.note;
    };

    const coord = new PersonalNoteSyncCoordinator({
      userId,
      adapter: {
        fetchNote: fetchLatest,
        saveNote: (targetNote, options) => {
          const thumb = renderFirstNonBlankNoteThumbnail(targetNote.handwritingDoc) ?? targetNote.thumbnailDataUrl;
          const activeIdx = targetNote.handwritingDoc
            ? Math.max(
                0,
                targetNote.handwritingDoc.pages.findIndex((p) => p.id === targetNote.handwritingDoc!.activePageId)
              )
            : targetNote.lastPageIndex;
          return personalNotesApi.save(targetNote.id, {
            title: targetNote.title,
            courseId: targetNote.courseId,
            chapterId: targetNote.chapterId,
            kpIds: targetNote.kpIds,
            contentBlocks: targetNote.contentBlocks,
            handwritingDoc: targetNote.handwritingDoc,
            thumbnailDataUrl: thumb,
            lastPageIndex: activeIdx,
            isStarred: targetNote.isStarred,
            isExamFocus: targetNote.isExamFocus,
            expectedRevision: options.expectedRevision,
            force: options.force,
            createConflictCopy: options.createConflictCopy,
          });
        },
        loadLocal: (uid, id) => loadCachedPersonalNote(uid, id),
        saveLocal: (uid, n, dirty, meta) => saveCachedPersonalNote(uid, n, dirty, meta),
        onServerSaved: (savedNote) => {
          emitPersonalNoteChanged({ userId, note: savedNote, reason: 'save' });
          onSavedRef.current?.(savedNote);
        },
      },
    });
    coordinatorRef.current = coord;

    const unsub = coord.subscribe((snap) => {
      if (coordinatorRef.current !== coord) return;
      noteRef.current = snap.note;
      setNote(snap.note);
      setSyncStatus(snap.syncStatus);
      setSyncError(snap.syncError);
      setStorageWarning(snap.storageWarning);
      setConflictInfo(snap.conflictInfo);
      setEditSeq(snap.editSeq);
      setSavedSeq(snap.savedSeq);
    });

    void coord.hydrate({
      fallbackNoteId: noteId,
      transformLoaded: (loadedNote) => {
        if (appendBlankPageRef.current) {
          const baseDoc = ensureHandwritingDoc(loadedNote);
          const lastPg = baseDoc.pages[baseDoc.pages.length - 1];
          const newPg = createBlankPage({
            order: baseDoc.pages.length,
            label: `第 ${baseDoc.pages.length + 1} 页`,
            template: lastPg?.template || 'grid',
            orientation: lastPg?.orientation || 'portrait',
          });
          return {
            markDirty: true,
            note: {
              ...loadedNote,
              handwritingDoc: {
                ...baseDoc,
                pages: [...baseDoc.pages, newPg],
                activePageId: newPg.id,
                updatedAt: newPg.updatedAt,
              },
              contentBlocks: [
                ...loadedNote.contentBlocks,
                { id: makeLocalId('blk'), type: 'handwriting', pageId: newPg.id },
              ],
              pageCount: baseDoc.pages.length + 1,
              lastPageIndex: baseDoc.pages.length,
            },
          };
        }

        if (loadedNote.handwritingDoc && loadedNote.handwritingDoc.pages.length > 0) {
          const desiredIdx =
            typeof initialPageIdxRef.current === 'number' && Number.isFinite(initialPageIdxRef.current)
              ? initialPageIdxRef.current
              : loadedNote.lastPageIndex || 0;
          const safeIdx = Math.max(0, Math.min(loadedNote.handwritingDoc.pages.length - 1, desiredIdx));
          return {
            markDirty: false,
            note: {
              ...loadedNote,
              handwritingDoc: {
                ...loadedNote.handwritingDoc,
                activePageId: loadedNote.handwritingDoc.pages[safeIdx].id,
              },
            },
          };
        }

        return { markDirty: false, note: loadedNote };
      },
    });

    return () => {
      clearTimers();
      unsub();
      if (coordinatorRef.current === coord) {
        coordinatorRef.current = null;
      }
      const snap = coord.getSnapshot();
      coord.dispose();
      if (snap.isDirty && snap.note) {
        void coord.flush().catch(() => {});
      }
    };
  }, [enabled, userId, loadKey, noteId, clearTimers]);

  // Listen to cross-surface updates (Global AI `save_personal_note`, Scratchpad Transfer, QuestionNotePanel edits!)
  useEffect(() => {
    if (!enabled || !userId) return;
    return subscribePersonalNoteChanges((ev) => {
      if (ev.userId !== userId || ev.deleted) return;
      const coord = coordinatorRef.current;
      const cur = noteRef.current;
      if (!coord || !cur) return;

      const matchesById = Boolean(ev.noteId && ev.noteId === cur.id) || Boolean(ev.note && ev.note.id === cur.id);
      const matchesByTarget = Boolean(
        cur.targetType !== 'standalone' &&
          cur.targetId &&
          ev.targetType === cur.targetType &&
          ev.targetId === cur.targetId
      );
      if (!matchesById && !matchesByTarget) return;

      if (ev.note) {
        void coord.applyExternalServerUpdate(ev.note);
      } else {
        // e.g. Global AI appended via /api/bookmarks and emitted without full PersonalNoteDetail payload -> fetch latest and 3-way merge!
        void personalNotesApi
          .get(cur.id)
          .then((res) => {
            if (coordinatorRef.current === coord && res.note) {
              return coord.applyExternalServerUpdate(res.note);
            }
            return undefined;
          })
          .catch(() => {});
      }
    });
  }, [enabled, userId]);

  const flushNow = useCallback(async (): Promise<PersonalNoteDetail | null> => {
    clearTimers();
    const coord = coordinatorRef.current;
    if (!coord) return noteRef.current;
    return coord.flush();
  }, [clearTimers]);

  const retrySync = useCallback(() => {
    clearTimers();
    const coord = coordinatorRef.current;
    if (!coord) return;
    void coord.syncNow();
  }, [clearTimers]);

  // Auto-flush on tab hide & auto-retry when coming back online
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

  const scheduleSave = useCallback((nextNote: PersonalNoteDetail) => {
    const coord = coordinatorRef.current;
    if (!coord) {
      noteRef.current = nextNote;
      setNote(nextNote);
      return;
    }

    coord.recordLocalEdit(nextNote);

    if (localTimerRef.current) clearTimeout(localTimerRef.current);
    localTimerRef.current = setTimeout(() => {
      localTimerRef.current = null;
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
  }, []);

  // Active handwriting document & page
  const hwDoc: HandwritingDocument | null = note ? ensureHandwritingDoc(note) : null;
  const activePage: HandwritingPage | null = hwDoc
    ? hwDoc.pages.find((p) => p.id === hwDoc.activePageId) || hwDoc.pages[0]
    : null;

  const mutateActivePage = useCallback(
    (mutator: (page: HandwritingPage) => HandwritingPage, recordUndo = true) => {
      const cur = noteRef.current;
      if (!cur) return;
      const doc = ensureHandwritingDoc(cur);
      const idx = Math.max(0, doc.pages.findIndex((p) => p.id === doc.activePageId));
      const oldPage = doc.pages[idx];
      if (!oldPage) return;

      if (recordUndo) {
        const stack = undoStacksRef.current.get(oldPage.id) || [];
        stack.push(shallowClonePage(oldPage));
        if (stack.length > MAX_UNDO_DEPTH) stack.shift();
        undoStacksRef.current.set(oldPage.id, stack);
        redoStacksRef.current.set(oldPage.id, []);
        setHistoryTick((t) => t + 1);
      }

      const now = new Date().toISOString();
      const updatedPage: HandwritingPage = { ...mutator(oldPage), updatedAt: now };
      const nextPages = doc.pages.map((p, i) => (i === idx ? updatedPage : p));
      const hasHwBlock = cur.contentBlocks.some((b) => b.type === 'handwriting' && b.pageId === updatedPage.id);
      const nextBlocks = hasHwBlock
        ? cur.contentBlocks
        : [...cur.contentBlocks, { id: makeLocalId('blk'), type: 'handwriting' as const, pageId: updatedPage.id }];

      scheduleSave({
        ...cur,
        contentBlocks: nextBlocks,
        handwritingDoc: { ...doc, pages: nextPages, updatedAt: now },
        pageCount: nextPages.length,
        lastPageIndex: idx,
        updatedAt: now,
      });
    },
    [scheduleSave]
  );

  const undo = useCallback(() => {
    const cur = noteRef.current;
    if (!cur?.handwritingDoc) return;
    const pid = cur.handwritingDoc.activePageId;
    const stack = undoStacksRef.current.get(pid);
    if (!stack || stack.length === 0) return;
    const prevPage = stack.pop()!;
    const curPage = cur.handwritingDoc.pages.find((p) => p.id === pid);
    if (curPage) {
      const rStack = redoStacksRef.current.get(pid) || [];
      rStack.push(shallowClonePage(curPage));
      redoStacksRef.current.set(pid, rStack);
    }
    setHistoryTick((t) => t + 1);
    const now = new Date().toISOString();
    scheduleSave({
      ...cur,
      handwritingDoc: {
        ...cur.handwritingDoc,
        pages: cur.handwritingDoc.pages.map((p) => (p.id === pid ? prevPage : p)),
        updatedAt: now,
      },
      updatedAt: now,
    });
  }, [scheduleSave]);

  const redo = useCallback(() => {
    const cur = noteRef.current;
    if (!cur?.handwritingDoc) return;
    const pid = cur.handwritingDoc.activePageId;
    const rStack = redoStacksRef.current.get(pid);
    if (!rStack || rStack.length === 0) return;
    const nextPage = rStack.pop()!;
    const curPage = cur.handwritingDoc.pages.find((p) => p.id === pid);
    if (curPage) {
      const uStack = undoStacksRef.current.get(pid) || [];
      uStack.push(shallowClonePage(curPage));
      undoStacksRef.current.set(pid, uStack);
    }
    setHistoryTick((t) => t + 1);
    const now = new Date().toISOString();
    scheduleSave({
      ...cur,
      handwritingDoc: {
        ...cur.handwritingDoc,
        pages: cur.handwritingDoc.pages.map((p) => (p.id === pid ? nextPage : p)),
        updatedAt: now,
      },
      updatedAt: now,
    });
  }, [scheduleSave]);

  const clearActivePage = useCallback(() => {
    mutateActivePage((p) => ({ ...p, strokes: [], shapes: [], texts: [] }), true);
  }, [mutateActivePage]);

  const selectPage = useCallback((pageId: string) => {
    const coord = coordinatorRef.current;
    if (coord) {
      coord.selectActivePage(pageId);
      return;
    }
    const cur = noteRef.current;
    if (!cur) return;
    const doc = ensureHandwritingDoc(cur);
    const idx = doc.pages.findIndex((p) => p.id === pageId);
    if (idx < 0) return;
    const nextNote: PersonalNoteDetail = {
      ...cur,
      handwritingDoc: { ...doc, activePageId: pageId },
      lastPageIndex: idx,
    };
    noteRef.current = nextNote;
    setNote(nextNote);
  }, []);

  const addPage = useCallback(
    (options?: {
      insertAfterPageId?: string;
      cloneFromPage?: HandwritingPage;
      template?: PaperTemplateStyle;
      orientation?: PaperOrientation;
      label?: string;
    }) => {
      const cur = noteRef.current;
      if (!cur) return null;
      const doc = ensureHandwritingDoc(cur);
      const curActive = doc.pages.find((p) => p.id === doc.activePageId) || doc.pages[0];
      const now = new Date().toISOString();

      const newPage: HandwritingPage = options?.cloneFromPage
        ? {
            ...structuredClone(options.cloneFromPage),
            id: makeLocalId('pg'),
            label: options.label || `第 ${doc.pages.length + 1} 页`,
            updatedAt: now,
          }
        : createBlankPage({
            order: doc.pages.length,
            label: options?.label || `第 ${doc.pages.length + 1} 页`,
            template: options?.template || curActive?.template || 'grid',
            orientation: options?.orientation || curActive?.orientation || 'portrait',
          });

      const pagesCopy = [...doc.pages];
      if (options?.insertAfterPageId) {
        const at = pagesCopy.findIndex((p) => p.id === options.insertAfterPageId);
        pagesCopy.splice(at >= 0 ? at + 1 : pagesCopy.length, 0, newPage);
      } else {
        pagesCopy.push(newPage);
      }
      const reindexed = pagesCopy.map((p, i) => ({ ...p, order: i }));
      const newIdx = reindexed.findIndex((p) => p.id === newPage.id);

      const nextBlocks: PersonalNoteBlock[] = [
        ...cur.contentBlocks,
        { id: makeLocalId('blk'), type: 'handwriting', pageId: newPage.id },
      ];

      scheduleSave({
        ...cur,
        contentBlocks: nextBlocks,
        handwritingDoc: { ...doc, pages: reindexed, activePageId: newPage.id, updatedAt: now },
        pageCount: reindexed.length,
        lastPageIndex: Math.max(0, newIdx),
        updatedAt: now,
      });
      return newPage;
    },
    [scheduleSave]
  );

  const deletePage = useCallback(
    (pageId: string) => {
      const cur = noteRef.current;
      if (!cur?.handwritingDoc) return;
      if (cur.handwritingDoc.pages.length <= 1) {
        clearActivePage();
        return;
      }
      const remaining = cur.handwritingDoc.pages
        .filter((p) => p.id !== pageId)
        .map((p, i) => ({ ...p, order: i }));
      const nextActive =
        cur.handwritingDoc.activePageId === pageId ? remaining[0].id : cur.handwritingDoc.activePageId;
      const now = new Date().toISOString();
      scheduleSave({
        ...cur,
        contentBlocks: cur.contentBlocks.filter((b) => !(b.type === 'handwriting' && b.pageId === pageId)),
        handwritingDoc: { ...cur.handwritingDoc, pages: remaining, activePageId: nextActive, updatedAt: now },
        pageCount: remaining.length,
        lastPageIndex: Math.max(0, remaining.findIndex((p) => p.id === nextActive)),
        updatedAt: now,
      });
    },
    [clearActivePage, scheduleSave]
  );

  const movePage = useCallback(
    (pageId: string, dir: -1 | 1) => {
      const cur = noteRef.current;
      if (!cur?.handwritingDoc) return;
      const idx = cur.handwritingDoc.pages.findIndex((p) => p.id === pageId);
      const target = idx + dir;
      if (idx < 0 || target < 0 || target >= cur.handwritingDoc.pages.length) return;
      const copy = [...cur.handwritingDoc.pages];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      const reindexed = copy.map((p, i) => ({ ...p, order: i }));
      const now = new Date().toISOString();
      scheduleSave({
        ...cur,
        handwritingDoc: { ...cur.handwritingDoc, pages: reindexed, updatedAt: now },
        updatedAt: now,
      });
    },
    [scheduleSave]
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
      const cur = noteRef.current;
      if (!cur) return;
      const doc = ensureHandwritingDoc(cur);
      const targetPage = doc.pages.find((p) => p.id === pageId) || doc.pages[0];
      if (!targetPage) return;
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
      scheduleSave({
        ...cur,
        handwritingDoc: {
          ...doc,
          pages: doc.pages.map((p) => (p.id === targetPage.id ? updated : p)),
          updatedAt: now,
        },
        updatedAt: now,
      });
    },
    [scheduleSave]
  );

  // Hybrid Content Block operations (with block-level undo!)
  const updateBlocks = useCallback(
    (mutator: (blocks: PersonalNoteBlock[]) => PersonalNoteBlock[]) => {
      const cur = noteRef.current;
      if (!cur) return;
      blockUndoRef.current.push(structuredClone(cur.contentBlocks));
      if (blockUndoRef.current.length > 30) blockUndoRef.current.shift();
      const nextBlocks = mutator(cur.contentBlocks);
      scheduleSave({ ...cur, contentBlocks: nextBlocks, updatedAt: new Date().toISOString() });
    },
    [scheduleSave]
  );

  const undoBlocks = useCallback(() => {
    const cur = noteRef.current;
    const prev = blockUndoRef.current.pop();
    if (!cur || !prev) return;
    scheduleSave({ ...cur, contentBlocks: prev, updatedAt: new Date().toISOString() });
  }, [scheduleSave]);

  const updateMeta = useCallback(
    (patch: Partial<Pick<PersonalNoteDetail, 'title' | 'courseId' | 'chapterId' | 'kpIds' | 'isStarred' | 'isExamFocus'>>) => {
      const cur = noteRef.current;
      if (!cur) return;
      scheduleSave({ ...cur, ...patch, updatedAt: new Date().toISOString() });
    },
    [scheduleSave]
  );

  const resolveConflict = useCallback(
    async (strategy: PersonalNoteConflictResolutionStrategy) => {
      clearTimers();
      const coord = coordinatorRef.current;
      if (!coord) return null;
      const res = await coord.resolveConflict(strategy);
      if (strategy === 'keep_server' || strategy === 'save_conflict_copy') {
        undoStacksRef.current.clear();
        redoStacksRef.current.clear();
        setHistoryTick((t) => t + 1);
      }
      return res.conflictCopy || res.note;
    },
    [clearTimers]
  );

  const canUndo = activePage ? (undoStacksRef.current.get(activePage.id)?.length || 0) > 0 : false;
  const canRedo = activePage ? (redoStacksRef.current.get(activePage.id)?.length || 0) > 0 : false;
  const canUndoBlocks = blockUndoRef.current.length > 0;

  return {
    note,
    hwDoc,
    activePage,
    syncStatus,
    syncError,
    storageWarning,
    conflictInfo,
    conflictServerNote: conflictInfo?.serverNote ?? null,
    editSeq,
    savedSeq,
    isDirty: editSeq > savedSeq,
    canUndo,
    canRedo,
    canUndoBlocks,
    mutateActivePage,
    undo,
    redo,
    clearActivePage,
    selectPage,
    addPage,
    deletePage,
    movePage,
    appendElementsToPage,
    updateBlocks,
    undoBlocks,
    updateMeta,
    flushNow,
    retrySync,
    resolveConflict,
  };
}
