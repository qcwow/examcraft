import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import express from 'express';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-multischool-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminMultiSchool123!';

const { db, nowIso, uid, DEFAULT_BLUEPRINT } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const coursesRoutes = (await import('../routes/courses.ts')).default;
const materialsRoutes = (await import('../routes/materials.ts')).default;
const specialtiesRoutes = (await import('../routes/specialties.ts')).default;
const studyHubRoutes = (await import('../routes/studyHub.ts')).default;
const { questionRoutes } = await import('../modules/question/index.ts');
const { examRoutes } = await import('../modules/exam/index.ts');
const { aiAgentRoutes, runAgentTool } = await import('../modules/ai-agent/index.ts');
const { hydratePageContextForUser } = await import('../services/globalTutorStore.ts');
const { computeStemHash } = await import('../services/bankHealth.ts');
const { shiftShanghaiDate } = await import('../services/time.ts');

let server: http.Server;
let baseUrl = '';
let adminToken = '';
let studentAToken = '';
let studentBToken = '';
let studentCToken = '';
let studentAId = '';
let studentBId = '';
let studentCId = '';
let publicCourseId = '';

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
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/courses', coursesRoutes);
  app.use('/api/materials', materialsRoutes);
  app.use('/api/specialties', specialtiesRoutes);
  app.use('/api/questions', questionRoutes);
  app.use('/api/exams', examRoutes);
  app.use('/api/hub', studyHubRoutes);
  app.use('/api/ai-agent', aiAgentRoutes);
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

  // Create 3 students from 2 different schools
  const uA = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'stu_a', displayName: '甲校学生A', password: 'PasswordA1!', role: 'student', school: '甲大学', major: '计算机' },
  });
  const uB = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'stu_b', displayName: '乙校学生B', password: 'PasswordB1!', role: 'student', school: '乙大学', major: '软件工程' },
  });
  const uC = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'stu_c', displayName: '甲校学生C', password: 'PasswordC1!', role: 'student', school: '甲大学', major: '人工智能' },
  });
  studentAId = String(uA.json.id);
  studentBId = String(uB.json.id);
  studentCId = String(uC.json.id);

  studentAToken = String((await apiReq('POST', '/api/auth/login', { body: { username: 'stu_a', password: 'PasswordA1!' } })).json.token);
  studentBToken = String((await apiReq('POST', '/api/auth/login', { body: { username: 'stu_b', password: 'PasswordB1!' } })).json.token);
  studentCToken = String((await apiReq('POST', '/api/auth/login', { body: { username: 'stu_c', password: 'PasswordC1!' } })).json.token);

  // Seed a public course with chapters, KPs, and questions
  const cRes = await apiReq('POST', '/api/courses', {
    token: adminToken,
    body: {
      name: '计算机网络',
      school: '甲大学',
      major: '计算机',
      semester: '2026-2027-1',
      textbookName: '计算机网络（谢希仁）',
      textbookEdition: '第8版',
      visibility: 'public',
      examDate: '2027-01-06',
    },
  });
  assert.equal(cRes.status, 201);
  publicCourseId = String(cRes.json.id);
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('Multi-School Course Library, Personal Shelf & Question Bank Sharing', () => {
  test('1. Personal shelf isolation, custom exam dates on shared public course, and lossless remove/rejoin recovery', async () => {
    // Brand new student starts with empty strict shelf (ready for onboarding)
    const emptyShelfA = (await apiReq('GET', '/api/courses?shelfOnly=1', { token: studentAToken })).json as unknown as Array<{ id: string }>;
    assert.equal(emptyShelfA.length, 0);

    // Both A and B join the same public course
    assert.equal((await apiReq('POST', `/api/courses/${publicCourseId}/shelf/join`, { token: studentAToken })).status, 200);
    assert.equal((await apiReq('POST', `/api/courses/${publicCourseId}/shelf/join`, { token: studentBToken })).status, 200);

    // Set DIFFERENT personal exam dates and target scores on the same shared public course
    const patchA = await apiReq('PATCH', `/api/courses/${publicCourseId}/shelf`, {
      token: studentAToken,
      body: { customExamDate: '2027-01-05', targetScore: 95, priority: 1, isPinned: true },
    });
    const patchB = await apiReq('PATCH', `/api/courses/${publicCourseId}/shelf`, {
      token: studentBToken,
      body: { customExamDate: '2027-01-18', targetScore: 82, priority: 2 },
    });
    assert.equal(patchA.status, 200);
    assert.equal(patchB.status, 200);
    assert.equal(patchA.json.examDate, '2027-01-05');
    assert.equal(patchB.json.examDate, '2027-01-18');

    // Insert a public question and have Student A answer it (creating historical progress)
    const qId = uid();
    db.prepare(`
      INSERT INTO questions (id, course_id, source, type, difficulty, stem, options_json, answer, explanation, knowledge_points_json, tags_json, verified_status, scope_status, owner_user_id, visibility, created_at)
      VALUES (?, ?, 'textbook_bank', 'single_choice', 'medium', 'TCP 协议位于哪一层？', '["A. 物理层","B. 网络层","C. 运输层","D. 应用层"]', 'C', 'TCP 是运输层协议', '["TCP"]', '[]', 'human_verified', 'in_scope', NULL, 'public', ?)
    `).run(qId, publicCourseId, nowIso());

    const gradeA = await apiReq('POST', `/api/questions/${qId}/grade`, {
      token: studentAToken,
      body: { userAnswer: 'C', maxScore: 2, sourceMode: 'type_drill' },
    });
    assert.equal(gradeA.status, 200);
    assert.equal(gradeA.json.isCorrect, true);

    // Student A removes publicCourse from shelf -> does NOT affect Student B!
    const remA = await apiReq('DELETE', `/api/courses/${publicCourseId}/shelf`, { token: studentAToken });
    assert.equal(remA.status, 200);

    const shelfAfterRemA = (await apiReq('GET', '/api/courses?shelfOnly=1', { token: studentAToken })).json as unknown as Array<{ id: string }>;
    const shelfB = (await apiReq('GET', '/api/courses?shelfOnly=1', { token: studentBToken })).json as unknown as Array<{ id: string }>;
    assert.equal(shelfAfterRemA.length, 0);
    assert.equal(shelfB.length, 1);
    assert.equal(shelfB[0].id, publicCourseId);

    // Command Center & AI Tutor overview strictly reflect shelf (0 courses for A while removed, 1 for B)
    const ccA = await apiReq('GET', '/api/hub/command-center', { token: studentAToken });
    const ccB = await apiReq('GET', '/api/hub/command-center', { token: studentBToken });
    assert.equal((ccA.json.courses as unknown[]).length, 0);
    assert.equal((ccB.json.courses as unknown[]).length, 1);
    assert.equal((ccB.json.courses as Array<{ examDate: string }>)[0].examDate, '2027-01-18');

    // Re-join preserves 100% of Student A's historical attempt count and custom exam date!
    const rejoinA = await apiReq('POST', `/api/courses/${publicCourseId}/shelf/join`, { token: studentAToken });
    assert.equal(rejoinA.status, 200);
    assert.equal(rejoinA.json.examDate, '2027-01-05');
    const ccARejoined = await apiReq('GET', '/api/hub/command-center', { token: studentAToken });
    const cSummaryA = (ccARejoined.json.courses as Array<{ courseId: string; totalAttempts: number }>).find((c) => c.courseId === publicCourseId);
    assert.ok(cSummaryA && cSummaryA.totalAttempts >= 1, 'Historical attempts must be restored upon rejoining');
  });

  test('2. Two schools same-name courses, visibility boundaries (private/school/invite), and private material isolation', async () => {
    // Student B (乙大学) creates a same-name private course "计算机网络" with different textbook/syllabus
    const privCourseB = await apiReq('POST', '/api/courses', {
      token: studentBToken,
      body: {
        name: '计算机网络',
        school: '乙大学',
        major: '软件工程',
        textbookName: '自顶向下方法（Kurose）',
        textbookEdition: '第8版',
        visibility: 'private',
        examDate: '2027-01-20',
      },
    });
    assert.equal(privCourseB.status, 201);
    const privCourseBId = String(privCourseB.json.id);

    // Student B uploads material to their own private course
    const matB = await apiReq('POST', `/api/materials/course/${privCourseBId}/paste`, {
      token: studentBToken,
      body: { title: '乙校自顶向下重点', category: 'key_points', rawText: '乙校机密重点：HTTP/3 与 QUIC 协议。' },
    });
    assert.equal(matB.status, 201);

    // Student A CANNOT read Student B's private course, its materials, or search it via AI Agent tool!
    assert.equal((await apiReq('GET', `/api/courses/${privCourseBId}`, { token: studentAToken })).status, 403);
    assert.equal((await apiReq('GET', `/api/materials/course/${privCourseBId}`, { token: studentAToken })).status, 403);

    await assert.rejects(
      () =>
        runAgentTool({
          user: { id: studentAId, username: 'stu_a', displayName: '甲校学生A', role: 'student', school: '甲大学' },
          toolName: 'search_course_materials',
          args: { courseId: privCourseBId, query: 'QUIC' },
          confirmed: false,
        }),
      (err: unknown) => (err as { statusCode?: number; code?: string })?.statusCode === 403
    );

    // Student A uploads a PRIVATE material onto the shared public course -> Student B MUST NOT see it or get it in AI Tutor!
    const privMatOnPublic = await apiReq('POST', `/api/materials/course/${publicCourseId}/paste`, {
      token: studentAToken,
      body: { title: '学生A私人速记', category: 'key_points', rawText: 'SECRET_TOKEN_ALPHA_999 仅学生A可见的私人笔记' },
    });
    assert.equal(privMatOnPublic.status, 201);
    assert.equal(privMatOnPublic.json.visibility, 'private');
    const privMatId = String(privMatOnPublic.json.id);

    assert.equal((await apiReq('GET', `/api/materials/${privMatId}`, { token: studentBToken })).status, 403);
    const listMatForB = (await apiReq('GET', `/api/materials/course/${publicCourseId}`, { token: studentBToken })).json as unknown as Array<{ id: string }>;
    assert.equal(listMatForB.some((m) => m.id === privMatId), false);

    // AI tutor retrieval for B on publicCourse must NOT contain A's private material text
    const hydratedB = hydratePageContextForUser(
      { id: studentBId, username: 'stu_b', displayName: '乙校学生B', role: 'student', school: '乙大学' },
      { pageId: 'drill', pageTitle: '专项刷题', courseId: publicCourseId },
      'SECRET_TOKEN_ALPHA_999'
    );
    assert.equal(hydratedB.structuredSummary.includes('SECRET_TOKEN_ALPHA_999'), false);

    // School-only course: created by admin for 甲大学 -> accessible by A & C (甲大学), FORBIDDEN for B (乙大学)
    const schoolCourse = await apiReq('POST', '/api/courses', {
      token: adminToken,
      body: { name: '甲校专享编译原理', school: '甲大学', visibility: 'school' },
    });
    assert.equal(schoolCourse.status, 201);
    const schoolCourseId = String(schoolCourse.json.id);
    assert.equal((await apiReq('GET', `/api/courses/${schoolCourseId}`, { token: studentAToken })).status, 200);
    assert.equal((await apiReq('GET', `/api/courses/${schoolCourseId}`, { token: studentCToken })).status, 200);
    assert.equal((await apiReq('GET', `/api/courses/${schoolCourseId}`, { token: studentBToken })).status, 403);

    // Invite-only course: created by Student A -> B cannot access until joining with inviteCode!
    const inviteCourse = await apiReq('POST', '/api/courses', {
      token: studentAToken,
      body: { name: '数据结构冲刺小组', visibility: 'invite' },
    });
    assert.equal(inviteCourse.status, 201);
    const inviteCourseId = String(inviteCourse.json.id);
    const code = String(inviteCourse.json.inviteCode || '');
    assert.ok(code.length >= 6);
    assert.equal((await apiReq('GET', `/api/courses/${inviteCourseId}`, { token: studentBToken })).status, 403);

    const joined = await apiReq('POST', '/api/courses/join-by-invite', {
      token: studentBToken,
      body: { inviteCode: code },
    });
    assert.equal(joined.status, 200);
    assert.equal((await apiReq('GET', `/api/courses/${inviteCourseId}`, { token: studentBToken })).status, 200);
    // Ordinary joiner B still cannot modify A's invite course!
    assert.equal((await apiReq('PUT', `/api/courses/${inviteCourseId}`, { token: studentBToken, body: { name: '篡改' } })).status, 403);
  });

  test('3. Universal dynamic & custom specialties work for ANY new course (never empty!)', async () => {
    const newCourse = await apiReq('POST', '/api/courses', {
      token: studentAToken,
      body: { name: '量子力学导论', school: '甲大学', visibility: 'private' },
    });
    assert.equal(newCourse.status, 201);
    const cid = String(newCourse.json.id);

    const specRes = await apiReq('GET', `/api/specialties/course/${cid}`, { token: studentAToken });
    assert.equal(specRes.status, 200);
    const mods = specRes.json.modules as Array<{ id: string; title: string }>;
    assert.ok(mods.length >= 2, 'New generic course must dynamically generate non-empty specialty modules');

    // Creator adds a custom specialty module
    const customRes = await apiReq('POST', `/api/specialties/course/${cid}/custom`, {
      token: studentAToken,
      body: { title: '薛定谔方程专题', group: '核心计算', allowedTypes: ['calculation'], matchKeywords: ['薛定谔', '波函数'] },
    });
    assert.equal(customRes.status, 201);
    const specAfter = await apiReq('GET', `/api/specialties/course/${cid}`, { token: studentAToken });
    assert.ok((specAfter.json.modules as Array<{ title: string }>).some((m) => m.title === '薛定谔方程专题'));
  });

  test('4. Question Bank Center categories, mock-AI provenance, and zero-leak question sharing moderation', async () => {
    // Insert a private mock-exam AI supplement question owned by Student A + personal attempt + personal note
    const mockExamId = uid();
    const now = nowIso();
    db.prepare(`
      INSERT INTO exams (id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, status, started_at)
      VALUES (?, ?, ?, '学生A个人模拟卷', 'mock_exam', '{}', 120, 100, 'graded', ?)
    `).run(mockExamId, studentAId, publicCourseId, now);

    const privAiQId = uid();
    const stem = '计算题：主机发送 10MB 文件通过 100Mb/s 链路，求发送时延（唯一测试题2027）。';
    db.prepare(`
      INSERT INTO questions (
        id, course_id, source, type, difficulty, stem, options_json, answer, rubric_json, explanation,
        knowledge_points_json, tags_json, verified_status, scope_status, is_ai_generated, source_basis,
        stem_hash, owner_user_id, visibility, creator_user_id, generation_model, origin_exam_id, created_at
      )
      VALUES (?, ?, 'generated', 'calculation', 'medium', ?, '[]', '0.8s', '["公式","结果"]', 'L/R = 80Mb / 100Mb/s = 0.8s', '["发送时延"]', '["AI模拟卷"]', 'unverified', 'in_scope', 1, '模拟卷AI补题', ?, ?, 'private', ?, 'deepseek-chat', ?, ?)
    `).run(privAiQId, publicCourseId, stem, computeStemHash(stem), studentAId, studentAId, mockExamId, now);

    // Student A adds a private note & answers this private question
    await apiReq('POST', `/api/questions/${privAiQId}/grade`, {
      token: studentAToken,
      body: { userAnswer: '0.8s（学生A私人草稿）', maxScore: 10, sourceMode: 'type_drill' },
    });
    db.prepare(`
      INSERT INTO user_notes_bookmarks (id, user_id, course_id, target_type, target_id, is_bookmarked, note_markdown, updated_at)
      VALUES (?, ?, ?, 'question', ?, 1, 'STUDENT_A_PRIVATE_NOTE_DO_NOT_LEAK', ?)
    `).run(uid(), studentAId, publicCourseId, privAiQId, now);

    // Student A sees it under `my_mock_ai` in Question Bank Center; Student B does NOT see it!
    const bankA = await apiReq('GET', `/api/questions/bank?category=my_mock_ai&courseId=${publicCourseId}`, { token: studentAToken });
    assert.equal(bankA.status, 200);
    assert.ok((bankA.json.questions as Array<{ id: string }>).some((q) => q.id === privAiQId));

    const bankB = await apiReq('GET', `/api/questions/bank?category=all&courseId=${publicCourseId}`, { token: studentBToken });
    assert.equal((bankB.json.questions as Array<{ id: string }>).some((q) => q.id === privAiQId), false);

    // Student A requests sharing to public bank -> Admin approves!
    const shareReq = await apiReq('POST', `/api/questions/${privAiQId}/share-request`, { token: studentAToken });
    assert.equal(shareReq.status, 200);

    const overview = await apiReq('GET', '/api/courses/admin/overview', { token: adminToken });
    assert.equal(overview.status, 200);
    assert.ok((overview.json.pendingShareQuestions as Array<{ id: string }>).some((q) => q.id === privAiQId));

    const approve = await apiReq('POST', `/api/questions/${privAiQId}/share-review`, {
      token: adminToken,
      body: { decision: 'approve', note: '高质量好题通过' },
    });
    assert.equal(approve.status, 200);
    const publicQuestionId = String(approve.json.publicQuestionId);
    assert.ok(publicQuestionId && publicQuestionId !== privAiQId, 'Approval creates a clean public copy isolated from private attempts/notes');

    // Student B now sees the approved public question in `course_public`, with ZERO leaked private attempts/notes!
    const bankBAfter = await apiReq('GET', `/api/questions/bank?category=course_public&courseId=${publicCourseId}`, { token: studentBToken });
    const sharedQForB = (bankBAfter.json.questions as Array<{ id: string; stem: string; isBookmarked?: boolean }>).find(
      (q) => q.id === publicQuestionId
    );
    assert.ok(sharedQForB, 'Approved shared question must appear in course public bank for Student B');
    assert.equal(sharedQForB?.isBookmarked, false);
    const leakedAttempts = db.prepare('SELECT COUNT(*) AS c FROM question_attempts WHERE question_id = ?').get(publicQuestionId) as { c: number };
    const leakedNotes = db.prepare("SELECT COUNT(*) AS c FROM user_notes_bookmarks WHERE target_id = ?").get(publicQuestionId) as { c: number };
    assert.equal(leakedAttempts.c, 0);
    assert.equal(leakedNotes.c, 0);

    // Duplicate share attempt of identical stem is rejected cleanly
    const dupQId = uid();
    db.prepare(`
      INSERT INTO questions (id, course_id, source, type, difficulty, stem, options_json, answer, explanation, knowledge_points_json, tags_json, verified_status, scope_status, is_ai_generated, stem_hash, owner_user_id, visibility, creator_user_id, created_at)
      VALUES (?, ?, 'generated', 'calculation', 'medium', ?, '[]', '0.8s', 'dup', '[]', '[]', 'unverified', 'in_scope', 1, ?, ?, 'private', ?, ?)
    `).run(dupQId, publicCourseId, stem, computeStemHash(stem), studentBId, studentBId, now);
    const dupShare = await apiReq('POST', `/api/questions/${dupQId}/share-request`, { token: studentBToken });
    assert.equal(dupShare.status, 409);
  });

  test('5. Personal exam date, target score, priority & pin propagate consistently across Dashboard, Study Plan, Memorize, Sprint, AI Teacher & Agent Tools', async () => {
    const publicExamDate = shiftShanghaiDate(25);
    const examDateA = shiftShanghaiDate(2);
    const examDateB = shiftShanghaiDate(15);

    // Update shared public course default exam_date = +25d
    const updCourse = await apiReq('PUT', `/api/courses/${publicCourseId}`, {
      token: adminToken,
      body: { examDate: publicExamDate },
    });
    assert.equal(updCourse.status, 200);

    // Ensure A, B, C are all on the shared public course shelf
    await apiReq('POST', `/api/courses/${publicCourseId}/shelf/join`, { token: studentAToken });
    await apiReq('POST', `/api/courses/${publicCourseId}/shelf/join`, { token: studentBToken });
    await apiReq('POST', `/api/courses/${publicCourseId}/shelf/join`, { token: studentCToken });

    // User A sets personal exam date = +2d, targetScore = 96, priority = 1, pinned = true, custom scope
    const prefA = await apiReq('PATCH', `/api/courses/${publicCourseId}/shelf`, {
      token: studentAToken,
      body: {
        customExamDate: examDateA,
        targetScore: 96,
        priority: 1,
        isPinned: true,
        customScopeSummary: '学生A专属重点：重点考第1-4章',
      },
    });
    assert.equal(prefA.status, 200);

    // User B sets personal exam date = +15d, targetScore = 75, priority = 5, pinned = false
    const prefB = await apiReq('PATCH', `/api/courses/${publicCourseId}/shelf`, {
      token: studentBToken,
      body: {
        customExamDate: examDateB,
        targetScore: 75,
        priority: 5,
        isPinned: false,
        customScopeSummary: '学生B专属重点：全书均衡复习',
      },
    });
    assert.equal(prefB.status, 200);

    // User C leaves customExamDate empty -> must fall back to publicExamDate (+25d)
    const prefC = await apiReq('PATCH', `/api/courses/${publicCourseId}/shelf`, {
      token: studentCToken,
      body: { customExamDate: '' },
    });
    assert.equal(prefC.status, 200);

    // 1) Command Center / Dashboard
    const ccA = await apiReq('GET', '/api/hub/command-center', { token: studentAToken });
    const ccB = await apiReq('GET', '/api/hub/command-center', { token: studentBToken });
    const ccC = await apiReq('GET', '/api/hub/command-center', { token: studentCToken });
    const courseAInCc = (ccA.json.courses as Array<Record<string, unknown>>).find((c) => c.courseId === publicCourseId)!;
    const courseBInCc = (ccB.json.courses as Array<Record<string, unknown>>).find((c) => c.courseId === publicCourseId)!;
    const courseCInCc = (ccC.json.courses as Array<Record<string, unknown>>).find((c) => c.courseId === publicCourseId)!;

    assert.equal(courseAInCc.examDate, examDateA);
    assert.equal(courseAInCc.daysLeft, 2);
    assert.equal(courseAInCc.targetScore, 96);
    assert.equal(courseAInCc.priority, 1);
    assert.equal(courseAInCc.isPinned, true);

    assert.equal(courseBInCc.examDate, examDateB);
    assert.equal(courseBInCc.daysLeft, 15);
    assert.equal(courseBInCc.targetScore, 75);
    assert.equal(courseBInCc.priority, 5);
    assert.equal(courseBInCc.isPinned, false);
    assert.ok(
      Number(courseAInCc.suggestedMinutes) > Number(courseBInCc.suggestedMinutes),
      'More urgent, higher-priority, pinned, higher-target course should get more suggestedMinutes'
    );

    assert.equal(courseCInCc.examDate, publicExamDate);
    assert.equal(courseCInCc.daysLeft, 25);

    // 2) Sprint report: returned examDate, daysLeft, mode, and onePageMarkdown MUST all use effective personal examDate!
    const sprintA = await apiReq('GET', `/api/hub/sprint/course/${publicCourseId}`, { token: studentAToken });
    const sprintB = await apiReq('GET', `/api/hub/sprint/course/${publicCourseId}`, { token: studentBToken });
    const sprintC = await apiReq('GET', `/api/hub/sprint/course/${publicCourseId}`, { token: studentCToken });

    assert.equal(sprintA.json.examDate, examDateA);
    assert.equal(sprintA.json.daysLeft, 2);
    assert.equal(sprintA.json.mode, '3d');
    assert.equal(sprintA.json.targetScore, 96);
    assert.equal(sprintA.json.courseDefaultExamDate, publicExamDate);
    assert.ok(String(sprintA.json.onePageMarkdown).includes(examDateA));
    assert.ok(!String(sprintA.json.onePageMarkdown).includes(publicExamDate));
    assert.ok(String(sprintA.json.onePageMarkdown).includes('学生A专属重点'));

    assert.equal(sprintB.json.examDate, examDateB);
    assert.equal(sprintB.json.daysLeft, 15);
    assert.equal(sprintB.json.mode, '7d');
    assert.equal(sprintB.json.targetScore, 75);
    assert.ok(String(sprintB.json.onePageMarkdown).includes(examDateB));
    assert.ok(!String(sprintB.json.onePageMarkdown).includes(publicExamDate));

    assert.equal(sprintC.json.examDate, publicExamDate);
    assert.equal(sprintC.json.daysLeft, 25);

    // 3) Memorize spaced-repetition clamping respects each user's personal exam date!
    const cardA = await apiReq('POST', `/api/hub/memorize/course/${publicCourseId}/cards`, {
      token: studentAToken,
      body: { front: 'A的TCP三次握手卡片', backFull: 'SYN -> SYN+ACK -> ACK' },
    });
    const cardB = await apiReq('POST', `/api/hub/memorize/course/${publicCourseId}/cards`, {
      token: studentBToken,
      body: { front: 'B的TCP三次握手卡片', backFull: 'SYN -> SYN+ACK -> ACK' },
    });
    assert.equal(cardA.status, 201);
    assert.equal(cardB.status, 201);

    // Review 3 times with rating 4 (normally pushes interval up to ~10-14 days)
    let reviewA: Record<string, unknown> = {};
    let reviewB: Record<string, unknown> = {};
    for (let i = 0; i < 3; i += 1) {
      reviewA = (await apiReq('POST', `/api/hub/memorize/cards/${cardA.json.id}/review`, { token: studentAToken, body: { rating: 4 } })).json;
      reviewB = (await apiReq('POST', `/api/hub/memorize/cards/${cardB.json.id}/review`, { token: studentBToken, body: { rating: 4 } })).json;
    }
    const nextAMs = new Date(String(reviewA.nextReviewAt)).getTime();
    const nextBMs = new Date(String(reviewB.nextReviewAt)).getTime();
    const examAMs = new Date(`${examDateA}T09:00:00+08:00`).getTime();
    const examBMs = new Date(`${examDateB}T09:00:00+08:00`).getTime();
    assert.ok(nextAMs <= examAMs, `User A's nextReviewAt (${reviewA.nextReviewAt}) must be clamped before personal examDate ${examDateA}`);
    assert.ok(nextBMs > examAMs, `User B's nextReviewAt (${reviewB.nextReviewAt}) must NOT be clamped by A's exam date`);
    assert.ok(nextBMs <= examBMs, `User B's nextReviewAt must stay before B's personal examDate ${examDateB}`);

    // 4) Daily Study Plan uses personal exam date & urgency (A gets <=10d mock_exam task, B does not)
    const planA = await apiReq('POST', '/api/hub/daily-plan/generate', {
      token: studentAToken,
      body: { availableHours: 6 },
    });
    const planB = await apiReq('POST', '/api/hub/daily-plan/generate', {
      token: studentBToken,
      body: { availableHours: 6 },
    });
    assert.equal(planA.status, 201);
    assert.equal(planB.status, 201);
    const tasksA = (planA.json.tasks || []) as Array<{ courseId: string; taskType: string; description: string }>;
    const tasksB = (planB.json.tasks || []) as Array<{ courseId: string; taskType: string; description: string }>;
    const mockTaskA = tasksA.find((t) => t.courseId === publicCourseId && t.taskType === 'mock_exam');
    const mockTaskB = tasksB.find((t) => t.courseId === publicCourseId && t.taskType === 'mock_exam');
    assert.ok(mockTaskA, 'User A (2 days left) should receive an urgent mock_exam task');
    assert.ok(mockTaskA!.description.includes('距考试仅 2 天'));
    assert.equal(mockTaskB, undefined, 'User B (15 days left) should not receive a <=10d urgent mock_exam task');

    // 5) Global AI Teacher context & AI Agent tools reflect each user's personal exam date, target score, priority & pin
    const hydratedA = hydratePageContextForUser(
      { id: studentAId, username: 'stu_a', displayName: '甲校学生A', role: 'student', school: '甲大学' },
      { pageId: 'command', pageTitle: '期末作战中心', courseId: publicCourseId },
      '帮我规划复习'
    );
    const hydratedB = hydratePageContextForUser(
      { id: studentBId, username: 'stu_b', displayName: '乙校学生B', role: 'student', school: '乙大学' },
      { pageId: 'command', pageTitle: '期末作战中心', courseId: publicCourseId },
      '帮我规划复习'
    );
    assert.ok(hydratedA.structuredSummary.includes(examDateA));
    assert.ok(hydratedA.structuredSummary.includes('目标分=96分'));
    assert.ok(hydratedA.structuredSummary.includes('P1'));
    assert.ok(hydratedA.structuredSummary.includes('已置顶'));

    assert.ok(hydratedB.structuredSummary.includes(examDateB));
    assert.ok(hydratedB.structuredSummary.includes('目标分=75分'));
    assert.ok(hydratedB.structuredSummary.includes('P5'));

    const scopeToolA = await apiReq('POST', '/api/ai-agent/tools/get_exam_scope/execute', {
      token: studentAToken,
      body: { args: { courseId: publicCourseId } },
    });
    const scopeToolB = await apiReq('POST', '/api/ai-agent/tools/get_exam_scope/execute', {
      token: studentBToken,
      body: { args: { courseId: publicCourseId } },
    });
    assert.equal(scopeToolA.status, 200);
    assert.equal((scopeToolA.json.data as Record<string, unknown>).examDate, examDateA);
    assert.equal((scopeToolA.json.data as Record<string, unknown>).targetScore, 96);
    assert.equal((scopeToolA.json.data as Record<string, unknown>).priority, 1);
    assert.equal((scopeToolA.json.data as Record<string, unknown>).isPinned, true);
    assert.equal((scopeToolB.json.data as Record<string, unknown>).examDate, examDateB);
    assert.equal((scopeToolB.json.data as Record<string, unknown>).targetScore, 75);
    assert.equal((scopeToolB.json.data as Record<string, unknown>).priority, 5);
  });

  test('6. Removing a course from personal shelf and re-joining restores personal exam date, grades, mistakes, flashcards & progress', async () => {
    const customDate = shiftShanghaiDate(4);
    await apiReq('PATCH', `/api/courses/${publicCourseId}/shelf`, {
      token: studentAToken,
      body: {
        customExamDate: customDate,
        targetScore: 93,
        priority: 2,
        customScopeSummary: '重加后必须保留的个人考纲备注',
      },
    });

    // Seed a wrong answer (creates attempt + mistake) for Student A on publicCourseId
    const qId = uid();
    const now = nowIso();
    db.prepare(`
      INSERT INTO questions (
        id, course_id, source, type, difficulty, stem, options_json, answer, explanation,
        knowledge_points_json, tags_json, verified_status, scope_status, stem_hash, visibility, created_at
      ) VALUES (?, ?, 'manual', 'single_choice', 'medium', 'Shelf恢复测试题：HTTP默认端口是？', '["80","443","22","53"]', 'A', 'HTTP默认80', '["HTTP"]', '[]', 'verified', 'in_scope', ?, 'public', ?)
    `).run(qId, publicCourseId, computeStemHash('Shelf恢复测试题：HTTP默认端口是？'), now);

    const wrongGrade = await apiReq('POST', `/api/questions/${qId}/grade`, {
      token: studentAToken,
      body: { userAnswer: 'B', maxScore: 2, sourceMode: 'type_drill' },
    });
    assert.equal(wrongGrade.status, 200);

    // Snapshot counts before removal
    const beforeCc = (await apiReq('GET', '/api/hub/command-center', { token: studentAToken })).json;
    const beforeCourse = (beforeCc.courses as Array<Record<string, unknown>>).find((c) => c.courseId === publicCourseId)!;
    const beforeAttempts = Number(beforeCourse.totalAttempts);
    const beforeMistakes = Number(beforeCourse.activeMistakes);
    const beforeCards = ((await apiReq('GET', `/api/hub/memorize/course/${publicCourseId}/cards`, { token: studentAToken })).json as unknown as unknown[]).length;
    const beforeExams = ((await apiReq('GET', `/api/exams/course/${publicCourseId}`, { token: studentAToken })).json as unknown as unknown[]).length;
    assert.ok(beforeAttempts > 0);
    assert.ok(beforeMistakes > 0);
    assert.ok(beforeCards > 0);
    assert.ok(beforeExams > 0);

    // Remove course from Student A's personal shelf
    const rem = await apiReq('DELETE', `/api/courses/${publicCourseId}/shelf`, { token: studentAToken });
    assert.equal(rem.status, 200);
    const shelfWhileRemoved = (await apiReq('GET', '/api/courses?shelfOnly=1', { token: studentAToken })).json as unknown as Array<{ id: string }>;
    assert.equal(shelfWhileRemoved.some((c) => c.id === publicCourseId), false);

    // Re-join course to Student A's personal shelf
    const rejoin = await apiReq('POST', `/api/courses/${publicCourseId}/shelf/join`, { token: studentAToken });
    assert.equal(rejoin.status, 200);
    assert.equal(rejoin.json.examDate, customDate, 'Personal customExamDate must be restored on re-join');
    assert.equal(rejoin.json.targetScore, 93, 'Personal targetScore must be restored on re-join');
    assert.equal(rejoin.json.priority, 2, 'Personal priority must be restored on re-join');

    // Verify ALL historical progress, grades, mistakes, flashcards & sprint date are intact!
    const afterCc = (await apiReq('GET', '/api/hub/command-center', { token: studentAToken })).json;
    const afterCourse = (afterCc.courses as Array<Record<string, unknown>>).find((c) => c.courseId === publicCourseId)!;
    assert.equal(afterCourse.examDate, customDate);
    assert.equal(afterCourse.targetScore, 93);
    assert.equal(afterCourse.priority, 2);
    assert.equal(Number(afterCourse.totalAttempts), beforeAttempts);
    assert.equal(Number(afterCourse.activeMistakes), beforeMistakes);

    const afterCards = ((await apiReq('GET', `/api/hub/memorize/course/${publicCourseId}/cards`, { token: studentAToken })).json as unknown as unknown[]).length;
    const afterExams = ((await apiReq('GET', `/api/exams/course/${publicCourseId}`, { token: studentAToken })).json as unknown as unknown[]).length;
    assert.equal(afterCards, beforeCards);
    assert.equal(afterExams, beforeExams);

    const afterSprint = await apiReq('GET', `/api/hub/sprint/course/${publicCourseId}`, { token: studentAToken });
    assert.equal(afterSprint.json.examDate, customDate);
    assert.ok(String(afterSprint.json.onePageMarkdown).includes('重加后必须保留的个人考纲备注'));
  });
});
