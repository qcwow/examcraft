import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import express from 'express';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-grading-perf-'));
process.env.EXAMCRAFT_DATA_DIR = tmpDir;
process.env.ADMIN_PASSWORD = 'AdminPerfGrade123!';
process.env.GRADING_TEXT_CONCURRENCY = '4';
process.env.GRADING_VISION_CONCURRENCY = '2';

const { db, nowIso } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const coursesRoutes = (await import('../routes/courses.ts')).default;
const questionsRoutes = (await import('../routes/questions.ts')).default;
const { examRoutes, recoverInterruptedExamGradingJobs } = await import('../modules/exam/index.ts');
const { updateAdminProviderConfig, updateAiRoutingConfig, recordVisionCapabilityResult } = await import(
  '../infrastructure/ai/providerConfig.ts'
);
const { evaluateCalculationLocally, evaluateSafeMathExpression, hasPolarityOrNumericConflict } = await import(
  '../modules/question/index.ts'
);

function makeSyntheticPng(width: number, height: number): string {
  const buf = Buffer.alloc(32, 0);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

const SAMPLE_IMG_1 = makeSyntheticPng(1200, 800);
const SAMPLE_IMG_2 = makeSyntheticPng(1200, 900);

let server: http.Server;
let baseUrl = '';
let mockAiServer: http.Server;
let mockAiBaseUrl = '';

// Telemetry counters for mock AI endpoints
const aiCalls: Array<{
  route: 'deepseek' | 'gemini';
  promptText: string;
  imageCount: number;
  startedAt: number;
  finishedAt: number;
}> = [];
let maxConcurrentDeepseek = 0;
let activeDeepseek = 0;
let maxConcurrentGemini = 0;
let activeGemini = 0;

let deepseekDelayMs = 140;
let geminiDelayMs = 160;
let summaryDelayMs = 320;
let summaryShouldFail = false;

let stuAToken = '';
let stuBToken = '';
let stuAId = '';
let stuBId = '';
let courseId = '';

async function apiReq(
  method: string,
  reqPath: string,
  opts?: { token?: string; body?: unknown }
): Promise<{ status: number; json: Record<string, any> }> {
  const headers: Record<string, string> = {};
  if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts?.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers,
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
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

async function waitForExamStatus(
  examId: string,
  token: string,
  predicate: (snap: Record<string, any>) => boolean,
  timeoutMs = 8000
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  let last: Record<string, any> = {};
  while (Date.now() < deadline) {
    const res = await apiReq('GET', `/api/exams/${examId}/grading-status`, { token });
    last = res.json;
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for exam ${examId} status; last=${JSON.stringify(last)}`);
}

before(async () => {
  // Unified mock AI server supporting both OpenAI-compatible (DeepSeek) and Gemini REST APIs with configurable latency
  mockAiServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = req.url || '';
      const body = raw ? (JSON.parse(raw) as Record<string, any>) : {};
      const startedAt = Date.now();
      const isGemini = url.includes('generateContent');

      let promptText = '';
      let imageCount = 0;
      if (isGemini) {
        activeGemini += 1;
        maxConcurrentGemini = Math.max(maxConcurrentGemini, activeGemini);
        const parts = (body.contents?.[0]?.parts || []) as Array<Record<string, any>>;
        promptText = parts.map((p) => String(p.text || '')).join('\n');
        imageCount = parts.filter((p) => Boolean(p.inlineData)).length;
      } else {
        activeDeepseek += 1;
        maxConcurrentDeepseek = Math.max(maxConcurrentDeepseek, activeDeepseek);
        const msgs = (body.messages || []) as Array<Record<string, any>>;
        for (const m of msgs) {
          if (typeof m.content === 'string') promptText += '\n' + m.content;
          else if (Array.isArray(m.content)) {
            for (const p of m.content) {
              if (p.type === 'text') promptText += '\n' + String(p.text || '');
              if (p.type === 'image_url') imageCount += 1;
            }
          }
        }
      }

      const isSummaryCall = promptText.includes('考后诊断与提分处方');
      const isBlindVerifyRef = promptText.includes('独立盲审专家') && promptText.includes('系统已故意屏蔽原有参考答案');
      const isBlindScoreReview = promptText.includes('独立盲审阅卷复核专家');
      const isStage1Handwriting = promptText.includes('高精度手写答卷视觉识别专家');
      const isSinglePassHandwriting = promptText.includes('单次多模态阅卷专家');

      const delay = isSummaryCall ? summaryDelayMs : isGemini ? geminiDelayMs : deepseekDelayMs;

      setTimeout(() => {
        const finishedAt = Date.now();
        aiCalls.push({
          route: isGemini ? 'gemini' : 'deepseek',
          promptText,
          imageCount,
          startedAt,
          finishedAt,
        });
        if (isGemini) activeGemini = Math.max(0, activeGemini - 1);
        else activeDeepseek = Math.max(0, activeDeepseek - 1);

        if (isSummaryCall && summaryShouldFail) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: { message: 'Summary generator unavailable' } }));
          return;
        }

        let content = '';
        if (isSummaryCall) {
          content = '### 考后诊断与提分处方\n- 客观题基础扎实，计算题与简答题建议重点复盘 TCP 拥塞控制与子网划分。';
        } else if (isBlindVerifyRef) {
          // Independent blind reference verification: deliberately returns B for test question whose ref was A
          content = JSON.stringify({
            independentAnswer: promptText.includes('故意错标标准答案') ? 'B' : 'A',
            derivationMarkdown: '独立盲审推导：根据协议规范与计算验证，正确答案应为选项 B。',
            confidence: 'high',
          });
        } else if (isBlindScoreReview) {
          // Independent blind score review: awards 8.5 / 10 regardless of prior lower score
          content = JSON.stringify({
            earnedScore: 8.5,
            isCorrect: true,
            rubricBreakdown: [
              { point: '核心原理解释', earned: 4.5, max: 5, comment: '语义表达准确，覆盖核心机制' },
              { point: '关键步骤与结论', earned: 4, max: 5, comment: '推导完整，轻微细节可优化' },
            ],
            feedbackMarkdown: '独立盲审认为学生核心要点表达充分，建议得分 8.5/10。',
          });
        } else if (isStage1Handwriting) {
          content = JSON.stringify({
            legibility: 'clear',
            isBlank: false,
            pages: [
              { pageNo: 1, contentType: 'math', transcribedMarkdown: '第1页推导步骤完整', illegibleSpans: [] },
              { pageNo: 2, contentType: 'math', transcribedMarkdown: '第2页最终结论正确', illegibleSpans: [] },
            ],
            combinedTranscriptMarkdown: '第1页推导步骤完整\n第2页最终结论正确',
            unreadableRatio: 0,
            warnings: [],
          });
        } else if (isSinglePassHandwriting) {
          const hasConflict = promptText.includes('矛盾答案');
          content = JSON.stringify({
            legibility: 'clear',
            isBlank: false,
            unreadable: false,
            needsTwoStage: false,
            textHandwritingConflict: hasConflict,
            combinedTranscriptMarkdown: '手写步骤：TCP 通过三次握手建立连接并提供可靠字节流传输。',
            warnings: [],
            earnedScore: 9,
            isCorrect: true,
            rubricBreakdown: [
              { point: '面向连接', earned: 4.5, max: 5, comment: '手写准确说明三次握手' },
              { point: '可靠传输', earned: 4.5, max: 5, comment: '手写明确可靠字节流' },
            ],
            deductionReasons: [],
            feedbackMarkdown: '单次多模态识图评分：手写清晰完整，得 9/10 分。',
          });
        } else {
          // Text subjective / calculation step grading — inspect ONLY 【学生作答】 slice!
          const stuIdx = promptText.lastIndexOf('【学生作答】');
          const stuSlice = stuIdx >= 0 ? promptText.slice(stuIdx) : promptText;
          const maxMatch = promptText.match(/满分\s*(\d+(?:\.\d+)?)\s*分/);
          const promptMax = maxMatch ? Number(maxMatch[1]) : 10;
          const half = Math.round((promptMax / 2) * 10) / 10;

          const isNegationReversed = stuSlice.includes('不可靠') && stuSlice.includes('无连接');
          const isWrongResultWithSteps = stuSlice.includes('最后错算成 999');
          const isParaphraseCorrect = stuSlice.includes('TCP建立连接后提供可靠数据传输');
          const isPartialText = stuSlice.includes('仅答出面向连接');

          if (isNegationReversed) {
            content = JSON.stringify({
              earnedScore: 0,
              isCorrect: false,
              needsDeepReview: false,
              rubricBreakdown: [
                { point: '面向连接特性', earned: 0, max: half, comment: '学生写“无连接”，与标准概念完全相反' },
                { point: '可靠传输特性', earned: 0, max: promptMax - half, comment: '学生写“不可靠”，否定词反转错误' },
              ],
              feedbackMarkdown: '逻辑完全相反：TCP 是面向连接且可靠的传输协议，不能给分。',
            });
          } else if (isWrongResultWithSteps) {
            content = JSON.stringify({
              earnedScore: 6,
              isCorrect: false,
              needsDeepReview: false,
              rubricBreakdown: [
                { point: '公式与代入步骤', earned: 6, max: 6, comment: '发送时延与传播时延公式列写正确，给足过程分' },
                { point: '最终数值计算', earned: 0, max: 4, comment: '最后算术求和错误（999 ≠ 15ms）' },
              ],
              feedbackMarkdown: '过程分已给足 6/6，仅最终结果算错扣 4 分。',
            });
          } else if (isPartialText) {
            content = JSON.stringify({
              earnedScore: half,
              isCorrect: false,
              needsDeepReview: false,
              rubricBreakdown: [
                { point: '面向连接特性', earned: half, max: half, comment: '文字部分正确答出面向连接' },
                { point: '可靠传输特性', earned: 0, max: promptMax - half, comment: '文字部分遗漏可靠传输说明' },
              ],
              feedbackMarkdown: `文字仅覆盖前半采分点，得 ${half}/${promptMax} 分。`,
            });
          } else if (isParaphraseCorrect) {
            content = JSON.stringify({
              earnedScore: promptMax,
              isCorrect: true,
              needsDeepReview: false,
              rubricBreakdown: [
                { point: '面向连接特性', earned: half, max: half, comment: '“建立连接后”与面向连接语义完全等价' },
                { point: '可靠传输特性', earned: promptMax - half, max: promptMax - half, comment: '“提供可靠数据传输”语义一致' },
              ],
              feedbackMarkdown: `语义完全等价，覆盖全部采分点，得满分 ${promptMax}/${promptMax} 分。`,
            });
          } else {
            const score = Math.round(promptMax * 0.8 * 2) / 2;
            content = JSON.stringify({
              earnedScore: score,
              isCorrect: true,
              needsDeepReview: false,
              rubricBreakdown: [
                { point: '核心要点', earned: score, max: promptMax, comment: '语义基本准确' },
              ],
              feedbackMarkdown: `回答覆盖核心要点，得 ${score}/${promptMax} 分。`,
            });
          }
        }

        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        if (isGemini) {
          res.end(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: content }] } }],
              usageMetadata: {
                promptTokenCount: 240,
                candidatesTokenCount: 110,
                thoughtsTokenCount: 40,
                totalTokenCount: 390,
              },
            })
          );
        } else {
          res.end(
            JSON.stringify({
              choices: [{ message: { content } }],
              usage: { prompt_tokens: 180, completion_tokens: 90, total_tokens: 270 },
            })
          );
        }
      }, delay);
    });
  });

  await new Promise<void>((resolve) => {
    mockAiServer.listen(0, '127.0.0.1', () => {
      const addr = mockAiServer.address() as { port: number };
      mockAiBaseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const app = express();
  app.use(express.json({ limit: '15mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/courses', coursesRoutes);
  app.use('/api/questions', questionsRoutes);
  app.use('/api/exams', examRoutes);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : 'Internal Error' });
  });

  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  // Configure DeepSeek (text fast) + Gemini (vision + independent verifier) pointing to local mock server
  updateAdminProviderConfig('deepseek', {
    enabled: true,
    apiBaseUrl: `${mockAiBaseUrl}/v1`,
    apiKey: 'sk-mock-ds',
    defaultModel: 'deepseek-chat',
    availableModels: ['deepseek-chat', 'deepseek-reasoner'],
    supportsVision: false,
    supportsTools: true,
  });
  updateAdminProviderConfig('gemini', {
    enabled: true,
    apiBaseUrl: `${mockAiBaseUrl}/v1beta`,
    apiKey: 'gm-mock-key',
    defaultModel: 'gemini-3-flash',
    availableModels: ['gemini-3-flash', 'gemini-3-pro'],
    supportsVision: true,
    supportsTools: true,
  });
  recordVisionCapabilityResult('gemini', 'gemini-3-flash', 'verified', 'mock verified');
  updateAiRoutingConfig({
    defaultTextProvider: 'deepseek',
    defaultTextModel: 'deepseek-chat',
    defaultGradingProvider: 'deepseek',
    defaultGradingModel: 'deepseek-chat',
    defaultVisionProvider: 'gemini',
    defaultVisionModel: 'gemini-3-flash',
    defaultHandwritingGradeProvider: 'gemini',
    defaultHandwritingGradeModel: 'gemini-3-flash',
    handwritingThinkingMode: 'auto',
  });

  // Create isolated test users (Student A & Student B) via admin API and seed course
  const adminLogin = await apiReq('POST', '/api/auth/login', {
    body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
  });
  assert.equal(adminLogin.status, 200);
  const adminToken = String(adminLogin.json.token);

  const crA = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'perf_stu_a', password: 'Pass1234!', displayName: '压测同学A', role: 'student' },
  });
  const crB = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'perf_stu_b', password: 'Pass1234!', displayName: '压测同学B', role: 'student' },
  });
  assert.equal(crA.status, 201);
  assert.equal(crB.status, 201);
  stuAId = String(crA.json.id);
  stuBId = String(crB.json.id);

  const now = nowIso();
  courseId = 'course-perf-cn';

  db.prepare(
    `INSERT INTO courses (id, name, description, exam_date, target_score, exam_blueprint, visibility, created_at, updated_at)
     VALUES (?, '计算机网络期末压测', '分级判卷与性能验收课程', '2027-01-20', 85, '{}', 'public', ?, ?)`
  ).run(courseId, now, now);

  db.prepare(
    `INSERT INTO knowledge_points (id, course_id, name, importance, created_at)
     VALUES ('kp_tcp', ?, 'TCP可靠传输', 'high', ?)`
  ).run(courseId, now);

  // Login both students
  const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'perf_stu_a', password: 'Pass1234!' } });
  const loginB = await apiReq('POST', '/api/auth/login', { body: { username: 'perf_stu_b', password: 'Pass1234!' } });
  stuAToken = String(loginA.json.token);
  stuBToken = String(loginB.json.token);

  // Seed 50 public objective questions + 10 short-answer + 1 invalid-answer objective + 1 complex proof + 1 process-required calc
  const insertQ = db.prepare(`
    INSERT INTO questions (id, course_id, source, type, stem, options_json, answer, explanation, rubric_json, knowledge_points_json, difficulty, visibility, quality_status, created_at)
    VALUES (?, ?, 'bank', ?, ?, ?, ?, ?, ?, ?, 'medium', 'public', 'verified', ?)
  `);

  for (let i = 1; i <= 50; i++) {
    const type = i <= 30 ? 'single_choice' : i <= 40 ? 'multiple_choice' : 'true_false';
    const ans = type === 'single_choice' ? 'A' : type === 'multiple_choice' ? 'AC' : '正确';
    const opts = type === 'true_false' ? '["正确","错误"]' : '["A. 选项A","B. 选项B","C. 选项C","D. 选项D"]';
    insertQ.run(
      `q_obj_${i}`,
      courseId,
      type,
      `第${i}道客观题：测试计算机网络基础概念${i === 1 ? '（故意错标标准答案测试）' : ''}`,
      opts,
      ans,
      `第${i}题解析`,
      '[]',
      '["TCP可靠传输"]',
      now
    );
  }

  // Objective question with missing/invalid standard answer
  insertQ.run(
    'q_obj_invalid_std',
    courseId,
    'single_choice',
    '标准答案缺失的异常单选题',
    '["A. 选项A","B. 选项B","C. 选项C","D. 选项D"]',
    '',
    '待核验',
    '[]',
    '["TCP可靠传输"]',
    now
  );

  for (let i = 1; i <= 10; i++) {
    insertQ.run(
      `q_sa_${i}`,
      courseId,
      'short_answer',
      `第${i}道简答题：简述 TCP 传输协议的核心服务特点。`,
      '[]',
      'TCP提供可靠的面向连接的传输服务',
      'TCP通过三次握手建立连接，通过确认重传提供可靠交付。',
      '["说明面向连接（5分）","说明可靠传输（5分）"]',
      '["TCP可靠传输"]',
      now
    );
  }

  insertQ.run(
    'q_calc_process',
    courseId,
    'calculation',
    '某链路发送时延 5ms，传播时延 10ms，请写出计算过程并求总时延。',
    '[]',
    '15 ms',
    '总时延 = 发送时延 + 传播时延 = 5ms + 10ms = 15ms',
    '["写出总时延公式并代入数据（6分）","算出正确结果 15ms（4分）"]',
    '["TCP可靠传输"]',
    now
  );

  insertQ.run(
    'q_proof_complex',
    courseId,
    'proof',
    '请证明在滑动窗口协议中当发送窗口大于 2^(n-1) 时会出现新旧帧序号混淆。',
    '[]',
    '证明见解析',
    '利用模 2^n 序号空间重叠证明。',
    '["构造反例序列（5分）","完成数学归纳或模运算推导（5分）"]',
    '["TCP可靠传输"]',
    now
  );
});

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await new Promise<void>((resolve) => mockAiServer?.close(() => resolve()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createExamWithItems(params: {
  examId: string;
  userId: string;
  title: string;
  items: Array<{ id: string; questionId: string; maxScore: number; userAnswer?: string; userImageData?: string }>;
}) {
  const now = nowIso();
  const totalScore = params.items.reduce((s, it) => s + it.maxScore, 0);
  db.prepare(
    `INSERT INTO exams (id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score, status, ai_summary_markdown, started_at, draft_version)
     VALUES (?, ?, ?, ?, 'mock_exam', '{}', 60, ?, NULL, 'in_progress', '', ?, 0)`
  ).run(params.examId, params.userId, courseId, params.title, totalScore, now);

  const insItem = db.prepare(
    `INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, user_answer, user_image_data, is_correct, earned_score, ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown, flagged, mastered_mistake, grading_status, grading_error)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, '', '[]', '', 0, 0, 'not_graded', '')`
  );
  params.items.forEach((it, idx) => {
    insItem.run(it.id, params.examId, it.questionId, idx, it.maxScore, it.userAnswer ?? '', it.userImageData ?? '');
  });
}

describe('ExamCraft Tiered Grading, Concurrent Pipeline & Blind Appeal Acceptance Suite', () => {
  test('[Case 1] 50-question pure objective exam: 100% local grading, 0 AI grading calls, instant completion, invalid standard answer -> pending_grade', async () => {
    aiCalls.length = 0;
    const examId = 'exam_50_obj';
    const items = Array.from({ length: 50 }, (_, idx) => {
      const n = idx + 1;
      const ans = n <= 30 ? 'a' : n <= 40 ? 'c a' : '对'; // test normalization (lowercase, reversed order, synonym)
      return { id: `it_obj_${n}`, questionId: `q_obj_${n}`, maxScore: 2, userAnswer: ans };
    });
    createExamWithItems({ examId, userId: stuAId, title: '50题纯客观压测卷', items });

    const t0 = Date.now();
    const res = await apiReq('POST', `/api/exams/${examId}/submit`, {
      token: stuAToken,
      body: { draftVersion: 0, items: items.map((it) => ({ id: it.id, userAnswer: it.userAnswer })) },
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(res.status, 200);
    assert.equal(res.json.status, 'graded');
    assert.equal(res.json.earnedScore, 100, 'Normalized lowercase/reversed-multi/synonym objective answers must earn full 100/100');
    assert.ok(elapsedMs < 350, `Expected instant local submit (<350ms), took ${elapsedMs}ms`);

    // Verify ZERO AI calls were made for item grading (only async summary might fire afterwards)
    const gradingAiCalls = aiCalls.filter((c) => !c.promptText.includes('考后诊断与提分处方'));
    assert.equal(gradingAiCalls.length, 0, 'Objective questions MUST NEVER invoke AI for grading!');

    // Wait for decoupled background summary to finish cleanly
    const settled = await waitForExamStatus(examId, stuAToken, (s) => s.summaryStatus === 'completed');
    assert.ok(String(settled.aiSummaryMarkdown).includes('考后诊断与提分处方'));

    // Missing/invalid standard answer on objective question -> pending_grade (NEVER silent 0!)
    const invRes = await apiReq('POST', '/api/questions/q_obj_invalid_std/grade', {
      token: stuAToken,
      body: { userAnswer: 'A', maxScore: 2 },
    });
    assert.equal(invRes.status, 200);
    assert.equal(invRes.json.gradingStatus, 'pending_grade');
    assert.equal(invRes.json.earnedScore, null, 'Missing standard answer must NEVER be graded 0');
  });

  test('[Case 2] 40 objective + 10 short-answer exam: immediate non-blocking submit, concurrent text pool speedup, SSE progress & decoupled summary', async () => {
    aiCalls.length = 0;
    maxConcurrentDeepseek = 0;
    summaryDelayMs = 450; // Deliberately slow diagnostic summary to verify decoupling!
    deepseekDelayMs = 150;

    const examId = 'exam_40obj_10sa';
    const items = [
      ...Array.from({ length: 40 }, (_, i) => ({
        id: `it_m_obj_${i + 1}`,
        questionId: `q_obj_${i + 1}`,
        maxScore: 1,
        userAnswer: i < 30 ? 'A' : 'AC',
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `it_m_sa_${i + 1}`,
        questionId: `q_sa_${i + 1}`,
        maxScore: 6,
        userAnswer: `第${i + 1}题作答：TCP建立连接后提供可靠数据传输服务。`,
      })),
    ];
    createExamWithItems({ examId, userId: stuAId, title: '40客观+10简答并发压测卷', items });

    const submitStart = Date.now();
    const subRes = await apiReq('POST', `/api/exams/${examId}/submit`, {
      token: stuAToken,
      body: { draftVersion: 0, items: items.map((it) => ({ id: it.id, userAnswer: it.userAnswer })) },
    });
    const submitHttpMs = Date.now() - submitStart;

    // 1. HTTP submit returns IMMEDIATELY with status='submitted' and all 40 objective items ALREADY graded in Phase 1!
    assert.equal(subRes.status, 200);
    assert.equal(subRes.json.async, true);
    assert.equal(subRes.json.status, 'submitted');
    assert.ok(submitHttpMs < 300, `Async submit must return immediately (<300ms), took ${submitHttpMs}ms`);
    assert.equal(subRes.json.gradingProgress.stages.objective.completed, 40);
    assert.equal(subRes.json.gradingProgress.stages.shortAnswer.total, 10);

    // 2. Connect to real SSE stream while grading runs
    const sseEvents: Array<Record<string, any>> = [];
    const sseRes = await fetch(`${baseUrl}/api/exams/${examId}/grading-stream`, {
      headers: { Authorization: `Bearer ${stuAToken}` },
    });
    assert.equal(sseRes.status, 200);
    assert.ok(String(sseRes.headers.get('content-type')).includes('text/event-stream'));
    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let scoreVisibleAt = 0;
    let summaryDoneAt = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop() || '';
      for (const chunk of parts) {
        const line = chunk.trim();
        if (line.startsWith('data: ')) {
          const parsed = JSON.parse(line.slice(6));
          sseEvents.push(parsed);
          if (!scoreVisibleAt && parsed.status === 'graded') scoreVisibleAt = Date.now();
          if (!summaryDoneAt && parsed.summaryStatus === 'completed') summaryDoneAt = Date.now();
        }
      }
    }

    const scoreWaitMs = scoreVisibleAt - submitStart;
    const baselineSerialMs = 10 * deepseekDelayMs + summaryDelayMs; // ~1950ms serial
    assert.ok(sseEvents.length >= 2, 'SSE must emit progressive real updates');
    assert.ok(maxConcurrentDeepseek >= 3, `Text concurrency pool must run >=3 in parallel, got ${maxConcurrentDeepseek}`);
    assert.ok(
      scoreWaitMs < baselineSerialMs * 0.65,
      `Concurrent grading + decoupled summary (${scoreWaitMs}ms) must beat serial baseline (${baselineSerialMs}ms) significantly`
    );
    assert.ok(summaryDoneAt >= scoreVisibleAt + 200, 'Score must become visible BEFORE slow diagnostic summary completes');

    // Verify summary failure NEVER impacts finalized score
    summaryShouldFail = true;
    const retryFail = await apiReq('POST', `/api/exams/${examId}/retry-summary`, { token: stuAToken });
    assert.equal(retryFail.status, 200);
    assert.equal(retryFail.json.summaryStatus, 'failed');
    assert.equal(retryFail.json.earnedScore, 100, 'Summary failure must NEVER alter finalized exam score');
    summaryShouldFail = false;
    summaryDelayMs = 100;
  });

  test('[Case 3, 8, 9] 10 diverse calculation formats + safe math parser + right-result-no-steps + wrong-result-partial-steps', async () => {
    // Verify safe expression evaluator works without eval
    assert.equal(evaluateSafeMathExpression('2^10'), 1024);
    assert.ok(Math.abs((evaluateSafeMathExpression('\\frac{3}{4} + 25%') || 0) - 1) < 1e-6);
    assert.equal(evaluateSafeMathExpression('process.exit(1)'), null, 'Unsafe JS code must return null cleanly');

    const makeCalcQ = (stem: string, answer: string, rubric: string[] = []): any => ({
      id: 'q_calc_unit',
      courseId,
      type: 'calculation',
      stem,
      options: [],
      answer,
      explanation: '',
      rubric,
      knowledgePoints: [],
      subQuestions: [],
      media: [],
      structuredTables: [],
      difficulty: 'medium',
    });

    const cases: Array<{ name: string; stem: string; std: string; stu: string; expectMatch: boolean }> = [
      { name: '整数与小数等价', stem: '求数值', std: '12', stu: '12.0', expectMatch: true },
      { name: '分数与小数等价', stem: '求概率', std: '3/4', stu: '0.75', expectMatch: true },
      { name: '百分比与小数等价', stem: '求信道利用率', std: '25%', stu: '0.25', expectMatch: true },
      { name: '科学计数法', stem: '求时延', std: '1.2×10^-3 s', stu: '1.2e-3 s', expectMatch: true },
      { name: '时间单位换算 ms <-> s', stem: '求传输时间', std: '1 s', stu: '1000 ms', expectMatch: true },
      { name: '字节与比特换算', stem: '求帧长度', std: '1 KB', stu: '1024 B', expectMatch: true },
      { name: '十六进制与十进制', stem: '求值', std: '0x1F', stu: '31', expectMatch: true },
      { name: 'IPv4/CIDR', stem: '求网络号', std: '192.168.1.0/24', stu: '192.168.1.0/24', expectMatch: true },
      { name: 'CRC余数保留前导0', stem: '求CRC余数', std: '0101', stu: '0101', expectMatch: true },
      { name: 'TCP seq与ack标注值', stem: '求TCP序号和确认号', std: 'seq=101, ack=201', stu: '确认号=201，序号=101', expectMatch: true },
      { name: '多问顺序结果', stem: '求两问结果', std: '(1) 10ms (2) 20Mbps', stu: '(1) 0.01s (2) 20000kbps', expectMatch: true },
      { name: '错误单位拒绝', stem: '求时延', std: '10 ms', stu: '10 s', expectMatch: false },
      { name: '正负号相反拒绝', stem: '求增益', std: '-5', stu: '5', expectMatch: false },
      { name: '中间数巧合但终值错误必须拒绝', stem: '求总和', std: '16', stu: '第一步=16\n最终结果：32', expectMatch: false },
    ];

    for (const c of cases) {
      const dec = evaluateCalculationLocally({
        question: makeCalcQ(c.stem, c.std),
        userAnswer: c.stu,
        hasFormalHandwriting: false,
        maxScore: 10,
      });
      assert.equal(dec.resultMatched, c.expectMatch, `Calculation case failed: ${c.name} (${dec.reason})`);
      if (c.expectMatch) {
        assert.equal(dec.decision, 'resolved', `Final-answer-only match should resolve locally: ${c.name}`);
        assert.equal(dec.earnedScore, 10);
      }
    }

    // [Case 8] Process-required calculation: student wrote ONLY bare final number "15ms" (NO steps) -> MUST NOT get full 10/10!
    aiCalls.length = 0;
    const noStepsRes = await apiReq('POST', '/api/questions/q_calc_process/grade', {
      token: stuAToken,
      body: { userAnswer: '15 ms', maxScore: 10 },
    });
    assert.equal(noStepsRes.status, 200);
    assert.equal(noStepsRes.json.gradingTier, 'local_calculation');
    assert.equal(noStepsRes.json.earnedScore, 3, 'Bare result on process-required calculation gets result portion (3/10), NEVER full 10!');
    assert.equal(aiCalls.length, 0, 'Bare result deduction should resolve locally with 0 AI calls');

    // [Case 9] Wrong final result WITH valid calculation steps -> routes to AI for fair partial process credit (6/10)!
    aiCalls.length = 0;
    const partialStepsRes = await apiReq('POST', '/api/questions/q_calc_process/grade', {
      token: stuAToken,
      body: { userAnswer: '解：总时延 = 发送时延 + 传播时延 = 5ms + 10ms，最后错算成 999ms', maxScore: 10 },
    });
    assert.equal(partialStepsRes.status, 200);
    assert.equal(partialStepsRes.json.earnedScore, 6, 'Wrong final result with correct steps must earn partial process credit');
    assert.equal(aiCalls.length, 1);
  });

  test('[Case 4, 5] Text-first skips unnecessary vision; partial text+handwriting supplements vision; 1-page uses single-pass & 2-page proof uses 2-stage', async () => {
    // 4a. Text already satisfies full answer + handwriting photo attached -> skips vision completely!
    aiCalls.length = 0;
    const textFullRes = await apiReq('POST', '/api/questions/q_sa_1/grade', {
      token: stuAToken,
      body: {
        userAnswer: 'TCP提供可靠的面向连接的传输服务',
        userImageData: SAMPLE_IMG_1,
        maxScore: 10,
      },
    });
    assert.equal(textFullRes.status, 200);
    assert.equal(textFullRes.json.earnedScore, 10);
    assert.equal(textFullRes.json.gradingTier, 'local_exact_text');
    assert.equal(aiCalls.length, 0, 'When text already fully satisfies criteria, BOTH text AI and vision MUST be skipped!');

    // 4b. Partial text + formal handwriting -> text evaluates first (5/10), then supplements with single-pass vision (9/10) + detects conflict!
    aiCalls.length = 0;
    const supplementRes = await apiReq('POST', '/api/questions/q_sa_1/grade', {
      token: stuAToken,
      body: {
        userAnswer: '仅答出面向连接（含矛盾答案）',
        userImageData: SAMPLE_IMG_1,
        maxScore: 10,
      },
    });
    assert.equal(supplementRes.status, 200);
    assert.equal(supplementRes.json.gradingTier, 'text_plus_vision');
    assert.equal(supplementRes.json.earnedScore, 9);
    assert.equal(supplementRes.json.gradingBasis.textHandwritingConflict, true);
    assert.equal(aiCalls.filter((c) => c.route === 'gemini').length, 1, 'Supplemental single-page handwriting uses 1 vision call');

    // 4c. Pure 1-page clear handwriting on short answer -> fast single-pass vision (1 Gemini call, NOT 2!)
    aiCalls.length = 0;
    const singlePassRes = await apiReq('POST', '/api/questions/q_sa_2/grade', {
      token: stuAToken,
      body: { userAnswer: '', userImageData: SAMPLE_IMG_1, maxScore: 10 },
    });
    assert.equal(singlePassRes.status, 200);
    assert.equal(singlePassRes.json.gradingTier, 'vision_single_pass');
    assert.equal(aiCalls.filter((c) => c.route === 'gemini').length, 1, 'Single-page short answer must use 1 single-pass vision call');

    // [Case 5] 2-page complex proof handwriting -> adaptive router escalates to full 2-stage vision (2 Gemini calls)!
    aiCalls.length = 0;
    const twoStageRes = await apiReq('POST', '/api/questions/q_proof_complex/grade', {
      token: stuAToken,
      body: { userAnswer: '', userImageData: JSON.stringify([SAMPLE_IMG_1, SAMPLE_IMG_2]), maxScore: 10 },
    });
    assert.equal(twoStageRes.status, 200);
    assert.equal(twoStageRes.json.gradingTier, 'vision_two_stage');
    assert.equal(aiCalls.filter((c) => c.route === 'gemini').length, 2, '2-page complex proof must use 2-stage vision pipeline');
  });

  test('[Case 6, 7] Short-answer semantic paraphrase gets full marks; same-keywords opposite-meaning is penalized (NEVER auto-full-score)', async () => {
    // Verify polarity guard directly
    assert.equal(
      hasPolarityOrNumericConflict('TCP提供不可靠的无连接传输服务', 'TCP提供可靠的面向连接的传输服务'),
      true,
      'Polarity guard must catch opposite terms & negations'
    );

    // [Case 6] Paraphrased correct meaning -> full 10/10 via Tier 2 lightweight semantic
    const paraRes = await apiReq('POST', '/api/questions/q_sa_3/grade', {
      token: stuAToken,
      body: { userAnswer: 'TCP建立连接后提供可靠数据传输', maxScore: 10 },
    });
    assert.equal(paraRes.status, 200);
    assert.equal(paraRes.json.gradingTier, 'light_semantic');
    assert.equal(paraRes.json.earnedScore, 10);
    assert.equal(paraRes.json.isCorrect, true);

    // [Case 7] Same keywords but logically reversed ("不可靠的无连接") -> 0/10!
    const revRes = await apiReq('POST', '/api/questions/q_sa_3/grade', {
      token: stuAToken,
      body: { userAnswer: 'TCP提供不可靠的无连接传输服务', maxScore: 10 },
    });
    assert.equal(revRes.status, 200);
    assert.equal(revRes.json.earnedScore, 0, 'Same keywords with reversed negation MUST be penalized');
    assert.equal(revRes.json.isCorrect, false);
  });

  test('[Case 10] Multi-student concurrent submit: fair round-robin scheduling + strict per-user isolation on status/stream', async () => {
    deepseekDelayMs = 120;
    const examAId = 'exam_fair_a';
    const examBId = 'exam_fair_b';

    const itemsA = Array.from({ length: 8 }, (_, i) => ({
      id: `it_fa_${i + 1}`,
      questionId: `q_sa_${i + 1}`,
      maxScore: 10,
      userAnswer: `同学A的作答：TCP建立连接后提供可靠数据传输(${i})`,
    }));
    const itemsB = Array.from({ length: 2 }, (_, i) => ({
      id: `it_fb_${i + 1}`,
      questionId: `q_sa_${i + 1}`,
      maxScore: 10,
      userAnswer: `同学B的作答：TCP建立连接后提供可靠数据传输(${i})`,
    }));

    createExamWithItems({ examId: examAId, userId: stuAId, title: '同学A并发卷', items: itemsA });
    createExamWithItems({ examId: examBId, userId: stuBId, title: '同学B并发卷', items: itemsB });

    const [subA, subB] = await Promise.all([
      apiReq('POST', `/api/exams/${examAId}/submit`, {
        token: stuAToken,
        body: { draftVersion: 0, items: itemsA.map((x) => ({ id: x.id, userAnswer: x.userAnswer })) },
      }),
      apiReq('POST', `/api/exams/${examBId}/submit`, {
        token: stuBToken,
        body: { draftVersion: 0, items: itemsB.map((x) => ({ id: x.id, userAnswer: x.userAnswer })) },
      }),
    ]);

    assert.equal(subA.status, 200);
    assert.equal(subB.status, 200);

    // Cross-user isolation check: Student B MUST NOT access Student A's grading-status or grading-stream!
    const crossStatus = await apiReq('GET', `/api/exams/${examAId}/grading-status`, { token: stuBToken });
    assert.ok(crossStatus.status === 403 || crossStatus.status === 404, 'Student B must be denied Student A grading status');

    const [doneA, doneB] = await Promise.all([
      waitForExamStatus(examAId, stuAToken, (s) => s.status === 'graded'),
      waitForExamStatus(examBId, stuBToken, (s) => s.status === 'graded'),
    ]);
    assert.equal(doneA.earnedScore, 80);
    assert.equal(doneB.earnedScore, 20);
  });

  test('[Case 11] Simulated server restart during grading recovers only ungraded items without re-billing or duplicate attempts', async () => {
    aiCalls.length = 0;
    const examId = 'exam_restart_mid';
    const now = nowIso();
    createExamWithItems({
      examId,
      userId: stuAId,
      title: '中断重启恢复压测卷',
      items: [
        { id: 'it_rst_1', questionId: 'q_sa_1', maxScore: 10, userAnswer: 'TCP建立连接后提供可靠数据传输' },
        { id: 'it_rst_2', questionId: 'q_sa_2', maxScore: 10, userAnswer: 'TCP建立连接后提供可靠数据传输' },
      ],
    });
    // Simulate crash midway: exam is 'submitted', item 1 ALREADY graded, item 2 still 'not_graded'
    db.prepare(
      `UPDATE exams SET status = 'submitted', submitted_at = ?, grading_job_status = 'running', grading_heartbeat_at = NULL WHERE id = ?`
    ).run(now, examId);
    db.prepare(
      `UPDATE exam_items SET grading_status = 'graded', earned_score = 10, is_correct = 1, ai_feedback_markdown = '重启前已判分' WHERE id = 'it_rst_1'`
    ).run();
    db.prepare(
      `INSERT INTO question_attempts (id, user_id, course_id, question_id, exam_id, exam_item_id, source_mode, earned_score, max_score, is_correct, difficulty, grading_status, attempted_at, shanghai_date)
       VALUES ('att_rst_1', ?, ?, 'q_sa_1', ?, 'it_rst_1', 'mock_exam', 10, 10, 1, 'medium', 'graded', ?, '2027-01-02')`
    ).run(stuAId, courseId, examId, now);

    const rec = await recoverInterruptedExamGradingJobs({ forceOnStartup: true });
    assert.ok(rec.examIds.includes(examId));

    const detail = await apiReq('GET', `/api/exams/${examId}`, { token: stuAToken });
    assert.equal(detail.json.status, 'graded');
    assert.equal(detail.json.earnedScore, 20);

    // ONLY item 2 should have been graded by AI (item 1 skipped -> 0 duplicate billing!)
    const itemGradeCalls = aiCalls.filter((c) => !c.promptText.includes('考后诊断与提分处方'));
    assert.equal(itemGradeCalls.length, 1, 'Recovery MUST skip already-graded item 1 and only grade item 2');
    const attCount = (
      db.prepare('SELECT COUNT(*) AS c FROM question_attempts WHERE exam_id = ?').get(examId) as { c: number }
    ).c;
    assert.equal(attCount, 2, 'Exactly 2 attempts total (zero duplicates)');
  });

  test('[Case 12] Single-question independent blind AI appeal (both modes), anti-leakage prompt check, dedupe & transactional score revision sync', async () => {
    // Prepare a graded exam with 1 objective item (ref mislabeled A) and 1 subjective item (initial score 5/10)
    const examId = 'exam_appeal_case';
    createExamWithItems({
      examId,
      userId: stuAId,
      title: '盲审异议复核测试卷',
      items: [
        { id: 'it_ap_obj', questionId: 'q_obj_1', maxScore: 2, userAnswer: 'B' },
        { id: 'it_ap_sa', questionId: 'q_sa_1', maxScore: 10, userAnswer: '仅答出面向连接' },
      ],
    });
    const sub = await apiReq('POST', `/api/exams/${examId}/submit`, {
      token: stuAToken,
      body: {
        draftVersion: 0,
        waitForGrading: true,
        items: [
          { id: 'it_ap_obj', userAnswer: 'B' },
          { id: 'it_ap_sa', userAnswer: '仅答出面向连接' },
        ],
      },
    });
    assert.equal(sub.status, 200);
    assert.equal(sub.json.earnedScore, 5); // obj=0 (std A, stu B), sa=5

    // --- Mode 1: Blind Reference Answer Verification on q_obj_1 ---
    aiCalls.length = 0;
    const ap1 = await apiReq('POST', `/api/exams/${examId}/items/it_ap_obj/appeal`, {
      token: stuAToken,
      body: { appealType: 'verify_reference_answer' },
    });
    assert.equal(ap1.status, 200);
    assert.equal(ap1.json.verdict, 'discrepancy_found');
    assert.equal(ap1.json.independentAnswer, 'B');
    assert.ok(ap1.json.publicFeedbackId, 'Public question discrepancy must auto-file super-admin feedback proposal');

    // Verify blind prompt DID NOT leak standard answer or student answer!
    const blindRefCall = aiCalls.find((c) => c.promptText.includes('独立盲审专家'));
    assert.ok(blindRefCall, 'Blind verifier model must have been called');
    assert.equal(blindRefCall!.promptText.includes('【参考标准答案】'), false, 'Mode 1 blind prompt MUST hide standard answer section');
    assert.equal(blindRefCall!.promptText.includes('【学生作答】'), false, 'Mode 1 blind prompt MUST hide student answer section');
    assert.equal(blindRefCall!.promptText.includes('【学生文字作答】'), false, 'Mode 1 blind prompt MUST hide student text answer');
    // Public bank answer itself MUST remain untouched pending super-admin review!
    const q1Row = db.prepare('SELECT answer FROM questions WHERE id = ?').get('q_obj_1') as { answer: string };
    assert.equal(q1Row.answer, 'A', 'Student appeal must NEVER directly mutate public bank standard answer');

    // --- Mode 2: Blind Score Review on it_ap_sa ---
    aiCalls.length = 0;
    const ap2 = await apiReq('POST', `/api/exams/${examId}/items/it_ap_sa/appeal`, {
      token: stuAToken,
      body: { appealType: 'review_my_score' },
    });
    assert.equal(ap2.status, 200);
    assert.equal(ap2.json.verdict, 'score_up');
    assert.equal(ap2.json.originalScore, 5);
    assert.equal(ap2.json.suggestedScore, 8.5);
    assert.equal(ap2.json.verifierProvider, 'gemini', 'Should prefer independent alternate provider (Gemini vs prior DeepSeek)');

    // Verify blind prompt DID NOT leak prior score (5) or prior feedback ("文字仅覆盖前半采分点")!
    const blindScoreCall = aiCalls.find((c) => c.promptText.includes('独立盲审阅卷复核专家'));
    assert.ok(blindScoreCall);
    assert.equal(blindScoreCall!.promptText.includes('文字仅覆盖前半采分点'), false, 'Mode 2 blind prompt MUST hide prior feedback');
    assert.equal(blindScoreCall!.promptText.includes('5/10'), false, 'Mode 2 blind prompt MUST hide prior score');

    // Dedupe check: repeating identical appeal returns cached=true with 0 extra AI calls!
    const callsBeforeDedupe = aiCalls.length;
    const ap2Dup = await apiReq('POST', `/api/exams/${examId}/items/it_ap_sa/appeal`, {
      token: stuAToken,
      body: { appealType: 'review_my_score' },
    });
    assert.equal(ap2Dup.status, 200);
    assert.equal(ap2Dup.json.cached, true);
    assert.equal(aiCalls.length, callsBeforeDedupe, 'Duplicate appeal within 24h must NOT re-bill AI');

    // Cross-user isolation: Student B cannot apply Student A's appeal!
    const crossApply = await apiReq('POST', `/api/questions/grade-appeals/${ap2.json.id}/apply`, {
      token: stuBToken,
    });
    assert.equal(crossApply.status, 404);

    // Apply revision cleanly -> exam total updates 5 -> 8.5, original_earned_score stays 5, attempts stay deduplicated!
    const attBeforeApply = (
      db.prepare('SELECT COUNT(*) AS c FROM question_attempts WHERE exam_item_id = ?').get('it_ap_sa') as { c: number }
    ).c;
    const applyRes = await apiReq('POST', `/api/exams/${examId}/items/it_ap_sa/appeal/apply`, {
      token: stuAToken,
      body: { appealId: ap2.json.id },
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.appeal.appliedRevision, true);
    assert.equal(applyRes.json.examSummary.earnedScore, 8.5);

    const itemAfter = db
      .prepare('SELECT earned_score, original_earned_score, appeal_revision_count, grading_tier FROM exam_items WHERE id = ?')
      .get('it_ap_sa') as Record<string, any>;
    assert.equal(itemAfter.earned_score, 8.5);
    assert.equal(itemAfter.original_earned_score, 5, 'Original initial score must remain immutably archived');
    assert.equal(itemAfter.appeal_revision_count, 1);
    assert.equal(itemAfter.grading_tier, 'appeal_revised');

    const attAfterApply = (
      db.prepare('SELECT COUNT(*) AS c FROM question_attempts WHERE exam_item_id = ?').get('it_ap_sa') as { c: number }
    ).c;
    assert.equal(attAfterApply, attBeforeApply, 'Applying appeal revision must update attempt in-place without double counting');
  });
});
