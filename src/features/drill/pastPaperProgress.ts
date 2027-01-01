import type { GradeResult, PastPaperSlot, SkimFilterMode, SkimQuestionRecord } from '../../shared/types';
import { isSkimWeakRecord } from './useSkimMode';

export type PastPaperMode = 'normal' | 'skim';
export type PastPaperScopeFilter = 'all' | 'unanswered' | 'wrong';

export interface PastPaperProgressState {
  currentSlotKey: string | null;
  navPage: number;
  scopeFilter: PastPaperScopeFilter;
  skimFilter: SkimFilterMode;
  typeFilter: string;
  searchKeyword: string;
  updatedAt: string;
}

export interface PastPaperStorageAdapter {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem?: (key: string) => void;
}

export const DEFAULT_PAST_PAPER_PROGRESS: PastPaperProgressState = {
  currentSlotKey: null,
  navPage: 0,
  scopeFilter: 'all',
  skimFilter: 'all',
  typeFilter: 'all',
  searchKeyword: '',
  updatedAt: '',
};

/**
 * Strictly scoped per (userId, courseId, templateId, mode) so:
 * - Normal drill filters & progress NEVER leak into past-paper mode.
 * - Different years (2022 vs 2023) and A/B variants maintain completely independent progress.
 * - Normal vs Skim mode inside the same paper maintain independent browsing positions & filters.
 * - Different user accounts never share progress.
 */
export function getPastPaperProgressStorageKey(
  userId: string,
  courseId: string,
  templateId: string,
  mode: PastPaperMode
): string {
  return `ec_paper_prog_v1_${userId}_${courseId}_${templateId}_${mode}`;
}

export function getSlotKey(slot: PastPaperSlot): string {
  return slot.status === 'ok' ? slot.question.id : `missing:${slot.order}:${slot.questionId}`;
}

function getDefaultStorage(): PastPaperStorageAdapter | null {
  try {
    const g = globalThis as { localStorage?: PastPaperStorageAdapter };
    if (g && g.localStorage) {
      return g.localStorage;
    }
  } catch {
    // ignore SSR / sandboxed storage errors
  }
  return null;
}

export function loadPastPaperProgress(
  userId: string,
  courseId: string,
  templateId: string,
  mode: PastPaperMode,
  storage: PastPaperStorageAdapter | null = getDefaultStorage()
): PastPaperProgressState {
  if (!userId || !courseId || !templateId || !storage) {
    return { ...DEFAULT_PAST_PAPER_PROGRESS };
  }
  try {
    const raw = storage.getItem(getPastPaperProgressStorageKey(userId, courseId, templateId, mode));
    if (!raw) return { ...DEFAULT_PAST_PAPER_PROGRESS };
    const parsed = JSON.parse(raw) as Partial<PastPaperProgressState>;
    const validScope: PastPaperScopeFilter =
      parsed.scopeFilter === 'unanswered' || parsed.scopeFilter === 'wrong' ? parsed.scopeFilter : 'all';
    const validSkim: SkimFilterMode =
      parsed.skimFilter === 'unviewed' ||
      parsed.skimFilter === 'hinted' ||
      parsed.skimFilter === 'revealed' ||
      parsed.skimFilter === 'important' ||
      parsed.skimFilter === 'weak'
        ? parsed.skimFilter
        : 'all';
    return {
      currentSlotKey: typeof parsed.currentSlotKey === 'string' && parsed.currentSlotKey ? parsed.currentSlotKey : null,
      navPage: typeof parsed.navPage === 'number' && Number.isFinite(parsed.navPage) && parsed.navPage >= 0 ? Math.floor(parsed.navPage) : 0,
      scopeFilter: validScope,
      skimFilter: validSkim,
      typeFilter: typeof parsed.typeFilter === 'string' && parsed.typeFilter ? parsed.typeFilter : 'all',
      searchKeyword: typeof parsed.searchKeyword === 'string' ? parsed.searchKeyword : '',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return { ...DEFAULT_PAST_PAPER_PROGRESS };
  }
}

export function savePastPaperProgress(
  userId: string,
  courseId: string,
  templateId: string,
  mode: PastPaperMode,
  state: Partial<PastPaperProgressState>,
  storage: PastPaperStorageAdapter | null = getDefaultStorage()
): PastPaperProgressState {
  const prev = loadPastPaperProgress(userId, courseId, templateId, mode, storage);
  const next: PastPaperProgressState = {
    ...prev,
    ...state,
    updatedAt: new Date().toISOString(),
  };
  if (userId && courseId && templateId && storage) {
    try {
      storage.setItem(getPastPaperProgressStorageKey(userId, courseId, templateId, mode), JSON.stringify(next));
    } catch {
      // ignore quota errors
    }
  }
  return next;
}

export function hasActivePaperFilter(mode: PastPaperMode, progress: Pick<PastPaperProgressState, 'scopeFilter' | 'skimFilter' | 'typeFilter' | 'searchKeyword'>): boolean {
  if (progress.typeFilter !== 'all') return true;
  if (progress.searchKeyword.trim().length > 0) return true;
  if (mode === 'skim') return progress.skimFilter !== 'all';
  return progress.scopeFilter !== 'all';
}

/**
 * Filters past-paper slots ONLY by paper-internal opt-in filters.
 * - When no paper-internal filter is active, returns the COMPLETE paper in exact original order,
 *   including missing-question placeholder slots (NEVER silently skips or renumbers!).
 * - NEVER reads normal drill's scopeFilter / chapter / kp / difficulty / searchKeyword / skimFilter.
 */
export function filterPastPaperSlots(
  slots: PastPaperSlot[],
  opts: {
    mode: PastPaperMode;
    scopeFilter: PastPaperScopeFilter;
    skimFilter: SkimFilterMode;
    typeFilter: string;
    searchKeyword: string;
    results: Record<string, GradeResult>;
    skimRecords: Record<string, SkimQuestionRecord>;
  }
): PastPaperSlot[] {
  const kw = opts.searchKeyword.trim().toLowerCase();
  const filtering = hasActivePaperFilter(opts.mode, opts);

  if (!filtering) {
    return slots;
  }

  return slots.filter((slot) => {
    if (slot.status === 'missing') {
      // Hide missing placeholders only when user explicitly filters by wrong/type/keyword/etc.
      return false;
    }
    const q = slot.question;
    if (opts.typeFilter !== 'all' && q.type !== opts.typeFilter) return false;
    if (kw) {
      const hay = `${slot.rawNumber} ${slot.sectionTitle} ${q.stem} ${q.knowledgePoints.join(' ')}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    if (opts.mode === 'skim') {
      const rec = opts.skimRecords[q.id];
      if (opts.skimFilter === 'unviewed') return !rec?.viewed;
      if (opts.skimFilter === 'hinted') return Boolean(rec && rec.maxHintLevel > 0);
      if (opts.skimFilter === 'revealed') return Boolean(rec?.answerRevealed);
      if (opts.skimFilter === 'important') return Boolean(rec?.isImportant);
      if (opts.skimFilter === 'weak') return isSkimWeakRecord(rec);
      return true;
    }
    if (opts.scopeFilter === 'unanswered') return !opts.results[q.id];
    if (opts.scopeFilter === 'wrong') {
      const r = opts.results[q.id];
      return Boolean(r && r.gradingStatus !== 'pending_grade' && r.isCorrect === false);
    }
    return true;
  });
}
