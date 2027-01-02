import type {
  HandwritingConflictInfo,
  HandwritingDocument,
  HandwritingSyncStatus,
  LocalStorageWriteResult,
  StoredLocalHandwritingRecord,
} from '../../../../shared/contracts/index.ts';
import {
  analyzeAndMergeHandwritingDocs,
  documentsStructurallyEqual,
} from './handwritingMerge.ts';

export type HandwritingConflictResolutionStrategy =
  | 'keep_local'
  | 'use_server'
  | 'safe_merge'
  | 'save_conflict_copy';

export interface HandwritingSyncAdapter {
  getDoc: (scopeKey: string) => Promise<{ doc: HandwritingDocument | null }>;
  saveDoc: (
    doc: HandwritingDocument,
    expectedVersion?: number,
    force?: boolean,
    options?: { createConflictCopy?: boolean }
  ) => Promise<{ ok: boolean; doc: HandwritingDocument; conflictCopy?: HandwritingDocument }>;
  loadLocal: (userId: string, scopeKey: string) => Promise<StoredLocalHandwritingRecord | null>;
  saveLocal: (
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
  ) => Promise<LocalStorageWriteResult>;
  isOnline?: () => boolean;
}

export interface HandwritingCoordinatorSnapshot {
  doc: HandwritingDocument;
  hydrated: boolean;
  syncStatus: HandwritingSyncStatus;
  syncError: string;
  storageWarning: string;
  conflictInfo: HandwritingConflictInfo | null;
  editSeq: number;
  savedSeq: number;
  baseVersion: number;
  isDirty: boolean;
}

interface HttpConflictLikeError {
  status?: number;
  code?: string;
  payload?: { serverDoc?: HandwritingDocument };
  message?: string;
}

function isConflictError(err: unknown): err is HttpConflictLikeError {
  return Boolean(err && typeof err === 'object' && (err as HttpConflictLikeError).status === 409);
}

const MAX_AUTO_MERGE_RETRIES = 2;

export class HandwritingSyncCoordinator {
  private readonly userId: string;
  private readonly scopeKey: string;
  private readonly adapter: HandwritingSyncAdapter;
  private readonly listeners = new Set<(snap: HandwritingCoordinatorSnapshot) => void>();

  private doc: HandwritingDocument;
  private hydrated = false;
  private syncStatus: HandwritingSyncStatus = 'idle';
  private syncError = '';
  private storageWarning = '';
  private conflictInfo: HandwritingConflictInfo | null = null;

  private editSeq = 0;
  private savedSeq = 0;
  private baseVersion = 0;
  private baseDoc: HandwritingDocument | null = null;
  private autoMergeRetries = 0;

  private inFlightPromise: Promise<boolean> | null = null;
  private pendingResync = false;
  private disposed = false;

  constructor(params: {
    userId: string;
    scopeKey: string;
    initialDoc: HandwritingDocument;
    adapter: HandwritingSyncAdapter;
  }) {
    this.userId = params.userId;
    this.scopeKey = params.scopeKey;
    this.doc = structuredClone(params.initialDoc);
    this.adapter = params.adapter;
  }

  subscribe(listener: (snap: HandwritingCoordinatorSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): HandwritingCoordinatorSnapshot {
    return {
      doc: this.doc,
      hydrated: this.hydrated,
      syncStatus: this.syncStatus,
      syncError: this.syncError,
      storageWarning: this.storageWarning,
      conflictInfo: this.conflictInfo,
      editSeq: this.editSeq,
      savedSeq: this.savedSeq,
      baseVersion: this.baseVersion,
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
    const dirty = dirtyOverride !== undefined ? dirtyOverride : this.editSeq > this.savedSeq;
    const res = await this.adapter.saveLocal(this.userId, this.doc, dirty, {
      baseVersion: this.baseVersion,
      baseDoc: this.baseDoc,
      editSeq: this.editSeq,
      savedSeq: this.savedSeq,
      conflictServerDoc: this.conflictInfo?.serverDoc ?? null,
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
   * Hydrates strictly by comparing `baseVersion` + `dirty` state (NEVER local clock timestamps!).
   * Preserves unresolved conflicts across refreshes and safely merges disjoint offline edits.
   */
  async hydrate(): Promise<HandwritingCoordinatorSnapshot> {
    const [localRec, serverResult] = await Promise.all([
      this.adapter.loadLocal(this.userId, this.scopeKey).catch(() => null),
      this.checkOnline()
        ? this.adapter
            .getDoc(this.scopeKey)
            .then((r) => ({ ok: true as const, doc: r.doc }))
            .catch((err) => ({ ok: false as const, doc: null, err }))
        : Promise.resolve({ ok: false as const, doc: null, err: new Error('OFFLINE') }),
    ]);

    if (this.disposed) return this.getSnapshot();

    const localDoc = localRec?.doc || null;
    const serverDoc = serverResult.ok ? serverResult.doc : null;
    const serverReachable = serverResult.ok;

    // 1. Offline / server unreachable: restore local draft cleanly!
    if (!serverReachable) {
      if (localDoc) {
        this.doc = structuredClone(localDoc);
        this.baseVersion = localRec?.baseVersion ?? Number(localDoc.version || 0);
        this.baseDoc = localRec?.baseDoc ? structuredClone(localRec.baseDoc) : null;
        this.editSeq = localRec?.dirty ? Math.max(1, localRec.editSeq) : 0;
        this.savedSeq = localRec?.dirty ? Math.min(localRec.savedSeq, this.editSeq - 1) : 0;
        if (localRec?.conflictServerDoc) {
          const analysis = analyzeAndMergeHandwritingDocs(this.baseDoc, this.doc, localRec.conflictServerDoc);
          this.conflictInfo = {
            localDoc: structuredClone(this.doc),
            serverDoc: structuredClone(localRec.conflictServerDoc),
            baseDoc: this.baseDoc ? structuredClone(this.baseDoc) : null,
            canSafeMerge: analysis.canSafeMerge,
            mergedDoc: analysis.mergedDoc,
            reasons: localRec.conflictReasons?.length ? localRec.conflictReasons : analysis.reasons,
            detectedAt: localRec.savedAt,
          };
          this.syncStatus = 'conflict';
          this.syncError = '存在未处理的版本冲突（离线）';
        } else {
          this.syncStatus = this.checkOnline() ? 'error' : 'offline';
          this.syncError = this.checkOnline() ? '加载云端笔迹失败，已恢复本地缓存' : '当前离线，已恢复本地笔迹';
        }
      } else {
        this.syncStatus = this.checkOnline() ? 'error' : 'offline';
        this.syncError = this.checkOnline() ? '加载笔迹失败' : '当前离线，笔迹将保存在本机';
      }
      this.hydrated = true;
      this.emit();
      return this.getSnapshot();
    }

    // 2. Server reachable, local had an unresolved conflict saved before refresh!
    if (localDoc && localRec?.conflictServerDoc) {
      const targetServer = serverDoc || localRec.conflictServerDoc;
      this.doc = structuredClone(localDoc);
      this.baseVersion = localRec.baseVersion;
      this.baseDoc = localRec.baseDoc ? structuredClone(localRec.baseDoc) : null;
      this.editSeq = Math.max(1, localRec.editSeq);
      this.savedSeq = Math.min(localRec.savedSeq, this.editSeq - 1);

      const analysis = analyzeAndMergeHandwritingDocs(this.baseDoc, this.doc, targetServer);
      if (analysis.identical) {
        this.doc = structuredClone(targetServer);
        this.baseVersion = targetServer.version;
        this.baseDoc = structuredClone(targetServer);
        this.savedSeq = this.editSeq;
        this.conflictInfo = null;
        this.syncStatus = 'saved';
        await this.persistLocal(false);
      } else {
        this.conflictInfo = {
          localDoc: structuredClone(this.doc),
          serverDoc: structuredClone(targetServer),
          baseDoc: this.baseDoc ? structuredClone(this.baseDoc) : null,
          canSafeMerge: analysis.canSafeMerge,
          mergedDoc: analysis.mergedDoc,
          reasons: analysis.reasons.length ? analysis.reasons : localRec.conflictReasons || ['存在多端版本冲突'],
          detectedAt: new Date().toISOString(),
        };
        this.syncStatus = 'conflict';
        this.syncError = '检测到未解决的多端笔迹冲突，请选择保留方案';
        await this.persistLocal(true);
      }
      this.hydrated = true;
      this.emit();
      return this.getSnapshot();
    }

    // 3. Local has dirty unsynced edits
    if (localDoc && localRec?.dirty) {
      if (!serverDoc) {
        // Never existed on server yet: safe to sync up with expectedVersion = 0
        this.doc = structuredClone(localDoc);
        this.baseVersion = 0;
        this.baseDoc = null;
        this.editSeq = Math.max(1, localRec.editSeq);
        this.savedSeq = 0;
        this.conflictInfo = null;
        this.syncStatus = 'local_saved';
        this.hydrated = true;
        this.emit();
        void this.syncNow();
        return this.getSnapshot();
      }

      if (documentsStructurallyEqual(localDoc, serverDoc)) {
        this.doc = {
          ...structuredClone(serverDoc),
          activePageId: serverDoc.pages.some((p) => p.id === localDoc.activePageId)
            ? localDoc.activePageId
            : serverDoc.activePageId,
        };
        this.baseVersion = serverDoc.version;
        this.baseDoc = structuredClone(serverDoc);
        this.editSeq = 0;
        this.savedSeq = 0;
        this.conflictInfo = null;
        this.syncStatus = 'saved';
        await this.persistLocal(false);
        this.hydrated = true;
        this.emit();
        return this.getSnapshot();
      }

      if (localRec.baseVersion === serverDoc.version) {
        // Strictly ahead of server (offline/mid-save edits on same baseVersion): safe to push!
        this.doc = { ...structuredClone(localDoc), version: serverDoc.version };
        this.baseVersion = serverDoc.version;
        this.baseDoc = localRec.baseDoc ? structuredClone(localRec.baseDoc) : structuredClone(serverDoc);
        this.editSeq = Math.max(1, localRec.editSeq);
        this.savedSeq = 0;
        this.conflictInfo = null;
        this.syncStatus = 'local_saved';
        this.hydrated = true;
        this.emit();
        void this.syncNow();
        return this.getSnapshot();
      }

      // Server moved ahead (baseVersion !== serverDoc.version) while local had unsynced edits!
      const analysis = analyzeAndMergeHandwritingDocs(localRec.baseDoc, localDoc, serverDoc);
      if (analysis.canSafeMerge && analysis.mergedDoc) {
        this.doc = analysis.mergedDoc;
        this.baseVersion = serverDoc.version;
        this.baseDoc = structuredClone(serverDoc);
        this.editSeq = Math.max(1, localRec.editSeq) + 1;
        this.savedSeq = 0;
        this.conflictInfo = null;
        this.syncStatus = 'local_saved';
        await this.persistLocal(true);
        this.hydrated = true;
        this.emit();
        void this.syncNow();
        return this.getSnapshot();
      }

      // True conflict: preserve BOTH local and server ink, NEVER overwrite!
      this.doc = structuredClone(localDoc);
      this.baseVersion = localRec.baseVersion;
      this.baseDoc = localRec.baseDoc ? structuredClone(localRec.baseDoc) : null;
      this.editSeq = Math.max(1, localRec.editSeq);
      this.savedSeq = 0;
      this.conflictInfo = {
        localDoc: structuredClone(localDoc),
        serverDoc: structuredClone(serverDoc),
        baseDoc: this.baseDoc ? structuredClone(this.baseDoc) : null,
        canSafeMerge: false,
        mergedDoc: null,
        reasons: analysis.reasons,
        detectedAt: new Date().toISOString(),
      };
      this.syncStatus = 'conflict';
      this.syncError = '另一设备已更新笔迹且与本地离线修改冲突，请选择保留方式';
      await this.persistLocal(true);
      this.hydrated = true;
      this.emit();
      return this.getSnapshot();
    }

    // 4. Clean hydration (local not dirty): adopt server if present, else local clean copy
    if (serverDoc) {
      const preferredActive =
        localDoc && serverDoc.pages.some((p) => p.id === localDoc.activePageId)
          ? localDoc.activePageId
          : serverDoc.activePageId;
      this.doc = { ...structuredClone(serverDoc), activePageId: preferredActive };
      this.baseVersion = serverDoc.version;
      this.baseDoc = structuredClone(serverDoc);
      this.editSeq = 0;
      this.savedSeq = 0;
      this.conflictInfo = null;
      this.syncStatus = 'saved';
      await this.persistLocal(false);
    } else if (localDoc) {
      this.doc = structuredClone(localDoc);
      this.baseVersion = localRec?.baseVersion ?? Number(localDoc.version || 0);
      this.baseDoc = localRec?.baseDoc ? structuredClone(localRec.baseDoc) : null;
      this.editSeq = 0;
      this.savedSeq = 0;
      this.conflictInfo = null;
      this.syncStatus = 'saved';
    } else {
      this.baseVersion = 0;
      this.baseDoc = null;
      this.editSeq = 0;
      this.savedSeq = 0;
      this.conflictInfo = null;
      this.syncStatus = 'idle';
    }

    this.hydrated = true;
    this.emit();
    return this.getSnapshot();
  }

  /**
   * Records a local ink/page edit. Increments monotonic `editSeq` and updates local draft state.
   * Never drops newer edits even when an earlier save request is in-flight!
   */
  recordLocalEdit(nextDoc: HandwritingDocument): number {
    this.doc = {
      ...nextDoc,
      version: this.baseVersion,
    };
    this.editSeq += 1;
    if (this.conflictInfo) {
      // Keep conflict info updated with latest local ink so user never loses edits made while conflict banner is open
      const analysis = analyzeAndMergeHandwritingDocs(this.baseDoc, this.doc, this.conflictInfo.serverDoc);
      this.conflictInfo = {
        ...this.conflictInfo,
        localDoc: structuredClone(this.doc),
        canSafeMerge: analysis.canSafeMerge,
        mergedDoc: analysis.mergedDoc,
        reasons: analysis.reasons,
      };
    } else if (!this.checkOnline()) {
      this.syncStatus = 'offline';
      this.syncError = '当前离线，笔迹已安全保存在本地';
    } else if (this.syncStatus !== 'syncing') {
      this.syncStatus = 'local_saved';
      this.syncError = '';
    }
    this.emit();
    return this.editSeq;
  }

  /** Changes active page without marking ink dirty (just updates reading position locally). */
  selectActivePage(pageId: string): void {
    if (!this.doc.pages.some((p) => p.id === pageId)) return;
    this.doc = { ...this.doc, activePageId: pageId };
    this.emit();
    void this.persistLocal();
  }

  async persistLocalNow(): Promise<LocalStorageWriteResult> {
    return this.persistLocal();
  }

  /**
   * Single-flight serialized save to server.
   * - If a save is already running, schedules a follow-up sync instead of firing concurrent PUTs.
   * - When a 200 response returns while `editSeq > sentSeq`, keeps latest local ink untouched,
   *   updates only `baseVersion` + `baseDoc` + `savedSeq`, NEVER sets `saved`, and loops to sync newer edits!
   * - On 409 conflict, NEVER auto-retries with `force: true`! Runs 3-way merge or enters `'conflict'` state.
   */
  async syncNow(): Promise<boolean> {
    if (this.conflictInfo) {
      return false;
    }
    if (this.editSeq <= this.savedSeq) {
      return true;
    }
    if (this.inFlightPromise) {
      this.pendingResync = true;
      return this.inFlightPromise;
    }

    const runLoop = async (): Promise<boolean> => {
      let lastOk = true;
      try {
        while (this.editSeq > this.savedSeq && !this.conflictInfo) {
          this.pendingResync = false;
          await this.persistLocal(true);

          if (!this.checkOnline()) {
            this.syncStatus = 'offline';
            this.syncError = '当前离线，笔迹已安全保存在本地';
            this.emit();
            lastOk = false;
            break;
          }

          const sentSeq = this.editSeq;
          const sentDoc = structuredClone(this.doc);
          const expectedVersion = this.baseVersion;

          this.syncStatus = 'syncing';
          this.syncError = '';
          this.emit();

          try {
            const res = await this.adapter.saveDoc(sentDoc, expectedVersion, false);
            this.autoMergeRetries = 0;

            // Advance confirmed server baseline to the exact snapshot just accepted
            this.baseVersion = res.doc.version;
            this.baseDoc = sentDoc;
            this.savedSeq = Math.max(this.savedSeq, sentSeq);

            if (this.editSeq > sentSeq) {
              // User drew MORE strokes while this request was in-flight!
              // Keep latest local doc intact (do NOT overwrite with res.doc!), only update version & continue loop!
              this.doc = { ...this.doc, version: res.doc.version };
              this.syncStatus = 'local_saved';
              await this.persistLocal(true);
              this.emit();
              continue;
            }

            // No newer edits occurred during in-flight save -> cleanly synced!
            this.doc = {
              ...this.doc,
              version: res.doc.version,
              updatedAt: res.doc.updatedAt,
            };
            this.syncStatus = 'saved';
            this.syncError = '';
            await this.persistLocal(false);
            this.emit();
            lastOk = true;
          } catch (err) {
            if (isConflictError(err)) {
              let serverDoc = err.payload?.serverDoc || null;
              if (!serverDoc) {
                try {
                  const fetched = await this.adapter.getDoc(this.scopeKey);
                  serverDoc = fetched.doc;
                } catch {
                  serverDoc = null;
                }
              }

              if (serverDoc) {
                // Analyze 3-way merge against LATEST local doc (including any strokes drawn during the 409 request!)
                const analysis = analyzeAndMergeHandwritingDocs(this.baseDoc, this.doc, serverDoc);
                if (analysis.identical) {
                  this.doc = {
                    ...structuredClone(serverDoc),
                    activePageId: serverDoc.pages.some((p) => p.id === this.doc.activePageId)
                      ? this.doc.activePageId
                      : serverDoc.activePageId,
                  };
                  this.baseVersion = serverDoc.version;
                  this.baseDoc = structuredClone(serverDoc);
                  this.savedSeq = this.editSeq;
                  this.conflictInfo = null;
                  this.syncStatus = 'saved';
                  this.syncError = '';
                  await this.persistLocal(false);
                  this.emit();
                  lastOk = true;
                  break;
                }

                if (
                  analysis.canSafeMerge &&
                  analysis.mergedDoc &&
                  this.autoMergeRetries < MAX_AUTO_MERGE_RETRIES
                ) {
                  this.autoMergeRetries += 1;
                  this.doc = analysis.mergedDoc;
                  this.baseVersion = serverDoc.version;
                  this.baseDoc = structuredClone(serverDoc);
                  this.editSeq += 1;
                  this.syncStatus = 'local_saved';
                  await this.persistLocal(true);
                  this.emit();
                  continue; // Safely retry with merged doc against new serverDoc.version (force = false!)
                }

                // True conflict or auto-merge retries exhausted: NEVER force-overwrite!
                this.conflictInfo = {
                  localDoc: structuredClone(this.doc),
                  serverDoc: structuredClone(serverDoc),
                  baseDoc: this.baseDoc ? structuredClone(this.baseDoc) : null,
                  canSafeMerge: analysis.canSafeMerge,
                  mergedDoc: analysis.mergedDoc,
                  reasons: analysis.reasons.length
                    ? analysis.reasons
                    : ['另一设备已更新笔迹，请手动选择保留方式'],
                  detectedAt: new Date().toISOString(),
                };
                this.syncStatus = 'conflict';
                this.syncError = '检测到多端笔迹冲突，已同时保留本地与服务端笔迹，请选择处理方式';
                await this.persistLocal(true);
                this.emit();
                lastOk = false;
                break;
              }
            }

            const offline = !this.checkOnline();
            this.syncStatus = offline ? 'offline' : 'error';
            this.syncError = offline
              ? '当前离线，笔迹已安全保存在本地'
              : (err as Error)?.message || '同步失败，笔迹已保存在本地';
            await this.persistLocal(true);
            this.emit();
            lastOk = false;
            break;
          }

          if (!this.pendingResync && this.editSeq <= this.savedSeq) break;
        }
      } finally {
        this.inFlightPromise = null;
      }
      return lastOk;
    };

    this.inFlightPromise = runLoop();
    return this.inFlightPromise;
  }

  /**
   * Explicit user resolution for a version conflict.
   * `keep_local` is the ONLY place that ever sends `force: true`, strictly after user confirmation!
   */
  async resolveConflict(
    strategy: HandwritingConflictResolutionStrategy
  ): Promise<{ ok: boolean; doc: HandwritingDocument; conflictCopy?: HandwritingDocument }> {
    // Wait for any stray in-flight loop to settle first
    if (this.inFlightPromise) {
      await this.inFlightPromise.catch(() => false);
    }
    const info = this.conflictInfo;
    if (!info) {
      return { ok: true, doc: this.doc };
    }

    if (strategy === 'use_server') {
      this.doc = structuredClone(info.serverDoc);
      this.baseVersion = info.serverDoc.version;
      this.baseDoc = structuredClone(info.serverDoc);
      this.savedSeq = this.editSeq;
      this.conflictInfo = null;
      this.autoMergeRetries = 0;
      this.syncStatus = 'saved';
      this.syncError = '';
      await this.persistLocal(false);
      this.emit();
      return { ok: true, doc: this.doc };
    }

    if (strategy === 'safe_merge') {
      if (!info.canSafeMerge || !info.mergedDoc) {
        return { ok: false, doc: this.doc };
      }
      this.doc = structuredClone(info.mergedDoc);
      this.baseVersion = info.serverDoc.version;
      this.baseDoc = structuredClone(info.serverDoc);
      this.conflictInfo = null;
      this.autoMergeRetries = 0;
      this.editSeq += 1;
      await this.persistLocal(true);
      this.emit();
      const ok = await this.syncNow();
      return { ok, doc: this.doc };
    }

    if (strategy === 'save_conflict_copy') {
      this.syncStatus = 'syncing';
      this.syncError = '';
      this.emit();
      try {
        const res = await this.adapter.saveDoc(structuredClone(this.doc), this.baseVersion, false, {
          createConflictCopy: true,
        });
        this.doc = structuredClone(res.doc);
        this.baseVersion = res.doc.version;
        this.baseDoc = structuredClone(res.doc);
        this.savedSeq = this.editSeq;
        this.conflictInfo = null;
        this.autoMergeRetries = 0;
        this.syncStatus = 'saved';
        this.syncError = '';
        await this.persistLocal(false);
        this.emit();
        return { ok: true, doc: this.doc, conflictCopy: res.conflictCopy };
      } catch (err) {
        this.syncStatus = 'conflict';
        this.syncError = (err as Error)?.message || '另存冲突副本失败，请重试';
        this.emit();
        return { ok: false, doc: this.doc };
      }
    }

    // strategy === 'keep_local': explicit user-confirmed overwrite!
    this.syncStatus = 'syncing';
    this.syncError = '';
    this.emit();
    const sentSeq = this.editSeq;
    const sentDoc = structuredClone(this.doc);
    try {
      const res = await this.adapter.saveDoc(sentDoc, undefined, true);
      this.baseVersion = res.doc.version;
      this.baseDoc = sentDoc;
      this.savedSeq = Math.max(this.savedSeq, sentSeq);
      this.conflictInfo = null;
      this.autoMergeRetries = 0;
      if (this.editSeq > sentSeq) {
        this.doc = { ...this.doc, version: res.doc.version };
        this.syncStatus = 'local_saved';
        await this.persistLocal(true);
        this.emit();
        void this.syncNow();
      } else {
        this.doc = { ...this.doc, version: res.doc.version, updatedAt: res.doc.updatedAt };
        this.syncStatus = 'saved';
        await this.persistLocal(false);
        this.emit();
      }
      return { ok: true, doc: this.doc };
    } catch (err) {
      this.syncStatus = 'conflict';
      this.syncError = (err as Error)?.message || '覆盖保存失败，请重试';
      this.emit();
      return { ok: false, doc: this.doc };
    }
  }

  /**
   * Flushes local IDB + server sync cleanly (used on question switch, workbench close, page hide).
   */
  async flush(): Promise<HandwritingDocument> {
    await this.persistLocal();
    if (this.editSeq > this.savedSeq && !this.conflictInfo) {
      await this.syncNow();
    } else if (this.inFlightPromise) {
      await this.inFlightPromise.catch(() => false);
    }
    return this.doc;
  }

  dispose() {
    this.disposed = true;
    this.listeners.clear();
  }
}
