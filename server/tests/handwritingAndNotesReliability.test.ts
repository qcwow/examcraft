import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import express from 'express';

import type {
  HandwritingDocument,
  HandwritingPage,
  HandwritingStroke,
  LocalStorageWriteResult,
  PersonalNoteDetail,
  StoredLocalHandwritingRecord,
  StoredLocalPersonalNoteRecord,
} from '../../shared/contracts/index.ts';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-hw-notes-rel-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminRelTest123!';

const { db, nowIso, uid } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const coursesRoutes = (await import('../routes/courses.ts')).default;
const studyHubRoutes = (await import('../routes/studyHub.ts')).default;
const { handwritingRoutes } = await import('../modules/handwriting/index.ts');
const { personalNotesRoutes } = await import('../modules/personal-notes/index.ts');
const { updateAdminProviderConfig } = await import('../infrastructure/ai/providerConfig.ts');
const { HandwritingSyncCoordinator } = await import(
  '../../src/features/handwriting/utils/handwritingSyncCoordinator.ts'
);
const { PersonalNoteSyncCoordinator } = await import(
  '../../src/features/notes/utils/personalNoteSyncCoordinator.ts'
);
const { analyzeAndMergeHandwritingDocs } = await import(
  '../../src/features/handwriting/utils/handwritingMerge.ts'
);
const { analyzeAndMergePersonalNotes } = await import(
  '../../src/features/notes/utils/personalNoteMerge.ts'
);

let server: http.Server | undefined;
let mockAiServer: http.Server | undefined;
let baseUrl = '';
let mockAiUrl = '';

let adminToken = '';
let stuAToken = '';
let stuBToken = '';
let stuAId = '';
let stuBId = '';
let courseId = '';
const questionIds: string[] = [];

class HttpErrorClient extends Error {
  status: number;
  payload: Record<string, any>;
  constructor(status: number, payload: Record<string, any>) {
    super(payload?.error || `HTTP ${status}`);
    this.status = status;
    this.payload = payload;
  }
}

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

function makeStroke(id: string, x = 0.1, tool: HandwritingStroke['tool'] = 'pen'): HandwritingStroke {
  return {
    id,
    tool,
    color: tool === 'eraser_pixel' ? '#ffffff' : '#1d4ed8',
    width: tool === 'eraser_pixel' ? 14 : 2.6,
    opacity: 1,
    pressureEnabled: tool === 'pen',
    points: [
      [x, 0.2, 0.5],
      [x + 0.12, 0.25, 0.6],
      [x + 0.24, 0.28, 0.55],
    ],
    bbox: [x, 0.2, x + 0.24, 0.28],
  };
}

function makePage(id: string, order: number, strokes: HandwritingStroke[] = [], label?: string): HandwritingPage {
  return {
    id,
    order,
    label: label || `第 ${order + 1} 页`,
    template: 'grid',
    orientation: 'portrait',
    width: 1000,
    height: 1414,
    strokes,
    shapes: [],
    texts: [],
    updatedAt: nowIso(),
  };
}

function makeHwDoc(scopeKey: string, qId: string | null, pages: HandwritingPage[]): HandwritingDocument {
  return {
    scopeKey,
    courseId,
    questionId: qId,
    examId: null,
    examItemId: null,
    sheetKind: 'answer',
    version: 0,
    pages,
    activePageId: pages[0]?.id || 'pg_1',
    updatedAt: nowIso(),
  };
}

/** Per-device simulated IndexedDB strictly partitioned by `u:${userId}:...` */
class SimulatedDeviceIdb {
  private hwMap = new Map<string, StoredLocalHandwritingRecord>();
  private noteMap = new Map<string, StoredLocalPersonalNoteRecord>();
  quotaExceeded = false;

  loadHw(userId: string, scopeKey: string): Promise<StoredLocalHandwritingRecord | null> {
    const rec = this.hwMap.get(`u:${userId}:${scopeKey}`);
    return Promise.resolve(rec ? structuredClone(rec) : null);
  }

  saveHw(
    userId: string,
    doc: HandwritingDocument,
    dirty: boolean,
    meta?: {
      baseVersion?: number;
      baseDoc?: HandwritingDocument | null;
      editSeq?: number;
      savedSeq?: number;
      conflictServerDoc?: HandwritingDocument | null;
      conflictReasons?: string[];
    }
  ): Promise<LocalStorageWriteResult> {
    if (this.quotaExceeded) {
      return Promise.resolve({
        ok: false,
        backend: 'none',
        quotaExceeded: true,
        error: '浏览器本地存储空间不足，离线草稿未能写入本地',
      });
    }
    const key = `u:${userId}:${doc.scopeKey}`;
    this.hwMap.set(key, {
      storageKey: key,
      userId,
      scopeKey: doc.scopeKey,
      doc: structuredClone(doc),
      dirty,
      baseVersion: meta?.baseVersion ?? doc.version,
      baseDoc: meta?.baseDoc ? structuredClone(meta.baseDoc) : null,
      editSeq: meta?.editSeq ?? (dirty ? 1 : 0),
      savedSeq: meta?.savedSeq ?? 0,
      conflictServerDoc: meta?.conflictServerDoc ? structuredClone(meta.conflictServerDoc) : null,
      conflictReasons: meta?.conflictReasons ? [...meta.conflictReasons] : undefined,
      savedAt: nowIso(),
    });
    return Promise.resolve({ ok: true, backend: 'idb' });
  }

  loadNote(userId: string, noteId: string): Promise<StoredLocalPersonalNoteRecord | null> {
    const rec = this.noteMap.get(`u:${userId}:note:${noteId}`);
    return Promise.resolve(rec ? structuredClone(rec) : null);
  }

  saveNote(
    userId: string,
    note: PersonalNoteDetail,
    dirty: boolean,
    meta?: {
      baseRevision?: number;
      baseNote?: PersonalNoteDetail | null;
      editSeq?: number;
      savedSeq?: number;
      conflictServerNote?: PersonalNoteDetail | null;
      conflictReasons?: string[];
    }
  ): Promise<LocalStorageWriteResult> {
    if (this.quotaExceeded) {
      return Promise.resolve({
        ok: false,
        backend: 'none',
        quotaExceeded: true,
        error: '浏览器本地存储空间不足，笔记草稿未能写入本地',
      });
    }
    const key = `u:${userId}:note:${note.id}`;
    this.noteMap.set(key, {
      storageKey: key,
      userId,
      noteId: note.id,
      note: structuredClone(note),
      dirty,
      baseRevision: meta?.baseRevision ?? note.revision,
      baseNote: meta?.baseNote ? structuredClone(meta.baseNote) : null,
      editSeq: meta?.editSeq ?? (dirty ? 1 : 0),
      savedSeq: meta?.savedSeq ?? 0,
      conflictServerNote: meta?.conflictServerNote ? structuredClone(meta.conflictServerNote) : null,
      conflictReasons: meta?.conflictReasons ? [...meta.conflictReasons] : undefined,
      savedAt: nowIso(),
    });
    return Promise.resolve({ ok: true, backend: 'idb' });
  }
}

function makeHwAdapter(
  token: string,
  idb: SimulatedDeviceIdb,
  opts?: {
    isOnline?: () => boolean;
    saveDelayMs?: () => number;
    onSaveStart?: (info: { expectedVersion?: number; force?: boolean; inFlight: number }) => void;
    beforeSave?: () => Promise<void>;
  }
) {
  let inFlight = 0;
  return {
    isOnline: opts?.isOnline,
    getDoc: async (scopeKey: string) => {
      const res = await apiReq('GET', `/api/handwriting/doc?scopeKey=${encodeURIComponent(scopeKey)}`, { token });
      if (res.status >= 400) throw new HttpErrorClient(res.status, res.json);
      return { doc: res.json.doc as HandwritingDocument | null };
    },
    saveDoc: async (
      doc: HandwritingDocument,
      expectedVersion?: number,
      force?: boolean,
      options?: { createConflictCopy?: boolean }
    ) => {
      inFlight += 1;
      opts?.onSaveStart?.({ expectedVersion, force, inFlight });
      try {
        if (opts?.beforeSave) await opts.beforeSave();
        const delay = opts?.saveDelayMs?.() || 0;
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        const res = await apiReq('PUT', '/api/handwriting/doc', {
          token,
          body: { doc, expectedVersion, force, createConflictCopy: options?.createConflictCopy },
        });
        if (res.status >= 400) throw new HttpErrorClient(res.status, res.json);
        return res.json as { ok: boolean; doc: HandwritingDocument; conflictCopy?: HandwritingDocument };
      } finally {
        inFlight -= 1;
      }
    },
    loadLocal: (u: string, sk: string) => idb.loadHw(u, sk),
    saveLocal: (u: string, d: HandwritingDocument, dirty: boolean, meta?: any) => idb.saveHw(u, d, dirty, meta),
  };
}

function makeNoteAdapter(
  token: string,
  noteId: string,
  idb: SimulatedDeviceIdb,
  opts?: {
    isOnline?: () => boolean;
    saveDelayMs?: () => number;
    onSaveStart?: (info: { expectedRevision?: number; force?: boolean; inFlight: number; text: string }) => void;
    beforeSave?: () => Promise<void>;
  }
) {
  let inFlight = 0;
  return {
    isOnline: opts?.isOnline,
    fetchNote: async () => {
      const res = await apiReq('GET', `/api/personal-notes/${encodeURIComponent(noteId)}`, { token });
      if (res.status >= 400) throw new HttpErrorClient(res.status, res.json);
      return res.json.note as PersonalNoteDetail;
    },
    saveNote: async (
      note: PersonalNoteDetail,
      options: { expectedRevision?: number; force?: boolean; createConflictCopy?: boolean }
    ) => {
      inFlight += 1;
      const text = note.contentBlocks
        .map((b) => (b.type === 'text' ? b.markdown : b.type === 'ai_quote' ? b.markdown : ''))
        .join('|');
      opts?.onSaveStart?.({
        expectedRevision: options.expectedRevision,
        force: options.force,
        inFlight,
        text,
      });
      try {
        if (opts?.beforeSave) await opts.beforeSave();
        const delay = opts?.saveDelayMs?.() || 0;
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        const res = await apiReq('PUT', `/api/personal-notes/${encodeURIComponent(note.id)}`, {
          token,
          body: {
            title: note.title,
            courseId: note.courseId,
            chapterId: note.chapterId,
            kpIds: note.kpIds,
            contentBlocks: note.contentBlocks,
            handwritingDoc: note.handwritingDoc,
            lastPageIndex: note.lastPageIndex,
            isStarred: note.isStarred,
            isExamFocus: note.isExamFocus,
            expectedRevision: options.expectedRevision,
            force: options.force,
            createConflictCopy: options.createConflictCopy,
          },
        });
        if (res.status >= 400) throw new HttpErrorClient(res.status, res.json);
        return res.json as { ok: true; note: PersonalNoteDetail; conflictCopy?: PersonalNoteDetail };
      } finally {
        inFlight -= 1;
      }
    },
    loadLocal: (u: string, id: string) => idb.loadNote(u, id),
    saveLocal: (u: string, n: PersonalNoteDetail, dirty: boolean, meta?: any) => idb.saveNote(u, n, dirty, meta),
  };
}

before(async () => {
  // Mock OpenAI-compatible AI server
  mockAiServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'mock_ai_1',
          choices: [{ message: { role: 'assistant', content: 'AI补充要点：注意边界条件与守恒方程。' } }],
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        })
      );
    });
  });
  await new Promise<void>((resolve) => mockAiServer!.listen(0, '127.0.0.1', () => resolve()));
  const aiAddr = mockAiServer.address() as { port: number };
  mockAiUrl = `http://127.0.0.1:${aiAddr.port}`;

  updateAdminProviderConfig('deepseek', {
    enabled: true,
    apiKey: 'mock-key',
    apiBaseUrl: mockAiUrl,
    defaultModel: 'deepseek-chat',
  });

  const app = express();
  app.use(express.json({ limit: '15mb' }));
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
    res.status(500).json({ error: err instanceof Error ? err.message : 'Internal Error' });
  });

  server = http.createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;

  // Login admin & create Student A + Student B
  const adminLogin = await apiReq('POST', '/api/auth/login', {
    body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
  });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.json.token;

  for (const stu of [
    { username: 'rel_student_a', password: 'StudentA123!', displayName: '学生A' },
    { username: 'rel_student_b', password: 'StudentB123!', displayName: '学生B' },
  ]) {
    const cr = await apiReq('POST', '/api/auth/users', { token: adminToken, body: { ...stu, role: 'student' } });
    assert.equal(cr.status, 201);
  }

  const loginA = await apiReq('POST', '/api/auth/login', {
    body: { username: 'rel_student_a', password: 'StudentA123!' },
  });
  assert.equal(loginA.status, 200);
  stuAToken = loginA.json.token;
  stuAId = loginA.json.user.id;

  const loginB = await apiReq('POST', '/api/auth/login', {
    body: { username: 'rel_student_b', password: 'StudentB123!' },
  });
  assert.equal(loginB.status, 200);
  stuBToken = loginB.json.token;
  stuBId = loginB.json.user.id;

  // Create shared course + 20 questions
  const cRes = await apiReq('POST', '/api/courses', {
    token: adminToken,
    body: { name: '数据结构可靠性课程', visibility: 'public', targetScore: 90 },
  });
  assert.equal(cRes.status, 201);
  courseId = String(cRes.json.id);

  const now = nowIso();
  for (let i = 1; i <= 20; i++) {
    const qId = `q_rel_${i}`;
    questionIds.push(qId);
    db.prepare(
      `INSERT INTO questions (id, course_id, type, stem, options_json, answer, explanation, difficulty, source, visibility, share_status, created_at)
       VALUES (?, ?, 'short_answer', ?, '[]', '标准答案', '解析', 'medium', 'manual', 'public', 'approved', ?)`
    ).run(qId, courseId, `第 ${i} 题：请推导并写出算法复杂度。`, now);
  }
});

after(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await new Promise<void>((resolve) => (mockAiServer ? mockAiServer.close(() => resolve()) : resolve()));
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('Handwriting & Personal Notes Data Reliability (10 Mandatory Scenarios)', () => {
  test('Scenario 1: Auto-save delayed 3s while user continuously types text (no overwrite, serialized, accurate status)', async () => {
    const created = await apiReq('POST', '/api/personal-notes', {
      token: stuAToken,
      body: { title: '场景1延迟测试', courseId, initialMode: 'text', initialMarkdown: '初始内容' },
    });
    assert.equal(created.status, 201);
    const noteId = created.json.note.id as string;
    const idb = new SimulatedDeviceIdb();

    let saveCallCount = 0;
    let maxConcurrent = 0;
    const savedTexts: string[] = [];

    const coord = new PersonalNoteSyncCoordinator({
      userId: stuAId,
      adapter: makeNoteAdapter(stuAToken, noteId, idb, {
        saveDelayMs: () => (saveCallCount === 1 ? 3000 : 30),
        onSaveStart: ({ inFlight, text }) => {
          saveCallCount += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          savedTexts.push(text);
        },
      }),
    });

    await coord.hydrate();
    const blockId = coord.getSnapshot().note!.contentBlocks[0].id;

    // Edit 1 starts 3-second save
    const editNote = (md: string) => {
      const cur = coord.getSnapshot().note!;
      coord.recordLocalEdit({
        ...cur,
        contentBlocks: [{ id: blockId, type: 'text', markdown: md }],
      });
    };

    editNote('第一段输入');
    const syncPromise = coord.syncNow();

    // Wait 120ms so request #1 is guaranteed in-flight during the 3-second window
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(coord.getSnapshot().syncStatus, 'syncing');

    // User keeps typing continuously during the 3-second save!
    editNote('第一段输入 -> 第二段输入');
    void coord.syncNow(); // must NOT launch parallel PUT!
    await new Promise((r) => setTimeout(r, 100));
    editNote('第一段输入 -> 第二段输入 -> 第三段最终输入');

    // Still single-flight!
    assert.equal(maxConcurrent, 1, 'Save requests MUST execute serially (single-flight)');

    // Track whether older 200 response EVER overwrote the latest text or prematurely marked saved
    let sawOverwrite = false;
    let sawPrematureSaved = false;
    const unsub = coord.subscribe((snap) => {
      const curText = snap.note?.contentBlocks[0]?.type === 'text' ? snap.note.contentBlocks[0].markdown : '';
      if (curText === '第一段输入') sawOverwrite = true;
      if (snap.editSeq > snap.savedSeq && snap.syncStatus === 'saved') sawPrematureSaved = true;
    });

    await syncPromise;
    unsub();

    assert.equal(sawOverwrite, false, 'Older 200 response MUST NEVER overwrite newer typed text');
    assert.equal(sawPrematureSaved, false, 'Status MUST NEVER show saved while newer editSeq is unsynced');
    assert.equal(maxConcurrent, 1, 'Concurrent PUTs must remain strictly serialized');
    assert.equal(saveCallCount, 2, 'Should run initial slow save + 1 chained follow-up save');
    assert.equal(savedTexts[0], '第一段输入');
    assert.equal(savedTexts[1], '第一段输入 -> 第二段输入 -> 第三段最终输入');

    const finalSnap = coord.getSnapshot();
    assert.equal(finalSnap.syncStatus, 'saved');
    assert.equal(finalSnap.editSeq, finalSnap.savedSeq);
    const serverCheck = await apiReq('GET', `/api/personal-notes/${noteId}`, { token: stuAToken });
    assert.equal(serverCheck.json.note.plainText, '第一段输入 -> 第二段输入 -> 第三段最终输入');
  });

  test('Scenario 2: Handwriting save in-flight while user keeps adding strokes (zero lost ink)', async () => {
    const scopeKey = `course:${courseId}:q:${questionIds[0]}:answer`;
    const idb = new SimulatedDeviceIdb();

    let callNum = 0;
    let maxConcurrent = 0;
    let releaseFirstSave: (() => void) | null = null;
    const firstSaveGate = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });

    const initialDoc = makeHwDoc(scopeKey, questionIds[0], [makePage('pg_s2_1', 0, [])]);
    const coord = new HandwritingSyncCoordinator({
      userId: stuAId,
      scopeKey,
      initialDoc,
      adapter: makeHwAdapter(stuAToken, idb, {
        onSaveStart: ({ inFlight }) => {
          callNum += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
        },
        beforeSave: async () => {
          if (callNum === 1) await firstSaveGate;
        },
      }),
    });

    await coord.hydrate();

    // Draw stroke 1 and start save
    const docWithS1 = structuredClone(coord.getSnapshot().doc);
    docWithS1.pages[0].strokes.push(makeStroke('st_1', 0.1));
    coord.recordLocalEdit(docWithS1);
    const syncP = coord.syncNow();

    // While save #1 is blocked in-flight, user draws stroke 2 and stroke 3!
    await new Promise((r) => setTimeout(r, 30));
    const docWithS2 = structuredClone(coord.getSnapshot().doc);
    docWithS2.pages[0].strokes.push(makeStroke('st_2', 0.3));
    coord.recordLocalEdit(docWithS2);
    void coord.syncNow();

    const docWithS3 = structuredClone(coord.getSnapshot().doc);
    docWithS3.pages[0].strokes.push(makeStroke('st_3', 0.5));
    coord.recordLocalEdit(docWithS3);

    // Release first save
    releaseFirstSave!();
    await syncP;

    assert.equal(maxConcurrent, 1);
    assert.equal(callNum, 2);
    assert.equal(coord.getSnapshot().syncStatus, 'saved');
    assert.equal(coord.getSnapshot().doc.pages[0].strokes.length, 3);

    const serverRes = await apiReq('GET', `/api/handwriting/doc?scopeKey=${encodeURIComponent(scopeKey)}`, {
      token: stuAToken,
    });
    assert.equal(serverRes.status, 200);
    assert.equal(serverRes.json.doc.version, 2);
    assert.deepEqual(
      serverRes.json.doc.pages[0].strokes.map((s: HandwritingStroke) => s.id),
      ['st_1', 'st_2', 'st_3']
    );
  });

  test('Scenario 3: Two browser windows simultaneously edit the same question (NO auto-force overwrite + safe merge + explicit conflict copy)', async () => {
    const scopeKey = `course:${courseId}:q:${questionIds[1]}:answer`;
    const idbWinA = new SimulatedDeviceIdb();
    const idbWinB = new SimulatedDeviceIdb();

    // Seed v1 with base stroke st_base
    const baseDoc = makeHwDoc(scopeKey, questionIds[1], [makePage('pg_shared', 0, [makeStroke('st_base', 0.1)])]);
    const seedRes = await apiReq('PUT', '/api/handwriting/doc', {
      token: stuAToken,
      body: { doc: baseDoc, expectedVersion: 0 },
    });
    assert.equal(seedRes.status, 200);
    assert.equal(seedRes.json.doc.version, 1);

    // Both windows hydrate v1
    let forceCallsWinA = 0;
    const winA = new HandwritingSyncCoordinator({
      userId: stuAId,
      scopeKey,
      initialDoc: makeHwDoc(scopeKey, questionIds[1], [makePage('pg_blank', 0)]),
      adapter: makeHwAdapter(stuAToken, idbWinA, {
        onSaveStart: ({ force }) => {
          if (force) forceCallsWinA += 1;
        },
      }),
    });
    const winB = new HandwritingSyncCoordinator({
      userId: stuAId,
      scopeKey,
      initialDoc: makeHwDoc(scopeKey, questionIds[1], [makePage('pg_blank', 0)]),
      adapter: makeHwAdapter(stuAToken, idbWinB),
    });
    await Promise.all([winA.hydrate(), winB.hydrate()]);

    // 3a. Disjoint new pages: WinB adds pg_B and saves v2; WinA adds pg_A -> 409 triggers safe 3-way merge!
    const docB1 = structuredClone(winB.getSnapshot().doc);
    docB1.pages.push(makePage('pg_B', 1, [makeStroke('st_winB', 0.2)], '窗口B新增页'));
    winB.recordLocalEdit(docB1);
    assert.equal(await winB.syncNow(), true);

    const docA1 = structuredClone(winA.getSnapshot().doc);
    docA1.pages.push(makePage('pg_A', 1, [makeStroke('st_winA', 0.4)], '窗口A新增页'));
    winA.recordLocalEdit(docA1);
    assert.equal(await winA.syncNow(), true);
    assert.equal(forceCallsWinA, 0, 'Safe merge MUST NOT use force=true');

    const afterSafeMerge = await apiReq('GET', `/api/handwriting/doc?scopeKey=${encodeURIComponent(scopeKey)}`, {
      token: stuAToken,
    });
    const mergedPageIds = afterSafeMerge.json.doc.pages.map((p: HandwritingPage) => p.id);
    assert.ok(mergedPageIds.includes('pg_shared'));
    assert.ok(mergedPageIds.includes('pg_B'));
    assert.ok(mergedPageIds.includes('pg_A'));

    // Re-sync WinB to v3 so both windows share common v3 baseline
    await winB.hydrate();
    assert.equal(winB.getSnapshot().baseVersion, 3);
    assert.equal(winA.getSnapshot().baseVersion, 3);

    // 3b. True conflict: WinB erases st_base on pg_shared and saves v4; WinA deletes pg_shared!
    const docB2 = structuredClone(winB.getSnapshot().doc);
    docB2.pages[0].strokes = [makeStroke('st_winB_replace', 0.5)];
    winB.recordLocalEdit(docB2);
    assert.equal(await winB.syncNow(), true); // server is now v4

    const docA2 = structuredClone(winA.getSnapshot().doc);
    docA2.pages = docA2.pages.filter((p) => p.id !== 'pg_shared');
    docA2.activePageId = docA2.pages[0].id;
    winA.recordLocalEdit(docA2);

    const okA = await winA.syncNow();
    assert.equal(okA, false, 'True conflict MUST NOT auto-force overwrite!');
    assert.equal(forceCallsWinA, 0, 'MUST NEVER automatically call force=true on 409!');
    assert.equal(winA.getSnapshot().syncStatus, 'conflict');
    assert.ok(winA.getSnapshot().conflictInfo);
    assert.equal(winA.getSnapshot().conflictInfo!.canSafeMerge, false);

    // Verify server still has WinB's v4 intact!
    const srvCheckV4 = await apiReq('GET', `/api/handwriting/doc?scopeKey=${encodeURIComponent(scopeKey)}`, {
      token: stuAToken,
    });
    assert.equal(srvCheckV4.json.doc.version, 4);
    assert.equal(srvCheckV4.json.doc.pages[0].strokes[0].id, 'st_winB_replace');

    // Explicit resolution: Save Conflict Copy -> preserves WinA as separate copy AND loads WinB's v4 cleanly
    const copyRes = await winA.resolveConflict('save_conflict_copy');
    assert.equal(copyRes.ok, true);
    assert.ok(copyRes.conflictCopy, 'Conflict copy MUST be returned and stored');
    assert.ok(copyRes.conflictCopy!.scopeKey.startsWith(`${scopeKey}:conflict:`));

    const copiesList = await apiReq(
      'GET',
      `/api/handwriting/doc/conflicts?scopeKey=${encodeURIComponent(scopeKey)}`,
      { token: stuAToken }
    );
    assert.equal(copiesList.status, 200);
    assert.equal(copiesList.json.copies.length, 1);

    // Explicit resolution: User-confirmed keep_local (the ONLY allowed force=true path!)
    const docB3 = structuredClone(winB.getSnapshot().doc);
    docB3.pages[0].strokes = [makeStroke('st_winB_v5', 0.6)];
    winB.recordLocalEdit(docB3);
    assert.equal(await winB.syncNow(), true); // server v5

    const docA3 = structuredClone(winA.getSnapshot().doc);
    docA3.pages[0].strokes = [makeStroke('st_winA_explicit', 0.7)];
    winA.recordLocalEdit(docA3);
    assert.equal(await winA.syncNow(), false); // 409 conflict
    assert.equal(winA.getSnapshot().syncStatus, 'conflict');

    const keepLocalRes = await winA.resolveConflict('keep_local');
    assert.equal(keepLocalRes.ok, true);
    assert.equal(forceCallsWinA, 1, 'force=true only happens after explicit user confirmation');
    assert.equal(winA.getSnapshot().baseVersion, 6);
  });

  test('Scenario 4: iPad & PC edit the same personal note simultaneously (clock skew ignored, version-based conflict + safe merge)', async () => {
    const created = await apiReq('POST', '/api/personal-notes', {
      token: stuAToken,
      body: {
        title: '双端同步笔记',
        courseId,
        initialMode: 'hybrid',
        initialMarkdown: '公共基线段落',
      },
    });
    assert.equal(created.status, 201);
    const noteId = created.json.note.id as string;
    const textBlockId = created.json.note.contentBlocks.find((b: any) => b.type === 'text').id as string;

    const idbPc = new SimulatedDeviceIdb();
    const idbIpad = new SimulatedDeviceIdb();

    const pcCoord = new PersonalNoteSyncCoordinator({
      userId: stuAId,
      adapter: makeNoteAdapter(stuAToken, noteId, idbPc),
    });
    const ipadCoord = new PersonalNoteSyncCoordinator({
      userId: stuAId,
      adapter: makeNoteAdapter(stuAToken, noteId, idbIpad),
    });

    await Promise.all([pcCoord.hydrate(), ipadCoord.hydrate()]);

    // 4a. Safe merge: PC edits text block, iPad draws an independent stroke on handwriting page!
    const pcNote1 = structuredClone(pcCoord.getSnapshot().note!);
    pcNote1.contentBlocks = pcNote1.contentBlocks.map((b) =>
      b.id === textBlockId ? { ...b, type: 'text', markdown: 'PC修订后的文字推导' } : b
    );
    pcCoord.recordLocalEdit(pcNote1);
    assert.ok(await pcCoord.syncNow()); // server rev 2

    const ipadNote1 = structuredClone(ipadCoord.getSnapshot().note!);
    ipadNote1.handwritingDoc!.pages[0].strokes.push(makeStroke('st_ipad_1', 0.25));
    ipadCoord.recordLocalEdit(ipadNote1);
    const mergedRes = await ipadCoord.syncNow();
    assert.ok(mergedRes, 'Disjoint text edit on PC + ink edit on iPad MUST safely 3-way merge');
    assert.equal(mergedRes!.revision, 3);
    assert.ok(mergedRes!.plainText.includes('PC修订后的文字推导'));
    assert.equal(mergedRes!.handwritingDoc!.pages[0].strokes[0].id, 'st_ipad_1');

    // 4b. Clock skew test: PC updates same text block to rev 4; iPad has stale baseRevision=3 with local clock 2 HOURS IN THE FUTURE!
    await pcCoord.hydrate();
    const pcNote2 = structuredClone(pcCoord.getSnapshot().note!);
    pcNote2.contentBlocks = pcNote2.contentBlocks.map((b) =>
      b.id === textBlockId ? { ...b, type: 'text', markdown: 'PC最新版本文字' } : b
    );
    pcCoord.recordLocalEdit(pcNote2);
    assert.ok(await pcCoord.syncNow()); // server rev 4

    const futureIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const skewedIpadNote: PersonalNoteDetail = {
      ...structuredClone(ipadCoord.getSnapshot().note!),
      contentBlocks: ipadCoord
        .getSnapshot()
        .note!.contentBlocks.map((b) =>
          b.id === textBlockId ? { ...b, type: 'text', markdown: 'iPad时钟快2小时的冲突编辑' } : b
        ),
      updatedAt: futureIso,
    };
    await idbIpad.saveNote(stuAId, skewedIpadNote, true, {
      baseRevision: 3,
      baseNote: ipadCoord.getSnapshot().note!,
      editSeq: 5,
      savedSeq: 4,
    });

    // Re-hydrate iPad: MUST detect conflict via baseRevision (3 !== 4), NEVER overwrite PC because of future updatedAt!
    const ipadReloaded = new PersonalNoteSyncCoordinator({
      userId: stuAId,
      adapter: makeNoteAdapter(stuAToken, noteId, idbIpad),
    });
    const rehydrated = await ipadReloaded.hydrate();
    assert.equal(rehydrated.syncStatus, 'conflict', 'Future local clock MUST NEVER bypass baseRevision conflict detection');
    assert.ok(rehydrated.conflictInfo);
    assert.equal(rehydrated.conflictInfo!.serverNote.plainText, 'PC最新版本文字');

    // Save conflict copy cleanly
    const copyOutcome = await ipadReloaded.resolveConflict('save_conflict_copy');
    assert.equal(copyOutcome.ok, true);
    assert.ok(copyOutcome.conflictCopy);
    assert.ok(copyOutcome.conflictCopy!.title.includes('冲突副本'));
    assert.equal(copyOutcome.conflictCopy!.plainText, 'iPad时钟快2小时的冲突编辑');
    assert.equal(ipadReloaded.getSnapshot().note!.plainText, 'PC最新版本文字');
  });

  test('Scenario 5: Offline editing followed by network recovery + truthful QuotaExceededError reporting', async () => {
    const scopeKey = `course:${courseId}:q:${questionIds[2]}:answer`;
    const idb = new SimulatedDeviceIdb();
    let online = false;

    const coordOffline = new HandwritingSyncCoordinator({
      userId: stuAId,
      scopeKey,
      initialDoc: makeHwDoc(scopeKey, questionIds[2], [makePage('pg_off_1', 0)]),
      adapter: makeHwAdapter(stuAToken, idb, { isOnline: () => online }),
    });
    await coordOffline.hydrate();

    // Draw while offline
    const d1 = structuredClone(coordOffline.getSnapshot().doc);
    d1.pages[0].strokes.push(makeStroke('st_offline_1', 0.15));
    coordOffline.recordLocalEdit(d1);
    await coordOffline.persistLocalNow();
    assert.equal(coordOffline.getSnapshot().syncStatus, 'offline');
    assert.equal(await coordOffline.syncNow(), false);

    // Simulate page reload while STILL offline -> restores offline stroke!
    const coordReloadOffline = new HandwritingSyncCoordinator({
      userId: stuAId,
      scopeKey,
      initialDoc: makeHwDoc(scopeKey, questionIds[2], [makePage('pg_blank', 0)]),
      adapter: makeHwAdapter(stuAToken, idb, { isOnline: () => online }),
    });
    await coordReloadOffline.hydrate();
    assert.equal(coordReloadOffline.getSnapshot().syncStatus, 'offline');
    assert.equal(coordReloadOffline.getSnapshot().doc.pages[0].strokes[0].id, 'st_offline_1');

    // Network recovers -> auto-syncs cleanly!
    online = true;
    const synced = await coordReloadOffline.syncNow();
    assert.equal(synced, true);
    assert.equal(coordReloadOffline.getSnapshot().syncStatus, 'saved');

    const srv = await apiReq('GET', `/api/handwriting/doc?scopeKey=${encodeURIComponent(scopeKey)}`, {
      token: stuAToken,
    });
    assert.equal(srv.json.doc.pages[0].strokes[0].id, 'st_offline_1');

    // QuotaExceededError MUST be surfaced in storageWarning (NEVER silently swallowed!)
    idb.quotaExceeded = true;
    const d2 = structuredClone(coordReloadOffline.getSnapshot().doc);
    d2.pages[0].strokes.push(makeStroke('st_quota_test', 0.4));
    coordReloadOffline.recordLocalEdit(d2);
    const writeRes = await coordReloadOffline.persistLocalNow();
    assert.equal(writeRes.ok, false);
    assert.equal(writeRes.quotaExceeded, true);
    assert.ok(coordReloadOffline.getSnapshot().storageWarning.includes('存储空间不足'));
  });

  test('Scenario 6: Rapidly switching across 20 questions and returning (zero cross-question bleed, all 20 persisted)', async () => {
    const idb = new SimulatedDeviceIdb();
    const pendingFlushes: Promise<unknown>[] = [];

    for (let i = 0; i < 20; i++) {
      const qId = questionIds[i];
      const scopeKey = `course:${courseId}:q:${qId}:scratch`;
      const coord = new HandwritingSyncCoordinator({
        userId: stuAId,
        scopeKey,
        initialDoc: makeHwDoc(scopeKey, qId, [makePage(`pg_q_${i}`, 0)]),
        adapter: makeHwAdapter(stuAToken, idb),
      });
      await coord.hydrate();
      const next = structuredClone(coord.getSnapshot().doc);
      next.pages[0].strokes.push(makeStroke(`st_unique_q_${i}`, 0.05 + (i % 5) * 0.1));
      coord.recordLocalEdit(next);

      // Simulate rapid switch: flush & dispose immediately before moving to next question
      const flushP = coord.flush();
      coord.dispose();
      pendingFlushes.push(flushP);
    }

    await Promise.all(pendingFlushes);

    // Return to every single one of the 20 questions and verify exact isolation & persistence
    for (let i = 0; i < 20; i++) {
      const qId = questionIds[i];
      const scopeKey = `course:${courseId}:q:${qId}:scratch`;
      const verifyCoord = new HandwritingSyncCoordinator({
        userId: stuAId,
        scopeKey,
        initialDoc: makeHwDoc(scopeKey, qId, [makePage('pg_init', 0)]),
        adapter: makeHwAdapter(stuAToken, idb),
      });
      await verifyCoord.hydrate();
      const strokes = verifyCoord.getSnapshot().doc.pages[0].strokes;
      assert.equal(strokes.length, 1, `Question ${i + 1} should have exactly 1 stroke`);
      assert.equal(strokes[0].id, `st_unique_q_${i}`, `Question ${i + 1} must NOT bleed into neighbors`);
    }
  });

  test('Scenario 7: Page refresh or workbench close mid-save (recovers latest ink & preserves unresolved conflicts)', async () => {
    const scopeKey = `course:${courseId}:q:${questionIds[3]}:answer`;
    const idb = new SimulatedDeviceIdb();

    // Start a save that fails mid-flight (simulated tab close / network abort before response arrives)
    const coordBeforeRefresh = new HandwritingSyncCoordinator({
      userId: stuAId,
      scopeKey,
      initialDoc: makeHwDoc(scopeKey, questionIds[3], [makePage('pg_r7', 0)]),
      adapter: {
        ...makeHwAdapter(stuAToken, idb),
        saveDoc: async () => {
          throw new Error('AbortError: page reloaded mid-save');
        },
      },
    });
    await coordBeforeRefresh.hydrate();
    const d1 = structuredClone(coordBeforeRefresh.getSnapshot().doc);
    d1.pages[0].strokes.push(makeStroke('st_mid_save_1', 0.2));
    d1.pages[0].strokes.push(makeStroke('st_mid_save_2', 0.4));
    coordBeforeRefresh.recordLocalEdit(d1);
    await coordBeforeRefresh.syncNow(); // aborted mid-save, but safely written to IDB with dirty=true!
    coordBeforeRefresh.dispose();

    // Simulate page reload with healthy network -> hydrates from IDB and auto-syncs cleanly to server!
    const coordAfterRefresh = new HandwritingSyncCoordinator({
      userId: stuAId,
      scopeKey,
      initialDoc: makeHwDoc(scopeKey, questionIds[3], [makePage('pg_blank', 0)]),
      adapter: makeHwAdapter(stuAToken, idb),
    });
    await coordAfterRefresh.hydrate();
    await coordAfterRefresh.flush();
    assert.equal(coordAfterRefresh.getSnapshot().syncStatus, 'saved');
    assert.deepEqual(
      coordAfterRefresh.getSnapshot().doc.pages[0].strokes.map((s) => s.id),
      ['st_mid_save_1', 'st_mid_save_2']
    );

    // Also verify unresolved conflict survives page refresh!
    const serverV2Doc = structuredClone(coordAfterRefresh.getSnapshot().doc);
    serverV2Doc.pages[0].strokes = [makeStroke('st_other_device_replace', 0.6)];
    const putV2 = await apiReq('PUT', '/api/handwriting/doc', {
      token: stuAToken,
      body: { doc: serverV2Doc, expectedVersion: 1 },
    });
    assert.equal(putV2.status, 200);

    // Local edits st_mid_save_1 (conflict!) -> enters conflict -> persists conflictServerDoc in IDB
    const localConflicting = structuredClone(coordAfterRefresh.getSnapshot().doc);
    localConflicting.pages[0].strokes = [makeStroke('st_local_before_refresh', 0.3)];
    coordAfterRefresh.recordLocalEdit(localConflicting);
    assert.equal(await coordAfterRefresh.syncNow(), false);
    assert.equal(coordAfterRefresh.getSnapshot().syncStatus, 'conflict');
    coordAfterRefresh.dispose();

    // Reload browser page: conflict MUST still be preserved (never silently dropped!)
    const coordReloadConflict = new HandwritingSyncCoordinator({
      userId: stuAId,
      scopeKey,
      initialDoc: makeHwDoc(scopeKey, questionIds[3], [makePage('pg_blank', 0)]),
      adapter: makeHwAdapter(stuAToken, idb),
    });
    await coordReloadConflict.hydrate();
    assert.equal(coordReloadConflict.getSnapshot().syncStatus, 'conflict');
    assert.equal(coordReloadConflict.getSnapshot().conflictInfo!.localDoc.pages[0].strokes[0].id, 'st_local_before_refresh');
    assert.equal(coordReloadConflict.getSnapshot().conflictInfo!.serverDoc.pages[0].strokes[0].id, 'st_other_device_replace');
  });

  test('Scenario 8: AI appends note while user is manually editing (both manual edits and AI quote preserved cleanly)', async () => {
    const qId = questionIds[4];
    // Create initial question note
    const initRes = await apiReq(
      'GET',
      `/api/personal-notes/by-target?targetType=question&targetId=${qId}&courseId=${courseId}&ensureHandwritingPage=0`,
      { token: stuAToken }
    );
    assert.equal(initRes.status, 200);
    const noteId = initRes.json.note.id as string;

    const idb = new SimulatedDeviceIdb();
    const coord = new PersonalNoteSyncCoordinator({
      userId: stuAId,
      adapter: makeNoteAdapter(stuAToken, noteId, idb),
    });
    await coord.hydrate();

    // Save baseline block 1 (rev 2)
    const blk1Id = 'blk_manual_1';
    const baseNote = structuredClone(coord.getSnapshot().note!);
    baseNote.contentBlocks = [{ id: blk1Id, type: 'text', markdown: '学生手写总结v1' }];
    coord.recordLocalEdit(baseNote);
    await coord.syncNow();
    assert.equal(coord.getSnapshot().baseRevision, 2);

    // User starts typing manual edits to Block 1 (unsaved local dirty edit!)
    const editingNote = structuredClone(coord.getSnapshot().note!);
    editingNote.contentBlocks = [{ id: blk1Id, type: 'text', markdown: '学生正在手动补充的新推导过程...' }];
    coord.recordLocalEdit(editingNote);
    assert.equal(coord.getSnapshot().isDirty, true);

    // Concurrently, Global AI invokes PUT /api/hub/bookmarks (append mode, source: 'ai') which appends an `ai_quote` block on server (rev 3)!
    const aiAppend = await apiReq('PUT', '/api/hub/bookmarks', {
      token: stuAToken,
      body: {
        courseId,
        targetType: 'question',
        targetId: qId,
        isBookmarked: true,
        noteMarkdown: 'AI私人老师提示：本题时间复杂度为 O(n log n)。',
        mode: 'append',
        source: 'ai',
      },
    });
    assert.equal(aiAppend.status, 200);

    // Case 8a: Coordinator receives external server update event while user is still editing -> seamlessly 3-way merges!
    const latestFromServer = await apiReq('GET', `/api/personal-notes/${noteId}`, { token: stuAToken });
    assert.equal(latestFromServer.json.note.revision, 3);
    const outcome = await coord.applyExternalServerUpdate(latestFromServer.json.note);
    assert.equal(outcome, 'merged');
    await coord.flush();

    const finalRes = await apiReq('GET', `/api/personal-notes/${noteId}`, { token: stuAToken });
    const finalText = finalRes.json.note.plainText as string;
    assert.ok(finalText.includes('学生正在手动补充的新推导过程...'), 'User manual edit MUST be preserved');
    assert.ok(finalText.includes('AI私人老师提示：本题时间复杂度为 O(n log n)。'), 'AI appended quote MUST be preserved');
    assert.equal(
      finalRes.json.note.contentBlocks.some((b: any) => b.type === 'ai_quote'),
      true,
      'AI block type must remain ai_quote'
    );

    // Case 8b: Even WITHOUT receiving the client event bus first, user manual save hits 409 and auto-merges AI's 2nd append!
    const editAgain = structuredClone(coord.getSnapshot().note!);
    editAgain.contentBlocks = editAgain.contentBlocks.map((b) =>
      b.id === blk1Id ? { ...b, type: 'text', markdown: '学生继续补充第2轮手写推导' } : b
    );
    coord.recordLocalEdit(editAgain);

    const aiAppend2 = await apiReq('PUT', '/api/hub/bookmarks', {
      token: stuAToken,
      body: {
        courseId,
        targetType: 'question',
        targetId: qId,
        isBookmarked: true,
        noteMarkdown: 'AI二次补充：注意栈溢出边界。',
        mode: 'append',
        source: 'ai',
      },
    });
    assert.equal(aiAppend2.status, 200);

    // User's save hits 409 (baseRevision stale vs AI append), auto 3-way merges cleanly!
    const mergedAfter409 = await coord.syncNow();
    assert.ok(mergedAfter409, 'User save colliding with AI append MUST safely 3-way merge on 409');
    assert.ok(mergedAfter409!.plainText.includes('学生继续补充第2轮手写推导'));
    assert.ok(mergedAfter409!.plainText.includes('AI二次补充：注意栈溢出边界。'));
  });

  test('Scenario 9: Two accounts switch login on the same device (strict IDB + server isolation)', async () => {
    const sharedDeviceIdb = new SimulatedDeviceIdb();
    const qId = questionIds[5];
    const scopeKey = `course:${courseId}:q:${qId}:answer`;

    // Student A creates private handwriting offline draft + server personal note on this device
    let online = false;
    const stuACoord = new HandwritingSyncCoordinator({
      userId: stuAId,
      scopeKey,
      initialDoc: makeHwDoc(scopeKey, qId, [makePage('pg_stuA_secret', 0, [makeStroke('st_stuA_only', 0.2)])]),
      adapter: makeHwAdapter(stuAToken, sharedDeviceIdb, { isOnline: () => online }),
    });
    await stuACoord.hydrate();
    const stuADoc = structuredClone(stuACoord.getSnapshot().doc);
    stuADoc.pages[0].strokes.push(makeStroke('st_stuA_offline_secret', 0.35));
    stuACoord.recordLocalEdit(stuADoc);
    await stuACoord.persistLocalNow();
    stuACoord.dispose();

    const stuANoteRes = await apiReq('POST', '/api/personal-notes', {
      token: stuAToken,
      body: { title: '学生A机密笔记', courseId, initialMode: 'text', initialMarkdown: '仅学生A可见内容' },
    });
    assert.equal(stuANoteRes.status, 201);
    const stuANoteId = stuANoteRes.json.note.id as string;
    await sharedDeviceIdb.saveNote(stuAId, stuANoteRes.json.note, true, { baseRevision: 1, editSeq: 2, savedSeq: 1 });

    // Switch login on the EXACT SAME device to Student B!
    online = true;
    const stuBCoord = new HandwritingSyncCoordinator({
      userId: stuBId,
      scopeKey,
      initialDoc: makeHwDoc(scopeKey, qId, [makePage('pg_stuB_clean', 0, [])]),
      adapter: makeHwAdapter(stuBToken, sharedDeviceIdb, { isOnline: () => online }),
    });
    await stuBCoord.hydrate();

    // Student B MUST see ZERO strokes from Student A's offline draft!
    assert.equal(stuBCoord.getSnapshot().doc.pages[0].strokes.length, 0);
    assert.equal(stuBCoord.getSnapshot().doc.pages[0].id, 'pg_stuB_clean');

    // Student B MUST NOT see Student A's cached note in shared device IDB OR on server (403 Forbidden!)
    const stuBCachedLookup = await sharedDeviceIdb.loadNote(stuBId, stuANoteId);
    assert.equal(stuBCachedLookup, null);
    const stuBForbidden = await apiReq('GET', `/api/personal-notes/${stuANoteId}`, { token: stuBToken });
    assert.equal(stuBForbidden.status, 403);

    // Switch back to Student A -> Student A's offline strokes are STILL intact!
    const stuAReturn = new HandwritingSyncCoordinator({
      userId: stuAId,
      scopeKey,
      initialDoc: makeHwDoc(scopeKey, qId, [makePage('pg_empty', 0)]),
      adapter: makeHwAdapter(stuAToken, sharedDeviceIdb, { isOnline: () => online }),
    });
    await stuAReturn.hydrate();
    await stuAReturn.flush();
    assert.deepEqual(
      stuAReturn.getSnapshot().doc.pages[0].strokes.map((s) => s.id),
      ['st_stuA_only', 'st_stuA_offline_secret']
    );
  });

  test('Scenario 10: Multi-page handwriting notes, partial erasing (eraser_pixel), page deletion, and undo/redo conflict safety', async () => {
    const scopeKey = `course:${courseId}:q:${questionIds[6]}:answer`;
    const baseDoc = makeHwDoc(scopeKey, questionIds[6], [
      makePage('pg_1', 0, [makeStroke('st_a', 0.1), makeStroke('st_b', 0.3)], '第 1 页'),
      makePage('pg_2', 1, [makeStroke('st_c', 0.2)], '第 2 页'),
      makePage('pg_3', 2, [makeStroke('st_d', 0.4)], '第 3 页'),
    ]);

    // 10a. Partial erasing (`eraser_pixel`) on Device A vs adding new stroke on Device B on SAME page -> MUST flag conflict!
    const devAErase = structuredClone(baseDoc);
    devAErase.pages[0].strokes.push(makeStroke('st_erase_pixel', 0.15, 'eraser_pixel'));

    const devBAdd = structuredClone(baseDoc);
    devBAdd.pages[0].strokes.push(makeStroke('st_new_from_B', 0.5, 'pen'));

    const eraseConflict = analyzeAndMergeHandwritingDocs(baseDoc, devAErase, devBAdd);
    assert.equal(eraseConflict.canSafeMerge, false, 'Partial erasing colliding with concurrent stroke MUST conflict');
    assert.ok(eraseConflict.reasons.some((r) => r.includes('局部擦除')));

    // 10b. Undo deleting base stroke `st_b` on Device A vs adding stroke on Device B on SAME page -> MUST flag conflict!
    const devAUndo = structuredClone(baseDoc);
    devAUndo.pages[0].strokes = devAUndo.pages[0].strokes.filter((s) => s.id !== 'st_b');

    const undoConflict = analyzeAndMergeHandwritingDocs(baseDoc, devAUndo, devBAdd);
    assert.equal(undoConflict.canSafeMerge, false, 'Undo/stroke deletion colliding with remote edit MUST conflict');
    assert.ok(undoConflict.reasons.some((r) => r.includes('撤销') || r.includes('局部擦除')));

    // 10c. Deleted page vs edited page: Device A deletes pg_2, Device B draws on pg_2 -> MUST flag conflict!
    const devADeletePg2 = structuredClone(baseDoc);
    devADeletePg2.pages = devADeletePg2.pages.filter((p) => p.id !== 'pg_2');
    const devBEditPg2 = structuredClone(baseDoc);
    devBEditPg2.pages[1].strokes.push(makeStroke('st_pg2_new', 0.5));

    const delPageConflict = analyzeAndMergeHandwritingDocs(baseDoc, devADeletePg2, devBEditPg2);
    assert.equal(delPageConflict.canSafeMerge, false, 'Deleted page vs edited page MUST conflict');
    assert.ok(delPageConflict.reasons.some((r) => r.includes('已删除') || r.includes('本地删除')));

    // 10d. Safe delete: Device A deletes untouched pg_3 while Device B edits pg_1 -> cleanly safe-merges!
    const devADeleteUntouchedPg3 = structuredClone(baseDoc);
    devADeleteUntouchedPg3.pages = devADeleteUntouchedPg3.pages.filter((p) => p.id !== 'pg_3');
    const safeDeleteMerge = analyzeAndMergeHandwritingDocs(baseDoc, devADeleteUntouchedPg3, devBAdd);
    assert.equal(safeDeleteMerge.canSafeMerge, true);
    assert.deepEqual(
      safeDeleteMerge.mergedDoc!.pages.map((p) => p.id),
      ['pg_1', 'pg_2']
    );
    assert.ok(safeDeleteMerge.mergedDoc!.pages[0].strokes.some((s) => s.id === 'st_new_from_B'));

    // 10e. End-to-end persistence of 3-page note with partial erase + undo + redo recovery across reload!
    const idb = new SimulatedDeviceIdb();
    const coord = new HandwritingSyncCoordinator({
      userId: stuAId,
      scopeKey,
      initialDoc: baseDoc,
      adapter: makeHwAdapter(stuAToken, idb),
    });
    await coord.hydrate();
    coord.recordLocalEdit(devAErase); // includes eraser_pixel on pg_1 + 3 pages
    assert.equal(await coord.syncNow(), true);

    // Undo (restore baseDoc without eraser_pixel), then Redo (re-apply devAErase)
    coord.recordLocalEdit(baseDoc);
    coord.recordLocalEdit(devAErase);
    await coord.flush();

    // Reload from server cleanly
    const reloaded = new HandwritingSyncCoordinator({
      userId: stuAId,
      scopeKey,
      initialDoc: makeHwDoc(scopeKey, questionIds[6], [makePage('pg_tmp', 0)]),
      adapter: makeHwAdapter(stuAToken, new SimulatedDeviceIdb()),
    });
    await reloaded.hydrate();
    assert.equal(reloaded.getSnapshot().doc.pages.length, 3);
    assert.equal(reloaded.getSnapshot().doc.pages[0].strokes.some((s) => s.tool === 'eraser_pixel'), true);

    // Personal note 3-way merge check: independent AI append + partial-erase conflict detection inside hybrid notes!
    const fakeBaseNote = {
      id: 'n_10',
      userId: stuAId,
      courseId,
      courseName: '',
      title: '多页手写笔记',
      targetType: 'standalone' as const,
      targetId: null,
      chapterId: null,
      chapterTitle: '',
      kpIds: [],
      kpNames: [],
      noteKind: 'hybrid' as const,
      plainTextPreview: '',
      plainText: '文字A',
      thumbnailDataUrl: null,
      pageCount: 3,
      nonBlankPageCount: 3,
      hasMeaningfulContent: true,
      lastPageIndex: 0,
      isStarred: false,
      isExamFocus: false,
      revision: 1,
      contentBlocks: [{ id: 'b1', type: 'text' as const, markdown: '文字A' }],
      handwritingDoc: baseDoc,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    const hybridConflict = analyzeAndMergePersonalNotes(
      fakeBaseNote,
      { ...fakeBaseNote, handwritingDoc: devAErase },
      { ...fakeBaseNote, handwritingDoc: devBAdd }
    );
    assert.equal(hybridConflict.canSafeMerge, false);
    assert.ok(hybridConflict.reasons.some((r) => r.includes('局部擦除')));
  });
});
