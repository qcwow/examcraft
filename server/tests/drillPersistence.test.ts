import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-drill-persist-'));
process.env.EXAMCRAFT_DATA_DIR = tmpDir;
process.env.ADMIN_PASSWORD = 'AdminDrillPass123!';

const { db, uid, nowIso } = await import('../db.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const { default: authRoutes } = await import('../routes/auth.ts');
const { questionRoutes } = await import('../modules/question/index.ts');
const { HttpError } = await import('../services/permissions.ts');
const { ApiHttpError } = await import('../../src/lib/api.ts');
const {
  applySavedQuestionOrder,
  DrillPersistenceCoordinator,
  mergeServerAndLocalDrillState,
} = await import('../../src/features/drill/drillPersistence.ts');

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use('/api/auth', authRoutes);
app.use('/api', authMiddleware);
app.use('/api/questions', questionRoutes);
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof HttpError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code });
    return;
  }
  res.status(500).json({ error: err.message });
});

let server: http.Server;
let baseUrl = '';

async function reqJson(
  endpoint: string,
  opts: { method?: string; cookie?: string; body?: unknown } = {}
): Promise<{ status: number; data: Record<string, unknown>; setCookie?: string }> {
  const res = await fetch(`${baseUrl}${endpoint}`, {
    method: opts.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = { raw: text };
  }
  const sc = res.headers.get('set-cookie') || undefined;
  return { status: res.status, data, setCookie: sc ? sc.split(';')[0] : undefined };
}

before(async () => {
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Drill Progress Persistence, Historical Recovery, New Round Reset & Multi-User Isolation', () => {
  let adminCookie = '';
  let userACookie = '';
  let userBCookie = '';
  let userCCookie = '';
  let userBId = '';
  let courseId = '';
  const singleIds: string[] = [];
  const shortIds: string[] = [];
  const bulkIds: string[] = [];

  it('Setup: Create course with 20 single_choice + 5 short_answer questions and 3 student accounts', async () => {
    const la = await reqJson('/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: 'AdminDrillPass123!' },
    });
    assert.equal(la.status, 200);
    adminCookie = la.setCookie!;

    for (const [uname, dname] of [
      ['drill_a', '刷题同学A'],
      ['drill_b', '刷题同学B'],
      ['drill_c', '刷题同学C'],
    ]) {
      const r = await reqJson('/api/auth/users', {
        method: 'POST',
        cookie: adminCookie,
        body: { username: uname, password: 'StudentPass123!', displayName: dname, role: 'student' },
      });
      assert.equal(r.status, 201);
    }

    const a = await reqJson('/api/auth/login', { method: 'POST', body: { username: 'drill_a', password: 'StudentPass123!' } });
    const b = await reqJson('/api/auth/login', { method: 'POST', body: { username: 'drill_b', password: 'StudentPass123!' } });
    const c = await reqJson('/api/auth/login', { method: 'POST', body: { username: 'drill_c', password: 'StudentPass123!' } });
    userACookie = a.setCookie!;
    userBCookie = b.setCookie!;
    userCCookie = c.setCookie!;
    userBId = String((b.data.user as { id: string }).id);

    courseId = uid();
    const now = nowIso();
    db.prepare(
      'INSERT INTO courses (id, name, description, exam_date, exam_blueprint, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(courseId, '习思想', '专项刷题持久化测试', '2027-01-04', '[]', now, now);

    const insQ = db.prepare(`
      INSERT INTO questions (id, course_id, source, type, difficulty, stem, options_json, answer, explanation, knowledge_points_json, created_at)
      VALUES (?, ?, 'past_exam', ?, 'medium', ?, ?, ?, ?, ?, ?)
    `);
    for (let i = 1; i <= 20; i++) {
      const qid = uid();
      singleIds.push(qid);
      insQ.run(
        qid,
        courseId,
        'single_choice',
        `习思想单选题 #${i}`,
        JSON.stringify(['A. 选项A', 'B. 选项B', 'C. 选项C', 'D. 选项D']),
        'A',
        `第 ${i} 题详细解析`,
        JSON.stringify(['核心考点']),
        new Date(Date.now() - (30 - i) * 1000).toISOString()
      );
    }
    for (let i = 1; i <= 5; i++) {
      const qid = uid();
      shortIds.push(qid);
      insQ.run(
        qid,
        courseId,
        'short_answer',
        `习思想简答题 #${i}`,
        JSON.stringify([]),
        `标准简答答案 #${i}`,
        `简答解析 #${i}`,
        JSON.stringify(['简答考点']),
        new Date(Date.now() - (10 - i) * 1000).toISOString()
      );
    }
    // Seed 500 real questions for batch sync tests (99, 100, 101, 200, 500 drafts) respecting FK constraint
    db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < 500; i++) {
        const qid = `bulk-q-${i}`;
        bulkIds.push(qid);
        insQ.run(
          qid,
          courseId,
          'single_choice',
          `批量草稿测试题 #${i}`,
          JSON.stringify(['A. 1', 'B. 2']),
          'A',
          '解析',
          JSON.stringify(['批量考点']),
          now
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  });

  it('1. 15 single_choice questions (8 right, 7 wrong) + unsubmitted draft persist across reload/re-login without duplicating attempts', async () => {
    // Hydrate initial active session to obtain authoritative (sessionId, roundNo, version)
    const initA = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: userACookie });
    assert.equal(initA.status, 200);
    const sessA = String(initA.data.sessionId);

    // Save filterType=single_choice + questionIds order
    const saveFilter = await reqJson(`/api/questions/course/${courseId}/drill-state`, {
      method: 'PUT',
      cookie: userACookie,
      body: {
        sessionId: sessA,
        roundNo: Number(initA.data.roundNo),
        version: Number(initA.data.version),
        filters: { type: 'single_choice', chapterId: 'all', kpId: 'all', source: 'all', difficulty: 'all', scopeFilter: 'all' },
        questionIds: singleIds,
        currentQuestionId: singleIds[0],
        navPage: 0,
      },
    });
    assert.equal(saveFilter.status, 200);

    // Complete 15 single_choice questions: first 8 right ('A'), next 7 wrong ('B')
    for (let i = 0; i < 15; i++) {
      const ans = i < 8 ? 'A' : 'B';
      const g = await reqJson(`/api/questions/${singleIds[i]}/grade`, {
        method: 'POST',
        cookie: userACookie,
        body: { userAnswer: ans, maxScore: 2, sourceMode: 'type_drill' },
      });
      assert.equal(g.status, 200);
      assert.equal(g.data.isCorrect, i < 8);
    }

    // Fetch latest version after grading (each grade bumps session version cleanly)
    const beforePos = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: userACookie });
    assert.equal(beforePos.status, 200);

    // Save an unsubmitted draft on question #16 and keep current position at #15
    const savePos = await reqJson(`/api/questions/course/${courseId}/drill-state`, {
      method: 'PUT',
      cookie: userACookie,
      body: {
        sessionId: String(beforePos.data.sessionId),
        roundNo: Number(beforePos.data.roundNo),
        version: Number(beforePos.data.version),
        filters: { type: 'single_choice' },
        questionIds: singleIds,
        currentQuestionId: singleIds[14],
        navPage: 0,
        drafts: {
          [singleIds[15]]: { userAnswer: 'C', userImageData: '', userDiagramCode: '' },
        },
      },
    });
    assert.equal(savePos.status, 200);
    assert.deepEqual(savePos.data.savedDraftIds, [singleIds[15]]);

    const attemptsBefore = (db.prepare('SELECT COUNT(*) AS c FROM question_attempts').get() as { c: number }).c;

    // Simulate logout + re-login on a brand new device (zero localStorage!)
    const reLogin = await reqJson('/api/auth/login', {
      method: 'POST',
      body: { username: 'drill_a', password: 'StudentPass123!' },
    });
    const freshCookie = reLogin.setCookie!;

    const restored = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: freshCookie });
    assert.equal(restored.status, 200);
    assert.equal((restored.data.filters as Record<string, unknown>).type, 'single_choice');
    assert.equal(restored.data.currentQuestionId, singleIds[14]);

    const subs = restored.data.submissions as Record<string, { isCorrect: boolean; userAnswer: string; attemptedAt: string; explanation: string }>;
    assert.equal(Object.keys(subs).length, 15);
    const rightCount = Object.values(subs).filter((s) => s.isCorrect === true).length;
    const wrongCount = Object.values(subs).filter((s) => s.isCorrect === false).length;
    assert.equal(rightCount, 8);
    assert.equal(wrongCount, 7);
    assert.equal(subs[singleIds[0]].userAnswer, 'A');
    assert.equal(subs[singleIds[14]].userAnswer, 'B');
    assert.ok(subs[singleIds[14]].attemptedAt);
    assert.ok(subs[singleIds[14]].explanation.includes('第 15 题详细解析'));

    const drafts = restored.data.drafts as Record<string, { userAnswer: string }>;
    assert.equal(drafts[singleIds[15]]?.userAnswer, 'C');

    // Reading drill-state MUST NOT duplicate attempts or trigger AI!
    const attemptsAfter = (db.prepare('SELECT COUNT(*) AS c FROM question_attempts').get() as { c: number }).c;
    assert.equal(attemptsAfter, attemptsBefore);
  });

  it('2. Recovers legacy type_drill history strictly without mixing mock_exam or retest_drill records', async () => {
    const t1 = '2026-12-29T10:00:00.000Z';
    const t2 = '2026-12-29T10:05:00.000Z';
    const insExam = db.prepare(`
      INSERT INTO exams (id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score, status, ai_summary_markdown, started_at, submitted_at)
      VALUES (?, ?, ?, ?, ?, '{}', 0, 2, ?, 'graded', '', ?, ?)
    `);
    const insItem = db.prepare(`
      INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score, ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown, flagged, mastered_mistake, grading_status)
      VALUES (?, ?, ?, 0, 2, ?, ?, ?, '历史反馈', '[]', '历史解析', 0, 0, 'graded')
    `);

    // 1) Historical type_drill on singleIds[0] (wrong at t1, then right at t2 -> must recover latest t2!)
    const ex1 = uid();
    insExam.run(ex1, userBId, courseId, '专项刷题', 'type_drill', 0, t1, t1);
    insItem.run(uid(), ex1, singleIds[0], 'B', 0, 0);

    const ex2 = uid();
    insExam.run(ex2, userBId, courseId, '专项刷题', 'type_drill', 2, t2, t2);
    insItem.run(uid(), ex2, singleIds[0], 'A', 1, 2);

    // 2) Mock exam on singleIds[1] -> MUST NOT bleed into type_drill!
    const exMock = uid();
    insExam.run(exMock, userBId, courseId, '模拟考试', 'mock_exam', 2, t2, t2);
    insItem.run(uid(), exMock, singleIds[1], 'A', 1, 2);

    // 3) Retest drill on singleIds[2] -> MUST NOT bleed into type_drill!
    const exRetest = uid();
    insExam.run(exRetest, userBId, courseId, '错题复测', 'retest_drill', 2, t2, t2);
    insItem.run(uid(), exRetest, singleIds[2], 'A', 1, 2);

    const stateB = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: userBCookie });
    assert.equal(stateB.status, 200);
    const subsB = stateB.data.submissions as Record<string, { isCorrect: boolean; userAnswer: string }>;
    assert.deepEqual(Object.keys(subsB), [singleIds[0]]);
    assert.equal(subsB[singleIds[0]].userAnswer, 'A');
    assert.equal(subsB[singleIds[0]].isCorrect, true);
    assert.equal(stateB.data.currentQuestionId, singleIds[0]);
  });

  it('3. Resetting a round requires explicit confirmation, archives Round 1, and preserves all historical attempts & mistakes', async () => {
    // Reject missing confirmation
    const badReset = await reqJson(`/api/questions/course/${courseId}/drill-state/reset`, {
      method: 'POST',
      cookie: userACookie,
      body: { confirmReset: false },
    });
    assert.equal(badReset.status, 400);

    const attemptsBefore = (db.prepare('SELECT COUNT(*) AS c FROM question_attempts').get() as { c: number }).c;
    const mistakesBefore = (db.prepare('SELECT COUNT(*) AS c FROM mistake_records').get() as { c: number }).c;

    // Confirm reset -> starts Round 2
    const resetRes = await reqJson(`/api/questions/course/${courseId}/drill-state/reset`, {
      method: 'POST',
      cookie: userACookie,
      body: { confirmReset: true, filterSummaryLabel: '单选题' },
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.data.roundNo, 2);
    assert.equal(Object.keys(resetRes.data.submissions as Record<string, unknown>).length, 0);
    assert.equal(Object.keys(resetRes.data.drafts as Record<string, unknown>).length, 0);
    assert.equal((resetRes.data.pastRounds as Array<{ answeredCount: number; correctCount: number; wrongCount: number }>)[0].answeredCount, 15);
    assert.equal((resetRes.data.pastRounds as Array<{ correctCount: number }>)[0].correctCount, 8);
    assert.equal((resetRes.data.pastRounds as Array<{ wrongCount: number }>)[0].wrongCount, 7);

    // Historical attempts & mistakes remain 100% intact!
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM question_attempts').get() as { c: number }).c, attemptsBefore);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM mistake_records').get() as { c: number }).c, mistakesBefore);

    // History endpoint returns Round 2 (active), Round 1 (archived), and all 15 historical attempts
    const hist = await reqJson(`/api/questions/course/${courseId}/drill-history`, { cookie: userACookie });
    assert.equal(hist.status, 200);
    assert.equal(hist.data.totalHistoricalAnswered, 15);
    assert.equal(hist.data.totalHistoricalCorrect, 8);
    assert.equal(hist.data.totalHistoricalWrong, 7);
    assert.equal((hist.data.rounds as unknown[]).length, 2);
  });

  it('4. Multi-user isolation & stable question ordering when bank items are added or deleted', async () => {
    const stateC = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: userCCookie });
    assert.equal(stateC.status, 200);
    assert.equal(Object.keys(stateC.data.submissions as Record<string, unknown>).length, 0);
    assert.equal(Object.keys(stateC.data.drafts as Record<string, unknown>).length, 0);
    assert.equal((stateC.data.filters as Record<string, unknown>).type, 'all');

    // Pure client merge + stable ordering checks
    const sampleQs = [
      { id: 'q3', courseId, chapterId: null, source: 'past_exam', type: 'single_choice' as const, difficulty: 'medium' as const, stem: '3', options: [], knowledgePoints: [] },
      { id: 'q1', courseId, chapterId: null, source: 'past_exam', type: 'single_choice' as const, difficulty: 'medium' as const, stem: '1', options: [], knowledgePoints: [] },
      { id: 'q4_new', courseId, chapterId: null, source: 'generated', type: 'single_choice' as const, difficulty: 'medium' as const, stem: '4', options: [], knowledgePoints: [] },
    ];
    // q2 was deleted from saved order ['q1', 'q2', 'q3'], q4_new was added -> must preserve ['q1', 'q3', 'q4_new']
    const ordered = applySavedQuestionOrder(sampleQs, ['q1', 'q2', 'q3']);
    assert.deepEqual(ordered.map((q) => q.id), ['q1', 'q3', 'q4_new']);

    // Newer local unsubmitted draft survives merge without overwriting newer server submission
    const merged = mergeServerAndLocalDrillState({
      server: {
        sessionId: 's1',
        userId: 'u1',
        courseId,
        roundNo: 1,
        version: 2,
        startedAt: '2026-12-30T00:00:00.000Z',
        updatedAt: '2026-12-30T01:00:00.000Z',
        filters: { type: 'single_choice', chapterId: 'all', kpId: 'all', source: 'all', difficulty: 'all', keyword: '', includeOutOfScope: false, scopeFilter: 'all', instantJudge: true, autoNextOnCorrect: false },
        questionIds: ['q1', 'q3'],
        currentQuestionId: 'q1',
        navPage: 0,
        drafts: {},
        submissions: {
          q1: {
            questionId: 'q1', examId: 'e1', examItemId: 'ei1', userAnswer: 'A', userImageData: '', userDiagramCode: '',
            gradingStatus: 'graded', gradingError: '', isCorrect: true, earnedScore: 2, maxScore: 2,
            aiFeedbackMarkdown: 'ok', rubricBreakdown: [], knowledgeReviewMarkdown: '', standardAnswer: 'A',
            explanation: '', knowledgePoints: [], attemptedAt: '2026-12-30T01:00:00.000Z',
          },
        },
        recoveredHistoryCount: 1,
        pastRounds: [],
      },
      local: {
        sessionId: 's1',
        version: 2,
        roundNo: 1,
        updatedAt: '2026-12-30T01:05:00.000Z',
        filters: { type: 'single_choice', chapterId: 'all', kpId: 'all', source: 'all', difficulty: 'all', keyword: '', includeOutOfScope: false, scopeFilter: 'all', instantJudge: true, autoNextOnCorrect: false },
        questionIds: ['q1', 'q3'],
        currentQuestionId: 'q3',
        lastSubmittedQuestionId: 'q1',
        navPage: 0,
        drafts: {
          q1: { questionId: 'q1', userAnswer: 'OLD_STALE_DRAFT', userImageData: '', userDiagramCode: '', updatedAt: '2026-12-30T00:59:00.000Z' },
          q3: { questionId: 'q3', userAnswer: 'NEW_OFFLINE_DRAFT', userImageData: '', userDiagramCode: '', updatedAt: '2026-12-30T01:04:00.000Z' },
        },
        dirtyDraftIds: ['q3'],
      },
    });
    assert.equal(merged.answers.q1, 'A', 'Submitted answer must not be overwritten by older local draft');
    assert.equal(merged.answers.q3, 'NEW_OFFLINE_DRAFT', 'Newer local offline draft must be preserved');
    assert.equal(merged.currentQuestionId, 'q3');
  });

  it('5. [Regression #1] Late Round 1 save request is rejected with 409 DRILL_ROUND_ARCHIVED and NEVER pollutes Round 2', async () => {
    // Use User C with a clean course timeline
    const r1Init = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: userCCookie });
    assert.equal(r1Init.status, 200);
    const r1SessionId = String(r1Init.data.sessionId);
    const r1RoundNo = Number(r1Init.data.roundNo);
    const r1Version = Number(r1Init.data.version);
    assert.equal(r1RoundNo, 1);

    // Save one Round 1 draft normally
    const r1Save = await reqJson(`/api/questions/course/${courseId}/drill-state`, {
      method: 'PUT',
      cookie: userCCookie,
      body: {
        sessionId: r1SessionId,
        roundNo: r1RoundNo,
        version: r1Version,
        currentQuestionId: singleIds[0],
        drafts: { [singleIds[0]]: { userAnswer: 'R1_DRAFT' } },
      },
    });
    assert.equal(r1Save.status, 200);
    const r1LatestVersion = Number(r1Save.data.version);

    // User C starts Round 2!
    const r2Reset = await reqJson(`/api/questions/course/${courseId}/drill-state/reset`, {
      method: 'POST',
      cookie: userCCookie,
      body: { confirmReset: true, filterSummaryLabel: '单选题' },
    });
    assert.equal(r2Reset.status, 200);
    const r2SessionId = String(r2Reset.data.sessionId);
    assert.equal(r2Reset.data.roundNo, 2);
    assert.notEqual(r2SessionId, r1SessionId);

    // Now a LATE Round 1 request arrives carrying Round 1 sessionId / roundNo / version and old answers!
    const latePut = await reqJson(`/api/questions/course/${courseId}/drill-state`, {
      method: 'PUT',
      cookie: userCCookie,
      body: {
        sessionId: r1SessionId,
        roundNo: 1,
        version: r1LatestVersion,
        currentQuestionId: singleIds[2],
        drafts: { [singleIds[2]]: { userAnswer: 'LATE_ROUND_1_POLLUTION' } },
      },
    });
    assert.equal(latePut.status, 409, 'Late Round 1 PUT MUST return 409, never 200');
    assert.equal(latePut.data.code, 'DRILL_ROUND_ARCHIVED');
    assert.equal(latePut.data.sessionId, r2SessionId);
    assert.equal(latePut.data.roundNo, 2);

    // Even if a client omits sessionId but sends stale roundNo=1 -> STILL 409 (resync required)!
    const lateByRoundOnly = await reqJson(`/api/questions/course/${courseId}/drill-state`, {
      method: 'PUT',
      cookie: userCCookie,
      body: {
        roundNo: 1,
        drafts: { [singleIds[3]]: { userAnswer: 'LATE_BY_ROUND_NO' } },
      },
    });
    assert.equal(lateByRoundOnly.status, 409);
    assert.equal(lateByRoundOnly.data.code, 'DRILL_RESYNC_REQUIRED');

    // Verify Round 2 DB state is 100% clean and unpolluted!
    const r2After = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: userCCookie });
    assert.equal(r2After.status, 200);
    assert.equal(r2After.data.sessionId, r2SessionId);
    assert.equal(r2After.data.roundNo, 2);
    assert.equal(r2After.data.currentQuestionId, null);
    assert.deepEqual(r2After.data.drafts, {});
  });

  it('6. [Regression #2] Editing the same question while save is in-flight preserves newer text + image draft and chains follow-up sync', async () => {
    let memSnapshot: import('../../src/features/drill/drillPersistence.ts').LocalDrillSnapshot | null = null;
    const sentPayloads: Array<{ answer: string; image: string; version: number }> = [];
    const resolvers: Array<(res: { ok: boolean; sessionId: string; roundNo: number; version: number; updatedAt: string }) => void> = [];

    const coord = new DrillPersistenceCoordinator({
      userId: 'user-race',
      courseId,
      storage: {
        read: () => memSnapshot,
        write: (_u, _c, snap) => {
          memSnapshot = snap;
        },
      },
      saveToServer: (_cid, payload) => {
        const d = payload.drafts?.['q-edit-1'];
        sentPayloads.push({
          answer: d?.userAnswer || '',
          image: d?.userImageData || '',
          version: payload.version,
        });
        return new Promise((resolve) => resolvers.push(resolve));
      },
      fetchLatestState: async () => {
        throw new Error('should not be called');
      },
    });

    coord.hydrate({
      sessionId: 'sess-race-1',
      roundNo: 1,
      version: 1,
      meta: {
        filters: {
          type: 'short_answer',
          chapterId: 'all',
          kpId: 'all',
          source: 'all',
          difficulty: 'all',
          keyword: '',
          includeOutOfScope: false,
          scopeFilter: 'all',
          instantJudge: true,
          autoNextOnCorrect: false,
        },
        questionIds: ['q-edit-1'],
        currentQuestionId: 'q-edit-1',
        lastSubmittedQuestionId: null,
        navPage: 0,
      },
      drafts: {},
    });

    // Edit #1 starts saving (slow network)
    coord.recordDraftEdit('q-edit-1', {
      questionId: 'q-edit-1',
      userAnswer: '第一版草稿',
      userImageData: '',
      userDiagramCode: '',
      updatedAt: '2026-12-30T12:00:01.000Z',
    });
    const flushPromise = coord.flush();
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].answer, '第一版草稿');

    // While Request #1 is STILL IN FLIGHT, user edits the SAME question AND attaches an answer photo!
    coord.recordDraftEdit('q-edit-1', {
      questionId: 'q-edit-1',
      userAnswer: '第一版草稿 + 补充推导过程',
      userImageData: 'data:image/png;base64,HANDWRITING_V2',
      userDiagramCode: '',
      updatedAt: '2026-12-30T12:00:02.000Z',
    });

    // Request #1 finishes -> MUST NOT wipe dirty flag for q-edit-1!
    resolvers[0]({ ok: true, sessionId: 'sess-race-1', roundNo: 1, version: 2, updatedAt: '2026-12-30T12:00:01.500Z' });
    await new Promise((r) => setTimeout(r, 10));

    assert.ok(
      coord.getDirtyDraftIds().includes('q-edit-1'),
      'Earlier request completing MUST NOT clear dirty state of newer edits to the same question'
    );
    assert.equal(sentPayloads.length, 2, 'Coordinator must immediately chain a follow-up sync for the newer edit');
    assert.equal(sentPayloads[1].answer, '第一版草稿 + 补充推导过程');
    assert.equal(sentPayloads[1].image, 'data:image/png;base64,HANDWRITING_V2');
    assert.equal(sentPayloads[1].version, 2);

    // Request #2 finishes -> NOW dirtyDraftIds is empty and version=3!
    resolvers[1]({ ok: true, sessionId: 'sess-race-1', roundNo: 1, version: 3, updatedAt: '2026-12-30T12:00:02.500Z' });
    const ok = await flushPromise;
    assert.equal(ok, true);
    assert.deepEqual(coord.getDirtyDraftIds(), []);
    assert.equal(coord.getState().version, 3);
    const savedSnap = memSnapshot as import('../../src/features/drill/drillPersistence.ts').LocalDrillSnapshot | null;
    assert.equal(savedSnap?.drafts['q-edit-1']?.userAnswer, '第一版草稿 + 补充推导过程');
  });

  it('7. [Regression #3] Two devices editing concurrently merge via 409 STALE_DRILL_VERSION and handle cross-device round reset cleanly', async () => {
    const httpSave = async (
      cid: string,
      payload: import('../../src/features/drill/drillPersistence.ts').SaveDrillPayload
    ) => {
      const r = await reqJson(`/api/questions/course/${cid}/drill-state`, {
        method: 'PUT',
        cookie: userCCookie,
        body: payload,
      });
      if (r.status >= 400) {
        throw new ApiHttpError(r.status, String(r.data.error || 'err'), String(r.data.code || ''), r.data);
      }
      return r.data as unknown as import('../../src/features/drill/drillPersistence.ts').SaveDrillResponse;
    };
    const httpFetch = async (cid: string) => {
      const r = await reqJson(`/api/questions/course/${cid}/drill-state`, { cookie: userCCookie });
      assert.equal(r.status, 200);
      return r.data as unknown as import('../../shared/contracts/index.ts').DrillSessionStateResponse;
    };

    const initial = await httpFetch(courseId);
    const makeDevice = () => {
      let localMem: import('../../src/features/drill/drillPersistence.ts').LocalDrillSnapshot | null = null;
      let switchedToRound: number | null = null;
      const coord = new DrillPersistenceCoordinator({
        userId: 'userC',
        courseId,
        storage: {
          read: () => localMem,
          write: (_u, _c, s) => {
            localMem = s;
          },
        },
        saveToServer: (cid, p) => httpSave(cid, p),
        fetchLatestState: (cid) => httpFetch(cid),
        onRoundSwitched: (fresh) => {
          switchedToRound = fresh.roundNo;
        },
      });
      coord.hydrate({
        sessionId: initial.sessionId,
        roundNo: initial.roundNo,
        version: initial.version,
        meta: {
          filters: initial.filters,
          questionIds: initial.questionIds,
          currentQuestionId: initial.currentQuestionId,
          lastSubmittedQuestionId: null,
          navPage: initial.navPage,
        },
        drafts: initial.drafts,
      });
      return { coord, getSwitchedRound: () => switchedToRound };
    };

    const devA = makeDevice();
    const devB = makeDevice();

    // Device B edits Q1 and syncs first (version N -> N+1)
    devB.coord.recordDraftEdit(singleIds[0], {
      questionId: singleIds[0],
      userAnswer: 'DEV_B_Q1',
      userImageData: '',
      userDiagramCode: '',
      updatedAt: new Date(Date.now() + 1000).toISOString(),
    });
    assert.equal(await devB.coord.flush(), true);

    // Device A (still on old version N) edits Q2 and flushes -> hits 409 STALE_DRILL_VERSION, fetches latest, preserves BOTH Q1 & Q2, and saves!
    devA.coord.recordDraftEdit(singleIds[1], {
      questionId: singleIds[1],
      userAnswer: 'DEV_A_Q2',
      userImageData: '',
      userDiagramCode: '',
      updatedAt: new Date(Date.now() + 2000).toISOString(),
    });
    assert.equal(await devA.coord.flush(), true);

    const afterBoth = await httpFetch(courseId);
    assert.equal(afterBoth.drafts[singleIds[0]]?.userAnswer, 'DEV_B_Q1');
    assert.equal(afterBoth.drafts[singleIds[1]]?.userAnswer, 'DEV_A_Q2');

    // Now Device B starts a brand new round (Round N+1) while Device A still holds the old round!
    devB.coord.cancelPendingForReset();
    const resetRes = await reqJson(`/api/questions/course/${courseId}/drill-state/reset`, {
      method: 'POST',
      cookie: userCCookie,
      body: { confirmReset: true, filterSummaryLabel: '双设备开新轮' },
    });
    assert.equal(resetRes.status, 200);
    const newRoundNo = Number(resetRes.data.roundNo);
    assert.equal(newRoundNo, initial.roundNo + 1);

    // Device A attempts a late edit on the old archived round -> rejected with 409 DRILL_ROUND_ARCHIVED,
    // automatically switches Device A to the new round, and does NOT pollute new round DB!
    devA.coord.recordDraftEdit(singleIds[4], {
      questionId: singleIds[4],
      userAnswer: 'STALE_DEV_A_OLD_ROUND',
      userImageData: '',
      userDiagramCode: '',
      updatedAt: new Date(Date.now() + 3000).toISOString(),
    });
    assert.equal(await devA.coord.flush(), false);
    assert.equal(devA.getSwitchedRound(), newRoundNo);
    assert.equal(devA.coord.getState().roundNo, newRoundNo);

    const afterNewRound = await httpFetch(courseId);
    assert.equal(afterNewRound.roundNo, newRoundNo);
    assert.deepEqual(afterNewRound.drafts, {}, 'New round must remain completely clean after stale Device A write');
  });

  it('8. [Round 4 #1] Server rejects >100 drafts without silent truncation; client batches 99, 100, 101, 200, and 500 drafts completely (including image size chunking)', async () => {
    const cur = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: userCCookie });
    assert.equal(cur.status, 200);

    // Direct raw PUT with 101 drafts MUST be rejected with 400 (NEVER silently truncated to 100!)
    const raw101: Record<string, { userAnswer: string }> = {};
    for (let i = 0; i < 101; i++) raw101[`raw-q-${i}`] = { userAnswer: `ans-${i}` };
    const oversizedRes = await reqJson(`/api/questions/course/${courseId}/drill-state`, {
      method: 'PUT',
      cookie: userCCookie,
      body: {
        sessionId: String(cur.data.sessionId),
        roundNo: Number(cur.data.roundNo),
        version: Number(cur.data.version),
        drafts: raw101,
      },
    });
    assert.equal(oversizedRes.status, 400, 'Direct 101-draft PUT must return 400, never silent HTTP 200 truncation');
    assert.equal(oversizedRes.data.code, 'DRILL_DRAFT_BATCH_TOO_LARGE');
    assert.equal(oversizedRes.data.maxBatchSize, 100);
    assert.equal(oversizedRes.data.receivedCount, 101);

    // Verify 0 truncated drafts were written on rejection
    const checkZero = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: userCCookie });
    assert.deepEqual(checkZero.data.drafts, {});

    // Now test DrillPersistenceCoordinator full batched sync for 99, 100, 101, 200, and 500 drafts against real HTTP + SQLite!
    const httpSave = async (
      cid: string,
      payload: import('../../src/features/drill/drillPersistence.ts').SaveDrillPayload
    ) => {
      const r = await reqJson(`/api/questions/course/${cid}/drill-state`, {
        method: 'PUT',
        cookie: userCCookie,
        body: payload,
      });
      if (r.status >= 400) {
        throw new ApiHttpError(r.status, String(r.data.error || 'err'), String(r.data.code || ''), r.data);
      }
      return r.data as unknown as import('../../src/features/drill/drillPersistence.ts').SaveDrillResponse;
    };
    const httpFetch = async (cid: string) => {
      const r = await reqJson(`/api/questions/course/${cid}/drill-state`, { cookie: userCCookie });
      assert.equal(r.status, 200);
      return r.data as unknown as import('../../shared/contracts/index.ts').DrillSessionStateResponse;
    };

    for (const totalDrafts of [99, 100, 101, 200, 500]) {
      // Fresh round per count so exact persisted count is verified cleanly
      const reset = await reqJson(`/api/questions/course/${courseId}/drill-state/reset`, {
        method: 'POST',
        cookie: userCCookie,
        body: { confirmReset: true, filterSummaryLabel: `batch-${totalDrafts}` },
      });
      assert.equal(reset.status, 200);
      const st = reset.data as unknown as import('../../shared/contracts/index.ts').DrillSessionStateResponse;

      let batchCalls = 0;
      const coord = new DrillPersistenceCoordinator({
        userId: 'userC',
        courseId,
        maxDraftsPerBatch: 100,
        maxBatchBytes: 60_000, // Force byte-size batching as well when photos are present
        storage: { read: () => null, write: () => {} },
        saveToServer: async (cid, payload) => {
          batchCalls += 1;
          assert.ok(Object.keys(payload.drafts || {}).length <= 100, 'Client batch must never exceed 100 drafts');
          return httpSave(cid, payload);
        },
        fetchLatestState: (cid) => httpFetch(cid),
      });
      coord.hydrate({
        sessionId: st.sessionId,
        roundNo: st.roundNo,
        version: st.version,
        meta: {
          filters: st.filters,
          questionIds: [],
          currentQuestionId: null,
          lastSubmittedQuestionId: null,
          navPage: 0,
        },
        drafts: {},
      });

      const now = new Date().toISOString();
      for (let i = 0; i < totalDrafts; i++) {
        const qid = bulkIds[i];
        // Attach simulated image payloads on every 25th draft to exercise byte-size chunking
        const fakeImg = i % 25 === 0 ? `data:image/png;base64,${'A'.repeat(12_000)}` : '';
        coord.recordDraftEdit(qid, {
          questionId: qid,
          userAnswer: `答案-${totalDrafts}-${i}`,
          userImageData: fakeImg,
          userDiagramCode: '',
          updatedAt: now,
        });
      }

      const ok = await coord.flush();
      assert.equal(ok, true, `Flush must succeed for ${totalDrafts} drafts`);
      assert.deepEqual(coord.getDirtyDraftIds(), [], `All ${totalDrafts} drafts must be cleanly confirmed`);
      if (totalDrafts > 100) {
        assert.ok(batchCalls >= Math.ceil(totalDrafts / 100), `Expected multi-batch sync for ${totalDrafts} drafts`);
      }

      const persisted = await httpFetch(courseId);
      assert.equal(
        Object.keys(persisted.drafts).length,
        totalDrafts,
        `SQLite must persist ALL ${totalDrafts} drafts with zero silent truncation`
      );
      assert.equal(persisted.drafts[bulkIds[0]]?.userAnswer, `答案-${totalDrafts}-0`);
      assert.equal(
        persisted.drafts[bulkIds[totalDrafts - 1]]?.userAnswer,
        `答案-${totalDrafts}-${totalDrafts - 1}`
      );
    }
  });

  it('9. [Round 4 #2] Network interruption mid-batch keeps unsynced batches dirty and resumes cleanly without losing or duplicating', async () => {
    const reset = await reqJson(`/api/questions/course/${courseId}/drill-state/reset`, {
      method: 'POST',
      cookie: userCCookie,
      body: { confirmReset: true, filterSummaryLabel: 'batch-interrupt' },
    });
    assert.equal(reset.status, 200);
    const st = reset.data as unknown as import('../../shared/contracts/index.ts').DrillSessionStateResponse;

    let savedLocal: import('../../src/features/drill/drillPersistence.ts').LocalDrillSnapshot | null = null;
    let callCount = 0;
    let failSecondBatch = true;
    const batchSizesSent: number[] = [];

    const coord = new DrillPersistenceCoordinator({
      userId: 'userC',
      courseId,
      maxDraftsPerBatch: 50,
      storage: {
        read: () => savedLocal,
        write: (_u, _c, snap) => {
          savedLocal = snap;
        },
      },
      saveToServer: async (cid, payload) => {
        callCount += 1;
        batchSizesSent.push(Object.keys(payload.drafts || {}).length);
        if (callCount === 2 && failSecondBatch) {
          throw new Error('Network disconnected during batch #2');
        }
        const r = await reqJson(`/api/questions/course/${cid}/drill-state`, {
          method: 'PUT',
          cookie: userCCookie,
          body: payload,
        });
        if (r.status >= 400) {
          throw new ApiHttpError(r.status, String(r.data.error || 'err'), String(r.data.code || ''), r.data);
        }
        return r.data as unknown as import('../../src/features/drill/drillPersistence.ts').SaveDrillResponse;
      },
      fetchLatestState: async (cid) => {
        const r = await reqJson(`/api/questions/course/${cid}/drill-state`, { cookie: userCCookie });
        return r.data as unknown as import('../../shared/contracts/index.ts').DrillSessionStateResponse;
      },
    });
    coord.hydrate({
      sessionId: st.sessionId,
      roundNo: st.roundNo,
      version: st.version,
      meta: {
        filters: st.filters,
        questionIds: [],
        currentQuestionId: null,
        lastSubmittedQuestionId: null,
        navPage: 0,
      },
      drafts: {},
    });

    const now = new Date().toISOString();
    for (let i = 0; i < 130; i++) {
      const qid = bulkIds[i];
      coord.recordDraftEdit(qid, {
        questionId: qid,
        userAnswer: `net-ans-${i}`,
        userImageData: '',
        userDiagramCode: '',
        updatedAt: now,
      });
    }

    // Flush 1: Batch 1 (50) succeeds, Batch 2 fails -> 80 drafts MUST remain dirty locally & persisted!
    const firstAttempt = await coord.flush();
    assert.equal(firstAttempt, false);
    assert.equal(coord.getState().syncState, 'unsynced');
    assert.equal(coord.getDirtyDraftIds().length, 80, 'Exactly 80 unsent drafts must remain dirty after batch 1 succeeded and batch 2 failed');
    const localAfterDrop = savedLocal as import('../../src/features/drill/drillPersistence.ts').LocalDrillSnapshot | null;
    assert.equal(localAfterDrop?.dirtyDraftIds.length, 80);

    const midServer = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: userCCookie });
    assert.equal(Object.keys(midServer.data.drafts as Record<string, unknown>).length, 50);

    // Network recovers -> retry flush sends ONLY remaining 80 drafts (50 + 30)!
    failSecondBatch = false;
    const retryAttempt = await coord.flush();
    assert.equal(retryAttempt, true);
    assert.equal(coord.getState().syncState, 'synced');
    assert.deepEqual(coord.getDirtyDraftIds(), []);
    assert.deepEqual(batchSizesSent, [50, 50, 50, 30], 'Batch 1(50) ok, Batch 2(50) fail, Retry(50) ok, Final(30) ok');

    const finalServer = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: userCCookie });
    assert.equal(Object.keys(finalServer.data.drafts as Record<string, unknown>).length, 130);
    assert.equal((finalServer.data.drafts as Record<string, { userAnswer: string }>)[bulkIds[129]]?.userAnswer, 'net-ans-129');
  });

  it('10. [Round 4 #3 & #4] Legacy client missing session/round/version is blocked with 409 DRILL_RESYNC_REQUIRED while modern client operates cleanly', async () => {
    const reset = await reqJson(`/api/questions/course/${courseId}/drill-state/reset`, {
      method: 'POST',
      cookie: userCCookie,
      body: { confirmReset: true, filterSummaryLabel: 'legacy-vs-modern' },
    });
    assert.equal(reset.status, 200);
    const activeSessId = String(reset.data.sessionId);
    const activeRound = Number(reset.data.roundNo);
    const activeVer = Number(reset.data.version);

    // Modern client writes valid draft on new round
    const modernWrite = await reqJson(`/api/questions/course/${courseId}/drill-state`, {
      method: 'PUT',
      cookie: userCCookie,
      body: {
        sessionId: activeSessId,
        roundNo: activeRound,
        version: activeVer,
        currentQuestionId: singleIds[0],
        drafts: { [singleIds[0]]: { userAnswer: 'MODERN_ROUND_ANSWER' } },
      },
    });
    assert.equal(modernWrite.status, 200);
    const modernNextVer = Number(modernWrite.data.version);

    // Legacy client attempts ALL variants of missing session/round/version binding -> ALL MUST return 409 DRILL_RESYNC_REQUIRED!
    const legacyPayloads = [
      { drafts: { [singleIds[0]]: { userAnswer: 'LEGACY_NO_KEYS' }, [singleIds[5]]: { userAnswer: 'POLLUTE' } } },
      { sessionId: activeSessId, drafts: { [singleIds[0]]: { userAnswer: 'LEGACY_ONLY_SESSION' } } },
      { roundNo: activeRound, drafts: { [singleIds[0]]: { userAnswer: 'LEGACY_ONLY_ROUND' } } },
      { sessionId: activeSessId, roundNo: activeRound, drafts: { [singleIds[0]]: { userAnswer: 'LEGACY_NO_VERSION' } } },
      { roundNo: activeRound, version: modernNextVer, drafts: { [singleIds[0]]: { userAnswer: 'LEGACY_NO_SESSION' } } },
    ];
    for (const badBody of legacyPayloads) {
      const r = await reqJson(`/api/questions/course/${courseId}/drill-state`, {
        method: 'PUT',
        cookie: userCCookie,
        body: badBody,
      });
      assert.equal(r.status, 409, `Legacy payload ${JSON.stringify(badBody)} MUST be rejected with 409`);
      assert.equal(r.data.code, 'DRILL_RESYNC_REQUIRED');
      assert.equal(r.data.resyncRequired, true);
      assert.equal(r.data.sessionId, activeSessId);
      assert.equal(r.data.roundNo, activeRound);
      assert.equal(r.data.version, modernNextVer);
    }

    // Verify modern client's Round N state is 100% unpolluted!
    const verifyClean = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: userCCookie });
    assert.equal(verifyClean.status, 200);
    assert.equal((verifyClean.data.drafts as Record<string, { userAnswer: string }>)[singleIds[0]]?.userAnswer, 'MODERN_ROUND_ANSWER');
    assert.equal((verifyClean.data.drafts as Record<string, unknown>)[singleIds[5]], undefined);

    // Also verify localStorage recovery rejects legacy snapshot lacking sessionId!
    const rejectedLegacyMerge = mergeServerAndLocalDrillState({
      server: verifyClean.data as unknown as import('../../shared/contracts/index.ts').DrillSessionStateResponse,
      local: {
        // intentionally missing sessionId!
        version: modernNextVer,
        roundNo: activeRound,
        updatedAt: '2099-01-01T00:00:00.000Z',
        filters: (verifyClean.data as unknown as import('../../shared/contracts/index.ts').DrillSessionStateResponse).filters,
        questionIds: [],
        currentQuestionId: singleIds[9],
        lastSubmittedQuestionId: null,
        navPage: 0,
        drafts: { [singleIds[9]]: { questionId: singleIds[9], userAnswer: 'UNIDENTIFIED_LOCAL', userImageData: '', userDiagramCode: '', updatedAt: '2099-01-01T00:00:00.000Z' } },
        dirtyDraftIds: [singleIds[9]],
      },
    });
    assert.equal(rejectedLegacyMerge.drafts[singleIds[9]], undefined, 'Unidentified local snapshot without sessionId must be ignored');
  });

  it('11. [Round 4 #8a] Multi-account concurrent >100 batched drafts & independent round resets remain strictly isolated', async () => {
    const runBulkForUser = async (cookie: string, userIdLabel: string, count: number, prefix: string) => {
      const init = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie });
      assert.equal(init.status, 200);
      const st = init.data as unknown as import('../../shared/contracts/index.ts').DrillSessionStateResponse;

      const coord = new DrillPersistenceCoordinator({
        userId: userIdLabel,
        courseId,
        maxDraftsPerBatch: 60,
        storage: { read: () => null, write: () => {} },
        saveToServer: async (cid, payload) => {
          const r = await reqJson(`/api/questions/course/${cid}/drill-state`, { method: 'PUT', cookie, body: payload });
          if (r.status >= 400) throw new ApiHttpError(r.status, String(r.data.error), String(r.data.code), r.data);
          return r.data as unknown as import('../../src/features/drill/drillPersistence.ts').SaveDrillResponse;
        },
        fetchLatestState: async (cid) => {
          const r = await reqJson(`/api/questions/course/${cid}/drill-state`, { cookie });
          return r.data as unknown as import('../../shared/contracts/index.ts').DrillSessionStateResponse;
        },
      });
      coord.hydrate({
        sessionId: st.sessionId,
        roundNo: st.roundNo,
        version: st.version,
        meta: { filters: st.filters, questionIds: [], currentQuestionId: null, lastSubmittedQuestionId: null, navPage: 0 },
        drafts: {},
      });
      const now = new Date().toISOString();
      for (let i = 0; i < count; i++) {
        const qid = bulkIds[i];
        coord.recordDraftEdit(qid, {
          questionId: qid,
          userAnswer: `${prefix}-${i}`,
          userImageData: '',
          userDiagramCode: '',
          updatedAt: now,
        });
      }
      assert.equal(await coord.flush(), true);
      return st.roundNo;
    };

    const [roundA, roundB] = await Promise.all([
      runBulkForUser(userACookie, 'userA', 105, 'USER_A_DRAFT'),
      runBulkForUser(userBCookie, 'userB', 102, 'USER_B_DRAFT'),
    ]);

    // User A resets to a new round -> MUST NOT affect User B's 102 drafts or round number!
    const resetA = await reqJson(`/api/questions/course/${courseId}/drill-state/reset`, {
      method: 'POST',
      cookie: userACookie,
      body: { confirmReset: true, filterSummaryLabel: 'A-reset' },
    });
    assert.equal(resetA.status, 200);
    assert.equal(resetA.data.roundNo, roundA + 1);
    assert.deepEqual(resetA.data.drafts, {});

    const stateB = await reqJson(`/api/questions/course/${courseId}/drill-state`, { cookie: userBCookie });
    assert.equal(stateB.status, 200);
    assert.equal(stateB.data.roundNo, roundB);
    const draftsB = stateB.data.drafts as Record<string, { userAnswer: string }>;
    assert.equal(Object.keys(draftsB).length, 102);
    assert.equal(draftsB[bulkIds[0]]?.userAnswer, 'USER_B_DRAFT-0');
    assert.equal(draftsB[bulkIds[101]]?.userAnswer, 'USER_B_DRAFT-101');
  });
});
