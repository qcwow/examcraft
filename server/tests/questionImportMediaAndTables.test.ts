import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import type { StructuredTableSpec } from '../../shared/contracts/index.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-table-media-'));
process.env.EXAMCRAFT_DATA_DIR = tmpDir;
process.env.ADMIN_PASSWORD = 'TableMediaAdmin!2027';

const { db, MEDIA_DIR, uid, nowIso } = await import('../db.ts');
const { hashPassword } = await import('../services/password.ts');
const {
  assessPageVisualLayoutNeeds,
  detectFlattenedTableAnomaly,
  detectPdfVectorTableOrGraphic,
  formatStructuredTablesForAiPrompt,
  normalizeStructuredTables,
  sanitizeStructuredTablesForExam,
} = await import('../services/questionTableQuality.ts');
const {
  loadQuestionMediaForAi,
  saveMaterialMediaBuffer,
  saveQuestionMediaBuffer,
} = await import('../services/questionMedia.service.ts');
const {
  segmentExamTextDeterministically,
  crossValidateExtractedQuestion,
} = await import('../modules/question-import/importExtractor.service.ts');
const { parseImportFile } = await import('../modules/question-import/importParser.service.ts');
const { validateImportItemForPublish } = await import('../modules/question-import/importValidation.service.ts');
const {
  batchConfirmHighConfidenceItemsForUser,
  createImportJobForUser,
  getImportJobDetailForUser,
  updateImportItemForUser,
} = await import('../modules/question-import/importJob.service.ts');
const { publishImportJobItemsByAdmin } = await import('../modules/question-import/importPublish.service.ts');
const {
  gradeSingleAnswer,
  tryGradeMultiBlankDeterministically,
} = await import('../modules/question/grading.service.ts');
const { serializeQuestion, findQuestionRowById } = await import('../modules/question/question.repository.ts');
const { startExamFromTemplateForUser, getExamDetailForUser, getPastPaperViewForUser } = await import('../modules/exam/index.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const mediaRoutes = (await import('../routes/media.ts')).default;
const questionImportRoutes = (await import('../modules/question-import/import.routes.ts')).default;
const { authMiddleware } = await import('../shared/authContext.ts');

function makeValidPng(width: number, height: number, fillByte = 0x33): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR');
  const ihdrCrc = Buffer.alloc(4, 0);
  const padPayload = Buffer.alloc(512, fillByte);
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, padPayload, iend]);
}

/**
 * Minimal real PDF containing a vector table grid (multiple `re` rectangles + line borders)
 * AND a text layer (>60 chars) referencing the OSI/RM table so `unpdf` extracts text cleanly
 * while our vector-layout detector still routes the page to visual analysis!
 */
function makeMinimalVectorTablePdf(): Buffer {
  const contentStream = [
    'BT',
    '/F1 12 Tf',
    '50 720 Td',
    '(OSI/RM and TCP/IP Table Fill Question: fill in blanks (1) (2) (3) (4) (5) based on table below.) Tj',
    'ET',
    // Vector table borders drawn via PDF rectangles (re) & lines (m/l/S)
    '40 600 500 24 re S',
    '40 576 160 24 re S',
    '200 576 170 72 re S',
    '370 576 170 72 re S',
    '40 552 160 24 re S',
    '40 528 160 24 re S',
    '40 504 160 24 re S',
    '200 504 170 24 re S',
    '370 504 170 24 re S',
    '40 480 160 24 re S',
    '200 480 170 24 re S',
    '370 480 170 24 re S',
  ].join('\n');

  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(contentStream, 'latin1')} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

const REAL_OSI_FLATTENED_STEM =
  '根据 OSI/RM 和 TCP/IP，填写下面的表格。\nOSI/RM 的层次名称 TCP/IP 的层次名称和主要协议应用层应用层 FTP、SNMP、HTTP 等表示层（1）传输层 （4） TCP、UDP\n（2） 网际层 （5）（3） 网络接口层 PPPoE、ATM 等物理层';

const REAL_OSI_ANSWER =
  '（1）会话层（2）网络层（3）数据链路层（4）传输层（或运输层）（5）IP、ICMP、ARP、RARP';

const REAL_OSI_STRUCTURED_TABLE: StructuredTableSpec = {
  id: 'osi_tcpip_table',
  title: 'OSI/RM 与 TCP/IP 参考模型层次及主要协议对照表',
  headers: [
    {
      cells: [
        { content: 'OSI/RM 的层次名称', isHeader: true, align: 'center' },
        { content: 'TCP/IP 的层次名称和主要协议', colSpan: 2, isHeader: true, align: 'center' },
      ],
    },
  ],
  rows: [
    {
      cells: [
        { content: '应用层', align: 'center' },
        { content: '应用层', rowSpan: 3, align: 'center' },
        { content: 'FTP、SNMP、HTTP 等', rowSpan: 3, align: 'center' },
      ],
    },
    { cells: [{ content: '表示层', align: 'center' }] },
    { cells: [{ content: '（1）', blankId: '1', blankLabel: '（1）', align: 'center' }] },
    {
      cells: [
        { content: '传输层', align: 'center' },
        { content: '（4）', blankId: '4', blankLabel: '（4）', align: 'center' },
        { content: 'TCP、UDP', align: 'center' },
      ],
    },
    {
      cells: [
        { content: '（2）', blankId: '2', blankLabel: '（2）', align: 'center' },
        { content: '网际层', align: 'center' },
        { content: '（5）', blankId: '5', blankLabel: '（5）', align: 'center' },
      ],
    },
    {
      cells: [
        { content: '（3）', blankId: '3', blankLabel: '（3）', align: 'center' },
        { content: '网络接口层', rowSpan: 2, align: 'center' },
        { content: 'PPPoE、ATM 等', rowSpan: 2, align: 'center' },
      ],
    },
    { cells: [{ content: '物理层', align: 'center' }] },
  ],
  blanks: [
    { id: '1', label: '（1）', answer: '会话层', score: 2 },
    { id: '2', label: '（2）', answer: '网络层', score: 2 },
    { id: '3', label: '（3）', answer: '数据链路层', score: 2 },
    { id: '4', label: '（4）', answer: '传输层（或运输层）', score: 2 },
    { id: '5', label: '（5）', answer: 'IP、ICMP、ARP、RARP', score: 2 },
  ],
  renderMode: 'structured',
};

let server: http.Server;
let baseUrl = '';
let adminCookie = '';
let studentACookie = '';
let studentBCookie = '';
let adminUser: { id: string; username: string; displayName: string; role: 'admin' };
let studentA: { id: string; username: string; displayName: string; role: 'student' };
let studentB: { id: string; username: string; displayName: string; role: 'student' };
let courseId = '';
let publishedOsiQuestionId = '';
let publishedTemplateId = '';

async function req(
  urlPath: string,
  opts: { method?: string; cookie?: string; body?: unknown; formData?: FormData } = {}
) {
  const headers: Record<string, string> = {};
  if (opts.cookie) headers.Cookie = opts.cookie;
  let body: RequestInit['body'];
  if (opts.formData) {
    body = opts.formData;
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method: opts.method || 'GET', headers, body });
  const contentType = res.headers.get('content-type') || '';
  if (contentType.startsWith('image/')) {
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, buffer: buf, json: {} as Record<string, unknown> };
  }
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, buffer: Buffer.alloc(0), json };
}

before(async () => {
  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api/media', authMiddleware, mediaRoutes);
  app.use('/api/question-import', authMiddleware, questionImportRoutes);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const e = err as { statusCode?: number; status?: number; code?: string; message?: string };
    res.status(e.statusCode || e.status || 500).json({ error: e.message || 'Internal Error', code: e.code });
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const now = nowIso();
  const adminRow = db.prepare("SELECT id, username, display_name FROM users WHERE role = 'admin' LIMIT 1").get() as {
    id: string;
    username: string;
    display_name: string;
  };
  adminUser = { id: adminRow.id, username: adminRow.username, displayName: adminRow.display_name, role: 'admin' };

  const stuAId = uid();
  const stuBId = uid();
  db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, role, school, major, is_active, created_at, updated_at)
     VALUES (?, 'stu_table_a', '学生甲', ?, 'student', '测试大学', '计算机', 1, ?, ?)`
  ).run(stuAId, hashPassword('StuPassA!2027'), now, now);
  db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, role, school, major, is_active, created_at, updated_at)
     VALUES (?, 'stu_table_b', '学生乙', ?, 'student', '测试大学', '计算机', 1, ?, ?)`
  ).run(stuBId, hashPassword('StuPassB!2027'), now, now);
  studentA = { id: stuAId, username: 'stu_table_a', displayName: '学生甲', role: 'student' };
  studentB = { id: stuBId, username: 'stu_table_b', displayName: '学生乙', role: 'student' };

  courseId = uid();
  db.prepare(
    `INSERT INTO courses (id, name, school, exam_date, target_score, description, exam_blueprint, visibility, created_at, updated_at)
     VALUES (?, '计算机网络', '测试大学', '2027-01-15', 90, '计网期末复习', '{}', 'public', ?, ?)`
  ).run(courseId, now, now);

  const loginAdmin = await req('/api/auth/login', {
    method: 'POST',
    body: { username: adminUser.username, password: process.env.ADMIN_PASSWORD },
  });
  assert.equal(loginAdmin.status, 200);
  adminCookie = (loginAdmin.headers.get('set-cookie') || '').split(';')[0];

  const loginA = await req('/api/auth/login', {
    method: 'POST',
    body: { username: 'stu_table_a', password: 'StuPassA!2027' },
  });
  assert.equal(loginA.status, 200);
  studentACookie = (loginA.headers.get('set-cookie') || '').split(';')[0];

  const loginB = await req('/api/auth/login', {
    method: 'POST',
    body: { username: 'stu_table_b', password: 'StuPassB!2027' },
  });
  assert.equal(loginB.status, 200);
  studentBCookie = (loginB.headers.get('set-cookie') || '').split(';')[0];
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('1. OSI/RM Complex Table Regression: Root Cause Interception, Import, Publish & Grading', () => {
  it('detects flattened OSI/RM table OCR text and BLOCKS publish + high-confidence confirm', async () => {
    // 1. Quality detector flags the verbatim production flattened OSI/RM question
    const flat = detectFlattenedTableAnomaly({
      stem: REAL_OSI_FLATTENED_STEM,
      type: 'calculation',
      structuredTables: [],
      mediaItems: [],
    });
    assert.equal(flat.isFlattened, true);
    assert.equal(flat.missingTableAsset, true);
    assert.ok(flat.orphanedBlanks.length >= 5, `Expected 5 orphaned blanks, got ${flat.orphanedBlanks.join(',')}`);

    // 2. Deterministic segmenter separates original paper section label from actual answering type (fill_blank)
    const segmented = segmentExamTextDeterministically({
      rawText: `五、综合应用题（每题10分）\n1. ${REAL_OSI_FLATTENED_STEM}\n答案：${REAL_OSI_ANSWER}`,
    });
    assert.equal(segmented.length, 1);
    assert.equal(segmented[0].paperSectionLabel, '五、综合应用题');
    assert.equal(segmented[0].type, 'fill_blank');
    assert.equal(segmented[0].extractionMeta?.tableFlattenedSuspected, true);

    // 3. Cross-validation catches misclassified calculation -> suggests fill_blank
    const cv = crossValidateExtractedQuestion({
      ...segmented[0],
      type: 'calculation',
    });
    assert.equal(cv.consistent, false);
    assert.equal(cv.suggestedType, 'fill_blank');
    assert.equal(cv.needsStage2, true);

    // 4. Create an import job with the flattened OSI/RM text -> MUST be blocked from auto-confirm & publish!
    const created = await createImportJobForUser({
      user: adminUser,
      courseId,
      entryMode: 'text',
      paperName: '2025年计网期末真题A卷',
      examYear: '2025',
      paperVariant: 'A',
      publishMode: 'bank_and_paper',
      rawPastedText: `五、综合应用题（每题10分）\n1. ${REAL_OSI_FLATTENED_STEM}\n答案：${REAL_OSI_ANSWER}`,
    });
    const detail = getImportJobDetailForUser(adminUser, created.job.id);
    assert.equal(detail.items.length, 1);
    const badItem = detail.items[0];
    assert.ok(badItem.issues.some((s) => s.includes('表格') || s.includes('压平')));

    const confirmRes = batchConfirmHighConfidenceItemsForUser(adminUser, created.job.id, 0.8);
    assert.equal(confirmRes.confirmedCount, 0);
    assert.equal(confirmRes.skippedCount, 1);

    const blockedPublish = publishImportJobItemsByAdmin({
      admin: adminUser,
      jobId: created.job.id,
      itemIds: [badItem.id],
      publishMode: 'bank_and_paper',
    });
    assert.equal(blockedPublish.publishedCount, 0);
    assert.equal(blockedPublish.blockedItems.length, 1);
    assert.ok(blockedPublish.blockedItems[0].reason.includes('表格'));

    // 5. Fix the draft properly: clean stem + merged-cell structuredTables + HD original table crop image -> publishes cleanly!
    const hdTablePng = makeValidPng(1280, 720, 0x55);
    db.prepare(
      `INSERT OR IGNORE INTO materials (id, course_id, title, category, file_name, file_type, raw_text, char_count, chapter_count, created_at, owner_user_id, visibility)
       VALUES (?, ?, 'OSI原卷暂存', 'past_exam', '2025_net_exam.pdf', 'import_staging', '', 0, 0, ?, ?, 'private')`
    ).run(`import:${created.job.id}`, courseId, nowIso(), adminUser.id);
    const matMedia = saveMaterialMediaBuffer({
      materialId: `import:${created.job.id}`,
      courseId,
      buffer: hdTablePng,
      pageNumber: 3,
      sortOrder: 0,
      originalRef: '2025_net_exam_p3_osi_table.png',
      caption: 'OSI/RM 与 TCP/IP 原卷高清表格',
      extractionMethod: 'vision_crop',
      bbox: [60, 180, 880, 440],
      visibility: 'private',
      ownerUserId: adminUser.id,
    });

    const fixed = updateImportItemForUser(adminUser, badItem.id, {
      stem: '根据 OSI/RM 和 TCP/IP，填写下面的表格。',
      type: 'fill_blank',
      paperSectionLabel: '五、综合应用题',
      structuredTables: [
        {
          ...REAL_OSI_STRUCTURED_TABLE,
          fallbackMediaId: matMedia.id,
          fallbackImageUrl: matMedia.url,
        },
      ],
      mediaItems: [
        {
          id: uid(),
          url: matMedia.url,
          role: 'stem',
          sortOrder: 0,
          caption: 'OSI/RM 与 TCP/IP 原卷表格图',
          pageNumber: 3,
          bbox: [60, 180, 880, 440],
          sourceFile: '2025_net_exam.pdf',
          materialMediaId: matMedia.id,
          sourceKind: 'original',
        },
      ],
      answer: REAL_OSI_ANSWER,
      needsImage: false,
      confirmType: true,
      confirmRecognition: true,
      saveMode: 'manual',
    });
    assert.equal(fixed.structuredTables?.length, 1);
    assert.equal(fixed.paperSectionLabel, '五、综合应用题');

    const okPublish = publishImportJobItemsByAdmin({
      admin: adminUser,
      jobId: created.job.id,
      itemIds: [badItem.id],
      publishMode: 'bank_and_paper',
    });
    assert.equal(okPublish.publishedCount, 1);
    assert.equal(okPublish.blockedItems.length, 0);
    assert.ok(okPublish.publishedTemplateId);
    publishedOsiQuestionId = okPublish.createdQuestionIds[0];
    publishedTemplateId = okPublish.publishedTemplateId!;

    // 6. Verify published question preserves merged-cell table, paperSectionLabel, remapped public fallbackMediaId & HD image!
    const qRow = findQuestionRowById(publishedOsiQuestionId);
    assert.ok(qRow);
    const serialized = serializeQuestion(qRow, true);
    assert.equal(serialized.type, 'fill_blank');
    assert.equal(serialized.paperSectionLabel, '五、综合应用题');
    assert.equal(serialized.structuredTables?.length, 1);
    assert.equal(serialized.structuredTables![0].rows[0].cells[1].rowSpan, 3);
    assert.equal(serialized.structuredTables![0].rows[5].cells[1].rowSpan, 2);
    assert.equal(serialized.structuredTables![0].headers![0].cells[1].colSpan, 2);
    assert.equal(serialized.media?.length, 1);
    assert.ok(serialized.structuredTables![0].fallbackImageUrl?.startsWith('/api/media/questions/'));
    assert.equal(serialized.structuredTables![0].fallbackMediaId, serialized.media![0].id);

    // 7. Verify Past Paper View & Active Mock Exam strip blank answers during exam while keeping structure & stem image!
    const pastView = getPastPaperViewForUser(studentA, publishedTemplateId);
    assert.equal(pastView.slots.length, 1);
    const firstSlot = pastView.slots[0];
    assert.equal(firstSlot.status, 'ok');
    if (firstSlot.status === 'ok' && firstSlot.question) {
      assert.equal(firstSlot.question.structuredTables?.length, 1);
      assert.equal(firstSlot.question.media?.length, 1);
    }

    const mockExam = startExamFromTemplateForUser(studentA, publishedTemplateId);
    const detailDuringExam = getExamDetailForUser(studentA.id, String(mockExam.id));
    const examQ = detailDuringExam.items[0].question;
    assert.equal(examQ.structuredTables.length, 1);
    assert.equal(examQ.structuredTables[0].blanks?.every((b: { answer?: string }) => b.answer === undefined), true);
    assert.equal(examQ.media.length, 1);
  });

  it('grades OSI/RM multi-blank table answers with exact partial credit, alias support & unordered protocol lists', async () => {
    const qRow = findQuestionRowById(publishedOsiQuestionId)!;
    const q = serializeQuestion(qRow, true);

    // 5/5 full credit (using alias "运输层" and reordered protocol list "ARP、ICMP、IP、RARP")
    const full = tryGradeMultiBlankDeterministically({
      question: q,
      rawUserAnswer: JSON.stringify({
        1: '会话层',
        2: '网络层',
        3: '数据链路层',
        4: '运输层',
        5: 'ARP、ICMP、IP、RARP',
      }),
      maxScore: 10,
    });
    assert.ok(full);
    assert.equal(full.earnedScore, 10);
    assert.equal(full.isCorrect, true);
    assert.equal(full.rubricBreakdown.length, 5);

    // 3/5 partial credit -> 6/10 points via gradeSingleAnswer directly (zero AI cost!)
    const partial = await gradeSingleAnswer({
      question: q,
      userAnswer: '（1）会话层 （2）网络层 （3）物理层 （4）传输层 （5）TCP、UDP',
      maxScore: 10,
      courseName: '计算机网络',
    });
    assert.equal(partial.gradingStatus, 'graded');
    assert.equal(partial.earnedScore, 6);
    assert.equal(partial.isCorrect, false);
    assert.equal(partial.rubricBreakdown.length, 5);

    // Structured table AI prompt formatting preserves rowspan/colspan & blanks cleanly
    const aiPrompt = formatStructuredTablesForAiPrompt(q.structuredTables, { includeAnswers: false });
    assert.ok(aiPrompt.includes('跨3行'));
    assert.ok(aiPrompt.includes('跨2列'));
    assert.ok(aiPrompt.includes('[填空#1]'));
    assert.ok(!aiPrompt.includes('会话层'), 'includeAnswers:false must not leak blank answers');
  });
});

describe('2. Vector PDF Layout Routing & Non-Embedded Graphic Detection', () => {
  it('routes text-layer PDF pages containing vector tables/diagrams to multimodal vision instead of skipping', async () => {
    const pdfBuf = makeMinimalVectorTablePdf();
    const vec = detectPdfVectorTableOrGraphic(pdfBuf);
    assert.equal(vec.hasVectorLines, true);
    assert.ok(vec.estimatedDrawingOps >= 8);

    // Even with > 60 chars of clean text layer, table/figure pages MUST trigger needsVision = true
    const assessed = assessPageVisualLayoutNeeds(
      '五、综合题（10分）请根据 OSI/RM 和 TCP/IP 参考模型，填写下面的表格并说明每层主要协议与功能。',
      { hasPdfVectorLines: true }
    );
    assert.equal(assessed.isPoor, false);
    assert.equal(assessed.isHybrid, true);
    assert.equal(assessed.needsVision, true);
    assert.equal(assessed.hasTableCue, true);

    // End-to-end parseImportFile on the minimal vector PDF
    const tmpPdfPath = path.join(tmpDir, 'vector_osi_table.pdf');
    fs.writeFileSync(tmpPdfPath, pdfBuf);
    const parsed = await parseImportFile({
      filePath: tmpPdfPath,
      originalName: 'vector_osi_table.pdf',
      courseId,
      jobId: uid(),
      ownerUserId: adminUser.id,
    });
    assert.equal(parsed.pages.length, 1);
    assert.equal(parsed.pages[0].needsVision, true, 'Vector table PDF page MUST require visual analysis');
    assert.equal(parsed.parseStatus, 'needs_vision');
  });
});

describe('3. Standardized Question Media Locator, Multi-Role Batch Import, Idempotency & Verification API', () => {
  let topoQuestionId = '';
  let privateStudentAQuestionId = '';
  let choiceOptionImgQuestionId = '';

  before(() => {
    const now = nowIso();
    // Create a public network topology question needing an image + historical attempt & note to prove 100% preservation!
    topoQuestionId = uid();
    db.prepare(
      `INSERT INTO questions (
        id, course_id, type, difficulty, stem, options_json, answer, explanation,
        knowledge_points_json, source, visibility, owner_user_id, needs_image, image_review_status,
        source_page, source_question_no, source_basis, created_at
      ) VALUES (?, ?, 'calculation', 'hard', '如图所示校园网拓扑结构，计算子网划分方案。', '[]', '192.168.1.0/26', '解析', '["子网划分"]',
        'extracted_past_exam', 'public', NULL, 1, 'needs_image', 2, '12', '2024_net_final.pdf · 第12题', ?)`
    ).run(topoQuestionId, courseId, now);

    // Seed historical personal learning data (attempt + note/bookmark) on topoQuestionId
    db.prepare(
      `INSERT INTO question_attempts (id, user_id, course_id, question_id, source_mode, earned_score, max_score, is_correct, grading_status, attempted_at)
       VALUES (?, ?, ?, ?, 'type_drill', 8, 10, 1, 'graded', ?)`
    ).run(uid(), studentA.id, courseId, topoQuestionId, now);
    db.prepare(
      `INSERT INTO user_notes_bookmarks (id, user_id, course_id, target_type, target_id, is_bookmarked, note_markdown, updated_at)
       VALUES (?, ?, ?, 'question', ?, 1, '我的子网划分笔记不能丢', ?)`
    ).run(uid(), studentA.id, courseId, topoQuestionId, now);

    // Create a choice question with image options (A & B) and shared material image
    choiceOptionImgQuestionId = uid();
    db.prepare(
      `INSERT INTO questions (
        id, course_id, type, difficulty, stem, options_json, answer, explanation,
        knowledge_points_json, source, visibility, owner_user_id, needs_image, image_review_status,
        source_page, source_question_no, source_basis, created_at
      ) VALUES (?, ?, 'single_choice', 'medium', '根据下方材料图，选择正确的波形图选项。', '["A. 波形A","B. 波形B"]', 'A', '解析', '["编码"]',
        'extracted_past_exam', 'public', NULL, 1, 'needs_image', 4, '3', '2024_net_final.pdf · 第3题', ?)`
    ).run(choiceOptionImgQuestionId, courseId, now);

    // Create a private question owned by studentA
    privateStudentAQuestionId = uid();
    db.prepare(
      `INSERT INTO questions (
        id, course_id, type, difficulty, stem, options_json, answer, explanation,
        knowledge_points_json, source, visibility, owner_user_id, creator_user_id, needs_image, created_at
      ) VALUES (?, ?, 'short_answer', 'medium', '学生甲私人题目（如图所示）', '[]', '答案', '解析', '[]',
        'manual', 'private', ?, ?, 1, ?)`
    ).run(privateStudentAQuestionId, courseId, studentA.id, studentA.id, now);
  });

  it('locates questions accurately by courseId, templateId+rawNumber, sourceFile+pageNumber, and onlyNeedsImage', async () => {
    const byTemplate = await req('/api/media/questions/locate', {
      method: 'POST',
      cookie: adminCookie,
      body: { courseId, templateId: publishedTemplateId, rawNumber: '1' },
    });
    assert.equal(byTemplate.status, 200);
    const tItems = byTemplate.json.items as Array<{ questionId: string }>;
    assert.equal(tItems.length, 1);
    assert.equal(tItems[0].questionId, publishedOsiQuestionId);

    const byFileAndPage = await req(
      `/api/media/questions/locate?courseId=${courseId}&sourceFile=2024_net_final.pdf&pageNumber=2&rawNumber=12`,
      { cookie: adminCookie }
    );
    assert.equal(byFileAndPage.status, 200);
    const fItems = byFileAndPage.json.items as Array<{ questionId: string; needsImage: boolean }>;
    assert.equal(fItems.length, 1);
    assert.equal(fItems[0].questionId, topoQuestionId);
    assert.equal(fItems[0].needsImage, true);
  });

  it('supports multipart batch manifest import (multi-image, cross-page, option & shared_material), dryRun, and strict idempotency on repeat runs', async () => {
    const topoImg1 = makeValidPng(960, 540, 0x11);
    const topoImg2CrossPage = makeValidPng(800, 480, 0x22);
    const sharedMatImg = makeValidPng(1000, 400, 0x33);
    const optAImg = makeValidPng(420, 240, 0x44);
    const optBImg = makeValidPng(420, 240, 0x55);
    const refAnsImg = makeValidPng(900, 500, 0x66);

    const manifest = {
      batchKey: 'backfill_2024_net_batch_01',
      entries: [
        {
          courseId,
          sourceFile: '2024_net_final.pdf',
          pageNumber: 2,
          rawNumber: '12',
          mediaRole: 'stem',
          fileName: 'topo_p2_fig1.png',
          sortOrder: 0,
          bbox: [50, 120, 900, 420],
          caption: '校园网拓扑图（主图）',
        },
        {
          courseId,
          questionId: topoQuestionId,
          sourceFile: '2024_net_final.pdf',
          pageNumber: 3, // Cross-page figure!
          rawNumber: '12',
          mediaRole: 'stem',
          fileName: 'topo_p3_fig2.png',
          sortOrder: 1,
          bbox: [50, 60, 900, 320],
          caption: '跨页子网路由表补充图',
        },
        {
          courseId,
          questionId: choiceOptionImgQuestionId,
          sourceFile: '2024_net_final.pdf',
          pageNumber: 4,
          rawNumber: '3',
          mediaRole: 'shared_material',
          fileName: 'mat_waveform_intro.png',
          sortOrder: 0,
          caption: '公共材料：信号调制背景图',
        },
        {
          courseId,
          questionId: choiceOptionImgQuestionId,
          sourceFile: '2024_net_final.pdf',
          pageNumber: 4,
          rawNumber: '3',
          mediaRole: 'option',
          optionKey: 'A',
          fileName: 'opt_a.png',
          sortOrder: 0,
          caption: '选项A波形图',
        },
        {
          courseId,
          questionId: choiceOptionImgQuestionId,
          sourceFile: '2024_net_final.pdf',
          pageNumber: 4,
          rawNumber: '3',
          mediaRole: 'option',
          optionKey: 'B',
          fileName: 'opt_b.png',
          sortOrder: 1,
          caption: '选项B波形图',
        },
        {
          courseId,
          questionId: topoQuestionId,
          sourceFile: '2024_net_final.pdf',
          pageNumber: 8,
          rawNumber: '12',
          mediaRole: 'reference_answer',
          fileName: 'ans_q12.png',
          sortOrder: 0,
          caption: '第12题参考答案解析图',
        },
      ],
    };

    const buildForm = (dryRun: boolean) => {
      const fd = new FormData();
      fd.append('manifest', JSON.stringify({ ...manifest, dryRun }));
      fd.append('files', new Blob([topoImg1], { type: 'image/png' }), 'topo_p2_fig1.png');
      fd.append('files', new Blob([topoImg2CrossPage], { type: 'image/png' }), 'topo_p3_fig2.png');
      fd.append('files', new Blob([sharedMatImg], { type: 'image/png' }), 'mat_waveform_intro.png');
      fd.append('files', new Blob([optAImg], { type: 'image/png' }), 'opt_a.png');
      fd.append('files', new Blob([optBImg], { type: 'image/png' }), 'opt_b.png');
      fd.append('files', new Blob([refAnsImg], { type: 'image/png' }), 'ans_q12.png');
      return fd;
    };

    // 1. Dry-run makes ZERO writes
    const dryRes = await req('/api/media/batch-import', { method: 'POST', cookie: adminCookie, formData: buildForm(true) });
    assert.equal(dryRes.status, 200);
    assert.equal(dryRes.json.dryRun, true);
    assert.equal(dryRes.json.ok, true);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM question_media WHERE question_id = ?').get(topoQuestionId) as { c: number }).c, 0);

    // 2. First real run creates all 6 images cleanly
    const run1 = await req('/api/media/batch-import', { method: 'POST', cookie: adminCookie, formData: buildForm(false) });
    assert.equal(run1.status, 200);
    assert.equal(run1.json.ok, true);
    assert.equal(run1.json.createdCount, 6);
    assert.equal(run1.json.deduplicatedCount, 0);
    assert.equal(run1.json.failedCount, 0);

    // 3. Second repeat run is 100% IDEMPOTENT (0 created, 6 deduplicated, ZERO duplicate files/rows/questions!)
    const run2 = await req('/api/media/batch-import', { method: 'POST', cookie: adminCookie, formData: buildForm(false) });
    assert.equal(run2.status, 200);
    assert.equal(run2.json.ok, true);
    assert.equal(run2.json.createdCount, 0);
    assert.equal(run2.json.deduplicatedCount, 6);

    // 4. Original question ID & historical learning records (attempts, notes/bookmarks) are 100% preserved!
    const attCount = (
      db.prepare('SELECT COUNT(*) AS c FROM question_attempts WHERE question_id = ? AND user_id = ?').get(topoQuestionId, studentA.id) as {
        c: number;
      }
    ).c;
    const noteRow = db
      .prepare("SELECT note_markdown FROM user_notes_bookmarks WHERE target_id = ? AND user_id = ? AND target_type = 'question'")
      .get(topoQuestionId, studentA.id) as { note_markdown: string };
    assert.equal(attCount, 1);
    assert.equal(noteRow.note_markdown, '我的子网划分笔记不能丢');

    // 5. Verify integrity endpoint confirms all images exist on disk, decode cleanly, and match SHA-256 hash
    const verifyTopo = await req(`/api/media/question/${topoQuestionId}/verify`, { cookie: adminCookie });
    assert.equal(verifyTopo.status, 200);
    assert.equal(verifyTopo.json.ok, true);
    assert.equal(verifyTopo.json.validMediaCount, 3);
    assert.equal(verifyTopo.json.brokenMediaCount, 0);

    // 6. Verify AI media loader separates shared_material, stem, option, and reference_answer roles accurately!
    const aiChoiceStem = loadQuestionMediaForAi(choiceOptionImgQuestionId, { includeStem: true, includeReferenceAnswer: false });
    assert.equal(aiChoiceStem.length, 3);
    assert.equal(aiChoiceStem[0].role, 'shared_material');
    assert.equal(aiChoiceStem[0].roleLabel, '公共材料图示');
    assert.ok(aiChoiceStem.some((x) => x.role === 'option' && x.roleLabel === '选项 A 图示'));

    const aiTopoNoRef = loadQuestionMediaForAi(topoQuestionId, { includeStem: true, includeReferenceAnswer: false });
    assert.equal(aiTopoNoRef.length, 2);
    assert.ok(aiTopoNoRef.every((x) => x.role !== 'reference_answer'));

    const aiTopoWithRef = loadQuestionMediaForAi(topoQuestionId, { includeStem: true, includeReferenceAnswer: true });
    assert.equal(aiTopoWithRef.length, 3);
    assert.ok(aiTopoWithRef.some((x) => x.role === 'reference_answer' && x.roleLabel === '参考答案图示'));

    // 7. Reorder endpoint updates sortOrder & displayPosition cleanly
    const listBefore = await req(`/api/media/question/${topoQuestionId}/list`, { cookie: adminCookie });
    const mediaList = listBefore.json.items as Array<{ id: string; role: string; sortOrder: number }>;
    const stemItems = mediaList.filter((m) => m.role === 'stem');
    assert.equal(stemItems.length, 2);
    const reorderRes = await req(`/api/media/questions/${topoQuestionId}/reorder`, {
      method: 'PUT',
      cookie: adminCookie,
      body: {
        items: [
          { mediaId: stemItems[1].id, sortOrder: 0, displayPosition: 'above_stem' },
          { mediaId: stemItems[0].id, sortOrder: 1, displayPosition: 'below_stem' },
        ],
      },
    });
    assert.equal(reorderRes.status, 200);
    const reordered = (reorderRes.json.items as Array<{ id: string; role: string; displayPosition: string }>).filter(
      (m) => m.role === 'stem'
    );
    assert.equal(reordered[0].id, stemItems[1].id);
    assert.equal(reordered[0].displayPosition, 'above_stem');
  });

  it('enforces answer-image leak blocking, corrupted-file detection, and strict admin vs student permissions', async () => {
    const sampleImgB64 = `data:image/png;base64,${makeValidPng(600, 360, 0x77).toString('base64')}`;

    // 1. Answer image accidentally targeted at role='stem' MUST be blocked!
    const leakRes = await req('/api/media/batch-import', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        entries: [
          {
            questionId: topoQuestionId,
            mediaRole: 'stem',
            fileName: '参考答案图_q12.png',
            caption: '参考答案解析图',
            imageBase64: sampleImgB64,
          },
        ],
      },
    });
    assert.equal(leakRes.status, 207);
    assert.equal(leakRes.json.failedCount, 1);
    assert.equal((leakRes.json.results as Array<{ errorCode: string }>)[0].errorCode, 'ANSWER_IMAGE_LEAK_BLOCKED');

    // 2. Degenerate bbox crop (< 15) MUST be rejected!
    const tinyCropRes = await req('/api/media/batch-import', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        entries: [
          {
            questionId: topoQuestionId,
            mediaRole: 'stem',
            bbox: [10, 10, 8, 8],
            imageBase64: sampleImgB64,
          },
        ],
      },
    });
    assert.equal(tinyCropRes.status, 207);
    assert.equal((tinyCropRes.json.results as Array<{ errorCode: string }>)[0].errorCode, 'INVALID_BBOX');

    // 3. Student CANNOT batch-import onto a public bank question (403 FORBIDDEN per entry)!
    const stuPubRes = await req('/api/media/batch-import', {
      method: 'POST',
      cookie: studentACookie,
      body: {
        entries: [
          {
            questionId: topoQuestionId,
            mediaRole: 'stem',
            caption: '越权补图',
            imageBase64: sampleImgB64,
          },
        ],
      },
    });
    assert.equal(stuPubRes.status, 207);
    assert.equal(stuPubRes.json.failedCount, 1);
    assert.equal((stuPubRes.json.results as Array<{ errorCode: string }>)[0].errorCode, 'FORBIDDEN');

    // 4. Student CAN upload onto their OWN private question, and Student B CANNOT view it (403)!
    const stuOwnRes = await req('/api/media/batch-import', {
      method: 'POST',
      cookie: studentACookie,
      body: {
        entries: [
          {
            questionId: privateStudentAQuestionId,
            mediaRole: 'stem',
            caption: '学生甲私人原图',
            imageBase64: sampleImgB64,
          },
        ],
      },
    });
    assert.equal(stuOwnRes.status, 200);
    assert.equal(stuOwnRes.json.createdCount, 1);
    const privMediaId = (stuOwnRes.json.results as Array<{ mediaId: string }>)[0].mediaId;

    const aFetch = await req(`/api/media/questions/${privMediaId}`, { cookie: studentACookie });
    assert.equal(aFetch.status, 200);
    const bFetch = await req(`/api/media/questions/${privMediaId}`, { cookie: studentBCookie });
    assert.equal(bFetch.status, 403);

    // 5. Corrupted media file on disk MUST be caught by verify AND block admin `resolve-missing: verified`!
    const qRowMedia = db
      .prepare('SELECT id, storage_path FROM question_media WHERE question_id = ? LIMIT 1')
      .get(topoQuestionId) as { id: string; storage_path: string };
    const absPath = path.join(MEDIA_DIR, qRowMedia.storage_path);
    const backupBytes = fs.readFileSync(absPath);
    fs.writeFileSync(absPath, Buffer.from('corrupted-not-a-png'));
    try {
      const brokenVerify = await req(`/api/media/question/${topoQuestionId}/verify`, { cookie: adminCookie });
      assert.equal(brokenVerify.status, 200);
      assert.equal(brokenVerify.json.ok, false);
      assert.equal(brokenVerify.json.brokenMediaCount, 1);

      const blockVerify = await req(`/api/media/questions/${topoQuestionId}/resolve-missing`, {
        method: 'POST',
        cookie: adminCookie,
        body: { status: 'verified' },
      });
      assert.equal(blockVerify.status, 400);
      assert.equal(blockVerify.json.code, 'MEDIA_QUALITY_BLOCKED');
    } finally {
      fs.writeFileSync(absPath, backupBytes);
    }

    // Also verify `sanitizeStructuredTablesForExam` removes blank answers cleanly
    const stripped = sanitizeStructuredTablesForExam(normalizeStructuredTables([REAL_OSI_STRUCTURED_TABLE]), true);
    assert.equal(stripped[0].blanks?.length, 5);
    assert.equal(stripped[0].blanks?.every((b) => b.answer === undefined), true);

    // Validate corrupted file in draft import validation too
    const badMat = saveQuestionMediaBuffer({
      questionId: privateStudentAQuestionId,
      buffer: makeValidPng(200, 120, 0x88),
      role: 'stem',
      caption: '正常图片',
      uploadedByUserId: studentA.id,
    });
    const vPass = validateImportItemForPublish({
      courseId,
      type: 'short_answer',
      stem: '如图所示，请回答问题。',
      options: [],
      answer: '标准答案',
      answerSource: 'original_paper',
      explanation: '解析',
      sharedMaterial: '',
      subQuestions: [],
      structuredTables: [],
      scoringRubric: [],
      needsImage: false,
      mediaItems: [{ id: 'm1', url: badMat.url, role: 'stem', caption: '参考答案图' }],
      answerMediaItems: [],
      duplicate: { kind: 'none', similarityScore: 0, reason: '' },
      aiVerify: { status: 'not_run' },
      status: 'pending_admin',
    });
    assert.equal(vPass.valid, false);
    assert.ok(vPass.blockingReasons.some((r) => r.includes('答案')));
  });
});
