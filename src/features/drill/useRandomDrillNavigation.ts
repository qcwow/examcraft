import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Question } from '../../../shared/contracts';
import { getUserStorageItem, setUserStorageItem } from '../../shared/storage/userStorage';
import {
  buildRandomDrillScopeKey,
  countRemainingRandomCandidates,
  createEmptyRandomDrillState,
  findNextRandomHistoryIndex,
  findPreviousRandomHistoryIndex,
  pickBalancedNextQuestion,
  recordRandomVisit,
  resetRandomDrillRound,
  stepPreviousInRandomHistory,
  type BalancedPickResult,
  type RandomDrillState,
} from './randomDrillEngine';

const RANDOM_PREF_KEY_PREFIX = 'drill_random_next_enabled';
const RANDOM_STATE_KEY_PREFIX = 'drill_random_state_v1';

function hashScopeKey(raw: string): string {
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function readPersistedRandomState(userId: string, storageKey: string): RandomDrillState | null {
  try {
    const raw = getUserStorageItem(userId, storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RandomDrillState>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      roundNumber: typeof parsed.roundNumber === 'number' && parsed.roundNumber >= 1 ? parsed.roundNumber : 1,
      visitedIds: Array.isArray(parsed.visitedIds) ? parsed.visitedIds.filter((x): x is string => typeof x === 'string') : [],
      historyIds: Array.isArray(parsed.historyIds) ? parsed.historyIds.filter((x): x is string => typeof x === 'string') : [],
      historyIndex: typeof parsed.historyIndex === 'number' ? parsed.historyIndex : -1,
      kpVisitCounts:
        parsed.kpVisitCounts && typeof parsed.kpVisitCounts === 'object'
          ? (parsed.kpVisitCounts as Record<string, number>)
          : {},
      recentKpQueue: Array.isArray(parsed.recentKpQueue)
        ? parsed.recentKpQueue.filter((x): x is string => typeof x === 'string')
        : [],
      currentQuestionId: typeof parsed.currentQuestionId === 'string' ? parsed.currentQuestionId : null,
    };
  } catch {
    return null;
  }
}

export interface UseRandomDrillNavigationParams {
  userId: string;
  courseId: string;
  disabled: boolean; // true for fixed past-paper sessions
  mode: 'normal' | 'skim';
  drillRoundNo: number;
  candidates: Question[];
  currentQuestion: Question | null;
  preferTeacherFocus: boolean;
  filterKeyParams: {
    type: string;
    chapterId: string;
    kpId: string;
    source: string;
    difficulty: string;
    keyword: string;
    scopeFilter: string;
    skimFilter: string;
    includeOutOfScope: boolean;
    includeUnverified: boolean;
    formalSubsetKey: string;
  };
}

export function useRandomDrillNavigation({
  userId,
  courseId,
  disabled,
  mode,
  drillRoundNo,
  candidates,
  currentQuestion,
  preferTeacherFocus,
  filterKeyParams,
}: UseRandomDrillNavigationParams) {
  const prefKey = `${RANDOM_PREF_KEY_PREFIX}:${courseId}`;

  const [enabled, setEnabledState] = useState<boolean>(() => {
    const saved = getUserStorageItem(userId, prefKey);
    return saved === '1';
  });

  // Re-load user/course preference when userId or courseId switches
  useEffect(() => {
    const saved = getUserStorageItem(userId, `${RANDOM_PREF_KEY_PREFIX}:${courseId}`);
    setEnabledState(saved === '1');
  }, [userId, courseId]);

  const setEnabled = useCallback(
    (next: boolean) => {
      setEnabledState(next);
      setUserStorageItem(userId, `${RANDOM_PREF_KEY_PREFIX}:${courseId}`, next ? '1' : '0');
    },
    [userId, courseId]
  );

  const scopeSignature = useMemo(
    () =>
      buildRandomDrillScopeKey({
        courseId,
        mode,
        drillRoundNo,
        ...filterKeyParams,
      }),
    [courseId, mode, drillRoundNo, filterKeyParams]
  );

  const stateStorageKey = useMemo(
    () => `${RANDOM_STATE_KEY_PREFIX}:${courseId}:${hashScopeKey(scopeSignature)}`,
    [courseId, scopeSignature]
  );

  const [randomState, setRandomState] = useState<RandomDrillState>(() => {
    return readPersistedRandomState(userId, stateStorageKey) || createEmptyRandomDrillState(1);
  });

  const stateRef = useRef<RandomDrillState>(randomState);
  stateRef.current = randomState;

  // Hydrate scoped random state when scope / user / course / round changes
  useEffect(() => {
    const restored = readPersistedRandomState(userId, stateStorageKey) || createEmptyRandomDrillState(1);
    stateRef.current = restored;
    setRandomState(restored);
  }, [userId, stateStorageKey]);

  const persistState = useCallback(
    (next: RandomDrillState) => {
      stateRef.current = next;
      setRandomState(next);
      try {
        setUserStorageItem(userId, stateStorageKey, JSON.stringify(next));
      } catch {
        // ignore quota errors gracefully
      }
    },
    [stateStorageKey, userId]
  );

  const active = enabled && !disabled;

  // Anchor the current question in random state when random mode is active (without triggering random jumps!)
  useEffect(() => {
    if (!active || !currentQuestion) return;
    const cur = stateRef.current;
    const curHistId =
      cur.historyIndex >= 0 && cur.historyIndex < cur.historyIds.length ? cur.historyIds[cur.historyIndex] : null;
    if (cur.visitedIds.includes(currentQuestion.id) && curHistId === currentQuestion.id) return;
    const next = recordRandomVisit(cur, currentQuestion, { truncateForward: false });
    persistState(next);
  }, [active, currentQuestion, persistState]);

  const candidateIdSet = useMemo(() => new Set(candidates.map((q) => q.id)), [candidates]);

  const canGoPrev = useMemo(() => {
    if (!active) return false;
    return findPreviousRandomHistoryIndex(randomState, candidateIdSet) >= 0;
  }, [active, randomState, candidateIdSet]);

  const hasForwardHistory = useMemo(() => {
    if (!active) return false;
    return findNextRandomHistoryIndex(randomState, candidateIdSet) >= 0;
  }, [active, randomState, candidateIdSet]);

  const remainingUnvisitedCount = useMemo(() => {
    if (!active) return 0;
    return countRemainingRandomCandidates(randomState, candidates, currentQuestion?.id || null);
  }, [active, randomState, candidates, currentQuestion?.id]);

  const isRoundComplete = active && candidates.length > 1 && !hasForwardHistory && remainingUnvisitedCount === 0;

  const canGoNext = useMemo(() => {
    if (!active) return false;
    if (candidates.length <= 1) return false;
    return hasForwardHistory || remainingUnvisitedCount > 0;
  }, [active, candidates.length, hasForwardHistory, remainingUnvisitedCount]);

  const visitedCountInScope = useMemo(() => {
    if (!active || candidates.length === 0) return 0;
    const vSet = new Set(randomState.visitedIds);
    if (currentQuestion && candidateIdSet.has(currentQuestion.id)) vSet.add(currentQuestion.id);
    let cnt = 0;
    for (const id of candidateIdSet) {
      if (vSet.has(id)) cnt += 1;
    }
    return cnt;
  }, [active, candidates.length, randomState.visitedIds, currentQuestion, candidateIdSet]);

  const drawNext = useCallback((): BalancedPickResult => {
    const result = pickBalancedNextQuestion(candidates, stateRef.current, currentQuestion?.id || null, {
      preferTeacherFocus,
    });
    if (result.nextState !== stateRef.current) {
      persistState(result.nextState);
    }
    return result;
  }, [candidates, currentQuestion?.id, preferTeacherFocus, persistState]);

  const stepPrev = useCallback((): string | null => {
    const stepped = stepPreviousInRandomHistory(stateRef.current, candidates);
    if (!stepped) return null;
    persistState(stepped.nextState);
    return stepped.questionId;
  }, [candidates, persistState]);

  const recordManualJump = useCallback(
    (targetQuestion: Question) => {
      if (!active) return;
      const next = recordRandomVisit(stateRef.current, targetQuestion, { truncateForward: true });
      persistState(next);
    },
    [active, persistState]
  );

  const startNewRound = useCallback(
    (anchorQuestion?: Question | null) => {
      const next = resetRandomDrillRound(stateRef.current, anchorQuestion || null);
      persistState(next);
      return next;
    },
    [persistState]
  );

  return {
    enabled,
    active,
    setEnabled,
    state: randomState,
    canGoPrev,
    canGoNext,
    isRoundComplete,
    remainingUnvisitedCount,
    visitedCountInScope,
    drawNext,
    stepPrev,
    recordManualJump,
    startNewRound,
  };
}
