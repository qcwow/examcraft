import { ApiHttpError } from '../../../shared/api/client';
import { examDraftStorage, type ExamSnapshotData, type LocalExamDraft } from './draftStorage';

export type { ExamSnapshotData };

export type AutoSaveStatus = 'idle' | 'saving' | 'saved' | 'conflict' | 'error';

export type ConflictField = 'answer' | 'photo' | 'flag';

export interface ExamItemValues {
  answer: string;
  photo: string;
  flag: boolean;
}

export interface ExamDraftConflict {
  itemId: string;
  fields: ConflictField[];
  base: ExamItemValues;
  local: ExamItemValues;
  server: ExamItemValues;
}

export interface ThreeWayMergeResult {
  merged: ExamSnapshotData;
  conflicts: ExamDraftConflict[];
  autoMergedItemIds: string[];
}

export interface SaveProgressPayload {
  items: Array<{
    id: string;
    userAnswer: string;
    userImageData: string;
    flagged: boolean;
  }>;
  draftVersion: number;
}

export interface SaveProgressResponse {
  ok: boolean;
  draftVersion: number;
  draftUpdatedAt: string;
  remainingSeconds?: number | null;
  expiresAt?: string | null;
}

export interface LatestServerDraft {
  status: string;
  draftVersion: number;
  draftUpdatedAt: string;
  snapshot: ExamSnapshotData;
}

export type ConflictResolutionChoice = 'local' | 'server' | 'merge_text';

export interface AutoSaveCoordinatorOptions {
  examId: string;
  userId?: string;
  itemIds: string[];
  initialDraftVersion: number;
  initialDirty?: boolean;
  maxConflictRetries?: number;
  storage?: typeof examDraftStorage;
  saveToServer: (examId: string, payload: SaveProgressPayload) => Promise<SaveProgressResponse>;
  fetchLatestServerDraft?: (examId: string) => Promise<LatestServerDraft>;
  onStatusChange?: (
    status: AutoSaveStatus,
    meta?: { lastSavedIso?: string; draftVersion?: number; message?: string }
  ) => void;
  onMergedSnapshot?: (snapshot: ExamSnapshotData, serverDraftVersion: number, autoMergedItemIds: string[]) => void;
  onConflictsDetected?: (
    conflicts: ExamDraftConflict[],
    nonConflictingMerged: ExamSnapshotData,
    serverDraftVersion: number
  ) => void;
  onAlreadySubmitted?: () => void;
}

function cloneSnapshot(s: ExamSnapshotData): ExamSnapshotData {
  return {
    answers: { ...s.answers },
    photos: { ...s.photos },
    flags: { ...s.flags },
  };
}

function itemValuesOf(snapshot: ExamSnapshotData, itemId: string): ExamItemValues {
  return {
    answer: snapshot.answers[itemId] || '',
    photo: snapshot.photos[itemId] || '',
    flag: Boolean(snapshot.flags[itemId]),
  };
}

/**
 * Pure three-way merge comparing `base` (last known synced snapshot), `local` (current device edits),
 * and `server` (latest snapshot saved from another tab/device) across answer, photo, and flag fields.
 * - Independent edits on different questions or different fields are merged automatically.
 * - Divergent edits to the same question & field produce an explicit `ExamDraftConflict` preserving both sides.
 */
export function mergeExamSnapshotsThreeWay(
  itemIds: string[],
  base: ExamSnapshotData,
  local: ExamSnapshotData,
  server: ExamSnapshotData
): ThreeWayMergeResult {
  const merged: ExamSnapshotData = { answers: {}, photos: {}, flags: {} };
  const conflicts: ExamDraftConflict[] = [];
  const autoMergedItemIds: string[] = [];

  for (const id of itemIds) {
    const b = itemValuesOf(base, id);
    const l = itemValuesOf(local, id);
    const s = itemValuesOf(server, id);
    const conflictFields: ConflictField[] = [];
    let autoMerged = false;

    // 1. Text answer
    const localAnsChanged = l.answer !== b.answer;
    const serverAnsChanged = s.answer !== b.answer;
    if (!localAnsChanged) {
      merged.answers[id] = s.answer;
      if (serverAnsChanged) autoMerged = true;
    } else if (!serverAnsChanged || l.answer === s.answer) {
      merged.answers[id] = l.answer;
      if (localAnsChanged && !serverAnsChanged) autoMerged = true;
    } else {
      merged.answers[id] = l.answer; // Keep local in draft until user resolves
      conflictFields.push('answer');
    }

    // 2. Photo attachment
    const localPhotoChanged = l.photo !== b.photo;
    const serverPhotoChanged = s.photo !== b.photo;
    if (!localPhotoChanged) {
      merged.photos[id] = s.photo;
      if (serverPhotoChanged) autoMerged = true;
    } else if (!serverPhotoChanged || l.photo === s.photo) {
      merged.photos[id] = l.photo;
      if (localPhotoChanged && !serverPhotoChanged) autoMerged = true;
    } else {
      merged.photos[id] = l.photo;
      conflictFields.push('photo');
    }

    // 3. Flagged marker
    const localFlagChanged = l.flag !== b.flag;
    const serverFlagChanged = s.flag !== b.flag;
    if (!localFlagChanged) {
      merged.flags[id] = s.flag;
      if (serverFlagChanged) autoMerged = true;
    } else if (!serverFlagChanged || l.flag === s.flag) {
      merged.flags[id] = l.flag;
      if (localFlagChanged && !serverFlagChanged) autoMerged = true;
    } else {
      merged.flags[id] = l.flag;
      conflictFields.push('flag');
    }

    if (conflictFields.length > 0) {
      conflicts.push({ itemId: id, fields: conflictFields, base: b, local: l, server: s });
    } else if (autoMerged) {
      autoMergedItemIds.push(id);
    }
  }

  return { merged, conflicts, autoMergedItemIds };
}

function extractErrorInfo(err: unknown): { code?: string; payload?: Record<string, unknown> } {
  if (err instanceof ApiHttpError) {
    return { code: err.code, payload: err.payload };
  }
  const anyErr = err as { code?: string; payload?: Record<string, unknown> } | undefined;
  return {
    code: typeof anyErr?.code === 'string' ? anyErr.code : undefined,
    payload: anyErr?.payload && typeof anyErr.payload === 'object' ? anyErr.payload : undefined,
  };
}

/**
 * Race-safe & Multi-Device Conflict-Aware Mock Exam Auto-Save Coordinator:
 * - Tracks monotonic `localEditSeq`, last-synced `baseSnapshot`, and dirty field diffs.
 * - Uses real `ApiHttpError.payload` contract (never `.details`).
 * - Immune to client device clock skew (version-based concurrency, never compares local clock to server clock).
 * - On `409 STALE_DRAFT`, fetches latest server draft and performs 3-way merge:
 *   - Non-conflicting edits across different questions auto-merge & retry (bounded by `maxConflictRetries`).
 *   - Same-question conflicting edits pause auto-save and surface both versions for explicit user resolution.
 * - Supports `pauseForSubmit()` / `resumeAfterFailedSubmit()` so failed submissions recover seamlessly.
 */
export class ExamAutoSaveCoordinator {
  private readonly examId: string;
  private readonly userId?: string;
  private readonly itemIds: string[];
  private readonly maxConflictRetries: number;
  private readonly storage: typeof examDraftStorage;
  private readonly saveToServer: AutoSaveCoordinatorOptions['saveToServer'];
  private readonly fetchLatestServerDraft?: AutoSaveCoordinatorOptions['fetchLatestServerDraft'];
  private readonly onStatusChange?: AutoSaveCoordinatorOptions['onStatusChange'];
  private readonly onMergedSnapshot?: AutoSaveCoordinatorOptions['onMergedSnapshot'];
  private readonly onConflictsDetected?: AutoSaveCoordinatorOptions['onConflictsDetected'];
  private readonly onAlreadySubmitted?: AutoSaveCoordinatorOptions['onAlreadySubmitted'];

  private localEditSeq = 0;
  private syncedEditSeq = 0;
  private serverDraftVersion = 0;
  private baseSnapshot: ExamSnapshotData = { answers: {}, photos: {}, flags: {} };
  private latestSnapshot: ExamSnapshotData = { answers: {}, photos: {}, flags: {} };
  private activeConflicts: ExamDraftConflict[] = [];
  private inFlight = false;
  private pausedForSubmit = false;
  private disposed = false;
  private status: AutoSaveStatus = 'idle';

  constructor(opts: AutoSaveCoordinatorOptions) {
    this.examId = opts.examId;
    this.userId = opts.userId;
    this.itemIds = opts.itemIds;
    this.serverDraftVersion = opts.initialDraftVersion;
    this.maxConflictRetries = Math.max(1, Math.min(5, opts.maxConflictRetries ?? 3));
    this.storage = opts.storage || examDraftStorage;
    this.saveToServer = opts.saveToServer;
    this.fetchLatestServerDraft = opts.fetchLatestServerDraft;
    this.onStatusChange = opts.onStatusChange;
    this.onMergedSnapshot = opts.onMergedSnapshot;
    this.onConflictsDetected = opts.onConflictsDetected;
    this.onAlreadySubmitted = opts.onAlreadySubmitted;
    if (opts.initialDirty) {
      this.localEditSeq = 1;
      this.status = 'error';
    }
  }

  getState() {
    return {
      localEditSeq: this.localEditSeq,
      syncedEditSeq: this.syncedEditSeq,
      serverDraftVersion: this.serverDraftVersion,
      dirty: this.localEditSeq > this.syncedEditSeq,
      inFlight: this.inFlight,
      pausedForSubmit: this.pausedForSubmit,
      disposed: this.disposed,
      hasConflicts: this.activeConflicts.length > 0,
      conflicts: this.activeConflicts,
      status: this.status,
    };
  }

  getLatestSnapshot(): ExamSnapshotData {
    return cloneSnapshot(this.latestSnapshot);
  }

  getBaseSnapshot(): ExamSnapshotData {
    return cloneSnapshot(this.baseSnapshot);
  }

  dispose() {
    this.disposed = true;
  }

  /**
   * Suspends automatic flushes while a submit request is in flight WITHOUT destroying coordinator state
   * and persists the latest local snapshot so a network failure during submit never loses answers.
   */
  pauseForSubmit() {
    this.pausedForSubmit = true;
    this.persistCurrentLocalDraft();
  }

  /**
   * Resumes automatic and manual saving after a failed or offline submission attempt.
   */
  resumeAfterFailedSubmit() {
    if (this.disposed) return;
    this.pausedForSubmit = false;
    this.persistCurrentLocalDraft();
  }

  /**
   * Hydrates base & current snapshots from server/offline recovery.
   */
  hydrate(
    currentSnapshot: ExamSnapshotData,
    serverDraftVersion: number,
    options?: { markDirty?: boolean; baseSnapshot?: ExamSnapshotData; initialConflicts?: ExamDraftConflict[] }
  ) {
    this.latestSnapshot = cloneSnapshot(currentSnapshot);
    this.baseSnapshot = cloneSnapshot(options?.baseSnapshot || currentSnapshot);
    this.serverDraftVersion = serverDraftVersion;
    this.activeConflicts = options?.initialConflicts ? [...options.initialConflicts] : [];
    if (this.activeConflicts.length > 0) {
      this.localEditSeq = Math.max(1, this.syncedEditSeq + 1);
      this.setStatus('conflict', { draftVersion: serverDraftVersion });
    } else if (options?.markDirty) {
      this.localEditSeq = Math.max(1, this.syncedEditSeq + 1);
    } else {
      this.syncedEditSeq = this.localEditSeq;
    }
  }

  private persistCurrentLocalDraft() {
    const draft: LocalExamDraft = {
      examId: this.examId,
      localEditSeq: this.localEditSeq,
      draftVersion: this.serverDraftVersion,
      baseDraftVersion: this.serverDraftVersion,
      baseSnapshot: cloneSnapshot(this.baseSnapshot),
      updatedAt: new Date().toISOString(),
      answers: { ...this.latestSnapshot.answers },
      photos: { ...this.latestSnapshot.photos },
      flags: { ...this.latestSnapshot.flags },
    };
    this.storage.save(this.userId, draft);
  }

  /**
   * Records a user edit, bumps `localEditSeq`, and synchronously persists the newest local snapshot.
   */
  recordEdit(snapshot: ExamSnapshotData): number {
    this.localEditSeq += 1;
    this.latestSnapshot = cloneSnapshot(snapshot);
    this.persistCurrentLocalDraft();
    return this.localEditSeq;
  }

  /**
   * Resolves all active same-question conflicts according to the user's explicit choices and syncs cleanly.
   */
  async resolveConflicts(choices: Record<string, ConflictResolutionChoice>): Promise<{
    resolvedSnapshot: ExamSnapshotData;
    synced: boolean;
  }> {
    const next = cloneSnapshot(this.latestSnapshot);
    for (const conflict of this.activeConflicts) {
      const choice = choices[conflict.itemId] || 'local';
      if (choice === 'server') {
        next.answers[conflict.itemId] = conflict.server.answer;
        next.photos[conflict.itemId] = conflict.server.photo;
        next.flags[conflict.itemId] = conflict.server.flag;
      } else if (choice === 'merge_text') {
        const lText = conflict.local.answer.trim();
        const sText = conflict.server.answer.trim();
        next.answers[conflict.itemId] =
          lText && sText && lText !== sText
            ? `${lText}\n\n---\n【另一设备/页面版本】\n${sText}`
            : lText || sText;
        next.photos[conflict.itemId] = conflict.local.photo || conflict.server.photo;
        next.flags[conflict.itemId] = conflict.local.flag || conflict.server.flag;
      } else {
        // 'local': keep local values explicitly
        next.answers[conflict.itemId] = conflict.local.answer;
        next.photos[conflict.itemId] = conflict.local.photo;
        next.flags[conflict.itemId] = conflict.local.flag;
      }
    }

    this.activeConflicts = [];
    this.localEditSeq += 1;
    this.latestSnapshot = next;
    this.persistCurrentLocalDraft();
    this.onMergedSnapshot?.(cloneSnapshot(next), this.serverDraftVersion, []);
    const synced = await this.flush();
    return { resolvedSnapshot: cloneSnapshot(next), synced };
  }

  private setStatus(
    next: AutoSaveStatus,
    meta?: { lastSavedIso?: string; draftVersion?: number; message?: string }
  ) {
    this.status = next;
    if (!this.disposed) {
      this.onStatusChange?.(next, meta);
    }
  }

  /**
   * Serialized flush to server.
   * Never drops newer local edits when an older request finishes, and performs bounded 3-way conflict resolution.
   */
  async flush(): Promise<boolean> {
    if (this.disposed || this.pausedForSubmit) return false;
    if (this.activeConflicts.length > 0) {
      this.setStatus('conflict', { draftVersion: this.serverDraftVersion });
      return false;
    }
    if (this.inFlight) return false;

    this.inFlight = true;
    let conflictRetries = 0;

    try {
      while (!this.disposed && !this.pausedForSubmit) {
        if (this.activeConflicts.length > 0) {
          this.setStatus('conflict', { draftVersion: this.serverDraftVersion });
          return false;
        }

        const capturedSeq = this.localEditSeq;
        const capturedSnapshot = cloneSnapshot(this.latestSnapshot);
        this.persistCurrentLocalDraft();
        this.setStatus('saving');

        try {
          const res = await this.saveToServer(this.examId, {
            items: this.itemIds.map((id) => ({
              id,
              userAnswer: capturedSnapshot.answers[id] || '',
              userImageData: capturedSnapshot.photos[id] || '',
              flagged: Boolean(capturedSnapshot.flags[id]),
            })),
            draftVersion: this.serverDraftVersion,
          });

          if (this.disposed) return false;

          if (res.draftVersion >= this.serverDraftVersion) {
            this.serverDraftVersion = res.draftVersion;
          }
          if (capturedSeq > this.syncedEditSeq) {
            this.syncedEditSeq = capturedSeq;
            // Base snapshot advances to the exact snapshot confirmed saved by the server!
            this.baseSnapshot = cloneSnapshot(capturedSnapshot);
          }

          conflictRetries = 0;

          if (this.localEditSeq === this.syncedEditSeq) {
            this.storage.clearIfEditSeqMatches(this.userId, this.examId, capturedSeq);
            this.setStatus('saved', { lastSavedIso: res.draftUpdatedAt, draftVersion: this.serverDraftVersion });
            return true;
          }

          // Newer local edits arrived while in-flight -> persist updated baseSnapshot & immediately sync latest!
          this.persistCurrentLocalDraft();
          continue;
        } catch (err) {
          const { code } = extractErrorInfo(err);

          if (code === 'EXAM_ALREADY_SUBMITTED') {
            this.syncedEditSeq = this.localEditSeq;
            this.activeConflicts = [];
            this.storage.clear(this.userId, this.examId);
            this.setStatus('saved');
            this.onAlreadySubmitted?.();
            return false;
          }

          if (code === 'STALE_DRAFT') {
            conflictRetries += 1;
            if (conflictRetries > this.maxConflictRetries || !this.fetchLatestServerDraft) {
              this.persistCurrentLocalDraft();
              this.setStatus('error', {
                message: '草稿版本持续冲突，已保留本地草稿，请刷新页面或手动保存重试。',
              });
              return false;
            }

            try {
              const latest = await this.fetchLatestServerDraft(this.examId);
              if (this.disposed) return false;

              if (latest.status !== 'in_progress') {
                this.syncedEditSeq = this.localEditSeq;
                this.activeConflicts = [];
                this.storage.clear(this.userId, this.examId);
                this.setStatus('saved');
                this.onAlreadySubmitted?.();
                return false;
              }

              // Merge against LATEST local snapshot (even if user typed more while fetching!)
              const mergeRes = mergeExamSnapshotsThreeWay(
                this.itemIds,
                this.baseSnapshot,
                this.latestSnapshot,
                latest.snapshot
              );

              // Advance base to latest server version so subsequent diff is accurate
              this.baseSnapshot = cloneSnapshot(latest.snapshot);
              this.serverDraftVersion = latest.draftVersion;
              this.latestSnapshot = cloneSnapshot(mergeRes.merged);

              if (mergeRes.conflicts.length > 0) {
                this.activeConflicts = mergeRes.conflicts;
                this.persistCurrentLocalDraft();
                this.setStatus('conflict', {
                  draftVersion: latest.draftVersion,
                  message: `检测到 ${mergeRes.conflicts.length} 道题在另一页面或设备同时被修改，请选择保留版本。`,
                });
                this.onConflictsDetected?.(mergeRes.conflicts, cloneSnapshot(mergeRes.merged), latest.draftVersion);
                return false;
              }

              // Zero same-question conflicts -> notify UI of merged other-tab edits and retry save!
              this.localEditSeq += 1;
              this.persistCurrentLocalDraft();
              this.onMergedSnapshot?.(
                cloneSnapshot(mergeRes.merged),
                latest.draftVersion,
                mergeRes.autoMergedItemIds
              );
              continue;
            } catch {
              this.persistCurrentLocalDraft();
              this.setStatus('error', { message: '拉取最新草稿失败，已保留本地答案。' });
              return false;
            }
          }

          this.persistCurrentLocalDraft();
          this.setStatus('error');
          return false;
        }
      }
      return false;
    } finally {
      this.inFlight = false;
    }
  }
}
