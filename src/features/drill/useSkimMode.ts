import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DrillMode,
  Question,
  SkimFilterMode,
  SkimHintLevel,
  SkimHintPayload,
  SkimQuestionRecord,
  SkimRoundSummary,
} from '../../shared/types';
import { drillApi } from './api';

export type SkimNavVisualState = 'unviewed' | 'idea' | 'hinted' | 'revealed';

export function getSkimNavVisualState(rec?: SkimQuestionRecord): SkimNavVisualState {
  if (!rec || !rec.viewed) return 'unviewed';
  if (rec.answerRevealed) return 'revealed';
  if (rec.maxHintLevel > 0) return 'hinted';
  if (rec.hasIdea) return 'idea';
  return 'unviewed';
}

export function isSkimWeakRecord(rec?: SkimQuestionRecord): boolean {
  if (!rec) return false;
  return rec.answerRevealed || rec.maxHintLevel > 0 || rec.isImportant;
}

export interface SkimScopedStats {
  total: number;
  viewed: number;
  hasIdea: number;
  hinted: number;
  revealed: number;
  important: number;
  remaining: number;
  weakCount: number;
  totalThinkingSeconds: number;
}

export function computeSkimStats(
  questions: Question[],
  records: Record<string, SkimQuestionRecord>
): SkimScopedStats {
  let viewed = 0;
  let hasIdea = 0;
  let hinted = 0;
  let revealed = 0;
  let important = 0;
  let weakCount = 0;
  let totalThinkingSeconds = 0;

  for (const q of questions) {
    const rec = records[q.id];
    if (!rec) continue;
    if (rec.viewed) viewed += 1;
    if (rec.isImportant) important += 1;
    if (isSkimWeakRecord(rec)) weakCount += 1;
    totalThinkingSeconds += rec.thinkingSeconds || 0;

    const visual = getSkimNavVisualState(rec);
    if (visual === 'revealed') revealed += 1;
    else if (visual === 'hinted') hinted += 1;
    else if (visual === 'idea') hasIdea += 1;
  }

  return {
    total: questions.length,
    viewed,
    hasIdea,
    hinted,
    revealed,
    important,
    remaining: Math.max(0, questions.length - viewed),
    weakCount,
    totalThinkingSeconds,
  };
}

function getModeStorageKey(userId: string): string {
  return `ec_drill_mode_${userId}`;
}

function getSkimCacheKey(userId: string, courseId: string): string {
  return `ec_skim_cache_${userId}_${courseId}`;
}

interface CachedSkimSnapshot {
  roundId: string;
  roundNo: number;
  currentQuestionId: string | null;
  filterMode: SkimFilterMode;
  records: Record<string, SkimQuestionRecord>;
}

function readLocalSkimCache(userId: string, courseId: string): CachedSkimSnapshot | null {
  try {
    const raw = localStorage.getItem(getSkimCacheKey(userId, courseId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedSkimSnapshot;
    if (!parsed || typeof parsed !== 'object' || !parsed.records) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeLocalSkimCache(userId: string, courseId: string, snap: CachedSkimSnapshot): void {
  try {
    localStorage.setItem(getSkimCacheKey(userId, courseId), JSON.stringify(snap));
  } catch {
    // ignore quota errors
  }
}

export interface QuestionHintBundle {
  level1?: SkimHintPayload;
  level2?: SkimHintPayload;
}

export interface UseSkimModeOptions {
  userId: string;
  courseId: string;
  currentQuestionId: string | null;
  onSyncError?: (msg: string) => void;
}

export function useSkimMode({ userId, courseId, currentQuestionId, onSyncError }: UseSkimModeOptions) {
  const [drillMode, setDrillModeState] = useState<DrillMode>(() => {
    try {
      const saved = localStorage.getItem(getModeStorageKey(userId));
      return saved === 'skim' ? 'skim' : 'normal';
    } catch {
      return 'normal';
    }
  });

  const [skimHydrated, setSkimHydrated] = useState(false);
  const [roundId, setRoundId] = useState('');
  const [roundNo, setRoundNo] = useState(1);
  const [skimFilter, setSkimFilterState] = useState<SkimFilterMode>('all');
  const [records, setRecords] = useState<Record<string, SkimQuestionRecord>>({});
  const [pastRounds, setPastRounds] = useState<SkimRoundSummary[]>([]);
  const [savedSkimQuestionId, setSavedSkimQuestionId] = useState<string | null>(null);

  // Per-question progressive disclosure UI state for the active view (0 = hidden, 1 = L1, 2 = L2, 3 = full answer)
  const [revealStageByQ, setRevealStageByQ] = useState<Record<string, 0 | 1 | 2 | 3>>({});
  const [hintsByQ, setHintsByQ] = useState<Record<string, QuestionHintBundle>>({});
  const [loadingHintLevel, setLoadingHintLevel] = useState<SkimHintLevel | null>(null);
  const [hintError, setHintError] = useState('');
  const [resettingSkim, setResettingSkim] = useState(false);

  // Track active thinking time per question (flushed on action/navigation)
  const questionEnteredAtRef = useRef<number>(Date.now());
  const recordsRef = useRef(records);
  recordsRef.current = records;
  const roundIdRef = useRef(roundId);
  roundIdRef.current = roundId;
  const roundNoRef = useRef(roundNo);
  roundNoRef.current = roundNo;
  const skimFilterRef = useRef(skimFilter);
  skimFilterRef.current = skimFilter;

  const setDrillMode = useCallback(
    (next: DrillMode) => {
      setDrillModeState(next);
      try {
        localStorage.setItem(getModeStorageKey(userId), next);
      } catch {
        // ignore
      }
    },
    [userId]
  );

  // Sync drillMode if userId changes
  useEffect(() => {
    try {
      const saved = localStorage.getItem(getModeStorageKey(userId));
      setDrillModeState(saved === 'skim' ? 'skim' : 'normal');
    } catch {
      setDrillModeState('normal');
    }
  }, [userId]);

  // Reset question entry timestamp when switching active question in skim mode
  useEffect(() => {
    questionEnteredAtRef.current = Date.now();
    setHintError('');
  }, [currentQuestionId, drillMode]);

  const consumeThinkingDelta = useCallback((): number => {
    const now = Date.now();
    const diffSec = Math.round((now - questionEnteredAtRef.current) / 1000);
    questionEnteredAtRef.current = now;
    return Math.max(0, Math.min(180, diffSec));
  }, []);

  // Hydrate skim state from local cache immediately + authoritative server state
  useEffect(() => {
    let cancelled = false;
    setSkimHydrated(false);
    setRevealStageByQ({});
    setHintsByQ({});

    const localSnap = readLocalSkimCache(userId, courseId);
    if (localSnap) {
      setRoundId(localSnap.roundId);
      setRoundNo(localSnap.roundNo);
      setSkimFilterState(localSnap.filterMode);
      setRecords(localSnap.records);
      setSavedSkimQuestionId(localSnap.currentQuestionId);
    } else {
      setRecords({});
      setSkimFilterState('all');
      setSavedSkimQuestionId(null);
    }

    drillApi
      .getSkimState(courseId)
      .then((res) => {
        if (cancelled) return;
        setRoundId(res.roundId);
        setRoundNo(res.roundNo);
        setSkimFilterState(res.filterMode || 'all');
        setRecords(res.records || {});
        setPastRounds(res.pastRounds || []);
        setSavedSkimQuestionId(res.currentQuestionId);
        writeLocalSkimCache(userId, courseId, {
          roundId: res.roundId,
          roundNo: res.roundNo,
          currentQuestionId: res.currentQuestionId,
          filterMode: res.filterMode || 'all',
          records: res.records || {},
        });
        setSkimHydrated(true);
      })
      .catch(() => {
        if (!cancelled) setSkimHydrated(true);
      });

    return () => {
      cancelled = true;
    };
  }, [userId, courseId]);

  const persistLocalSnap = useCallback(
    (nextRecords: Record<string, SkimQuestionRecord>, nextQId?: string | null, nextFilter?: SkimFilterMode) => {
      writeLocalSkimCache(userId, courseId, {
        roundId: roundIdRef.current,
        roundNo: roundNoRef.current,
        currentQuestionId: nextQId !== undefined ? nextQId : currentQuestionId,
        filterMode: nextFilter !== undefined ? nextFilter : skimFilterRef.current,
        records: nextRecords,
      });
    },
    [userId, courseId, currentQuestionId]
  );

  const commitRecord = useCallback(
    async (
      questionId: string,
      patch: {
        viewed?: boolean;
        hintLevel?: 0 | 1 | 2;
        answerRevealed?: boolean;
        hasIdea?: boolean;
        isImportant?: boolean;
        incrementViewCount?: boolean;
        thinkingDeltaSeconds?: number;
        currentQuestionId?: string | null;
        filterMode?: SkimFilterMode;
      }
    ) => {
      const now = new Date().toISOString();
      const prev = recordsRef.current[questionId];
      const delta = patch.thinkingDeltaSeconds ?? 0;

      // Optimistic local merge preserving non-destructive hint/answer flags
      const optimistic: SkimQuestionRecord = {
        questionId,
        viewed: prev ? true : patch.viewed !== false,
        maxHintLevel: Math.max(prev?.maxHintLevel || 0, patch.hintLevel || 0) as 0 | 1 | 2,
        answerRevealed: Boolean(prev?.answerRevealed || patch.answerRevealed),
        hasIdea: patch.hasIdea !== undefined ? Boolean(prev?.hasIdea || patch.hasIdea) : Boolean(prev?.hasIdea),
        isImportant: patch.isImportant !== undefined ? Boolean(patch.isImportant) : Boolean(prev?.isImportant),
        viewCount: prev ? prev.viewCount + (patch.incrementViewCount ? 1 : 0) : 1,
        lastViewedAt: now,
        thinkingSeconds: (prev?.thinkingSeconds || 0) + delta,
      };

      const nextMap = { ...recordsRef.current, [questionId]: optimistic };
      recordsRef.current = nextMap;
      setRecords(nextMap);
      persistLocalSnap(nextMap, patch.currentQuestionId, patch.filterMode);

      try {
        const res = await drillApi.recordSkimInteraction(courseId, {
          questionId,
          ...patch,
        });
        setRoundId(res.roundId);
        setRoundNo(res.roundNo);
        const syncedMap = { ...recordsRef.current, [questionId]: res.record };
        recordsRef.current = syncedMap;
        setRecords(syncedMap);
        persistLocalSnap(syncedMap, patch.currentQuestionId, patch.filterMode);
      } catch (err) {
        onSyncError?.((err as Error).message || '看刷进度同步失败，已暂存本地');
      }
    },
    [courseId, persistLocalSnap, onSyncError]
  );

  const setSkimFilter = useCallback(
    (next: SkimFilterMode) => {
      setSkimFilterState(next);
      skimFilterRef.current = next;
      persistLocalSnap(recordsRef.current, currentQuestionId, next);
      void drillApi.saveSkimMeta(courseId, { filterMode: next }).catch(() => {});
    },
    [courseId, currentQuestionId, persistLocalSnap]
  );

  const saveCurrentSkimPosition = useCallback(
    (nextQuestionId: string | null) => {
      setSavedSkimQuestionId(nextQuestionId);
      persistLocalSnap(recordsRef.current, nextQuestionId, skimFilterRef.current);
      void drillApi.saveSkimMeta(courseId, { currentQuestionId: nextQuestionId }).catch(() => {});
    },
    [courseId, persistLocalSnap]
  );

  /**
   * Request Level 1 (local-first, 0 Token) or Level 2 (cache-first, on-demand AI) hint.
   * NEVER auto-called on question switch!
   */
  const requestHint = useCallback(
    async (questionId: string, level: SkimHintLevel) => {
      setHintError('');
      const existingBundle = hintsByQ[questionId];
      const cached = level === 1 ? existingBundle?.level1 : existingBundle?.level2;

      setRevealStageByQ((prev) => ({
        ...prev,
        [questionId]: Math.max(prev[questionId] || 0, level) as 0 | 1 | 2 | 3,
      }));

      const delta = consumeThinkingDelta();
      void commitRecord(questionId, {
        viewed: true,
        hintLevel: level,
        thinkingDeltaSeconds: delta,
        currentQuestionId: questionId,
      });

      if (cached) return cached;

      setLoadingHintLevel(level);
      try {
        const hint = await drillApi.getSkimHint(questionId, level);
        setHintsByQ((prev) => ({
          ...prev,
          [questionId]: {
            ...prev[questionId],
            ...(level === 1 ? { level1: hint } : { level2: hint }),
          },
        }));
        return hint;
      } catch (err) {
        setHintError((err as Error).message || '提示加载失败，请重试');
        return null;
      } finally {
        setLoadingHintLevel(null);
      }
    },
    [hintsByQ, consumeThinkingDelta, commitRecord]
  );

  const revealAnswer = useCallback(
    (questionId: string) => {
      setHintError('');
      setRevealStageByQ((prev) => ({ ...prev, [questionId]: 3 }));
      const delta = consumeThinkingDelta();
      void commitRecord(questionId, {
        viewed: true,
        answerRevealed: true,
        thinkingDeltaSeconds: delta,
        currentQuestionId: questionId,
      });
    },
    [consumeThinkingDelta, commitRecord]
  );

  const markHasIdea = useCallback(
    (questionId: string, nextQuestionId: string | null) => {
      const delta = consumeThinkingDelta();
      void commitRecord(questionId, {
        viewed: true,
        hasIdea: true,
        incrementViewCount: true,
        thinkingDeltaSeconds: delta,
        currentQuestionId: nextQuestionId ?? questionId,
      });
    },
    [consumeThinkingDelta, commitRecord]
  );

  const markViewedOnLeave = useCallback(
    (questionId: string, nextQuestionId: string | null) => {
      const delta = consumeThinkingDelta();
      if (delta >= 2 || recordsRef.current[questionId]) {
        void commitRecord(questionId, {
          viewed: true,
          thinkingDeltaSeconds: delta,
          currentQuestionId: nextQuestionId ?? questionId,
        });
      } else {
        saveCurrentSkimPosition(nextQuestionId);
      }
    },
    [consumeThinkingDelta, commitRecord, saveCurrentSkimPosition]
  );

  const toggleImportant = useCallback(
    (questionId: string) => {
      const prev = recordsRef.current[questionId];
      const nextVal = !prev?.isImportant;
      void commitRecord(questionId, {
        viewed: prev?.viewed ?? true,
        isImportant: nextVal,
        currentQuestionId: questionId,
      });
    },
    [commitRecord]
  );

  const resetSkimRound = useCallback(
    async (keepFilter: SkimFilterMode = 'all') => {
      setResettingSkim(true);
      try {
        const fresh = await drillApi.resetSkimRound(courseId, { filterMode: keepFilter });
        setRoundId(fresh.roundId);
        setRoundNo(fresh.roundNo);
        setSkimFilterState(fresh.filterMode);
        setRecords(fresh.records || {});
        setPastRounds(fresh.pastRounds || []);
        setSavedSkimQuestionId(null);
        setRevealStageByQ({});
        writeLocalSkimCache(userId, courseId, {
          roundId: fresh.roundId,
          roundNo: fresh.roundNo,
          currentQuestionId: null,
          filterMode: fresh.filterMode,
          records: {},
        });
        return fresh;
      } finally {
        setResettingSkim(false);
      }
    },
    [userId, courseId]
  );

  const currentStage = useMemo<0 | 1 | 2 | 3>(() => {
    if (!currentQuestionId) return 0;
    return revealStageByQ[currentQuestionId] ?? 0;
  }, [currentQuestionId, revealStageByQ]);

  const currentHintBundle = useMemo<QuestionHintBundle>(() => {
    if (!currentQuestionId) return {};
    return hintsByQ[currentQuestionId] || {};
  }, [currentQuestionId, hintsByQ]);

  return {
    drillMode,
    setDrillMode,
    skimHydrated,
    roundId,
    roundNo,
    skimFilter,
    setSkimFilter,
    records,
    pastRounds,
    savedSkimQuestionId,
    currentStage,
    currentHintBundle,
    loadingHintLevel,
    hintError,
    resettingSkim,
    requestHint,
    revealAnswer,
    markHasIdea,
    markViewedOnLeave,
    toggleImportant,
    saveCurrentSkimPosition,
    resetSkimRound,
  };
}
