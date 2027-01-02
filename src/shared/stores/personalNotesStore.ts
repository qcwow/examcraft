import { useSyncExternalStore } from 'react';
import {
  notesApi,
  type BookmarkRecord,
  type BookmarkTargetType,
  type NoteWriteMode,
  type UpsertBookmarkResponse,
} from '../api/notes';

export type LoadStatus = 'idle' | 'loading' | 'loaded' | 'error';

export interface LoadState {
  status: LoadStatus;
  error: string | null;
  loadedAt: number;
}

export interface PersonalNotesStoreSnapshot {
  userId: string | null;
  version: number;
  entries: Record<string, BookmarkRecord>;
  courseStatus: Record<string, LoadState>;
  itemStatus: Record<string, LoadState>;
  dirtyDrafts: Record<string, string>;
  serverUpdatePending: Record<string, string>;
}

export function makeNoteKey(targetType: BookmarkTargetType, targetId: string): string {
  return `${targetType}:${targetId}`;
}

let epoch = 0;
let state: PersonalNotesStoreSnapshot = {
  userId: null,
  version: 0,
  entries: {},
  courseStatus: {},
  itemStatus: {},
  dirtyDrafts: {},
  serverUpdatePending: {},
};

const listeners = new Set<() => void>();

function emit() {
  state = { ...state, version: state.version + 1 };
  for (const l of listeners) l();
}

export function subscribePersonalNotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPersonalNotesSnapshot(): PersonalNotesStoreSnapshot {
  return state;
}

/**
 * Strictly isolate cache by authenticated userId.
 * Clears ALL entries, load states, and unsaved local drafts immediately when switching accounts or logging out.
 */
export function ensurePersonalNotesUser(userId: string | null): void {
  if (state.userId === userId) return;
  epoch += 1;
  state = {
    userId,
    version: state.version + 1,
    entries: {},
    courseStatus: {},
    itemStatus: {},
    dirtyDrafts: {},
    serverUpdatePending: {},
  };
  for (const l of listeners) l();
}

export function resetPersonalNotesStore(): void {
  ensurePersonalNotesUser(null);
}

export function hasMeaningfulBookmarkNote(entry: BookmarkRecord | null | undefined): boolean {
  if (!entry) return false;
  if (typeof entry.hasNote === 'boolean') return entry.hasNote;
  return Boolean(entry.noteMarkdown && entry.noteMarkdown.trim().length > 0);
}

/**
 * Merge a freshly returned server record (e.g. from Global AI `save_personal_note`, `add-to-note`, manual save, or My Notes)
 * into the unified store without clobbering any unsaved local draft!
 */
export function syncBookmarkFromServerResult(
  userId: string | null,
  raw: {
    courseId?: string;
    targetType?: BookmarkTargetType | string;
    targetId?: string;
    isBookmarked?: boolean;
    noteMarkdown?: string;
    hasNote?: boolean;
    noteKind?: 'text' | 'handwriting' | 'hybrid' | null;
    personalNoteId?: string | null;
    personalNoteRevision?: number;
    nonBlankPageCount?: number;
    updatedAt?: string;
  } | null | undefined
): void {
  if (!userId || !raw || !raw.targetId) return;
  ensurePersonalNotesUser(userId);
  if (state.userId !== userId) return;

  const targetType: BookmarkTargetType =
    raw.targetType === 'chapter' || raw.targetType === 'kp' ? raw.targetType : 'question';
  const key = makeNoteKey(targetType, raw.targetId);
  const prev = state.entries[key];

  const nextMd = raw.noteMarkdown !== undefined ? String(raw.noteMarkdown) : prev?.noteMarkdown || '';
  const nextHasNote =
    raw.hasNote !== undefined
      ? Boolean(raw.hasNote)
      : nextMd.trim().length > 0 || Boolean(prev?.hasNote && (prev?.nonBlankPageCount || 0) > 0);

  const nextEntry: BookmarkRecord = {
    userId,
    courseId: raw.courseId || prev?.courseId || '',
    targetType,
    targetId: raw.targetId,
    isBookmarked: raw.isBookmarked !== undefined ? Boolean(raw.isBookmarked) : prev?.isBookmarked || false,
    noteMarkdown: nextMd,
    hasNote: nextHasNote,
    noteKind: raw.noteKind !== undefined ? raw.noteKind : prev?.noteKind ?? (nextMd.trim().length > 0 ? 'text' : null),
    personalNoteId: raw.personalNoteId !== undefined ? raw.personalNoteId : prev?.personalNoteId ?? null,
    personalNoteRevision: raw.personalNoteRevision ?? prev?.personalNoteRevision,
    nonBlankPageCount: raw.nonBlankPageCount ?? prev?.nonBlankPageCount ?? 0,
    updatedAt: raw.updatedAt || new Date().toISOString(),
  };

  const nextEntries = { ...state.entries, [key]: nextEntry };
  const nextItemStatus: Record<string, LoadState> = {
    ...state.itemStatus,
    [key]: { status: 'loaded', error: null, loadedAt: Date.now() },
  };
  const nextServerPending = { ...state.serverUpdatePending };
  const nextDirty = { ...state.dirtyDrafts };

  // Protect unsaved local draft if user is currently typing and server note changed externally
  if (key in nextDirty) {
    if (nextDirty[key] === nextEntry.noteMarkdown) {
      delete nextDirty[key];
      delete nextServerPending[key];
    } else if (nextEntry.noteMarkdown !== (prev?.noteMarkdown || '')) {
      nextServerPending[key] = nextEntry.noteMarkdown;
    }
  } else {
    delete nextServerPending[key];
  }

  state = {
    ...state,
    entries: nextEntries,
    itemStatus: nextItemStatus,
    dirtyDrafts: nextDirty,
    serverUpdatePending: nextServerPending,
  };
  emit();
}

export async function loadCourseBookmarks(
  userId: string,
  courseId: string,
  targetType: BookmarkTargetType = 'question',
  force = false
): Promise<void> {
  if (!userId || !courseId) return;
  ensurePersonalNotesUser(userId);
  const curStatus = state.courseStatus[courseId];
  if (!force && curStatus?.status === 'loading') return;

  const reqEpoch = epoch;
  state = {
    ...state,
    courseStatus: {
      ...state.courseStatus,
      [courseId]: { status: 'loading', error: null, loadedAt: curStatus?.loadedAt || 0 },
    },
  };
  emit();

  try {
    const list = await notesApi.listCourseBookmarks(courseId, targetType);
    if (reqEpoch !== epoch || state.userId !== userId) return;

    const nextEntries = { ...state.entries };
    const nextItemStatus = { ...state.itemStatus };
    const nextServerPending = { ...state.serverUpdatePending };

    // Remove stale entries for this course+targetType that no longer exist on server
    const incomingKeys = new Set<string>();
    for (const it of list) {
      const key = makeNoteKey(it.targetType, it.targetId);
      incomingKeys.add(key);
      const prev = nextEntries[key];
      nextEntries[key] = { ...it, userId };
      nextItemStatus[key] = { status: 'loaded', error: null, loadedAt: Date.now() };
      if (key in state.dirtyDrafts && state.dirtyDrafts[key] !== it.noteMarkdown && prev?.noteMarkdown !== it.noteMarkdown) {
        nextServerPending[key] = it.noteMarkdown;
      }
    }

    for (const [k, v] of Object.entries(nextEntries)) {
      if (v.courseId === courseId && v.targetType === targetType && !incomingKeys.has(k)) {
        delete nextEntries[k];
      }
    }

    state = {
      ...state,
      entries: nextEntries,
      itemStatus: nextItemStatus,
      serverUpdatePending: nextServerPending,
      courseStatus: {
        ...state.courseStatus,
        [courseId]: { status: 'loaded', error: null, loadedAt: Date.now() },
      },
    };
    emit();
  } catch (err) {
    if (reqEpoch !== epoch || state.userId !== userId) return;
    state = {
      ...state,
      courseStatus: {
        ...state.courseStatus,
        [courseId]: {
          status: 'error',
          error: (err as Error).message || '个人笔记与收藏加载失败，请重试',
          loadedAt: curStatus?.loadedAt || 0,
        },
      },
    };
    emit();
  }
}

/**
 * Re-verify a single target's authoritative note & bookmark from server (called when opening Notes tab).
 * Protects any unsaved local draft!
 */
export async function verifyBookmarkItem(
  userId: string,
  targetType: BookmarkTargetType,
  targetId: string
): Promise<BookmarkRecord | null> {
  if (!userId || !targetId) return null;
  ensurePersonalNotesUser(userId);

  const key = makeNoteKey(targetType, targetId);
  const reqEpoch = epoch;
  state = {
    ...state,
    itemStatus: {
      ...state.itemStatus,
      [key]: { status: 'loading', error: null, loadedAt: state.itemStatus[key]?.loadedAt || 0 },
    },
  };
  emit();

  try {
    const res = await notesApi.getBookmarkItem(targetType, targetId);
    if (reqEpoch !== epoch || state.userId !== userId) return null;

    const item = res.item;
    const nextEntries = { ...state.entries };
    const nextServerPending = { ...state.serverUpdatePending };
    const prev = nextEntries[key];

    if (item) {
      nextEntries[key] = { ...item, userId };
      if (key in state.dirtyDrafts && state.dirtyDrafts[key] !== item.noteMarkdown && prev?.noteMarkdown !== item.noteMarkdown) {
        nextServerPending[key] = item.noteMarkdown;
      }
    } else {
      delete nextEntries[key];
      delete nextServerPending[key];
    }

    state = {
      ...state,
      entries: nextEntries,
      serverUpdatePending: nextServerPending,
      itemStatus: {
        ...state.itemStatus,
        [key]: { status: 'loaded', error: null, loadedAt: Date.now() },
      },
    };
    emit();
    return item;
  } catch (err) {
    if (reqEpoch !== epoch || state.userId !== userId) return null;
    state = {
      ...state,
      itemStatus: {
        ...state.itemStatus,
        [key]: {
          status: 'error',
          error: (err as Error).message || '校验个人笔记失败，请重试',
          loadedAt: state.itemStatus[key]?.loadedAt || 0,
        },
      },
    };
    emit();
    return null;
  }
}

export function setLocalNoteDraft(
  userId: string,
  targetType: BookmarkTargetType,
  targetId: string,
  draftText: string
): void {
  if (!userId || !targetId) return;
  ensurePersonalNotesUser(userId);
  const key = makeNoteKey(targetType, targetId);
  const serverNote = state.entries[key]?.noteMarkdown ?? '';
  const nextDirty = { ...state.dirtyDrafts };
  if (draftText === serverNote) {
    delete nextDirty[key];
  } else {
    nextDirty[key] = draftText;
  }
  state = { ...state, dirtyDrafts: nextDirty };
  emit();
}

export function acceptServerNoteUpdate(
  userId: string,
  targetType: BookmarkTargetType,
  targetId: string,
  strategy: 'replace_draft' | 'merge_append'
): void {
  if (!userId || !targetId) return;
  ensurePersonalNotesUser(userId);
  const key = makeNoteKey(targetType, targetId);
  const serverNote = state.serverUpdatePending[key] ?? state.entries[key]?.noteMarkdown ?? '';
  const localDraft = state.dirtyDrafts[key] ?? '';
  const nextDirty = { ...state.dirtyDrafts };
  const nextPending = { ...state.serverUpdatePending };

  if (strategy === 'replace_draft') {
    delete nextDirty[key];
  } else {
    const merged = localDraft.trim()
      ? `${serverNote.trimEnd()}\n\n---\n${localDraft.trim()}`
      : serverNote;
    nextDirty[key] = merged;
  }
  delete nextPending[key];
  state = { ...state, dirtyDrafts: nextDirty, serverUpdatePending: nextPending };
  emit();
}

export function syncPersonalNotePresenceToStore(
  userId: string | null,
  note: {
    id: string;
    courseId: string | null;
    targetType: string;
    targetId: string | null;
    noteKind: 'text' | 'handwriting' | 'hybrid';
    plainText?: string;
    hasMeaningfulContent?: boolean;
    nonBlankPageCount?: number;
    isStarred: boolean;
    revision: number;
    updatedAt: string;
  } | null | undefined
): void {
  if (!userId || !note || !note.targetId) return;
  if (note.targetType !== 'question' && note.targetType !== 'chapter' && note.targetType !== 'kp') return;
  const plain = String(note.plainText || '');
  const hasNote =
    note.hasMeaningfulContent !== undefined
      ? Boolean(note.hasMeaningfulContent)
      : plain.trim().length > 0 || (note.nonBlankPageCount ?? 0) > 0;
  syncBookmarkFromServerResult(userId, {
    courseId: note.courseId || '',
    targetType: note.targetType,
    targetId: note.targetId,
    isBookmarked: note.isStarred,
    noteMarkdown: plain,
    hasNote,
    noteKind: hasNote ? note.noteKind : null,
    personalNoteId: note.id.startsWith('legacy:') ? null : note.id,
    personalNoteRevision: note.revision,
    nonBlankPageCount: note.nonBlankPageCount ?? 0,
    updatedAt: note.updatedAt,
  });
}

export function clearPersonalNotePresenceInStore(
  userId: string | null,
  targetType: BookmarkTargetType,
  targetId: string
): void {
  if (!userId || !targetId) return;
  ensurePersonalNotesUser(userId);
  const key = makeNoteKey(targetType, targetId);
  const prev = state.entries[key];
  if (!prev) return;
  const nextEntries = { ...state.entries };
  if (prev.isBookmarked) {
    nextEntries[key] = {
      ...prev,
      noteMarkdown: '',
      hasNote: false,
      noteKind: null,
      personalNoteId: null,
      nonBlankPageCount: 0,
      updatedAt: new Date().toISOString(),
    };
  } else {
    delete nextEntries[key];
  }
  const nextDirty = { ...state.dirtyDrafts };
  const nextPending = { ...state.serverUpdatePending };
  delete nextDirty[key];
  delete nextPending[key];
  state = { ...state, entries: nextEntries, dirtyDrafts: nextDirty, serverUpdatePending: nextPending };
  emit();
}

export async function savePersonalNote(
  userId: string,
  params: {
    courseId: string;
    targetType: BookmarkTargetType;
    targetId: string;
    noteMarkdown: string;
    isBookmarked?: boolean;
    mode?: NoteWriteMode;
    confirmClear?: boolean;
  }
): Promise<UpsertBookmarkResponse> {
  ensurePersonalNotesUser(userId);
  const key = makeNoteKey(params.targetType, params.targetId);
  const saved = await notesApi.upsertBookmark(params);
  if (state.userId === userId) {
    const nextDirty = { ...state.dirtyDrafts };
    const nextPending = { ...state.serverUpdatePending };
    delete nextDirty[key];
    delete nextPending[key];
    state = {
      ...state,
      entries: {
        ...state.entries,
        [key]: {
          id: saved.id,
          userId,
          courseId: saved.courseId,
          targetType: saved.targetType,
          targetId: saved.targetId,
          isBookmarked: saved.isBookmarked,
          noteMarkdown: saved.noteMarkdown,
          hasNote: saved.hasNote ?? saved.noteMarkdown.trim().length > 0,
          noteKind: saved.noteKind,
          personalNoteId: saved.personalNoteId,
          personalNoteRevision: saved.personalNoteRevision,
          nonBlankPageCount: saved.nonBlankPageCount,
          updatedAt: saved.updatedAt,
        },
      },
      itemStatus: {
        ...state.itemStatus,
        [key]: { status: 'loaded', error: null, loadedAt: Date.now() },
      },
      dirtyDrafts: nextDirty,
      serverUpdatePending: nextPending,
    };
    emit();
  }
  return saved;
}

export async function togglePersonalBookmark(
  userId: string,
  params: { courseId: string; targetType: BookmarkTargetType; targetId: string }
): Promise<UpsertBookmarkResponse> {
  ensurePersonalNotesUser(userId);
  const key = makeNoteKey(params.targetType, params.targetId);
  const prev = state.entries[key];
  const nextFav = !(prev?.isBookmarked ?? false);

  // Optimistic toggle of favorite ONLY (never touches noteMarkdown!)
  state = {
    ...state,
    entries: {
      ...state.entries,
      [key]: {
        ...prev,
        userId,
        courseId: params.courseId,
        targetType: params.targetType,
        targetId: params.targetId,
        isBookmarked: nextFav,
        noteMarkdown: prev?.noteMarkdown ?? '',
        updatedAt: prev?.updatedAt ?? new Date().toISOString(),
      },
    },
  };
  emit();

  try {
    const saved = await notesApi.upsertBookmark({
      courseId: params.courseId,
      targetType: params.targetType,
      targetId: params.targetId,
      isBookmarked: nextFav,
    });
    syncBookmarkFromServerResult(userId, saved);
    return saved;
  } catch (err) {
    // Roll back on error
    if (state.userId === userId) {
      const nextEntries = { ...state.entries };
      if (prev) nextEntries[key] = prev;
      else delete nextEntries[key];
      state = { ...state, entries: nextEntries };
      emit();
    }
    throw err;
  }
}

export function usePersonalNotesStore(userId: string | null): PersonalNotesStoreSnapshot {
  ensurePersonalNotesUser(userId);
  return useSyncExternalStore(subscribePersonalNotes, getPersonalNotesSnapshot, getPersonalNotesSnapshot);
}
