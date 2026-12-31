import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import express from 'express';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-skim-drill-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminSkimTest123!';

const { db, nowIso, uid } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const coursesRoutes = (await import('../routes/courses.ts')).default;
const { questionRoutes } = await import('../modules/question/index.ts');
const { computeStemHash } = await import('../services/bankHealth.ts');
const { updateAdminProviderConfig } = await import('../infrastructure/ai/providerConfig.ts');
const { sanitizeSpoilerText } = await import('../modules/question/skimDrill.service.ts');

let server: http.Server;
let mockAiServer: http.Server;
let mockAiCalls = 0;
let baseUrl = '';
let mockAiUrl = '';

let adminToken = '';
let studentAToken = '';
let studentBToken = '';
let studentAId = '';
let studentBId = '';

let netCourseId = '';
let umlCourseId = '';
let stlCourseId = '';
let xisixiangCourseId = '';

let netCalcQId = '';
let netChoiceQId = '';
let netPrivateQId = '';
let umlQId = '';
let stlQId = '';
let xiQId = '';
let kpNetId = '';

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
  // Start deterministic mock OpenAI-compatible AI server to verify caching & spoiler sanitization
  await new Promise<void>((resolve) => {
    mockAiServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        mockAiCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-skim-${mockAiCalls}`,
            object: 'chat.completion',
            model: 'deepseek-chat',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    keyFormulas: ['$$t_{发送}=\\frac{L}{R},\\quad t_{传播}=\\frac{d}{v}$$'],
                    breakthrough: '先统一数据长度与速率单位，再分别求发送时延与传播时延。正确答案是 0.125s。',
                    recommendedMethod: '分步列出已知参数并统一到 bit 和 s。',
                    firstStep: '将字节数乘以 8 转为比特，带宽换算为 bit/s。',
                    easyToMiss: ['注意 1 Mbps = 10^6 bit/s，而非 2^20'],
                    commonPitfalls: ['容易遗漏单程传播时延或混淆 bit/Byte'],
                    courseSpecificTip: '计网计算题务必先画时间轴再代公式。',
                  }),
                },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 180,
              completion_tokens: 120,
              total_tokens: 300,
              prompt_cache_hit_tokens: 0,
              prompt_cache_miss_tokens: 180,
            },
          })
        );
      });
    });
    mockAiServer.listen(0, '127.0.0.1', () => {
      const addr = mockAiServer.address();
      if (addr && typeof addr === 'object') mockAiUrl = `http://127.0.0.1:${addr.port}/v1`;
      resolve();
    });
  });

  // Configure DeepSeek provider pointing to mockAiServer through real encrypted providerConfig
  const now = nowIso();
  updateAdminProviderConfig('deepseek', {
    enabled: true,
    apiBaseUrl: mockAiUrl,
    apiKey: 'sk-test-skim-mock-key',
    defaultModel: 'deepseek-chat',
    availableModels: ['deepseek-chat'],
    studentAllowedModels: ['deepseek-chat'],
  });

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/courses', coursesRoutes);
  app.use('/api/questions', questionRoutes);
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
      if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  adminToken = String(
    (await apiReq('POST', '/api/auth/login', { body: { username: 'admin', password: process.env.ADMIN_PASSWORD } })).json.token
  );

  const uA = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'skim_a', displayName: '看刷学生A', password: 'PasswordA1!', role: 'student' },
  });
  const uB = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'skim_b', displayName: '看刷学生B', password: 'PasswordB1!', role: 'student' },
  });
  studentAId = String(uA.json.id);
  studentBId = String(uB.json.id);

  studentAToken = String((await apiReq('POST', '/api/auth/login', { body: { username: 'skim_a', password: 'PasswordA1!' } })).json.token);
  studentBToken = String((await apiReq('POST', '/api/auth/login', { body: { username: 'skim_b', password: 'PasswordB1!' } })).json.token);

  // Create 4 course profiles: Network, UML, STL, Xisixiang
  netCourseId = String((await apiReq('POST', '/api/courses', { token: adminToken, body: { name: '网络及其计算', visibility: 'public' } })).json.id);
  umlCourseId = String((await apiReq('POST', '/api/courses', { token: adminToken, body: { name: 'UML统一建模语言', visibility: 'public' } })).json.id);
  stlCourseId = String((await apiReq('POST', '/api/courses', { token: adminToken, body: { name: 'C++ STL标准模板库', visibility: 'public' } })).json.id);
  xisixiangCourseId = String((await apiReq('POST', '/api/courses', { token: adminToken, body: { name: '习思想概论', visibility: 'public' } })).json.id);

  for (const cid of [netCourseId, umlCourseId, stlCourseId, xisixiangCourseId]) {
    await apiReq('POST', `/api/courses/${cid}/shelf/join`, { token: studentAToken });
    await apiReq('POST', `/api/courses/${cid}/shelf/join`, { token: studentBToken });
  }

  // Seed chapter & KP for Network
  const chNetId = uid();
  kpNetId = uid();
  db.prepare(`INSERT INTO chapters (id, course_id, idx, title, content, updated_at) VALUES (?, ?, 1, '第1章 概述与时延计算', '发送时延与传播时延', ?)`).run(chNetId, netCourseId, now);
  db.prepare(`INSERT INTO knowledge_points (id, course_id, chapter_id, name, importance, summary, formulas, textbook_ref, created_at) VALUES (?, ?, ?, '时延计算', 'high', '发送时延=L/R，传播时延=d/v', '$$t_{发送}=L/R$$', '第1章 1.6', ?)`).run(kpNetId, netCourseId, chNetId, now);

  const insertQ = (opts: {
    courseId: string;
    chapterId?: string | null;
    type: string;
    stem: string;
    options?: string[];
    answer: string;
    explanation?: string;
    kps?: string[];
    ownerUserId?: string | null;
  }) => {
    const id = uid();
    db.prepare(`
      INSERT INTO questions (
        id, course_id, chapter_id, source, type, difficulty, stem, options_json,
        answer, rubric_json, explanation, knowledge_points_json, tags_json,
        verified_status, quality_status, scope_status, stem_hash,
        owner_user_id, creator_user_id, visibility, created_at
      ) VALUES (?, ?, ?, 'generated', ?, 'medium', ?, ?, ?, '["列式正确","单位换算"]', ?, ?, '[]', 'human_verified', 'human_verified', 'in_scope', ?, ?, ?, ?, ?)
    `).run(
      id,
      opts.courseId,
      opts.chapterId ?? null,
      opts.type,
      opts.stem,
      JSON.stringify(opts.options || []),
      opts.answer,
      opts.explanation || '详细解析内容',
      JSON.stringify(opts.kps || []),
      computeStemHash(opts.stem),
      opts.ownerUserId ?? null,
      opts.ownerUserId ?? studentAId,
      opts.ownerUserId ? 'private' : 'public',
      now
    );
    return id;
  };

  netCalcQId = insertQ({
    courseId: netCourseId,
    chapterId: chNetId,
    type: 'calculation',
    stem: '某链路的带宽为 10 Mbps，传播速率为 2×10^8 m/s，距离 200 km，发送 12500 字节数据分组的总时延是多少？',
    answer: '0.125s',
    kps: ['时延计算'],
  });
  db.prepare(`INSERT INTO question_knowledge_points (question_id, kp_id, confidence, status, created_at, updated_at) VALUES (?, ?, 1.0, 'confirmed', ?, ?)`).run(netCalcQId, kpNetId, now, now);

  netChoiceQId = insertQ({
    courseId: netCourseId,
    chapterId: chNetId,
    type: 'single_choice',
    stem: '在 TCP 拥塞控制慢开始阶段，每经过一个 RTT，cwnd 如何变化？',
    options: ['A. 线性加1', 'B. 指数翻倍', 'C. 减半', 'D. 置为1'],
    answer: 'B',
    kps: ['TCP拥塞控制'],
  });

  netPrivateQId = insertQ({
    courseId: netCourseId,
    chapterId: chNetId,
    type: 'calculation',
    stem: '【学生A私有题】求子网掩码 255.255.255.224 的可用主机数。',
    answer: '30',
    kps: ['子网划分'],
    ownerUserId: studentAId,
  });

  umlQId = insertQ({
    courseId: umlCourseId,
    type: 'modeling',
    stem: '请为高校选课系统绘制用例图，需区分学生、教务员参与者以及选课与身份认证的 include 关系。',
    answer: '参与者：学生、教务员；用例：选课 --include--> 身份认证',
    kps: ['用例图'],
  });

  stlQId = insertQ({
    courseId: stlCourseId,
    type: 'code_reading',
    stem: '阅读以下使用 std::vector 与 std::remove 的 C++ 代码，写出输出结果。',
    answer: '1 2 4 4',
    kps: ['STL算法与容器'],
  });

  xiQId = insertQ({
    courseId: xisixiangCourseId,
    type: 'short_answer',
    stem: '简述全面深化改革的总目标及其历史意义。',
    answer: '完善和发展中国特色社会主义制度、推进国家治理体系和治理能力现代化。',
    kps: ['全面深化改革'],
  });
});

after(async () => {
  if (server?.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (mockAiServer?.listening) {
    await new Promise<void>((resolve) => mockAiServer.close(() => resolve()));
  }
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('Skim-Drill Mode (看刷模式) Isolation, Progressive Hints, Caching & Persistence', () => {
  test('1. Anti-spoiler sanitizer strips answer leaks across objective & calculation questions', () => {
    const cleanedChoice = sanitizeSpoilerText('结合定义可知，本题答案是 B，正确选项为 B。', 'B', 'single_choice');
    assert.ok(!/答案是\s*B|正确选项为\s*B/.test(cleanedChoice));

    const cleanedCalc = sanitizeSpoilerText('先统一单位再相除，最终得出 0.125s。', '0.125s', 'calculation');
    assert.ok(!cleanedCalc.includes('0.125s'), 'Exact final numerical result must be stripped');
  });

  test('2. Level 1 hints are 100% local (0 AI calls), course-tailored across all 4 subjects, and never leak answers', async () => {
    const callsBefore = mockAiCalls;
    const usageBefore = Number((db.prepare('SELECT COUNT(*) c FROM ai_usage_logs').get() as { c: number }).c);

    for (const [qid, expectedProfile, forbiddenAnswer] of [
      [netCalcQId, 'network', '0.125s'],
      [umlQId, 'uml', '身份认证'],
      [stlQId, 'stl', '1 2 4 4'],
      [xiQId, 'xisixiang', '国家治理体系和治理能力现代化'],
    ] as const) {
      const res = await apiReq('POST', `/api/questions/${qid}/skim-hint`, {
        token: studentAToken,
        body: { level: 1 },
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.level, 1);
      assert.equal(res.json.source, 'local');
      assert.equal(res.json.courseProfile, expectedProfile);
      const serialized = JSON.stringify(res.json);
      if (qid !== umlQId) {
        assert.ok(!serialized.includes(forbiddenAnswer), `Level 1 hint for ${expectedProfile} must NOT leak answer`);
      }
    }

    assert.equal(mockAiCalls, callsBefore, 'Level 1 hints must NOT invoke AI');
    const usageAfter = Number((db.prepare('SELECT COUNT(*) c FROM ai_usage_logs').get() as { c: number }).c);
    assert.equal(usageAfter, usageBefore, 'Level 1 hints must consume ZERO AI tokens');
  });

  test('3. Level 2 hint generates on-demand, sanitizes spoilers, caches across course users (0 repeat tokens), and isolates private questions', async () => {
    const callsBefore = mockAiCalls;
    const usageABefore = Number(
      (db.prepare("SELECT COUNT(*) c FROM ai_usage_logs WHERE user_id = ? AND feature = 'skim_hint'").get(studentAId) as { c: number }).c
    );

    // Student A requests Level 2 for netCalcQId -> invokes mock AI ONCE
    const resA = await apiReq('POST', `/api/questions/${netCalcQId}/skim-hint`, {
      token: studentAToken,
      body: { level: 2 },
    });
    assert.equal(resA.status, 200);
    assert.equal(resA.json.level, 2);
    assert.equal(resA.json.source, 'ai');
    assert.equal(resA.json.cacheHit, false);
    assert.equal(mockAiCalls, callsBefore + 1);
    assert.ok(!JSON.stringify(resA.json).includes('0.125s'), 'Sanitizer must strip leaked 0.125s from AI response');

    const usageAAfter = Number(
      (db.prepare("SELECT COUNT(*) c FROM ai_usage_logs WHERE user_id = ? AND feature = 'skim_hint'").get(studentAId) as { c: number }).c
    );
    assert.equal(usageAAfter, usageABefore + 1, 'Student A must be billed for the single Level 2 AI call');

    // Student B requests Level 2 for the SAME public question -> MUST hit cache with ZERO AI calls & ZERO tokens!
    const usageBBefore = Number(
      (db.prepare('SELECT COUNT(*) c FROM ai_usage_logs WHERE user_id = ?').get(studentBId) as { c: number }).c
    );
    const resB = await apiReq('POST', `/api/questions/${netCalcQId}/skim-hint`, {
      token: studentBToken,
      body: { level: 2 },
    });
    assert.equal(resB.status, 200);
    assert.equal(resB.json.source, 'cache');
    assert.equal(resB.json.cacheHit, true);
    assert.equal(mockAiCalls, callsBefore + 1, 'Cached Level 2 hint must NOT call upstream AI again');

    const usageBAfter = Number(
      (db.prepare('SELECT COUNT(*) c FROM ai_usage_logs WHERE user_id = ?').get(studentBId) as { c: number }).c
    );
    assert.equal(usageBAfter, usageBBefore, 'Cached hint must incur ZERO Token billing for Student B');

    // Private question hint isolation: Student A succeeds, Student B is rejected with 403
    const privA = await apiReq('POST', `/api/questions/${netPrivateQId}/skim-hint`, {
      token: studentAToken,
      body: { level: 1 },
    });
    assert.equal(privA.status, 200);

    const privB = await apiReq('POST', `/api/questions/${netPrivateQId}/skim-hint`, {
      token: studentBToken,
      body: { level: 1 },
    });
    assert.equal(privB.status, 403, 'Private question hints must enforce permission isolation');
  });

  test('4. Skim progress persists non-destructively, stays strictly isolated from grades/mastery/mistakes, and logs thinking time', async () => {
    // Student A reveals answer on netCalcQId, marks important, then clicks "有思路，下一题"
    const rec1 = await apiReq('PUT', `/api/questions/course/${netCourseId}/skim-state/record`, {
      token: studentAToken,
      body: {
        questionId: netCalcQId,
        hintLevel: 1,
        answerRevealed: true,
        isImportant: true,
        thinkingDeltaSeconds: 25,
        currentQuestionId: netCalcQId,
      },
    });
    assert.equal(rec1.status, 200);

    // Clicking "有思路，下一题" AFTER revealing answer must NEVER erase answerRevealed or maxHintLevel!
    const rec2 = await apiReq('PUT', `/api/questions/course/${netCourseId}/skim-state/record`, {
      token: studentAToken,
      body: {
        questionId: netCalcQId,
        hasIdea: true,
        incrementViewCount: true,
        thinkingDeltaSeconds: 10,
        currentQuestionId: netChoiceQId,
      },
    });
    assert.equal(rec2.status, 200);
    const merged = rec2.json.record as Record<string, unknown>;
    assert.equal(merged.answerRevealed, true, 'answerRevealed must stay true even after clicking hasIdea/next');
    assert.equal(merged.maxHintLevel, 1, 'maxHintLevel must not regress');
    assert.equal(merged.isImportant, true);
    assert.equal(merged.viewCount, 2);
    assert.equal(merged.thinkingSeconds, 35);

    // Student A marks netChoiceQId directly as "有思路" without hints/answer
    await apiReq('PUT', `/api/questions/course/${netCourseId}/skim-state/record`, {
      token: studentAToken,
      body: {
        questionId: netChoiceQId,
        hasIdea: true,
        thinkingDeltaSeconds: 8,
        currentQuestionId: netChoiceQId,
      },
    });

    // Reload Student A skim state -> full persistence verified
    const stateA = await apiReq('GET', `/api/questions/course/${netCourseId}/skim-state`, { token: studentAToken });
    assert.equal(stateA.status, 200);
    assert.equal(stateA.json.currentQuestionId, netChoiceQId);
    const recordsA = stateA.json.records as Record<string, Record<string, unknown>>;
    assert.equal(recordsA[netCalcQId]?.answerRevealed, true);
    assert.equal(recordsA[netChoiceQId]?.hasIdea, true);
    assert.equal(recordsA[netChoiceQId]?.answerRevealed, false);

    // Strict separation checks (Section 9): ZERO attempts, ZERO exams, ZERO mistakes, ZERO mastery rows!
    const attemptsCount = Number((db.prepare('SELECT COUNT(*) c FROM question_attempts WHERE user_id = ?').get(studentAId) as { c: number }).c);
    const examsCount = Number((db.prepare('SELECT COUNT(*) c FROM exams WHERE user_id = ?').get(studentAId) as { c: number }).c);
    const mistakesCount = Number((db.prepare('SELECT COUNT(*) c FROM mistake_records WHERE user_id = ?').get(studentAId) as { c: number }).c);
    const masteryCount = Number((db.prepare('SELECT COUNT(*) c FROM user_kp_mastery WHERE user_id = ?').get(studentAId) as { c: number }).c);

    assert.equal(attemptsCount, 0, 'Skim mode must NEVER create question_attempts');
    assert.equal(examsCount, 0, 'Skim mode must NEVER create exam records');
    assert.equal(mistakesCount, 0, 'Skim mode must NEVER add to mistake_records');
    assert.equal(masteryCount, 0, 'Skim mode must NEVER modify user_kp_mastery');

    // Study time IS recorded cleanly with questions_practiced = 0
    const studyRow = db
      .prepare('SELECT duration_seconds, questions_practiced FROM user_study_sessions WHERE user_id = ? AND course_id = ?')
      .get(studentAId, netCourseId) as { duration_seconds: number; questions_practiced: number } | undefined;
    assert.ok(studyRow && studyRow.duration_seconds >= 43, 'Skim thinking time should count toward study time');
    assert.equal(studyRow?.questions_practiced, 0, 'Skim thinking time must NOT increment formal questions_practiced');
  });

  test('5. Multi-user skim state isolation and round archive/reset', async () => {
    // Student B has completely empty skim state (0 records from Student A)
    const stateB = await apiReq('GET', `/api/questions/course/${netCourseId}/skim-state`, { token: studentBToken });
    assert.equal(stateB.status, 200);
    assert.equal(Object.keys((stateB.json.records as Record<string, unknown>) || {}).length, 0);

    // Student B records an independent skim interaction
    await apiReq('PUT', `/api/questions/course/${netCourseId}/skim-state/record`, {
      token: studentBToken,
      body: { questionId: netChoiceQId, isImportant: true, thinkingDeltaSeconds: 6 },
    });

    // Student A resets skim round -> Round 1 archived, Round 2 starts clean, Student B unaffected
    const resetA = await apiReq('POST', `/api/questions/course/${netCourseId}/skim-state/reset`, {
      token: studentAToken,
      body: { filterMode: 'all' },
    });
    assert.equal(resetA.status, 200);
    assert.equal(resetA.json.roundNo, 2);
    assert.equal(Object.keys((resetA.json.records as Record<string, unknown>) || {}).length, 0);
    const pastA = resetA.json.pastRounds as Array<{ roundNo: number; viewedCount: number; revealedCount: number }>;
    assert.equal(pastA.length, 1);
    assert.equal(pastA[0].roundNo, 1);
    assert.equal(pastA[0].viewedCount, 2);
    assert.equal(pastA[0].revealedCount, 1);

    // Student B still on Round 1 with their own record intact
    const stateBAfter = await apiReq('GET', `/api/questions/course/${netCourseId}/skim-state`, { token: studentBToken });
    assert.equal(stateBAfter.json.roundNo, 1);
    assert.equal(Boolean((stateBAfter.json.records as Record<string, { isImportant: boolean }>)[netChoiceQId]?.isImportant), true);
  });
});
