import { getUserStorageItem, removeUserStorageItem, setUserStorageItem } from '../../../shared/storage/userStorage';

export interface ExamSnapshotData {
  answers: Record<string, string>;
  photos: Record<string, string>;
  flags: Record<string, boolean>;
}

export interface LocalExamDraft {
  examId: string;
  localEditSeq: number;
  draftVersion: number;
  baseDraftVersion?: number;
  baseSnapshot?: ExamSnapshotData;
  updatedAt: string;
  answers: Record<string, string>;
  photos: Record<string, string>;
  flags: Record<string, boolean>;
  diagrams?: Record<string, string>;
}

export interface DraftStorageBackend {
  getItem: (userId: string, key: string) => string | null;
  setItem: (userId: string, key: string, value: string) => void;
  removeItem: (userId: string, key: string) => void;
}

const defaultBackend: DraftStorageBackend = {
  getItem: (userId, key) => getUserStorageItem(userId, key),
  setItem: (userId, key, value) => setUserStorageItem(userId, key, value),
  removeItem: (userId, key) => removeUserStorageItem(userId, key),
};

const CANONICAL_PREFIX = 'mock_draft_';
const LEGACY_PREFIX = 'exam_draft_';

const canonicalKey = (examId: string) => `${CANONICAL_PREFIX}${examId}`;
const legacyKey = (examId: string) => `${LEGACY_PREFIX}${examId}`;

function normalizeSnapshot(raw: unknown): ExamSnapshotData | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const photosObj =
    obj.photos && typeof obj.photos === 'object'
      ? (obj.photos as Record<string, string>)
      : obj.images && typeof obj.images === 'object'
        ? (obj.images as Record<string, string>)
        : {};
  return {
    answers: obj.answers && typeof obj.answers === 'object' ? { ...(obj.answers as Record<string, string>) } : {},
    photos: { ...photosObj },
    flags: obj.flags && typeof obj.flags === 'object' ? { ...(obj.flags as Record<string, boolean>) } : {},
  };
}

function parseRawDraft(raw: string | null, examId: string): LocalExamDraft | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || parsed.examId !== examId || typeof parsed.updatedAt !== 'string') return null;
    const photosObj =
      parsed.photos && typeof parsed.photos === 'object'
        ? (parsed.photos as Record<string, string>)
        : parsed.images && typeof parsed.images === 'object'
          ? (parsed.images as Record<string, string>)
          : {};
    const draftVersion =
      typeof parsed.draftVersion === 'number' && Number.isFinite(parsed.draftVersion) ? parsed.draftVersion : 0;
    const baseDraftVersion =
      typeof parsed.baseDraftVersion === 'number' && Number.isFinite(parsed.baseDraftVersion)
        ? parsed.baseDraftVersion
        : draftVersion;

    return {
      examId,
      localEditSeq:
        typeof parsed.localEditSeq === 'number' && Number.isFinite(parsed.localEditSeq) ? parsed.localEditSeq : 1,
      draftVersion,
      baseDraftVersion,
      baseSnapshot: normalizeSnapshot(parsed.baseSnapshot),
      updatedAt: parsed.updatedAt,
      answers: parsed.answers && typeof parsed.answers === 'object' ? (parsed.answers as Record<string, string>) : {},
      photos: photosObj,
      flags: parsed.flags && typeof parsed.flags === 'object' ? (parsed.flags as Record<string, boolean>) : {},
      diagrams:
        parsed.diagrams && typeof parsed.diagrams === 'object' ? (parsed.diagrams as Record<string, string>) : undefined,
    };
  } catch {
    return null;
  }
}

export function createExamDraftStorage(backend: DraftStorageBackend = defaultBackend) {
  return {
    /**
     * Reads both canonical `mock_draft_<id>` and legacy `exam_draft_<id>` scoped strictly to `userId`.
     */
    load(userId: string | undefined, examId: string): LocalExamDraft | null {
      if (!userId) return null;
      const canonical = parseRawDraft(backend.getItem(userId, canonicalKey(examId)), examId);
      const legacy = parseRawDraft(backend.getItem(userId, legacyKey(examId)), examId);
      if (canonical && legacy) {
        if (canonical.localEditSeq !== legacy.localEditSeq) {
          return canonical.localEditSeq > legacy.localEditSeq ? canonical : legacy;
        }
        return canonical.updatedAt >= legacy.updatedAt ? canonical : legacy;
      }
      return canonical || legacy;
    },

    /**
     * Persists snapshot to canonical `mock_draft_<id>` and cleans up legacy `exam_draft_<id>`.
     */
    save(userId: string | undefined, draft: LocalExamDraft): void {
      if (!userId) return;
      backend.setItem(userId, canonicalKey(draft.examId), JSON.stringify(draft));
      backend.removeItem(userId, legacyKey(draft.examId));
    },

    /**
     * Removes both canonical and legacy keys unconditionally (e.g. after confirmed submit or delete).
     */
    clear(userId: string | undefined, examId: string): void {
      if (!userId) return;
      backend.removeItem(userId, canonicalKey(examId));
      backend.removeItem(userId, legacyKey(examId));
    },

    /**
     * Race-safe clear: ONLY clears stored local draft if no newer local edit (`localEditSeq > expectedEditSeq`) exists.
     */
    clearIfEditSeqMatches(userId: string | undefined, examId: string, expectedEditSeq: number): boolean {
      if (!userId) return false;
      const current = this.load(userId, examId);
      if (current && current.localEditSeq > expectedEditSeq) {
        return false;
      }
      this.clear(userId, examId);
      return true;
    },
  };
}

export const examDraftStorage = createExamDraftStorage();
