import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiHttpError } from '../../../lib/api';
import type { QuestionImportDraftItem, QuestionType } from '../../../shared/types';
import { questionImportApi } from '../api';
import {
  applyQuestionTypeChangeToDraft,
  clearLocalImportDraft,
  computeDraftSignature,
  loadLocalImportDraft,
  mergeImportDraftThreeWay,
  saveLocalImportDraft,
  serializeImportDraftPayload,
} from '../utils/draftSerializer';

export type ItemDraftSaveStatus = 'clean' | 'saving' | 'saved' | 'local_only' | 'sync_error' | 'conflict';

export interface PerItemDraftState {
  itemId: string;
  draft: QuestionImportDraftItem;
  optionsText: string;
  rubricText: string;
  /** Last cleanly synced server snapshot (base for 3-way multi-window merge) */
  baseSnapshot: QuestionImportDraftItem;
  savedServerItem: QuestionImportDraftItem;
  baseUpdatedAt: string;
  editSeq: number;
  savedSeq: number;
  status: ItemDraftSaveStatus;
  lastSavedAt: number | null;
  errorMessage: string | null;
  conflictServerItem: QuestionImportDraftItem | null;
  conflictSummary?: string | null;
}

const AUTOSAVE_DEBOUNCE_MS = 800;

/**
 * Pure helper to merge an incoming server item into an existing per-item draft state
 * without EVER overwriting unsaved local edits or deleting conflicting local backups.
 */
export function reconcileServerItemWithDraft(params: {
  existing: PerItemDraftState | undefined;
  serverItem: QuestionImportDraftItem;
  userId: string;
  courseId: string;
  jobId: string;
}): PerItemDraftState {
  const { existing, serverItem, userId, courseId, jobId } = params;
  const serverOpts = (serverItem.options || []).join('\n');
  const serverRubric = (serverItem.scoringRubric || []).join('\n');

  if (!existing) {
    // First hydration for this item: check durable account-scoped localStorage backup!
    const backup = loadLocalImportDraft(userId, courseId, jobId, serverItem.id);
    if (backup) {
      const backupSig = computeDraftSignature(backup.draft, backup.optionsText, backup.rubricText);
      const serverSig = computeDraftSignature(serverItem, serverOpts, serverRubric);
      if (backupSig === serverSig) {
        clearLocalImportDraft(userId, courseId, jobId, serverItem.id);
      } else {
        const versionConflict = Boolean(backup.baseUpdatedAt && backup.baseUpdatedAt !== serverItem.updatedAt);
        return {
          itemId: serverItem.id,
          draft: backup.draft,
          optionsText: backup.optionsText,
          rubricText: backup.rubricText,
          baseSnapshot: serverItem,
          savedServerItem: serverItem,
          baseUpdatedAt: backup.baseUpdatedAt || serverItem.updatedAt,
          editSeq: Math.max(1, backup.editSeq || 1),
          savedSeq: 0,
          status: versionConflict ? 'conflict' : 'local_only',
          lastSavedAt: backup.savedAt || null,
          errorMessage: versionConflict ? '本地草稿基于较早的服务端版本，请确认合并、保留本地或采纳服务端最新内容' : null,
          conflictServerItem: versionConflict ? serverItem : null,
        };
      }
    }

    return {
      itemId: serverItem.id,
      draft: serverItem,
      optionsText: serverOpts,
      rubricText: serverRubric,
      baseSnapshot: serverItem,
      savedServerItem: serverItem,
      baseUpdatedAt: serverItem.updatedAt,
      editSeq: 0,
      savedSeq: 0,
      status: 'clean',
      lastSavedAt: null,
      errorMessage: null,
      conflictServerItem: null,
    };
  }

  // Already tracked in memory:
  const hasUnsaved = existing.editSeq > existing.savedSeq;
  if (!hasUnsaved) {
    if (existing.savedServerItem.updatedAt === serverItem.updatedAt) {
      return existing;
    }
    return {
      ...existing,
      draft: serverItem,
      optionsText: serverOpts,
      rubricText: serverRubric,
      baseSnapshot: serverItem,
      savedServerItem: serverItem,
      baseUpdatedAt: serverItem.updatedAt,
      status: existing.status === 'saved' ? 'saved' : 'clean',
      conflictServerItem: null,
      conflictSummary: null,
    };
  }

  // User has active unsaved local edits -> NEVER overwrite! Flag conflict ONLY if server moved ahead independently.
  if (serverItem.updatedAt !== existing.baseUpdatedAt && serverItem.updatedAt !== existing.savedServerItem.updatedAt) {
    return {
      ...existing,
      savedServerItem: serverItem,
      status: 'conflict',
      conflictServerItem: serverItem,
      errorMessage: '该题目在服务端已有更新，已保留你的本地编辑以防覆盖',
    };
  }

  return existing;
}

/**
 * Durable per-item draft store with:
 * - Independent per-item state keyed by (userId, courseId, jobId, itemId)
 * - Instant non-blocking item switching (zero edits lost when switching Q1 -> Q2 -> Q1)
 * - 800ms debounced background auto-save per item
 * - Monotonic editSeq guard so stale in-flight responses NEVER overwrite newer edits
 * - Offline / network recovery auto-retry
 * - Version conflict preservation (NEVER deletes local backup on updatedAt mismatch!)
 */
export function useImportDraftStore(params: {
  userId: string;
  courseId: string;
  jobId: string;
  serverItems: QuestionImportDraftItem[];
  onServerItemSaved?: (saved: QuestionImportDraftItem) => void;
}) {
  const { userId, courseId, jobId, serverItems, onServerItemSaved } = params;

  const [draftsById, setDraftsById] = useState<Record<string, PerItemDraftState>>({});
  const draftsRef = useRef<Record<string, PerItemDraftState>>({});
  draftsRef.current = draftsById;

  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const inflightRef = useRef<Map<string, Promise<QuestionImportDraftItem | null>>>(new Map());
  const scopeKeyRef = useRef<string>('');
  const scopeEpochRef = useRef<number>(0);
  const scopeAbortRef = useRef<AbortController>(new AbortController());

  // Abort all in-flight syncs & reset in-memory map cleanly when switching account, course, or job
  useEffect(() => {
    const scopeKey = `${userId}:${courseId}:${jobId}`;
    if (scopeKeyRef.current !== scopeKey) {
      scopeEpochRef.current += 1;
      scopeAbortRef.current.abort();
      scopeAbortRef.current = new AbortController();
      for (const t of timersRef.current.values()) clearTimeout(t);
      timersRef.current.clear();
      inflightRef.current.clear();
      scopeKeyRef.current = scopeKey;
      setDraftsById({});
      draftsRef.current = {};
    }
  }, [userId, courseId, jobId]);

  // Reconcile incoming server items into per-item map without clobbering unsaved drafts
  useEffect(() => {
    if (!courseId || !jobId || serverItems.length === 0) return;
    setDraftsById((prev) => {
      let changed = false;
      const next: Record<string, PerItemDraftState> = { ...prev };
      for (const srv of serverItems) {
        const reconciled = reconcileServerItemWithDraft({
          existing: prev[srv.id],
          serverItem: srv,
          userId,
          courseId,
          jobId,
        });
        if (reconciled !== prev[srv.id]) {
          next[srv.id] = reconciled;
          changed = true;
        }
      }
      if (changed) draftsRef.current = next;
      return changed ? next : prev;
    });
  }, [serverItems, userId, courseId, jobId]);

  const clearTimerForItem = useCallback((itemId: string) => {
    const t = timersRef.current.get(itemId);
    if (t) {
      clearTimeout(t);
      timersRef.current.delete(itemId);
    }
  }, []);

  const syncItemNow = useCallback(
    async (
      itemId: string,
      opts?: {
        force?: boolean;
        resolveConflict?: boolean;
        saveMode?: 'autosave' | 'manual';
        confirmType?: boolean;
        confirmRecognition?: boolean;
      }
    ): Promise<QuestionImportDraftItem | null> => {
      clearTimerForItem(itemId);
      const cur = draftsRef.current[itemId];
      if (!cur) return null;

      // Do not auto-overwrite a version conflict unless user explicitly chose "Keep mine & overwrite"
      if (cur.status === 'conflict' && !opts?.resolveConflict) {
        return null;
      }
      if (
        !opts?.force &&
        !opts?.confirmType &&
        !opts?.confirmRecognition &&
        cur.editSeq <= cur.savedSeq &&
        cur.status !== 'sync_error' &&
        cur.status !== 'local_only'
      ) {
        return cur.savedServerItem;
      }

      // Serialize concurrent saves on the same item
      const prevInflight = inflightRef.current.get(itemId);
      if (prevInflight) {
        await prevInflight.catch(() => null);
      }

      const epochAtStart = scopeEpochRef.current;
      const scopeSignal = scopeAbortRef.current.signal;
      const latest = draftsRef.current[itemId];
      if (!latest || scopeSignal.aborted) return null;
      const seqAtStart = latest.editSeq;
      const serialized = serializeImportDraftPayload(latest.draft, latest.optionsText, latest.rubricText);
      const payload: Record<string, unknown> = {
        ...serialized,
        expectedUpdatedAt: latest.baseUpdatedAt,
        forceOverwrite: Boolean(opts?.resolveConflict),
        saveMode: opts?.saveMode ?? (opts?.force || opts?.confirmType || opts?.confirmRecognition ? 'manual' : 'autosave'),
        ...(opts?.confirmType ? { confirmType: true } : {}),
        ...(opts?.confirmRecognition ? { confirmRecognition: true } : {}),
      };

      setDraftsById((prev) => {
        const e = prev[itemId];
        if (!e) return prev;
        const updated = { ...prev, [itemId]: { ...e, status: 'saving' as const, errorMessage: null } };
        draftsRef.current = updated;
        return updated;
      });

      let task!: Promise<QuestionImportDraftItem | null>;
      task = (async () => {
        try {
          const res = await questionImportApi.updateItem(itemId, payload, { signal: scopeSignal });
          // Discard late responses if account, course, or job switched while in flight!
          if (epochAtStart !== scopeEpochRef.current || scopeSignal.aborted) {
            return null;
          }
          const saved = res.item;
          const savedOpts = (saved.options || []).join('\n');
          const savedRubric = (saved.scoringRubric || []).join('\n');
          const now = Date.now();

          setDraftsById((prev) => {
            const e = prev[itemId];
            if (!e) return prev;
            if (e.editSeq === seqAtStart) {
              // No newer local edits occurred while saving -> safe to adopt server item & clear local backup!
              clearLocalImportDraft(userId, courseId, jobId, itemId);
              const cleanEntry: PerItemDraftState = {
                ...e,
                draft: saved,
                optionsText: savedOpts,
                rubricText: savedRubric,
                baseSnapshot: saved,
                savedServerItem: saved,
                baseUpdatedAt: saved.updatedAt,
                savedSeq: seqAtStart,
                status: 'saved',
                lastSavedAt: now,
                errorMessage: null,
                conflictServerItem: null,
                conflictSummary: null,
              };
              const next = { ...prev, [itemId]: cleanEntry };
              draftsRef.current = next;
              return next;
            }
            // User kept typing while save was in flight! Keep newer local draft untouched and update baseUpdatedAt!
            saveLocalImportDraft(userId, courseId, jobId, itemId, {
              draft: e.draft,
              optionsText: e.optionsText,
              rubricText: e.rubricText,
              baseUpdatedAt: saved.updatedAt,
              editSeq: e.editSeq,
              savedAt: now,
            });
            const continuedEntry: PerItemDraftState = {
              ...e,
              baseSnapshot: saved,
              savedServerItem: saved,
              baseUpdatedAt: saved.updatedAt,
              savedSeq: seqAtStart,
              status: 'local_only',
              lastSavedAt: now,
              conflictServerItem: null,
              conflictSummary: null,
            };
            const next = { ...prev, [itemId]: continuedEntry };
            draftsRef.current = next;
            return next;
          });

          onServerItemSaved?.(saved);

          // If newer edits accumulated during the save, schedule another debounced sync automatically
          if ((draftsRef.current[itemId]?.editSeq ?? 0) > seqAtStart) {
            const t = setTimeout(() => {
              void syncItemNow(itemId, { saveMode: 'autosave' }).catch(() => {});
            }, AUTOSAVE_DEBOUNCE_MS);
            timersRef.current.set(itemId, t);
          }

          return saved;
        } catch (err) {
          // Ignore cancellations triggered by account / job / course switching
          if (epochAtStart !== scopeEpochRef.current || scopeSignal.aborted || (err as Error)?.name === 'AbortError') {
            return null;
          }

          // Handle atomic backend HTTP 409 VERSION_CONFLICT cleanly without losing a single character of local edits!
          if (err instanceof ApiHttpError && err.status === 409 && err.code === 'VERSION_CONFLICT') {
            const latestServer = err.payload?.latestItem as QuestionImportDraftItem | undefined;
            setDraftsById((prev) => {
              const e = prev[itemId];
              if (!e) return prev;
              saveLocalImportDraft(userId, courseId, jobId, itemId, {
                draft: e.draft,
                optionsText: e.optionsText,
                rubricText: e.rubricText,
                baseUpdatedAt: e.baseUpdatedAt,
                editSeq: e.editSeq,
                savedAt: Date.now(),
              });
              const next = {
                ...prev,
                [itemId]: {
                  ...e,
                  savedServerItem: latestServer || e.savedServerItem,
                  conflictServerItem: latestServer || e.conflictServerItem || e.savedServerItem,
                  status: 'conflict' as const,
                  errorMessage: err.message,
                },
              };
              draftsRef.current = next;
              return next;
            });
            if (latestServer) {
              onServerItemSaved?.(latestServer);
            }
            throw err;
          }

          const msg = (err as Error).message || '网络异常，草稿已保存在本地';
          setDraftsById((prev) => {
            const e = prev[itemId];
            if (!e) return prev;
            // Preserve local backup intact on network error!
            saveLocalImportDraft(userId, courseId, jobId, itemId, {
              draft: e.draft,
              optionsText: e.optionsText,
              rubricText: e.rubricText,
              baseUpdatedAt: e.baseUpdatedAt,
              editSeq: e.editSeq,
              savedAt: Date.now(),
            });
            const next = {
              ...prev,
              [itemId]: { ...e, status: 'sync_error' as const, errorMessage: msg },
            };
            draftsRef.current = next;
            return next;
          });
          throw err;
        } finally {
          if (inflightRef.current.get(itemId) === task) {
            inflightRef.current.delete(itemId);
          }
        }
      })();

      inflightRef.current.set(itemId, task);
      return task;
    },
    [clearTimerForItem, userId, courseId, jobId, onServerItemSaved]
  );

  const scheduleAutoSave = useCallback(
    (itemId: string) => {
      clearTimerForItem(itemId);
      const t = setTimeout(() => {
        timersRef.current.delete(itemId);
        void syncItemNow(itemId, { saveMode: 'autosave' }).catch(() => {});
      }, AUTOSAVE_DEBOUNCE_MS);
      timersRef.current.set(itemId, t);
    },
    [clearTimerForItem, syncItemNow]
  );

  const mutateItemDraft = useCallback(
    (
      itemId: string,
      mutator: (entry: PerItemDraftState) => {
        draft?: QuestionImportDraftItem;
        optionsText?: string;
        rubricText?: string;
      }
    ) => {
      setDraftsById((prev) => {
        const cur = prev[itemId];
        if (!cur) return prev;
        const patch = mutator(cur);
        const nextDraft = patch.draft ?? cur.draft;
        const nextOpts = patch.optionsText ?? cur.optionsText;
        const nextRubric = patch.rubricText ?? cur.rubricText;
        const nextSeq = cur.editSeq + 1;
        const now = Date.now();

        saveLocalImportDraft(userId, courseId, jobId, itemId, {
          draft: nextDraft,
          optionsText: nextOpts,
          rubricText: nextRubric,
          baseUpdatedAt: cur.baseUpdatedAt,
          editSeq: nextSeq,
          savedAt: now,
        });

        const nextEntry: PerItemDraftState = {
          ...cur,
          draft: nextDraft,
          optionsText: nextOpts,
          rubricText: nextRubric,
          editSeq: nextSeq,
          status: cur.status === 'conflict' ? 'conflict' : 'local_only',
          errorMessage: cur.status === 'conflict' ? cur.errorMessage : null,
        };
        const next = { ...prev, [itemId]: nextEntry };
        draftsRef.current = next;
        return next;
      });
      scheduleAutoSave(itemId);
    },
    [userId, courseId, jobId, scheduleAutoSave]
  );

  const updateItemFields = useCallback(
    (itemId: string, updater: (prevDraft: QuestionImportDraftItem) => QuestionImportDraftItem) => {
      mutateItemDraft(itemId, (entry) => ({ draft: updater(entry.draft) }));
    },
    [mutateItemDraft]
  );

  const updateItemType = useCallback(
    (itemId: string, nextType: QuestionType) => {
      mutateItemDraft(itemId, (entry) => {
        const res = applyQuestionTypeChangeToDraft(entry.draft, nextType, entry.optionsText);
        return { draft: res.draft, optionsText: res.optionsText };
      });
    },
    [mutateItemDraft]
  );

  const updateItemOptionsText = useCallback(
    (itemId: string, nextOptionsText: string) => {
      mutateItemDraft(itemId, () => ({ optionsText: nextOptionsText }));
    },
    [mutateItemDraft]
  );

  const updateItemRubricText = useCallback(
    (itemId: string, nextRubricText: string) => {
      mutateItemDraft(itemId, () => ({ rubricText: nextRubricText }));
    },
    [mutateItemDraft]
  );

  const acceptServerItemOverwrite = useCallback(
    (itemId: string, serverItem: QuestionImportDraftItem) => {
      clearTimerForItem(itemId);
      clearLocalImportDraft(userId, courseId, jobId, itemId);
      const opts = (serverItem.options || []).join('\n');
      const rubric = (serverItem.scoringRubric || []).join('\n');
      setDraftsById((prev) => {
        const cur = prev[itemId];
        const seq = cur ? cur.editSeq : 0;
        const nextEntry: PerItemDraftState = {
          itemId,
          draft: serverItem,
          optionsText: opts,
          rubricText: rubric,
          baseSnapshot: serverItem,
          savedServerItem: serverItem,
          baseUpdatedAt: serverItem.updatedAt,
          editSeq: seq,
          savedSeq: seq,
          status: 'clean',
          lastSavedAt: Date.now(),
          errorMessage: null,
          conflictServerItem: null,
          conflictSummary: null,
        };
        const next = { ...prev, [itemId]: nextEntry };
        draftsRef.current = next;
        return next;
      });
    },
    [clearTimerForItem, userId, courseId, jobId]
  );

  /**
   * 3-way smart merge for a conflicted item: combines non-overlapping edits from local & server,
   * advances baseUpdatedAt to server's latest version, and either auto-saves cleanly (when 0 fields clash)
   * or keeps local edits ready for final manual review/save.
   */
  const mergeConflictItem = useCallback(
    async (itemId: string): Promise<{ mergedFieldLabels: string[]; conflictFields: string[] } | null> => {
      const cur = draftsRef.current[itemId];
      if (!cur || !cur.conflictServerItem) return null;
      clearTimerForItem(itemId);

      const mergedRes = mergeImportDraftThreeWay({
        base: cur.baseSnapshot,
        local: cur.draft,
        localOptionsText: cur.optionsText,
        localRubricText: cur.rubricText,
        server: cur.conflictServerItem,
      });

      const nextSeq = cur.editSeq + 1;
      const serverVer = cur.conflictServerItem.updatedAt;
      saveLocalImportDraft(userId, courseId, jobId, itemId, {
        draft: mergedRes.mergedDraft,
        optionsText: mergedRes.mergedOptionsText,
        rubricText: mergedRes.mergedRubricText,
        baseUpdatedAt: serverVer,
        editSeq: nextSeq,
        savedAt: Date.now(),
      });

      setDraftsById((prev) => {
        const e = prev[itemId];
        if (!e || !e.conflictServerItem) return prev;
        const nextEntry: PerItemDraftState = {
          ...e,
          draft: mergedRes.mergedDraft,
          optionsText: mergedRes.mergedOptionsText,
          rubricText: mergedRes.mergedRubricText,
          baseSnapshot: e.conflictServerItem,
          savedServerItem: e.conflictServerItem,
          baseUpdatedAt: serverVer,
          editSeq: nextSeq,
          status: 'local_only',
          conflictServerItem: null,
          conflictSummary:
            mergedRes.conflictFields.length > 0
              ? `双方均修改了「${mergedRes.conflictFields.join('、')}」，已暂保留你的修改，请核对后保存`
              : `已自动合并非冲突字段（${mergedRes.mergedFieldLabels.join('；') || '无差异'}）`,
          errorMessage: null,
        };
        const next = { ...prev, [itemId]: nextEntry };
        draftsRef.current = next;
        return next;
      });

      // If zero overlapping fields conflicted, immediately sync the clean merged result against serverVer!
      if (mergedRes.conflictFields.length === 0) {
        await syncItemNow(itemId, { force: true, saveMode: 'manual' });
      }
      return {
        mergedFieldLabels: mergedRes.mergedFieldLabels,
        conflictFields: mergedRes.conflictFields,
      };
    },
    [clearTimerForItem, userId, courseId, jobId, syncItemNow]
  );

  const confirmExtractionFlags = useCallback(
    async (
      itemId: string,
      flags: { confirmType?: boolean; confirmRecognition?: boolean }
    ): Promise<QuestionImportDraftItem | null> => {
      return syncItemNow(itemId, {
        force: true,
        saveMode: 'manual',
        confirmType: flags.confirmType,
        confirmRecognition: flags.confirmRecognition,
      });
    },
    [syncItemNow]
  );

  const flushAllDirtyItems = useCallback(
    async (opts?: { targetItemIds?: string[]; throwOnError?: boolean }): Promise<boolean> => {
      const targetEntries = Object.values(draftsRef.current).filter((e) => {
        if (opts?.targetItemIds && !opts.targetItemIds.includes(e.itemId)) return false;
        return (
          e.editSeq > e.savedSeq ||
          e.status === 'local_only' ||
          e.status === 'sync_error' ||
          e.status === 'saving' ||
          e.status === 'conflict'
        );
      });

      const failures: string[] = [];

      // 1. Block immediately if any target item has an unresolved multi-window conflict
      for (const e of targetEntries) {
        if (e.status === 'conflict') {
          failures.push(`第 ${e.draft.rawNumber || '#'} 题存在版本冲突（请先对比合并、覆盖或采纳服务端版本）`);
        }
      }
      if (failures.length > 0) {
        if (opts?.throwOnError) {
          throw new Error(failures.join('；'));
        }
        return false;
      }

      // 2. Sync every dirty / in-flight / failed item and collect exact per-item failure reasons
      for (const e of targetEntries) {
        try {
          const inflight = inflightRef.current.get(e.itemId);
          if (inflight) {
            await inflight;
          }
          const latest = draftsRef.current[e.itemId];
          if (
            latest &&
            (latest.editSeq > latest.savedSeq ||
              latest.status === 'local_only' ||
              latest.status === 'sync_error' ||
              latest.status === 'conflict')
          ) {
            if (latest.status === 'conflict') {
              failures.push(`第 ${latest.draft.rawNumber || '#'} 题存在版本冲突`);
              continue;
            }
            const synced = await syncItemNow(e.itemId, { force: true, saveMode: 'manual' });
            if (!synced) {
              failures.push(`第 ${latest.draft.rawNumber || '#'} 题未完成同步`);
            }
          }
        } catch (err) {
          const latest = draftsRef.current[e.itemId];
          const num = latest?.draft.rawNumber || e.draft.rawNumber || '#';
          failures.push(`第 ${num} 题同步失败：${(err as Error).message || '网络异常'}`);
        }
      }

      // 3. Final post-flush verification: ZERO target items may remain unsaved/errored/conflicted!
      for (const e of targetEntries) {
        const after = draftsRef.current[e.itemId];
        if (!after) continue;
        if (after.status === 'conflict' || after.status === 'sync_error' || after.editSeq > after.savedSeq) {
          const num = after.draft.rawNumber || '#';
          if (!failures.some((f) => f.includes(`第 ${num} 题`))) {
            failures.push(`第 ${num} 题仍有未同步草稿（状态：${after.status}）`);
          }
        }
      }

      if (failures.length > 0) {
        if (opts?.throwOnError) {
          throw new Error(failures.join('；'));
        }
        return false;
      }
      return true;
    },
    [syncItemNow]
  );

  // Auto-retry any failed syncs when browser regains network connectivity!
  useEffect(() => {
    const win =
      typeof globalThis !== 'undefined'
        ? (globalThis as {
            addEventListener?: (t: string, cb: () => void) => void;
            removeEventListener?: (t: string, cb: () => void) => void;
          })
        : null;
    if (!win?.addEventListener || !win?.removeEventListener) return;
    const onOnline = () => {
      for (const entry of Object.values(draftsRef.current)) {
        if (entry.status === 'sync_error' || (entry.status === 'local_only' && entry.editSeq > entry.savedSeq)) {
          void syncItemNow(entry.itemId, { saveMode: 'autosave' }).catch(() => {});
        }
      }
    };
    win.addEventListener('online', onOnline);
    return () => win.removeEventListener?.('online', onOnline);
  }, [syncItemNow]);

  // Cancel timers and abort in-flight syncs on unmount (local backups remain safely persisted in localStorage!)
  useEffect(() => {
    return () => {
      scopeEpochRef.current += 1;
      scopeAbortRef.current.abort();
      for (const t of timersRef.current.values()) clearTimeout(t);
      timersRef.current.clear();
    };
  }, []);

  const hasAnyUnsaved = Object.values(draftsById).some(
    (e) => e.editSeq > e.savedSeq || e.status === 'saving' || e.status === 'sync_error' || e.status === 'conflict'
  );

  return {
    draftsById,
    draftsRef,
    hasAnyUnsaved,
    updateItemFields,
    updateItemType,
    updateItemOptionsText,
    updateItemRubricText,
    syncItemNow,
    flushAllDirtyItems,
    acceptServerItemOverwrite,
    mergeConflictItem,
    confirmExtractionFlags,
  };
}
