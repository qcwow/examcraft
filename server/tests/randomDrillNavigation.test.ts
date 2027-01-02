import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Question } from '../../shared/contracts/index.ts';
import {
  UNKNOWN_KP_BUCKET,
  buildRandomDrillScopeKey,
  countKpIntersection,
  createEmptyRandomDrillState,
  extractEffectiveKpBuckets,
  pickBalancedNextQuestion,
  recordRandomVisit,
  resetRandomDrillRound,
  stepPreviousInRandomHistory,
} from '../../src/features/drill/randomDrillEngine.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeQuestion(
  id: string,
  opts: {
    kpIds?: string[];
    kpNames?: string[];
    scopeStatus?: string;
    tags?: string[];
  } = {}
): Question {
  return {
    id,
    courseId: 'course-net',
    chapterId: 'ch-1',
    source: 'local',
    type: 'single_choice',
    difficulty: 'medium',
    stem: `Question ${id}`,
    options: ['A. 1', 'B. 2'],
    answer: 'A',
    knowledgePoints: opts.kpNames || [],
    linkedKps: (opts.kpIds || []).map((kpId) => ({
      kpId,
      kpName: kpId,
      confidence: 1,
      status: 'confirmed',
    })),
    scopeStatus: opts.scopeStatus,
    tags: opts.tags,
  };
}

describe('Balanced Knowledge-Point Random Drill Engine', () => {
  test('1. Zero consecutive KP overlap when disjoint candidates exist & zero duplicate IDs in a round', () => {
    const bank: Question[] = [];
    for (let kp = 1; kp <= 6; kp++) {
      for (let i = 1; i <= 5; i++) {
        bank.push(makeQuestion(`q_${kp}_${i}`, { kpIds: [`kp_${kp}`] }));
      }
    }
    const originalOrder = bank.map((q) => q.id);
    const rng = mulberry32(20270102);

    let state = recordRandomVisit(createEmptyRandomDrillState(1), bank[0]);
    let curId = bank[0].id;
    const seen = new Set<string>([curId]);

    for (let step = 1; step < bank.length; step++) {
      const prevQ = bank.find((q) => q.id === curId)!;
      const res = pickBalancedNextQuestion(bank, state, curId, { rng });
      assert.equal(res.status, 'picked');
      assert.ok(!seen.has(res.nextQuestionId), `Duplicate question drawn: ${res.nextQuestionId}`);
      seen.add(res.nextQuestionId);

      const nextQ = bank.find((q) => q.id === res.nextQuestionId)!;
      assert.equal(
        countKpIntersection(extractEffectiveKpBuckets(prevQ), extractEffectiveKpBuckets(nextQ)),
        0,
        `Adjacent KP overlap occurred between ${prevQ.id} and ${nextQ.id}`
      );
      state = res.nextState;
      curId = res.nextQuestionId;
    }

    assert.equal(seen.size, bank.length);
    // Original array MUST NOT be mutated
    assert.deepEqual(
      bank.map((q) => q.id),
      originalOrder
    );

    // After all 30 visited -> round_complete
    const done = pickBalancedNextQuestion(bank, state, curId, { rng });
    assert.equal(done.status, 'round_complete');

    // Starting a new round works cleanly
    const fresh = resetRandomDrillRound(done.nextState, bank.find((q) => q.id === curId));
    assert.equal(fresh.roundNumber, 2);
    const nextRoundDraw = pickBalancedNextQuestion(bank, fresh, curId, { rng });
    assert.equal(nextRoundDraw.status, 'picked');
    assert.notEqual(nextRoundDraw.nextQuestionId, curId);
  });

  test('2. Large-volume KP does NOT monopolize selection (KP-level bucket balancing)', () => {
    // 100 questions in KP_HUGE, only 2 questions each in KP_2..KP_10 (total 118 questions, 10 KPs)
    const bank: Question[] = [];
    for (let i = 1; i <= 100; i++) bank.push(makeQuestion(`huge_${i}`, { kpIds: ['kp_huge'] }));
    for (let k = 2; k <= 10; k++) {
      bank.push(makeQuestion(`small_${k}_1`, { kpIds: [`kp_${k}`] }));
      bank.push(makeQuestion(`small_${k}_2`, { kpIds: [`kp_${k}`] }));
    }

    const rng = mulberry32(42);
    let state = recordRandomVisit(createEmptyRandomDrillState(1), bank[0]);
    let curId = bank[0].id;
    const coveredKps = new Set<string>(['kp:kp_huge']);

    // In the first 9 draws (10 questions total), ALL 10 distinct KPs must be covered!
    for (let step = 0; step < 9; step++) {
      const res = pickBalancedNextQuestion(bank, state, curId, { rng });
      assert.equal(res.status, 'picked');
      const q = bank.find((x) => x.id === res.nextQuestionId)!;
      for (const k of extractEffectiveKpBuckets(q)) coveredKps.add(k);
      state = res.nextState;
      curId = res.nextQuestionId;
    }
    assert.equal(coveredKps.size, 10, 'First 10 questions must cover all 10 KPs despite 100:2 imbalance');
  });

  test('3. Multi-KP intersection detection, name normalization, unknown-KP bucket & single-KP/single-question edge cases', () => {
    // Name normalization fallback when linkedKps is empty
    const q1 = makeQuestion('q1', { kpNames: ['TCP 拥塞控制', '滑动窗口'] });
    const q2 = makeQuestion('q2', { kpNames: ['tcp-拥塞控制', '慢启动'] }); // overlaps TCP 拥塞控制!
    const q3 = makeQuestion('q3', { kpNames: ['DNS 域名解析'] }); // disjoint!
    const qUnknown1 = makeQuestion('q_u1');
    const qUnknown2 = makeQuestion('q_u2');

    assert.equal(countKpIntersection(extractEffectiveKpBuckets(q1), extractEffectiveKpBuckets(q2)), 1);
    assert.deepEqual(extractEffectiveKpBuckets(qUnknown1), [UNKNOWN_KP_BUCKET]);
    assert.equal(countKpIntersection(extractEffectiveKpBuckets(qUnknown1), extractEffectiveKpBuckets(qUnknown2)), 1);

    // From q1 with [q1, q2, q3], MUST prefer disjoint q3 over overlapping q2!
    const state1 = recordRandomVisit(createEmptyRandomDrillState(1), q1);
    const pick1 = pickBalancedNextQuestion([q1, q2, q3], state1, q1.id, { rng: mulberry32(7) });
    assert.equal(pick1.status, 'picked');
    assert.equal(pick1.nextQuestionId, 'q3');

    // When only overlapping candidates remain, prefer SMALLER intersection (overlap 1 before overlap 2)
    const qOverlap2 = makeQuestion('q_ov2', { kpNames: ['TCP拥塞控制', '滑动窗口'] });
    const stateOv = recordRandomVisit(createEmptyRandomDrillState(1), q1);
    const pickMinOv = pickBalancedNextQuestion([q1, qOverlap2, q2], stateOv, q1.id, { rng: mulberry32(9) });
    assert.equal(pickMinOv.status, 'picked');
    assert.equal(pickMinOv.nextQuestionId, 'q2');
    assert.equal(pickMinOv.overlapCount, 1);

    // Unknown-KP questions are still drawn fairly and not starved
    const mixedBank = [q1, q3, qUnknown1];
    let stMixed = recordRandomVisit(createEmptyRandomDrillState(1), q1);
    const drawn = new Set<string>([q1.id]);
    let cur = q1.id;
    for (let i = 0; i < 2; i++) {
      const r = pickBalancedNextQuestion(mixedBank, stMixed, cur, { rng: mulberry32(11 + i) });
      assert.equal(r.status, 'picked');
      drawn.add(r.nextQuestionId);
      stMixed = r.nextState;
      cur = r.nextQuestionId;
    }
    assert.ok(drawn.has('q_u1'), 'Unknown-KP question must still be sampled');

    // Single-question and empty-bank guards
    assert.equal(pickBalancedNextQuestion([], createEmptyRandomDrillState(1), null).status, 'empty');
    assert.equal(pickBalancedNextQuestion([q1], createEmptyRandomDrillState(1), q1.id).status, 'single_question');

    // Single-KP bank gracefully degrades without looping and visits every question once
    const singleKpBank = [1, 2, 3, 4].map((i) => makeQuestion(`sk_${i}`, { kpIds: ['kp_only'] }));
    let stSk = recordRandomVisit(createEmptyRandomDrillState(1), singleKpBank[0]);
    let curSk = singleKpBank[0].id;
    const seenSk = new Set<string>([curSk]);
    for (let i = 0; i < 3; i++) {
      const r = pickBalancedNextQuestion(singleKpBank, stSk, curSk, { rng: mulberry32(99 + i) });
      assert.equal(r.status, 'picked');
      seenSk.add(r.nextQuestionId);
      stSk = r.nextState;
      curSk = r.nextQuestionId;
    }
    assert.equal(seenSk.size, 4);
    assert.equal(pickBalancedNextQuestion(singleKpBank, stSk, curSk).status, 'round_complete');
  });

  test('4. History traversal (Prev/Next), manual jump, last-index continuation & dynamic filter shrinking', () => {
    const bank = [1, 2, 3, 4, 5, 6].map((i) => makeQuestion(`q_${i}`, { kpIds: [`kp_${i}`] }));
    const rng = mulberry32(12345);

    // Start at the LAST question in the original order (q_6) -> Next must STILL work!
    let state = recordRandomVisit(createEmptyRandomDrillState(1), bank[5]);
    const r1 = pickBalancedNextQuestion(bank, state, 'q_6', { rng });
    assert.equal(r1.status, 'picked');
    const secondId = r1.nextQuestionId;
    state = r1.nextState;

    const r2 = pickBalancedNextQuestion(bank, state, secondId, { rng });
    assert.equal(r2.status, 'picked');
    const thirdId = r2.nextQuestionId;
    state = r2.nextState;

    // History is [q_6, secondId, thirdId]
    assert.deepEqual(state.historyIds, ['q_6', secondId, thirdId]);
    assert.equal(state.historyIndex, 2);

    // Prev -> secondId -> Prev -> q_6
    const p1 = stepPreviousInRandomHistory(state, bank);
    assert.equal(p1?.questionId, secondId);
    state = p1!.nextState;

    const p2 = stepPreviousInRandomHistory(state, bank);
    assert.equal(p2?.questionId, 'q_6');
    state = p2!.nextState;
    assert.equal(stepPreviousInRandomHistory(state, bank), null);

    // Next replays forward history -> secondId -> thirdId -> then draws a NEW 4th question!
    const f1 = pickBalancedNextQuestion(bank, state, 'q_6', { rng });
    assert.equal(f1.status, 'history_forward');
    assert.equal(f1.nextQuestionId, secondId);
    state = f1.nextState;

    const f2 = pickBalancedNextQuestion(bank, state, secondId, { rng });
    assert.equal(f2.status, 'history_forward');
    assert.equal(f2.nextQuestionId, thirdId);
    state = f2.nextState;

    const f3 = pickBalancedNextQuestion(bank, state, thirdId, { rng });
    assert.equal(f3.status, 'picked');
    assert.ok(!['q_6', secondId, thirdId].includes(f3.nextQuestionId));
    state = f3.nextState;

    // Manual answer-sheet jump from middle of history truncates forward branch cleanly
    const backOne = stepPreviousInRandomHistory(state, bank)!;
    state = backOne.nextState; // at thirdId
    const remainingQ = bank.find((q) => !state.visitedIds.includes(q.id))!;
    state = recordRandomVisit(state, remainingQ, { truncateForward: true });
    assert.equal(state.historyIds[state.historyIndex], remainingQ.id);
    assert.equal(state.historyIndex, state.historyIds.length - 1);

    // Dynamic filter shrinking (e.g. unanswered filter removes thirdId after user answered it):
    // Prev skips removed thirdId and lands on secondId!
    const shrunkBank = bank.filter((q) => q.id !== thirdId);
    const prevAfterShrink = stepPreviousInRandomHistory(state, shrunkBank);
    assert.equal(prevAfterShrink?.questionId, secondId);
  });

  test('5. Teacher focus boost increases priority without monopolizing non-focus questions & scope key isolation', () => {
    const bank: Question[] = [
      makeQuestion('anchor', { kpIds: ['kp_0'] }),
      makeQuestion('focus_1', { kpIds: ['kp_1'], scopeStatus: 'must_test' }),
      makeQuestion('focus_2', { kpIds: ['kp_2'], scopeStatus: 'high_freq' }),
      makeQuestion('normal_3', { kpIds: ['kp_3'], scopeStatus: 'in_scope' }),
      makeQuestion('normal_4', { kpIds: ['kp_4'], scopeStatus: 'in_scope' }),
    ];

    let focusFirstHits = 0;
    let normalFirstHits = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const st = recordRandomVisit(createEmptyRandomDrillState(1), bank[0]);
      const res = pickBalancedNextQuestion(bank, st, 'anchor', { preferTeacherFocus: true, rng: mulberry32(seed) });
      assert.equal(res.status, 'picked');
      if (res.nextQuestionId.startsWith('focus_')) focusFirstHits += 1;
      else normalFirstHits += 1;
    }
    assert.ok(focusFirstHits > normalFirstHits, `Expected focus (${focusFirstHits}) > normal (${normalFirstHits})`);
    assert.ok(normalFirstHits >= 40, `Non-focus questions must not be starved (got ${normalFirstHits}/200)`);

    // Scope key isolation across courses, modes, rounds, and filters
    const k1 = buildRandomDrillScopeKey({
      courseId: 'c1',
      mode: 'normal',
      drillRoundNo: 1,
      type: 'single_choice',
      chapterId: 'all',
      kpId: 'all',
      source: 'all',
      difficulty: 'all',
      keyword: '',
      scopeFilter: 'all',
      skimFilter: 'all',
      includeOutOfScope: false,
      includeUnverified: true,
      formalSubsetKey: '',
    });
    const k2 = buildRandomDrillScopeKey({
      courseId: 'c1',
      mode: 'skim',
      drillRoundNo: 1,
      type: 'single_choice',
      chapterId: 'all',
      kpId: 'all',
      source: 'all',
      difficulty: 'all',
      keyword: '',
      scopeFilter: 'all',
      skimFilter: 'all',
      includeOutOfScope: false,
      includeUnverified: true,
      formalSubsetKey: '',
    });
    assert.notEqual(k1, k2);
  });

  test('6. Multi-seed imbalanced-bank benchmark: Sequential vs Uniform Random vs KP-Balanced Random (N=10, 20, 50)', () => {
    // Realistic imbalanced bank: 200 questions across 15 KPs, grouped sequentially as imported by chapter
    const kpSizes = [50, 35, 25, 18, 14, 12, 10, 8, 6, 5, 4, 4, 3, 3, 3];
    const bank: Question[] = [];
    let qNum = 1;
    kpSizes.forEach((count, idx) => {
      const kpId = `kp_${idx + 1}`;
      for (let j = 0; j < count; j++) {
        bank.push(makeQuestion(`q_${qNum++}`, { kpIds: [kpId] }));
      }
    });
    assert.equal(bank.length, 200);

    const byId = new Map(bank.map((q) => [q.id, q]));
    const evaluateOrder = (ids: string[]) => {
      const kps = new Set<string>();
      const seen = new Set<string>();
      let dupes = 0;
      let adjacentOverlaps = 0;
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        if (seen.has(id)) dupes += 1;
        seen.add(id);
        const curKps = extractEffectiveKpBuckets(byId.get(id)!);
        curKps.forEach((k) => kps.add(k));
        if (i > 0) {
          const prevKps = extractEffectiveKpBuckets(byId.get(ids[i - 1])!);
          if (countKpIntersection(prevKps, curKps) > 0) adjacentOverlaps += 1;
        }
      }
      return {
        kpCovered: kps.size,
        adjacentOverlapRate: ids.length > 1 ? adjacentOverlaps / (ids.length - 1) : 0,
        dupes,
      };
    };

    const seeds = Array.from({ length: 30 }, (_, i) => 1001 + i * 37);
    const checkpoints = [10, 20, 50] as const;

    type Metrics = { kpCovered: number; overlapRate: number; dupes: number };
    const summary: Record<'sequential' | 'uniformRandom' | 'balancedRandom', Record<number, Metrics>> = {
      sequential: {},
      uniformRandom: {},
      balancedRandom: {},
    };

    for (const n of checkpoints) {
      // 1. Sequential
      const seqEval = evaluateOrder(bank.slice(0, n).map((q) => q.id));
      summary.sequential[n] = {
        kpCovered: seqEval.kpCovered,
        overlapRate: seqEval.adjacentOverlapRate,
        dupes: seqEval.dupes,
      };

      // 2. Uniform random without replacement (Fisher-Yates across 30 seeds)
      let uniKp = 0;
      let uniOv = 0;
      let uniDup = 0;
      // 3. KP-Balanced random (across 30 seeds)
      let balKp = 0;
      let balOv = 0;
      let balDup = 0;

      for (const seed of seeds) {
        // Uniform Fisher-Yates
        const rngUni = mulberry32(seed);
        const copy = bank.map((q) => q.id);
        for (let i = copy.length - 1; i > 0; i--) {
          const j = Math.floor(rngUni() * (i + 1));
          [copy[i], copy[j]] = [copy[j], copy[i]];
        }
        const uEval = evaluateOrder(copy.slice(0, n));
        uniKp += uEval.kpCovered;
        uniOv += uEval.adjacentOverlapRate;
        uniDup += uEval.dupes;

        // KP-Balanced
        const rngBal = mulberry32(seed);
        let st = recordRandomVisit(createEmptyRandomDrillState(1), bank[0]);
        let curId = bank[0].id;
        const seq = [curId];
        for (let step = 1; step < n; step++) {
          const res = pickBalancedNextQuestion(bank, st, curId, { rng: rngBal });
          assert.equal(res.status, 'picked');
          seq.push(res.nextQuestionId);
          st = res.nextState;
          curId = res.nextQuestionId;
        }
        const bEval = evaluateOrder(seq);
        balKp += bEval.kpCovered;
        balOv += bEval.adjacentOverlapRate;
        balDup += bEval.dupes;
      }

      summary.uniformRandom[n] = {
        kpCovered: Number((uniKp / seeds.length).toFixed(2)),
        overlapRate: Number((uniOv / seeds.length).toFixed(4)),
        dupes: Number((uniDup / seeds.length).toFixed(2)),
      };
      summary.balancedRandom[n] = {
        kpCovered: Number((balKp / seeds.length).toFixed(2)),
        overlapRate: Number((balOv / seeds.length).toFixed(4)),
        dupes: Number((balDup / seeds.length).toFixed(2)),
      };
    }

    console.log('RANDOM_DRILL_BENCHMARK_SUMMARY', JSON.stringify(summary));

    // Verify KP-Balanced dominates both Sequential and Uniform Random
    assert.equal(summary.balancedRandom[10].kpCovered, 10, 'First 10 questions must cover 10/10 distinct KPs');
    assert.equal(summary.balancedRandom[20].kpCovered, 15, 'First 20 questions must cover all 15/15 KPs');
    assert.equal(summary.balancedRandom[50].kpCovered, 15);
    assert.equal(summary.balancedRandom[10].overlapRate, 0, '0% adjacent KP overlap at N=10');
    assert.equal(summary.balancedRandom[20].overlapRate, 0, '0% adjacent KP overlap at N=20');
    assert.equal(summary.balancedRandom[50].overlapRate, 0, '0% adjacent KP overlap at N=50');
    assert.equal(summary.balancedRandom[50].dupes, 0, '0 duplicate questions in round');

    assert.ok(summary.balancedRandom[10].kpCovered > summary.uniformRandom[10].kpCovered);
    assert.ok(summary.balancedRandom[20].kpCovered > summary.uniformRandom[20].kpCovered);
    assert.ok(summary.balancedRandom[50].overlapRate < summary.uniformRandom[50].overlapRate);
  });
});
