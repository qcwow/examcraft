import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import express from 'express';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-shared-ai-bank-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminSharedBank123!';

const { db, nowIso, uid } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const coursesRoutes = (await import('../routes/courses.ts')).default;
const { questionRoutes } = await import('../modules/question/index.ts');
const { examRoutes } = await import('../modules/exam/index.ts');
const { runAiQuestionQualityGate, computeQuestionFingerprint } = await import('../services/questionQuality.ts');
const { computeStemHash } = await import('../services/bankHealth.ts');

let server: http.Server;
let baseUrl = '';
let adminToken = '';
let studentAToken = '';
let studentBToken = '';
let studentCToken = '';
let studentAId = '';
let studentBId = '';
let studentCId = '';
let courseAId = '';
let courseOtherSchoolId = '';
let chapterInScopeId = '';
let chapterExcludedId = '';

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

function seedQuestion(opts: {
  courseId: string;
  chapterId?: string | null;
  type?: string;
  stem: string;
  options?: string[];
  answer: string;
  source?: string;
  isAiGenerated?: boolean;
  verifiedStatus?: string;
  qualityStatus?: string;
  ownerUserId?: string | null;
  visibility?: string;
  isSharedCandidate?: number;
  generationScope?: string;
}) {
  const id = uid();
  const options = opts.options || ['A. 选项一', 'B. 选项二', 'C. 选项三', 'D. 选项四'];
  const now = nowIso();
  db.prepare(`
    INSERT INTO questions (
      id, course_id, chapter_id, source, type, difficulty, stem, options_json,
      answer, rubric_json, explanation, knowledge_points_json, tags_json,
      verified_status, quality_status, verify_note, scope_status,
      is_ai_generated, is_shared_candidate, generation_scope,
      stem_hash, normalized_fingerprint, owner_user_id, creator_user_id,
      visibility, generation_model, created_at
    ) VALUES (?, ?, ?, ?, ?, 'medium', ?, ?, ?, '[]', '标准解析内容', '["TCP拥塞控制"]', '[]', ?, ?, '', 'in_scope', ?, ?, ?, ?, ?, ?, ?, ?, 'deepseek-chat', ?)
  `).run(
    id,
    opts.courseId,
    opts.chapterId ?? null,
    opts.source || 'generated',
    opts.type || 'single_choice',
    opts.stem,
    JSON.stringify(options),
    opts.answer,
    opts.verifiedStatus || 'unverified',
    opts.qualityStatus || 'unverified',
    opts.isAiGenerated ? 1 : 0,
    opts.isSharedCandidate ?? (opts.ownerUserId ? 0 : 1),
    opts.generationScope || (opts.ownerUserId ? 'private_custom' : 'course_shared'),
    computeStemHash(opts.stem),
    computeQuestionFingerprint(opts.stem, options),
    opts.ownerUserId ?? null,
    opts.ownerUserId ?? studentAId,
    opts.visibility || (opts.ownerUserId ? 'private' : 'public'),
    now
  );
  return id;
}

before(async () => {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/courses', coursesRoutes);
  app.use('/api/questions', questionRoutes);
  app.use('/api/exams', examRoutes);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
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

  const adminLogin = await apiReq('POST', '/api/auth/login', {
    body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
  });
  assert.equal(adminLogin.status, 200);
  adminToken = String(adminLogin.json.token);

  const uA = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'bank_stu_a', displayName: '同校学生A', password: 'PasswordA1!', role: 'student', school: '复旦大学' },
  });
  const uB = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'bank_stu_b', displayName: '同校学生B', password: 'PasswordB1!', role: 'student', school: '复旦大学' },
  });
  const uC = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'bank_stu_c', displayName: '外校学生C', password: 'PasswordC1!', role: 'student', school: '浙江大学' },
  });
  studentAId = String(uA.json.id);
  studentBId = String(uB.json.id);
  studentCId = String(uC.json.id);

  studentAToken = String((await apiReq('POST', '/api/auth/login', { body: { username: 'bank_stu_a', password: 'PasswordA1!' } })).json.token);
  studentBToken = String((await apiReq('POST', '/api/auth/login', { body: { username: 'bank_stu_b', password: 'PasswordB1!' } })).json.token);
  studentCToken = String((await apiReq('POST', '/api/auth/login', { body: { username: 'bank_stu_c', password: 'PasswordC1!' } })).json.token);

  // Create a public course with a compact 3-question blueprint for fast deterministic mock exams
  const cRes = await apiReq('POST', '/api/courses', {
    token: adminToken,
    body: {
      name: '计算机网络（共享题库测试）',
      school: '复旦大学',
      visibility: 'public',
      examBlueprint: {
        durationMinutes: 60,
        sections: [{ type: 'single_choice', label: '单选题', count: 3, scorePerQuestion: 10 }],
      },
    },
  });
  assert.equal(cRes.status, 201);
  courseAId = String(cRes.json.id);

  // Create a school-scoped course for Zhejiang University (isolated from Fudan students)
  const cOther = await apiReq('POST', '/api/courses', {
    token: adminToken,
    body: {
      name: '计算机网络（浙大校级版）',
      school: '浙江大学',
      visibility: 'school',
      examBlueprint: {
        durationMinutes: 60,
        sections: [{ type: 'single_choice', label: '单选题', count: 2, scorePerQuestion: 10 }],
      },
    },
  });
  assert.equal(cOther.status, 201);
  courseOtherSchoolId = String(cOther.json.id);

  // Seed chapters (one in scope, one excluded)
  chapterInScopeId = uid();
  chapterExcludedId = uid();
  const now = nowIso();
  db.prepare(`INSERT INTO chapters (id, course_id, idx, title, content, updated_at) VALUES (?, ?, 1, '第1章 TCP/IP核心', 'TCP拥塞控制与子网划分章节正文', ?)`).run(
    chapterInScopeId,
    courseAId,
    now
  );
  db.prepare(`INSERT INTO chapters (id, course_id, idx, title, content, scope_status, updated_at) VALUES (?, ?, 9, '第9章 超纲扩展章节', '超纲扩展章节内容', 'excluded', ?)`).run(
    chapterExcludedId,
    courseAId,
    now
  );
  db.prepare(`
    INSERT INTO exam_scope_rules (id, course_id, target_type, target_id, target_label, scope_status, source_priority, updated_at)
    VALUES (?, ?, 'chapter', ?, '第9章 超纲扩展章节', 'excluded', 1, ?)
  `).run(uid(), courseAId, chapterExcludedId, now);

  // Enroll Student A & Student B in Course A
  await apiReq('POST', `/api/courses/${courseAId}/shelf/join`, { token: studentAToken });
  await apiReq('POST', `/api/courses/${courseAId}/shelf/join`, { token: studentBToken });
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('Shared AI Question Bank, Quality Gate, Feedback & Shared Mock Exam Paper Library', () => {
  let verifiedPastQId = '';
  let aiSharedQId = '';
  let aiUnverifiedQ2Id = '';
  let studentAPrivateQId = '';
  let publishedTemplateId = '';

  test('1. Quality gate rejects incomplete items, dedupes exact & near-duplicate items, and flags excluded chapter out_of_scope', () => {
    const rejected = runAiQuestionQualityGate({
      courseId: courseAId,
      type: 'single_choice',
      stem: '短',
      options: ['A. 1'],
      answer: '',
      userId: studentAId,
      targetShared: true,
    });
    assert.equal(rejected.action, 'reject');

    verifiedPastQId = seedQuestion({
      courseId: courseAId,
      chapterId: chapterInScopeId,
      stem: '在 TCP 拥塞控制中，慢开始阶段每经过一个 RTT，拥塞窗口 cwnd 的变化规律是？',
      options: ['A. 线性加1', 'B. 指数翻倍', 'C. 减半', 'D. 保持不变'],
      answer: 'B',
      source: 'extracted_past_exam',
      isAiGenerated: false,
      verifiedStatus: 'human_verified',
      qualityStatus: 'human_verified',
      ownerUserId: null,
      visibility: 'public',
    });

    // Exact stem + options duplicate should reuse existing question
    const exactDup = runAiQuestionQualityGate({
      courseId: courseAId,
      chapterId: chapterInScopeId,
      type: 'single_choice',
      stem: '在 TCP 拥塞控制中，慢开始阶段每经过一个 RTT，拥塞窗口 cwnd 的变化规律是？',
      options: ['A. 线性加1', 'B. 指数翻倍', 'C. 减半', 'D. 保持不变'],
      answer: 'B',
      userId: studentAId,
      targetShared: true,
    });
    assert.equal(exactDup.action, 'reuse_existing');
    assert.equal(exactDup.existingQuestionId, verifiedPastQId);

    // Near-duplicate (>= 0.88 similarity) should also reuse existing question
    const nearDup = runAiQuestionQualityGate({
      courseId: courseAId,
      chapterId: chapterInScopeId,
      type: 'single_choice',
      stem: '在TCP拥塞控制中，慢开始阶段每经过一个RTT，拥塞窗口cwnd的变化规律是什么？',
      options: ['A. 线性加1', 'B. 指数翻倍', 'C. 减半', 'D. 保持不变'],
      answer: 'B',
      userId: studentBId,
      targetShared: true,
    });
    assert.equal(nearDup.action, 'reuse_existing');
    assert.equal(nearDup.existingQuestionId, verifiedPastQId);

    // Excluded chapter check -> out_of_scope
    const outScope = runAiQuestionQualityGate({
      courseId: courseAId,
      chapterId: chapterExcludedId,
      type: 'single_choice',
      stem: '以下哪项属于超纲扩展协议中的特殊多媒体帧头定义？',
      options: ['A. 甲', 'B. 乙', 'C. 丙', 'D. 丁'],
      answer: 'A',
      userId: studentAId,
      targetShared: true,
    });
    assert.equal(outScope.action, 'accept');
    assert.equal(outScope.scopeStatus, 'out_of_scope');
  });

  test('2. Historical private questions remain strictly private; shared AI candidate questions are scoped to course members only', async () => {
    // Seed 2 shared AI candidate questions + 1 historical private question for Student A
    aiSharedQId = seedQuestion({
      courseId: courseAId,
      chapterId: chapterInScopeId,
      stem: '下列关于 CIDR 最长前缀匹配转发原则的说法中，正确的是？',
      options: ['A. 优先匹配掩码最短路由', 'B. 优先匹配掩码最长路由', 'C. 随机选择默认路由', 'D. 仅匹配主机号'],
      answer: 'B',
      source: 'generated',
      isAiGenerated: true,
      verifiedStatus: 'unverified',
      qualityStatus: 'unverified',
      ownerUserId: null,
      visibility: 'public',
      isSharedCandidate: 1,
      generationScope: 'course_shared',
    });

    aiUnverifiedQ2Id = seedQuestion({
      courseId: courseAId,
      chapterId: chapterInScopeId,
      stem: 'CRC 循环冗余校验中，生成多项式 G(x) = x^3 + x + 1 对应的二进制除数为？',
      options: ['A. 1011', 'B. 1101', 'C. 1001', 'D. 1110'],
      answer: 'A',
      source: 'generated',
      isAiGenerated: true,
      verifiedStatus: 'unverified',
      qualityStatus: 'unverified',
      ownerUserId: null,
      visibility: 'public',
      isSharedCandidate: 1,
      generationScope: 'course_shared',
    });

    studentAPrivateQId = seedQuestion({
      courseId: courseAId,
      chapterId: chapterInScopeId,
      stem: '【学生A私人弱点定制题】子网掩码 255.255.255.192 最多可提供多少个可用主机地址？',
      options: ['A. 62', 'B. 64', 'C. 30', 'D. 126'],
      answer: 'A',
      source: 'generated',
      isAiGenerated: true,
      verifiedStatus: 'unverified',
      qualityStatus: 'unverified',
      ownerUserId: studentAId,
      visibility: 'private',
      isSharedCandidate: 0,
      generationScope: 'private_custom',
    });

    // Student A sees all 4 questions (3 shared + 1 own private)
    const listA = await apiReq('GET', `/api/questions/course/${courseAId}`, { token: studentAToken });
    assert.equal(listA.status, 200);
    const idsA = (listA.json as unknown as Array<{ id: string }>).map((q) => q.id);
    assert.ok(idsA.includes(verifiedPastQId));
    assert.ok(idsA.includes(aiSharedQId));
    assert.ok(idsA.includes(studentAPrivateQId));

    // Student B sees the 3 shared questions (including shared AI candidates) but NEVER Student A's private question
    const listB = await apiReq('GET', `/api/questions/course/${courseAId}`, { token: studentBToken });
    assert.equal(listB.status, 200);
    const idsB = (listB.json as unknown as Array<{ id: string }>).map((q) => q.id);
    assert.ok(idsB.includes(verifiedPastQId));
    assert.ok(idsB.includes(aiSharedQId));
    assert.ok(!idsB.includes(studentAPrivateQId), 'Historical/private question must NEVER leak to Student B');

    // includeUnverified=0 filters out unverified AI candidate questions
    const verifiedOnly = await apiReq('GET', `/api/questions/course/${courseAId}?includeUnverified=0`, { token: studentBToken });
    assert.equal(verifiedOnly.status, 200);
    const verifiedIds = (verifiedOnly.json as unknown as Array<{ id: string }>).map((q) => q.id);
    assert.ok(verifiedIds.includes(verifiedPastQId));
    assert.ok(!verifiedIds.includes(aiSharedQId), 'Unverified questions should be excluded when includeUnverified=0');

    // Student C (Zhejiang Univ) cannot access school-restricted Zhejiang course from Fudan Student A
    const schoolAccessDenied = await apiReq('GET', `/api/questions/course/${courseOtherSchoolId}`, { token: studentAToken });
    assert.equal(schoolAccessDenied.status, 403);
    const schoolAccessOk = await apiReq('GET', `/api/questions/course/${courseOtherSchoolId}`, { token: studentCToken });
    assert.equal(schoolAccessOk.status, 200);
  });

  test('3. User error feedback marks question disputed; admin can correct or disable it cleanly', async () => {
    // Student B reports error on aiUnverifiedQ2Id
    const fbRes = await apiReq('POST', `/api/questions/${aiUnverifiedQ2Id}/feedback`, {
      token: studentBToken,
      body: {
        issueType: 'wrong_answer',
        description: '多项式系数对应顺序写反了，请核对答案',
        suggestedAnswer: 'A',
      },
    });
    assert.equal(fbRes.status, 201);
    const feedbackId = String(fbRes.json.id);

    // Non-admin cannot view admin feedback queue
    const studentQueue = await apiReq('GET', '/api/questions/admin/feedbacks', { token: studentBToken });
    assert.equal(studentQueue.status, 403);

    // Admin sees feedback & disputed status
    const adminQueue = await apiReq('GET', '/api/questions/admin/feedbacks?status=open', { token: adminToken });
    assert.equal(adminQueue.status, 200);
    const fbList = adminQueue.json as unknown as Array<{ id: string; qualityStatus: string; questionId: string }>;
    const found = fbList.find((f) => f.id === feedbackId);
    assert.ok(found);
    assert.equal(found.qualityStatus, 'disputed');

    // Admin corrects the question -> transitions to 'corrected'
    const resolveRes = await apiReq('POST', `/api/questions/admin/feedbacks/${feedbackId}/resolve`, {
      token: adminToken,
      body: {
        action: 'correct',
        answer: 'A',
        explanation: 'x^3 + 0*x^2 + x + 1 对应二进制系数 1011，选 A。',
        adminNote: '已核对教材并补充推导',
      },
    });
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.json.qualityStatus, 'corrected');

    // Test disabling a noisy question -> immediately excluded from practice queries
    const badQId = seedQuestion({
      courseId: courseAId,
      chapterId: chapterInScopeId,
      stem: '这是一道将被管理员停用的低质量题目？',
      answer: 'C',
      isAiGenerated: true,
      ownerUserId: null,
      visibility: 'public',
    });
    const disableRes = await apiReq('PATCH', `/api/questions/${badQId}/quality-status`, {
      token: adminToken,
      body: { qualityStatus: 'disabled', verifyNote: '题干表述错误停用' },
    });
    assert.equal(disableRes.status, 200);
    assert.equal(disableRes.json.qualityStatus, 'disabled');

    const afterDisable = await apiReq('GET', `/api/questions/course/${courseAId}`, { token: studentBToken });
    const activeIds = (afterDisable.json as unknown as Array<{ id: string }>).map((q) => q.id);
    assert.ok(!activeIds.includes(badQId), 'Disabled question must never appear in practice list');
  });

  test('4. Pure-public shared assembly deterministically prioritizes public bank, publishes clean template & isolates instances', async () => {
    // Student A has 3 shareable public questions + 1 own private question.
    // With sharePolicy='course_shared', assembly MUST deterministically select the 3 public questions (0 private, 0 AI tokens).
    const mockA = await apiReq('POST', `/api/exams/course/${courseAId}/generate-mock`, {
      token: studentAToken,
      body: {
        title: '计网共享模拟卷一',
        sourceMode: 'hybrid',
        sharePolicy: 'course_shared',
        timingMode: 'timed',
      },
    });
    assert.equal(mockA.status, 201);
    const examAId = String(mockA.json.id);
    assert.equal(mockA.json.reusedQuestionCount, 3);
    assert.equal(mockA.json.generatedQuestionCount, 0);
    assert.equal(mockA.json.generationTokens, 0);

    // Fetch Student A's in_progress exam: answers MUST be hidden while in_progress, and private question must NOT be picked!
    const detailAInProgress = await apiReq('GET', `/api/exams/${examAId}`, { token: studentAToken });
    assert.equal(detailAInProgress.status, 200);
    const itemsA = detailAInProgress.json.items as Array<{ id: string; questionId: string; question: { answer?: string; explanation?: string } }>;
    assert.equal(itemsA.length, 3);
    for (const it of itemsA) {
      assert.notEqual(it.questionId, studentAPrivateQId, 'Default shared assembly must prioritize shareable public questions over private questions');
      assert.equal(it.question.answer, undefined, 'Formal in_progress mock exam must NOT expose answers');
    }

    // Publish preflight confirms all 3 questions are directly shareable public questions
    const pfA = await apiReq('GET', `/api/exams/${examAId}/publish-preflight`, { token: studentAToken });
    assert.equal(pfA.status, 200);
    assert.equal(pfA.json.canPublishDirectly, true);
    assert.equal(pfA.json.privateQuestionCount, 0);
    assert.equal(pfA.json.publicQuestionCount, 3);

    // Student A submits answers and gets graded
    const submitA = await apiReq('POST', `/api/exams/${examAId}/submit`, {
      token: studentAToken,
      body: {
        draftVersion: Number(detailAInProgress.json.draftVersion ?? 0),
        items: itemsA.map((it) => ({ id: it.id, userAnswer: 'B' })),
      },
    });
    assert.equal(submitA.status, 200);

    // Student A publishes this pure-public exam to the course Shared Paper Library
    const pubRes = await apiReq('POST', `/api/exams/${examAId}/publish-template`, {
      token: studentAToken,
      body: { title: '计网高频共享真模拟卷（模板）', difficultyLabel: 'medium' },
    });
    assert.equal(pubRes.status, 201);
    assert.equal(pubRes.json.published, true);
    publishedTemplateId = String(pubRes.json.templateId);
    assert.equal(pubRes.json.questionCount, 3);
    assert.equal(pubRes.json.totalScore, 30);

    // Student B lists course templates & sees the published template
    const tplListB = await apiReq('GET', `/api/exams/course/${courseAId}/templates`, { token: studentBToken });
    assert.equal(tplListB.status, 200);
    const templates = tplListB.json as unknown as Array<{ id: string; title: string; usageCount: number; myAttemptCount: number }>;
    const tpl = templates.find((t) => t.id === publishedTemplateId);
    assert.ok(tpl);
    assert.equal(tpl.myAttemptCount, 0);

    // Record Student B's AI usage count before starting from template
    const usageBefore = Number(
      (db.prepare('SELECT COUNT(*) as c FROM ai_usage_logs WHERE user_id = ?').get(studentBId) as { c: number }).c
    );

    // Student B starts an independent isolated exam instance from the shared template
    const startB = await apiReq('POST', `/api/exams/templates/${publishedTemplateId}/start`, {
      token: studentBToken,
      body: { timingMode: 'timed' },
    });
    assert.equal(startB.status, 201);
    const examBId = String(startB.json.id);
    assert.equal(startB.json.templateId, publishedTemplateId);
    assert.equal(startB.json.reusedQuestionCount, 3);
    assert.equal(startB.json.generatedQuestionCount, 0);
    assert.equal(startB.json.generationTokens, 0);

    // Verify 0 AI usage logs billed to Student B for reusing the shared template!
    const usageAfter = Number(
      (db.prepare('SELECT COUNT(*) as c FROM ai_usage_logs WHERE user_id = ?').get(studentBId) as { c: number }).c
    );
    assert.equal(usageAfter, usageBefore, 'Starting from shared exam template must incur ZERO AI generation tokens');

    // Verify Student B's exam has zero personal answers from Student A AND answers are hidden while in_progress
    const detailB = await apiReq('GET', `/api/exams/${examBId}`, { token: studentBToken });
    assert.equal(detailB.status, 200);
    const itemsB = detailB.json.items as Array<{ userAnswer: string; question: { answer?: string } }>;
    assert.equal(itemsB.length, 3);
    for (const it of itemsB) {
      assert.equal(it.userAnswer, '', 'Shared template must NEVER leak publisher answers');
      assert.equal(it.question.answer, undefined, 'Formal exam started from shared template must hide answers while in_progress');
    }

    // Student B cannot read Student A's personal exam
    const crossRead = await apiReq('GET', `/api/exams/${examAId}`, { token: studentBToken });
    assert.equal(crossRead.status, 403);
  });

  test('5. Course Library returns all 8 resource & personal progress metrics strictly separated per user (deterministic)', async () => {
    const libA = await apiReq('GET', '/api/courses/library', { token: studentAToken });
    const libB = await apiReq('GET', '/api/courses/library', { token: studentBToken });
    assert.equal(libA.status, 200);
    assert.equal(libB.status, 200);

    const coursesA = libA.json.courses as Array<{ id: string; stats: Record<string, number> }>;
    const coursesB = libB.json.courses as Array<{ id: string; stats: Record<string, number> }>;
    const cA = coursesA.find((c) => c.id === courseAId);
    const cB = coursesB.find((c) => c.id === courseAId);
    assert.ok(cA && cB);

    // Public resource counts are identical for both users (strictly 3 — Student A's private question NEVER leaked!)
    assert.equal(cA.stats.publicQuestionCount, 3);
    assert.equal(cB.stats.publicQuestionCount, 3);
    assert.equal(cA.stats.pastExamQuestionCount, 1);
    assert.equal(cA.stats.aiQuestionCount, 2);
    assert.equal(cA.stats.humanVerifiedQuestionCount, 2); // 1 human_verified + 1 corrected
    assert.equal(cA.stats.unverifiedQuestionCount, 1); // 1 unverified remaining
    assert.equal(cA.stats.templateCount, 1); // published template!

    // Personal practiced vs unpracticed counts are strictly separated per user!
    assert.equal(cA.stats.personalPracticedCount, 3);
    assert.equal(cB.stats.personalPracticedCount, 0);
    assert.equal(cB.stats.personalUnpracticedCount, 3);
    assert.ok(cA.stats.personalPracticedCount > cB.stats.personalPracticedCount);
  });

  test('6. Exam containing private question NEVER auto-promotes to public bank; supports public replacement and explicit student auth + super-admin review', async () => {
    // Deterministically create a 2-question personal exam for Student A containing 1 public question + 1 private question,
    // plus personal answer, answer photo, private note, grading feedback, and private AI conversation on the private question.
    const privExamId = uid();
    const privItemPublicId = uid();
    const privItemPrivateId = uid();
    const now = nowIso();
    db.prepare(`
      INSERT INTO exams (
        id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score,
        status, ai_summary_markdown, started_at, submitted_at, timing_mode, draft_version
      ) VALUES (?, ?, ?, '含私人题模拟卷', 'mock_exam', '{}', 60, 20, 10, 'graded', '个人诊断总结', ?, ?, 'timed', 1)
    `).run(privExamId, studentAId, courseAId, now, now);

    db.prepare(`
      INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score, ai_feedback_markdown, user_image_data, grading_status)
      VALUES (?, ?, ?, 0, 10, 'B', 1, 10, '正确', '', 'graded'),
             (?, ?, ?, 1, 10, '学生A私人手写答案', 0, 0, '学生A专属批改评语', 'data:image/png;base64,PRIVATE_PHOTO_DATA', 'graded')
    `).run(privItemPublicId, privExamId, verifiedPastQId, privItemPrivateId, privExamId, studentAPrivateQId);

    db.prepare(`
      INSERT INTO user_notes_bookmarks (id, user_id, course_id, target_type, target_id, is_bookmarked, note_markdown, updated_at)
      VALUES (?, ?, ?, 'question', ?, 1, 'STUDENT_A_SECRET_NOTE', ?)
    `).run(uid(), studentAId, courseAId, studentAPrivateQId, now);

    db.prepare(`
      INSERT INTO question_ai_conversations (id, user_id, course_id, question_id, title, mode, summary_memory, compressed_until_seq, message_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, '学生A私人追问', 'detailed', '', 0, 1, ?, ?)
    `).run(uid(), studentAId, courseAId, studentAPrivateQId, now, now);

    const countPublicBefore = () =>
      Number(
        (
          db
            .prepare("SELECT COUNT(*) AS c FROM questions WHERE course_id = ? AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public' AND COALESCE(quality_status, 'unverified') != 'disabled'")
            .get(courseAId) as { c: number }
        ).c
      );
    assert.equal(countPublicBefore(), 3);

    // 1) Preflight reports 1 unauthorized private question + replacement feasibility (2 unused public single_choice questions exist!)
    const pf = await apiReq('GET', `/api/exams/${privExamId}/publish-preflight`, { token: studentAToken });
    assert.equal(pf.status, 200);
    assert.equal(pf.json.canPublishDirectly, false);
    assert.equal(pf.json.privateQuestionCount, 1);
    assert.equal(pf.json.unauthorizedPrivateCount, 1);
    assert.equal(pf.json.canReplaceAllWithPublic, true);

    // 2) Default publish MUST BE REJECTED (409 PRIVATE_QUESTIONS_IN_EXAM) and public bank stays strictly 3!
    const blockedPub = await apiReq('POST', `/api/exams/${privExamId}/publish-template`, {
      token: studentAToken,
      body: { title: '试图直接发布含私人题卷' },
    });
    assert.equal(blockedPub.status, 409);
    assert.equal(blockedPub.json.code, 'PRIVATE_QUESTIONS_IN_EXAM');
    assert.equal(countPublicBefore(), 3, 'Unauthorized publish attempt MUST NOT increase public question count');

    // 3) Option A: Replace private question with same-type public question -> publishes cleanly without touching original exam or public bank count!
    const replacedPub = await apiReq('POST', `/api/exams/${privExamId}/publish-template`, {
      token: studentAToken,
      body: { title: '公共题替换版共享卷', privateQuestionAction: 'replace_with_public' },
    });
    assert.equal(replacedPub.status, 201);
    assert.equal(replacedPub.json.published, true);
    assert.equal(replacedPub.json.replacedPrivateCount, 1);
    assert.equal(countPublicBefore(), 3, 'Replacing private question with public question MUST keep public bank count at 3');

    // Verify original exam & Student A's personal history/score/private question remain 100% intact!
    const origExamAfterReplace = await apiReq('GET', `/api/exams/${privExamId}`, { token: studentAToken });
    assert.equal(origExamAfterReplace.status, 200);
    assert.equal(Number(origExamAfterReplace.json.earnedScore), 10);
    const origItemsAfter = origExamAfterReplace.json.items as Array<{ questionId: string; userAnswer: string }>;
    assert.equal(origItemsAfter[1].questionId, studentAPrivateQId, 'Original personal exam MUST keep original private question');
    assert.equal(origItemsAfter[1].userAnswer, '学生A私人手写答案');

    // 4) Option B: Submit private question for super-admin review requires strict boolean authorizePrivateShare === true
    const noAuthSubmit = await apiReq('POST', `/api/exams/${privExamId}/publish-template`, {
      token: studentAToken,
      body: { title: '待审核共享卷', privateQuestionAction: 'submit_for_review', authorizePrivateShare: 'true' },
    });
    assert.equal(noAuthSubmit.status, 400);
    assert.equal(noAuthSubmit.json.code, 'AUTHORIZATION_REQUIRED');
    assert.equal(countPublicBefore(), 3);

    // With explicit authorizePrivateShare: true -> returns 202 awaitingAdminReview: true; private question STILL NOT public!
    const pendingSubmit = await apiReq('POST', `/api/exams/${privExamId}/publish-template`, {
      token: studentAToken,
      body: { title: '授权审核共享卷', privateQuestionAction: 'submit_for_review', authorizePrivateShare: true },
    });
    assert.equal(pendingSubmit.status, 202);
    assert.equal(pendingSubmit.json.published, false);
    assert.equal(pendingSubmit.json.awaitingAdminReview, true);
    assert.equal(countPublicBefore(), 3, 'Before super-admin approval, public question count MUST remain 3');

    // Student B STILL cannot see Student A's private question before super-admin approval!
    const listBBeforeApprove = await apiReq('GET', `/api/questions/course/${courseAId}`, { token: studentBToken });
    const idsBBefore = (listBBeforeApprove.json as unknown as Array<{ id: string }>).map((q) => q.id);
    assert.equal(idsBBefore.includes(studentAPrivateQId), false);
    assert.equal(idsBBefore.length, 3);

    // 5) Super-admin approves the private question share request -> creates a CLEAN public copy (public count becomes 4)
    const approveRes = await apiReq('POST', `/api/questions/${studentAPrivateQId}/share-review`, {
      token: adminToken,
      body: { decision: 'approve', note: '超管审核通过' },
    });
    assert.equal(approveRes.status, 200);
    const approvedPublicCopyId = String(approveRes.json.publicQuestionId);
    assert.ok(approvedPublicCopyId && approvedPublicCopyId !== studentAPrivateQId);
    assert.equal(countPublicBefore(), 4, 'Only after explicit student auth + super-admin approval does public bank increase to 4');

    // Verify clean public copy has ZERO personal attempts, photos, private notes, grading feedback, or AI chats!
    const leakedAttempts = Number((db.prepare('SELECT COUNT(*) AS c FROM question_attempts WHERE question_id = ?').get(approvedPublicCopyId) as { c: number }).c);
    const leakedNotes = Number((db.prepare('SELECT COUNT(*) AS c FROM user_notes_bookmarks WHERE target_id = ?').get(approvedPublicCopyId) as { c: number }).c);
    const leakedChats = Number((db.prepare('SELECT COUNT(*) AS c FROM question_ai_conversations WHERE question_id = ?').get(approvedPublicCopyId) as { c: number }).c);
    assert.equal(leakedAttempts, 0);
    assert.equal(leakedNotes, 0);
    assert.equal(leakedChats, 0);

    // Now publishing the exam template succeeds directly (201) using the approved clean public copy!
    const pubAfterApprove = await apiReq('POST', `/api/exams/${privExamId}/publish-template`, {
      token: studentAToken,
      body: { title: '超管审核后共享卷' },
    });
    assert.equal(pubAfterApprove.status, 201);
    assert.equal(pubAfterApprove.json.published, true);
    const approvedTplId = String(pubAfterApprove.json.templateId);

    // Student B starts an independent exam from the approved template -> zero personal answers/photos/feedback leaked,
    // and Student A's original private question & personal progress remain unaffected!
    const startBAfter = await apiReq('POST', `/api/exams/templates/${approvedTplId}/start`, {
      token: studentBToken,
      body: { timingMode: 'timed' },
    });
    assert.equal(startBAfter.status, 201);
    const detailBAfter = await apiReq('GET', `/api/exams/${startBAfter.json.id}`, { token: studentBToken });
    const itemsBAfter = detailBAfter.json.items as Array<{
      questionId: string;
      userAnswer: string;
      userImageData: string;
      aiFeedbackMarkdown: string;
    }>;
    assert.equal(itemsBAfter.length, 2);
    assert.equal(itemsBAfter[1].questionId, approvedPublicCopyId);
    assert.equal(itemsBAfter[1].userAnswer, '');
    assert.equal(itemsBAfter[1].userImageData, '');
    assert.equal(itemsBAfter[1].aiFeedbackMarkdown, '');

    // Original private question still belongs to Student A!
    const origPrivRow = db.prepare('SELECT owner_user_id, visibility, share_status FROM questions WHERE id = ?').get(studentAPrivateQId) as {
      owner_user_id: string;
      visibility: string;
      share_status: string;
    };
    assert.equal(origPrivRow.owner_user_id, studentAId);
    assert.equal(origPrivRow.visibility, 'private');
    assert.equal(origPrivRow.share_status, 'approved');
  });
});
