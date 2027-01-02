import type {
  HandwritingBrushProfile,
  HandwritingBrushTool,
  HandwritingDocument,
  HandwritingPage,
  HandwritingSheetKind,
  HandwritingUserPreferences,
  LocalStorageWriteResult,
  PaperOrientation,
  PaperTemplateStyle,
  StoredLocalHandwritingRecord,
} from '../../../../shared/contracts/index.ts';
export type { LocalStorageWriteResult, StoredLocalHandwritingRecord };
import { getUserStorageItem, setUserStorageItem } from '../../../shared/storage/userStorage.ts';

const IDB_NAME = 'examcraft_handwriting_v1';
const IDB_STORE = 'documents';
const IDB_VERSION = 1;
const LOCAL_FALLBACK_PREFIX = 'hw_doc_';
const PREFS_KEY = 'handwriting_prefs_v1';

export const DEFAULT_BRUSH_PROFILES: Record<HandwritingBrushTool, HandwritingBrushProfile> = {
  pen: {
    color: '#0f172a',
    width: 2.6,
    opacity: 1,
    pressureEnabled: true,
    pressureSensitivity: 0.72,
    smoothing: 0.5,
    presetColors: ['#0f172a', '#1d4ed8', '#dc2626', '#15803d', '#7c3aed'],
  },
  ballpoint: {
    color: '#0f172a',
    width: 2.1,
    opacity: 1,
    pressureEnabled: false,
    pressureSensitivity: 0.3,
    smoothing: 0.3,
    presetColors: ['#0f172a', '#1d4ed8', '#dc2626', '#15803d', '#0369a1'],
  },
  highlighter: {
    color: '#facc15',
    width: 5.0,
    opacity: 0.34,
    pressureEnabled: false,
    pressureSensitivity: 0.25,
    smoothing: 0.65,
    presetColors: ['#facc15', '#34d399', '#38bdf8', '#f472b6', '#fb923c'],
  },
};

export const DEFAULT_HANDWRITING_PREFS: HandwritingUserPreferences = {
  preferredAnswerMode: 'text',
  inputMode: 'smart',
  toolbarPosition: 'top',
  handedness: 'right',
  keepWhitePaperInDarkMode: true,
  defaultPaperStyle: 'ruled',
  defaultOrientation: 'portrait',
  penColor: '#0f172a',
  penWidth: 2.6,
  pressureEnabled: true,
  eraserMode: 'eraser_stroke',
  eraserWidth: 16,
  eraserAutoReturnToPen: false,
  lastBrushTool: 'pen',
  brushProfiles: {
    pen: { ...DEFAULT_BRUSH_PROFILES.pen, presetColors: [...DEFAULT_BRUSH_PROFILES.pen.presetColors] },
    ballpoint: { ...DEFAULT_BRUSH_PROFILES.ballpoint, presetColors: [...DEFAULT_BRUSH_PROFILES.ballpoint.presetColors] },
    highlighter: { ...DEFAULT_BRUSH_PROFILES.highlighter, presetColors: [...DEFAULT_BRUSH_PROFILES.highlighter.presetColors] },
  },
  longPressQuickBarEnabled: true,
  longPressDelayMs: 450,
  twoFingerTapUndo: true,
  threeFingerTapRedo: true,
  hoverPreviewEnabled: true,
  sideButtonAction: 'temp_eraser',
  barrelDoubleTapAction: 'toggle_eraser',
  squeezeAction: 'open_quick_bar',
  leftPanePct: 35,
};

export function makeLocalId(prefix = 'hw'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function buildAnswerScopeKey(params: {
  courseId: string;
  questionId: string;
  examId?: string | null;
  examItemId?: string | null;
}): string {
  if (params.examId && params.examItemId) {
    return `exam:${params.examId}:item:${params.examItemId}:answer`;
  }
  return `course:${params.courseId}:q:${params.questionId}:answer`;
}

export function buildQuestionScratchpadScopeKey(params: {
  courseId: string;
  questionId: string;
  examId?: string | null;
  examItemId?: string | null;
}): string {
  if (params.examId && params.examItemId) {
    return `exam:${params.examId}:item:${params.examItemId}:scratch`;
  }
  return `course:${params.courseId}:q:${params.questionId}:scratch`;
}

export function buildExamPublicScratchpadScopeKey(examId: string): string {
  return `exam:${examId}:shared_scratch`;
}

export function createBlankPage(options?: {
  order?: number;
  label?: string;
  subQuestionId?: string | null;
  template?: PaperTemplateStyle;
  orientation?: PaperOrientation;
  backgroundImageUrl?: string | null;
  backgroundMediaId?: string | null;
}): HandwritingPage {
  const orientation: PaperOrientation = options?.orientation || 'portrait';
  return {
    id: makeLocalId('pg'),
    order: options?.order ?? 0,
    label: options?.label,
    subQuestionId: options?.subQuestionId ?? null,
    template: options?.template || 'ruled',
    orientation,
    width: orientation === 'landscape' ? 1414 : 1000,
    height: orientation === 'landscape' ? 1000 : 1414,
    backgroundImageUrl: options?.backgroundImageUrl ?? null,
    backgroundMediaId: options?.backgroundMediaId ?? null,
    strokes: [],
    shapes: [],
    texts: [],
    updatedAt: new Date().toISOString(),
  };
}

export function createEmptyDocument(params: {
  scopeKey: string;
  courseId: string;
  questionId: string | null;
  examId?: string | null;
  examItemId?: string | null;
  sheetKind: HandwritingSheetKind;
  template?: PaperTemplateStyle;
  orientation?: PaperOrientation;
}): HandwritingDocument {
  const firstPage = createBlankPage({
    order: 0,
    label: params.sheetKind === 'scratchpad' ? '草稿第 1 页' : '答题纸第 1 页',
    template: params.template || (params.sheetKind === 'scratchpad' ? 'grid' : 'ruled'),
    orientation: params.orientation || 'portrait',
  });
  return {
    scopeKey: params.scopeKey,
    courseId: params.courseId,
    questionId: params.questionId,
    examId: params.examId ?? null,
    examItemId: params.examItemId ?? null,
    sheetKind: params.sheetKind,
    version: 0,
    pages: [firstPage],
    activePageId: firstPage.id,
    updatedAt: firstPage.updatedAt,
  };
}

const IDB_OPEN_TIMEOUT_MS = 2500;
const IDB_TX_TIMEOUT_MS = 2500;

function openIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), IDB_OPEN_TIMEOUT_MS);
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'storageKey' });
        }
      };
      req.onsuccess = () => finish(req.result);
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

function scopedIdbKey(userId: string, scopeKey: string): string {
  return `u:${userId}:${scopeKey}`;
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

export async function loadLocalHandwritingDoc(
  userId: string,
  scopeKey: string
): Promise<StoredLocalHandwritingRecord | null> {
  if (!userId || !scopeKey) return null;
  const key = scopedIdbKey(userId, scopeKey);
  const normalize = (rec: Partial<StoredLocalHandwritingRecord> | null): StoredLocalHandwritingRecord | null => {
    if (!rec?.doc || rec.userId !== userId) return null;
    if (!Array.isArray(rec.doc.pages) || rec.doc.pages.length === 0) return null;
    const sanitizedPages = rec.doc.pages
      .filter((p) => p && typeof p === 'object' && typeof p.id === 'string')
      .map((p, idx) => ({
        ...p,
        order: typeof p.order === 'number' ? p.order : idx,
        width: Number.isFinite(Number(p.width)) && Number(p.width) > 0 ? Number(p.width) : 1000,
        height: Number.isFinite(Number(p.height)) && Number(p.height) > 0 ? Number(p.height) : 1414,
        strokes: Array.isArray(p.strokes) ? p.strokes : [],
        shapes: Array.isArray(p.shapes) ? p.shapes : [],
        texts: Array.isArray(p.texts) ? p.texts : [],
      }));
    if (sanitizedPages.length === 0) return null;
    const safeDoc: HandwritingDocument = {
      ...rec.doc,
      pages: sanitizedPages,
      activePageId: sanitizedPages.some((p) => p.id === rec.doc!.activePageId)
        ? rec.doc.activePageId
        : sanitizedPages[0].id,
    };
    const dirty = Boolean(rec.dirty);
    return {
      storageKey: rec.storageKey || key,
      userId,
      scopeKey,
      doc: safeDoc,
      dirty,
      baseVersion: typeof rec.baseVersion === 'number' ? rec.baseVersion : Number(safeDoc.version || 0),
      baseDoc: rec.baseDoc ?? null,
      editSeq: typeof rec.editSeq === 'number' ? rec.editSeq : dirty ? 1 : 0,
      savedSeq: typeof rec.savedSeq === 'number' ? rec.savedSeq : dirty ? 0 : 0,
      conflictServerDoc: rec.conflictServerDoc ?? null,
      conflictReasons: Array.isArray(rec.conflictReasons) ? rec.conflictReasons : undefined,
      savedAt: rec.savedAt || safeDoc.updatedAt || new Date().toISOString(),
    };
  };

  const db = await openIdb();
  if (db) {
    try {
      const record = await new Promise<StoredLocalHandwritingRecord | null>((resolve) => {
        let settled = false;
        const done = (v: StoredLocalHandwritingRecord | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(txTimer);
          resolve(v);
        };
        const txTimer = setTimeout(() => done(null), IDB_TX_TIMEOUT_MS);
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => done((req.result as StoredLocalHandwritingRecord) || null);
        req.onerror = () => done(null);
      });
      const norm = normalize(record);
      if (norm) return norm;
    } catch {
      // fall through to localStorage fallback
    }
  }
  try {
    const raw = getUserStorageItem(userId, `${LOCAL_FALLBACK_PREFIX}${scopeKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredLocalHandwritingRecord>;
    return normalize(parsed);
  } catch {
    return null;
  }
}

export async function saveLocalHandwritingDoc(
  userId: string,
  doc: HandwritingDocument,
  dirty: boolean,
  meta?: {
    baseVersion?: number;
    baseDoc?: HandwritingDocument | null;
    editSeq?: number;
    savedSeq?: number;
    conflictServerDoc?: HandwritingDocument | null;
    conflictReasons?: string[];
  }
): Promise<LocalStorageWriteResult> {
  if (!userId || !doc?.scopeKey) {
    return { ok: false, backend: 'none', error: '缺少用户身份或文档标识' };
  }
  const record: StoredLocalHandwritingRecord = {
    storageKey: scopedIdbKey(userId, doc.scopeKey),
    userId,
    scopeKey: doc.scopeKey,
    doc,
    dirty,
    baseVersion: typeof meta?.baseVersion === 'number' ? meta.baseVersion : Number(doc.version || 0),
    baseDoc: meta?.baseDoc ?? null,
    editSeq: typeof meta?.editSeq === 'number' ? meta.editSeq : dirty ? 1 : 0,
    savedSeq: typeof meta?.savedSeq === 'number' ? meta.savedSeq : dirty ? 0 : 0,
    conflictServerDoc: meta?.conflictServerDoc ?? null,
    conflictReasons: meta?.conflictReasons,
    savedAt: new Date().toISOString(),
  };

  let idbError: unknown = null;
  const db = await openIdb();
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
    setUserStorageItem(userId, `${LOCAL_FALLBACK_PREFIX}${doc.scopeKey}`, JSON.stringify(record));
    return { ok: true, backend: 'localStorage' };
  } catch (fallbackErr) {
    const quota = isQuotaError(idbError) || isQuotaError(fallbackErr);
    return {
      ok: false,
      backend: 'none',
      quotaExceeded: quota,
      error: quota
        ? '浏览器本地存储空间不足，离线草稿未能写入本地，请清理浏览器缓存后重试'
        : String((fallbackErr as Error)?.message || (idbError as Error)?.message || '本地保存失败'),
    };
  }
}

export async function deleteLocalHandwritingDoc(userId: string, scopeKey: string): Promise<void> {
  if (!userId || !scopeKey) return;
  const key = scopedIdbKey(userId, scopeKey);
  const db = await openIdb();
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
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(`ec:u:${userId}:${LOCAL_FALLBACK_PREFIX}${scopeKey}`);
    }
  } catch {
    // ignore
  }
}

export function loadHandwritingPrefs(userId: string): HandwritingUserPreferences {
  const freshDefault = (): HandwritingUserPreferences => ({
    ...DEFAULT_HANDWRITING_PREFS,
    brushProfiles: {
      pen: { ...DEFAULT_BRUSH_PROFILES.pen, presetColors: [...DEFAULT_BRUSH_PROFILES.pen.presetColors] },
      ballpoint: { ...DEFAULT_BRUSH_PROFILES.ballpoint, presetColors: [...DEFAULT_BRUSH_PROFILES.ballpoint.presetColors] },
      highlighter: { ...DEFAULT_BRUSH_PROFILES.highlighter, presetColors: [...DEFAULT_BRUSH_PROFILES.highlighter.presetColors] },
    },
  });
  if (!userId) return freshDefault();
  try {
    const raw = getUserStorageItem(userId, PREFS_KEY);
    if (!raw) return freshDefault();
    const parsed = JSON.parse(raw) as Partial<HandwritingUserPreferences>;
    const base = freshDefault();
    // Migrate legacy penColor / penWidth / pressureEnabled cleanly into brushProfiles.pen if missing
    const mergedPen: HandwritingBrushProfile = {
      ...base.brushProfiles.pen,
      color: parsed.brushProfiles?.pen?.color ?? parsed.penColor ?? base.brushProfiles.pen.color,
      width: parsed.brushProfiles?.pen?.width ?? parsed.penWidth ?? base.brushProfiles.pen.width,
      pressureEnabled:
        parsed.brushProfiles?.pen?.pressureEnabled ?? parsed.pressureEnabled ?? base.brushProfiles.pen.pressureEnabled,
      ...(parsed.brushProfiles?.pen || {}),
    };
    const mergedBallpoint: HandwritingBrushProfile = {
      ...base.brushProfiles.ballpoint,
      ...(parsed.brushProfiles?.ballpoint || {}),
    };
    const mergedHighlighter: HandwritingBrushProfile = {
      ...base.brushProfiles.highlighter,
      ...(parsed.brushProfiles?.highlighter || {}),
    };
    return {
      ...base,
      ...parsed,
      leftPanePct: Math.max(24, Math.min(55, Number(parsed.leftPanePct ?? base.leftPanePct) || 35)),
      longPressDelayMs: Math.max(250, Math.min(800, Number(parsed.longPressDelayMs ?? base.longPressDelayMs) || 450)),
      brushProfiles: {
        pen: mergedPen,
        ballpoint: mergedBallpoint,
        highlighter: mergedHighlighter,
      },
    };
  } catch {
    return freshDefault();
  }
}

export function saveHandwritingPrefs(userId: string, prefs: HandwritingUserPreferences): void {
  if (!userId) return;
  try {
    setUserStorageItem(userId, PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
}

/**
 * Checks if any subjective exam items currently have non-blank strokes ONLY in their
 * independent electronic scratchpad while formal text and formal handwriting/photos are empty.
 * Never auto-submits scratchpad; used strictly to warn the student before submitting an exam.
 */
export async function findScratchpadOnlyExamItemLabels(params: {
  userId?: string;
  courseId: string;
  examId: string;
  items: Array<{ id: string; questionId: string; rawNumber?: string | null; question: { type: string } }>;
  localAnswers: Record<string, string>;
  photos: Record<string, string>;
}): Promise<string[]> {
  if (!params.userId) return [];
  const warned: string[] = [];
  for (let i = 0; i < params.items.length; i++) {
    const it = params.items[i];
    if (['single_choice', 'multiple_choice', 'true_false'].includes(it.question.type)) continue;
    const hasFormalText = Boolean(params.localAnswers[it.id]?.trim());
    const hasFormalMedia = Boolean(params.photos[it.id]?.trim());
    if (hasFormalText || hasFormalMedia) continue;
    const scopeKey = buildQuestionScratchpadScopeKey({
      courseId: params.courseId,
      questionId: it.questionId,
      examId: params.examId,
      examItemId: it.id,
    });
    const rec = await loadLocalHandwritingDoc(params.userId, scopeKey);
    const hasScratchpadStrokes = Boolean(
      rec?.doc?.pages?.some(
        (p) => (p.strokes?.length || 0) > 0 || (p.shapes?.length || 0) > 0 || (p.texts?.length || 0) > 0
      )
    );
    if (hasScratchpadStrokes) {
      warned.push(it.rawNumber ? `第 ${it.rawNumber} 题` : `第 ${i + 1} 题`);
    }
  }
  return warned;
}
