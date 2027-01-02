import type {
  LocalStorageWriteResult,
  PersonalNoteBlock,
  PersonalNoteDetail,
  StoredLocalPersonalNoteRecord,
} from '../../../../shared/contracts/index.ts';
import {
  getUserStorageItem,
  removeUserStorageItem,
  setUserStorageItem,
} from '../../../shared/storage/userStorage.ts';
export type { StoredLocalPersonalNoteRecord };

const IDB_NAME = 'examcraft_personal_notes_v1';
const IDB_STORE = 'notes';
const IDB_VERSION = 1;

export interface StoredQuestionQuickDraftRecord {
  storageKey: string;
  userId: string;
  questionId: string;
  noteId: string | null;
  blocks: PersonalNoteBlock[];
  baseRevision: number;
  baseNote: PersonalNoteDetail | null;
  dirty: boolean;
  editSeq: number;
  savedSeq: number;
  conflictServerNote?: PersonalNoteDetail | null;
  conflictReasons?: string[];
  savedAt: string;
}

function isQuotaError(err: unknown): boolean {
  if (!err) return false;
  const name = String((err as { name?: string })?.name || '');
  const msg = String((err as { message?: string })?.message || '');
  return (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    /quota|storage full|disk full/i.test(msg)
  );
}

function openNotesIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'storageKey' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function noteIdbKey(userId: string, noteId: string): string {
  return `u:${userId}:note:${noteId}`;
}

function questionDraftIdbKey(userId: string, questionId: string): string {
  return `u:${userId}:qdraft:${questionId}`;
}

export async function loadCachedPersonalNote(
  userId: string,
  noteId: string
): Promise<StoredLocalPersonalNoteRecord | null> {
  if (!userId || !noteId) return null;
  const key = noteIdbKey(userId, noteId);
  const normalize = (rec: Partial<StoredLocalPersonalNoteRecord> | null): StoredLocalPersonalNoteRecord | null => {
    if (!rec?.note || rec.userId !== userId) return null;
    const dirty = Boolean(rec.dirty);
    return {
      storageKey: rec.storageKey || key,
      userId,
      noteId,
      note: rec.note,
      dirty,
      baseRevision: typeof rec.baseRevision === 'number' ? rec.baseRevision : Number(rec.note.revision || 1),
      baseNote: rec.baseNote ?? null,
      editSeq: typeof rec.editSeq === 'number' ? rec.editSeq : dirty ? 1 : 0,
      savedSeq: typeof rec.savedSeq === 'number' ? rec.savedSeq : dirty ? 0 : 0,
      conflictServerNote: rec.conflictServerNote ?? null,
      conflictReasons: Array.isArray(rec.conflictReasons) ? rec.conflictReasons : undefined,
      savedAt: rec.savedAt || rec.note.updatedAt || new Date().toISOString(),
    };
  };

  const db = await openNotesIdb();
  if (db) {
    try {
      const rec = await new Promise<StoredLocalPersonalNoteRecord | null>((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve((req.result as StoredLocalPersonalNoteRecord) || null);
        req.onerror = () => resolve(null);
      });
      const norm = normalize(rec);
      if (norm) return norm;
    } catch {
      // fall through
    }
  }
  try {
    const raw = getUserStorageItem(userId, `pnote_${noteId}`);
    if (!raw) return null;
    return normalize(JSON.parse(raw) as Partial<StoredLocalPersonalNoteRecord>);
  } catch {
    return null;
  }
}

export async function saveCachedPersonalNote(
  userId: string,
  note: PersonalNoteDetail,
  dirty: boolean,
  meta?: {
    baseRevision?: number;
    baseNote?: PersonalNoteDetail | null;
    editSeq?: number;
    savedSeq?: number;
    conflictServerNote?: PersonalNoteDetail | null;
    conflictReasons?: string[];
  }
): Promise<LocalStorageWriteResult> {
  if (!userId || !note?.id) {
    return { ok: false, backend: 'none', error: '缺少用户身份或笔记 ID' };
  }
  const record: StoredLocalPersonalNoteRecord = {
    storageKey: noteIdbKey(userId, note.id),
    userId,
    noteId: note.id,
    note,
    dirty,
    baseRevision: typeof meta?.baseRevision === 'number' ? meta.baseRevision : Number(note.revision || 1),
    baseNote: meta?.baseNote ?? null,
    editSeq: typeof meta?.editSeq === 'number' ? meta.editSeq : dirty ? 1 : 0,
    savedSeq: typeof meta?.savedSeq === 'number' ? meta.savedSeq : dirty ? 0 : 0,
    conflictServerNote: meta?.conflictServerNote ?? null,
    conflictReasons: meta?.conflictReasons,
    savedAt: new Date().toISOString(),
  };

  let idbError: unknown = null;
  const db = await openNotesIdb();
  if (db) {
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('IndexedDB 写入失败'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB 写入中止'));
      });
      return { ok: true, backend: 'idb' };
    } catch (err) {
      idbError = err;
    }
  }
  try {
    setUserStorageItem(userId, `pnote_${note.id}`, JSON.stringify(record));
    return { ok: true, backend: 'localStorage' };
  } catch (fallbackErr) {
    const quota = isQuotaError(idbError) || isQuotaError(fallbackErr);
    return {
      ok: false,
      backend: 'none',
      quotaExceeded: quota,
      error: quota
        ? '浏览器本地存储空间不足，笔记草稿未能写入本地，请清理空间后重试'
        : String((fallbackErr as Error)?.message || (idbError as Error)?.message || '本地保存失败'),
    };
  }
}

export async function deleteCachedPersonalNote(userId: string, noteId: string): Promise<void> {
  if (!userId || !noteId) return;
  const key = noteIdbKey(userId, noteId);
  const db = await openNotesIdb();
  if (db) {
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      // ignore
    }
  }
  removeUserStorageItem(userId, `pnote_${noteId}`);
}

export async function loadQuestionQuickDraft(
  userId: string,
  questionId: string
): Promise<StoredQuestionQuickDraftRecord | null> {
  if (!userId || !questionId) return null;
  const key = questionDraftIdbKey(userId, questionId);
  const db = await openNotesIdb();
  if (db) {
    try {
      const rec = await new Promise<StoredQuestionQuickDraftRecord | null>((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve((req.result as StoredQuestionQuickDraftRecord) || null);
        req.onerror = () => resolve(null);
      });
      if (rec && rec.userId === userId) return rec;
    } catch {
      // fallback
    }
  }
  try {
    const raw = getUserStorageItem(userId, `qnote_draft_v1_${questionId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredQuestionQuickDraftRecord> & { revision?: number };
    if (!Array.isArray(parsed.blocks)) return null;
    return {
      storageKey: key,
      userId,
      questionId,
      noteId: parsed.noteId ?? null,
      blocks: parsed.blocks,
      baseRevision: typeof parsed.baseRevision === 'number' ? parsed.baseRevision : Number(parsed.revision || 0),
      baseNote: parsed.baseNote ?? null,
      dirty: parsed.dirty !== false,
      editSeq: typeof parsed.editSeq === 'number' ? parsed.editSeq : 1,
      savedSeq: typeof parsed.savedSeq === 'number' ? parsed.savedSeq : 0,
      conflictServerNote: parsed.conflictServerNote ?? null,
      conflictReasons: parsed.conflictReasons,
      savedAt: parsed.savedAt || new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export async function saveQuestionQuickDraft(
  userId: string,
  questionId: string,
  payload: Omit<StoredQuestionQuickDraftRecord, 'storageKey' | 'userId' | 'questionId' | 'savedAt'>
): Promise<LocalStorageWriteResult> {
  if (!userId || !questionId) {
    return { ok: false, backend: 'none', error: '缺少用户身份或题目 ID' };
  }
  const record: StoredQuestionQuickDraftRecord = {
    storageKey: questionDraftIdbKey(userId, questionId),
    userId,
    questionId,
    ...payload,
    savedAt: new Date().toISOString(),
  };

  let idbError: unknown = null;
  const db = await openNotesIdb();
  if (db) {
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('IndexedDB 写入失败'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB 写入中止'));
      });
      // Remove legacy localStorage key once IDB succeeds
      removeUserStorageItem(userId, `qnote_draft_v1_${questionId}`);
      return { ok: true, backend: 'idb' };
    } catch (err) {
      idbError = err;
    }
  }
  try {
    setUserStorageItem(userId, `qnote_draft_v1_${questionId}`, JSON.stringify(record));
    return { ok: true, backend: 'localStorage' };
  } catch (fallbackErr) {
    const quota = isQuotaError(idbError) || isQuotaError(fallbackErr);
    return {
      ok: false,
      backend: 'none',
      quotaExceeded: quota,
      error: quota
        ? '浏览器本地存储空间不足，离线草稿未能写入本地'
        : String((fallbackErr as Error)?.message || (idbError as Error)?.message || '本地草稿保存失败'),
    };
  }
}

export async function deleteQuestionQuickDraft(userId: string, questionId: string): Promise<void> {
  if (!userId || !questionId) return;
  const key = questionDraftIdbKey(userId, questionId);
  const db = await openNotesIdb();
  if (db) {
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      // ignore
    }
  }
  removeUserStorageItem(userId, `qnote_draft_v1_${questionId}`);
}
