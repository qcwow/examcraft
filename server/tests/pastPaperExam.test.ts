import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import express from 'express';

import {
  filterPastPaperSlots,
  getSlotKey,
  loadPastPaperProgress,
  savePastPaperProgress,
  type PastPaperStorageAdapter,
} from '../../src/features/drill/pastPaperProgress.ts';
import type { PastPaperSlot, Question } from '../../shared/contracts/index.ts';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-past-paper-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminPastPaper123!';

const { db, nowIso, uid, UPLOADS_DIR } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const coursesRoutes = (await import('../routes/courses.ts')).default;
const { examRoutes, classifyTemplatePaperKind, parseTemplateQuestionEntries } = await import('../modules/exam/index.ts');
const { questionImportRoutes } = await import('../modules/question-import/index.ts');
const { computeStemHash } = await import('../services/bankHealth.ts');

let server: http.Server | undefined;
let baseUrl = '';

let adminToken = '';
let adminId = '';
let studentAToken = '';
let studentAId = '';
let studentBToken = '';
let studentBId = '';

let courseId = '';
let q1Id = '';
let q2Id = '';
let q5OutOfScopeId = '';
let qOtherVariantId = '';
let legacyPdfMatId = '';
let legacyOtherVariantMatId = '';
let fileOnlyMatId = '';

async function apiReq(
  method: string,
  route: string,
  options?: { token?: string; body?: unknown }
): Promise<{ status: number; json: Record<string, unknown>; contentType: string; rawText: string }> {
  const headers: Record<string, string> = {};
  if (options?.token) headers.Authorization = `Bearer ${options.token}`;
  if (options?.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const rawText = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return {
    status: res.status,
    json,
    contentType: res.headers.get('content-type') || '',
    rawText,
  };
}

before(async () => {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/courses', coursesRoutes);
  app.use('/api/exams', examRoutes);
  app.use('/api/question-import', questionImportRoutes);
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

  const adminLogin = await apiReq('POST', '/api/auth/login', {
    body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
  });
  adminToken = String(adminLogin.json.token);
  adminId = String((adminLogin.json.user as Record<string, unknown>).id);

  const uA = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'pp_stu_a', displayName: '真题学生A', password: 'PasswordA123!', role: 'student' },
  });
  const uB = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'pp_stu_b', displayName: '真题学生B', password: 'PasswordB123!', role: 'student' },
  });
  studentAId = String(uA.json.id);
  studentBId = String(uB.json.id);
  studentAToken = String((await apiReq('POST', '/api/auth/login', { body: { username: 'pp_stu_a', password: 'PasswordA123!' } })).json.token);
  studentBToken = String((await apiReq('POST', '/api/auth/login', { body: { username: 'pp_stu_b', password: 'PasswordB123!' } })).json.token);

  const cRes = await apiReq('POST', '/api/courses', {
    token: adminToken,
    body: { name: '网络及其计算', school: '山西大学', visibility: 'public' },
  });
  courseId = String(cRes.json.id);
  await apiReq('POST', `/api/courses/${courseId}/shelf/join`, { token: studentAToken });
  await apiReq('POST', `/api/courses/${courseId}/shelf/join`, { token: studentBToken });

  // Write real dummy PDF files into UPLOADS_DIR for original-file streaming & anti-leakage tests
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOADS_DIR, 'sxu_2022_2023_B_ans.pdf'), '%PDF-1.4\n% Past Paper B With Answers\n%%EOF\n');
  fs.writeFileSync(path.join(UPLOADS_DIR, 'sxu_2022_2023_A.pdf'), '%PDF-1.4\n% Past Paper A\n%%EOF\n');
  fs.writeFileSync(path.join(UPLOADS_DIR, 'sxu_2018_file_only.pdf'), '%PDF-1.4\n% Unextracted Paper\n%%EOF\n');

  const now = nowIso();
  legacyPdfMatId = uid();
  legacyOtherVariantMatId = uid();
  fileOnlyMatId = uid();

  db.prepare(`
    INSERT INTO materials (id, course_id, title, category, file_name, file_type, file_path, raw_text, char_count, created_at, visibility)
    VALUES
      (?, ?, '【山西大学真题】2022-2023学年第1学期《计算机网络》B卷（含标准答案）.pdf', 'past_exam', 'sxu_2022_2023_B_ans.pdf', 'pdf', 'sxu_2022_2023_B_ans.pdf', 'stub', 4, ?, 'course_shared'),
      (?, ?, '【山西大学真题】2022-2023学年第1学期《计算机网络》A卷.pdf', 'past_exam', 'sxu_2022_2023_A.pdf', 'pdf', 'sxu_2022_2023_A.pdf', 'stub', 4, ?, 'course_shared'),
      (?, ?, '【山西大学真题】2018-2019学年第1学期《计算机网络》A卷.pdf', 'past_exam', 'sxu_2018_file_only.pdf', 'pdf', 'sxu_2018_file_only.pdf', 'stub', 4, ?, 'course_shared')
  `).run(legacyPdfMatId, courseId, now, legacyOtherVariantMatId, courseId, now, fileOnlyMatId, courseId, now);

  // Seed public questions:
  // - 3 questions belonging strictly to 2022-2023 B卷 (raw numbers 1, 2, 5 — deliberate gap #3/#4, plus #5 is out_of_scope!)
  // - 1 question belonging to 2022-2023 A卷 (same year, DIFFERENT variant — MUST NOT merge into B卷!)
  q1Id = uid();
  q2Id = uid();
  q5OutOfScopeId = uid();
  qOtherVariantId = uid();

  const insertPubQ = (id: string, type: string, stem: string, options: string[], answer: string, scopeStatus: string, sourceBasis: string, srcMatId: string | null) => {
    db.prepare(`
      INSERT INTO questions (
        id, course_id, type, difficulty, stem, options_json, answer, explanation,
        source, is_ai_generated, visibility, quality_status, verified_status,
        scope_status, source_basis, source_material_id, stem_hash, created_at
      ) VALUES (?, ?, ?, 'medium', ?, ?, ?, '标准原卷解析', 'extracted_past_exam', 0, 'public', 'human_verified', 'human_verified', ?, ?, ?, ?, ?)
    `).run(id, courseId, type, stem, JSON.stringify(options), answer, scopeStatus, sourceBasis, srcMatId, computeStemHash(stem), now);
  };

  insertPubQ(
    q1Id,
    'single_choice',
    '2022-2023 B卷第1题：TCP 建立连接需要几次握手？',
    ['A. 1次', 'B. 2次', 'C. 3次', 'D. 4次'],
    'C',
    'in_scope',
    '山西大学 2022-2023 第1学期《计算机网络》B卷 单选第1题（2分）',
    null
  );
  insertPubQ(
    q2Id,
    'single_choice',
    '2022-2023 B卷第2题：UDP 首部长度是多少字节？',
    ['A. 4', 'B. 8', 'C. 16', 'D. 20'],
    'B',
    'in_scope',
    '山西大学 2022-2023 第1学期《计算机网络》B卷 单选第2题（2分）',
    null
  );
  insertPubQ(
    q5OutOfScopeId,
    'single_choice',
    '2022-2023 B卷第5题（超纲原题）：ATM 异步传输模式信元长度是多少字节？',
    ['A. 48', 'B. 53', 'C. 64', 'D. 128'],
    'B',
    'out_of_scope',
    '山西大学 2022-2023 第1学期《计算机网络》B卷 单选第5题（6分）',
    legacyPdfMatId
  );
  insertPubQ(
    qOtherVariantId,
    'single_choice',
    '2022-2023 A卷第1题：HTTP 默认端口是？',
    ['A. 21', 'B. 25', 'C. 80', 'D. 443'],
    'C',
    'in_scope',
    '山西大学 2022-2023 第1学期《计算机网络》A卷 单选第1题（2分）',
    null
  );
});

after(async () => {
  await new Promise<void>((resolve) => {
    if (server) server.close(() => resolve());
    else resolve();
  });
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('Past Paper Direct Exam, Practice, Recovery & Anti-Leakage', () => {
  let restoredTemplateId = '';

  test('1. Paper kind classifier accurately distinguishes past_exam (including legacy shared_bank imports), ai_fresh, bank_only, hybrid, and user_shared', () => {
    assert.equal(
      classifyTemplatePaperKind({ source_mode: 'shared_bank', scope_coverage_json: JSON.stringify({ importJobId: 'j1', examYear: '2024' }) }),
      'past_exam'
    );
    assert.equal(classifyTemplatePaperKind({ source_mode: 'past_exam', paper_kind: 'past_exam' }), 'past_exam');
    assert.equal(classifyTemplatePaperKind({ source_mode: 'ai_fresh', paper_kind: 'ai_fresh' }), 'ai_fresh');
    assert.equal(classifyTemplatePaperKind({ source_mode: 'bank_only', paper_kind: 'bank_only' }), 'bank_only');
    assert.equal(classifyTemplatePaperKind({ source_mode: 'hybrid', paper_kind: 'hybrid' }), 'hybrid');
    assert.equal(classifyTemplatePaperKind({ source_mode: 'shared_bank', scope_coverage_json: '{}' }), 'user_shared');
  });

  test('2. Historical paper scan strictly separates same-year A vs B variants, detects file-only PDFs, and restores idempotently with 0 duplicate questions & 0 AI tokens', async () => {
    const scanRes = await apiReq('GET', `/api/exams/course/${courseId}/past-papers/candidates`, { token: adminToken });
    assert.equal(scanRes.status, 200);
    const candidates = scanRes.json.candidates as Array<Record<string, unknown>>;

    const candB = candidates.find((c) => c.sourceMaterialId === legacyPdfMatId);
    const candA = candidates.find((c) => c.sourceMaterialId === legacyOtherVariantMatId);
    const candFileOnly = candidates.find((c) => c.sourceMaterialId === fileOnlyMatId);

    assert.ok(candB, 'Should discover 2022-2023 B卷');
    assert.equal(candB.matchedQuestionCount, 3, '2022-2023 B卷 must match ONLY its 3 questions and NEVER mix A卷!');
    assert.equal(candB.hasOriginalFile, true);
    assert.equal(candB.originalFileContainsAnswers, true);

    assert.ok(candA, 'Should discover 2022-2023 A卷 separately');
    assert.equal(candA.matchedQuestionCount, 1, '2022-2023 A卷 must match ONLY its 1 question');

    assert.ok(candFileOnly, 'Should discover 2018-2019 file-only PDF');
    assert.equal(candFileOnly.category, 'file_only_needs_extract');
    assert.equal(candFileOnly.hasOriginalFile, true);

    const qCountBefore = (db.prepare('SELECT COUNT(*) AS c FROM questions WHERE course_id = ?').get(courseId) as { c: number }).c;

    // Restore 2022-2023 B卷 into exam_templates (0 tokens, reuses existing public questions)
    const restoreBody = {
      title: '山西大学 2022-2023 第1学期《计算机网络》B卷',
      examYear: '2022-2023',
      semester: '第1学期',
      schoolName: '山西大学',
      paperVariant: 'B',
      sourceMaterialId: legacyPdfMatId,
      originalFileContainsAnswers: true,
      items: (candB.matchedQuestions as Array<Record<string, unknown>>).map((m) => ({
        questionId: m.questionId,
        rawNumber: m.rawNumber,
        sectionTitle: m.sectionTitle,
        maxScore: m.score,
      })),
    };

    const r1 = await apiReq('POST', `/api/exams/course/${courseId}/past-papers/restore`, {
      token: adminToken,
      body: restoreBody,
    });
    assert.equal(r1.status, 201);
    restoredTemplateId = String(r1.json.id);
    assert.equal(r1.json.paperKind, 'past_exam');
    assert.equal(r1.json.isPastExam, true);

    // Check completeness audit: detects missing numbers #3 & #4, retains out-of-scope #5, NEVER fabricates original duration/totalScore!
    const audit = r1.json.audit as Record<string, unknown>;
    assert.equal(audit.completenessStatus, 'partial');
    assert.ok((audit.missingNumbers as string[]).some((m) => m.includes('3')));
    assert.ok((audit.missingNumbers as string[]).some((m) => m.includes('4')));
    assert.equal(audit.outOfScopeCount, 1);
    assert.equal(audit.originalDurationMinutes, null, 'Unverified duration MUST stay null, never falsely shown as 120m');
    assert.equal(audit.originalTotalScore, null, 'Unverified original total score MUST stay null, never falsely shown as 100');
    assert.equal(audit.actualTotalScore, 10); // 2 + 2 + 6

    // Idempotent second restore creates 0 duplicate templates & 0 duplicate questions!
    const r2 = await apiReq('POST', `/api/exams/course/${courseId}/past-papers/restore`, {
      token: adminToken,
      body: restoreBody,
    });
    assert.equal(r2.status, 201);
    assert.equal(r2.json.id, restoredTemplateId, 'Re-restoring same material must update idempotently');

    const qCountAfter = (db.prepare('SELECT COUNT(*) AS c FROM questions WHERE course_id = ?').get(courseId) as { c: number }).c;
    assert.equal(qCountAfter, qCountBefore, 'Historical paper restoration must NEVER duplicate public questions');
  });

  test('3. Direct original-paper exam preserves exact order, raw numbers, sections, scores & out-of-scope questions, enforces anti-leakage during active exam, and isolates multi-user attempts', async () => {
    // Student A starts formal original-paper exam (0 AI tokens!)
    const startA = await apiReq('POST', `/api/exams/templates/${restoredTemplateId}/start`, {
      token: studentAToken,
      body: { timingMode: 'timed' },
    });
    assert.equal(startA.status, 201);
    assert.equal(startA.json.isPastExam, true);
    assert.equal(startA.json.generatedQuestionCount, 0);
    assert.equal(startA.json.generationTokens, 0);
    assert.equal(startA.json.totalScore, 10);
    const examAId = String(startA.json.id);

    const detailA = await apiReq('GET', `/api/exams/${examAId}`, { token: studentAToken });
    assert.equal(detailA.status, 200);
    assert.equal(detailA.json.isPastExam, true);
    assert.equal(detailA.json.originalFileBlockedDuringExam, true);

    const itemsA = detailA.json.items as Array<Record<string, unknown>>;
    assert.deepEqual(
      itemsA.map((i) => i.questionId),
      [q1Id, q2Id, q5OutOfScopeId],
      'Original paper order MUST be strictly preserved without shuffling or dropping out-of-scope questions'
    );
    assert.deepEqual(
      itemsA.map((i) => i.rawNumber),
      ['1', '2', '5']
    );
    assert.deepEqual(
      itemsA.map((i) => i.maxScore),
      [2, 2, 6]
    );
    assert.equal(itemsA[2].outOfScope, true, 'Out-of-scope question must be kept and explicitly flagged');

    // ANTI-LEAKAGE CHECK while Student A is taking the formal exam:
    const fileWhileTakingA = await apiReq('GET', `/api/exams/templates/${restoredTemplateId}/original-file`, {
      token: studentAToken,
    });
    assert.equal(fileWhileTakingA.status, 403, 'Answer-containing original PDF MUST be locked during active formal exam');

    const viewWhileTakingA = await apiReq('GET', `/api/exams/templates/${restoredTemplateId}/paper-view`, {
      token: studentAToken,
    });
    assert.equal(viewWhileTakingA.status, 200);
    assert.equal(viewWhileTakingA.json.originalFileBlockedDuringExam, true);
    assert.equal(((viewWhileTakingA.json.questions as Array<{ question: { answer: string } }>)[0]).question.answer, '');

    // Meanwhile Student B (NOT taking formal exam) CAN view the original PDF & structured answers!
    const fileForB = await apiReq('GET', `/api/exams/templates/${restoredTemplateId}/original-file`, {
      token: studentBToken,
    });
    assert.equal(fileForB.status, 200);
    assert.match(fileForB.contentType, /application\/pdf/);

    // Student A submits exam and gets graded -> anti-leakage lock releases cleanly!
    const subA = await apiReq('POST', `/api/exams/${examAId}/submit`, {
      token: studentAToken,
      body: {
        draftVersion: 0,
        items: [
          { id: itemsA[0].id, userAnswer: 'C' },
          { id: itemsA[1].id, userAnswer: 'B' },
          { id: itemsA[2].id, userAnswer: 'B' },
        ],
      },
    });
    assert.equal(subA.status, 200);

    const fileAfterSubmitA = await apiReq('GET', `/api/exams/templates/${restoredTemplateId}/original-file`, {
      token: studentAToken,
    });
    assert.equal(fileAfterSubmitA.status, 200, 'Original PDF must unlock immediately after exam submission');

    // Multi-user isolation: Student A sees 1 attempt / bestScore 10; Student B sees 0 attempts / null bestScore!
    const tplsA = (await apiReq('GET', `/api/exams/course/${courseId}/templates`, { token: studentAToken })).json as unknown as Array<Record<string, unknown>>;
    const tplsB = (await apiReq('GET', `/api/exams/course/${courseId}/templates`, { token: studentBToken })).json as unknown as Array<Record<string, unknown>>;
    const rowA = tplsA.find((t) => t.id === restoredTemplateId)!;
    const rowB = tplsB.find((t) => t.id === restoredTemplateId)!;
    assert.equal(rowA.myAttemptCount, 1);
    assert.equal(rowA.myBestScore, 10);
    assert.equal(rowB.myAttemptCount, 0);
    assert.equal(rowB.myBestScore, null);
  });

  test('4. Retroactively builds past-paper template from a previously bank_only published Smart Import job and supports admin reorder/metadata confirmation', async () => {
    // Create & publish a bank_only import job first
    const createJob = await apiReq('POST', '/api/question-import/jobs', {
      token: adminToken,
      body: {
        courseId,
        entryMode: 'text',
        sourceType: 'past_exam',
        examYear: '2024-2025',
        semester: '第1学期',
        paperName: '2024-2025计网期末A卷',
        paperVariant: 'A',
        publishMode: 'bank_only',
        aiCompleteExplanation: false,
        rawPastedText: [
          '1. OSPF 协议属于哪类路由协议？',
          'A. 距离向量  B. 链路状态  C. 路径向量  D. 静态路由',
          '答案：B',
          '2. BGP 协议使用的传输层协议是？',
          'A. UDP  B. TCP  C. ICMP  D. ARP',
          '答案：B',
        ].join('\n'),
      },
    });
    assert.equal(createJob.status, 201);
    const jobId = String((createJob.json.job as Record<string, unknown>).id);
    const pubJob = await apiReq('POST', `/api/question-import/jobs/${jobId}/publish`, {
      token: adminToken,
      body: { publishMode: 'bank_only' },
    });
    assert.equal(pubJob.status, 200);
    assert.equal(pubJob.json.publishedTemplateId, null);

    // Admin retroactively builds original paper template (0 tokens, reuses published questions!)
    const buildTpl = await apiReq('POST', `/api/exams/past-papers/from-import-job/${jobId}`, { token: adminToken });
    assert.equal(buildTpl.status, 201, `Unexpected response: ${JSON.stringify(buildTpl.json)}`);
    const newTplId = String(buildTpl.json.id);
    assert.equal(buildTpl.json.paperKind, 'past_exam');
    assert.equal(buildTpl.json.questionCount, 2);

    // Admin updates metadata (original duration 120m, total score 100) and reverses item order
    const origItems = buildTpl.json.questionItems as Array<{ questionId: string; rawNumber: string; maxScore: number }>;
    const upd = await apiReq('PUT', `/api/exams/templates/${newTplId}/past-paper`, {
      token: adminToken,
      body: {
        originalDurationMinutes: 120,
        originalTotalScore: 100,
        items: [
          { questionId: origItems[1].questionId, rawNumber: '1', sectionTitle: '一、单选题', maxScore: 50 },
          { questionId: origItems[0].questionId, rawNumber: '2', sectionTitle: '一、单选题', maxScore: 50 },
        ],
      },
    });
    assert.equal(upd.status, 200);
    const updAudit = upd.json.audit as Record<string, unknown>;
    assert.equal(updAudit.originalDurationMinutes, 120);
    assert.equal(updAudit.originalTotalScore, 100);
    assert.equal(updAudit.durationSource, 'manual_confirmed');
    assert.deepEqual(
      (upd.json.questionItems as Array<{ questionId: string }>).map((x) => x.questionId),
      [origItems[1].questionId, origItems[0].questionId]
    );
  });

  test('5. [State Isolation & Refresh Recovery] Past-paper normal/skim filters, multi-year A/B progress & refresh recovery stay strictly isolated from normal drill and across accounts', () => {
    const mem = new Map<string, string>();
    const storage: PastPaperStorageAdapter = {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => {
        mem.set(k, v);
      },
    };

    const makeMockQuestion = (id: string, stem: string): Question => ({
      id,
      courseId,
      chapterId: null,
      source: 'extracted_past_exam',
      type: 'single_choice',
      difficulty: 'medium',
      stem,
      options: ['A. 1', 'B. 2'],
      answer: 'A',
      rubric: [],
      explanation: '',
      knowledgePoints: [],
      tags: [],
      verifiedStatus: 'human_verified',
      verifyNote: '',
      scopeStatus: 'in_scope',
      isAiGenerated: false,
      sourceBasis: '',
      commonMistake: '',
      createdAt: nowIso(),
    });

    const slots: PastPaperSlot[] = [
      {
        status: 'ok',
        order: 1,
        rawNumber: '1',
        sectionTitle: '单选题',
        maxScore: 2,
        scoreSource: 'original_paper',
        originalScore: 2,
        outOfScope: false,
        question: makeMockQuestion('p-q1', '原卷第1题'),
      },
      {
        status: 'missing',
        order: 2,
        rawNumber: '2',
        sectionTitle: '单选题',
        maxScore: 2,
        scoreSource: 'original_paper',
        originalScore: 2,
        questionId: 'p-q2-missing',
        missingReason: '缺失占位',
      },
      {
        status: 'ok',
        order: 3,
        rawNumber: '3',
        sectionTitle: '单选题',
        maxScore: 2,
        scoreSource: 'estimated_by_type',
        originalScore: null,
        outOfScope: false,
        question: makeMockQuestion('p-q3', '原卷第3题'),
      },
    ];

    // 1) Entering a past paper after normal drill had "wrong only" / skim had "weak only":
    //    default past-paper state is ALWAYS complete paper (`scopeFilter='all'`, `skimFilter='all'`)!
    const fresh2022A = loadPastPaperProgress(studentAId, courseId, 'tpl-2022-A', 'normal', storage);
    assert.equal(fresh2022A.scopeFilter, 'all');
    assert.equal(fresh2022A.skimFilter, 'all');
    assert.equal(fresh2022A.typeFilter, 'all');
    assert.equal(fresh2022A.searchKeyword, '');

    const shownAll = filterPastPaperSlots(slots, {
      mode: 'normal',
      scopeFilter: fresh2022A.scopeFilter,
      skimFilter: fresh2022A.skimFilter,
      typeFilter: fresh2022A.typeFilter,
      searchKeyword: fresh2022A.searchKeyword,
      results: {},
      skimRecords: {},
    });
    assert.equal(shownAll.length, 3, 'Unfiltered past paper must show ALL slots including missing placeholders');
    assert.equal(shownAll[1].status, 'missing');

    // 2) Skim mode default on another paper (2023 B) also starts unfiltered (`all`)
    const fresh2023BSkim = loadPastPaperProgress(studentAId, courseId, 'tpl-2023-B', 'skim', storage);
    assert.equal(fresh2023BSkim.skimFilter, 'all');
    const shownSkimAll = filterPastPaperSlots(slots, {
      mode: 'skim',
      scopeFilter: 'all',
      skimFilter: fresh2023BSkim.skimFilter,
      typeFilter: 'all',
      searchKeyword: '',
      results: {},
      skimRecords: {},
    });
    assert.equal(shownSkimAll.length, 3);

    // 3) User actively opts into a filter inside 2022 A and advances to slot #3 (p-q3) -> refresh restores exact slot!
    savePastPaperProgress(
      studentAId,
      courseId,
      'tpl-2022-A',
      'normal',
      { currentSlotKey: getSlotKey(slots[2]), navPage: 0, scopeFilter: 'unanswered' },
      storage
    );
    // Meanwhile 2022 B and 2023 A and Student B remain 100% independent!
    savePastPaperProgress(
      studentAId,
      courseId,
      'tpl-2022-B',
      'normal',
      { currentSlotKey: getSlotKey(slots[0]), navPage: 0, scopeFilter: 'all' },
      storage
    );
    savePastPaperProgress(
      studentAId,
      courseId,
      'tpl-2022-A',
      'skim',
      { currentSlotKey: getSlotKey(slots[1]), navPage: 0, skimFilter: 'all' },
      storage
    );

    const restored2022ANormal = loadPastPaperProgress(studentAId, courseId, 'tpl-2022-A', 'normal', storage);
    const restored2022BNormal = loadPastPaperProgress(studentAId, courseId, 'tpl-2022-B', 'normal', storage);
    const restored2022ASkim = loadPastPaperProgress(studentAId, courseId, 'tpl-2022-A', 'skim', storage);
    const restoredStudentB = loadPastPaperProgress(studentBId, courseId, 'tpl-2022-A', 'normal', storage);

    assert.equal(restored2022ANormal.currentSlotKey, 'p-q3');
    assert.equal(restored2022ANormal.scopeFilter, 'unanswered');
    assert.equal(restored2022BNormal.currentSlotKey, 'p-q1');
    assert.equal(restored2022BNormal.scopeFilter, 'all');
    assert.equal(restored2022ASkim.currentSlotKey, getSlotKey(slots[1]));
    assert.equal(restoredStudentB.currentSlotKey, null, 'Student B must never see Student A past-paper progress');

    // Verify DrillView uses exact template loading (`getPastPaperView`) instead of full-course bank fetch & filter(Boolean)
    const drillSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/DrillView.tsx'), 'utf-8');
    assert.match(drillSrc, /examApi\.getPastPaperView\(fixedPaperSession\.templateId\)/);
    assert.doesNotMatch(drillSrc, /fixedPaperSession\.questionItems[\s\S]{0,160}\.filter\(\(q\): q is Question => Boolean\(q\)\)/);
  });

  test('6. [50-Question Paper Missing 2 Questions] Exact slot placeholders preserved (no silent skip/renumber/AI fill), pre-exam blocks without allowPartial and marks partial exam cleanly', async () => {
    const now = nowIso();
    const fiftyIds: string[] = [];
    const insQ = db.prepare(`
      INSERT INTO questions (
        id, course_id, type, difficulty, stem, options_json, answer, explanation,
        source, is_ai_generated, visibility, quality_status, verified_status,
        scope_status, source_basis, stem_hash, created_at
      ) VALUES (?, ?, 'single_choice', 'medium', ?, '["A. 1","B. 2","C. 3","D. 4"]', 'A', '解析',
        'extracted_past_exam', 0, 'public', 'human_verified', 'human_verified', 'in_scope', '50题原卷', ?, ?)
    `);
    for (let i = 1; i <= 50; i++) {
      const qid = uid();
      fiftyIds.push(qid);
      insQ.run(qid, courseId, `50题原卷第${i}题题干内容`, computeStemHash(`50q-${i}-${qid}`), now);
    }

    const restore50 = await apiReq('POST', `/api/exams/course/${courseId}/past-papers/restore`, {
      token: adminToken,
      body: {
        title: '2025年完整50题真题卷（缺题核验）',
        examYear: '2025',
        semester: '第1学期',
        schoolName: '山西大学',
        paperVariant: 'A',
        originalTotalScore: 100,
        originalDurationMinutes: 120,
        expectedQuestionCount: 50,
        items: fiftyIds.map((qid, idx) => ({
          questionId: qid,
          rawNumber: String(idx + 1),
          sectionTitle: '一、选择题',
          maxScore: 2,
          scoreSource: 'original_paper',
        })),
      },
    });
    assert.equal(restore50.status, 201);
    const tpl50Id = String(restore50.json.id);

    // Disable #12 and delete #37 from DB -> 2 missing out of 50!
    db.prepare("UPDATE questions SET quality_status = 'disabled' WHERE id = ?").run(fiftyIds[11]);
    db.prepare('DELETE FROM questions WHERE id = ?').run(fiftyIds[36]);

    // paper-view MUST return all 50 slots with #12 and #37 as explicit `missing` placeholders!
    const view50 = await apiReq('GET', `/api/exams/templates/${tpl50Id}/paper-view`, { token: studentAToken });
    assert.equal(view50.status, 200);
    const slots = view50.json.slots as Array<Record<string, unknown>>;
    const missingItems = view50.json.missingItems as Array<Record<string, unknown>>;
    const integrity = view50.json.integrityCheck as Record<string, unknown>;

    assert.equal(slots.length, 50, 'All 50 original slots must be preserved without silent drop');
    assert.equal(slots[11].status, 'missing');
    assert.equal(slots[11].rawNumber, '12');
    assert.equal(slots[36].status, 'missing');
    assert.equal(slots[36].rawNumber, '37');
    assert.equal(slots[49].status, 'ok');
    assert.equal(slots[49].rawNumber, '50', 'Question #50 MUST keep rawNumber 50 and NEVER renumber to 48');
    assert.equal(missingItems.length, 2);
    assert.equal(integrity.availableCount, 48);
    assert.equal(integrity.missingSlotCount, 2);
    assert.deepEqual(integrity.missingSlotNumbers, ['第12题', '第37题']);
    assert.equal(integrity.isPartialPaper, true);

    // Starting exam WITHOUT allowPartial MUST reject with 409 naming the missing numbers!
    const blockedStart = await apiReq('POST', `/api/exams/templates/${tpl50Id}/start`, {
      token: studentAToken,
      body: { timingMode: 'timed' },
    });
    assert.equal(blockedStart.status, 409);
    assert.equal(blockedStart.json.code, 'TEMPLATE_PARTIAL_MISSING_QUESTIONS');
    assert.match(String(blockedStart.json.error), /第12题/);
    assert.match(String(blockedStart.json.error), /第37题/);

    // Starting exam WITH allowPartial: true succeeds with 48 available questions, 0 AI fill, exact raw numbers & partial flag!
    const partialStart = await apiReq('POST', `/api/exams/templates/${tpl50Id}/start`, {
      token: studentAToken,
      body: { timingMode: 'timed', allowPartial: true },
    });
    assert.equal(partialStart.status, 201);
    assert.equal(partialStart.json.questionCount, 48);
    assert.equal(partialStart.json.generatedQuestionCount, 0);
    assert.equal(partialStart.json.isPartialPaper, true);
    assert.equal(partialStart.json.originalTotalScore, 100);
    assert.equal(partialStart.json.totalScore, 96);
    assert.equal(partialStart.json.missingQuestionCount, 2);

    const examDetail = await apiReq('GET', `/api/exams/${String(partialStart.json.id)}`, { token: studentAToken });
    assert.equal(examDetail.status, 200);
    assert.equal(examDetail.json.isPartialPaper, true);
    assert.equal(examDetail.json.originalTotalScore, 100);
    const examItems = examDetail.json.items as Array<{ rawNumber: string }>;
    assert.equal(examItems[10].rawNumber, '11');
    assert.equal(examItems[11].rawNumber, '13', 'Original numbering must skip missing #12 without renumbering #13 to #12');
    assert.equal(examItems[47].rawNumber, '50');
  });

  test('7. [Score Provenance Round-Trip] Estimated and no-score items NEVER turn into original_paper on re-read or metadata re-save', async () => {
    // Legacy JSON row that only stored fallback maxScore without `score` or `scoreSource`
    const parsedLegacy = parseTemplateQuestionEntries(
      JSON.stringify([
        { questionId: q1Id, maxScore: 2, type: 'single_choice', rawNumber: '1' },
        { questionId: q2Id, maxScore: 5, score: 5, type: 'short_answer', rawNumber: '2' },
      ])
    );
    assert.equal(parsedLegacy[0].scoreSource, 'estimated_by_type', 'Fallback maxScore without explicit score MUST stay estimated_by_type');
    assert.equal(parsedLegacy[0].score, undefined);
    assert.equal(parsedLegacy[1].scoreSource, 'original_paper');
    assert.equal(parsedLegacy[1].score, 5);

    // Save a template with mixed score sources: original_paper, manual_confirmed, estimated_by_type, none
    const resSave = await apiReq('POST', `/api/exams/course/${courseId}/past-papers/restore`, {
      token: adminToken,
      body: {
        title: '分值来源核验原卷',
        examYear: '2019-2020',
        semester: '第2学期',
        schoolName: '山西大学',
        paperVariant: 'B',
        items: [
          { questionId: q1Id, rawNumber: '1', maxScore: 4, scoreSource: 'original_paper' },
          { questionId: q2Id, rawNumber: '2', maxScore: null, scoreSource: 'estimated_by_type' },
          { questionId: q5OutOfScopeId, rawNumber: '3', maxScore: null, scoreSource: 'none' },
          { questionId: qOtherVariantId, rawNumber: '4', maxScore: 6, scoreSource: 'manual_confirmed' },
        ],
      },
    });
    assert.equal(resSave.status, 201);
    const scoreTplId = String(resSave.json.id);

    // Re-save metadata (title only, passing unchanged items) -> sources MUST remain 100% faithful!
    const itemsBefore = resSave.json.questionItems as Array<Record<string, unknown>>;
    const resUpdate = await apiReq('PUT', `/api/exams/templates/${scoreTplId}/past-paper`, {
      token: adminToken,
      body: {
        title: '分值来源核验原卷（二次保存）',
        items: itemsBefore.map((it) => ({
          questionId: it.questionId,
          rawNumber: it.rawNumber,
          sectionTitle: it.sectionTitle,
          maxScore: it.scoreSource === 'none' ? null : it.maxScore,
        })),
      },
    });
    assert.equal(resUpdate.status, 200);
    assert.equal(resUpdate.json.id, scoreTplId, 'Updating template without sourceMaterialId/importJobId MUST update in-place, not duplicate');

    const itemsAfter = resUpdate.json.questionItems as Array<Record<string, unknown>>;
    assert.deepEqual(
      itemsAfter.map((x) => x.scoreSource),
      ['original_paper', 'estimated_by_type', 'none', 'manual_confirmed']
    );
    assert.equal(itemsAfter[2].maxScore, 0);

    const audit = resUpdate.json.audit as Record<string, unknown>;
    assert.equal(audit.confirmedScoreSum, 10); // 4 + 6
    assert.equal(audit.estimatedScoreSum, 2); // default single_choice estimate = 2
    assert.equal(audit.actualTotalScore, 12);
    assert.equal(audit.originalScoreItemCount, 1);
    assert.equal(audit.manualConfirmedScoreItemCount, 1);
    assert.equal(audit.estimatedScoreItemCount, 1);
    assert.equal(audit.noScoreItemCount, 1);
    assert.equal(audit.totalScoreSource, 'estimated');
  });

  test('8. [Multi-Attempt Independence, Multi-Student Isolation, Legacy Template Upgrade & Bank Year/Variant Discovery]', async () => {
    // 1) Student A takes restoredTemplateId a SECOND time with a lower score (4 vs previous 10) -> both attempts kept independently!
    const startA2 = await apiReq('POST', `/api/exams/templates/${restoredTemplateId}/start`, {
      token: studentAToken,
      body: { timingMode: 'untimed' },
    });
    assert.equal(startA2.status, 201);
    const examA2Id = String(startA2.json.id);
    const detA2 = await apiReq('GET', `/api/exams/${examA2Id}`, { token: studentAToken });
    const itemsA2 = detA2.json.items as Array<{ id: string }>;
    await apiReq('POST', `/api/exams/${examA2Id}/submit`, {
      token: studentAToken,
      body: {
        draftVersion: 0,
        items: [
          { id: itemsA2[0].id, userAnswer: 'C' }, // +2
          { id: itemsA2[1].id, userAnswer: 'B' }, // +2
          { id: itemsA2[2].id, userAnswer: 'A' }, // wrong (0/6)
        ],
      },
    });

    // Student B takes the exact same paper and scores 2 -> strictly isolated from Student A!
    const startB1 = await apiReq('POST', `/api/exams/templates/${restoredTemplateId}/start`, {
      token: studentBToken,
      body: { timingMode: 'untimed' },
    });
    assert.equal(startB1.status, 201);
    const examB1Id = String(startB1.json.id);
    const detB1 = await apiReq('GET', `/api/exams/${examB1Id}`, { token: studentBToken });
    const itemsB1 = detB1.json.items as Array<{ id: string }>;
    await apiReq('POST', `/api/exams/${examB1Id}/submit`, {
      token: studentBToken,
      body: {
        draftVersion: 0,
        items: [
          { id: itemsB1[0].id, userAnswer: 'C' }, // +2
          { id: itemsB1[1].id, userAnswer: 'A' }, // wrong
          { id: itemsB1[2].id, userAnswer: 'A' }, // wrong
        ],
      },
    });

    const tplsA = (await apiReq('GET', `/api/exams/course/${courseId}/templates`, { token: studentAToken })).json as unknown as Array<Record<string, unknown>>;
    const tplsB = (await apiReq('GET', `/api/exams/course/${courseId}/templates`, { token: studentBToken })).json as unknown as Array<Record<string, unknown>>;
    const rowA = tplsA.find((t) => t.id === restoredTemplateId)!;
    const rowB = tplsB.find((t) => t.id === restoredTemplateId)!;
    assert.equal(rowA.myAttemptCount, 2);
    assert.equal(rowA.myBestScore, 10);
    assert.equal(rowB.myAttemptCount, 1);
    assert.equal(rowB.myBestScore, 2);

    // Student B CANNOT view Student A's exam record!
    const crossRead = await apiReq('GET', `/api/exams/${examA2Id}`, { token: studentBToken });
    assert.equal(crossRead.status, 403);

    // 2) Legacy upgraded template (old source_mode='shared_bank' with past provenance) + historical exam stays readable,
    //    while AI mock template stays NOT past_exam!
    const now = nowIso();
    const legacyPastTplId = uid();
    const aiMockTplId = uid();
    db.prepare(`
      INSERT INTO exam_templates (
        id, course_id, title, description, question_items_json, blueprint_json,
        duration_minutes, total_score, difficulty_label, scope_coverage_json,
        source_mode, paper_kind, verified_status, creator_user_id, usage_count, created_at, updated_at
      ) VALUES
        (?, ?, '旧版共享真题模板 2021-2022 A卷', '', ?, '{}', 120, 4, 'medium', ?, 'shared_bank', 'hybrid', 'human_verified', ?, 1, ?, ?),
        (?, ?, 'AI 智能模拟卷 #1', '', ?, '{}', 120, 4, 'medium', '{}', 'ai_fresh', 'ai_fresh', 'human_verified', ?, 0, ?, ?)
    `).run(
      legacyPastTplId,
      courseId,
      JSON.stringify([{ questionId: q1Id, maxScore: 2, score: 2 }, { questionId: q2Id, maxScore: 2, score: 2 }]),
      JSON.stringify({ examYear: '2021-2022', paperVariant: 'A', importJobId: 'legacy-job-01' }),
      adminId,
      now,
      now,
      aiMockTplId,
      courseId,
      JSON.stringify([{ questionId: q1Id, maxScore: 2 }]),
      adminId,
      now,
      now
    );

    const histExamId = uid();
    db.prepare(`
      INSERT INTO exams (id, user_id, course_id, title, mode, status, total_score, earned_score, duration_minutes, template_id, started_at, submitted_at)
      VALUES (?, ?, ?, '旧版共享真题历史考试', 'mock_exam', 'graded', 4, 4, 120, ?, ?, ?)
    `).run(histExamId, studentAId, courseId, legacyPastTplId, now, now);

    const allTpls = (await apiReq('GET', `/api/exams/course/${courseId}/templates`, { token: studentAToken })).json as unknown as Array<Record<string, unknown>>;
    const upgradedPast = allTpls.find((t) => t.id === legacyPastTplId)!;
    const aiMock = allTpls.find((t) => t.id === aiMockTplId)!;
    assert.equal(upgradedPast.paperKind, 'past_exam');
    assert.equal(upgradedPast.isPastExam, true);
    assert.equal(aiMock.paperKind, 'ai_fresh');
    assert.equal(aiMock.isPastExam, false);

    const histExamDetail = await apiReq('GET', `/api/exams/${histExamId}`, { token: studentAToken });
    assert.equal(histExamDetail.status, 200);
    assert.equal(histExamDetail.json.isPastExam, true);
    assert.equal(histExamDetail.json.earnedScore, 4);

    // 3) Case E: Discover public extracted_past_exam questions grouped by (year, semester, school, A/B) without a material file!
    const bankQ1 = uid();
    const bankQ2 = uid();
    const aiTrapQ = uid();
    const insBankQ = db.prepare(`
      INSERT INTO questions (
        id, course_id, type, difficulty, stem, options_json, answer, explanation,
        source, is_ai_generated, visibility, quality_status, verified_status,
        scope_status, source_basis, stem_hash, created_at
      ) VALUES (?, ?, 'single_choice', 'medium', ?, '["A.1","B.2"]', 'A', '解析',
        ?, ?, 'public', 'human_verified', 'human_verified', 'in_scope', ?, ?, ?)
    `);
    insBankQ.run(bankQ1, courseId, '2020-2021 第2学期 山西大学 A卷 真题第1题', 'extracted_past_exam', 0, '山西大学 2020-2021 第2学期 A卷 单选第1题（3分）', computeStemHash('b-2020-1'), now);
    insBankQ.run(bankQ2, courseId, '2020-2021 第2学期 山西大学 A卷 真题第4题', 'extracted_past_exam', 0, '山西大学 2020-2021 第2学期 A卷 单选第4题', computeStemHash('b-2020-4'), now);
    insBankQ.run(aiTrapQ, courseId, 'AI生成干扰题', 'ai_generated', 1, '山西大学 2020-2021 第2学期 A卷 单选第2题', computeStemHash('b-ai-trap'), now);

    const scanBank = await apiReq('GET', `/api/exams/course/${courseId}/past-papers/candidates`, { token: adminToken });
    assert.equal(scanBank.status, 200);
    const bankCand = (scanBank.json.candidates as Array<Record<string, unknown>>).find(
      (c) => String(c.candidateKey).startsWith('bank:') && c.examYear === '2020-2021' && c.paperVariant === 'A'
    );
    assert.ok(bankCand, 'Should group public extracted_past_exam questions by (year, semester, school, A/B)');
    assert.equal(bankCand.matchedQuestionCount, 2, 'MUST exclude AI-generated questions from past-paper candidate grouping');
    const previewAudit = bankCand.previewAudit as Record<string, unknown>;
    assert.equal(previewAudit.explicitScoreCount, 1);
    assert.equal(previewAudit.estimatedScoreCount, 1);
    assert.equal(previewAudit.confirmedScoreSum, 3);
    assert.ok((previewAudit.missingNumbers as string[]).length >= 2, 'Preview audit should flag missing #2 and #3');
  });

  test('10. Supports paperSourceCategory (textbook_paper/teacher_paper/practice_set) and idempotent templateKey recovery with zero duplicate questions', async () => {
    const qCountBefore = (db.prepare('SELECT COUNT(*) AS c FROM questions').get() as { c: number }).c;

    // 1) Restore a textbook_paper via API
    const tbRes = await apiReq('POST', `/api/exams/course/${courseId}/past-papers/restore`, {
      token: adminToken,
      body: {
        title: '《计算机网络》教材配套试卷 1',
        paperSourceCategory: 'textbook_paper',
        schoolName: '教材配套60套题库',
        originalTotalScore: 100,
        originalDurationMinutes: null,
        expectedQuestionCount: 2,
        completenessStatus: 'complete',
        items: [
          { questionId: q1Id, rawNumber: '1', sectionTitle: '一、单项选择题（20分，每题1分）', maxScore: 1, scoreSource: 'original_paper' },
          { questionId: q2Id, rawNumber: '2', sectionTitle: '一、单项选择题（20分，每题1分）', maxScore: 1, scoreSource: 'original_paper' },
        ],
      },
    });
    assert.equal(tbRes.status, 201);
    assert.equal(tbRes.json.paperSourceCategory, 'textbook_paper');
    assert.equal(tbRes.json.isPastExam, true);
    const tbId = String(tbRes.json.id);

    // 2) Update paperSourceCategory to teacher_paper via PUT
    const updRes = await apiReq('PUT', `/api/exams/templates/${tbId}/past-paper`, {
      token: adminToken,
      body: { paperSourceCategory: 'teacher_paper' },
    });
    assert.equal(updRes.status, 200);
    assert.equal(updRes.json.paperSourceCategory, 'teacher_paper');

    // 3) Idempotent recovery via service with templateKey twice creates only 1 template and 0 new questions
    const { restoreHistoricalPaperTemplateByAdmin } = await import('../modules/exam/pastPaper.service.ts');
    const adminRow = db.prepare("SELECT id, username, display_name, role FROM users WHERE role = 'admin' LIMIT 1").get() as {
      id: string;
      username: string;
      display_name: string;
      role: 'admin';
    };
    const adminUser = { id: adminRow.id, username: adminRow.username, displayName: adminRow.display_name, role: 'admin' as const };
    const tplsBefore = (db.prepare('SELECT COUNT(*) AS c FROM exam_templates').get() as { c: number }).c;

    const first = restoreHistoricalPaperTemplateByAdmin(adminUser, {
      templateKey: 'idempotent_test_practice_set_1',
      courseId,
      title: '成套练习测试卷',
      paperSourceCategory: 'practice_set',
      originalTotalScore: null,
      originalDurationMinutes: null,
      completenessStatus: 'needs_manual_confirm',
      items: [
        { questionId: q1Id, rawNumber: '1', sectionTitle: '一、单选题', maxScore: null, scoreSource: 'estimated_by_type' },
        { questionId: q2Id, rawNumber: '2', sectionTitle: '一、单选题', maxScore: null, scoreSource: 'estimated_by_type' },
      ],
    });
    const second = restoreHistoricalPaperTemplateByAdmin(adminUser, {
      templateKey: 'idempotent_test_practice_set_1',
      courseId,
      title: '成套练习测试卷',
      paperSourceCategory: 'practice_set',
      originalTotalScore: null,
      originalDurationMinutes: null,
      completenessStatus: 'needs_manual_confirm',
      items: [
        { questionId: q1Id, rawNumber: '1', sectionTitle: '一、单选题', maxScore: null, scoreSource: 'estimated_by_type' },
        { questionId: q2Id, rawNumber: '2', sectionTitle: '一、单选题', maxScore: null, scoreSource: 'estimated_by_type' },
      ],
    });

    assert.equal(first.id, second.id, 'Re-running recovery with the same templateKey MUST update in-place without duplicates');
    assert.equal(second.paperSourceCategory, 'practice_set');
    const tplsAfter = (db.prepare('SELECT COUNT(*) AS c FROM exam_templates').get() as { c: number }).c;
    const qCountAfter = (db.prepare('SELECT COUNT(*) AS c FROM questions').get() as { c: number }).c;
    assert.equal(tplsAfter, tplsBefore + 1);
    assert.equal(qCountAfter, qCountBefore, 'Historical template recovery MUST NEVER insert duplicate questions');

    // 4) Student can directly start a textbook/practice_set paper with 0 AI tokens!
    const startPractice = await apiReq('POST', `/api/exams/templates/${second.id}/start`, {
      token: studentAToken,
      body: { timingMode: 'untimed', allowPartial: true },
    });
    assert.equal(startPractice.status, 201);
    assert.equal(startPractice.json.reusedQuestionCount, 2);
    assert.equal(startPractice.json.generatedQuestionCount, 0);
    assert.equal(startPractice.json.generationTokens, 0);
  });
});
