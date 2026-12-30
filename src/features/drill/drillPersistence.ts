import { ApiHttpError } from '../../shared/api/client';
import { getUserStorageItem, setUserStorageItem } from '../../shared/storage/userStorage';
import type {
  DrillDraftItem,
  DrillFilterState,
  DrillRecoveredSubmission,
  DrillSessionStateResponse,
  GradeResult,
  Question,
} from '../../shared/types';

export const DEFAULT_DRILL_FILTERS: DrillFilterState = {
  type: 'all',
  chapterId: 'all',
  kpId: 'all',
  source: 'all',
  difficulty: 'all',
  keyword: '',
  includeOutOfScope: false,
  scopeFilter: 'all',
  instantJudge: true,
  autoNextOnCorrect: false,
};

export interface LocalDrillSnapshot {
  sessionId?: string;
  version: number;
  roundNo: number;
  updatedAt: string;
  filters: DrillFilterState;
  questionIds: string[];
  currentQuestionId: string | null;
  lastSubmittedQuestionId: string | null;
  navPage: number;
  drafts: Record<string, DrillDraftItem>;
  dirtyDraftIds: string[];
}

export function getDrillStorageKey(courseId: string): string {
  return `drill_state_${courseId}`;
}

export function readLocalDrillSnapshot(userId: string, courseId: string): LocalDrillSnapshot | null {
  try {
    const raw = getUserStorageItem(userId, getDrillStorageKey(courseId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalDrillSnapshot>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      sessionId: typeof parsed.sessionId === 'string' && parsed.sessionId ? parsed.sessionId : undefined,
      version: Number(parsed.version || 1),
      roundNo: Number(parsed.roundNo || 1),
      updatedAt: String(parsed.updatedAt || ''),
      filters: { ...DEFAULT_DRILL_FILTERS, ...(parsed.filters || {}) },
      questionIds: Array.isArray(parsed.questionIds) ? parsed.questionIds.map(String) : [],
      currentQuestionId: parsed.currentQuestionId ? String(parsed.currentQuestionId) : null,
      lastSubmittedQuestionId: parsed.lastSubmittedQuestionId ? String(parsed.lastSubmittedQuestionId) : null,
      navPage: Math.max(0, Number(parsed.navPage || 0)),
      drafts: parsed.drafts && typeof parsed.drafts === 'object' ? parsed.drafts : {},
      dirtyDraftIds: Array.isArray(parsed.dirtyDraftIds) ? parsed.dirtyDraftIds.map(String) : [],
    };
  } catch {
    return null;
  }
}

export function writeLocalDrillSnapshot(userId: string, courseId: string, snapshot: LocalDrillSnapshot): void {
  try {
    // Strip oversized base64 images from localStorage copy if total size exceeds 1.5MB so quota never throws
    let safeDrafts = snapshot.drafts;
    let payload = JSON.stringify(snapshot);
    if (payload.length > 1_500_000) {
      safeDrafts = {};
      for (const [qid, d] of Object.entries(snapshot.drafts)) {
        safeDrafts[qid] = {
          ...d,
          userImageData: d.userImageData && d.userImageData.length < 180_000 ? d.userImageData : '',
        };
      }
      payload = JSON.stringify({ ...snapshot, drafts: safeDrafts });
    }
    setUserStorageItem(userId, getDrillStorageKey(courseId), payload);
  } catch {
    // Ignore localStorage quota exceeded gracefully; server DB remains authoritative
  }
}

export function recoveredToGradeResult(sub: DrillRecoveredSubmission): GradeResult {
  return {
    gradingStatus: sub.gradingStatus,
    gradingError: sub.gradingError || undefined,
    examId: sub.examId,
    examItemId: sub.examItemId,
    maxScore: sub.maxScore,
    isCorrect: sub.isCorrect,
    earnedScore: sub.earnedScore,
    aiFeedbackMarkdown: sub.aiFeedbackMarkdown,
    rubricBreakdown: sub.rubricBreakdown || [],
    subScores: sub.subScores && sub.subScores.length > 0 ? sub.subScores : undefined,
    knowledgeReviewMarkdown: sub.knowledgeReviewMarkdown,
    standardAnswer: sub.standardAnswer,
    explanation: sub.explanation,
    knowledgePoints: sub.knowledgePoints || [],
    attemptedAt: sub.attemptedAt,
  };
}

/**
 * Merges authoritative server drill state with fast local snapshot.
 * Guarantees:
 * 1. Submitted grading results ALWAYS come from server DB (never lost on refresh/logout/device switch).
 * 2. Newer local unsynced drafts survive offline/page-reload without overwriting newly submitted answers.
 * 3. Same-round local navigation/filter state wins ONLY if strictly newer than server `updatedAt`.
 */
export function mergeServerAndLocalDrillState(params: {
  server: DrillSessionStateResponse;
  local: LocalDrillSnapshot | null;
  initialChapterId?: string | null;
  initialKpId?: string | null;
}): {
  filters: DrillFilterState;
  questionIds: string[];
  currentQuestionId: string | null;
  lastSubmittedQuestionId: string | null;
  navPage: number;
  answers: Record<string, string>;
  photos: Record<string, string>;
  results: Record<string, GradeResult>;
  drafts: Record<string, DrillDraftItem>;
  unsyncedDraftIds: string[];
} {
  const { server, local, initialChapterId, initialKpId } = params;
  // Require explicit sessionId + roundNo match so unidentified legacy local drafts can NEVER pollute a newer round
  const sameRound = Boolean(
    local &&
      local.sessionId &&
      local.sessionId === server.sessionId &&
      local.roundNo === server.roundNo
  );
  const localIsNewer = Boolean(sameRound && local?.updatedAt && (!server.updatedAt || local.updatedAt > server.updatedAt));

  // 1. Authoritative submitted results from server DB
  const results: Record<string, GradeResult> = {};
  const answers: Record<string, string> = {};
  const photos: Record<string, string> = {};
  let lastSubmittedQuestionId: string | null = null;
  let lastSubmittedTime = '';

  for (const [qid, sub] of Object.entries(server.submissions || {})) {
    results[qid] = recoveredToGradeResult(sub);
    answers[qid] = sub.userAnswer || '';
    if (sub.userImageData) photos[qid] = sub.userImageData;
    if (sub.attemptedAt && sub.attemptedAt >= lastSubmittedTime) {
      lastSubmittedTime = sub.attemptedAt;
      lastSubmittedQuestionId = qid;
    }
  }

  // 2. Merge unsubmitted drafts (server + newer local)
  const drafts: Record<string, DrillDraftItem> = {};
  const unsyncedDraftIds = new Set<string>();

  for (const [qid, d] of Object.entries(server.drafts || {})) {
    const sub = server.submissions?.[qid];
    if (sub && sub.attemptedAt && d.updatedAt <= sub.attemptedAt) continue;
    drafts[qid] = d;
    answers[qid] = d.userAnswer;
    if (d.userImageData) photos[qid] = d.userImageData;
  }

  if (sameRound && local?.drafts) {
    for (const [qid, ld] of Object.entries(local.drafts)) {
      const sub = server.submissions?.[qid];
      if (sub && sub.attemptedAt && ld.updatedAt <= sub.attemptedAt) continue;
      const sd = drafts[qid];
      if (!sd || (ld.updatedAt && ld.updatedAt > sd.updatedAt)) {
        drafts[qid] = ld;
        answers[qid] = ld.userAnswer;
        if (ld.userImageData) photos[qid] = ld.userImageData;
        unsyncedDraftIds.add(qid);
      }
    }
    for (const dirtyId of local.dirtyDraftIds || []) {
      if (drafts[dirtyId]) unsyncedDraftIds.add(dirtyId);
    }
  }

  // 3. Filters & active question ID (respect explicit deep links from KnowledgeMap/Textbook/CommandCenter)
  let filters: DrillFilterState = {
    ...DEFAULT_DRILL_FILTERS,
    ...(localIsNewer && local?.filters ? local.filters : server.filters),
  };
  let currentQuestionId = localIsNewer && local?.currentQuestionId ? local.currentQuestionId : server.currentQuestionId;
  let navPage = localIsNewer && local ? local.navPage : server.navPage;
  const questionIds =
    localIsNewer && local && local.questionIds.length > 0 ? local.questionIds : server.questionIds || [];

  if (initialChapterId) {
    filters = { ...filters, chapterId: initialChapterId, kpId: 'all' };
    currentQuestionId = null;
    navPage = 0;
  }
  if (initialKpId) {
    filters = { ...filters, kpId: initialKpId };
    currentQuestionId = null;
    navPage = 0;
  }

  if (!currentQuestionId && lastSubmittedQuestionId && !initialChapterId && !initialKpId) {
    currentQuestionId = lastSubmittedQuestionId;
  }

  return {
    filters,
    questionIds,
    currentQuestionId,
    lastSubmittedQuestionId: lastSubmittedQuestionId || (sameRound ? local?.lastSubmittedQuestionId || null : null),
    navPage,
    answers,
    photos,
    results,
    drafts,
    unsyncedDraftIds: Array.from(unsyncedDraftIds),
  };
}

/**
 * Keeps stable question ordering across reloads even when questions are added or deleted.
 */
export function applySavedQuestionOrder(questions: Question[], savedOrderIds: string[]): Question[] {
  if (!savedOrderIds || savedOrderIds.length === 0) return questions;
  const orderIndex = new Map<string, number>();
  savedOrderIds.forEach((id, i) => orderIndex.set(id, i));
  const ordered: Question[] = [];
  const added: Question[] = [];
  for (const q of questions) {
    if (orderIndex.has(q.id)) ordered.push(q);
    else added.push(q);
  }
  ordered.sort((a, b) => (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0));
  return [...ordered, ...added];
}

export type DrillSyncState = 'idle' | 'syncing' | 'synced' | 'unsynced';

export interface DrillMetaState {
  filters: DrillFilterState;
  questionIds: string[];
  currentQuestionId: string | null;
  lastSubmittedQuestionId: string | null;
  navPage: number;
}

export interface SaveDrillPayload {
  sessionId: string;
  roundNo: number;
  version: number;
  filters: DrillFilterState;
  questionIds: string[];
  currentQuestionId: string | null;
  navPage: number;
  drafts?: Record<
    string,
    {
      userAnswer: string;
      userImageData: string;
      userDiagramCode: string;
      updatedAt: string;
    }
  >;
}

export interface SaveDrillResponse {
  ok: boolean;
  sessionId: string;
  roundNo: number;
  version: number;
  updatedAt: string;
  savedDraftIds?: string[];
}

export const DEFAULT_DRILL_BATCH_MAX_COUNT = 50;
export const DEFAULT_DRILL_BATCH_MAX_BYTES = 1_500_000;

export interface DrillPersistenceStorageAdapter {
  read: (userId: string, courseId: string) => LocalDrillSnapshot | null;
  write: (userId: string, courseId: string, snapshot: LocalDrillSnapshot) => void;
}

const defaultDrillStorageAdapter: DrillPersistenceStorageAdapter = {
  read: readLocalDrillSnapshot,
  write: writeLocalDrillSnapshot,
};

export interface DrillPersistenceCoordinatorOptions {
  userId: string;
  courseId: string;
  maxConflictRetries?: number;
  maxDraftsPerBatch?: number;
  maxBatchBytes?: number;
  storage?: DrillPersistenceStorageAdapter;
  saveToServer: (courseId: string, payload: SaveDrillPayload, signal?: AbortSignal) => Promise<SaveDrillResponse>;
  fetchLatestState: (courseId: string, signal?: AbortSignal) => Promise<DrillSessionStateResponse>;
  onSyncStateChange?: (state: DrillSyncState, meta?: { version?: number; errorMessage?: string }) => void;
  onRoundSwitched?: (freshServerState: DrillSessionStateResponse) => void;
  onServerMerged?: (freshServerState: DrillSessionStateResponse, mergedDrafts: Record<string, DrillDraftItem>) => void;
}

function extractApiErrorCode(err: unknown): string | undefined {
  if (err instanceof ApiHttpError) return err.code;
  const anyErr = err as { code?: unknown } | undefined;
  return typeof anyErr?.code === 'string' ? anyErr.code : undefined;
}

function isAbortError(err: unknown): boolean {
  const e = err as { name?: string } | undefined;
  return e?.name === 'AbortError';
}

/**
 * Pure, race-safe & round-isolated persistence coordinator for Specialized Drill.
 * Guarantees:
 * 1. Every PUT carries authoritative `(sessionId, roundNo, version)` so late requests from an archived round
 *    are rejected with 409 DRILL_ROUND_ARCHIVED and never pollute the new round.
 * 2. Per-question monotonic edit sequence (`draftEditSeq[qid]` vs `syncedDraftSeq[qid]`) ensures edits made
 *    while a save is in-flight are NEVER silently dropped when the earlier save completes.
 * 3. Resetting a round immediately aborts in-flight requests and invalidates `roundEpoch`.
 * 4. Multi-device version conflicts (`409 STALE_DRILL_VERSION`) fetch latest server state, preserve unsynced
 *    local drafts, rebase version, and retry within bounded limits.
 */
export class DrillPersistenceCoordinator {
  private readonly userId: string;
  private readonly courseId: string;
  private readonly maxConflictRetries: number;
  private readonly maxDraftsPerBatch: number;
  private readonly maxBatchBytes: number;
  private readonly storage: DrillPersistenceStorageAdapter;
  private readonly saveToServer: DrillPersistenceCoordinatorOptions['saveToServer'];
  private readonly fetchLatestState: DrillPersistenceCoordinatorOptions['fetchLatestState'];
  private readonly onSyncStateChange?: DrillPersistenceCoordinatorOptions['onSyncStateChange'];
  private readonly onRoundSwitched?: DrillPersistenceCoordinatorOptions['onRoundSwitched'];
  private readonly onServerMerged?: DrillPersistenceCoordinatorOptions['onServerMerged'];

  private sessionId = '';
  private roundNo = 1;
  private version = 1;
  private roundEpoch = 0;
  private metaEditSeq = 0;
  private syncedMetaSeq = 0;
  private draftEditSeq: Record<string, number> = {};
  private syncedDraftSeq: Record<string, number> = {};
  private drafts: Record<string, DrillDraftItem> = {};
  private meta: DrillMetaState = {
    filters: { ...DEFAULT_DRILL_FILTERS },
    questionIds: [],
    currentQuestionId: null,
    lastSubmittedQuestionId: null,
    navPage: 0,
  };
  private inFlight = false;
  private inFlightAbort: AbortController | null = null;
  private disposed = false;
  private syncState: DrillSyncState = 'idle';

  constructor(opts: DrillPersistenceCoordinatorOptions) {
    this.userId = opts.userId;
    this.courseId = opts.courseId;
    this.maxConflictRetries = Math.max(1, Math.min(5, opts.maxConflictRetries ?? 3));
    this.maxDraftsPerBatch = Math.max(1, Math.min(100, opts.maxDraftsPerBatch ?? DEFAULT_DRILL_BATCH_MAX_COUNT));
    this.maxBatchBytes = Math.max(4096, opts.maxBatchBytes ?? DEFAULT_DRILL_BATCH_MAX_BYTES);
    this.storage = opts.storage || defaultDrillStorageAdapter;
    this.saveToServer = opts.saveToServer;
    this.fetchLatestState = opts.fetchLatestState;
    this.onSyncStateChange = opts.onSyncStateChange;
    this.onRoundSwitched = opts.onRoundSwitched;
    this.onServerMerged = opts.onServerMerged;
  }

  getState() {
    return {
      sessionId: this.sessionId,
      roundNo: this.roundNo,
      version: this.version,
      roundEpoch: this.roundEpoch,
      metaEditSeq: this.metaEditSeq,
      syncedMetaSeq: this.syncedMetaSeq,
      dirtyDraftIds: this.getDirtyDraftIds(),
      hasPendingChanges: this.hasPendingChanges(),
      inFlight: this.inFlight,
      disposed: this.disposed,
      syncState: this.syncState,
      drafts: { ...this.drafts },
      meta: { ...this.meta, filters: { ...this.meta.filters }, questionIds: [...this.meta.questionIds] },
    };
  }

  getDirtyDraftIds(): string[] {
    const dirty: string[] = [];
    for (const [qid, seq] of Object.entries(this.draftEditSeq)) {
      if (seq > (this.syncedDraftSeq[qid] || 0)) {
        dirty.push(qid);
      }
    }
    return dirty;
  }

  hasPendingChanges(): boolean {
    return this.metaEditSeq > this.syncedMetaSeq || this.getDirtyDraftIds().length > 0;
  }

  dispose() {
    this.disposed = true;
    this.roundEpoch += 1;
    this.inFlightAbort?.abort();
    this.inFlightAbort = null;
  }

  /**
   * Cancels any in-flight save request and bumps `roundEpoch` BEFORE calling reset on the server
   * so late responses from the outgoing round are completely discarded.
   */
  cancelPendingForReset() {
    this.roundEpoch += 1;
    this.inFlightAbort?.abort();
    this.inFlightAbort = null;
    this.draftEditSeq = {};
    this.syncedDraftSeq = {};
    this.metaEditSeq = 0;
    this.syncedMetaSeq = 0;
  }

  hydrate(params: {
    sessionId: string;
    roundNo: number;
    version: number;
    meta: DrillMetaState;
    drafts: Record<string, DrillDraftItem>;
    unsyncedDraftIds?: string[];
  }) {
    this.roundEpoch += 1;
    this.inFlightAbort?.abort();
    this.inFlightAbort = null;
    this.sessionId = params.sessionId;
    this.roundNo = params.roundNo;
    this.version = params.version;
    this.meta = {
      filters: { ...DEFAULT_DRILL_FILTERS, ...params.meta.filters },
      questionIds: [...params.meta.questionIds],
      currentQuestionId: params.meta.currentQuestionId,
      lastSubmittedQuestionId: params.meta.lastSubmittedQuestionId,
      navPage: params.meta.navPage,
    };
    this.drafts = {};
    for (const [qid, d] of Object.entries(params.drafts)) {
      this.drafts[qid] = { ...d };
    }
    this.draftEditSeq = {};
    this.syncedDraftSeq = {};
    const unsynced = new Set(params.unsyncedDraftIds || []);
    for (const qid of unsynced) {
      this.draftEditSeq[qid] = 1;
      this.syncedDraftSeq[qid] = 0;
    }
    this.metaEditSeq = unsynced.size > 0 ? 1 : 0;
    this.syncedMetaSeq = 0;
    this.persistLocalNow();
    this.setSyncState(unsynced.size > 0 ? 'unsynced' : 'synced', { version: this.version });
  }

  recordDraftEdit(qid: string, draft: DrillDraftItem): number {
    const nextSeq = (this.draftEditSeq[qid] || 0) + 1;
    this.draftEditSeq[qid] = nextSeq;
    const isEmpty = !draft.userAnswer.trim() && !draft.userImageData.trim() && !draft.userDiagramCode.trim();
    if (isEmpty) {
      delete this.drafts[qid];
    } else {
      this.drafts[qid] = { ...draft };
    }
    this.persistLocalNow();
    return nextSeq;
  }

  recordMetaEdit(patch: Partial<DrillMetaState>): number {
    this.meta = {
      filters: patch.filters ? { ...DEFAULT_DRILL_FILTERS, ...patch.filters } : this.meta.filters,
      questionIds: patch.questionIds !== undefined ? [...patch.questionIds] : this.meta.questionIds,
      currentQuestionId: patch.currentQuestionId !== undefined ? patch.currentQuestionId : this.meta.currentQuestionId,
      lastSubmittedQuestionId:
        patch.lastSubmittedQuestionId !== undefined
          ? patch.lastSubmittedQuestionId
          : this.meta.lastSubmittedQuestionId,
      navPage: patch.navPage !== undefined ? patch.navPage : this.meta.navPage,
    };
    this.metaEditSeq += 1;
    this.persistLocalNow();
    return this.metaEditSeq;
  }

  markQuestionSubmitted(
    qid: string,
    opts?: { currentQuestionId?: string | null; questionIds?: string[] }
  ) {
    delete this.drafts[qid];
    const curSeq = this.draftEditSeq[qid] || 0;
    this.syncedDraftSeq[qid] = curSeq;
    this.meta = {
      ...this.meta,
      lastSubmittedQuestionId: qid,
      currentQuestionId: opts?.currentQuestionId !== undefined ? opts.currentQuestionId : qid,
      questionIds: opts?.questionIds !== undefined ? [...opts.questionIds] : this.meta.questionIds,
    };
    this.metaEditSeq += 1;
    this.persistLocalNow();
  }

  persistLocalNow() {
    if (!this.sessionId) return;
    this.storage.write(this.userId, this.courseId, {
      sessionId: this.sessionId,
      version: this.version,
      roundNo: this.roundNo,
      updatedAt: new Date().toISOString(),
      filters: { ...this.meta.filters },
      questionIds: [...this.meta.questionIds],
      currentQuestionId: this.meta.currentQuestionId,
      lastSubmittedQuestionId: this.meta.lastSubmittedQuestionId,
      navPage: this.meta.navPage,
      drafts: { ...this.drafts },
      dirtyDraftIds: this.getDirtyDraftIds(),
    });
  }

  buildKeepalivePayload(): SaveDrillPayload | null {
    if (this.disposed || !this.sessionId || !this.hasPendingChanges()) return null;
    // Keepalive requests have strict browser size caps (~64KB): select a safe subset without exceeding limits
    const { draftsPayload } = this.selectNextDraftBatch(Math.min(this.maxDraftsPerBatch, 20), 48_000);
    return {
      sessionId: this.sessionId,
      roundNo: this.roundNo,
      version: this.version,
      filters: { ...this.meta.filters },
      questionIds: [...this.meta.questionIds],
      currentQuestionId: this.meta.currentQuestionId,
      navPage: this.meta.navPage,
      drafts: Object.keys(draftsPayload).length > 0 ? draftsPayload : undefined,
    };
  }

  private selectNextDraftBatch(
    maxCount = this.maxDraftsPerBatch,
    maxBytes = this.maxBatchBytes
  ): {
    sentDraftSeqs: Record<string, number>;
    draftsPayload: NonNullable<SaveDrillPayload['drafts']>;
  } {
    const dirtyIds = this.getDirtyDraftIds();
    const sentDraftSeqs: Record<string, number> = {};
    const draftsPayload: NonNullable<SaveDrillPayload['drafts']> = {};
    let count = 0;
    let approxBytes = 0;

    for (const qid of dirtyIds) {
      if (count >= maxCount) break;
      const d = this.drafts[qid];
      const entry = d
        ? {
            userAnswer: d.userAnswer,
            userImageData: d.userImageData,
            userDiagramCode: d.userDiagramCode,
            updatedAt: d.updatedAt,
          }
        : { userAnswer: '', userImageData: '', userDiagramCode: '', updatedAt: new Date().toISOString() };
      const entryBytes =
        qid.length +
        entry.userAnswer.length +
        entry.userImageData.length +
        entry.userDiagramCode.length +
        entry.updatedAt.length +
        128;

      // Always allow at least 1 draft per batch even if a single large image exceeds maxBytes
      if (count > 0 && approxBytes + entryBytes > maxBytes) {
        break;
      }

      sentDraftSeqs[qid] = this.draftEditSeq[qid];
      draftsPayload[qid] = entry;
      count += 1;
      approxBytes += entryBytes;
    }

    return { sentDraftSeqs, draftsPayload };
  }

  private setSyncState(next: DrillSyncState, meta?: { version?: number; errorMessage?: string }) {
    this.syncState = next;
    if (!this.disposed) {
      this.onSyncStateChange?.(next, meta);
    }
  }

  private switchToFreshRound(fresh: DrillSessionStateResponse) {
    this.hydrate({
      sessionId: fresh.sessionId,
      roundNo: fresh.roundNo,
      version: fresh.version,
      meta: {
        filters: fresh.filters,
        questionIds: fresh.questionIds,
        currentQuestionId: fresh.currentQuestionId,
        lastSubmittedQuestionId: null,
        navPage: fresh.navPage,
      },
      drafts: fresh.drafts || {},
      unsyncedDraftIds: [],
    });
    this.onRoundSwitched?.(fresh);
  }

  /**
   * Serialized, count- and byte-bounded batch flush carrying `(sessionId, roundNo, version)`.
   * - Splits large dirty draft sets automatically into safe batches (accounting for image payload size).
   * - ONLY confirms `syncedDraftSeq[qid]` for IDs explicitly confirmed in `res.savedDraftIds`.
   * - If any batch fails mid-way, earlier confirmed batches stay confirmed while remaining drafts remain dirty for retry.
   */
  async flush(): Promise<boolean> {
    if (this.disposed || !this.sessionId) return false;
    if (this.inFlight) return false;
    if (!this.hasPendingChanges()) return true;

    this.inFlight = true;
    let conflictRetries = 0;

    try {
      while (!this.disposed && this.hasPendingChanges()) {
        const epoch = this.roundEpoch;
        const capturedSessionId = this.sessionId;
        const capturedRoundNo = this.roundNo;
        const capturedVersion = this.version;
        const capturedMetaSeq = this.metaEditSeq;

        const { sentDraftSeqs, draftsPayload } = this.selectNextDraftBatch();
        const sentIds = Object.keys(sentDraftSeqs);

        const payload: SaveDrillPayload = {
          sessionId: capturedSessionId,
          roundNo: capturedRoundNo,
          version: capturedVersion,
          filters: { ...this.meta.filters },
          questionIds: [...this.meta.questionIds],
          currentQuestionId: this.meta.currentQuestionId,
          navPage: this.meta.navPage,
          drafts: sentIds.length > 0 ? draftsPayload : undefined,
        };

        const ac = new AbortController();
        this.inFlightAbort = ac;
        this.setSyncState('syncing');

        try {
          const res = await this.saveToServer(this.courseId, payload, ac.signal);

          // Discard late response if round reset or disposed while in-flight!
          if (this.disposed || this.roundEpoch !== epoch) {
            return false;
          }

          if (res.sessionId === this.sessionId && res.roundNo === this.roundNo) {
            this.version = Math.max(this.version, res.version);
          }
          this.syncedMetaSeq = Math.max(this.syncedMetaSeq, capturedMetaSeq);

          // CRITICAL: Only confirm question IDs explicitly acknowledged by the server!
          const confirmedIds = Array.isArray(res.savedDraftIds) ? new Set(res.savedDraftIds) : null;
          let confirmedCount = 0;
          for (const [qid, sentSeq] of Object.entries(sentDraftSeqs)) {
            if (confirmedIds && !confirmedIds.has(qid)) continue;
            this.syncedDraftSeq[qid] = Math.max(this.syncedDraftSeq[qid] || 0, sentSeq);
            confirmedCount += 1;
          }

          conflictRetries = 0;
          this.persistLocalNow();

          // Safety guard against an unresponsive server returning 200 without confirming ANY sent draft ID
          if (sentIds.length > 0 && confirmedCount === 0) {
            this.setSyncState('unsynced', { errorMessage: '服务端未确认草稿保存结果，已保留本地草稿待重试' });
            return false;
          }

          if (!this.hasPendingChanges()) {
            this.setSyncState('synced', { version: this.version });
            return true;
          }
          // More batches or newer in-flight edits remain -> loop immediately with updated version!
          continue;
        } catch (err) {
          if (this.disposed || this.roundEpoch !== epoch || ac.signal.aborted || isAbortError(err)) {
            return false;
          }

          const code = extractApiErrorCode(err);

          if (code === 'DRILL_ROUND_ARCHIVED' || code === 'DRILL_SESSION_NOT_FOUND') {
            try {
              const fresh = await this.fetchLatestState(this.courseId);
              if (this.disposed || this.roundEpoch !== epoch) return false;
              this.switchToFreshRound(fresh);
            } catch {
              this.setSyncState('unsynced', { errorMessage: '当前刷题轮次已归档，请刷新同步最新轮次' });
            }
            return false;
          }

          if (code === 'STALE_DRILL_VERSION' || code === 'DRILL_RESYNC_REQUIRED') {
            conflictRetries += 1;
            if (conflictRetries > this.maxConflictRetries) {
              this.persistLocalNow();
              this.setSyncState('unsynced', { errorMessage: '多设备进度频繁冲突，已暂存本地草稿，请稍后重试' });
              return false;
            }
            try {
              const fresh = await this.fetchLatestState(this.courseId);
              if (this.disposed || this.roundEpoch !== epoch) return false;
              if (fresh.sessionId !== this.sessionId || fresh.roundNo !== this.roundNo) {
                this.switchToFreshRound(fresh);
                return false;
              }

              // Same round, newer version: rebase version and preserve unsynced local drafts
              this.version = fresh.version;
              const mergedDrafts: Record<string, DrillDraftItem> = { ...(fresh.drafts || {}) };
              const currentlyDirty = new Set(this.getDirtyDraftIds());
              for (const qid of currentlyDirty) {
                const localDraft = this.drafts[qid];
                const serverSub = fresh.submissions?.[qid];
                if (serverSub && localDraft && serverSub.attemptedAt && localDraft.updatedAt <= serverSub.attemptedAt) {
                  delete mergedDrafts[qid];
                  this.syncedDraftSeq[qid] = this.draftEditSeq[qid];
                } else if (localDraft) {
                  mergedDrafts[qid] = localDraft;
                } else {
                  delete mergedDrafts[qid];
                }
              }
              this.drafts = mergedDrafts;
              this.persistLocalNow();
              this.onServerMerged?.(fresh, { ...mergedDrafts });
              continue;
            } catch {
              this.persistLocalNow();
              this.setSyncState('unsynced', { errorMessage: '拉取最新刷题进度失败，已暂存本地' });
              return false;
            }
          }

          this.persistLocalNow();
          this.setSyncState('unsynced', { errorMessage: (err as Error)?.message || '同步失败，已暂存本地' });
          return false;
        } finally {
          if (this.inFlightAbort === ac) {
            this.inFlightAbort = null;
          }
        }
      }
      return !this.hasPendingChanges();
    } finally {
      this.inFlight = false;
    }
  }
}
