import type { Question } from '../../../shared/contracts';

export const UNKNOWN_KP_BUCKET = '__unknown_kp__';
export const DEFAULT_RECENT_KP_WINDOW = 5;

export interface RandomDrillState {
  roundNumber: number;
  visitedIds: string[];
  historyIds: string[];
  historyIndex: number;
  kpVisitCounts: Record<string, number>;
  /** Rolling queue of recently visited KP buckets (oldest -> newest) */
  recentKpQueue: string[];
  currentQuestionId: string | null;
}

export interface BalancedPickOptions {
  preferTeacherFocus?: boolean;
  recentWindowSize?: number;
  rng?: () => number;
}

export type BalancedPickResult =
  | {
      status: 'history_forward';
      nextQuestionId: string;
      nextState: RandomDrillState;
    }
  | {
      status: 'picked';
      nextQuestionId: string;
      nextState: RandomDrillState;
      selectedKpKey: string;
      overlapCount: number;
      remainingUnvisitedCount: number;
    }
  | {
      status: 'round_complete';
      nextQuestionId: null;
      nextState: RandomDrillState;
      remainingUnvisitedCount: 0;
    }
  | {
      status: 'single_question' | 'empty';
      nextQuestionId: null;
      nextState: RandomDrillState;
      remainingUnvisitedCount: 0;
    };

export function normalizeKpName(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-_./·•,:;()（）【】[\]《》“”"'`]+/g, '');
}

/**
 * Extract canonical KP keys for a question.
 * Priority: stable linkedKps[].kpId -> normalized knowledgePoints[] names.
 * Returns [] if the question has no knowledge points attached.
 */
export function extractCanonicalKpKeys(q: Pick<Question, 'linkedKps' | 'knowledgePoints'>): string[] {
  const keys = new Set<string>();
  if (Array.isArray(q.linkedKps) && q.linkedKps.length > 0) {
    for (const link of q.linkedKps) {
      const id = String(link?.kpId || '').trim();
      if (id) {
        keys.add(`kp:${id}`);
      } else if (link?.kpName) {
        const norm = normalizeKpName(link.kpName);
        if (norm) keys.add(`name:${norm}`);
      }
    }
  }
  if (keys.size === 0 && Array.isArray(q.knowledgePoints)) {
    for (const name of q.knowledgePoints) {
      const norm = normalizeKpName(name);
      if (norm) keys.add(`name:${norm}`);
    }
  }
  return Array.from(keys).sort();
}

/**
 * Effective KP bucket keys used by the balanced selector.
 * Questions missing KPs are grouped into an explicit UNKNOWN_KP_BUCKET so they:
 *  - can still be fairly sampled
 *  - are NEVER mistaken for unique distinct KPs with artificial zero-overlap priority
 */
export function extractEffectiveKpBuckets(q: Pick<Question, 'linkedKps' | 'knowledgePoints'>): string[] {
  const canonical = extractCanonicalKpKeys(q);
  return canonical.length > 0 ? canonical : [UNKNOWN_KP_BUCKET];
}

export function countKpIntersection(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setB = new Set(b);
  let count = 0;
  for (const item of a) {
    if (setB.has(item)) count += 1;
  }
  return count;
}

export function isTeacherFocusQuestion(q: Pick<Question, 'scopeStatus' | 'tags'>): boolean {
  const scope = String(q.scopeStatus || '').toLowerCase();
  if (scope === 'must_test' || scope === 'high_freq') return true;
  if (Array.isArray(q.tags)) {
    for (const t of q.tags) {
      const s = String(t || '');
      if (s.includes('重点') || s.includes('必考') || s.includes('高频')) return true;
    }
  }
  return false;
}

export function createEmptyRandomDrillState(roundNumber = 1): RandomDrillState {
  return {
    roundNumber,
    visitedIds: [],
    historyIds: [],
    historyIndex: -1,
    kpVisitCounts: {},
    recentKpQueue: [],
    currentQuestionId: null,
  };
}

function clampRngValue(rng: () => number): number {
  const v = rng();
  if (!Number.isFinite(v) || v < 0) return 0;
  if (v >= 1) return 0.999999999;
  return v;
}

function pickWeightedIndex(weights: readonly number[], rng: () => number): number {
  if (weights.length <= 1) return 0;
  let total = 0;
  for (const w of weights) total += Math.max(0, w);
  if (total <= 0) {
    return Math.floor(clampRngValue(rng) * weights.length);
  }
  let r = clampRngValue(rng) * total;
  for (let i = 0; i < weights.length; i++) {
    r -= Math.max(0, weights[i]);
    if (r < 0) return i;
  }
  return weights.length - 1;
}

function appendRecentKps(prevQueue: readonly string[], kps: readonly string[], windowSize: number): string[] {
  const maxEntries = Math.max(windowSize * 3, 12);
  const next = [...prevQueue];
  for (const k of kps) {
    next.push(k);
  }
  if (next.length > maxEntries) {
    return next.slice(next.length - maxEntries);
  }
  return next;
}

/**
 * Record visiting a question (either initial anchor, random draw, or manual jump from answer sheet).
 * - Preserves linear history; truncates forward branch only when branching from the middle of history.
 * - Increments kpVisitCounts and visitedIds at most ONCE per question per round.
 */
export function recordRandomVisit(
  state: RandomDrillState,
  question: Pick<Question, 'id' | 'linkedKps' | 'knowledgePoints'>,
  options?: { recentWindowSize?: number; truncateForward?: boolean }
): RandomDrillState {
  const windowSize = options?.recentWindowSize ?? DEFAULT_RECENT_KP_WINDOW;
  const truncateForward = options?.truncateForward ?? true;

  const alreadyVisited = state.visitedIds.includes(question.id);
  const kpBuckets = extractEffectiveKpBuckets(question);

  const visitedIds = alreadyVisited ? state.visitedIds : [...state.visitedIds, question.id];
  const kpVisitCounts = alreadyVisited ? state.kpVisitCounts : { ...state.kpVisitCounts };
  if (!alreadyVisited) {
    for (const kp of kpBuckets) {
      kpVisitCounts[kp] = (kpVisitCounts[kp] || 0) + 1;
    }
  }

  let historyIds = state.historyIds;
  let historyIndex = state.historyIndex;
  const currentHistoryId = historyIndex >= 0 && historyIndex < historyIds.length ? historyIds[historyIndex] : null;

  if (currentHistoryId !== question.id) {
    const base =
      truncateForward && historyIndex >= 0 && historyIndex < historyIds.length - 1
        ? historyIds.slice(0, historyIndex + 1)
        : [...historyIds];
    base.push(question.id);
    // Cap history to 2000 entries to prevent unbounded localStorage growth
    if (base.length > 2000) {
      historyIds = base.slice(base.length - 2000);
    } else {
      historyIds = base;
    }
    historyIndex = historyIds.length - 1;
  }

  const recentKpQueue = appendRecentKps(state.recentKpQueue, kpBuckets, windowSize);

  return {
    ...state,
    visitedIds,
    historyIds,
    historyIndex,
    kpVisitCounts,
    recentKpQueue,
    currentQuestionId: question.id,
  };
}

/**
 * Compute how many valid previous history steps exist inside the current candidate set.
 */
export function findPreviousRandomHistoryIndex(
  state: RandomDrillState,
  candidateIdSet: ReadonlySet<string>
): number {
  if (state.historyIndex <= 0 || state.historyIds.length === 0) return -1;
  for (let i = state.historyIndex - 1; i >= 0; i--) {
    if (candidateIdSet.has(state.historyIds[i])) {
      return i;
    }
  }
  return -1;
}

/**
 * Compute the next valid forward history index inside the current candidate set.
 */
export function findNextRandomHistoryIndex(
  state: RandomDrillState,
  candidateIdSet: ReadonlySet<string>
): number {
  if (state.historyIndex < 0 || state.historyIndex >= state.historyIds.length - 1) return -1;
  for (let i = state.historyIndex + 1; i < state.historyIds.length; i++) {
    if (candidateIdSet.has(state.historyIds[i])) {
      return i;
    }
  }
  return -1;
}

/**
 * Navigate backward in random history (strictly constrained to current candidates).
 */
export function stepPreviousInRandomHistory(
  state: RandomDrillState,
  candidates: readonly Question[]
): { questionId: string; nextState: RandomDrillState } | null {
  const idSet = new Set(candidates.map((q) => q.id));
  const prevIdx = findPreviousRandomHistoryIndex(state, idSet);
  if (prevIdx < 0) return null;
  const questionId = state.historyIds[prevIdx];
  return {
    questionId,
    nextState: {
      ...state,
      historyIndex: prevIdx,
      currentQuestionId: questionId,
    },
  };
}

/**
 * Count how many candidate questions in the current filter remain unvisited in this round.
 */
export function countRemainingRandomCandidates(
  state: RandomDrillState,
  candidates: readonly Question[],
  currentQuestionId: string | null
): number {
  if (candidates.length === 0) return 0;
  const visitedSet = new Set(state.visitedIds);
  if (currentQuestionId) visitedSet.add(currentQuestionId);
  let remaining = 0;
  for (const q of candidates) {
    if (!visitedSet.has(q.id)) remaining += 1;
  }
  return remaining;
}

/**
 * Pure KP-balanced random next question selector.
 * Strictly obeys all 6 priority levels & edge-case fallbacks without mutating inputs or looping randomly.
 */
export function pickBalancedNextQuestion(
  candidates: readonly Question[],
  rawState: RandomDrillState,
  currentQuestionId: string | null,
  options?: BalancedPickOptions
): BalancedPickResult {
  const rng = options?.rng ?? Math.random;
  const preferTeacherFocus = Boolean(options?.preferTeacherFocus);
  const recentWindowSize = options?.recentWindowSize ?? DEFAULT_RECENT_KP_WINDOW;

  if (candidates.length === 0) {
    return { status: 'empty', nextQuestionId: null, nextState: rawState, remainingUnvisitedCount: 0 };
  }
  if (candidates.length === 1) {
    return { status: 'single_question', nextQuestionId: null, nextState: rawState, remainingUnvisitedCount: 0 };
  }

  const candidateById = new Map<string, Question>();
  const candidateIdSet = new Set<string>();
  for (const q of candidates) {
    candidateById.set(q.id, q);
    candidateIdSet.add(q.id);
  }

  // Ensure current question is anchored in state if it belongs to candidates
  let state = rawState;
  const currentQ = currentQuestionId ? candidateById.get(currentQuestionId) || null : null;
  if (currentQ && !state.visitedIds.includes(currentQ.id)) {
    state = recordRandomVisit(state, currentQ, { recentWindowSize, truncateForward: false });
  }

  // Step 1: If user stepped back in history, replay forward history first!
  const nextHistIdx = findNextRandomHistoryIndex(state, candidateIdSet);
  if (nextHistIdx >= 0) {
    const nextQId = state.historyIds[nextHistIdx];
    return {
      status: 'history_forward',
      nextQuestionId: nextQId,
      nextState: {
        ...state,
        historyIndex: nextHistIdx,
        currentQuestionId: nextQId,
      },
    };
  }

  // Step 2: Exclude current question and all questions already visited in this round
  const visitedSet = new Set(state.visitedIds);
  if (currentQuestionId) visitedSet.add(currentQuestionId);

  const unvisited: Question[] = [];
  for (const q of candidates) {
    if (!visitedSet.has(q.id)) unvisited.push(q);
  }

  if (unvisited.length === 0) {
    return {
      status: 'round_complete',
      nextQuestionId: null,
      nextState: state,
      remainingUnvisitedCount: 0,
    };
  }

  // Single remaining candidate -> enter directly
  if (unvisited.length === 1) {
    const only = unvisited[0];
    const kps = extractEffectiveKpBuckets(only);
    const curKps = currentQ ? extractEffectiveKpBuckets(currentQ) : [];
    const nextState = recordRandomVisit(state, only, { recentWindowSize, truncateForward: true });
    return {
      status: 'picked',
      nextQuestionId: only.id,
      nextState,
      selectedKpKey: kps[0],
      overlapCount: countKpIntersection(kps, curKps),
      remainingUnvisitedCount: 0,
    };
  }

  // Step 3: Prefer zero KP overlap with current question; degrade gracefully to minimal intersection
  const curKps = currentQ ? extractEffectiveKpBuckets(currentQ) : [];
  const kpBucketsMap = new Map<string, string[]>();
  let minOverlap = Number.POSITIVE_INFINITY;
  const overlapById = new Map<string, number>();

  for (const q of unvisited) {
    const kps = extractEffectiveKpBuckets(q);
    kpBucketsMap.set(q.id, kps);
    const ov = curKps.length > 0 ? countKpIntersection(kps, curKps) : 0;
    overlapById.set(q.id, ov);
    if (ov < minOverlap) minOverlap = ov;
  }

  const tier1 = unvisited.filter((q) => (overlapById.get(q.id) ?? 0) === minOverlap);

  // Step 4: Group tier1 by KP bucket so large-volume KPs NEVER monopolize probability!
  const kpToQuestions = new Map<string, Question[]>();
  for (const q of tier1) {
    const kps = kpBucketsMap.get(q.id) || [UNKNOWN_KP_BUCKET];
    for (const kp of kps) {
      let bucket = kpToQuestions.get(kp);
      if (!bucket) {
        bucket = [];
        kpToQuestions.set(kp, bucket);
      }
      bucket.push(q);
    }
  }

  const availableKps = Array.from(kpToQuestions.keys());

  // Priority 3 & 4: Uncovered KPs first (visitCount === 0), then smallest round visitCount
  let minKpVisits = Number.POSITIVE_INFINITY;
  for (const kp of availableKps) {
    const cnt = state.kpVisitCounts[kp] || 0;
    if (cnt < minKpVisits) minKpVisits = cnt;
  }
  const leastVisitedKps = availableKps.filter((kp) => (state.kpVisitCounts[kp] || 0) === minKpVisits);

  // Priority 5: Among equally-visited KPs, prefer KPs absent from the recent window (or seen longest ago)
  const recentSlice = state.recentKpQueue.slice(-Math.max(recentWindowSize * 2, recentWindowSize));
  const recencyDistance = (kp: string): number => {
    for (let i = recentSlice.length - 1; i >= 0; i--) {
      if (recentSlice[i] === kp) {
        return recentSlice.length - 1 - i; // 0 = most recent
      }
    }
    return Number.POSITIVE_INFINITY; // not in recent window
  };

  let bestDistance = -1;
  for (const kp of leastVisitedKps) {
    const d = recencyDistance(kp);
    if (d > bestDistance) bestDistance = d;
  }
  const eligibleKps = leastVisitedKps.filter((kp) => recencyDistance(kp) === bestDistance);

  // Priority 6: Random KP selection (with mild non-monopolizing boost for teacher focus if enabled)
  const kpWeights = eligibleKps.map((kp) => {
    if (!preferTeacherFocus) return 1;
    const bucket = kpToQuestions.get(kp) || [];
    const hasFocus = bucket.some((q) => isTeacherFocusQuestion(q));
    return hasFocus ? 1.5 : 1;
  });
  const chosenKp = eligibleKps[pickWeightedIndex(kpWeights, rng)];
  const bucketPool = kpToQuestions.get(chosenKp) || tier1;

  // Inside chosen KP bucket: for multi-KP questions, prefer those whose auxiliary KPs are also least visited
  let minAvgSecondaryVisits = Number.POSITIVE_INFINITY;
  const avgVisitsById = new Map<string, number>();
  for (const q of bucketPool) {
    const kps = kpBucketsMap.get(q.id) || [UNKNOWN_KP_BUCKET];
    const sum = kps.reduce((acc, k) => acc + (state.kpVisitCounts[k] || 0), 0);
    const avg = sum / kps.length;
    avgVisitsById.set(q.id, avg);
    if (avg < minAvgSecondaryVisits) minAvgSecondaryVisits = avg;
  }
  const finalPool = bucketPool.filter((q) => (avgVisitsById.get(q.id) ?? 0) <= minAvgSecondaryVisits + 0.0001);

  // Pick one question randomly within finalPool (gentle 1.6x weight for teacher focus, never monopolizing)
  const qWeights = finalPool.map((q) => (preferTeacherFocus && isTeacherFocusQuestion(q) ? 1.6 : 1));
  const chosenQuestion = finalPool[pickWeightedIndex(qWeights, rng)];

  const nextState = recordRandomVisit(state, chosenQuestion, { recentWindowSize, truncateForward: true });
  return {
    status: 'picked',
    nextQuestionId: chosenQuestion.id,
    nextState,
    selectedKpKey: chosenKp,
    overlapCount: overlapById.get(chosenQuestion.id) ?? 0,
    remainingUnvisitedCount: Math.max(0, unvisited.length - 1),
  };
}

/**
 * Start a fresh random round cleanly (keeps user in random mode, optionally anchors current question or starts clean).
 */
export function resetRandomDrillRound(
  prevState: RandomDrillState,
  anchorQuestion?: Pick<Question, 'id' | 'linkedKps' | 'knowledgePoints'> | null
): RandomDrillState {
  const fresh = createEmptyRandomDrillState((prevState.roundNumber || 1) + 1);
  if (anchorQuestion) {
    return recordRandomVisit(fresh, anchorQuestion, { truncateForward: true });
  }
  return fresh;
}

/**
 * Build a stable filter scope key for isolating random drill state across filters/modes/rounds
 * WITHOUT resetting when a dynamic subset (like unanswered/wrong) shrinks after answering!
 */
export function buildRandomDrillScopeKey(params: {
  courseId: string;
  mode: 'normal' | 'skim';
  drillRoundNo: number;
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
}): string {
  return [
    params.courseId,
    params.mode,
    `r${params.drillRoundNo}`,
    params.type,
    params.chapterId,
    params.kpId,
    params.source,
    params.difficulty,
    params.keyword.trim().toLowerCase(),
    params.scopeFilter,
    params.skimFilter,
    params.includeOutOfScope ? 'oos1' : 'oos0',
    params.includeUnverified ? 'unv1' : 'unv0',
    params.formalSubsetKey,
  ].join('|');
}
