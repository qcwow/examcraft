import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import JSZip from 'jszip';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-qmedia-'));
process.env.EXAMCRAFT_DATA_DIR = tmpDir;
process.env.ADMIN_PASSWORD = 'MediaAdminPass!2026';

const { db, MEDIA_DIR, uid, nowIso } = await import('../db.ts');
const { hashPassword } = await import('../services/password.ts');
const { computeStemHash } = await import('../services/bankHealth.ts');
const {
  applyMissingImageGovernanceByAdmin,
  assessQuestionImageDependency,
  inspectImageBuffer,
  loadQuestionMediaForAi,
  saveQuestionMediaBuffer,
  scanMissingImageQuestions,
} = await import('../services/questionMedia.service.ts');
const {
  extractDocxMedia,
  extractMinerUZipWithMedia,
  extractPptxMedia,
  saveScannedImageAsMaterialMedia,
} = await import('../services/mediaExtractor.ts');
const {
  gradeSingleAnswer,
  listQuestionsForUser,
  questionRoutes,
  requestShareQuestionForUser,
  reviewShareQuestionByAdmin,
} = await import('../modules/question/index.ts');
const { insertQuestionRecord } = await import('../modules/question/question.repository.ts');
const { createMockExamForUser, examRoutes, exportExamMarkdownForUser, getExamDetailForUser } = await import(
  '../modules/exam/index.ts'
);
const authRoutes = (await import('../routes/auth.ts')).default;
const mediaRoutes = (await import('../routes/media.ts')).default;
const specialtiesRoutes = (await import('../routes/specialties.ts')).default;
const { authMiddleware } = await import('../shared/authContext.ts');

/**
 * Create a minimal valid PNG buffer with custom width/height in its IHDR header.
 */
function makeValidPng(width: number, height: number, fillByte = 0x42): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR');
  const ihdrCrc = Buffer.alloc(4, 0);
  const padPayload = Buffer.alloc(512, fillByte);
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, padPayload, iend]);
}

let server: http.Server;
let baseUrl = '';
let adminCookie = '';
let studentACookie = '';
let studentBCookie = '';
let adminUser: { id: string; username: string; displayName: string; role: 'admin' };
let studentA: { id: string; username: string; displayName: string; role: 'student' };
let studentB: { id: string; username: string; displayName: string; role: 'student' };
let courseId = '';
let materialId = '';

async function req(urlPath: string, opts: { method?: string; cookie?: string; body?: unknown; formData?: FormData } = {}) {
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

function getCookie(headers: Headers): string {
  const raw = headers.get('set-cookie') || '';
  return raw.match(/examcraft_session=[^;]+/)?.[0] || '';
}

before(async () => {
  const now = nowIso();
  const adminRow = db.prepare("SELECT id, username, display_name FROM users WHERE role = 'admin' LIMIT 1").get() as {
    id: string;
    username: string;
    display_name: string;
  };
  adminUser = { id: adminRow.id, username: adminRow.username, displayName: adminRow.display_name, role: 'admin' };

  const aId = uid();
  const bId = uid();
  db.prepare(
    "INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at) VALUES (?, 'media_stu_a', '学生A', ?, 'student', 1, ?, ?)"
  ).run(aId, hashPassword('StudentAPass!2026'), now, now);
  db.prepare(
    "INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at) VALUES (?, 'media_stu_b', '学生B', ?, 'student', 1, ?, ?)"
  ).run(bId, hashPassword('StudentBPass!2026'), now, now);
  studentA = { id: aId, username: 'media_stu_a', displayName: '学生A', role: 'student' };
  studentB = { id: bId, username: 'media_stu_b', displayName: '学生B', role: 'student' };

  courseId = uid();
  db.prepare(
    `INSERT INTO courses (id, name, description, exam_date, target_score, exam_blueprint, visibility, publish_status, created_at, updated_at)
     VALUES (?, '网络拓扑与UML综合测试课', '测试带图题', '2027-01-12', 90, '{}', 'public', 'approved', ?, ?)`
  ).run(courseId, now, now);

  db.prepare("INSERT INTO user_courses (user_id, course_id, shelf_status, joined_at, updated_at) VALUES (?, ?, 'active', ?, ?)").run(
    aId,
    courseId,
    now,
    now
  );
  db.prepare("INSERT INTO user_courses (user_id, course_id, shelf_status, joined_at, updated_at) VALUES (?, ?, 'active', ?, ?)").run(
    bId,
    courseId,
    now,
    now
  );

  materialId = uid();
  db.prepare(
    `INSERT INTO materials (id, course_id, title, category, file_name, file_type, raw_text, char_count, chapter_count, created_at, visibility)
     VALUES (?, ?, '计算机网络拓扑真题集', 'past_exam', 'net_topo.pdf', 'pdf', '图 1 某园区网络拓扑结构 192.168.100.192/26', 60, 0, ?, 'public')`
  ).run(materialId, courseId, now);

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api/media', authMiddleware, mediaRoutes);
  app.use('/api/questions', authMiddleware, questionRoutes);
  app.use('/api/exams', authMiddleware, examRoutes);
  app.use('/api/specialties', authMiddleware, specialtiesRoutes);
  app.use(
    (
      err: Error & { statusCode?: number; status?: number; code?: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      res.status(err.statusCode || err.status || 500).json({ error: err.message, code: err.code || 'INTERNAL_ERROR' });
    }
  );

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const aLog = await req('/api/auth/login', {
    method: 'POST',
    body: { username: adminUser.username, password: process.env.ADMIN_PASSWORD },
  });
  adminCookie = getCookie(aLog.headers);
  const saLog = await req('/api/auth/login', {
    method: 'POST',
    body: { username: 'media_stu_a', password: 'StudentAPass!2026' },
  });
  studentACookie = getCookie(saLog.headers);
  const sbLog = await req('/api/auth/login', {
    method: 'POST',
    body: { username: 'media_stu_b', password: 'StudentBPass!2026' },
  });
  studentBCookie = getCookie(sbLog.headers);
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Question Media, Extraction, Missing-Image Protection & Multimodal Support', () => {
  it('1. Extracts & persists original images from MinerU ZIP, Word DOCX, PowerPoint PPTX, and scanned papers without stripping references', async () => {
    const topoPng = makeValidPng(640, 360, 0x11);
    const circuitPng = makeValidPng(480, 320, 0x22);
    const umlPng = makeValidPng(800, 600, 0x33);

    // 1a. MinerU ZIP with content_list.json + images/topo.png
    const mineruZip = new JSZip();
    mineruZip.file(
      'full.md',
      '某园区网络拓扑结构如图 1 所示：\n\n![](images/topo.png)\n\n请根据图 1 划分 192.168.100.192/26 子网。'
    );
    mineruZip.file(
      'middle_content_list.json',
      JSON.stringify([
        { type: 'text', text: '某园区网络拓扑结构如图 1 所示：', page_idx: 1 },
        {
          type: 'image',
          img_path: 'images/topo.png',
          img_caption: ['图 1 某园区网络拓扑结构'],
          page_idx: 1,
          bbox: [40, 120, 560, 420],
        },
        { type: 'text', text: '192.168.100.192/26 子网划分与路由器接口', page_idx: 1 },
      ])
    );
    mineruZip.file('images/topo.png', topoPng);
    const mineruBuf = await mineruZip.generateAsync({ type: 'nodebuffer' });

    const mineruOut = await extractMinerUZipWithMedia(mineruBuf, {
      materialId,
      courseId,
      visibility: 'public',
    });
    assert.equal(mineruOut.media.length, 1);
    assert.equal(mineruOut.media[0].pageNumber, 2);
    assert.equal(mineruOut.media[0].width, 640);
    assert.equal(mineruOut.media[0].height, 360);
    assert.match(mineruOut.markdown, /!\[图 1 某园区网络拓扑结构\]\(\/api\/media\/materials\/[a-f0-9-]+\)/);
    assert.ok(!mineruOut.markdown.includes('images/topo.png'), 'Relative MinerU image ref must be rewritten, not stripped');

    // 1b. Word DOCX with embedded circuit diagram
    const docxZip = new JSZip();
    docxZip.file(
      'word/_rels/document.xml.rels',
      '<Relationships><Relationship Id="rId5" Target="media/circuit.png"/></Relationships>'
    );
    docxZip.file(
      'word/document.xml',
      '<w:document><w:body><w:p><w:r><w:t>电路图分析题：下图为 RC 串联电路</w:t></w:r><w:drawing><a:blip r:embed="rId5"/></w:drawing></w:p></w:body></w:document>'
    );
    docxZip.file('word/media/circuit.png', circuitPng);
    const docxMedia = await extractDocxMedia(await docxZip.generateAsync({ type: 'nodebuffer' }), {
      materialId,
      courseId,
      visibility: 'public',
    });
    assert.equal(docxMedia.length, 1);
    assert.equal(docxMedia[0].width, 480);
    assert.equal(docxMedia[0].height, 320);
    assert.equal(docxMedia[0].extractionMethod, 'docx');

    // 1c. PowerPoint PPTX with UML diagram on slide 2
    const pptxZip = new JSZip();
    pptxZip.file('ppt/slides/slide2.xml', '<p:sld><a:t>UML 顺序图示例</a:t><a:blip r:embed="rId2"/></p:sld>');
    pptxZip.file(
      'ppt/slides/_rels/slide2.xml.rels',
      '<Relationships><Relationship Id="rId2" Target="../media/uml.png"/></Relationships>'
    );
    pptxZip.file('ppt/media/uml.png', umlPng);
    const pptxMedia = await extractPptxMedia(await pptxZip.generateAsync({ type: 'nodebuffer' }), {
      materialId,
      courseId,
      visibility: 'public',
    });
    assert.equal(pptxMedia.length, 1);
    assert.equal(pptxMedia[0].pageNumber, 2);
    assert.equal(pptxMedia[0].width, 800);
    assert.equal(pptxMedia[0].height, 600);

    // 1d. Scanned paper direct image upload
    const scanPath = path.join(tmpDir, 'scan_paper.png');
    fs.writeFileSync(scanPath, makeValidPng(1000, 1400, 0x44));
    const scanMedia = await saveScannedImageAsMaterialMedia(scanPath, 'scan_paper.png', '扫描试卷第1页', {
      materialId,
      courseId,
      visibility: 'public',
    });
    assert.ok(scanMedia);
    assert.equal(scanMedia!.pageNumber, 1);
    assert.equal(scanMedia!.width, 1000);
    assert.equal(scanMedia!.height, 1400);
  });

  it('2. Supports multi-image questions, rejects inline Base64 in stem, enforces private image isolation, shared public copy cloning, and formal mock exam anti-spoiler lock', async () => {
    const now = nowIso();

    // 2a. Reject inline Base64 in stem
    const bigBase64 = `data:image/png;base64,${'A'.repeat(400)}`;
    assert.throws(
      () =>
        insertQuestionRecord({
          id: uid(),
          courseId,
          chapterId: null,
          source: 'manual',
          type: 'short_answer',
          difficulty: 'medium',
          stem: `禁止内联大图 ![](${bigBase64})`,
          options: [],
          answer: '测试',
          rubric: [],
          explanation: '',
          knowledgePoints: [],
          tags: [],
          verifiedStatus: 'unverified',
          verifyNote: '',
          scopeStatus: 'in_scope',
          isAiGenerated: false,
          sourceBasis: '',
          commonMistake: '',
          stemHash: computeStemHash('禁止内联大图'),
          ownerUserId: null,
          createdAt: now,
        }),
      (err: Error & { code?: string }) => err.code === 'INLINE_BASE64_FORBIDDEN'
    );

    // 2b. Create public multi-image choice question (2 stem + 2 option + 1 reference_answer)
    const pubQId = uid();
    insertQuestionRecord({
      id: pubQId,
      courseId,
      chapterId: null,
      source: 'extracted_past_exam',
      type: 'single_choice',
      difficulty: 'medium',
      stem: '多图选择题：根据下方两张网络拓扑与波形图示，选择正确的连接方式。',
      options: ['A. 拓扑方案一', 'B. 拓扑方案二', 'C. 拓扑方案三', 'D. 拓扑方案四'],
      answer: 'B',
      rubric: [],
      explanation: '参考解析见附图。',
      knowledgePoints: ['网络拓扑'],
      tags: [],
      verifiedStatus: 'human_verified',
      verifyNote: '',
      scopeStatus: 'in_scope',
      isAiGenerated: false,
      sourceBasis: '真题',
      commonMistake: '',
      stemHash: computeStemHash('多图选择题：根据下方两张网络拓扑与波形图示'),
      ownerUserId: null,
      createdAt: now,
    });

    const stemImg1 = saveQuestionMediaBuffer({
      questionId: pubQId,
      buffer: makeValidPng(500, 300, 0x51),
      role: 'stem',
      caption: '图1 主拓扑',
      sortOrder: 0,
    });
    const stemImg2 = saveQuestionMediaBuffer({
      questionId: pubQId,
      buffer: makeValidPng(500, 300, 0x52),
      role: 'stem',
      caption: '图2 波形图',
      sortOrder: 1,
    });
    saveQuestionMediaBuffer({
      questionId: pubQId,
      buffer: makeValidPng(240, 160, 0x53),
      role: 'option',
      optionKey: 'A',
      caption: '选项A图',
    });
    saveQuestionMediaBuffer({
      questionId: pubQId,
      buffer: makeValidPng(240, 160, 0x54),
      role: 'option',
      optionKey: 'B',
      caption: '选项B图',
    });
    const refAnsImg = saveQuestionMediaBuffer({
      questionId: pubQId,
      buffer: makeValidPng(400, 260, 0x55),
      role: 'reference_answer',
      caption: '标准参考答案连线图',
    });

    // Verify persistent file exists in MEDIA_DIR (survives container redeploys)
    assert.ok(fs.existsSync(path.join(MEDIA_DIR, 'questions', pubQId)));

    // 2c. Formal mock exam anti-spoiler lock!
    const mock = await createMockExamForUser(studentB, {
      courseId,
      title: '带图模拟卷防剧透测试',
      sourceMode: 'bank_only',
      sharePolicy: 'course_shared',
      allowIncomplete: true,
      customBlueprint: {
        durationMinutes: 60,
        sections: [{ type: 'single_choice', label: '单选', count: 1, scorePerQuestion: 2 }],
        difficultyDistribution: { easy: 0.3, medium: 0.5, hard: 0.2 },
        extraInstructions: '',
      },
    });
    const examDetailInProgress = getExamDetailForUser(studentB.id, mock.id);
    const examQMedia = examDetailInProgress.items[0].question.media || [];
    assert.equal(examQMedia.filter((m) => m.role === 'stem').length, 2);
    assert.equal(examQMedia.filter((m) => m.role === 'option').length, 2);
    assert.equal(
      examQMedia.filter((m) => m.role === 'reference_answer' || m.role === 'explanation').length,
      0,
      'Formal mock exam must hide reference_answer/explanation images before submission'
    );

    // Student B can fetch stem image (200), but direct URL access AND metadata list hide reference_answer image!
    const stemResp = await req(`/api/media/questions/${stemImg1.id}`, { cookie: studentBCookie });
    assert.equal(stemResp.status, 200);
    assert.equal(inspectImageBuffer(stemResp.buffer).width, 500);
    const listDuringExamResp = await req(`/api/media/question/${pubQId}/list`, { cookie: studentBCookie });
    assert.equal(listDuringExamResp.status, 200);
    assert.equal(
      (listDuringExamResp.json.items as Array<{ role: string }>).filter(
        (m) => m.role === 'reference_answer' || m.role === 'explanation'
      ).length,
      0,
      'Media list endpoint must also hide answer images during an active mock exam'
    );
    const lockedRefResp = await req(`/api/media/questions/${refAnsImg.id}`, { cookie: studentBCookie });
    assert.equal(lockedRefResp.status, 403);
    assert.equal(lockedRefResp.json.code, 'ANSWER_MEDIA_LOCKED_DURING_EXAM');

    // Mark exam graded -> Student B can now view reference_answer image (200)
    db.prepare("UPDATE exams SET status = 'graded' WHERE id = ?").run(mock.id);
    const unlockedRefResp = await req(`/api/media/questions/${refAnsImg.id}`, { cookie: studentBCookie });
    assert.equal(unlockedRefResp.status, 200);
    void stemImg2;

    // 2d. Private question media isolation & clean shared public copy cloning
    const privQId = uid();
    insertQuestionRecord({
      id: privQId,
      courseId,
      chapterId: null,
      source: 'variant',
      type: 'single_choice',
      difficulty: 'medium',
      stem: '学生A私人带图题：分析该电路节点电压。',
      options: ['A. 2V', 'B. 4V', 'C. 6V', 'D. 8V'],
      answer: 'C',
      rubric: [],
      explanation: '基尔霍夫电流定律推导。',
      knowledgePoints: [],
      tags: [],
      verifiedStatus: 'unverified',
      verifyNote: '',
      scopeStatus: 'in_scope',
      isAiGenerated: false,
      sourceBasis: '',
      commonMistake: '',
      stemHash: computeStemHash('学生A私人带图题：分析该电路节点电压'),
      ownerUserId: studentA.id,
      visibility: 'private',
      createdAt: now,
    });
    const privImg = saveQuestionMediaBuffer({
      questionId: privQId,
      buffer: makeValidPng(300, 200, 0x66),
      role: 'stem',
      caption: '私人电路图',
    });

    // Student A can access (200), Student B MUST be denied (403)!
    const privA = await req(`/api/media/questions/${privImg.id}`, { cookie: studentACookie });
    assert.equal(privA.status, 200);
    const privB = await req(`/api/media/questions/${privImg.id}`, { cookie: studentBCookie });
    assert.equal(privB.status, 403);

    // Student A submits for sharing, Admin approves -> new public copy gets its own public media, Student B can view public copy but STILL not Student A's private media!
    requestShareQuestionForUser(studentA, privQId);
    const approved = reviewShareQuestionByAdmin(adminUser, privQId, 'approve', '通过审核');
    assert.ok(approved.publicQuestionId && approved.publicQuestionId !== privQId);
    const pubCopyMediaResp = await req(`/api/media/question/${approved.publicQuestionId}/list`, { cookie: studentBCookie });
    assert.equal(pubCopyMediaResp.status, 200);
    const pubCopyItems = pubCopyMediaResp.json.items as Array<{ id: string }>;
    assert.equal(pubCopyItems.length, 1);
    assert.notEqual(pubCopyItems[0].id, privImg.id);
    const pubCopyImgFetch = await req(`/api/media/questions/${pubCopyItems[0].id}`, { cookie: studentBCookie });
    assert.equal(pubCopyImgFetch.status, 200);
    const privBStillBlocked = await req(`/api/media/questions/${privImg.id}`, { cookie: studentBCookie });
    assert.equal(privBStillBlocked.status, 403);
  });

  it('3. Distinguishes missing-image vs text-complete, recovers from real material_media, blocks missing-image from drill/mock, protects grades from pollution, and allows admin upload/replace/reorder', async () => {
    const now = nowIso();

    // Text-complete routing table question -> must NOT be flagged needs_image
    const textCompleteAssess = assessQuestionImageDependency({
      stem: '下表为 RouterB 上的路由表信息：\nRIP 192.168.0.0/24 [120/1] via 192.168.2.1\nRIP 192.168.1.0/24 [120/1] via 192.168.2.1\nC 192.168.2.0/24 is directly connected\n请写出查询命令。',
    });
    assert.equal(textCompleteAssess.needsImage, false);
    assert.equal(textCompleteAssess.status, 'text_complete');

    // Pure-text UML drawing prompt -> must NOT be flagged needs_image
    const umlDrawAssess = assessQuestionImageDependency({
      stem: '请根据图书馆借阅管理系统的文字需求，画出该系统的 UML 用例图和核心类图。',
    });
    assert.equal(umlDrawAssess.needsImage, false);
    assert.equal(umlDrawAssess.status, 'text_complete');

    // Truly missing-image question 1: recoverable from material_media extracted in Test 1 ("图 1 某园区网络拓扑结构" + "192.168.100.192/26")!
    const recoverableQId = uid();
    insertQuestionRecord({
      id: recoverableQId,
      courseId,
      chapterId: null,
      source: 'extracted_past_exam',
      type: 'calculation',
      difficulty: 'hard',
      stem: '某园区网络拓扑结构如图 1 所示，使用 192.168.100.192/26 划分三个子网并配置路由器接口。',
      options: [],
      answer: '子网划分答案',
      rubric: [],
      explanation: '按图 1 接口划分',
      knowledgePoints: [],
      tags: [],
      verifiedStatus: 'unverified',
      verifyNote: '',
      scopeStatus: 'in_scope',
      isAiGenerated: false,
      sourceBasis: '',
      commonMistake: '',
      stemHash: computeStemHash('某园区网络拓扑结构如图 1 所示 192.168.100.192/26'),
      ownerUserId: null,
      createdAt: now,
    });

    // Truly missing-image question 2: unrecoverable (no matching material image!)
    const unrecoverableQId = uid();
    insertQuestionRecord({
      id: unrecoverableQId,
      courseId,
      chapterId: null,
      source: 'textbook_bank',
      type: 'calculation',
      difficulty: 'hard',
      stem: '某未知实验电路的示波器波形如下图所示，请直接读出图中峰值电压和周期。',
      options: [],
      answer: '5V, 2ms',
      rubric: [],
      explanation: '读图可得',
      knowledgePoints: [],
      tags: [],
      verifiedStatus: 'unverified',
      verifyNote: '',
      scopeStatus: 'in_scope',
      isAiGenerated: false,
      sourceBasis: '',
      commonMistake: '',
      stemHash: computeStemHash('某未知实验电路的示波器波形如下图所示'),
      ownerUserId: null,
      createdAt: now,
    });

    const audit = scanMissingImageQuestions({ courseId });
    assert.ok(audit.needsImageCount >= 2);
    const recItem = audit.items.find((i) => i.questionId === recoverableQId);
    const unrecItem = audit.items.find((i) => i.questionId === unrecoverableQId);
    assert.ok(recItem && recItem.recoverableMaterialMedia.length >= 1, 'Should match real material_media candidate');
    assert.ok(unrecItem && unrecItem.recoverableMaterialMedia.length === 0, 'Unmatched question must NOT fabricate images');

    // Run admin missing-image governance with real-material recovery + DB backup!
    const gov = applyMissingImageGovernanceByAdmin(adminUser, {
      courseId,
      autoRecoverFromMaterials: true,
      dryRun: false,
    });
    assert.ok(gov.backupDbPath && fs.existsSync(gov.backupDbPath));
    assert.equal(gov.autoRecoveredCount, 1);
    assert.equal(gov.markedNeedsImageCount, 1);

    // Recovered question is active in drill; unrecoverable question (needs_image=1) is EXCLUDED from drill!
    const drillQs = listQuestionsForUser({ courseId, userId: studentA.id }, studentA);
    assert.ok(drillQs.some((q) => q.id === recoverableQId), 'Recovered question should enter drill');
    assert.ok(!drillQs.some((q) => q.id === unrecoverableQId), 'Missing-image question must be excluded from drill');

    // Skipping an existing missing-image question must NOT mark wrong or pollute stats!
    const skipOutcome = await gradeSingleAnswer({
      question: {
        id: unrecoverableQId,
        courseId,
        chapterId: null,
        source: 'textbook_bank',
        type: 'calculation',
        difficulty: 'hard',
        stem: '某未知实验电路的示波器波形如下图所示，请直接读出图中峰值电压和周期。',
        options: [],
        answer: '5V, 2ms',
        rubric: [],
        explanation: '读图可得',
        knowledgePoints: [],
        linkedKps: [],
        tags: [],
        verifiedStatus: 'unverified',
        qualityStatus: 'unverified',
        verifyNote: '',
        scopeStatus: 'in_scope',
        isAiGenerated: false,
        isSharedCandidate: false,
        generationScope: 'course_shared',
        feedbackCount: 0,
        ownerUserId: null,
        creatorUserId: null,
        visibility: 'public',
        generationModel: '',
        originExamId: null,
        originQuestionId: null,
        shareStatus: 'none',
        shareSubmittedAt: null,
        shareReviewNote: '',
        usageCount: 0,
        sourceBasis: '',
        commonMistake: '',
        subQuestions: [],
        referenceDiagramCode: '',
        codeVerificationStatus: 'not_applicable',
        specialtyTag: '',
        conciseAnswer: '',
        keywords: [],
        memoryTip: '',
        textbookRef: '',
        media: [],
        needsImage: true,
        createdAt: now,
      },
      userAnswer: '',
      maxScore: 10,
      courseName: '测试课',
    });
    assert.equal(skipOutcome.gradingStatus, 'pending_grade');
    assert.equal(skipOutcome.failureCategory, 'missing_image_exempt');
    assert.equal(skipOutcome.isCorrect, null);
    assert.equal(skipOutcome.earnedScore, null);

    // Admin uploads replacement image via multipart HTTP -> clears needs_image=0 and question re-enters drill!
    const fd = new FormData();
    fd.append('image', new Blob([new Uint8Array(makeValidPng(420, 280, 0x77))], { type: 'image/png' }), 'wave.png');
    fd.append('role', 'stem');
    fd.append('caption', '管理员补传波形图');
    const upResp = await req(`/api/media/questions/${unrecoverableQId}`, {
      method: 'POST',
      cookie: adminCookie,
      formData: fd,
    });
    assert.equal(upResp.status, 201);
    const uploadedItem = upResp.json.item as { id: string };

    // Verify metadata reorder & role loading for AI
    const patchResp = await req(`/api/media/questions/${uploadedItem.id}`, {
      method: 'PATCH',
      cookie: adminCookie,
      body: { sortOrder: 2, caption: '补传示波器高清波形图' },
    });
    assert.equal(patchResp.status, 200);

    const drillAfterUpload = listQuestionsForUser({ courseId, userId: studentA.id }, studentA);
    assert.ok(drillAfterUpload.some((q) => q.id === unrecoverableQId), 'Question should return to drill once image uploaded');

    // Multimodal AI loader strictly separates stem vs reference_answer roles!
    const aiStemOnly = loadQuestionMediaForAi(unrecoverableQId, { includeStem: true, includeReferenceAnswer: false });
    assert.equal(aiStemOnly.length, 1);
    assert.equal(aiStemOnly[0].roleLabel, '题目原图');
    assert.match(aiStemOnly[0].dataUrl, /^data:image\/png;base64,/);
  });

  it('7. Specialty API returns full media, hides reference_answer during active mock exam, and exam export includes stem media without leaking answer media', async () => {
    const now = nowIso();
    const specQId = uid();
    insertQuestionRecord({
      id: specQId,
      courseId,
      chapterId: null,
      source: 'extracted_past_exam',
      type: 'calculation',
      difficulty: 'medium',
      stem: '某校园网拓扑如下图所示，请根据路由器接口 IP 计算子网划分结果。',
      options: [],
      answer: '子网1：202.115.3.0/26；子网2：202.115.3.64/26',
      rubric: ['写出子网划分'],
      explanation: '按主机数从大到小分配子网。',
      knowledgePoints: ['子网划分'],
      tags: ['网络拓扑'],
      verifiedStatus: 'human_verified',
      verifyNote: '',
      scopeStatus: 'in_scope',
      isAiGenerated: false,
      sourceBasis: '测试真题',
      commonMistake: '',
      specialtyTag: 'cn_calc_subnet',
      stemHash: computeStemHash('specialty-media-test-q'),
      ownerUserId: null,
      visibility: 'public',
      createdAt: now,
    });

    const stemItem = saveQuestionMediaBuffer({
      questionId: specQId,
      buffer: makeValidPng(640, 360, 0x33),
      role: 'stem',
      caption: '校园网拓扑图（原卷第2页）',
      sourceMaterialId: materialId,
      sourcePage: 2,
      bbox: [0.12, 0.27, 0.94, 0.625],
      extractionMethod: 'pdf_crop',
    });
    const refAnsItem = saveQuestionMediaBuffer({
      questionId: specQId,
      buffer: makeValidPng(500, 300, 0x44),
      role: 'reference_answer',
      caption: '标准答案路由表图示',
      sourceMaterialId: materialId,
      sourcePage: 5,
      extractionMethod: 'pdf_crop',
    });

    // Verify traceable bbox metadata serialized properly
    assert.deepEqual(stemItem.bbox, [0.12, 0.27, 0.94, 0.625]);
    assert.equal(stemItem.sourceMaterialId, materialId);
    assert.equal(stemItem.sourcePage, 2);

    // 1) Create a custom specialty targeting this question and verify GET /questions returns media!
    const createSpec = await req(`/api/specialties/course/${courseId}/custom`, {
      method: 'POST',
      cookie: adminCookie,
      body: {
        title: '带图拓扑子网专项测试',
        allowedTypes: ['calculation'],
        matchKeywords: ['校园网拓扑'],
      },
    });
    assert.equal(createSpec.status, 201);
    const specId = String((createSpec.json.id || (createSpec.json.module as { id?: string } | undefined)?.id) ?? '');
    assert.ok(specId, 'Custom specialty id must be returned');

    const specQsRes = await req(`/api/specialties/course/${courseId}/${specId}/questions`, {
      cookie: studentACookie,
    });
    assert.equal(specQsRes.status, 200, JSON.stringify(specQsRes.json));
    const specQs = specQsRes.json.questions as Array<{
      id: string;
      media?: Array<{ id: string; role: string; bbox?: number[] | null }>;
    }>;
    const hitQ = specQs.find((q) => q.id === specQId);
    assert.ok(hitQ, 'Specialty endpoint must return the matching question');
    assert.equal(hitQ?.media?.length, 2, 'Specialty endpoint must attach full media when no active mock exam');
    assert.ok(hitQ?.media?.some((m) => m.id === stemItem.id && m.role === 'stem'));
    assert.ok(hitQ?.media?.some((m) => m.id === refAnsItem.id && m.role === 'reference_answer'));

    // 2) Start an active mock exam containing specQId -> specialty API MUST strip reference_answer media!
    const activeExamId = uid();
    db.prepare(
      `INSERT INTO exams (id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, status, started_at)
       VALUES (?, ?, ?, '防剧透测试模拟考', 'mock_exam', '{}', 60, 10, 'in_progress', ?)`
    ).run(activeExamId, studentA.id, courseId, now);
    db.prepare(
      `INSERT INTO exam_items (id, exam_id, question_id, idx, max_score) VALUES (?, ?, ?, 0, 10)`
    ).run(uid(), activeExamId, specQId);

    const lockedSpecRes = await req(`/api/specialties/course/${courseId}/${specId}/questions`, {
      cookie: studentACookie,
    });
    assert.equal(lockedSpecRes.status, 200);
    const lockedQ = (lockedSpecRes.json.questions as Array<{ id: string; media?: Array<{ role: string }> }>).find(
      (q) => q.id === specQId
    );
    assert.ok(lockedQ?.media?.some((m) => m.role === 'stem'), 'Stem image remains visible');
    assert.ok(
      !lockedQ?.media?.some((m) => m.role === 'reference_answer' || m.role === 'explanation'),
      'Reference answer media MUST be hidden during active mock exam'
    );

    // 3) Exam Markdown export: includeAnswers=false emits ONLY stem media; includeAnswers=true emits BOTH!
    const mdNoAns = exportExamMarkdownForUser(studentA.id, activeExamId, false);
    assert.ok(mdNoAns.includes(`/api/media/questions/${stemItem.id}`), 'Export without answers must include stem image');
    assert.ok(
      !mdNoAns.includes(`/api/media/questions/${refAnsItem.id}`),
      'Export without answers must NOT leak reference_answer image'
    );
    const mdWithAns = exportExamMarkdownForUser(studentA.id, activeExamId, true);
    assert.ok(mdWithAns.includes(`/api/media/questions/${stemItem.id}`), 'Export with answers includes stem image');
    assert.ok(mdWithAns.includes(`/api/media/questions/${refAnsItem.id}`), 'Export with answers includes reference_answer image');

    // Clean up active exam so studentA is unlocked
    db.prepare("UPDATE exams SET status = 'graded' WHERE id = ?").run(activeExamId);
  });

  it('8. Admin 5-state image quality governance (wrong_image / cropped_incomplete / verified), role switch, and student image-issue feedback', async () => {
    const now = nowIso();
    const govQId = uid();
    insertQuestionRecord({
      id: govQId,
      courseId,
      chapterId: null,
      source: 'extracted_past_exam',
      type: 'short_answer',
      difficulty: 'medium',
      stem: '考虑下图所示路由器互联网络，写出各网段 MAC 与 IP 地址。',
      options: [],
      answer: 'A->R1, R2->D',
      rubric: ['写出源目的MAC'],
      explanation: '路由器转发修改 MAC 不改 IP。',
      knowledgePoints: ['IP转发'],
      tags: [],
      verifiedStatus: 'unverified',
      verifyNote: '',
      scopeStatus: 'in_scope',
      isAiGenerated: false,
      sourceBasis: '',
      commonMistake: '',
      stemHash: computeStemHash('gov-media-feedback-test-q'),
      ownerUserId: null,
      visibility: 'public',
      createdAt: now,
    });

    const m = saveQuestionMediaBuffer({
      questionId: govQId,
      buffer: makeValidPng(500, 220, 0x55),
      role: 'stem',
      caption: '初版裁切图',
    });

    // Student reports image-related feedback (cropped_image & answer_leaked_in_image)
    const fbRes = await req(`/api/questions/${govQId}/feedback`, {
      method: 'POST',
      cookie: studentACookie,
      body: {
        issueType: 'cropped_image',
        description: '右下角 IP 地址 192.168.234.234 被裁切了',
      },
    });
    assert.equal(fbRes.status, 201);
    assert.equal(fbRes.json.issueType, 'cropped_image');

    // Admin marks cropped_incomplete, then wrong_image (gates needs_image=1), then switches role & verifies!
    const markCrop = await req(`/api/media/questions/${govQId}/resolve-missing`, {
      method: 'POST',
      cookie: adminCookie,
      body: { status: 'cropped_incomplete', reason: '右下角 IP 被截断' },
    });
    assert.equal(markCrop.status, 200);
    assert.equal(markCrop.json.imageReviewStatus, 'cropped_incomplete');
    assert.equal(markCrop.json.needsImage, false);

    const markWrong = await req(`/api/media/questions/${govQId}/resolve-missing`, {
      method: 'POST',
      cookie: adminCookie,
      body: { status: 'wrong_image', reason: '复用错图待替换' },
    });
    assert.equal(markWrong.status, 200);
    assert.equal(markWrong.json.imageReviewStatus, 'wrong_image');
    assert.equal(markWrong.json.needsImage, true);

    // Admin switches role to reference_answer and updates bbox/page traceability
    const switchRole = await req(`/api/media/questions/${m.id}`, {
      method: 'PATCH',
      cookie: adminCookie,
      body: { role: 'reference_answer', sourceMaterialId: materialId, sourcePage: 3, bbox: [0.24, 0.216, 0.82, 0.338] },
    });
    assert.equal(switchRole.status, 200);
    const updatedItem = switchRole.json.item as { role: string; sourcePage: number; bbox: number[] };
    assert.equal(updatedItem.role, 'reference_answer');
    assert.equal(updatedItem.sourcePage, 3);
    assert.deepEqual(updatedItem.bbox, [0.24, 0.216, 0.82, 0.338]);

    // Admin marks verified
    const markVerified = await req(`/api/media/questions/${govQId}/resolve-missing`, {
      method: 'POST',
      cookie: adminCookie,
      body: { status: 'verified' },
    });
    assert.equal(markVerified.status, 200);
    assert.equal(markVerified.json.imageReviewStatus, 'verified');
    assert.equal(markVerified.json.needsImage, false);
  });
});
