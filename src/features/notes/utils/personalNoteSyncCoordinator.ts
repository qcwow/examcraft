import type {
  LocalStorageWriteResult,
  PersonalNoteConflictInfo,
  PersonalNoteDetail,
  StoredLocalPersonalNoteRecord,
} from '../../../../shared/contracts/index.ts';
import {
  analyzeAndMergePersonalNotes,
  notesStructurallyEqual,
} from './personalNoteMerge.ts';

export type PersonalNoteCoordinatorSyncStatus =
  | 'idle'
  | 'loading'
  | 'saved'
  | 'local_saved'
  | 'syncing'
  | 'offline'
  | 'conflict'
  | 'error';

export type PersonalNoteConflictResolutionStrategy =
  | 'keep_server'
  | 'overwrite_server'
  | 'safe_merge'
  | 'save_conflict_copy';

export interface PersonalNoteSyncAdapter {
  fetchNote: () => Promise<PersonalNoteDetail | null>;
  saveNote: (
    note: PersonalNoteDetail,
    options: {
      expectedRevision?: number;
      force?: boolean;
      createConflictCopy?: boolean;
    }
  ) => Promise<{ ok: true; note: PersonalNoteDetail; conflictCopy?: PersonalNoteDetail }>;
  loadLocal: (userId: string, noteId: string) => Promise<StoredLocalPersonalNoteRecord | null>;
  saveLocal: (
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
  ) => Promise<LocalStorageWriteResult>;
  isOnline?: () => boolean;
  onServerSaved?: (note: PersonalNoteDetail, conflictCopy?: PersonalNoteDetail) => void;
}

export interface PersonalNoteCoordinatorSnapshot {
  note: PersonalNoteDetail | null;
  syncStatus: PersonalNoteCoordinatorSyncStatus;
  syncError: string;
  storageWarning: string;
  conflictInfo: PersonalNoteConflictInfo | null;
  editSeq: number;
  savedSeq: number;
  baseRevision: number;
  isDirty: boolean;
}

interface HttpConflictLikeError {
  status?: number;
  payload?: { serverNote?: PersonalNoteDetail };
  message?: string;
}

function isConflictError(err: unknown): err is HttpConflictLikeError {
  return Boolean(err && typeof err === 'object' && (err as HttpConflictLikeError).status === 409);
}

const MAX_AUTO_MERGE_RETRIES = 2;

export class PersonalNoteSyncCoordinator {
  private readonly userId: string;
  private readonly adapter: PersonalNoteSyncAdapter;
  private readonly listeners = new Set<(snap: PersonalNoteCoordinatorSnapshot) => void>();

  private note: PersonalNoteDetail | null = null;
  private syncStatus: PersonalNoteCoordinatorSyncStatus = 'idle';
  private syncError = '';
  private storageWarning = '';
  private conflictInfo: PersonalNoteConflictInfo | null = null;

  private editSeq = 0;
  private savedSeq = 0;
  private baseRevision = 1;
  private baseNote: PersonalNoteDetail | null = null;
  private autoMergeRetries = 0;

  private inFlightPromise: Promise<PersonalNoteDetail | null> | null = null;
  private pendingResync = false;
  private disposed = false;

  constructor(params: {
    userId: string;
    initialNote?: PersonalNoteDetail | null;
    adapter: PersonalNoteSyncAdapter;
  }) {
    this.userId = params.userId;
    this.adapter = params.adapter;
    if (params.initialNote) {
      this.note = structuredClone(params.initialNote);
      this.baseRevision = params.initialNote.revision;
      this.baseNote = structuredClone(params.initialNote);
    }
  }

  subscribe(listener: (snap: PersonalNoteCoordinatorSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): PersonalNoteCoordinatorSnapshot {
    return {
      note: this.note,
      syncStatus: this.syncStatus,
      syncError: this.syncError,
      storageWarning: this.storageWarning,
      conflictInfo: this.conflictInfo,
      editSeq: this.editSeq,
      savedSeq: this.savedSeq,
      baseRevision: this.baseRevision,
      isDirty: this.editSeq > this.savedSeq,
    };
  }

  private emit() {
    if (this.disposed) return;
    const snap = this.getSnapshot();
    for (const fn of this.listeners) fn(snap);
  }

  private checkOnline(): boolean {
    if (this.adapter.isOnline) return this.adapter.isOnline();
    const nav = (globalThis as { navigator?: { onLine?: boolean } }).navigator;
    if (nav && nav.onLine === false) return false;
    return true;
  }

  private async persistLocal(dirtyOverride?: boolean): Promise<LocalStorageWriteResult> {
    if (!this.note?.id) return { ok: true, backend: 'none' };
    const dirty = dirtyOverride !== undefined ? dirtyOverride : this.editSeq > this.savedSeq;
    const res = await this.adapter.saveLocal(this.userId, this.note, dirty, {
      baseRevision: this.baseRevision,
      baseNote: this.baseNote,
      editSeq: this.editSeq,
      savedSeq: this.savedSeq,
      conflictServerNote: this.conflictInfo?.serverNote ?? null,
      conflictReasons: this.conflictInfo?.reasons,
    });
    if (!res.ok) {
      this.storageWarning = res.error || '本地离线草稿保存失败';
      this.emit();
    } else if (this.storageWarning) {
      this.storageWarning = '';
      this.emit();
    }
    return res;
  }

  /**
   * Hydrates note using `baseRevision` + `dirty` state (NEVER local clock timestamps!).
   */
  async hydrate(options?: {
    fallbackNoteId?: string | null;
    transformLoaded?: (note: PersonalNoteDetail) => { note: PersonalNoteDetail; markDirty: boolean };
  }): Promise<PersonalNoteCoordinatorSnapshot> {
    this.syncStatus = 'loading';
    this.syncError = '';
    this.emit();

    let serverNote: PersonalNoteDetail | null = null;
    let serverReachable = true;
    try {
      if (!this.checkOnline()) {
        serverReachable = false;
      } else {
        serverNote = await this.adapter.fetchNote();
      }
    } catch (err) {
      serverReachable = false;
      this.syncError = (err as Error)?.message || '加载个人笔记失败';
    }

    if (this.disposed) return this.getSnapshot();

    const lookupId = serverNote?.id || options?.fallbackNoteId || null;
    const cached = lookupId ? await this.adapter.loadLocal(this.userId, lookupId).catch(() => null) : null;

    if (this.disposed) return this.getSnapshot();

    if (!serverReachable) {
      if (cached?.note) {
        this.note = structuredClone(cached.note);
        this.baseRevision = cached.baseRevision;
        this.baseNote = cached.baseNote ? structuredClone(cached.baseNote) : null;
        this.editSeq = cached.dirty ? Math.max(1, cached.editSeq) : 0;
        this.savedSeq = cached.dirty ? Math.min(cached.savedSeq, this.editSeq - 1) : 0;
        if (cached.conflictServerNote) {
          const analysis = analyzeAndMergePersonalNotes(this.baseNote, this.note, cached.conflictServerNote);
          this.conflictInfo = {
            localNote: structuredClone(this.note),
            serverNote: structuredClone(cached.conflictServerNote),
            baseNote: this.baseNote ? structuredClone(this.baseNote) : null,
            canSafeMerge: analysis.canSafeMerge,
            mergedNote: analysis.mergedNote,
            reasons: cached.conflictReasons?.length ? cached.conflictReasons : analysis.reasons,
            detectedAt: cached.savedAt,
          };
          this.syncStatus = 'conflict';
          this.syncError = '存在未解决的多端笔记冲突（离线）';
        } else {
          this.syncStatus = this.checkOnline() ? 'error' : 'offline';
          this.syncError = this.checkOnline()
            ? '网络异常，已从本地缓存恢复笔记'
            : '离线模式：已从本地缓存恢复笔记';
        }
      } else {
        this.syncStatus = this.checkOnline() ? 'error' : 'offline';
        if (!this.syncError) {
          this.syncError = this.checkOnline() ? '加载个人笔记失败' : '离线模式且本机无缓存';
        }
      }
      this.emit();
      return this.getSnapshot();
    }

    if (!serverNote) {
      this.note = null;
      this.syncStatus = 'idle';
      this.emit();
      return this.getSnapshot();
    }

    let shouldSyncUp = false;

    if (cached?.conflictServerNote) {
      // Unresolved conflict persisted before page refresh -> re-evaluate against latest serverNote
      this.note = structuredClone(cached.note);
      this.baseRevision = cached.baseRevision;
      this.baseNote = cached.baseNote ? structuredClone(cached.baseNote) : null;
      this.editSeq = Math.max(1, cached.editSeq);
      this.savedSeq = Math.min(cached.savedSeq, this.editSeq - 1);
      const analysis = analyzeAndMergePersonalNotes(this.baseNote, this.note, serverNote);
      if (analysis.identical) {
        this.note = structuredClone(serverNote);
        this.baseRevision = serverNote.revision;
        this.baseNote = structuredClone(serverNote);
        this.savedSeq = this.editSeq;
        this.conflictInfo = null;
        this.syncStatus = 'saved';
        await this.persistLocal(false);
      } else {
        this.conflictInfo = {
          localNote: structuredClone(this.note),
          serverNote: structuredClone(serverNote),
          baseNote: this.baseNote ? structuredClone(this.baseNote) : null,
          canSafeMerge: analysis.canSafeMerge,
          mergedNote: analysis.mergedNote,
          reasons: analysis.reasons.length ? analysis.reasons : cached.conflictReasons || ['多端编辑冲突'],
          detectedAt: new Date().toISOString(),
        };
        this.syncStatus = 'conflict';
        this.syncError = '检测到未解决的多端笔记冲突，请选择处理方式';
        await this.persistLocal(true);
      }
    } else if (cached?.dirty) {
      if (notesStructurallyEqual(cached.note, serverNote)) {
        this.note = structuredClone(serverNote);
        this.baseRevision = serverNote.revision;
        this.baseNote = structuredClone(serverNote);
        this.editSeq = 0;
        this.savedSeq = 0;
        this.conflictInfo = null;
        this.syncStatus = 'saved';
        await this.persistLocal(false);
      } else if (cached.baseRevision === serverNote.revision) {
        // Strictly ahead on same revision (offline edits!) -> keep local & sync up
        this.note = { ...structuredClone(cached.note), revision: serverNote.revision };
        this.baseRevision = serverNote.revision;
        this.baseNote = cached.baseNote ? structuredClone(cached.baseNote) : structuredClone(serverNote);
        this.editSeq = Math.max(1, cached.editSeq);
        this.savedSeq = 0;
        this.conflictInfo = null;
        this.syncStatus = 'local_saved';
        shouldSyncUp = true;
      } else {
        // Server advanced while local had unsynced edits -> run 3-way merge!
        const analysis = analyzeAndMergePersonalNotes(cached.baseNote, cached.note, serverNote);
        if (analysis.canSafeMerge && analysis.mergedNote) {
          this.note = analysis.mergedNote;
          this.baseRevision = serverNote.revision;
          this.baseNote = structuredClone(serverNote);
          this.editSeq = Math.max(1, cached.editSeq) + 1;
          this.savedSeq = 0;
          this.conflictInfo = null;
          this.syncStatus = 'local_saved';
          await this.persistLocal(true);
          shouldSyncUp = true;
        } else {
          this.note = structuredClone(cached.note);
          this.baseRevision = cached.baseRevision;
          this.baseNote = cached.baseNote ? structuredClone(cached.baseNote) : null;
          this.editSeq = Math.max(1, cached.editSeq);
          this.savedSeq = 0;
          this.conflictInfo = {
            localNote: structuredClone(cached.note),
            serverNote: structuredClone(serverNote),
            baseNote: this.baseNote ? structuredClone(this.baseNote) : null,
            canSafeMerge: false,
            mergedNote: null,
            reasons: analysis.reasons,
            detectedAt: new Date().toISOString(),
          };
          this.syncStatus = 'conflict';
          this.syncError = '另一设备已更新笔记，与本地未同步修改存在冲突';
          await this.persistLocal(true);
        }
      }
    } else {
      this.note = structuredClone(serverNote);
      this.baseRevision = serverNote.revision;
      this.baseNote = structuredClone(serverNote);
      this.editSeq = 0;
      this.savedSeq = 0;
      this.conflictInfo = null;
      this.syncStatus = 'saved';
      await this.persistLocal(false);
    }

    if (this.note && options?.transformLoaded && !this.conflictInfo) {
      const transformed = options.transformLoaded(this.note);
      this.note = transformed.note;
      if (transformed.markDirty) {
        this.editSeq += 1;
        this.syncStatus = 'local_saved';
        await this.persistLocal(true);
        shouldSyncUp = true;
      }
    }

    this.emit();
    if (shouldSyncUp) {
      void this.syncNow();
    }
    return this.getSnapshot();
  }

  /**
   * Records a local text/block/metadata/handwriting edit without losing in-flight tracking.
   */
  recordLocalEdit(nextNote: PersonalNoteDetail): number {
    this.note = {
      ...nextNote,
      revision: this.baseRevision,
    };
    this.editSeq += 1;
    if (this.conflictInfo) {
      const analysis = analyzeAndMergePersonalNotes(this.baseNote, this.note, this.conflictInfo.serverNote);
      this.conflictInfo = {
        ...this.conflictInfo,
        localNote: structuredClone(this.note),
        canSafeMerge: analysis.canSafeMerge,
        mergedNote: analysis.mergedNote,
        reasons: analysis.reasons,
      };
    } else if (!this.checkOnline()) {
      this.syncStatus = 'offline';
      this.syncError = '离线状态，笔记已保存至本地';
    } else if (this.syncStatus !== 'syncing') {
      this.syncStatus = 'local_saved';
      this.syncError = '';
    }
    this.emit();
    return this.editSeq;
  }

  /** Updates active page index locally without marking content dirty. */
  selectActivePage(pageId: string): void {
    if (!this.note?.handwritingDoc) return;
    const idx = this.note.handwritingDoc.pages.findIndex((p) => p.id === pageId);
    if (idx < 0) return;
    this.note = {
      ...this.note,
      handwritingDoc: { ...this.note.handwritingDoc, activePageId: pageId },
      lastPageIndex: idx,
    };
    this.emit();
    void this.persistLocal();
  }

  async persistLocalNow(): Promise<LocalStorageWriteResult> {
    return this.persistLocal();
  }

  /**
   * Handles concurrent external updates from Global AI `save_personal_note`, Scratchpad Transfer,
   * or another modal editing the same note.
   * - If user has NO unsaved local edits -> cleanly adopts `incomingNote`.
   * - If user IS actively editing -> runs 3-way merge so AI-appended blocks & user's manual typing
   *   are BOTH preserved seamlessly! Only shows conflict if both edited the exact same block.
   */
  async applyExternalServerUpdate(incomingNote: PersonalNoteDetail): Promise<'adopted' | 'merged' | 'conflict' | 'ignored'> {
    if (this.note && this.note.id !== incomingNote.id) return 'ignored';
    if (incomingNote.revision <= this.baseRevision && this.note && notesStructurallyEqual(this.note, incomingNote)) {
      return 'ignored';
    }

    if (!this.note || this.editSeq <= this.savedSeq) {
      this.note = structuredClone(incomingNote);
      this.baseRevision = incomingNote.revision;
      this.baseNote = structuredClone(incomingNote);
      this.editSeq = 0;
      this.savedSeq = 0;
      this.conflictInfo = null;
      this.syncStatus = 'saved';
      this.syncError = '';
      await this.persistLocal(false);
      this.emit();
      return 'adopted';
    }

    // User has unsaved local edits while AI or another surface saved a new revision!
    const analysis = analyzeAndMergePersonalNotes(this.baseNote, this.note, incomingNote);
    if (analysis.identical) {
      this.note = structuredClone(incomingNote);
      this.baseRevision = incomingNote.revision;
      this.baseNote = structuredClone(incomingNote);
      this.savedSeq = this.editSeq;
      this.conflictInfo = null;
      this.syncStatus = 'saved';
      await this.persistLocal(false);
      this.emit();
      return 'adopted';
    }

    if (analysis.canSafeMerge && analysis.mergedNote) {
      this.note = analysis.mergedNote;
      this.baseRevision = incomingNote.revision;
      this.baseNote = structuredClone(incomingNote);
      this.editSeq += 1;
      this.conflictInfo = null;
      this.syncStatus = 'local_saved';
      await this.persistLocal(true);
      this.emit();
      void this.syncNow();
      return 'merged';
    }

    this.conflictInfo = {
      localNote: structuredClone(this.note),
      serverNote: structuredClone(incomingNote),
      baseNote: this.baseNote ? structuredClone(this.baseNote) : null,
      canSafeMerge: false,
      mergedNote: null,
      reasons: analysis.reasons,
      detectedAt: new Date().toISOString(),
    };
    this.syncStatus = 'conflict';
    this.syncError = '检测到外部更新与本地编辑冲突，已保护你的当前输入';
    await this.persistLocal(true);
    this.emit();
    return 'conflict';
  }

  /**
   * Single-flight serialized sync loop.
   * Guarantees:
   * 1. At most one HTTP PUT in-flight per note at a time (eliminating out-of-order responses!).
   * 2. If user continues typing during a 3s save, the older 200 response NEVER overwrites newer text/ink;
   *    only `baseRevision`, `baseNote`, and `savedSeq` advance, status stays non-`saved`, and a follow-up sync runs!
   * 3. On 409 conflict, attempts safe 3-way merge (e.g. concurrent AI append or disjoint page) or enters `'conflict'`
   *    without ever silently calling `force: true`.
   */
  async syncNow(): Promise<PersonalNoteDetail | null> {
    if (!this.note || this.conflictInfo) return null;
    if (this.editSeq <= this.savedSeq) return this.note;

    if (this.inFlightPromise) {
      this.pendingResync = true;
      return this.inFlightPromise;
    }

    const runLoop = async (): Promise<PersonalNoteDetail | null> => {
      let lastNote: PersonalNoteDetail | null = this.note;
      try {
        while (this.note && this.editSeq > this.savedSeq && !this.conflictInfo) {
          this.pendingResync = false;
          await this.persistLocal(true);

          if (!this.checkOnline()) {
            this.syncStatus = 'offline';
            this.syncError = '离线状态，笔记已保存至本地';
            this.emit();
            return null;
          }

          const sentSeq = this.editSeq;
          const sentNote = structuredClone(this.note);
          const expectedRevision = this.baseRevision;

          this.syncStatus = 'syncing';
          this.syncError = '';
          this.emit();

          try {
            const res = await this.adapter.saveNote(sentNote, {
              expectedRevision,
              force: false,
            });
            this.autoMergeRetries = 0;

            // Advance confirmed baseline to the exact snapshot accepted by server!
            this.baseRevision = res.note.revision;
            this.baseNote = { ...sentNote, id: res.note.id, revision: res.note.revision };
            this.savedSeq = Math.max(this.savedSeq, sentSeq);
            lastNote = res.note;

            if (this.editSeq > sentSeq && this.note) {
              // User continued editing while this save was in-flight!
              // Preserve ALL newer local blocks, title, and handwriting — ONLY advance server id & revision!
              this.note = {
                ...this.note,
                id: res.note.id,
                revision: res.note.revision,
              };
              this.syncStatus = 'local_saved';
              await this.persistLocal(true);
              this.emit();
              continue;
            }

            // No newer edits during in-flight save -> cleanly adopt canonical server note!
            this.note = structuredClone(res.note);
            this.syncStatus = 'saved';
            this.syncError = '';
            await this.persistLocal(false);
            this.adapter.onServerSaved?.(res.note);
            this.emit();
          } catch (err) {
            if (isConflictError(err)) {
              let serverNote = err.payload?.serverNote || null;
              if (!serverNote) {
                try {
                  serverNote = await this.adapter.fetchNote();
                } catch {
                  serverNote = null;
                }
              }

              if (serverNote && this.note) {
                const analysis = analyzeAndMergePersonalNotes(this.baseNote, this.note, serverNote);
                if (analysis.identical) {
                  this.note = structuredClone(serverNote);
                  this.baseRevision = serverNote.revision;
                  this.baseNote = structuredClone(serverNote);
                  this.savedSeq = this.editSeq;
                  this.conflictInfo = null;
                  this.syncStatus = 'saved';
                  this.syncError = '';
                  await this.persistLocal(false);
                  this.adapter.onServerSaved?.(serverNote);
                  this.emit();
                  return serverNote;
                }

                if (
                  analysis.canSafeMerge &&
                  analysis.mergedNote &&
                  this.autoMergeRetries < MAX_AUTO_MERGE_RETRIES
                ) {
                  this.autoMergeRetries += 1;
                  this.note = analysis.mergedNote;
                  this.baseRevision = serverNote.revision;
                  this.baseNote = structuredClone(serverNote);
                  this.editSeq += 1;
                  this.syncStatus = 'local_saved';
                  await this.persistLocal(true);
                  this.emit();
                  continue;
                }

                this.conflictInfo = {
                  localNote: structuredClone(this.note),
                  serverNote: structuredClone(serverNote),
                  baseNote: this.baseNote ? structuredClone(this.baseNote) : null,
                  canSafeMerge: analysis.canSafeMerge,
                  mergedNote: analysis.mergedNote,
                  reasons: analysis.reasons.length
                    ? analysis.reasons
                    : ['另一设备已更新该笔记，请选择处理方式'],
                  detectedAt: new Date().toISOString(),
                };
                this.syncStatus = 'conflict';
                this.syncError = '检测到多端笔记冲突，已同时保留本地与服务端内容';
                await this.persistLocal(true);
                this.emit();
                return null;
              }
            }

            const offline = !this.checkOnline();
            this.syncStatus = offline ? 'offline' : 'error';
            this.syncError = offline
              ? '离线状态，笔记已保存至本地'
              : (err as Error)?.message || '同步失败，本地已保存';
            await this.persistLocal(true);
            this.emit();
            return null;
          }

          if (!this.pendingResync && this.editSeq <= this.savedSeq) break;
        }
      } finally {
        this.inFlightPromise = null;
      }
      return lastNote;
    };

    this.inFlightPromise = runLoop();
    return this.inFlightPromise;
  }

  async resolveConflict(
    strategy: PersonalNoteConflictResolutionStrategy
  ): Promise<{ ok: boolean; note: PersonalNoteDetail | null; conflictCopy?: PersonalNoteDetail }> {
    if (this.inFlightPromise) {
      await this.inFlightPromise.catch(() => null);
    }
    const info = this.conflictInfo;
    if (!info || !this.note) {
      return { ok: true, note: this.note };
    }

    if (strategy === 'keep_server') {
      this.note = structuredClone(info.serverNote);
      this.baseRevision = info.serverNote.revision;
      this.baseNote = structuredClone(info.serverNote);
      this.savedSeq = this.editSeq;
      this.conflictInfo = null;
      this.autoMergeRetries = 0;
      this.syncStatus = 'saved';
      this.syncError = '';
      await this.persistLocal(false);
      this.adapter.onServerSaved?.(info.serverNote);
      this.emit();
      return { ok: true, note: this.note };
    }

    if (strategy === 'safe_merge') {
      if (!info.canSafeMerge || !info.mergedNote) {
        return { ok: false, note: this.note };
      }
      this.note = structuredClone(info.mergedNote);
      this.baseRevision = info.serverNote.revision;
      this.baseNote = structuredClone(info.serverNote);
      this.conflictInfo = null;
      this.autoMergeRetries = 0;
      this.editSeq += 1;
      await this.persistLocal(true);
      this.emit();
      const saved = await this.syncNow();
      return { ok: Boolean(saved), note: this.note };
    }

    if (strategy === 'save_conflict_copy') {
      this.syncStatus = 'syncing';
      this.syncError = '';
      this.emit();
      try {
        const res = await this.adapter.saveNote(structuredClone(this.note), {
          expectedRevision: this.baseRevision,
          force: false,
          createConflictCopy: true,
        });
        this.note = structuredClone(res.note);
        this.baseRevision = res.note.revision;
        this.baseNote = structuredClone(res.note);
        this.savedSeq = this.editSeq;
        this.conflictInfo = null;
        this.autoMergeRetries = 0;
        this.syncStatus = 'saved';
        this.syncError = '';
        await this.persistLocal(false);
        this.adapter.onServerSaved?.(res.note, res.conflictCopy);
        this.emit();
        return { ok: true, note: this.note, conflictCopy: res.conflictCopy };
      } catch (err) {
        this.syncStatus = 'conflict';
        this.syncError = (err as Error)?.message || '另存冲突副本失败';
        this.emit();
        return { ok: false, note: this.note };
      }
    }

    // strategy === 'overwrite_server': explicit user-confirmed overwrite!
    this.syncStatus = 'syncing';
    this.syncError = '';
    this.emit();
    const sentSeq = this.editSeq;
    const sentNote = structuredClone(this.note);
    try {
      const res = await this.adapter.saveNote(sentNote, { force: true });
      this.baseRevision = res.note.revision;
      this.baseNote = { ...sentNote, id: res.note.id, revision: res.note.revision };
      this.savedSeq = Math.max(this.savedSeq, sentSeq);
      this.conflictInfo = null;
      this.autoMergeRetries = 0;
      if (this.editSeq > sentSeq && this.note) {
        this.note = { ...this.note, id: res.note.id, revision: res.note.revision };
        this.syncStatus = 'local_saved';
        await this.persistLocal(true);
        this.emit();
        void this.syncNow();
      } else {
        this.note = structuredClone(res.note);
        this.syncStatus = 'saved';
        await this.persistLocal(false);
        this.adapter.onServerSaved?.(res.note);
        this.emit();
      }
      return { ok: true, note: this.note };
    } catch (err) {
      this.syncStatus = 'conflict';
      this.syncError = (err as Error)?.message || '覆盖保存失败';
      this.emit();
      return { ok: false, note: this.note };
    }
  }

  async flush(): Promise<PersonalNoteDetail | null> {
    await this.persistLocal();
    if (this.note && this.editSeq > this.savedSeq && !this.conflictInfo) {
      await this.syncNow();
    } else if (this.inFlightPromise) {
      await this.inFlightPromise.catch(() => null);
    }
    return this.note;
  }

  dispose() {
    this.disposed = true;
    this.listeners.clear();
  }
}
