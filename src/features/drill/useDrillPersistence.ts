import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DrillDraftItem,
  DrillFilterState,
  DrillRoundSummary,
  DrillSessionStateResponse,
  GradeResult,
} from '../../shared/types';
import { drillApi } from './api';
import {
  DrillPersistenceCoordinator,
  getDrillStorageKey,
  mergeServerAndLocalDrillState,
  readLocalDrillSnapshot,
  recoveredToGradeResult,
  type DrillMetaState,
  type DrillSyncState,
} from './drillPersistence';

export interface HydratedDrillPayload {
  sessionId: string;
  roundNo: number;
  version: number;
  pastRounds: DrillRoundSummary[];
  recoveredCount: number;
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
}

/**
 * Encapsulates specialized drill persistence, round-isolated optimistic locking,
 * debounced & unload sync, multi-tab synchronization, and round-reset cancellation.
 */
export function useDrillPersistence(params: {
  userId: string;
  courseId: string;
  initialChapterId?: string | null;
  initialKpId?: string | null;
  onHydrated: (data: HydratedDrillPayload) => void;
  onOfflineFallback: (drafts: Record<string, DrillDraftItem>) => void;
  onRoundSwitched: (fresh: DrillSessionStateResponse) => void;
  onServerMerged: (fresh: DrillSessionStateResponse, mergedDrafts: Record<string, DrillDraftItem>) => void;
}) {
  const {
    userId,
    courseId,
    initialChapterId,
    initialKpId,
    onHydrated,
    onOfflineFallback,
    onRoundSwitched,
    onServerMerged,
  } = params;

  const [hydrated, setHydrated] = useState(false);
  const [sessionId, setSessionId] = useState('');
  const [roundNo, setRoundNo] = useState(1);
  const [sessionVersion, setSessionVersion] = useState(1);
  const [syncState, setSyncState] = useState<DrillSyncState>('idle');
  const [syncErrorMsg, setSyncErrorMsg] = useState('');

  const coordinatorRef = useRef<DrillPersistenceCoordinator | null>(null);
  const syncTimerRef = useRef<number | null>(null);

  const callbacksRef = useRef({ onHydrated, onOfflineFallback, onRoundSwitched, onServerMerged });
  callbacksRef.current = { onHydrated, onOfflineFallback, onRoundSwitched, onServerMerged };

  const clearSyncTimer = useCallback(() => {
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
  }, []);

  // Initialize coordinator & hydrate authoritative server state + local cache
  useEffect(() => {
    let cancelled = false;
    const loadAc = new AbortController();
    clearSyncTimer();
    coordinatorRef.current?.dispose();
    setHydrated(false);
    setSyncErrorMsg('');

    const coord = new DrillPersistenceCoordinator({
      userId,
      courseId,
      saveToServer: (cId, payload, signal) => drillApi.saveDrillState(cId, payload, { signal }),
      fetchLatestState: (cId, signal) => drillApi.getDrillState(cId, { signal }),
      onSyncStateChange: (next, meta) => {
        if (cancelled) return;
        setSyncState(next);
        if (meta?.version !== undefined) setSessionVersion(meta.version);
        if (next === 'synced') setSyncErrorMsg('');
        else if (meta?.errorMessage) setSyncErrorMsg(meta.errorMessage);
      },
      onRoundSwitched: (fresh) => {
        if (cancelled) return;
        clearSyncTimer();
        setSessionId(fresh.sessionId);
        setRoundNo(fresh.roundNo);
        setSessionVersion(fresh.version);
        callbacksRef.current.onRoundSwitched(fresh);
      },
      onServerMerged: (fresh, mergedDrafts) => {
        if (cancelled) return;
        setSessionVersion(fresh.version);
        callbacksRef.current.onServerMerged(fresh, mergedDrafts);
      },
    });
    coordinatorRef.current = coord;

    const localSnap = readLocalDrillSnapshot(userId, courseId);

    drillApi
      .getDrillState(courseId, { signal: loadAc.signal })
      .then((serverState) => {
        if (cancelled) return;
        const merged = mergeServerAndLocalDrillState({
          server: serverState,
          local: localSnap,
          initialChapterId,
          initialKpId,
        });

        setSessionId(serverState.sessionId);
        setRoundNo(serverState.roundNo);
        setSessionVersion(serverState.version);

        coord.hydrate({
          sessionId: serverState.sessionId,
          roundNo: serverState.roundNo,
          version: serverState.version,
          meta: {
            filters: merged.filters,
            questionIds: merged.questionIds,
            currentQuestionId: merged.currentQuestionId,
            lastSubmittedQuestionId: merged.lastSubmittedQuestionId,
            navPage: merged.navPage,
          },
          drafts: merged.drafts,
          unsyncedDraftIds: merged.unsyncedDraftIds,
        });

        callbacksRef.current.onHydrated({
          sessionId: serverState.sessionId,
          roundNo: serverState.roundNo,
          version: serverState.version,
          pastRounds: serverState.pastRounds || [],
          recoveredCount: serverState.recoveredHistoryCount || 0,
          filters: merged.filters,
          questionIds: merged.questionIds,
          currentQuestionId: merged.currentQuestionId,
          lastSubmittedQuestionId: merged.lastSubmittedQuestionId,
          navPage: merged.navPage,
          answers: merged.answers,
          photos: merged.photos,
          results: merged.results,
          drafts: merged.drafts,
          unsyncedDraftIds: merged.unsyncedDraftIds,
        });
        setHydrated(true);
      })
      .catch((err) => {
        if (cancelled) return;
        setSyncState('unsynced');
        setSyncErrorMsg((err as Error).message || '加载云端进度失败，暂用本地缓存');
        if (localSnap) {
          callbacksRef.current.onOfflineFallback(localSnap.drafts || {});
        }
        setHydrated(true);
      });

    return () => {
      cancelled = true;
      loadAc.abort();
      clearSyncTimer();
      coord.dispose();
    };
  }, [userId, courseId, initialChapterId, initialKpId, clearSyncTimer]);

  const flushNow = useCallback(async () => {
    clearSyncTimer();
    const coord = coordinatorRef.current;
    if (!coord || !hydrated) return false;
    return coord.flush();
  }, [clearSyncTimer, hydrated]);

  const scheduleFlush = useCallback(
    (delayMs = 450) => {
      if (!hydrated || !coordinatorRef.current) return;
      clearSyncTimer();
      syncTimerRef.current = window.setTimeout(() => {
        syncTimerRef.current = null;
        void coordinatorRef.current?.flush();
      }, delayMs);
    },
    [hydrated, clearSyncTimer]
  );

  const recordDraftEdit = useCallback(
    (qid: string, draft: DrillDraftItem, delayMs = 600) => {
      if (!hydrated || !coordinatorRef.current) return;
      coordinatorRef.current.recordDraftEdit(qid, draft);
      scheduleFlush(delayMs);
    },
    [hydrated, scheduleFlush]
  );

  const recordMetaEdit = useCallback(
    (patch: Partial<DrillMetaState>, delayMs = 350) => {
      if (!hydrated || !coordinatorRef.current) return;
      coordinatorRef.current.recordMetaEdit(patch);
      scheduleFlush(delayMs);
    },
    [hydrated, scheduleFlush]
  );

  const markQuestionSubmitted = useCallback(
    (qid: string, opts?: { currentQuestionId?: string | null; questionIds?: string[] }) => {
      if (!hydrated || !coordinatorRef.current) return;
      coordinatorRef.current.markQuestionSubmitted(qid, opts);
      clearSyncTimer();
      void coordinatorRef.current.flush();
    },
    [hydrated, clearSyncTimer]
  );

  const resetRound = useCallback(
    async (opts: { keepFilters: DrillFilterState; filterSummaryLabel: string; fallbackFirstQuestionId: string | null }) => {
      // CRITICAL: cancel debounce timer & abort any in-flight Round N save BEFORE resetting!
      clearSyncTimer();
      coordinatorRef.current?.cancelPendingForReset();

      const fresh = await drillApi.resetDrillRound(courseId, {
        confirmReset: true,
        keepFilters: { ...opts.keepFilters, scopeFilter: 'all' },
        filterSummaryLabel: opts.filterSummaryLabel,
      });

      setSessionId(fresh.sessionId);
      setRoundNo(fresh.roundNo);
      setSessionVersion(fresh.version);
      coordinatorRef.current?.hydrate({
        sessionId: fresh.sessionId,
        roundNo: fresh.roundNo,
        version: fresh.version,
        meta: {
          filters: { ...opts.keepFilters, scopeFilter: 'all' },
          questionIds: [],
          currentQuestionId: opts.fallbackFirstQuestionId,
          lastSubmittedQuestionId: null,
          navPage: 0,
        },
        drafts: {},
        unsyncedDraftIds: [],
      });
      return fresh;
    },
    [courseId, clearSyncTimer]
  );

  // Flush with keepalive (including sessionId + roundNo + version!) on pagehide / tab hidden
  useEffect(() => {
    const flushKeepalive = () => {
      const coord = coordinatorRef.current;
      if (!hydrated || !coord) return;
      coord.persistLocalNow();
      const payload = coord.buildKeepalivePayload();
      if (!payload) return;
      try {
        void fetch(`/api/questions/course/${encodeURIComponent(courseId)}/drill-state`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          keepalive: true,
        });
      } catch {
        // ignore
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushKeepalive();
    };
    window.addEventListener('pagehide', flushKeepalive);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flushKeepalive);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [hydrated, courseId]);

  // Multi-tab sync via storage event on per-user scoped key
  useEffect(() => {
    const scopedSuffix = getDrillStorageKey(courseId);
    const onStorage = (e: StorageEvent) => {
      if (!e.key || !e.key.includes(userId) || !e.key.endsWith(scopedSuffix)) return;
      const coord = coordinatorRef.current;
      if (!coord) return;
      drillApi
        .getDrillState(courseId)
        .then((srv) => {
          const cur = coord.getState();
          if (srv.sessionId !== cur.sessionId || srv.roundNo !== cur.roundNo) {
            clearSyncTimer();
            coord.hydrate({
              sessionId: srv.sessionId,
              roundNo: srv.roundNo,
              version: srv.version,
              meta: {
                filters: srv.filters,
                questionIds: srv.questionIds,
                currentQuestionId: srv.currentQuestionId,
                lastSubmittedQuestionId: null,
                navPage: srv.navPage,
              },
              drafts: srv.drafts || {},
              unsyncedDraftIds: [],
            });
            setSessionId(srv.sessionId);
            setRoundNo(srv.roundNo);
            setSessionVersion(srv.version);
            callbacksRef.current.onRoundSwitched(srv);
            return;
          }
          // Same round: merge server submissions + non-dirty drafts without clobbering local edits
          const mergedDrafts: Record<string, DrillDraftItem> = { ...(srv.drafts || {}) };
          for (const qid of cur.dirtyDraftIds) {
            if (cur.drafts[qid]) mergedDrafts[qid] = cur.drafts[qid];
          }
          callbacksRef.current.onServerMerged(srv, mergedDrafts);
        })
        .catch(() => {});
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [userId, courseId, clearSyncTimer]);

  return {
    hydrated,
    sessionId,
    roundNo,
    sessionVersion,
    syncState,
    syncErrorMsg,
    recordDraftEdit,
    recordMetaEdit,
    markQuestionSubmitted,
    flushNow,
    resetRound,
    coordinatorRef,
    recoveredToGradeResult,
  };
}
