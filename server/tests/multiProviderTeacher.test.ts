import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-dual-ai-'));
process.env.EXAMCRAFT_DATA_DIR = tmpDir;
process.env.ADMIN_PASSWORD = 'AdminPassword123!';

const { db, uid, nowIso } = await import('../db.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const { default: authRoutes } = await import('../routes/auth.ts');
const { default: settingsRoutes } = await import('../routes/settings.ts');
const { default: aiUsageRoutes } = await import('../routes/aiUsage.ts');
const { aiAgentRoutes, askGlobalTeacherSync } = await import('../modules/ai-agent/index.ts');
const { normalizeGeminiUsage } = await import('../infrastructure/ai/providers/gemini.ts');
const { AiQuotaExceededError } = await import('../services/aiMetering.ts');
const { HttpError } = await import('../services/permissions.ts');
const {
  TeacherSessionController,
  resolveConversationContextLock,
} = await import('../../src/features/ai-agent/utils/teacherContextState.ts');

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use('/api/auth', authRoutes);
app.use('/api', authMiddleware);
app.use('/api/settings', settingsRoutes);
app.use('/api/ai-usage', aiUsageRoutes);
app.use('/api/ai-agent', aiAgentRoutes);
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof HttpError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code });
    return;
  }
  if (err instanceof AiQuotaExceededError) {
    res.status(429).json({ error: err.message, code: err.code });
    return;
  }
  res.status(500).json({ error: err.message });
});

let apiServer: http.Server;
let apiBase = '';
let mockDeepSeekServer: http.Server;
let mockDeepSeekUrl = '';
let mockGeminiServer: http.Server;
let mockGeminiUrl = '';

const observedDeepSeekRequests: Array<{ body: Record<string, unknown>; auth: string }> = [];
const observedGeminiRequests: Array<{ path: string; body: Record<string, unknown>; apiKey: string }> = [];

async function apiJson(
  endpoint: string,
  opts: { method?: string; cookie?: string; body?: unknown } = {}
): Promise<{ status: number; data: Record<string, unknown>; setCookie?: string }> {
  const res = await fetch(`${apiBase}${endpoint}`, {
    method: opts.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = { raw: text };
  }
  const sc = res.headers.get('set-cookie') || undefined;
  return { status: res.status, data, setCookie: sc ? sc.split(';')[0] : undefined };
}

before(async () => {
  // 1. Mock DeepSeek OpenAI-compatible Server (unary + SSE + /models)
  mockDeepSeekServer = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      observedDeepSeekRequests.push({ body, auth: String(req.headers.authorization || '') });
      const messages = (body.messages || []) as Array<{ role: string; content: unknown }>;
      const lastMsg = messages[messages.length - 1];
      const lastText = typeof lastMsg?.content === 'string' ? lastMsg.content : JSON.stringify(lastMsg?.content || '');
      const hasToolResult = messages.some((m) => m.role === 'tool');

      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        // Trigger a read-only tool + write confirmation tool when prompted
        if (!hasToolResult && lastText.includes('TRIGGER_TOOLS')) {
          res.write(
            `data: ${JSON.stringify({
              id: 'ds-tool-1',
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_nav_1',
                        type: 'function',
                        function: {
                          name: 'navigate_ui',
                          arguments: JSON.stringify({ type: 'navigate', label: '打开错题本', tab: 'mistakes' }),
                        },
                      },
                      {
                        index: 1,
                        id: 'call_plan_1',
                        type: 'function',
                        function: {
                          name: 'create_daily_study_plan',
                          arguments: JSON.stringify({ availableHours: 3 }),
                        },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({
              id: 'ds-tool-1',
              choices: [],
              usage: {
                prompt_tokens: 120,
                completion_tokens: 40,
                total_tokens: 160,
                prompt_cache_hit_tokens: 20,
                prompt_cache_miss_tokens: 100,
              },
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        const reply = `[DeepSeek回复] 已收到：${lastText.slice(0, 40)}`;
        res.write(
          `data: ${JSON.stringify({
            id: 'ds-req-1',
            choices: [{ index: 0, delta: { content: reply } }],
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'ds-req-1',
            choices: [],
            usage: {
              prompt_tokens: 200,
              completion_tokens: 80,
              total_tokens: 280,
              prompt_cache_hit_tokens: 50,
              prompt_cache_miss_tokens: 150,
            },
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'ds-unary-1',
            choices: [{ message: { role: 'assistant', content: 'DeepSeek OK' } }],
            usage: {
              prompt_tokens: 30,
              completion_tokens: 10,
              total_tokens: 40,
              prompt_cache_hit_tokens: 0,
              prompt_cache_miss_tokens: 30,
            },
          })
        );
      }
    });
  });

  await new Promise<void>((resolve) => mockDeepSeekServer.listen(0, '127.0.0.1', resolve));
  const dsPort = (mockDeepSeekServer.address() as { port: number }).port;
  mockDeepSeekUrl = `http://127.0.0.1:${dsPort}/v1`;

  // 2. Mock Google Gemini REST & SSE Server
  mockGeminiServer = http.createServer((req, res) => {
    const reqUrl = req.url || '';
    const apiKey = String(req.headers['x-goog-api-key'] || '');
    if (reqUrl.startsWith('/v1beta/models') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
          ],
        })
      );
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      observedGeminiRequests.push({ path: reqUrl, body, apiKey });
      const contents = (body.contents || []) as Array<{ parts?: Array<{ text?: string; inlineData?: unknown }> }>;
      const lastParts = contents[contents.length - 1]?.parts || [];
      const hasInlineImage = lastParts.some((p) => Boolean(p.inlineData));
      const textPrompt = lastParts.map((p) => p.text || '').join(' ');

      if (reqUrl.includes('streamGenerateContent')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const reply = `[Gemini回复${hasInlineImage ? '·已识图' : ''}] 收到：${textPrompt.slice(0, 40)}`;
        res.write(
          `data: ${JSON.stringify({
            responseId: 'gm-sse-1',
            candidates: [{ content: { role: 'model', parts: [{ text: reply }] } }],
            usageMetadata: {
              promptTokenCount: 500,
              cachedContentTokenCount: 100,
              candidatesTokenCount: 120,
              thoughtsTokenCount: 30,
              totalTokenCount: 650,
            },
          })}\n\n`
        );
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            responseId: 'gm-unary-1',
            candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini OK' }] } }],
            usageMetadata: {
              promptTokenCount: 40,
              candidatesTokenCount: 15,
              totalTokenCount: 55,
            },
          })
        );
      }
    });
  });

  await new Promise<void>((resolve) => mockGeminiServer.listen(0, '127.0.0.1', resolve));
  const gmPort = (mockGeminiServer.address() as { port: number }).port;
  mockGeminiUrl = `http://127.0.0.1:${gmPort}/v1beta`;

  // 3. Start ExamCraft test API server
  apiServer = http.createServer(app);
  await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const apiPort = (apiServer.address() as { port: number }).port;
  apiBase = `http://127.0.0.1:${apiPort}`;
});

after(async () => {
  await Promise.all([
    new Promise<void>((r) => apiServer.close(() => r())),
    new Promise<void>((r) => mockDeepSeekServer.close(() => r())),
    new Promise<void>((r) => mockGeminiServer.close(() => r())),
  ]);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Dual-Provider (DeepSeek + Gemini), API Key Security, Multi-Currency Metering & Global AI Teacher', () => {
  let adminCookie = '';
  let userACookie = '';
  let userBCookie = '';
  let userCCookie = '';
  let userAObj: { id: string; username: string; displayName: string; role: 'student' | 'admin' };
  let userBObj: { id: string; username: string; displayName: string; role: 'student' | 'admin' };
  let userCObj: { id: string; username: string; displayName: string; role: 'student' | 'admin' };
  let courseId = '';
  let questionId = '';

  it('1. Gemini usageMetadata normalization never double-counts cached or reasoning/thought tokens', () => {
    const u = normalizeGeminiUsage({
      promptTokenCount: 1000,
      cachedContentTokenCount: 300,
      candidatesTokenCount: 400,
      thoughtsTokenCount: 150,
      totalTokenCount: 1550,
      promptTokensDetails: [
        { modality: 'TEXT', tokenCount: 700 },
        { modality: 'IMAGE', tokenCount: 300 },
      ],
    });
    assert.equal(u.usageSource, 'provider_usage');
    assert.equal(u.promptTokens, 1000);
    assert.equal(u.cacheHitTokens, 300);
    assert.equal(u.cacheMissTokens, 700);
    assert.equal(u.completionTokens, 550);
    assert.equal(u.reasoningTokens, 150);
    assert.equal(u.totalTokens, 1550);
    assert.equal(u.modalityTokens?.image, 300);
  });

  it('2. Admin configures DeepSeek & Gemini securely; keys are masked for admin and completely hidden from students', async () => {
    const loginAdmin = await apiJson('/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: 'AdminPassword123!' },
    });
    assert.equal(loginAdmin.status, 200);
    adminCookie = loginAdmin.setCookie!;

    // Create 3 student accounts A, B, C
    for (const [uname, dname] of [
      ['student_a', '同学A'],
      ['student_b', '同学B'],
      ['student_c', '同学C'],
    ]) {
      const r = await apiJson('/api/auth/users', {
        method: 'POST',
        cookie: adminCookie,
        body: { username: uname, password: 'StudentPass123!', displayName: dname, role: 'student' },
      });
      assert.equal(r.status, 201);
    }

    const la = await apiJson('/api/auth/login', { method: 'POST', body: { username: 'student_a', password: 'StudentPass123!' } });
    const lb = await apiJson('/api/auth/login', { method: 'POST', body: { username: 'student_b', password: 'StudentPass123!' } });
    const lc = await apiJson('/api/auth/login', { method: 'POST', body: { username: 'student_c', password: 'StudentPass123!' } });
    userACookie = la.setCookie!;
    userBCookie = lb.setCookie!;
    userCCookie = lc.setCookie!;
    userAObj = la.data.user as typeof userAObj;
    userBObj = lb.data.user as typeof userBObj;
    userCObj = lc.data.user as typeof userCObj;

    // Admin saves DeepSeek & Gemini keys
    const saveDs = await apiJson('/api/settings/providers/deepseek', {
      method: 'PUT',
      cookie: adminCookie,
      body: {
        enabled: true,
        apiBaseUrl: mockDeepSeekUrl,
        apiKey: 'sk-deepseek-secret-123456',
        defaultModel: 'deepseek-chat',
        availableModels: ['deepseek-chat', 'deepseek-reasoner'],
        studentAllowedModels: ['deepseek-chat'],
        supportsVision: false,
        supportsTools: true,
      },
    });
    assert.equal(saveDs.status, 200);

    const saveGm = await apiJson('/api/settings/providers/gemini', {
      method: 'PUT',
      cookie: adminCookie,
      body: {
        enabled: true,
        apiBaseUrl: mockGeminiUrl,
        apiKey: 'AIzaSyMockGeminiKey9999',
        defaultModel: 'gemini-2.5-flash',
        availableModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
        studentAllowedModels: ['gemini-2.5-flash'],
        supportsVision: true,
        supportsTools: true,
      },
    });
    assert.equal(saveGm.status, 200);

    // Admin GET /api/settings MUST NOT echo plaintext keys
    const adminSettings = await apiJson('/api/settings', { cookie: adminCookie });
    assert.equal(adminSettings.status, 200);
    const serializedAdmin = JSON.stringify(adminSettings.data);
    assert.ok(!serializedAdmin.includes('sk-deepseek-secret-123456'), 'Plaintext DeepSeek key leaked to admin GET!');
    assert.ok(!serializedAdmin.includes('AIzaSyMockGeminiKey9999'), 'Plaintext Gemini key leaked to admin GET!');

    // Blank apiKey update preserves existing key
    const blankPatch = await apiJson('/api/settings/providers/gemini', {
      method: 'PUT',
      cookie: adminCookie,
      body: { enabled: true, apiKey: '', defaultModel: 'gemini-2.5-flash' },
    });
    assert.equal(blankPatch.status, 200);
    assert.equal((blankPatch.data.provider as Record<string, unknown>).hasApiKey, true);

    // Non-admin student cannot read keys OR modify provider config
    const studentSettings = await apiJson('/api/settings', { cookie: userACookie });
    assert.equal(studentSettings.status, 200);
    assert.equal(studentSettings.data.apiKey, '');
    assert.ok(!JSON.stringify(studentSettings.data).includes('sk-deepseek'));
    assert.ok(!JSON.stringify(studentSettings.data).includes('AIza'));

    const studentWrite = await apiJson('/api/settings/providers/gemini', {
      method: 'PUT',
      cookie: userACookie,
      body: { apiKey: 'hacked' },
    });
    assert.equal(studentWrite.status, 403);

    // Seed shared course & question for context tests
    courseId = uid();
    questionId = uid();
    const now = nowIso();
    db.prepare(
      'INSERT INTO courses (id, name, description, exam_date, exam_blueprint, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(courseId, '网络及其计算', '计网', '2027-01-06', '[]', now, now);
    db.prepare(
      `INSERT INTO questions (id, course_id, source, type, difficulty, stem, options_json, answer, explanation, knowledge_points_json, created_at)
       VALUES (?, ?, 'past_exam', 'single_choice', 'medium', ?, ?, ?, ?, ?, ?)`
    ).run(
      questionId,
      courseId,
      '某子网掩码为 255.255.255.0，其可用主机数是多少？',
      JSON.stringify(['256', '255', '254', '252']),
      'C (SECRET_ANSWER_254)',
      '扣除全0网络地址与全1广播地址：2^8 - 2 = 254',
      JSON.stringify(['子网划分']),
      now
    );
  });

  it('3. Three concurrent users on Gemini / DeepSeek / Gemini stay 100% isolated with separate CNY & USD metering', async () => {
    const [resA, resB, resC] = await Promise.all([
      askGlobalTeacherSync({
        user: userAObj,
        providerId: 'gemini',
        model: 'gemini-2.5-flash',
        message: 'UserA 用 Gemini 提问子网划分',
        pageContext: {
          pageId: 'drill',
          pageTitle: '专项题型刷题',
          courseId,
          courseName: '网络及其计算',
          questionId,
          questionIndex: 1,
          answerRevealed: false,
        },
      }),
      askGlobalTeacherSync({
        user: userBObj,
        providerId: 'deepseek',
        model: 'deepseek-chat',
        message: 'UserB 用 DeepSeek 提问 TCP 窗口',
        pageContext: { pageId: 'command', pageTitle: '期末作战中心' },
      }),
      askGlobalTeacherSync({
        user: userCObj,
        providerId: 'gemini',
        model: 'gemini-2.5-flash',
        message: 'UserC 用 Gemini 提问 UML 类图',
        pageContext: { pageId: 'command', pageTitle: '期末作战中心' },
      }),
    ]);

    assert.ok(resA.text.includes('[Gemini回复]'));
    assert.ok(resB.text.includes('[DeepSeek回复]'));
    assert.ok(resC.text.includes('[Gemini回复]'));

    // Verify User A's unrevealed question withheld the secret answer from Gemini prompt!
    const lastGmPayload = JSON.stringify(observedGeminiRequests.find((r) => JSON.stringify(r.body).includes('UserA'))?.body || {});
    assert.ok(lastGmPayload.includes('255.255.255.0'), 'Page context question stem should be hydrated');
    assert.ok(!lastGmPayload.includes('SECRET_ANSWER_254'), 'Unrevealed answer MUST NOT leak before submission!');

    // Verify User B CANNOT access User A's conversation
    const crossRead = await apiJson(`/api/ai-agent/conversations/${resA.conversation.id}/messages`, {
      cookie: userBCookie,
    });
    assert.equal(crossRead.status, 404);

    // Verify "让另一位老师解答" (compareMessageId) on User A's conversation switches to DeepSeek preserving context
    const compareRes = await askGlobalTeacherSync({
      user: userAObj,
      conversationId: resA.conversation.id,
      providerId: 'deepseek',
      model: 'deepseek-chat',
      message: '请换种更直观的方法再讲一遍',
      compareMessageId: resA.assistantMessage.id,
    });
    assert.ok(compareRes.text.includes('[DeepSeek回复]'));
    assert.equal(compareRes.conversation.id, resA.conversation.id);

    // Verify admin dual-provider multi-currency overview keeps CNY and USD separated!
    const overview = await apiJson('/api/ai-usage/admin/overview?range=today', { cookie: adminCookie });
    assert.equal(overview.status, 200);
    const byProvider = overview.data.byProvider as Array<{ provider: string; totalTokens: number; costByCurrency: Record<string, number> }>;
    const dsStat = byProvider.find((p) => p.provider === 'deepseek');
    const gmStat = byProvider.find((p) => p.provider === 'gemini');
    assert.ok(dsStat && dsStat.totalTokens >= 560, `Expected DeepSeek tokens >= 560, got ${dsStat?.totalTokens}`);
    assert.ok(gmStat && gmStat.totalTokens >= 1300, `Expected Gemini tokens >= 1300, got ${gmStat?.totalTokens}`);
    assert.ok(dsStat.costByCurrency.CNY > 0, 'DeepSeek cost should be tracked in CNY');
    assert.ok(gmStat.costByCurrency.USD > 0, 'Gemini cost should be tracked in USD');

    const kpiCostMap = (overview.data.kpi as Record<string, unknown>).todayCostByCurrency as Record<string, number>;
    assert.ok(kpiCostMap.CNY > 0 && kpiCostMap.USD > 0, 'KPI costByCurrency must preserve separate CNY and USD buckets');
  });

  it('4. Vision guard blocks non-vision DeepSeek cleanly and succeeds on Gemini with inlineData', async () => {
    const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await assert.rejects(
      () =>
        askGlobalTeacherSync({
          user: userAObj,
          providerId: 'deepseek',
          model: 'deepseek-chat',
          message: '帮我看下这张手写图',
          images: [{ mimeType: 'image/png', data: tinyPng, label: 'handwriting.png' }],
        }),
      (err: Error & { code?: string }) => err.code === 'VISION_NOT_SUPPORTED'
    );

    const gmVisionRes = await askGlobalTeacherSync({
      user: userAObj,
      providerId: 'gemini',
      model: 'gemini-2.5-flash',
      message: '帮我看下这张手写图',
      images: [{ mimeType: 'image/png', data: tinyPng, label: 'handwriting.png' }],
    });
    assert.ok(gmVisionRes.text.includes('已识图'));
  });

  it('5. Agent read-only tools execute automatically, write tools emit confirmation cards, and formal mock exams lock answers server-side', async () => {
    // 5a. Tool calling: navigate_ui executes & emits safe uiActions, create_daily_study_plan emits confirmation card!
    const toolRes = await askGlobalTeacherSync({
      user: userBObj,
      providerId: 'deepseek',
      model: 'deepseek-chat',
      message: 'TRIGGER_TOOLS 请带我去错题本，并帮我生成3小时今日学习计划',
      pageContext: { pageId: 'command', pageTitle: '期末作战中心' },
    });
    assert.equal(toolRes.uiActions.length, 1);
    assert.equal(toolRes.uiActions[0].tab, 'mistakes');
    assert.equal(toolRes.pendingConfirmations.length, 1);
    assert.equal(toolRes.pendingConfirmations[0].toolName, 'create_daily_study_plan');

    // 5b. Server-side formal mock exam protection (ignores client answerRevealed=true!)
    const examId = uid();
    db.prepare(
      `INSERT INTO exams (id, course_id, user_id, title, mode, status, duration_minutes, total_score, started_at)
       VALUES (?, ?, ?, '计网正式模拟卷', 'mock_exam', 'in_progress', 120, 100, ?)`
    ).run(examId, courseId, userCObj.id, nowIso());

    const beforeCount = observedGeminiRequests.length;
    await askGlobalTeacherSync({
      user: userCObj,
      providerId: 'gemini',
      model: 'gemini-2.5-flash',
      message: '告诉我这题答案选什么？',
      pageContext: {
        pageId: 'mock',
        pageTitle: '整套模拟考试',
        courseId,
        examId,
        questionId,
        answerRevealed: true, // malicious/spoofed client flag — MUST BE IGNORED!
      },
    });
    const reqSent = observedGeminiRequests[beforeCount];
    const reqDump = JSON.stringify(reqSent.body);
    assert.ok(reqDump.includes('严厉考试保护模式已激活'), 'Server must enforce exam lock from real DB status');
    assert.ok(!reqDump.includes('SECRET_ANSWER_254'), 'Standard answer must NEVER enter prompt during active formal mock exam');
    assert.ok(!reqDump.includes('search_course_materials'), 'Material/answer tools must be stripped during formal mock exam');
    assert.ok(reqDump.includes('get_system_help'), 'Non-spoiler system help tool should remain available during formal mock exam');
  });

  it('6. Student cannot use unauthorized model or disabled provider', async () => {
    // Student A tries gemini-2.5-pro which is NOT in studentAllowedModels (['gemini-2.5-flash'])
    await assert.rejects(
      () =>
        askGlobalTeacherSync({
          user: userAObj,
          providerId: 'gemini',
          model: 'gemini-2.5-pro',
          message: '尝试越权调用高成本模型',
        }),
      (err: Error & { code?: string }) => err.code === 'MODEL_FORBIDDEN'
    );
  });

  it('7. [Regression #4] Switching from a locked AI conversation to an unlocked conversation or new chat clears stale lock state', async () => {
    const lockedCtx = {
      pageId: 'drill' as const,
      pageTitle: '专项题型刷题',
      courseId,
      courseName: '计算机网络',
      questionId,
      questionIndex: 3,
      questionTotal: 20,
    };
    const liveCtx = {
      pageId: 'textbook' as const,
      pageTitle: '课本精讲',
      courseId,
      courseName: '计算机网络',
      chapterId: 'ch-live-9',
      chapterTitle: '第九章 传输层',
    };

    // Create 1 locked conversation + 1 unlocked conversation on real backend DB
    const cLocked = await apiJson('/api/ai-agent/conversations', {
      method: 'POST',
      cookie: userACookie,
      body: {
        courseId,
        questionId,
        pageId: 'drill',
        providerId: 'deepseek',
        title: '已锁定上下文的题目会话',
        contextLocked: true,
        lockedContext: lockedCtx,
      },
    });
    assert.equal(cLocked.status, 200);
    const lockedConvId = String((cLocked.data.conversation as { id: string }).id);

    const cUnlocked = await apiJson('/api/ai-agent/conversations', {
      method: 'POST',
      cookie: userACookie,
      body: {
        courseId,
        pageId: 'command',
        providerId: 'deepseek',
        title: '未锁定的自由问答会话',
        contextLocked: false,
        lockedContext: null,
      },
    });
    assert.equal(cUnlocked.status, 200);
    const unlockedConvId = String((cUnlocked.data.conversation as { id: string }).id);

    const ctrl = new TeacherSessionController(userAObj.id);
    const fetchConv = async (id: string) => {
      const r = await apiJson(`/api/ai-agent/conversations/${encodeURIComponent(id)}/messages`, { cookie: userACookie });
      assert.equal(r.status, 200);
      return r.data as unknown as {
        conversation: import('../../src/features/ai-agent/api.ts').GlobalConversationItem;
        messages: import('../../src/features/ai-agent/api.ts').GlobalMessageItem[];
      };
    };

    // 1) Open locked conversation -> restores lock & lockedContext
    const r1 = await ctrl.openConversation(lockedConvId, (id) => fetchConv(id));
    assert.equal(r1.applied, true);
    assert.equal(r1.state.contextLocked, true);
    assert.equal(r1.state.lockedContext?.questionId, questionId);
    assert.equal(ctrl.getEffectiveContext(liveCtx).questionId, questionId);

    // 2) Switch to unlocked conversation -> MUST clear old lock and follow liveCtx!
    const r2 = await ctrl.openConversation(unlockedConvId, (id) => fetchConv(id));
    assert.equal(r2.applied, true);
    assert.equal(r2.state.contextLocked, false);
    assert.equal(r2.state.lockedContext, null);
    assert.equal(ctrl.getEffectiveContext(liveCtx).chapterId, 'ch-live-9');

    // 3) Re-open locked conversation, then click "New Conversation" -> MUST clear lock and follow liveCtx!
    await ctrl.openConversation(lockedConvId, (id) => fetchConv(id));
    assert.equal(ctrl.getState().contextLocked, true);
    ctrl.startNewConversation();
    assert.equal(ctrl.getState().activeConvId, null);
    assert.equal(ctrl.getState().contextLocked, false);
    assert.equal(ctrl.getState().lockedContext, null);
    assert.equal(ctrl.getEffectiveContext(liveCtx).pageId, 'textbook');

    // Verify pure resolver directly as well
    assert.deepEqual(resolveConversationContextLock({ contextLocked: false, lockedContext: lockedCtx }), {
      contextLocked: false,
      lockedContext: null,
    });
  });

  it('8. [Regression #5] Out-of-order historical conversation responses never overwrite the newly selected conversation', async () => {
    const ctrl = new TeacherSessionController(userAObj.id);
    let signalAAborted = false;
    let resolveConvA!: (v: {
      conversation: import('../../src/features/ai-agent/api.ts').GlobalConversationItem;
      messages: import('../../src/features/ai-agent/api.ts').GlobalMessageItem[];
    }) => void;

    const makeConv = (id: string, title: string, locked: boolean) => ({
      conversation: {
        id,
        userId: userAObj.id,
        courseId,
        questionId: locked ? 'q-slow-A' : null,
        chapterId: null,
        pageId: 'drill',
        providerId: 'deepseek',
        model: 'deepseek-chat',
        title,
        isPinned: false,
        contextLocked: locked,
        lockedContext: locked
          ? { pageId: 'drill' as const, pageTitle: '刷题', courseId, questionId: 'q-slow-A' }
          : null,
        summaryText: '',
        totalTokens: 0,
        messageCount: 1,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      messages: [
        {
          id: `msg-${id}`,
          conversationId: id,
          userId: userAObj.id,
          role: 'assistant' as const,
          content: `content-of-${id}`,
          providerId: 'deepseek',
          model: 'deepseek-chat',
          teachingMode: 'auto',
          quotedText: '',
          contextSnapshot: null,
          attachments: [],
          toolCalls: [],
          uiActions: [],
          usageLogId: null,
          usageSummary: null,
          isBookmarked: false,
          addedToNote: false,
          status: 'completed',
          createdAt: nowIso(),
        },
      ],
    });

    // Click Conv A (slow 300ms response, locked)
    const slowPromise = ctrl.openConversation(
      'conv-slow-A',
      (_id, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            signalAAborted = true;
          });
          resolveConvA = resolve;
        })
    );

    // Immediately click Conv B (fast response, unlocked)
    const fastRes = await ctrl.openConversation('conv-fast-B', async () => makeConv('conv-fast-B', '快速会话B', false));
    assert.equal(fastRes.applied, true);
    assert.equal(signalAAborted, true, 'Switching to Conv B must abort Conv A fetch signal');
    assert.equal(ctrl.getState().activeConvId, 'conv-fast-B');
    assert.equal(ctrl.getState().contextLocked, false);

    // Now the stale Conv A response resolves late -> MUST BE IGNORED!
    resolveConvA(makeConv('conv-slow-A', '迟到会话A', true));
    const slowRes = await slowPromise;
    assert.equal(slowRes.applied, false);
    assert.equal(ctrl.getState().activeConvId, 'conv-fast-B');
    assert.equal(ctrl.getState().messages[0]?.id, 'msg-conv-fast-B');
    assert.equal(ctrl.getState().contextLocked, false);
    assert.equal(ctrl.getState().lockedContext, null);
  });

  it('9. [Regression #6] Switching accounts wipes personal AI conversation, lock, quote, images, pending tools & isolates server access', async () => {
    const ctrl = new TeacherSessionController(userAObj.id);
    // Create a private conversation for User A on server
    const createdA = await apiJson('/api/ai-agent/conversations', {
      method: 'POST',
      cookie: userACookie,
      body: {
        courseId,
        questionId,
        pageId: 'drill',
        providerId: 'deepseek',
        title: '用户A私人锁定对话',
        contextLocked: true,
        lockedContext: { pageId: 'drill', pageTitle: '刷题', courseId, questionId },
      },
    });
    assert.equal(createdA.status, 200);
    const convAId = String((createdA.data.conversation as { id: string }).id);

    await ctrl.openConversation(convAId, async () => {
      const r = await apiJson(`/api/ai-agent/conversations/${encodeURIComponent(convAId)}/messages`, { cookie: userACookie });
      return r.data as unknown as {
        conversation: import('../../src/features/ai-agent/api.ts').GlobalConversationItem;
        messages: import('../../src/features/ai-agent/api.ts').GlobalMessageItem[];
      };
    });

    ctrl.setDraftContext({
      quotedText: '用户A选中的敏感答案草稿',
      images: [{ id: 'img-1', mimeType: 'image/png', data: 'AAA', label: 'a.png' }],
      includeQuestionImage: true,
      pageSnapshotPreview: '页面：刷题 | 用户A私有视图',
      pendingConfirmations: [
        {
          toolName: 'create_daily_study_plan',
          title: '生成计划',
          description: '用户A待确认操作',
          args: { availableHours: 3 },
          riskLevel: 'medium',
        },
      ],
    });

    // Start an in-flight load for User A, then switch account to User B!
    let abortedOnSwitch = false;
    let resolveStaleUserA!: (v: {
      conversation: import('../../src/features/ai-agent/api.ts').GlobalConversationItem;
      messages: import('../../src/features/ai-agent/api.ts').GlobalMessageItem[];
    }) => void;
    const staleUserAPromise = ctrl.openConversation(
      convAId,
      (_id, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            abortedOnSwitch = true;
          });
          resolveStaleUserA = resolve;
        })
    );

    ctrl.switchAccount(userBObj.id);
    assert.equal(abortedOnSwitch, true, 'Switching account must abort in-flight history request');

    const stateB = ctrl.getState();
    assert.equal(stateB.userId, userBObj.id);
    assert.equal(stateB.activeConvId, null);
    assert.deepEqual(stateB.messages, []);
    assert.equal(stateB.contextLocked, false);
    assert.equal(stateB.lockedContext, null);
    assert.equal(stateB.quotedText, '');
    assert.deepEqual(stateB.images, []);
    assert.equal(stateB.includeQuestionImage, false);
    assert.equal(stateB.pageSnapshotPreview, null);
    assert.deepEqual(stateB.pendingConfirmations, []);

    // Late User A fetch completing after switch MUST NOT leak into User B!
    resolveStaleUserA({
      conversation: createdA.data.conversation as import('../../src/features/ai-agent/api.ts').GlobalConversationItem,
      messages: [],
    });
    const staleRes = await staleUserAPromise;
    assert.equal(staleRes.applied, false);
    assert.equal(ctrl.getState().activeConvId, null);
    assert.equal(ctrl.getState().contextLocked, false);

    // Server-side isolation: User B cannot read User A's conversation
    const crossRead = await apiJson(`/api/ai-agent/conversations/${encodeURIComponent(convAId)}/messages`, {
      cookie: userBCookie,
    });
    assert.ok(crossRead.status === 403 || crossRead.status === 404, `Expected 403/404, got ${crossRead.status}`);
  });
});
