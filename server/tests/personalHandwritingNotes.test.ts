import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import express from 'express';

import type { HandwritingDocument, HandwritingPage, PersonalNoteBlock } from '../../shared/contracts/index.ts';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-pnotes-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminPNotes123!';

const { db, nowIso, uid } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const coursesRoutes = (await import('../routes/courses.ts')).default;
const studyHubRoutes = (await import('../routes/studyHub.ts')).default;
const { handwritingRoutes } = await import('../modules/handwriting/index.ts');
const { personalNotesRoutes } = await import('../modules/personal-notes/index.ts');
const { updateAdminProviderConfig } = await import('../infrastructure/ai/providerConfig.ts');
const {
  classifyNoteDisplayMode,
  computePageContentBounds,
  hasMeaningfulHandwritingPage,
} = await import('../../src/features/notes/utils/noteContentUtils.ts');

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let server: http.Server | undefined;
let mockAiServer: http.Server | undefined;
let baseUrl = '';
let mockAiUrl = '';

let adminToken = '';
let stuAToken = '';
let stuBToken = '';
let stuAId = '';
let courseId = '';
let chapterId = '';
let kpId = '';
let questionId = '';

async function apiReq(
  method: string,
  route: string,
  options?: { token?: string; body?: unknown }
): Promise<{ status: number; json: Record<string, any> }> {
  const headers: Record<string, string> = {};
  if (options?.token) headers.Authorization = `Bearer ${options.token}`;
  if (options?.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text) as Record<string, any>;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

function makeSamplePage(id = 'pg_sample_1', label = '第 1 页'): HandwritingPage {
  return {
    id,
    order: 0,
    label,
    template: 'grid',
    orientation: 'portrait',
    width: 1000,
    height: 1414,
    strokes: [
      {
        id: 'st_sample_1',
        tool: 'pen',
        color: '#1d4ed8',
        width: 2.8,
        opacity: 1,
        pressureEnabled: true,
        points: [
          [0.15, 0.25, 0.5],
          [0.45, 0.25, 0.7],
          [0.75, 0.25, 0.6],
        ],
        bbox: [0.15, 0.25, 0.75, 0.25],
      },
    ],
    shapes: [
      {
        id: 'sh_sample_1',
        kind: 'uml_include',
        x1: 0.2,
        y1: 0.5,
        x2: 0.7,
        y2: 0.5,
        color: '#0f172a',
        strokeWidth: 2,
      },
    ],
    texts: [
      {
        id: 'tx_sample_1',
        x: 0.2,
        y: 0.7,
        text: '2^6 - 2 = 62',
        color: '#dc2626',
        fontSize: 18,
      },
    ],
    updatedAt: nowIso(),
  };
}

before(async () => {
  mockAiServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-pnote-mock',
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: '### 识别结果\n可用主机数公式：$$2^{32-n} - 2 = 2^6 - 2 = 62$$',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 140, completion_tokens: 55, total_tokens: 195 },
        })
      );
    });
  });
  await new Promise<void>((resolve) => mockAiServer!.listen(0, '127.0.0.1', () => resolve()));
  const aiAddr = mockAiServer.address() as { port: number };
  mockAiUrl = `http://127.0.0.1:${aiAddr.port}/v1`;

  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/courses', coursesRoutes);
  app.use('/api/hub', studyHubRoutes);
  app.use('/api/handwriting', handwritingRoutes);
  app.use('/api/personal-notes', personalNotesRoutes);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : 'Internal error' });
  });

  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const loginAdmin = await apiReq('POST', '/api/auth/login', {
    body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
  });
  assert.equal(loginAdmin.status, 200);
  adminToken = String(loginAdmin.json.token);

  for (const stu of [
    { username: 'pn_stu_a', displayName: '笔记学生A', password: 'PasswordA123!' },
    { username: 'pn_stu_b', displayName: '笔记学生B', password: 'PasswordB123!' },
  ]) {
    const cr = await apiReq('POST', '/api/auth/users', { token: adminToken, body: { ...stu, role: 'student' } });
    assert.equal(cr.status, 201);
  }
  const loginA = await apiReq('POST', '/api/auth/login', {
    body: { username: 'pn_stu_a', password: 'PasswordA123!' },
  });
  stuAToken = String(loginA.json.token);
  stuAId = String(loginA.json.user.id);

  const loginB = await apiReq('POST', '/api/auth/login', {
    body: { username: 'pn_stu_b', password: 'PasswordB123!' },
  });
  stuBToken = String(loginB.json.token);

  const cRes = await apiReq('POST', '/api/courses', {
    token: adminToken,
    body: { name: '计算机网络笔记测试课', visibility: 'public', targetScore: 90 },
  });
  assert.equal(cRes.status, 201);
  courseId = String(cRes.json.id);

  const now = nowIso();
  chapterId = uid();
  db.prepare(
    `INSERT INTO chapters (id, course_id, idx, title, content, guide_markdown, updated_at)
     VALUES (?, ?, 1, '第4章 网络层', 'IP地址与子网划分', '## 子网划分精讲', ?)`
  ).run(chapterId, courseId, now);

  kpId = uid();
  db.prepare(
    `INSERT INTO knowledge_points (id, course_id, chapter_id, name, summary, created_at)
     VALUES (?, ?, ?, '子网划分', '借用主机位划分子网', ?)`
  ).run(kpId, courseId, chapterId, now);

  questionId = uid();
  db.prepare(
    `INSERT INTO questions (id, course_id, chapter_id, type, stem, options_json, answer, explanation, difficulty, knowledge_points_json, source, is_ai_generated, verified_status, created_at)
     VALUES (?, ?, ?, 'single_choice', '将 192.168.1.0/24 划分为 4 个子网的掩码是？', '["A. /25","B. /26","C. /27","D. /28"]', 'B', '借用2位主机位得/26', 'medium', '["子网划分"]', 'manual', 0, 'human_verified', ?)`
  ).run(questionId, courseId, chapterId, now);
});

after(async () => {
  await new Promise<void>((resolve) => (!server ? resolve() : server.close(() => resolve())));
  await new Promise<void>((resolve) => (!mockAiServer ? resolve() : mockAiServer.close(() => resolve())));
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('1. Hybrid Text + Editable Vector Handwriting Notes & Legacy Compatibility', () => {
  test('creates standalone hybrid note, preserves editable vector strokes & blocks, and supports multi-page edits', async () => {
    const cr = await apiReq('POST', '/api/personal-notes', {
      token: stuAToken,
      body: {
        title: '子网划分快速计算方法',
        courseId,
        initialMode: 'hybrid',
        paperTemplate: 'grid',
        initialMarkdown: '先根据主机数量确定主机位数。',
      },
    });
    assert.equal(cr.status, 201);
    const note = cr.json.note;
    assert.equal(note.noteKind, 'hybrid');
    assert.equal(note.pageCount, 1);
    assert.equal(note.revision, 1);

    const hwDoc: HandwritingDocument = note.handwritingDoc;
    const page1 = hwDoc.pages[0];
    const page2 = makeSamplePage('pg_2', '第 2 页');
    page2.order = 1;
    const updatedDoc: HandwritingDocument = {
      ...hwDoc,
      pages: [{ ...page1, strokes: makeSamplePage().strokes }, page2],
      activePageId: page2.id,
    };
    const updatedBlocks: PersonalNoteBlock[] = [
      { id: 'b1', type: 'heading', level: 2, text: '子网划分核心步骤' },
      { id: 'b2', type: 'text', markdown: '注意：网络地址和广播地址需要单独考虑。' },
      { id: 'b3', type: 'handwriting', pageId: page1.id, caption: '手写公式与计算过程' },
      { id: 'b4', type: 'formula', latex: '2^{32-n} - 2', caption: '可用主机数' },
      { id: 'b5', type: 'handwriting', pageId: page2.id, caption: '手写拓扑示意图' },
      { id: 'b6', type: 'image', dataUrl: TINY_PNG, caption: '题目截图' },
    ];

    const saved = await apiReq('PUT', `/api/personal-notes/${note.id}`, {
      token: stuAToken,
      body: {
        contentBlocks: updatedBlocks,
        handwritingDoc: updatedDoc,
        thumbnailDataUrl: TINY_PNG,
        isStarred: true,
        isExamFocus: true,
        expectedRevision: 1,
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.note.revision, 2);
    assert.equal(saved.json.note.pageCount, 2);
    assert.equal(saved.json.note.noteKind, 'hybrid');
    assert.equal(saved.json.note.isStarred, true);
    assert.equal(saved.json.note.isExamFocus, true);

    // Reload and verify raw editable vector strokes are 100% preserved!
    const reloaded = await apiReq('GET', `/api/personal-notes/${note.id}`, { token: stuAToken });
    assert.equal(reloaded.status, 200);
    assert.equal(reloaded.json.note.handwritingDoc.pages[0].strokes[0].color, '#1d4ed8');
    assert.equal(reloaded.json.note.handwritingDoc.pages[1].shapes[0].kind, 'uml_include');
    assert.equal(reloaded.json.note.contentBlocks.length, 6);
  });

  test('historical user_notes_bookmarks text notes are seamlessly projected and materialized without data loss', async () => {
    // Seed a legacy text note via old /api/hub/bookmarks endpoint
    const leg = await apiReq('PUT', '/api/hub/bookmarks', {
      token: stuAToken,
      body: {
        courseId,
        targetType: 'kp',
        targetId: kpId,
        isBookmarked: true,
        noteMarkdown: '历史文字笔记：CIDR 聚合要找最长公共前缀。',
      },
    });
    assert.equal(leg.status, 200);

    // List personal notes -> legacy note MUST appear automatically!
    const list1 = await apiReq('GET', `/api/personal-notes?courseId=${courseId}`, { token: stuAToken });
    assert.equal(list1.status, 200);
    const projected = list1.json.items.find((x: any) => x.targetType === 'kp' && x.targetId === kpId);
    assert.ok(projected, 'Legacy bookmark note should appear in personal notes list');
    assert.equal(projected.isLegacyBookmark, true);
    assert.match(projected.plainTextPreview, /CIDR 聚合/);

    // Materialize by opening by-target with handwriting page -> keeps legacy text AND adds handwriting page!
    const opened = await apiReq(
      'GET',
      `/api/personal-notes/by-target?targetType=kp&targetId=${kpId}&courseId=${courseId}&ensureHandwritingPage=1`,
      { token: stuAToken }
    );
    assert.equal(opened.status, 200);
    assert.match(opened.json.note.plainText, /CIDR 聚合/);
    assert.equal(opened.json.note.pageCount, 1);
    assert.equal(opened.json.note.noteKind, 'hybrid');
  });
});

describe('2. One-Click Scratchpad Transfer (Whole Page, Lasso Selection, Multi-Page) & Lifecycle Safety', () => {
  test('transfers current page, lasso selection, and multi-page idempotently and isolates lifecycle from scratchpad/course deletion', async () => {
    // Save a scratchpad doc first
    const scratchScope = `course:${courseId}:q:${questionId}:scratch`;
    const scratchPage1 = makeSamplePage('sc_p1', '草稿第1页');
    const scratchPage2 = makeSamplePage('sc_p2', '草稿第2页');
    scratchPage2.order = 1;
    const putScratch = await apiReq('PUT', '/api/handwriting/doc', {
      token: stuAToken,
      body: {
        doc: {
          scopeKey: scratchScope,
          courseId,
          questionId,
          sheetKind: 'scratchpad',
          version: 1,
          activePageId: 'sc_p1',
          pages: [scratchPage1, scratchPage2],
          updatedAt: nowIso(),
        },
      },
    });
    assert.equal(putScratch.status, 200);

    // 1. Transfer current page to Current Question Note with idempotencyKey
    const idemKey = 'xfer_test_key_001';
    const t1 = await apiReq('POST', '/api/personal-notes/transfer', {
      token: stuAToken,
      body: {
        mode: 'current_page',
        destination: 'question',
        courseId,
        targetId: questionId,
        pages: [scratchPage1],
        thumbnailDataUrl: TINY_PNG,
        idempotencyKey: idemKey,
      },
    });
    assert.equal(t1.status, 201);
    assert.equal(t1.json.deduplicated, false);
    assert.equal(t1.json.addedPageCount, 1);
    const qNoteId = t1.json.note.id;

    // Duplicate click with same idempotencyKey MUST NOT duplicate pages!
    const t1Dup = await apiReq('POST', '/api/personal-notes/transfer', {
      token: stuAToken,
      body: {
        mode: 'current_page',
        destination: 'question',
        courseId,
        targetId: questionId,
        pages: [scratchPage1],
        idempotencyKey: idemKey,
      },
    });
    assert.equal(t1Dup.status, 201);
    assert.equal(t1Dup.json.deduplicated, true);
    assert.equal(t1Dup.json.addedPageCount, 0);
    assert.equal(t1Dup.json.note.pageCount, 1);

    // 2. Lasso Selection transfer to Existing Note
    const tSel = await apiReq('POST', '/api/personal-notes/transfer', {
      token: stuAToken,
      body: {
        mode: 'selection',
        destination: 'existing_note',
        existingNoteId: qNoteId,
        selection: {
          strokes: scratchPage1.strokes,
          shapes: scratchPage1.shapes,
          texts: [],
          template: 'grid',
          orientation: 'portrait',
        },
        idempotencyKey: 'xfer_sel_002',
      },
    });
    assert.equal(tSel.status, 201);
    assert.equal(tSel.json.note.pageCount, 2);

    // 3. Multi-Page transfer to New Standalone Note
    const tMulti = await apiReq('POST', '/api/personal-notes/transfer', {
      token: stuAToken,
      body: {
        mode: 'multi_page',
        destination: 'new_note',
        courseId,
        newTitle: '多页草稿汇总',
        pages: [scratchPage1, scratchPage2],
        idempotencyKey: 'xfer_multi_003',
      },
    });
    assert.equal(tMulti.status, 201);
    assert.equal(tMulti.json.note.pageCount, 2);

    // 4. Delete source scratchpad -> transferred note MUST remain 100% intact with independent stroke IDs!
    const delScratch = await apiReq('DELETE', `/api/handwriting/doc?scopeKey=${encodeURIComponent(scratchScope)}`, {
      token: stuAToken,
    });
    assert.equal(delScratch.status, 200);

    const stillThere = await apiReq('GET', `/api/personal-notes/${qNoteId}`, { token: stuAToken });
    assert.equal(stillThere.status, 200);
    assert.equal(stillThere.json.note.pageCount, 2);
    assert.notEqual(stillThere.json.note.handwritingDoc.pages[0].strokes[0].id, 'st_sample_1');

    // 5. Delete personal note -> original question MUST remain intact!
    const delNote = await apiReq('DELETE', `/api/personal-notes/${qNoteId}`, { token: stuAToken });
    assert.equal(delNote.status, 200);
    const qStillExists = db.prepare('SELECT id FROM questions WHERE id = ?').get(questionId);
    assert.ok(qStillExists, 'Deleting personal note must NEVER delete the linked question');
  });
});

describe('3. Multi-Device Revision Conflict Handling & 3-Account Data Isolation', () => {
  test('detects stale device revision with 409 and preserves conflict copy cleanly', async () => {
    const cr = await apiReq('POST', '/api/personal-notes', {
      token: stuAToken,
      body: { title: '跨设备同步测试', courseId, initialMode: 'text', initialMarkdown: '初始内容' },
    });
    assert.equal(cr.status, 201);
    const noteId = cr.json.note.id;

    // Device B (desktop) saves first: rev 1 -> rev 2
    const devB = await apiReq('PUT', `/api/personal-notes/${noteId}`, {
      token: stuAToken,
      body: {
        contentBlocks: [{ id: 'b1', type: 'text', markdown: '电脑端更新内容' }],
        expectedRevision: 1,
      },
    });
    assert.equal(devB.status, 200);
    assert.equal(devB.json.note.revision, 2);

    // Device A (iPad offline) tries to save with stale expectedRevision=1 -> MUST return 409!
    const devAConflict = await apiReq('PUT', `/api/personal-notes/${noteId}`, {
      token: stuAToken,
      body: {
        contentBlocks: [{ id: 'b1', type: 'text', markdown: 'iPad 离线手写更新' }],
        expectedRevision: 1,
      },
    });
    assert.equal(devAConflict.status, 409);
    assert.equal(devAConflict.json.code, 'NOTE_VERSION_CONFLICT');
    assert.match(devAConflict.json.serverNote.plainText, /电脑端更新内容/);

    // Device A saves conflict copy -> BOTH versions safely preserved!
    const devACopy = await apiReq('PUT', `/api/personal-notes/${noteId}`, {
      token: stuAToken,
      body: {
        title: '跨设备同步测试',
        contentBlocks: [{ id: 'b1', type: 'text', markdown: 'iPad 离线手写更新' }],
        expectedRevision: 1,
        createConflictCopy: true,
      },
    });
    assert.equal(devACopy.status, 200);
    assert.ok(devACopy.json.conflictCopy, 'Conflict copy should be created');
    assert.match(devACopy.json.conflictCopy.title, /冲突副本/);
    assert.match(devACopy.json.note.plainText, /电脑端更新内容/);
  });

  test('strictly isolates personal notes across 3 accounts (Student A, Student B, Admin)', async () => {
    const crA = await apiReq('POST', '/api/personal-notes', {
      token: stuAToken,
      body: { title: '学生A私密手写笔记', courseId, initialMode: 'handwriting' },
    });
    assert.equal(crA.status, 201);
    const noteAId = crA.json.note.id;

    // Student B CANNOT read, update, or delete Student A's note
    assert.equal((await apiReq('GET', `/api/personal-notes/${noteAId}`, { token: stuBToken })).status, 403);
    assert.equal(
      (await apiReq('PUT', `/api/personal-notes/${noteAId}`, { token: stuBToken, body: { title: '被篡改' } })).status,
      403
    );
    assert.equal((await apiReq('DELETE', `/api/personal-notes/${noteAId}`, { token: stuBToken })).status, 403);

    // Admin ALSO cannot view or tamper with Student A's personal note!
    assert.equal((await apiReq('GET', `/api/personal-notes/${noteAId}`, { token: adminToken })).status, 403);

    // Listing for Student B & Admin contains ZERO of Student A's notes
    const listB = await apiReq('GET', '/api/personal-notes', { token: stuBToken });
    assert.equal(listB.json.items.some((x: any) => x.id === noteAId), false);
    const listAdmin = await apiReq('GET', '/api/personal-notes', { token: adminToken });
    assert.equal(listAdmin.json.items.some((x: any) => x.id === noteAId), false);
  });
});

describe('4. AI Vision Handwriting Note Assist & Strict On-Demand Token Metering', () => {
  test('rejects non-vision model cleanly for image OCR, succeeds with vision model, and logs exact tokens under user', async () => {
    const cr = await apiReq('POST', '/api/personal-notes', {
      token: stuAToken,
      body: { title: 'AI 识别手写公式测试', courseId, initialMode: 'handwriting' },
    });
    const noteId = cr.json.note.id;

    // Zero tokens consumed on ordinary create/get/save!
    const beforeUsage = db
      .prepare("SELECT COUNT(*) AS c FROM ai_usage_logs WHERE user_id = ? AND feature = 'personal_note_ai'")
      .get(stuAId) as { c: number };
    assert.equal(beforeUsage.c, 0);

    // Configure text-only deepseek-chat (Gemini disabled) -> MUST reject image assist transparently!
    updateAdminProviderConfig('deepseek', {
      enabled: true,
      apiBaseUrl: mockAiUrl,
      apiKey: 'sk-text-only-key',
      defaultModel: 'deepseek-chat',
    });
    updateAdminProviderConfig('gemini', { enabled: false });

    const noVisionRes = await apiReq('POST', `/api/personal-notes/${noteId}/ai-assist`, {
      token: stuAToken,
      body: { action: 'to_latex', imageDataUrl: TINY_PNG },
    });
    assert.equal(noVisionRes.status, 400);
    assert.equal(noVisionRes.json.code, 'VISION_MODEL_REQUIRED');

    // Configure vision-capable gpt-4o -> succeeds and records exact usage!
    updateAdminProviderConfig('deepseek', {
      enabled: true,
      apiBaseUrl: mockAiUrl,
      apiKey: 'sk-vision-key',
      defaultModel: 'gpt-4o',
      studentAllowedModels: ['deepseek-chat', 'gpt-4o'],
    });
    const visionRes = await apiReq('POST', `/api/personal-notes/${noteId}/ai-assist`, {
      token: stuAToken,
      body: { action: 'to_latex', imageDataUrl: TINY_PNG },
    });
    assert.equal(visionRes.status, 200);
    assert.equal(visionRes.json.ok, true);
    assert.match(visionRes.json.contentMarkdown, /2\^\{32-n\}/);
    assert.equal(visionRes.json.usage.totalTokens, 195);

    const afterUsage = db
      .prepare("SELECT total_tokens FROM ai_usage_logs WHERE user_id = ? AND feature = 'personal_note_ai'")
      .all(stuAId) as Array<{ total_tokens: number }>;
    assert.equal(afterUsage.length, 1);
    assert.equal(afterUsage[0].total_tokens, 195);
  });
});

describe('5. Sidebar Unification, Read-Only Lookup, Accurate Dot Detection & Smart Crop Utils', () => {
  test('createIfMissing=0 creates ZERO empty DB rows and returns virtual legacy note without mutating DB', async () => {
    const qBlank = uid();
    const now = nowIso();
    db.prepare(
      `INSERT INTO questions (id, course_id, chapter_id, type, stem, options_json, answer, explanation, knowledge_points_json, difficulty, source, visibility, scope_status, created_at)
       VALUES (?, ?, ?, 'single_choice', '空白笔记探测题', '[]', 'A', '', '[]', 'easy', 'manual', 'public', 'in_scope', ?)`
    ).run(qBlank, courseId, chapterId, now);

    const beforeCount = (db.prepare('SELECT COUNT(*) AS c FROM personal_notes WHERE user_id = ?').get(stuAId) as { c: number }).c;

    // Opening blank sidebar panel with createIfMissing=0 MUST return note=null and insert 0 rows!
    const lookupBlank = await apiReq(
      'GET',
      `/api/personal-notes/by-target?targetType=question&targetId=${qBlank}&courseId=${courseId}&createIfMissing=0`,
      { token: stuAToken }
    );
    assert.equal(lookupBlank.status, 200);
    assert.equal(lookupBlank.json.note, null);

    const afterBlankCount = (db.prepare('SELECT COUNT(*) AS c FROM personal_notes WHERE user_id = ?').get(stuAId) as { c: number }).c;
    assert.equal(afterBlankCount, beforeCount);

    // If a legacy text bookmark exists, read-only lookup returns virtual legacy note WITHOUT inserting into personal_notes
    db.prepare(
      `INSERT INTO user_notes_bookmarks (id, user_id, course_id, target_type, target_id, is_bookmarked, note_markdown, updated_at)
       VALUES (?, ?, ?, 'question', ?, 1, '历史文字公式 $a^2+b^2=c^2$', ?)`
    ).run(uid(), stuAId, courseId, qBlank, now);

    const lookupLegacy = await apiReq(
      'GET',
      `/api/personal-notes/by-target?targetType=question&targetId=${qBlank}&courseId=${courseId}&createIfMissing=0`,
      { token: stuAToken }
    );
    assert.equal(lookupLegacy.status, 200);
    assert.equal(lookupLegacy.json.note?.id, `legacy:question:${qBlank}`);
    assert.equal(lookupLegacy.json.note?.isLegacyBookmark, true);
    assert.equal(lookupLegacy.json.note?.contentBlocks[0]?.markdown, '历史文字公式 $a^2+b^2=c^2$');
    const afterLegacyCount = (db.prepare('SELECT COUNT(*) AS c FROM personal_notes WHERE user_id = ?').get(stuAId) as { c: number }).c;
    assert.equal(afterLegacyCount, beforeCount);
  });

  test('pure handwriting dot detection, erased-page exclusion, and anti-clobber AI append sync', async () => {
    const qHw = uid();
    const now = nowIso();
    db.prepare(
      `INSERT INTO questions (id, course_id, chapter_id, type, stem, options_json, answer, explanation, knowledge_points_json, difficulty, source, visibility, scope_status, created_at)
       VALUES (?, ?, ?, 'calculation', '纯手写圆点与防覆盖测试题', '[]', '62', '', '[]', 'medium', 'manual', 'public', 'in_scope', ?)`
    ).run(qHw, courseId, chapterId, now);

    // Transfer scratchpad ink ONLY (zero text!) to qHw
    const page = makeSamplePage('pg_hw_dot_1', '第 1 页');
    const tr = await apiReq('POST', '/api/personal-notes/transfer', {
      token: stuAToken,
      body: {
        mode: 'current_page',
        destination: 'question',
        courseId,
        targetId: qHw,
        pages: [page],
        idempotencyKey: `idem_dot_${qHw}`,
      },
    });
    assert.equal(tr.status, 201);
    const hwNoteId = tr.json.note.id;
    assert.equal(tr.json.note.noteKind, 'handwriting');
    assert.equal(tr.json.note.plainText, '');

    // Course bookmarks endpoint MUST report hasNote: true for pure handwriting note!
    const bmList1 = await apiReq('GET', `/api/hub/bookmarks/course/${courseId}?targetType=question`, { token: stuAToken });
    assert.equal(bmList1.status, 200);
    const hwEntry1 = (bmList1.json as unknown as any[]).find((x) => x.targetId === qHw);
    assert.ok(hwEntry1, 'Pure handwriting note must appear in course bookmarks presence map');
    assert.equal(hwEntry1.hasNote, true);
    assert.equal(hwEntry1.noteKind, 'handwriting');
    assert.equal(hwEntry1.nonBlankPageCount, 1);

    // Global AI appending text via /api/hub/bookmarks (mode: append) MUST preserve handwriting & upgrade to hybrid!
    const aiAppend = await apiReq('PUT', '/api/hub/bookmarks', {
      token: stuAToken,
      body: {
        courseId,
        targetType: 'question',
        targetId: qHw,
        noteMarkdown: 'AI 助教补充：注意子网掩码借位数量',
        mode: 'append',
      },
    });
    assert.equal(aiAppend.status, 200);
    assert.equal(aiAppend.json.hasNote, true);
    assert.equal(aiAppend.json.noteKind, 'hybrid');

    const afterAiNote = await apiReq('GET', `/api/personal-notes/${hwNoteId}`, { token: stuAToken });
    assert.equal(afterAiNote.json.note.noteKind, 'hybrid');
    assert.equal(afterAiNote.json.note.handwritingDoc.pages[0].strokes.length, 1);
    assert.match(afterAiNote.json.note.plainText, /AI 助教补充/);

    // Clearing text blocks via PUT /api/hub/bookmarks (mode: replace, confirmClear: true) MUST NOT erase handwriting!
    const clearText = await apiReq('PUT', '/api/hub/bookmarks', {
      token: stuAToken,
      body: {
        courseId,
        targetType: 'question',
        targetId: qHw,
        noteMarkdown: '',
        mode: 'replace',
        confirmClear: true,
      },
    });
    assert.equal(clearText.status, 200);
    assert.equal(clearText.json.hasNote, true, 'Handwriting still exists even after text cleared');
    assert.equal(clearText.json.noteKind, 'handwriting');

    // Erasing all handwriting strokes (leaving only an eraser_pixel stroke) -> hasNote MUST become false!
    const erasedDoc: HandwritingDocument = {
      ...afterAiNote.json.note.handwritingDoc,
      pages: [
        {
          ...afterAiNote.json.note.handwritingDoc.pages[0],
          strokes: [
            {
              id: 'st_eraser_only',
              tool: 'eraser_pixel',
              color: '#000000',
              width: 12,
              opacity: 1,
              pressureEnabled: false,
              points: [[0.2, 0.2, 0.5], [0.5, 0.5, 0.5]],
              bbox: [0.2, 0.2, 0.5, 0.5],
            },
          ],
          shapes: [],
          texts: [],
        },
      ],
    };
    const saveErased = await apiReq('PUT', `/api/personal-notes/${hwNoteId}`, {
      token: stuAToken,
      body: { contentBlocks: [], handwritingDoc: erasedDoc, force: true },
    });
    assert.equal(saveErased.status, 200);
    assert.equal(saveErased.json.note.hasMeaningfulContent, false);

    const bmListErased = await apiReq('GET', `/api/hub/bookmarks/course/${courseId}?targetType=question`, { token: stuAToken });
    const erasedEntry = (bmListErased.json as unknown as any[]).find((x) => x.targetId === qHw);
    assert.equal(Boolean(erasedEntry?.hasNote), false, 'Completely erased page must NOT light up the note dot');
  });

  test('pure frontend noteContentUtils classify 4 display modes and compute tight smart-crop bounds without mutating page', () => {
    const topHalfPage: HandwritingPage = {
      id: 'pg_top',
      order: 0,
      label: '第 1 页',
      template: 'grid',
      orientation: 'portrait',
      width: 1000,
      height: 1414,
      strokes: [
        {
          id: 's1',
          tool: 'pen',
          color: '#1d4ed8',
          width: 3,
          opacity: 1,
          pressureEnabled: true,
          points: [[0.12, 0.1, 0.5], [0.68, 0.22, 0.6]],
          bbox: [0.12, 0.1, 0.68, 0.22],
        },
      ],
      shapes: [],
      texts: [],
      updatedAt: nowIso(),
    };
    const bounds = computePageContentBounds(topHalfPage);
    assert.ok(bounds);
    assert.equal(bounds.minX, 0.12);
    assert.equal(bounds.minY, 0.1);
    assert.equal(bounds.maxX, 0.68);
    assert.equal(bounds.maxY, 0.22);
    // Original stroke coordinates untouched
    assert.deepEqual(topHalfPage.strokes[0].points[0], [0.12, 0.1, 0.5]);

    const blankPage: HandwritingPage = { ...topHalfPage, id: 'pg_blank', strokes: [] };
    assert.equal(hasMeaningfulHandwritingPage(blankPage), false);

    const baseNote = {
      id: 'n1',
      userId: 'u1',
      courseId: 'c1',
      courseName: '测试课',
      title: 'T',
      targetType: 'question' as const,
      targetId: 'q1',
      chapterId: null,
      chapterTitle: '',
      kpIds: [],
      kpNames: [],
      noteKind: 'text' as const,
      plainTextPreview: '',
      plainText: '',
      thumbnailDataUrl: null,
      pageCount: 0,
      lastPageIndex: 0,
      isStarred: false,
      isExamFocus: false,
      revision: 1,
      contentBlocks: [] as PersonalNoteBlock[],
      handwritingDoc: null as HandwritingDocument | null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };

    assert.equal(classifyNoteDisplayMode(null), 'empty');
    assert.equal(classifyNoteDisplayMode(baseNote), 'empty');
    assert.equal(
      classifyNoteDisplayMode({
        ...baseNote,
        plainText: '码分复用公式',
        contentBlocks: [{ id: 'b1', type: 'text', markdown: '码分复用公式' }],
      }),
      'text_only'
    );
    const hwDoc: HandwritingDocument = {
      scopeKey: 'note:n1',
      courseId: 'c1',
      questionId: 'q1',
      examId: null,
      examItemId: null,
      sheetKind: 'note',
      version: 1,
      activePageId: 'pg_top',
      pages: [topHalfPage],
      updatedAt: nowIso(),
    };
    assert.equal(classifyNoteDisplayMode({ ...baseNote, handwritingDoc: hwDoc }), 'handwriting_only');
    assert.equal(
      classifyNoteDisplayMode({
        ...baseNote,
        plainText: '混合文字',
        contentBlocks: [
          { id: 'b1', type: 'text', markdown: '混合文字' },
          { id: 'b2', type: 'handwriting', pageId: 'pg_top' },
        ],
        handwritingDoc: hwDoc,
      }),
      'hybrid'
    );
  });
});
