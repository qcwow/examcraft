import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';

// Configure completely isolated temporary data dir BEFORE importing server/db.ts
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-regression-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminTestPassword123!';

const { db, uid, nowIso, DEFAULT_BLUEPRINT } = await import('../db.ts');
const { runMigrations } = await import('../migrations.ts');
const { hashPassword } = await import('../services/password.ts');
const {
  getShanghaiDate,
  shiftShanghaiDate,
  computeDaysUntilShanghai,
  computeStreakDays,
} = await import('../services/time.ts');
const {
  validateSubjectiveGradePayload,
  validateMaterialAnalysisGradePayload,
  parseStoredSubAnswers,
} = await import('../services/grading.ts');
const { recordQuestionAttempt, recomputeSingleKnowledgePointMastery } = await import('../services/mastery.ts');
const { computeCoursePersonalStats } = await import('../services/stats.ts');
const { HttpError } = await import('../services/permissions.ts');

const authRoutes = (await import('../routes/auth.ts')).default;
const { authMiddleware } = await import('../routes/auth.ts');
const coursesRoutes = (await import('../routes/courses.ts')).default;
const materialsRoutes = (await import('../routes/materials.ts')).default;
const chaptersRoutes = (await import('../routes/chapters.ts')).default;
const questionsRoutes = (await import('../routes/questions.ts')).default;
const examsRoutes = (await import('../routes/exams.ts')).default;
const analyticsRoutes = (await import('../routes/analytics.ts')).default;
const kpEngineRoutes = (await import('../routes/kpEngine.ts')).default;
const specialtiesRoutes = (await import('../routes/specialties.ts')).default;
const studyHubRoutes = (await import('../routes/studyHub.ts')).default;
const questionAiRoutes = (await import('../routes/questionAi.ts')).default;
const settingsRoutes = (await import('../routes/settings.ts')).default;

let server: http.Server;
let baseUrl = '';

async function apiReq(
  method: string,
  route: string,
  options?: { token?: string; body?: unknown }
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (options?.token) headers.Authorization = `Bearer ${options.token}`;
  if (options?.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

before(async () => {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/settings', settingsRoutes);
  app.use('/api/courses', coursesRoutes);
  app.use('/api/materials', materialsRoutes);
  app.use('/api/chapters', chaptersRoutes);
  app.use('/api/questions', questionsRoutes);
  app.use('/api/exams', examsRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use('/api/kp-engine', kpEngineRoutes);
  app.use('/api/specialties', specialtiesRoutes);
  app.use('/api/hub', studyHubRoutes);
  app.use('/api/question-ai', questionAiRoutes);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code, authRequired: err.statusCode === 401 });
      return;
    }
    res.status(500).json({ error: err.message });
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('P0: Multi-Account Permission Isolation & Mandatory A/B/C Verification', () => {
  let adminToken = '';
  let tokenA = '';
  let tokenB = '';
  let tokenC = '';
  let userIdA = '';
  let userIdB = '';
  let userIdC = '';
  let courseId = '';
  let chapterId = '';
  let kpId = '';
  const questionIds: string[] = [];

  test('Setup: Admin login, create shared course/chapter/KP/100 questions, create Users A/B/C', async () => {
    // Unauthenticated access must return 401
    const unauth = await apiReq('GET', '/api/hub/command-center');
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json.authRequired, true);

    const adminLogin = await apiReq('POST', '/api/auth/login', {
      body: {
        username: 'admin',
        password: 'AdminTestPassword123!',
      },
    });
    assert.equal(adminLogin.status, 200);
    adminToken = String(adminLogin.json.token);

    // Create shared course
    const courseRes = await apiReq('POST', '/api/courses', {
      token: adminToken,
      body: {
        name: '计算机网络期末测试课',
        description: '多账号强制验收共享课程',
        examDate: '2027-01-10',
        examBlueprint: {
          ...DEFAULT_BLUEPRINT,
          durationMinutes: 120,
          sections: [{ type: 'single_choice', label: '单选题', count: 5, scorePerQuestion: 2 }],
        },
      },
    });
    assert.equal(courseRes.status, 201);
    courseId = String(courseRes.json.id);

    // Create shared material & chapter & KP
    const chRes = await apiReq('POST', `/api/chapters/course/${courseId}`, {
      token: adminToken,
      body: { title: '第一章 计算机网络概述', content: 'TCP/IP 五层体系结构与传输时延计算公式。' },
    });
    assert.equal(chRes.status, 201);
    chapterId = String(chRes.json.id);

    const kpRes = await apiReq('POST', `/api/analytics/course/${courseId}/knowledge-points`, {
      token: adminToken,
      body: { name: 'TCP 拥塞控制', chapterId, importance: 'high', summary: '慢开始、拥塞避免、快重传、快恢复' },
    });
    assert.equal(kpRes.status, 201);
    kpId = String(kpRes.json.id);

    // Insert 100 public single-choice questions and link to KP
    const now = nowIso();
    const insQ = db.prepare(`
      INSERT INTO questions (
        id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
        explanation, knowledge_points_json, tags_json, verified_status, scope_status, is_ai_generated, owner_user_id, created_at
      ) VALUES (?, ?, ?, 'textbook_bank', 'single_choice', 'medium', ?, ?, 'A', '[]', '标准解析', ?, '[]', 'human_verified', 'in_scope', 0, NULL, ?)
    `);
    const insLink = db.prepare(`
      INSERT INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, matched_term, created_at, updated_at)
      VALUES (?, ?, 1.0, 'manual', 'confirmed', '测试绑定', ?, ?)
    `);
    for (let i = 0; i < 100; i++) {
      const qid = uid();
      questionIds.push(qid);
      insQ.run(
        qid,
        courseId,
        chapterId,
        `共享公共题库第 ${i + 1} 题：关于 TCP 协议的说法正确的是？`,
        JSON.stringify(['A. 正确选项', 'B. 干扰项1', 'C. 干扰项2', 'D. 干扰项3']),
        JSON.stringify(['TCP 拥塞控制']),
        now
      );
      insLink.run(qid, kpId, now, now);
    }

    // Create users A, B, C
    for (const u of [
      { username: 'studentA', displayName: '学生A', pwd: 'passwordA1' },
      { username: 'studentB', displayName: '学生B', pwd: 'passwordB1' },
      { username: 'studentC', displayName: '学生C', pwd: 'passwordC1' },
    ]) {
      const cr = await apiReq('POST', '/api/auth/users', {
        token: adminToken,
        body: { username: u.username, displayName: u.displayName, password: u.pwd, role: 'student' },
      });
      assert.equal(cr.status, 201);
    }

    const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'studentA', password: 'passwordA1' } });
    const loginB = await apiReq('POST', '/api/auth/login', { body: { username: 'studentB', password: 'passwordB1' } });
    const loginC = await apiReq('POST', '/api/auth/login', { body: { username: 'studentC', password: 'passwordC1' } });
    tokenA = String(loginA.json.token);
    tokenB = String(loginB.json.token);
    tokenC = String(loginC.json.token);
    userIdA = String((loginA.json.user as Record<string, unknown>).id);
    userIdB = String((loginB.json.user as Record<string, unknown>).id);
    userIdC = String((loginC.json.user as Record<string, unknown>).id);
  });

  test('Forced A/B/C Verification Matrix (100/90/90%/10/3 vs 20/6/30%/14/1 vs 0/0/null/0/0)', async () => {
    // User A: 100 drill attempts (90 correct, 10 wrong — each question once)
    for (let i = 0; i < 100; i++) {
      const ans = i < 90 ? 'A' : 'B';
      const r = await apiReq('POST', `/api/questions/${questionIds[i]}/grade`, {
        token: tokenA,
        body: { userAnswer: ans, maxScore: 2, sourceMode: 'type_drill' },
      });
      assert.equal(r.status, 200);
    }

    // User B: 20 drill attempts (6 correct, 14 wrong — overlapping same questions 0..19!)
    for (let i = 0; i < 20; i++) {
      const ans = i < 6 ? 'A' : 'B';
      const r = await apiReq('POST', `/api/questions/${questionIds[i]}/grade`, {
        token: tokenB,
        body: { userAnswer: ans, maxScore: 2, sourceMode: 'type_drill' },
      });
      assert.equal(r.status, 200);
    }

    // User A creates 3 mock exams (bank_only), User B creates 1 mock exam (bank_only)
    const mockIdsA: string[] = [];
    for (let k = 0; k < 3; k++) {
      const m = await apiReq('POST', `/api/exams/course/${courseId}/generate-mock`, {
        token: tokenA,
        body: { title: `A模考-${k + 1}`, sourceMode: 'bank_only' },
      });
      assert.equal(m.status, 201);
      mockIdsA.push(String(m.json.id));
    }
    const mB = await apiReq('POST', `/api/exams/course/${courseId}/generate-mock`, {
      token: tokenB,
      body: { title: 'B模考-1', sourceMode: 'bank_only' },
    });
    assert.equal(mB.status, 201);
    const mockIdB = String(mB.json.id);

    // Verify exact stats for A, B, C via API endpoints
    const dashA = await apiReq('GET', `/api/analytics/course/${courseId}/dashboard`, { token: tokenA });
    const dashB = await apiReq('GET', `/api/analytics/course/${courseId}/dashboard`, { token: tokenB });
    const dashC = await apiReq('GET', `/api/analytics/course/${courseId}/dashboard`, { token: tokenC });

    const statsA = dashA.json.personalStats as Record<string, any>;
    const statsB = dashB.json.personalStats as Record<string, any>;
    const statsC = dashC.json.personalStats as Record<string, any>;

    // User A assertions
    assert.equal(statsA.totalAttempts, 100);
    assert.equal(statsA.correctAttempts, 90);
    assert.equal(statsA.overallAccuracyRate, 90);
    assert.equal(statsA.mistakeStats.unresolvedCount, 10);
    assert.equal(statsA.mockStats.count, 3);

    // User B assertions
    assert.equal(statsB.totalAttempts, 20);
    assert.equal(statsB.correctAttempts, 6);
    assert.equal(statsB.overallAccuracyRate, 30);
    assert.equal(statsB.mistakeStats.unresolvedCount, 14);
    assert.equal(statsB.mockStats.count, 1);

    // User C (brand new) assertions: completely clean personal state + full shared resources
    assert.equal(statsC.totalAttempts, 0);
    assert.equal(statsC.correctAttempts, 0);
    assert.equal(statsC.overallAccuracyRate, null); // UI shows "暂无数据"
    assert.equal(statsC.mistakeStats.unresolvedCount, 0);
    assert.equal(statsC.mockStats.count, 0);
    assert.equal(statsC.kpStats.avgMastery, 0);
    assert.equal(statsC.kpStats.unlearnedCount, 1);
    assert.equal(statsC.inScopeQuestionCount, 100);

    // User C can read shared questions, chapters, KPs
    const qsC = await apiReq('GET', `/api/questions/course/${courseId}`, { token: tokenC });
    assert.equal(qsC.status, 200);
    assert.equal((qsC.json as unknown as unknown[]).length, 100);

    const ccC = await apiReq('GET', '/api/hub/command-center', { token: tokenC });
    assert.equal(ccC.status, 200);
    assert.equal((ccC.json.studySummary as Record<string, unknown>).totalAttempts, 0);
    assert.equal((ccC.json.studySummary as Record<string, unknown>).overallAccuracyRate, null);

    // Mutation isolation 1: A graduates a mistake -> B's mistakes remain 14!
    const mistakesA = await apiReq('GET', `/api/hub/mistakes/course/${courseId}`, { token: tokenA });
    const firstMistakeA = (mistakesA.json as unknown as Array<{ id: string }>)[0];
    assert.ok(firstMistakeA?.id);

    // B trying to mutate A's mistake must be rejected with 403!
    const bStealMistake = await apiReq('PATCH', `/api/hub/mistakes/${firstMistakeA.id}`, {
      token: tokenB,
      body: { status: 'graduated' },
    });
    assert.equal(bStealMistake.status, 403);

    const gradA = await apiReq('PATCH', `/api/hub/mistakes/${firstMistakeA.id}`, {
      token: tokenA,
      body: { status: 'graduated' },
    });
    assert.equal(gradA.status, 200);

    const statsBAfterGrad = computeCoursePersonalStats(userIdB, courseId);
    assert.equal(statsBAfterGrad.mistakeStats.unresolvedCount, 14);

    // Mutation isolation 2: B trying to read/delete A's mock exam must be rejected with 403!
    const bReadAExam = await apiReq('GET', `/api/exams/${mockIdsA[0]}`, { token: tokenB });
    assert.equal(bReadAExam.status, 403);
    const bDelAExam = await apiReq('DELETE', `/api/exams/${mockIdsA[0]}`, { token: tokenB });
    assert.equal(bDelAExam.status, 403);

    // A deletes their own mock exam -> A has 2 mock exams, B still has 1!
    const aDelExam = await apiReq('DELETE', `/api/exams/${mockIdsA[0]}`, { token: tokenA });
    assert.equal(aDelExam.status, 200);
    assert.equal(computeCoursePersonalStats(userIdA, courseId).mockStats.count, 2);
    assert.equal(computeCoursePersonalStats(userIdB, courseId).mockStats.count, 1);

    // Confirm B's exam is still accessible by B
    const bReadOwn = await apiReq('GET', `/api/exams/${mockIdB}`, { token: tokenB });
    assert.equal(bReadOwn.status, 200);

    // Mutation isolation 3: Student cannot manage public courses/questions/settings/users
    const bDelPublicQ = await apiReq('DELETE', `/api/questions/${questionIds[0]}`, { token: tokenB });
    assert.equal(bDelPublicQ.status, 403);
    const bCreatePublicCourse = await apiReq('POST', '/api/courses', {
      token: tokenB,
      body: { name: '非法公共建课', visibility: 'public' },
    });
    assert.equal(bCreatePublicCourse.status, 403);
    const bEditPublicCourse = await apiReq('PUT', `/api/courses/${courseId}`, {
      token: tokenB,
      body: { name: '非法篡改公共课' },
    });
    assert.equal(bEditPublicCourse.status, 403);
    const bListUsers = await apiReq('GET', '/api/auth/users', { token: tokenB });
    assert.equal(bListUsers.status, 403);
    const bSettings = await apiReq('GET', '/api/settings', { token: tokenB });
    assert.equal(bSettings.status, 200);
    assert.equal(bSettings.json.apiKey, ''); // Never leaks API key to student!

    // Private question isolation: A's private question is invisible to B
    const privQId = uid();
    db.prepare(`
      INSERT INTO questions (
        id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer,
        rubric_json, explanation, knowledge_points_json, tags_json, verified_status, scope_status, is_ai_generated, owner_user_id, created_at
      ) VALUES (?, ?, ?, 'generated', 'single_choice', 'medium', '仅学生A可见的私有变式题', '["A.1","B.2"]', 'A', '[]', '', '[]', '[]', 'unverified', 'in_scope', 1, ?, ?)
    `).run(privQId, courseId, chapterId, userIdA, nowIso());

    const listForA = await apiReq('GET', `/api/questions/course/${courseId}`, { token: tokenA });
    const listForB = await apiReq('GET', `/api/questions/course/${courseId}`, { token: tokenB });
    assert.equal((listForA.json as unknown as unknown[]).length, 101);
    assert.equal((listForB.json as unknown as unknown[]).length, 100);
    const bAccessPriv = await apiReq('GET', `/api/question-ai/question/${privQId}/state`, { token: tokenB });
    assert.equal(bAccessPriv.status, 403);

    // Admin ownership audit endpoint: student rejected (403), admin allowed (200)
    const bAudit = await apiReq('GET', '/api/auth/admin/ownership-audit', { token: tokenB });
    assert.equal(bAudit.status, 403);
    const adminAudit = await apiReq('GET', '/api/auth/admin/ownership-audit', { token: adminToken });
    assert.equal(adminAudit.status, 200);
    assert.ok(adminAudit.json.tables && typeof (adminAudit.json.tables as Record<string, unknown>).exams === 'object');
    assert.equal(typeof adminAudit.json.unassignedAiLogs, 'number');

    // Flashcards, Daily Plan, and AI Tutor messages isolation between A and B
    const fcA = await apiReq('POST', `/api/hub/memorize/course/${courseId}/cards`, {
      token: tokenA,
      body: { front: '学生A的私有背诵卡', backFull: '仅A可见内容', cardType: 'concept' },
    });
    assert.equal(fcA.status, 201);
    const fcAId = String(fcA.json.id);
    const fcListB = await apiReq('GET', `/api/hub/memorize/course/${courseId}/cards`, { token: tokenB });
    assert.equal(
      (fcListB.json as unknown as Array<{ id: string }>).some((f) => f.id === fcAId),
      false
    );
    const bReviewAFc = await apiReq('POST', `/api/hub/memorize/cards/${fcAId}/review`, {
      token: tokenB,
      body: { rating: 'good' },
    });
    assert.equal(bReviewAFc.status, 403);

    // Chapter tutor messages isolation: insert a private message for A, verify B cannot see it
    db.prepare(`
      INSERT INTO tutor_messages (id, user_id, course_id, chapter_id, question_id, role, content, created_at)
      VALUES (?, ?, ?, ?, NULL, 'user', '学生A的私人提问内容', ?)
    `).run(uid(), userIdA, courseId, chapterId, nowIso());
    const chatA = await apiReq('GET', `/api/chapters/${chapterId}`, { token: tokenA });
    const chatB = await apiReq('GET', `/api/chapters/${chapterId}`, { token: tokenB });
    assert.equal((chatA.json.messages as unknown[]).length, 1);
    assert.equal((chatB.json.messages as unknown[]).length, 0);

    // Concurrent A & B submissions simultaneously -> both succeed cleanly with exact counts
    const concQId = uid();
    db.prepare(`
      INSERT INTO questions (
        id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer,
        rubric_json, explanation, knowledge_points_json, tags_json, verified_status, scope_status, is_ai_generated, owner_user_id, created_at
      ) VALUES (?, ?, ?, 'textbook_bank', 'single_choice', 'easy', '并发测试共享题', '["A.对","B.错"]', 'A', '[]', '', '[]', '[]', 'human_verified', 'in_scope', 0, NULL, ?)
    `).run(concQId, courseId, chapterId, nowIso());

    const [concA, concB] = await Promise.all([
      apiReq('POST', `/api/questions/${concQId}/grade`, { token: tokenA, body: { userAnswer: 'A', maxScore: 2 } }),
      apiReq('POST', `/api/questions/${concQId}/grade`, { token: tokenB, body: { userAnswer: 'B', maxScore: 2 } }),
    ]);
    assert.equal(concA.status, 200);
    assert.equal(concB.status, 200);
    assert.equal(concA.json.isCorrect, true);
    assert.equal(concB.json.isCorrect, false);
    assert.equal(computeCoursePersonalStats(userIdA, courseId).totalAttempts, 101);
    assert.equal(computeCoursePersonalStats(userIdB, courseId).totalAttempts, 21);
    assert.equal(computeCoursePersonalStats(userIdC, courseId).totalAttempts, 0);

    // Logout invalidates token immediately
    const logoutC = await apiReq('POST', '/api/auth/logout', { token: tokenC });
    assert.equal(logoutC.status, 200);
    const afterLogoutC = await apiReq('GET', '/api/hub/command-center', { token: tokenC });
    assert.equal(afterLogoutC.status, 401);
  });
});

describe('P1 #9: Unified AI Grading Validation & Pending-Grade Protection', () => {
  test('Distinguishes empty/invalid AI outputs from true 0 scores', () => {
    // 1. Empty object {} -> pending_grade (NOT 0!)
    const rEmpty = validateSubjectiveGradePayload({
      raw: {},
      maxScore: 10,
      passThresholdRatio: 0.8,
      fallbackReview: '解析',
    });
    assert.equal(rEmpty.gradingStatus, 'pending_grade');
    assert.equal(rEmpty.earnedScore, null);
    assert.equal(rEmpty.isCorrect, null);

    // 2. Missing earnedScore -> pending_grade
    const rMissing = validateSubjectiveGradePayload({
      raw: { feedbackMarkdown: '不错', rubricBreakdown: [] },
      maxScore: 10,
      passThresholdRatio: 0.8,
      fallbackReview: '解析',
    });
    assert.equal(rMissing.gradingStatus, 'pending_grade');
    assert.equal(rMissing.earnedScore, null);

    // 3. Invalid score types ("abc", null, NaN, out-of-range) -> pending_grade
    for (const badScore of ['abc', null, '', NaN, -2, 15, true]) {
      const rBad = validateSubjectiveGradePayload({
        raw: { earnedScore: badScore, feedbackMarkdown: '评语' },
        maxScore: 10,
        passThresholdRatio: 0.8,
        fallbackReview: '解析',
      });
      assert.equal(rBad.gradingStatus, 'pending_grade', `Expected pending_grade for earnedScore=${String(badScore)}`);
    }

    // 4. Broken rubricBreakdown (not array) -> pending_grade
    const rBadRubric = validateSubjectiveGradePayload({
      raw: { earnedScore: 5, feedbackMarkdown: '评语', rubricBreakdown: 'invalid' },
      maxScore: 10,
      passThresholdRatio: 0.8,
      fallbackReview: '解析',
    });
    assert.equal(rBadRubric.gradingStatus, 'pending_grade');

    // 5. Photo unreadable -> pending_grade (photo_unreadable)
    const rUnreadable = validateSubjectiveGradePayload({
      raw: { unreadable: true },
      maxScore: 10,
      passThresholdRatio: 0.8,
      fallbackReview: '解析',
      hasPhoto: true,
    });
    assert.equal(rUnreadable.gradingStatus, 'pending_grade');
    assert.equal(rUnreadable.failureCategory, 'photo_unreadable');

    // 6. Real true zero (valid numeric 0 WITH feedback & rubric) -> graded 0
    const rTrueZero = validateSubjectiveGradePayload({
      raw: {
        earnedScore: 0,
        isCorrect: false,
        feedbackMarkdown: '公式完全写错，结论错误，不得分。',
        rubricBreakdown: [{ point: '核心公式', earned: 0, max: 10, comment: '未写出正确公式' }],
      },
      maxScore: 10,
      passThresholdRatio: 0.8,
      fallbackReview: '解析',
    });
    assert.equal(rTrueZero.gradingStatus, 'graded');
    assert.equal(rTrueZero.earnedScore, 0);
    assert.equal(rTrueZero.isCorrect, false);
  });

  test('Material Analysis sub-question matching: reordered, extra, missing, duplicate', () => {
    const subQuestions = [
      { id: 'sq-1', prompt: '第一问：原理分析', score: 15, answer: '答1', rubric: ['点1'] },
      { id: 'sq-2', prompt: '第二问：结合材料阐述', score: 15, answer: '答2', rubric: ['点2'] },
    ];

    // Reordered + extra unknown subId -> validly aligned in canonical order (sq-1 then sq-2), extra ignored!
    const rReordered = validateMaterialAnalysisGradePayload({
      raw: {
        subScores: [
          { subId: 'sq-extra', prompt: '幻觉子问', earned: 10, max: 10, comment: '多余' },
          { subId: 'sq-2', prompt: '第二问', earned: 12, max: 15, comment: '结合材料充分' },
          { subId: 'sq-1', prompt: '第一问', earned: 13.5, max: 15, comment: '原理准确' },
        ],
        feedbackMarkdown: '总体良好',
      },
      subQuestions,
      maxScore: 30,
      fallbackReview: '材料解析',
    });
    assert.equal(rReordered.gradingStatus, 'graded');
    assert.equal(rReordered.earnedScore, 25.5);
    assert.equal(rReordered.subScores?.[0].subId, 'sq-1');
    assert.equal(rReordered.subScores?.[0].earned, 13.5);
    assert.equal(rReordered.subScores?.[1].subId, 'sq-2');
    assert.equal(rReordered.subScores?.[1].earned, 12);

    // Normalization when question total maxScore differs from sum(subQuestions.score)
    const rScaled = validateMaterialAnalysisGradePayload({
      raw: {
        subScores: [
          { subId: 'sq-1', earned: 15, max: 15, comment: '满分' },
          { subId: 'sq-2', earned: 7.5, max: 15, comment: '一半' },
        ],
      },
      subQuestions,
      maxScore: 20,
      fallbackReview: '材料解析',
    });
    assert.equal(rScaled.gradingStatus, 'graded');
    assert.equal(rScaled.earnedScore, 15);
    assert.equal((rScaled.subScores?.[0].max || 0) + (rScaled.subScores?.[1].max || 0), 20);

    // Missing required sub-question -> pending_grade
    const rMissing = validateMaterialAnalysisGradePayload({
      raw: { subScores: [{ subId: 'sq-1', earned: 12, max: 15, comment: 'ok' }] },
      subQuestions,
      maxScore: 30,
      fallbackReview: '材料解析',
    });
    assert.equal(rMissing.gradingStatus, 'pending_grade');

    // Duplicate subId -> pending_grade
    const rDup = validateMaterialAnalysisGradePayload({
      raw: {
        subScores: [
          { subId: 'sq-1', earned: 12, max: 15, comment: 'ok' },
          { subId: 'sq-1', earned: 10, max: 15, comment: 'dup' },
          { subId: 'sq-2', earned: 11, max: 15, comment: 'ok' },
        ],
      },
      subQuestions,
      maxScore: 30,
      fallbackReview: '材料解析',
    });
    assert.equal(rDup.gradingStatus, 'pending_grade');

    // Legacy plain text vs structured JSON subAnswers parsing
    const parsedStructured = parseStoredSubAnswers(JSON.stringify({ 'sq-1': '答案一', 'sq-2': '' }), subQuestions);
    assert.equal(parsedStructured.structured?.['sq-1'], '答案一');
    assert.equal(parsedStructured.structured?.['sq-2'], '');
    assert.equal(parsedStructured.legacyText, '');

    const parsedLegacy = parseStoredSubAnswers('这是一段历史整段纯文本答案', subQuestions);
    assert.equal(parsedLegacy.structured, null);
    assert.equal(parsedLegacy.legacyText, '这是一段历史整段纯文本答案');
  });
});

describe('P1 #10 & #11: Manual Re-Grading (2-pt question, 3x idempotent) & Mock Exam Lifecycle', () => {
  test('2-point question manual self-grade to 1.5 and 3 consecutive re-grades never inflate attempts', async () => {
    const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'studentA', password: 'passwordA1' } });
    const tokenA = String(loginA.json.token);
    const userIdA = String((loginA.json.user as Record<string, unknown>).id);
    const loginB = await apiReq('POST', '/api/auth/login', { body: { username: 'studentB', password: 'passwordB1' } });
    const userIdB = String((loginB.json.user as Record<string, unknown>).id);

    const course = db.prepare('SELECT id FROM courses LIMIT 1').get() as { id: string };
    const fillQId = uid();
    db.prepare(`
      INSERT INTO questions (
        id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
        explanation, knowledge_points_json, tags_json, verified_status, scope_status, is_ai_generated, owner_user_id, created_at
      ) VALUES (?, ?, NULL, 'textbook_bank', 'fill_blank', 'medium', 'TCP 首部最小长度为 ______ 字节。', '[]', '20', '[]', 'TCP固定首部20字节', '[]', '[]', 'human_verified', 'in_scope', 0, NULL, ?)
    `).run(fillQId, course.id, nowIso());

    const statsBBefore = computeCoursePersonalStats(userIdB, course.id);
    const attemptsABefore = computeCoursePersonalStats(userIdA, course.id).totalAttempts;

    // Submit wrong/unmatched fill-blank (AI unconfigured -> enters pending_grade with maxScore=2!)
    const gradeRes = await apiReq('POST', `/api/questions/${fillQId}/grade`, {
      token: tokenA,
      body: { userAnswer: '20 字节', maxScore: 2 },
    });
    assert.equal(gradeRes.status, 200);
    assert.equal(gradeRes.json.gradingStatus, 'pending_grade');
    assert.equal(gradeRes.json.maxScore, 2);
    const examItemId = String(gradeRes.json.examItemId);
    const examId = String(gradeRes.json.examId);

    // Pending grade must NOT affect totalAttempts or mistakes!
    assert.equal(computeCoursePersonalStats(userIdA, course.id).totalAttempts, attemptsABefore);

    // Client erroneously sends maxScore=10, earnedScore=1.5 -> backend MUST enforce canonical DB maxScore=2!
    const mg1 = await apiReq('POST', `/api/questions/${fillQId}/manual-grade`, {
      token: tokenA,
      body: { examItemId, earnedScore: 0.5, maxScore: 10, comment: '第一次自评' },
    });
    assert.equal(mg1.status, 200);
    assert.equal(mg1.json.maxScore, 2);
    assert.equal(mg1.json.earnedScore, 0.5);
    assert.equal(mg1.json.isCorrect, false);

    // Reject score > canonical maxScore (e.g. 5 > 2)
    const mgOverflow = await apiReq('POST', `/api/questions/${fillQId}/manual-grade`, {
      token: tokenA,
      body: { examItemId, earnedScore: 5, maxScore: 10 },
    });
    assert.equal(mgOverflow.status, 400);

    // Re-grade 2nd time -> 1.0, then 3rd time -> 1.5 (>= 75% of 2 => isCorrect=true, cleans up mistake!)
    const mg2 = await apiReq('POST', `/api/questions/${fillQId}/manual-grade`, {
      token: tokenA,
      body: { examItemId, earnedScore: 1.0, maxScore: 10, comment: '第二次自评' },
    });
    assert.equal(mg2.status, 200);
    const mg3 = await apiReq('POST', `/api/questions/${fillQId}/manual-grade`, {
      token: tokenA,
      body: { examItemId, earnedScore: 1.5, maxScore: 10, comment: '第三次自评' },
    });
    assert.equal(mg3.status, 200);
    assert.equal(mg3.json.earnedScore, 1.5);
    assert.equal(mg3.json.maxScore, 2);
    assert.equal(mg3.json.isCorrect, true);

    // Verify DB consistency across exam_items, exams, question_attempts, mistake_records
    const eiRow = db.prepare('SELECT earned_score, max_score, is_correct, grading_status FROM exam_items WHERE id = ?').get(examItemId) as Record<string, unknown>;
    const exRow = db.prepare('SELECT earned_score, total_score, status FROM exams WHERE id = ?').get(examId) as Record<string, unknown>;
    const qaCount = (db.prepare('SELECT COUNT(*) AS c FROM question_attempts WHERE user_id = ? AND question_id = ?').get(userIdA, fillQId) as { c: number }).c;
    const mistakeRow = db.prepare('SELECT id FROM mistake_records WHERE user_id = ? AND question_id = ?').get(userIdA, fillQId);

    assert.equal(eiRow.earned_score, 1.5);
    assert.equal(eiRow.max_score, 2);
    assert.equal(eiRow.is_correct, 1);
    assert.equal(eiRow.grading_status, 'manual_graded');
    assert.equal(exRow.earned_score, 1.5);
    assert.equal(exRow.status, 'graded');
    assert.equal(qaCount, 1); // 3 consecutive re-grades => STILL only 1 attempt!
    assert.equal(mistakeRow, undefined); // Sole wrong attempt became correct => mistake cleaned!

    // User B stats strictly unchanged
    const statsBAfter = computeCoursePersonalStats(userIdB, course.id);
    assert.deepEqual(statsBAfter, statsBBefore);
  });

  test('Mock exam persistent timer (120m - 20m = 100m), draft version lock, idempotent submit, late draft rejection', async () => {
    const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'studentA', password: 'passwordA1' } });
    const tokenA = String(loginA.json.token);
    const course = db.prepare('SELECT id FROM courses LIMIT 1').get() as { id: string };

    const created = await apiReq('POST', `/api/exams/course/${course.id}/generate-mock`, {
      token: tokenA,
      body: { title: '生命周期测试卷', sourceMode: 'bank_only', timingMode: 'timed' },
    });
    assert.equal(created.status, 201);
    const examId = String(created.json.id);

    // Backdate started_at by exactly 20 minutes to simulate 20 min elapsed across reload/reopen
    const twentyMinAgo = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const expIso = new Date(Date.now() + 100 * 60 * 1000).toISOString();
    db.prepare('UPDATE exams SET started_at = ?, expires_at = ? WHERE id = ?').run(twentyMinAgo, expIso, examId);

    const detail = await apiReq('GET', `/api/exams/${examId}`, { token: tokenA });
    assert.equal(detail.status, 200);
    const rem = Number(detail.json.remainingSeconds);
    assert.ok(rem >= 5990 && rem <= 6005, `Expected ~6000s (100m) remaining, got ${rem}s`);

    const items = detail.json.items as Array<{ id: string }>;
    // Save draft v1
    const p1 = await apiReq('PUT', `/api/exams/${examId}/progress`, {
      token: tokenA,
      body: {
        draftVersion: 0,
        items: items.map((it, idx) => ({ id: it.id, userAnswer: idx === 0 ? 'A' : 'B', flagged: idx === 1 })),
      },
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.json.draftVersion, 1);

    // Stale draft (draftVersion 0 < 1) must be rejected with 409 and NOT overwrite answers!
    const stale = await apiReq('PUT', `/api/exams/${examId}/progress`, {
      token: tokenA,
      body: {
        draftVersion: 0,
        items: [{ id: items[0].id, userAnswer: 'D' }],
      },
    });
    assert.equal(stale.status, 409);

    const afterReload = await apiReq('GET', `/api/exams/${examId}`, { token: tokenA });
    assert.equal((afterReload.json.items as Array<{ userAnswer: string }>)[0].userAnswer, 'A');

    // Pause and resume persist paused state and extend expires_at properly
    const pauseRes = await apiReq('POST', `/api/exams/${examId}/pause`, { token: tokenA });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.json.isPaused, true);
    const resumeRes = await apiReq('POST', `/api/exams/${examId}/resume`, { token: tokenA });
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.json.isPaused, false);

    // Submit exam -> graded (1st item 'A' correct = 2 pts, rest 'B' wrong = 0 pts => 2/10)
    const sub1 = await apiReq('POST', `/api/exams/${examId}/submit`, {
      token: tokenA,
      body: {
        draftVersion: 1,
        items: items.map((it, idx) => ({ id: it.id, userAnswer: idx === 0 ? 'A' : 'B' })),
      },
    });
    assert.equal(sub1.status, 200);
    assert.equal(sub1.json.earnedScore, 2);
    assert.equal(sub1.json.idempotent, false);

    // Mock exam item manual re-grade updates exam summary score consistently (item[1] from 0 -> 2 => total 4/10)
    const examManual = await apiReq('PUT', `/api/exams/${examId}/items/${items[1].id}/manual-grade`, {
      token: tokenA,
      body: { earnedScore: 2, comment: '模考单题人工复核满分' },
    });
    assert.equal(examManual.status, 200);
    assert.equal((examManual.json.examSummary as Record<string, unknown>).earnedScore, 4);

    // Duplicate submit -> strictly idempotent, never re-grades or duplicates attempts!
    const sub2 = await apiReq('POST', `/api/exams/${examId}/submit`, {
      token: tokenA,
      body: { items: items.map((it) => ({ id: it.id, userAnswer: 'A' })) },
    });
    assert.equal(sub2.status, 200);
    assert.equal(sub2.json.idempotent, true);
    assert.equal(sub2.json.earnedScore, 4); // Score protected!

    // Late draft save after submit -> MUST be rejected with 409!
    const lateDraft = await apiReq('PUT', `/api/exams/${examId}/progress`, {
      token: tokenA,
      body: { items: [{ id: items[0].id, userAnswer: 'C' }] },
    });
    assert.equal(lateDraft.status, 409);
    const finalCheck = await apiReq('GET', `/api/exams/${examId}`, { token: tokenA });
    assert.equal((finalCheck.json.items as Array<{ userAnswer: string }>)[0].userAnswer, 'A');
  });
});

describe('P1 #12: Beijing Time (Asia/Shanghai) Boundary & Streak Accuracy', () => {
  test('Correctly attributes 23:59, 00:01, 07:59, 08:01 CST to exact Shanghai learning dates', () => {
    const t2359 = new Date('2026-12-29T23:59:00+08:00');
    const t0001 = new Date('2026-12-30T00:01:00+08:00');
    const t0759 = new Date('2026-12-30T07:59:00+08:00');
    const t0801 = new Date('2026-12-30T08:01:00+08:00');

    assert.equal(getShanghaiDate(t2359), '2026-12-29');
    assert.equal(getShanghaiDate(t0001), '2026-12-30');
    assert.equal(getShanghaiDate(t0759), '2026-12-30'); // Crucial: UTC is still 2026-12-29 23:59!
    assert.equal(getShanghaiDate(t0801), '2026-12-30');

    // Exam countdown across 00:01 and 07:59 CST
    assert.equal(computeDaysUntilShanghai('2027-01-02', t2359), 4);
    assert.equal(computeDaysUntilShanghai('2027-01-02', t0001), 3);
    assert.equal(computeDaysUntilShanghai('2027-01-02', t0759), 3);
    assert.equal(computeDaysUntilShanghai('2027-01-02', t0801), 3);

    // Shift date & streak days
    assert.equal(shiftShanghaiDate(-1, '2026-12-30'), '2026-12-29');
    assert.equal(
      computeStreakDays(['2026-12-28', '2026-12-29', '2026-12-30'], t0759),
      3
    );
    assert.equal(
      computeStreakDays(['2026-12-27', '2026-12-29'], t0759),
      1
    );
  });
});

describe('P2 #14 & P3: Mastery Anti-Inflation, Mistake Graduation & Idempotent Migration Compatibility', () => {
  test('Repeatedly spamming 1 question caps KP mastery at 45%; mistake graduates after spaced passes and re-activates on wrong', () => {
    const course = db.prepare('SELECT id FROM courses LIMIT 1').get() as { id: string };
    const kpRow = db.prepare('SELECT id FROM knowledge_points WHERE course_id = ? LIMIT 1').get(course.id) as { id: string };
    const qRow = db
      .prepare('SELECT qkp.question_id AS id FROM question_knowledge_points qkp WHERE qkp.kp_id = ? LIMIT 1')
      .get(kpRow.id) as { id: string };

    // Create fresh isolated user D for mastery & mistake lifecycle test
    const userD = uid();
    const now = nowIso();
    db.prepare(`
      INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at)
      VALUES (?, 'studentD', '学生D', ?, 'student', 1, ?, ?)
    `).run(userD, hashPassword('passwordD1'), now, now);

    // Spam same single question 10 times within 10 minutes
    const baseMs = Date.now() - 600_000;
    for (let i = 0; i < 10; i++) {
      recordQuestionAttempt({
        userId: userD,
        courseId: course.id,
        questionId: qRow.id,
        earnedScore: 2,
        maxScore: 2,
        isCorrect: true,
        gradingStatus: 'graded',
        attemptedAt: new Date(baseMs + i * 30_000).toISOString(),
      });
    }

    const mastery = recomputeSingleKnowledgePointMastery(kpRow.id, userD);
    assert.ok(mastery);
    assert.equal(mastery.distinctQuestionsPracticed, 1);
    assert.ok(mastery.masteryLevel <= 45, `1 distinct question must cap mastery <= 45%, got ${mastery.masteryLevel}%`);

    // Mistake lifecycle on a clean question: wrong -> active -> 1st pass -> reviewing -> spaced 2nd pass -> graduated -> wrong again -> active
    const qRow2 = db
      .prepare('SELECT qkp.question_id AS id FROM question_knowledge_points qkp WHERE qkp.kp_id = ? AND qkp.question_id != ? LIMIT 1')
      .get(kpRow.id, qRow.id) as { id: string };
    const t0 = new Date(Date.now() - 72 * 3600_000).toISOString();
    const t1 = new Date(Date.now() - 48 * 3600_000).toISOString();
    const t2 = new Date(Date.now() - 12 * 3600_000).toISOString();
    const t3 = new Date().toISOString();

    recordQuestionAttempt({
      userId: userD,
      courseId: course.id,
      questionId: qRow2.id,
      earnedScore: 0,
      maxScore: 2,
      isCorrect: false,
      gradingStatus: 'graded',
      attemptedAt: t0,
    });
    let mst = db.prepare('SELECT status FROM mistake_records WHERE user_id = ? AND question_id = ?').get(userD, qRow2.id) as { status: string };
    assert.equal(mst.status, 'active');

    recordQuestionAttempt({
      userId: userD,
      courseId: course.id,
      questionId: qRow2.id,
      earnedScore: 2,
      maxScore: 2,
      isCorrect: true,
      gradingStatus: 'graded',
      attemptedAt: t1,
    });
    mst = db.prepare('SELECT status FROM mistake_records WHERE user_id = ? AND question_id = ?').get(userD, qRow2.id) as { status: string };
    assert.equal(mst.status, 'reviewing');

    recordQuestionAttempt({
      userId: userD,
      courseId: course.id,
      questionId: qRow2.id,
      earnedScore: 2,
      maxScore: 2,
      isCorrect: true,
      gradingStatus: 'graded',
      attemptedAt: t2,
    });
    mst = db.prepare('SELECT status FROM mistake_records WHERE user_id = ? AND question_id = ?').get(userD, qRow2.id) as { status: string };
    assert.equal(mst.status, 'graduated');

    recordQuestionAttempt({
      userId: userD,
      courseId: course.id,
      questionId: qRow2.id,
      earnedScore: 0,
      maxScore: 2,
      isCorrect: false,
      gradingStatus: 'graded',
      attemptedAt: t3,
    });
    mst = db.prepare('SELECT status FROM mistake_records WHERE user_id = ? AND question_id = ?').get(userD, qRow2.id) as { status: string };
    assert.equal(mst.status, 'active');
  });

  test('Migrations are idempotent and flag orphan legacy records without duplicating to new users', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-mig-'));
    const tmpDbPath = path.join(tmpDir, 'legacy.db');
    const legacyDb = new DatabaseSync(tmpDbPath);
    try {
      legacyDb.exec(`
        CREATE TABLE courses (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT DEFAULT '', exam_date TEXT DEFAULT '', exam_blueprint TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE materials (id TEXT PRIMARY KEY, course_id TEXT NOT NULL, title TEXT NOT NULL, category TEXT NOT NULL, file_name TEXT DEFAULT '', file_type TEXT DEFAULT 'text', raw_text TEXT NOT NULL, char_count INTEGER NOT NULL DEFAULT 0, chapter_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
        CREATE TABLE chapters (id TEXT PRIMARY KEY, course_id TEXT NOT NULL, material_id TEXT, idx INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, content TEXT NOT NULL, summary TEXT DEFAULT '', guide_markdown TEXT DEFAULT '', mastery_score INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
        CREATE TABLE knowledge_points (id TEXT PRIMARY KEY, course_id TEXT NOT NULL, chapter_id TEXT, name TEXT NOT NULL, importance TEXT NOT NULL DEFAULT 'medium', category TEXT NOT NULL DEFAULT 'concept', summary TEXT DEFAULT '', formulas TEXT DEFAULT '', mastery_level INTEGER NOT NULL DEFAULT 0, practiced_count INTEGER NOT NULL DEFAULT 0, wrong_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
        CREATE TABLE questions (id TEXT PRIMARY KEY, course_id TEXT NOT NULL, chapter_id TEXT, source TEXT NOT NULL DEFAULT 'generated', type TEXT NOT NULL, difficulty TEXT NOT NULL DEFAULT 'medium', stem TEXT NOT NULL, options_json TEXT DEFAULT '[]', answer TEXT NOT NULL, rubric_json TEXT DEFAULT '[]', explanation TEXT DEFAULT '', knowledge_points_json TEXT DEFAULT '[]', tags_json TEXT DEFAULT '[]', created_at TEXT NOT NULL);
        CREATE TABLE exams (id TEXT PRIMARY KEY, course_id TEXT NOT NULL, title TEXT NOT NULL, mode TEXT NOT NULL, config_json TEXT DEFAULT '{}', duration_minutes INTEGER NOT NULL DEFAULT 120, total_score REAL NOT NULL DEFAULT 100, earned_score REAL, status TEXT NOT NULL DEFAULT 'in_progress', ai_summary_markdown TEXT DEFAULT '', started_at TEXT NOT NULL, submitted_at TEXT);
        CREATE TABLE exam_items (id TEXT PRIMARY KEY, exam_id TEXT NOT NULL, question_id TEXT NOT NULL, idx INTEGER NOT NULL, max_score REAL NOT NULL DEFAULT 5, user_answer TEXT DEFAULT '', is_correct INTEGER, earned_score REAL, ai_feedback_markdown TEXT DEFAULT '', rubric_breakdown_json TEXT DEFAULT '[]', knowledge_review_markdown TEXT DEFAULT '', flagged INTEGER NOT NULL DEFAULT 0, mastered_mistake INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE tutor_messages (id TEXT PRIMARY KEY, course_id TEXT NOT NULL, chapter_id TEXT, question_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
      `);
      const now = new Date().toISOString();
      legacyDb.prepare("INSERT INTO courses VALUES ('c1', '旧库课程', '', '', '{}', ?, ?)").run(now, now);
      legacyDb.prepare("INSERT INTO questions VALUES ('q1', 'c1', NULL, 'textbook_bank', 'single_choice', 'medium', '旧题干', '[\"A.1\"]', 'A', '[]', '', '[]', '[]', ?)").run(now);
      legacyDb.prepare("INSERT INTO exams VALUES ('e1', 'c1', '旧模考', 'mock_exam', '{}', 120, 100, 88, 'graded', '', ?, ?)").run(now, now);

      const r1 = runMigrations(legacyDb, tmpDbPath);
      assert.ok(r1.appliedMigrations.length >= 7);
      assert.ok(r1.backupPath && fs.existsSync(r1.backupPath), 'Pre-migration consistent backup must be created');

      // Re-run migrations -> 0 newly applied (idempotent!)
      const r2 = runMigrations(legacyDb, tmpDbPath);
      assert.equal(r2.appliedMigrations.length, 0);

      // Verify historical exam preserved for admin, NOT copied to a new user
      const ex = legacyDb.prepare("SELECT user_id, ownership_status FROM exams WHERE id = 'e1'").get() as {
        user_id: string;
        ownership_status: string;
      };
      assert.equal(ex.user_id, 'admin-default');
      assert.equal(ex.ownership_status, 'verified');
    } finally {
      legacyDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('AI SSE stream interruption preserves partial response and isolates user chat history', async () => {
    // Spin up a local mock OpenAI-compatible SSE server (zero real paid API calls)
    let mockLlmServer: http.Server | null = null;
    let mockPort = 0;
    let chunkIndex = 0;

    mockLlmServer = http.createServer((req, res) => {
      if (req.url?.includes('/chat/completions')) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const chunks = ['第一段课本核心解析；', '第二段推导过程；', '第三段考前总结。'];
        chunkIndex = 0;
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(timer);
            return;
          }
          if (chunkIndex < chunks.length) {
            const payload = JSON.stringify({
              choices: [{ delta: { content: chunks[chunkIndex] } }],
            });
            res.write(`data: ${payload}\n\n`);
            chunkIndex++;
          } else {
            res.write('data: [DONE]\n\n');
            res.end();
            clearInterval(timer);
          }
        }, 40);
        req.on('close', () => clearInterval(timer));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => {
      mockLlmServer!.listen(0, '127.0.0.1', () => {
        const addr = mockLlmServer!.address();
        if (addr && typeof addr === 'object') mockPort = addr.port;
        resolve();
      });
    });

    try {
      // Configure mock LLM settings in isolated test DB
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('apiBaseUrl', ?)").run(
        `http://127.0.0.1:${mockPort}/v1`
      );
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('apiKey', 'mock-local-test-key')").run();
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('modelName', 'mock-model')").run();

      const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'studentA', password: 'passwordA1' } });
      const loginB = await apiReq('POST', '/api/auth/login', { body: { username: 'studentB', password: 'passwordB1' } });
      const tokenA = String(loginA.json.token);
      const tokenB = String(loginB.json.token);
      const ch = db.prepare('SELECT id FROM chapters LIMIT 1').get() as { id: string };

      // Student A starts SSE stream and intentionally aborts mid-stream after receiving first chunk
      const ac = new AbortController();
      let receivedText = '';
      try {
        const resp = await fetch(`${baseUrl}/api/chapters/${ch.id}/chat`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ message: '请总结本章重点（中止测试）' }),
          signal: ac.signal,
        });
        assert.equal(resp.status, 200);
        const reader = resp.body!.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          receivedText += decoder.decode(value, { stream: true });
          if (receivedText.includes('第一段课本核心解析')) {
            ac.abort();
            break;
          }
        }
      } catch (err) {
        assert.equal((err as Error).name, 'AbortError');
      }

      // Give server a brief tick to finish saving partial response on req/res close
      await new Promise((r) => setTimeout(r, 80));

      // Verify partial response was saved for Student A and strictly invisible to Student B
      const histA = await apiReq('GET', `/api/chapters/${ch.id}`, { token: tokenA });
      const histB = await apiReq('GET', `/api/chapters/${ch.id}`, { token: tokenB });
      const msgsA = histA.json.messages as Array<{ role: string; content: string }>;
      const msgsB = histB.json.messages as Array<{ role: string; content: string }>;
      assert.ok(
        msgsA.some(
          (m) =>
            m.role === 'assistant' &&
            m.content.includes('第一段课本核心解析') &&
            (m.content.includes('已停止生成') || m.content.includes('连接中断'))
        )
      );
      assert.equal(msgsB.length, 0);
    } finally {
      if (mockLlmServer) {
        await new Promise<void>((resolve) => mockLlmServer!.close(() => resolve()));
      }
      db.prepare("DELETE FROM settings WHERE key IN ('apiBaseUrl', 'apiKey', 'modelName')").run();
    }
  });

  test('13. Provider Gateway Auth Token (cf-aig-authorization) write-only storage, header forwarding, and error redaction', async () => {
    const { geminiProviderAdapter } = await import('../infrastructure/ai/providers/gemini.ts');
    const { sanitizeProviderError } = await import('../infrastructure/ai/providers/types.ts');
    const { updateAdminProviderConfig, listAdminProviderConfigs, resolveProviderRuntime } = await import(
      '../infrastructure/ai/providerConfig.ts'
    );

    const seenHeaders: Array<{ path: string; googKey?: string; cfAuth?: string; maxOutputTokens?: number }> = [];
    const mockGw = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let parsedBody: { generationConfig?: { maxOutputTokens?: number } } = {};
        try {
          parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          // ignore
        }
        seenHeaders.push({
          path: req.url || '',
          googKey: String(req.headers['x-goog-api-key'] || ''),
          cfAuth: String(req.headers['cf-aig-authorization'] || ''),
          maxOutputTokens: parsedBody.generationConfig?.maxOutputTokens,
        });
        if ((req.url || '').includes('/models?')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              models: [
                { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
                { name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['generateContent'] },
                { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
                { name: 'models/gemini-3-pro-image', supportedGenerationMethods: ['generateContent'] },
                { name: 'models/gemini-robotics-er-2-preview', supportedGenerationMethods: ['generateContent'] },
                { name: 'models/gemini-transcribe-1', supportedGenerationMethods: ['generateContent'] },
                { name: 'models/gemini-live-1', supportedGenerationMethods: ['generateContent'] },
                { name: 'models/gemini-nano-banana-3', supportedGenerationMethods: ['generateContent'] },
              ],
            })
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            responseId: 'resp_gw_1',
            modelVersion: 'gemini-4-neon',
            candidates: [{ content: { parts: [{ text: '连接成功' }] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 50, totalTokenCount: 64 },
          })
        );
      });
    });

    await new Promise<void>((resolve) => mockGw.listen(0, '127.0.0.1', () => resolve()));
    const port = (mockGw.address() as { port: number }).port;
    const mockBaseUrl = `http://127.0.0.1:${port}/v1beta`;

    try {
      const secretApiKey = 'AQ.Ab8RN6TestSecretKeyValue12345';
      const secretGwToken = 'cf_aig_secret_token_987654321';

      // Save gatewayToken with accidental "Bearer " prefix -> stripped cleanly, write-only masked in admin view
      updateAdminProviderConfig('gemini', {
        enabled: true,
        apiBaseUrl: mockBaseUrl,
        apiKey: secretApiKey,
        gatewayToken: `Bearer ${secretGwToken}`,
        defaultModel: 'gemini-4-neon',
      });

      const adminView = listAdminProviderConfigs().find((p) => p.id === 'gemini')!;
      assert.equal(adminView.hasGatewayToken, true);
      assert.ok(adminView.gatewayTokenMasked && !adminView.gatewayTokenMasked.includes(secretGwToken));
      assert.equal('gatewayToken' in (adminView as unknown as Record<string, unknown>), false);

      // Blank update must preserve existing gatewayToken
      updateAdminProviderConfig('gemini', { notes: 'updated notes' });
      const runtime = resolveProviderRuntime({ providerId: 'gemini' });
      assert.equal(runtime.gatewayToken, secretGwToken);
      assert.equal(geminiProviderAdapter.isReasoningModel('gemini-4-neon'), true);

      // Verify listModels filters out tts/image/robotics/transcribe/live/nano-banana and forwards cf-aig-authorization
      const models = await geminiProviderAdapter.listModels(runtime.apiBaseUrl, runtime.apiKey, runtime.gatewayToken);
      assert.deepEqual(models, ['gemini-3.5-flash', 'gemini-4-neon']);

      // Even if caller passes tiny maxTokens=128 on a reasoning model, Gemini adapter bumps maxOutputTokens >= 2048
      const chatRes = await geminiProviderAdapter.chat({
        runtime,
        messages: [{ role: 'user', content: 'hi' }],
        maxTokens: 128,
      });
      assert.equal(chatRes.content, '连接成功');

      assert.equal(seenHeaders.length, 2);
      for (const h of seenHeaders) {
        assert.equal(h.googKey, secretApiKey);
        assert.equal(h.cfAuth, `Bearer ${secretGwToken}`);
      }
      assert.ok((seenHeaders[1].maxOutputTokens || 0) >= 2048);

      // Verify error sanitization redacts AQ. key and gatewayToken
      const redacted = sanitizeProviderError(
        `Upstream failed with ${secretApiKey} and ${secretGwToken}`,
        secretApiKey,
        [secretGwToken]
      );
      assert.ok(!redacted.includes(secretApiKey));
      assert.ok(!redacted.includes(secretGwToken));

      // Clear gatewayToken explicitly
      updateAdminProviderConfig('gemini', { clearGatewayToken: true, enabled: false, clearApiKey: true });
      const clearedView = listAdminProviderConfigs().find((p) => p.id === 'gemini')!;
      assert.equal(clearedView.hasGatewayToken, false);
      assert.equal(clearedView.gatewayTokenMasked, '');
    } finally {
      await new Promise<void>((resolve) => mockGw.close(() => resolve()));
    }
  });
});
