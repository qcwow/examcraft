import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import express from 'express';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-pp-workbench-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminWorkbench123!';

const { db, nowIso, uid } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const coursesRoutes = (await import('../routes/courses.ts')).default;
const { questionRoutes } = await import('../modules/question/index.ts');
const {
  examRoutes,
  analyzeNumberingContinuity,
  computePastPaperAuditFromData,
} = await import('../modules/exam/index.ts');
const { computeStemHash } = await import('../services/bankHealth.ts');

let server: http.Server | undefined;
let baseUrl = '';

let adminToken = '';
let studentAToken = '';
let studentBToken = '';
let courseId = '';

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

function insertPublicQuestion(params: {
  id?: string;
  type?: string;
  stem: string;
  options?: string[];
  answer?: string;
  needsImage?: boolean;
  sourceBasis?: string;
  sourceQuestionNo?: string;
}): string {
  const id = params.id || uid();
  const type = params.type || 'single_choice';
  const options = params.options ?? (type === 'single_choice' ? ['A. 选项A', 'B. 选项B', 'C. 选项C', 'D. 选项D'] : []);
  db.prepare(`
    INSERT INTO questions (
      id, course_id, type, difficulty, stem, options_json, answer, explanation,
      source, is_ai_generated, visibility, quality_status, verified_status,
      scope_status, needs_image, source_basis, source_question_no, stem_hash, created_at
    ) VALUES (?, ?, ?, 'medium', ?, ?, ?, '标准解析', 'extracted_past_exam', 0, 'public', 'human_verified', 'human_verified', 'in_scope', ?, ?, ?, ?, ?)
  `).run(
    id,
    courseId,
    type,
    params.stem,
    JSON.stringify(options),
    params.answer ?? 'A',
    params.needsImage ? 1 : 0,
    params.sourceBasis || '',
    params.sourceQuestionNo || '',
    computeStemHash(params.stem),
    nowIso()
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
      const addr = server?.address();
      if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  adminToken = String(
    (await apiReq('POST', '/api/auth/login', { body: { username: 'admin', password: process.env.ADMIN_PASSWORD } })).json
      .token
  );
  await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'wb_stu_a', displayName: '复核测试学生A', password: 'PasswordA123!', role: 'student' },
  });
  await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'wb_stu_b', displayName: '复核测试学生B', password: 'PasswordB123!', role: 'student' },
  });
  studentAToken = String(
    (await apiReq('POST', '/api/auth/login', { body: { username: 'wb_stu_a', password: 'PasswordA123!' } })).json.token
  );
  studentBToken = String(
    (await apiReq('POST', '/api/auth/login', { body: { username: 'wb_stu_b', password: 'PasswordB123!' } })).json.token
  );

  const cRes = await apiReq('POST', '/api/courses', {
    token: adminToken,
    body: { name: '计算机组成原理（原卷复核测试）', school: '测试大学', visibility: 'public' },
  });
  courseId = String(cRes.json.id);
  await apiReq('POST', `/api/courses/${courseId}/shelf/join`, { token: studentAToken });
  await apiReq('POST', `/api/courses/${courseId}/shelf/join`, { token: studentBToken });
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('Past Paper Completeness Engine, Admin Workbench, Feedback, RBAC & Paginated Performance', () => {
  test('1. Unknown total count with 10 questions & numbering jumps NEVER fabricates 10/25 (40%) and marks gaps as suspectedMissingNumbers', () => {
    // 10 questions with numbers 1, 2, 5, 8, 10, 12, 15, 18, 22, 25 (15 jumps, NO registered expected_question_count)
    const nums = [1, 2, 5, 8, 10, 12, 15, 18, 22, 25];
    const qMap = new Map<string, any>();
    const entries = nums.map((n, idx) => {
      const qid = `q-unk-${n}`;
      qMap.set(qid, {
        id: qid,
        type: 'single_choice',
        answer: 'A',
        needs_image: 0,
        scope_status: 'in_scope',
        verified_status: 'human_verified',
        quality_status: 'human_verified',
      });
      return { questionId: qid, rawNumber: String(n), sectionTitle: '一、选择题', maxScore: 2, scoreSource: 'original_paper', order: idx + 1 };
    });

    const { audit } = computePastPaperAuditFromData({
      row: {
        question_items_json: JSON.stringify(entries),
        scope_coverage_json: '{}',
        paper_meta_json: '{}',
        expected_question_count: null,
        expected_count_source: 'unknown',
        paper_edition: 'full_original',
        confirmed_normal_skips_json: '[]',
        completeness_status: 'complete',
      },
      questionMap: qMap,
      mediaCountMap: new Map(),
    });

    assert.equal(audit.restoredCount, 10);
    assert.equal(audit.expectedCount, null, 'MUST NOT fabricate expectedCount=25 when total is unknown!');
    assert.equal(audit.expectedCountSource, 'unknown');
    assert.equal(audit.hasReliableCompleteness, false);
    assert.equal(audit.completenessPercent, null, 'MUST NOT display fake 40% completeness without reliable total!');
    assert.equal(audit.suspectedMissingNumbers.length, 15);
    assert.ok(audit.questionCompleteness.label.includes('疑似缺 15 处'));
  });

  test('2. Per-section independent numbering (restart from 1), nested sub-questions & Chinese numerals produce ZERO false missing gaps', () => {
    // Section A: 1, 2, 3; Section B: 1, 2; Section C: 1(1), 1(2), 2(1), 2(2); Chinese: 一, 二, 三
    const perSecEntries = [
      { questionId: 'a1', rawNumber: '1', sectionTitle: '一、单选题', maxScore: 2 },
      { questionId: 'a2', rawNumber: '2', sectionTitle: '一、单选题', maxScore: 2 },
      { questionId: 'a3', rawNumber: '3', sectionTitle: '一、单选题', maxScore: 2 },
      { questionId: 'b1', rawNumber: '1', sectionTitle: '二、简答题', maxScore: 5 },
      { questionId: 'b2', rawNumber: '2', sectionTitle: '二、简答题', maxScore: 5 },
      { questionId: 'c1', rawNumber: '1(1)', sectionTitle: '三、计算题', maxScore: 5 },
      { questionId: 'c2', rawNumber: '1(2)', sectionTitle: '三、计算题', maxScore: 5 },
      { questionId: 'c3', rawNumber: '2(1)', sectionTitle: '三、计算题', maxScore: 5 },
    ];
    const analysis1 = analyzeNumberingContinuity(perSecEntries);
    assert.deepEqual(analysis1.suspectedMissingNumbers, []);
    assert.ok(analysis1.numberingStyle === 'mixed' || analysis1.numberingStyle === 'per_section');

    const cnEntries = [
      { questionId: 'cn1', rawNumber: '一', sectionTitle: '简答题', maxScore: 10 },
      { questionId: 'cn2', rawNumber: '二', sectionTitle: '简答题', maxScore: 10 },
      { questionId: 'cn3', rawNumber: '三', sectionTitle: '简答题', maxScore: 10 },
    ];
    const analysis2 = analyzeNumberingContinuity(cnEntries);
    assert.deepEqual(analysis2.suspectedMissingNumbers, []);

    // Excerpt & teacher_selected editions treat non-continuous numbering as intentional
    const excerptEntries = [
      { questionId: 'e1', rawNumber: '3', sectionTitle: '选题', maxScore: 5 },
      { questionId: 'e2', rawNumber: '11', sectionTitle: '选题', maxScore: 5 },
    ];
    assert.deepEqual(analyzeNumberingContinuity(excerptEntries, [], 'excerpt').suspectedMissingNumbers, []);
    assert.deepEqual(analyzeNumberingContinuity(excerptEntries, [], 'teacher_selected').suspectedMissingNumbers, []);
  });

  test('3. End-to-end Workbench: default pending_review, normal-skip persistence across rescan, bank link, manual create, score update, edition/manual count preservation & historical exam snapshot immutability', async () => {
    const q1 = insertPublicQuestion({ stem: '原卷第1题：CPU 主频单位是？', answer: 'A', sourceQuestionNo: '1' });
    const q2 = insertPublicQuestion({ stem: '原卷第2题：Cache 命中率定义？', answer: 'B', sourceQuestionNo: '2' });
    const q4 = insertPublicQuestion({ stem: '原卷第4题：流水线冒险类型？', answer: 'C', sourceQuestionNo: '4' });
    const bankQ3 = insertPublicQuestion({
      stem: '公共题库中待关联的第3题：总线带宽计算公式',
      answer: 'D',
      sourceBasis: '2023-2024 计组A卷 第3题',
      sourceQuestionNo: '3',
    });

    // Restore paper with #1, #2, #4 (gap at #3) + #6 skipped via #4 -> later test #5
    const restored = await apiReq('POST', `/api/exams/course/${courseId}/past-papers/restore`, {
      token: adminToken,
      body: {
        title: '2023-2024 计算机组成原理 A卷',
        examYear: '2023-2024',
        semester: '第1学期',
        paperVariant: 'A',
        items: [
          { questionId: q1, rawNumber: '1', sectionTitle: '一、选择题', maxScore: 2, scoreSource: 'original_paper' },
          { questionId: q2, rawNumber: '2', sectionTitle: '一、选择题', maxScore: 2, scoreSource: 'original_paper' },
          { questionId: q4, rawNumber: '4', sectionTitle: '一、选择题', maxScore: 6, scoreSource: 'estimated_by_type' },
        ],
      },
    });
    assert.equal(restored.status, 201);
    const tplId = String(restored.json.id);

    // P0 #5: Newly restored paper MUST default to `pending_review` / `unverified` (NEVER auto human_verified!)
    assert.equal(restored.json.reviewStatus, 'pending_review');
    assert.equal(restored.json.verifiedStatus, 'unverified');

    // Student A takes and submits an exam BEFORE admin edits the template -> snapshot MUST stay immutable!
    const startA = await apiReq('POST', `/api/exams/templates/${tplId}/start`, {
      token: studentAToken,
      body: { timingMode: 'timed' },
    });
    assert.equal(startA.status, 201);
    const examAId = String(startA.json.id);
    const examADetailBefore = await apiReq('GET', `/api/exams/${examAId}`, { token: studentAToken });
    const examAItemsBefore = examADetailBefore.json.items as Array<{ id: string; questionId: string; maxScore: number }>;
    assert.equal(examAItemsBefore.length, 3);
    assert.equal(examADetailBefore.json.totalScore, 10);

    const subA = await apiReq('POST', `/api/exams/${examAId}/submit`, {
      token: studentAToken,
      body: {
        draftVersion: 0,
        items: [
          { id: examAItemsBefore[0].id, userAnswer: 'A' },
          { id: examAItemsBefore[1].id, userAnswer: 'B' },
          { id: examAItemsBefore[2].id, userAnswer: 'C' },
        ],
      },
    });
    assert.equal(subA.status, 200);

    // Admin opens Review Workbench
    const wb1 = await apiReq('GET', `/api/exams/templates/${tplId}/review`, { token: adminToken });
    assert.equal(wb1.status, 200);
    const slots1 = wb1.json.slots as Array<Record<string, unknown>>;
    assert.ok(slots1.some((s) => s.kind === 'suspected_gap' && s.rawNumber === '3'), 'Workbench must surface suspected gap #3');
    assert.equal((wb1.json.anomalyCounts as Record<string, number>).score_unverified, 1);

    // Admin sets manual_confirmed expectedCount = 5 and paperEdition = partial_original
    const edRes = await apiReq('PATCH', `/api/exams/templates/${tplId}/review/edition`, {
      token: adminToken,
      body: {
        paperEdition: 'partial_original',
        expectedQuestionCount: 5,
        expectedCountSource: 'manual_confirmed',
        originalTotalScore: 20,
      },
    });
    assert.equal(edRes.status, 200);
    const edTpl = edRes.json.template as Record<string, unknown>;
    const edAudit = edTpl.audit as Record<string, unknown>;
    assert.equal(edTpl.paperEdition, 'partial_original');
    assert.equal(edAudit.expectedCount, 5);
    assert.equal(edAudit.expectedCountSource, 'manual_confirmed');
    assert.equal(edAudit.completenessPercent, 60); // 3/5

    // Admin searches public bank and links bankQ3 into slot #3!
    const searchRes = await apiReq('GET', `/api/exams/templates/${tplId}/review/search-bank?q=${encodeURIComponent('总线带宽')}`, {
      token: adminToken,
    });
    assert.equal(searchRes.status, 200);
    assert.ok((searchRes.json.items as Array<{ id: string }>).some((x) => x.id === bankQ3));

    const linkRes = await apiReq('POST', `/api/exams/templates/${tplId}/review/slots/link`, {
      token: adminToken,
      body: {
        questionId: bankQ3,
        insertAtOrder: 3,
        rawNumber: '3',
        sectionTitle: '一、选择题',
        score: 4,
        scoreSource: 'original_paper',
      },
    });
    assert.equal(linkRes.status, 200);
    const linkedAudit = (linkRes.json.template as Record<string, unknown>).audit as Record<string, unknown>;
    assert.equal(linkedAudit.restoredCount, 4);
    assert.equal(linkedAudit.completenessPercent, 80); // 4/5
    assert.equal(linkedAudit.actualTotalScore, 14); // 2 + 2 + 4 + 6
    assert.deepEqual(linkedAudit.suspectedMissingNumbers, [], 'Gap #3 must disappear immediately after linking');

    // Admin manually creates & inserts question #6 (creating a jump at #5)
    const createRes = await apiReq('POST', `/api/exams/templates/${tplId}/review/slots/create`, {
      token: adminToken,
      body: {
        insertAtOrder: 5,
        rawNumber: '6',
        sectionTitle: '一、选择题',
        score: 6,
        scoreSource: 'manual_confirmed',
        type: 'single_choice',
        stem: '手动补录的第6题：DMA 传送方式由什么控制？',
        options: ['A. CPU', 'B. DMA控制器', 'C. 操作系统', 'D. 编译程序'],
        answer: 'B',
        explanation: '由 DMA 控制器接管总线控制权',
      },
    });
    assert.equal(createRes.status, 201);
    const createdAudit = (createRes.json.template as Record<string, unknown>).audit as Record<string, unknown>;
    assert.equal(createdAudit.restoredCount, 5);
    assert.equal(createdAudit.actualTotalScore, 20);
    assert.ok((createdAudit.suspectedMissingNumbers as string[]).some((m) => m.includes('5')));

    // Admin confirms #5 is an intentional skip in the original paper -> MUST disappear & survive rescan/update!
    const skipRes = await apiReq('POST', `/api/exams/templates/${tplId}/review/skips`, {
      token: adminToken,
      body: { rawNumber: '5', sectionTitle: '一、选择题', reason: '原卷印刷跳过第5题' },
    });
    assert.equal(skipRes.status, 200);
    const skipAudit = (skipRes.json.template as Record<string, unknown>).audit as Record<string, unknown>;
    assert.deepEqual(skipAudit.suspectedMissingNumbers, []);
    assert.equal((skipAudit.confirmedNormalSkips as unknown[]).length, 1);

    // Update score of slot #4 from estimated 6 -> manual_confirmed 8 -> totalScore updates from 20 to 22!
    const scorePatch = await apiReq('PATCH', `/api/exams/templates/${tplId}/review/slots`, {
      token: adminToken,
      body: { order: 4, maxScore: 8, scoreSource: 'manual_confirmed' },
    });
    assert.equal(scorePatch.status, 200);
    const patchedAudit = (scorePatch.json.template as Record<string, unknown>).audit as Record<string, unknown>;
    assert.equal(patchedAudit.actualTotalScore, 22);
    assert.equal(patchedAudit.estimatedScoreItemCount, 0);

    // Re-save template via legacy PUT endpoint -> manual_confirmed expectedCount(5) AND confirmedNormalSkips MUST survive!
    const rescanRes = await apiReq('PUT', `/api/exams/templates/${tplId}/past-paper`, {
      token: adminToken,
      body: { title: '2023-2024 计算机组成原理 A卷（已复核）' },
    });
    assert.equal(rescanRes.status, 200);
    const rescanAudit = rescanRes.json.audit as Record<string, unknown>;
    assert.equal(rescanAudit.expectedCount, 5, 'Manual confirmed expectedCount MUST survive rescan');
    assert.equal(rescanAudit.expectedCountSource, 'manual_confirmed');
    assert.deepEqual(rescanAudit.suspectedMissingNumbers, [], 'Confirmed normal skip #5 MUST survive rescan');

    // Transition partial paper to `human_verified` (「已核验 · 部分收录」)
    const verifyRes = await apiReq('PATCH', `/api/exams/templates/${tplId}/review/status`, {
      token: adminToken,
      body: { reviewStatus: 'human_verified', note: '已对照原 PDF 逐题核验通过' },
    });
    assert.equal(verifyRes.status, 200);
    assert.equal((verifyRes.json.template as Record<string, unknown>).reviewStatus, 'human_verified');
    assert.equal((verifyRes.json.template as Record<string, unknown>).verifiedStatus, 'human_verified');
    assert.ok((verifyRes.json.reviewLogs as unknown[]).length >= 5);

    // Editing a slot after human_verified MUST downgrade reviewStatus to partially_verified!
    const postVerifyEdit = await apiReq('PATCH', `/api/exams/templates/${tplId}/review/slots`, {
      token: adminToken,
      body: { order: 1, maxScore: 3, scoreSource: 'manual_confirmed' },
    });
    assert.equal(postVerifyEdit.status, 200);
    assert.equal((postVerifyEdit.json.template as Record<string, unknown>).reviewStatus, 'partially_verified');

    // CRITICAL: Student A's historical exam snapshot taken BEFORE all template edits MUST remain 100% immutable!
    const examADetailAfter = await apiReq('GET', `/api/exams/${examAId}`, { token: studentAToken });
    assert.equal(examADetailAfter.status, 200);
    assert.equal(examADetailAfter.json.totalScore, 10);
    assert.equal(examADetailAfter.json.earnedScore, 10);
    assert.equal((examADetailAfter.json.items as unknown[]).length, 3);
  });

  test('4. Strict 2-Role RBAC (Student blocked from Admin Workbench, allowed Feedback), Student Feedback Queue & Legacy Review Status Preview/Apply/Rollback', async () => {
    const q1 = insertPublicQuestion({ stem: 'RBAC测试题1：中断向量表作用？', answer: 'A' });
    const created = await apiReq('POST', `/api/exams/course/${courseId}/past-papers/restore`, {
      token: adminToken,
      body: {
        title: '2022 计组回忆版试卷',
        examYear: '2022',
        items: [{ questionId: q1, rawNumber: '1', sectionTitle: '简答题', maxScore: 10 }],
      },
    });
    const tplId = String(created.json.id);

    // Student MUST receive 403 on all admin workbench / AI review / legacy migration routes!
    assert.equal((await apiReq('GET', `/api/exams/templates/${tplId}/review`, { token: studentAToken })).status, 403);
    assert.equal(
      (await apiReq('POST', `/api/exams/templates/${tplId}/review/skips`, { token: studentAToken, body: { rawNumber: '2' } })).status,
      403
    );
    assert.equal(
      (await apiReq('PATCH', `/api/exams/templates/${tplId}/review/status`, { token: studentAToken, body: { reviewStatus: 'human_verified' } })).status,
      403
    );
    assert.equal(
      (await apiReq('GET', `/api/exams/templates/${tplId}/ai-review/estimate`, { token: studentAToken })).status,
      403
    );
    assert.equal(
      (await apiReq('GET', `/api/exams/course/${courseId}/past-papers/legacy-review-migration`, { token: studentAToken })).status,
      403
    );

    // Student CAN submit feedback -> Admin sees it in Workbench & resolves it!
    const fbRes = await apiReq('POST', `/api/exams/templates/${tplId}/feedback`, {
      token: studentAToken,
      body: { feedbackType: 'missing_question', rawNumber: '2', detail: '回忆版似乎还少了一道第二题' },
    });
    assert.equal(fbRes.status, 201);
    const fbId = String(fbRes.json.id);

    // Student CANNOT resolve feedbacks
    assert.equal(
      (await apiReq('PATCH', `/api/exams/feedback/${fbId}`, { token: studentAToken, body: { status: 'resolved' } })).status,
      403
    );

    // Admin sees feedback in workbench & resolves it
    const wb = await apiReq('GET', `/api/exams/templates/${tplId}/review`, { token: adminToken });
    assert.equal((wb.json.feedbacks as Array<{ id: string }>).some((f) => f.id === fbId), true);
    const resolveRes = await apiReq('PATCH', `/api/exams/feedback/${fbId}`, {
      token: adminToken,
      body: { status: 'resolved', resolvedNote: '已核对并补充说明' },
    });
    assert.equal(resolveRes.status, 200);

    // Legacy Review Status Audit Migration: simulate a legacy auto-verified row with NO reviewed_by
    db.prepare(
      "UPDATE exam_templates SET verified_status = 'human_verified', review_status = 'human_verified', reviewed_by = NULL, legacy_review_unconfirmed = 1 WHERE id = ?"
    ).run(tplId);

    const preview = await apiReq('GET', `/api/exams/course/${courseId}/past-papers/legacy-review-migration`, {
      token: adminToken,
    });
    assert.equal(preview.status, 200);
    assert.ok(Number(preview.json.affectedCount) >= 1);

    const applied = await apiReq('POST', `/api/exams/course/${courseId}/past-papers/legacy-review-migration/apply`, {
      token: adminToken,
    });
    assert.equal(applied.status, 200);
    const batchId = String(applied.json.batchId);
    const rowAfterApply = db.prepare('SELECT verified_status, review_status FROM exam_templates WHERE id = ?').get(tplId) as {
      verified_status: string;
      review_status: string;
    };
    assert.equal(rowAfterApply.verified_status, 'unverified');
    assert.equal(rowAfterApply.review_status, 'pending_review');

    // Reversible rollback restores previous state cleanly!
    const rolled = await apiReq('POST', `/api/exams/course/${courseId}/past-papers/legacy-review-migration/rollback`, {
      token: adminToken,
      body: { batchId },
    });
    assert.equal(rolled.status, 200);
    assert.ok(Number(rolled.json.restoredCount) >= 1);
    const rowAfterRollback = db.prepare('SELECT verified_status FROM exam_templates WHERE id = ?').get(tplId) as {
      verified_status: string;
    };
    assert.equal(rowAfterRollback.verified_status, 'human_verified');
  });

  test('5. Paginated Lightweight List (no questionItems), Full-Dataset Facets, Two-Student Isolation with Shared Public Cache, and Precise Cache Invalidation on Question Edit', async () => {
    // Seed 18 extra past papers to test multi-page pagination (pageSize=10)
    const sharedQId = insertPublicQuestion({ type: 'single_choice', stem: '缓存失效测试题：虚拟存储器页表作用', answer: 'A' });
    const shortQId = insertPublicQuestion({ type: 'short_answer', stem: '简述 TLB 快表作用', answer: '加速虚实地址转换' });
    let trackedTplId = '';
    for (let i = 1; i <= 18; i++) {
      const res = await apiReq('POST', `/api/exams/course/${courseId}/past-papers/restore`, {
        token: adminToken,
        body: {
          title: `分页测试原卷 ${String(i).padStart(2, '0')}`,
          paperSourceCategory: i <= 6 ? 'textbook_paper' : 'past_exam',
          examYear: String(2005 + i),
          paperVariant: i % 2 === 0 ? 'B' : 'A',
          items: [
            { questionId: sharedQId, rawNumber: '1', sectionTitle: '单选题', maxScore: 5, scoreSource: 'original_paper' },
            ...(i === 1 ? [{ questionId: shortQId, rawNumber: '2', sectionTitle: '简答题', maxScore: 5, scoreSource: 'original_paper' as const }] : []),
          ],
        },
      });
      assert.equal(res.status, 201);
      if (i === 1) trackedTplId = String(res.json.id);
    }

    // Student A takes & submits trackedTplId (objective #1 earns 5); Student B has 0 attempts
    const startA = await apiReq('POST', `/api/exams/templates/${trackedTplId}/start`, {
      token: studentAToken,
      body: { timingMode: 'timed' },
    });
    const exId = String(startA.json.id);
    const exDet = await apiReq('GET', `/api/exams/${exId}`, { token: studentAToken });
    const exItems = exDet.json.items as Array<{ id: string }>;
    await apiReq('POST', `/api/exams/${exId}/submit`, {
      token: studentAToken,
      body: { draftVersion: 0, items: [{ id: exItems[0].id, userAnswer: 'A' }, { id: exItems[1].id, userAnswer: '' }] },
    });

    // Cold fetch for Student A (warms public cache)
    const page1A = await apiReq('GET', `/api/exams/course/${courseId}/past-papers?page=1&pageSize=10`, {
      token: studentAToken,
    });
    assert.equal(page1A.status, 200);
    const itemsA = page1A.json.items as Array<Record<string, unknown>>;
    assert.equal(itemsA.length, 10);
    assert.equal((page1A.json.facets as Record<string, unknown>).total, page1A.json.total);
    assert.ok(Number(page1A.json.total) >= 20);
    assert.ok(Number(page1A.json.totalPages) >= 2);
    // CRITICAL: Lightweight list response MUST NOT include `questionItems` array!
    assert.equal('questionItems' in itemsA[0], false, 'Lightweight list payload MUST omit questionItems');

    // Warm fetch for Student B -> hits shared public cache (`cacheHitCount > 0`), yet personal stats are STRICTLY isolated!
    const searchTrackedA = await apiReq(
      'GET',
      `/api/exams/course/${courseId}/past-papers?keyword=${encodeURIComponent('分页测试原卷 01')}`,
      { token: studentAToken }
    );
    const searchTrackedB = await apiReq(
      'GET',
      `/api/exams/course/${courseId}/past-papers?keyword=${encodeURIComponent('分页测试原卷 01')}`,
      { token: studentBToken }
    );
    assert.equal(searchTrackedA.status, 200);
    assert.equal(searchTrackedB.status, 200);
    assert.ok(Number(searchTrackedB.json.cacheHitCount) >= 20, 'Student B must reuse public audit cache');
    const cardA = (searchTrackedA.json.items as Array<Record<string, unknown>>)[0];
    const cardB = (searchTrackedB.json.items as Array<Record<string, unknown>>)[0];
    assert.equal(cardA.myAttemptCount, 1);
    assert.equal(cardA.myBestScore, 5);
    assert.equal(cardB.myAttemptCount, 0, 'Student B MUST NOT inherit Student A attempts from shared cache!');
    assert.equal(cardB.myBestScore, null, 'Student B MUST NOT inherit Student A score from shared cache!');

    // Category filter returns full-dataset facet counts AND filtered subset
    const tbOnly = await apiReq('GET', `/api/exams/course/${courseId}/past-papers?sourceCategory=textbook_paper`, {
      token: studentAToken,
    });
    assert.equal(tbOnly.status, 200);
    assert.equal(tbOnly.json.total, 6);
    assert.ok(Number((tbOnly.json.facets as Record<string, unknown>).total) >= 20, 'Facets must reflect full course total');

    // Precise cache invalidation: editing shortQId answer to empty -> audit immediately updates to missing_answer!
    const clearAnsRes = await apiReq('PATCH', `/api/questions/${shortQId}`, {
      token: adminToken,
      body: { answer: '' },
    });
    assert.equal(clearAnsRes.status, 200);
    const afterEdit = await apiReq(
      'GET',
      `/api/exams/course/${courseId}/past-papers?keyword=${encodeURIComponent('分页测试原卷 01')}`,
      { token: studentAToken }
    );
    const updatedCard = (afterEdit.json.items as Array<Record<string, unknown>>)[0];
    assert.equal((updatedCard.audit as Record<string, unknown>).missingAnswerCount, 1, 'Public cache MUST invalidate when linked question answer changes!');
  });

  test('6. AI Pre-Review Cost Estimate & Deterministic Bank Match Suggestions (0 paid tokens when matching local bank)', async () => {
    const q1 = insertPublicQuestion({ stem: 'AI预审测试第1题：TCP慢启动', answer: 'A', sourceQuestionNo: '1' });
    const q3 = insertPublicQuestion({ stem: 'AI预审测试第3题：拥塞避免', answer: 'B', sourceQuestionNo: '3' });
    const orphanQ2 = insertPublicQuestion({
      stem: 'AI预审测试第2题：快重传与快恢复机制',
      answer: 'C',
      sourceBasis: '2025 预审专属测试卷 第2题',
      sourceQuestionNo: '2',
    });

    const created = await apiReq('POST', `/api/exams/course/${courseId}/past-papers/restore`, {
      token: adminToken,
      body: {
        title: '2025 预审专属测试卷',
        examYear: '2025',
        items: [
          { questionId: q1, rawNumber: '1', sectionTitle: '单选题', maxScore: 2, scoreSource: 'original_paper' },
          { questionId: q3, rawNumber: '3', sectionTitle: '单选题', maxScore: 2, scoreSource: 'original_paper' },
        ],
      },
    });
    const tplId = String(created.json.id);

    // 0-token cost estimate
    const est = await apiReq('GET', `/api/exams/templates/${tplId}/ai-review/estimate`, { token: adminToken });
    assert.equal(est.status, 200);
    assert.ok(typeof est.json.estimatedTokens === 'number');
    assert.ok(typeof est.json.totalPages === 'number');

    // Run AI pre-review (no raw PDF pages attached -> runs deterministic bank match at 0 paid tokens!)
    const startJob = await apiReq('POST', `/api/exams/templates/${tplId}/ai-review/start`, { token: adminToken });
    assert.equal(startJob.status, 200);
    assert.equal(startJob.json.status, 'completed');
    const findings = startJob.json.findings as Array<Record<string, unknown>>;
    const matchFinding = findings.find((f) => f.kind === 'bank_match' && f.recommendedQuestionId === orphanQ2);
    assert.ok(matchFinding, 'Pre-review should recommend matching public bank question #2');

    // Batch-confirm high-confidence suggestion -> inserts orphanQ2 & clears gap #2!
    const applyRes = await apiReq('POST', `/api/exams/ai-review/${startJob.json.id}/apply`, {
      token: adminToken,
      body: { minConfidence: 0.85 },
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.appliedCount, 1);

    const wbAfter = await apiReq('GET', `/api/exams/templates/${tplId}/review`, { token: adminToken });
    const auditAfter = (wbAfter.json.template as Record<string, unknown>).audit as Record<string, unknown>;
    assert.equal(auditAfter.restoredCount, 3);
    assert.deepEqual(auditAfter.suspectedMissingNumbers, []);
  });
});
