import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import express from 'express';

import type { HandwritingPage } from '../../shared/contracts/index.ts';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-hw-aigrade-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminHwGrade123!';

const { db, nowIso } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const coursesRoutes = (await import('../routes/courses.ts')).default;
const questionsRoutes = (await import('../routes/questions.ts')).default;
const { handwritingRoutes } = await import('../modules/handwriting/index.ts');
const {
  updateAdminProviderConfig,
  updateAiRoutingConfig,
  getVerifiedVisionCapability,
  recordVisionCapabilityResult,
} = await import('../infrastructure/ai/providerConfig.ts');
const {
  inspectImageDataUrl,
  selectHandwritingThinkingProfile,
  resolveHandwritingVisionTarget,
} = await import('../modules/question/index.ts');
const { computeAnswerExportCropRect } = await import('../../src/features/handwriting/engine/geometry.ts');

// Build a real 320x240 PNG header (valid IHDR signature + dimensions) for inspection & multimodal transport tests
function makeSyntheticPngDataUrl(width: number, height: number): string {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 2;
  return `data:image/png;base64,${buf.toString('base64')}`;
}

const SAMPLE_PNG_1 = makeSyntheticPngDataUrl(1280, 720);
const SAMPLE_PNG_2 = makeSyntheticPngDataUrl(1400, 900);

let server: http.Server | undefined;
let mockGeminiServer: http.Server | undefined;
let mockDeepSeekServer: http.Server | undefined;
let baseUrl = '';
let mockGeminiUrl = '';
let mockDeepSeekUrl = '';

let adminToken = '';
let stuAToken = '';
let stuBToken = '';
let courseId = '';

// Capture outbound requests to verify real inlineData images + thinkingConfig!
const geminiRequests: Array<{ url: string; body: Record<string, any> }> = [];
const deepseekRequests: Array<{ url: string; body: Record<string, any> }> = [];
let geminiMode:
  | 'normal_2stage'
  | 'rubric_sum_mismatch'
  | 'blank_sheet'
  | 'illegible_sheet'
  | 'vision_400_unsupported'
  | 'stage1_500_fail' = 'normal_2stage';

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

before(async () => {
  // Mock Gemini API server
  mockGeminiServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, any>) : {};
      geminiRequests.push({ url: req.url || '', body });

      const userParts = (body.contents?.[0]?.parts || []) as Array<Record<string, any>>;
      const promptText = userParts.map((p) => String(p.text || '')).join('\n');
      const isStage1 = promptText.includes('高精度手写答卷视觉识别专家');
      const isSinglePass = promptText.includes('单次多模态阅卷专家');

      if (geminiMode === 'vision_400_unsupported') {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'Model does not support image_url / multimodal input' } }));
        return;
      }

      if (geminiMode === 'stage1_500_fail' && (isStage1 || isSinglePass)) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'Internal model failure' } }));
        return;
      }

      let payloadObj: Record<string, unknown>;
      if (isStage1 || (isSinglePass && (geminiMode === 'blank_sheet' || geminiMode === 'illegible_sheet'))) {
        if (geminiMode === 'blank_sheet') {
          payloadObj = {
            legibility: 'blank',
            isBlank: true,
            pages: [{ pageNo: 1, contentType: 'blank', transcribedMarkdown: '', illegibleSpans: [] }],
            combinedTranscriptMarkdown: '',
            unreadableRatio: 0,
            warnings: ['答题纸为空白'],
          };
        } else if (geminiMode === 'illegible_sheet') {
          payloadObj = {
            legibility: 'illegible',
            isBlank: false,
            pages: [
              {
                pageNo: 1,
                contentType: 'math',
                transcribedMarkdown: '[无法辨认]',
                illegibleSpans: ['第1行至第3行字迹大面积涂抹模糊'],
              },
            ],
            combinedTranscriptMarkdown: '[无法辨认]',
            unreadableRatio: 0.85,
            warnings: ['第1行至第3行字迹大面积涂抹模糊'],
          };
        } else {
          payloadObj = {
            legibility: 'clear',
            isBlank: false,
            pages: [
              {
                pageNo: 1,
                contentType: 'math',
                transcribedMarkdown: '解：由拉格朗日中值定理得 $f(b)-f(a)=f\'(\\xi)(b-a)$，代入得 $12$。',
                illegibleSpans: [],
              },
            ],
            combinedTranscriptMarkdown: '解：由拉格朗日中值定理得 $f(b)-f(a)=f\'(\\xi)(b-a)$，代入得 $12$。',
            unreadableRatio: 0,
            warnings: [],
          };
        }
      } else {
        // Stage 2 reasoning grading
        if (geminiMode === 'rubric_sum_mismatch') {
          // Intentionally mismatched earnedScore (6) vs rubric sum (4 + 3.5 = 7.5) to verify server reconciliation!
          payloadObj = {
            earnedScore: 6,
            isCorrect: false,
            rubricBreakdown: [
              { point: '公式与思路', earned: 4, max: 5, comment: '定理引用正确' },
              { point: '代入计算结果', earned: 3.5, max: 5, comment: '过程正确，末步有小误' },
            ],
            deductionReasons: [
              { point: '代入计算结果', errorType: 'calculation_error', deducted: 1.5, reason: '最终数值算术失误' },
            ],
            feedbackMarkdown: '公式推导正确，最终计算小有偏差。',
            knowledgeReviewMarkdown: '复习拉格朗日中值定理适用条件。',
          };
        } else {
          payloadObj = {
            earnedScore: 8.5,
            isCorrect: true,
            rubricBreakdown: [
              { point: '公式与思路', earned: 5, max: 5, comment: '定理引用准确完整' },
              { point: '代入计算结果', earned: 3.5, max: 5, comment: '步骤清晰，结果微小偏差' },
            ],
            deductionReasons: [
              { point: '代入计算结果', errorType: 'calculation_error', deducted: 1.5, reason: '最终数值误差' },
            ],
            feedbackMarkdown: '一阶段识别清晰，推导步骤严谨，仅最后一步数值误差扣 1.5 分。',
            knowledgeReviewMarkdown: '注意核对期末计算题末步数值。',
          };
        }
      }

      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          responseId: `resp_${Date.now()}`,
          modelVersion: 'gemini-4-neon',
          candidates: [{ content: { parts: [{ text: JSON.stringify(payloadObj) }] } }],
          usageMetadata: {
            promptTokenCount: isStage1 ? 420 : 680,
            candidatesTokenCount: isStage1 ? 140 : 210,
            thoughtsTokenCount: isStage1 ? 90 : 320,
            totalTokenCount: isStage1 ? 650 : 1210,
            promptTokensDetails: [
              { modality: 'TEXT', tokenCount: isStage1 ? 160 : 420 },
              { modality: 'IMAGE', tokenCount: 260 },
            ],
          },
        })
      );
    });
  });
  await new Promise<void>((resolve) => mockGeminiServer!.listen(0, '127.0.0.1', () => resolve()));
  mockGeminiUrl = `http://127.0.0.1:${(mockGeminiServer.address() as { port: number }).port}/v1beta`;

  // Mock DeepSeek server (should NOT receive handwriting images when Gemini is configured!)
  mockDeepSeekServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      deepseekRequests.push({ url: req.url || '', body: raw ? JSON.parse(raw) : {} });
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'unknown variant `image_url`, expected `text`' } }));
    });
  });
  await new Promise<void>((resolve) => mockDeepSeekServer!.listen(0, '127.0.0.1', () => resolve()));
  mockDeepSeekUrl = `http://127.0.0.1:${(mockDeepSeekServer.address() as { port: number }).port}/v1`;

  // Configure providers: DeepSeek defaults to deepseek-flash (text-only), Gemini defaults to gemini-4-neon (vision)
  updateAdminProviderConfig('deepseek', {
    enabled: true,
    apiBaseUrl: mockDeepSeekUrl,
    apiKey: 'mock-ds-key',
    defaultModel: 'deepseek-flash',
    supportsVision: true, // even if mistakenly toggled in DB, deepseek-flash must NOT beat Gemini!
  });
  updateAdminProviderConfig('gemini', {
    enabled: true,
    apiBaseUrl: mockGeminiUrl,
    apiKey: 'mock-gm-key',
    defaultModel: 'gemini-4-neon',
    supportsVision: true,
  });

  const app = express();
  app.use(express.json({ limit: '15mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/courses', coursesRoutes);
  app.use('/api/questions', questionsRoutes);
  app.use('/api/handwriting', handwritingRoutes);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : 'Internal Error' });
  });

  server = http.createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const adminLogin = await apiReq('POST', '/api/auth/login', {
    body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
  });
  assert.equal(adminLogin.status, 200);
  adminToken = adminLogin.json.token;

  for (const stu of [
    { username: 'hwg_stu_a', password: 'PasswordA123!', displayName: '手写评分学生A' },
    { username: 'hwg_stu_b', password: 'PasswordB123!', displayName: '手写评分学生B' },
  ]) {
    const cr = await apiReq('POST', '/api/auth/users', { token: adminToken, body: { ...stu, role: 'student' } });
    assert.equal(cr.status, 201);
  }

  stuAToken = (
    await apiReq('POST', '/api/auth/login', { body: { username: 'hwg_stu_a', password: 'PasswordA123!' } })
  ).json.token;
  stuBToken = (
    await apiReq('POST', '/api/auth/login', { body: { username: 'hwg_stu_b', password: 'PasswordB123!' } })
  ).json.token;

  const cRes = await apiReq('POST', '/api/courses', {
    token: adminToken,
    body: { name: '计算机网络与高等数学', visibility: 'public', targetScore: 90 },
  });
  assert.equal(cRes.status, 201);
  courseId = String(cRes.json.id);

  const now = nowIso();
  const seedQs = [
    {
      id: 'q_hwg_short',
      type: 'short_answer',
      stem: '简述操作系统的三大基本功能。',
      answer: '处理机管理、存储器管理、文件与设备管理。',
    },
    {
      id: 'q_hwg_complex',
      type: 'calculation',
      stem: '已知生成多项式 G(x)=x^4+x+1，发送数据 1011001，请手写完成 CRC 循环冗余校验计算过程。',
      answer: '余数 1010，发送帧 10110011010。',
    },
    {
      id: 'q_hwg_uml',
      type: 'modeling',
      stem: '请画出订单系统的 UML 类图，标明 Order 与 OrderItem 的组合关系及多重性。',
      answer: 'Order 实心菱形指向 OrderItem，多重性 1..*。',
    },
  ];
  for (const q of seedQs) {
    db.prepare(
      `INSERT INTO questions (id, course_id, type, stem, options_json, answer, explanation, difficulty, source, visibility, share_status, created_at)
       VALUES (?, ?, ?, ?, '[]', ?, '标准解析', 'medium', 'manual', 'public', 'approved', ?)`
    ).run(q.id, courseId, q.type, q.stem, q.answer, now);
  }
});

after(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await new Promise<void>((resolve) => (mockGeminiServer ? mockGeminiServer.close(() => resolve()) : resolve()));
  await new Promise<void>((resolve) => (mockDeepSeekServer ? mockDeepSeekServer.close(() => resolve()) : resolve()));
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('Handwriting AI Grading Pipeline, Vision Routing, Thinking & Traceability (Mock Suite)', () => {
  test('1. Vision routing prefers Gemini multimodal over deepseek-flash & selects adaptive Thinking levels', () => {
    const target = resolveHandwritingVisionTarget();
    assert.ok(target);
    assert.equal(target!.providerId, 'gemini');
    assert.equal(target!.modelName, 'gemini-4-neon');

    const shortProfile = selectHandwritingThinkingProfile(
      { type: 'short_answer', stem: '简述操作系统的三大基本功能。', knowledgePoints: ['操作系统'], rubric: [] },
      1
    );
    assert.equal(shortProfile.complexity, 'standard');
    assert.equal(shortProfile.stage2Thinking.mode, 'medium');

    const complexProfile = selectHandwritingThinkingProfile(
      { type: 'calculation', stem: '请完成 CRC 循环冗余校验计算', knowledgePoints: ['CRC'], rubric: [] },
      1
    );
    assert.equal(complexProfile.complexity, 'complex');
    assert.equal(complexProfile.stage2Thinking.mode, 'high');

    const umlProfile = selectHandwritingThinkingProfile(
      { type: 'modeling', stem: '绘制订单系统 UML 类图', knowledgePoints: ['UML'], rubric: [] },
      1
    );
    assert.equal(umlProfile.complexity, 'complex');
    assert.equal(umlProfile.stage1Thinking.mode, 'high');
    assert.equal(umlProfile.stage2Thinking.mode, 'high');
  });

  test('2. Real image inlineData + adaptive Thinking are sent in 2-stage pipeline; traces are persisted & isolated per user', async () => {
    geminiRequests.length = 0;
    deepseekRequests.length = 0;
    geminiMode = 'normal_2stage';

    const res = await apiReq('POST', '/api/questions/q_hwg_complex/grade', {
      token: stuAToken,
      body: {
        userAnswer: '',
        userImageData: JSON.stringify([SAMPLE_PNG_1, SAMPLE_PNG_2]),
        maxScore: 10,
        sourceMode: 'type_drill',
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.gradingStatus, 'graded');
    assert.equal(res.json.earnedScore, 8.5);
    assert.ok(res.json.recognizedAnswerMarkdown.includes('拉格朗日中值定理'));
    assert.equal(res.json.recognitionLegibility, 'clear');
    assert.equal(res.json.deductionReasons.length, 1);
    assert.equal(res.json.deductionReasons[0].errorType, 'calculation_error');
    assert.ok(res.json.gradingTraceId);

    // DeepSeek MUST have received ZERO handwriting image calls; Gemini MUST have received Stage 1 + Stage 2!
    assert.equal(deepseekRequests.length, 0);
    assert.equal(geminiRequests.length, 2);

    // Verify BOTH Stage 1 and Stage 2 actually sent BOTH inlineData images AND expected thinkingLevel!
    const s1Parts = geminiRequests[0].body.contents[0].parts as Array<Record<string, any>>;
    const s2Parts = geminiRequests[1].body.contents[0].parts as Array<Record<string, any>>;
    assert.equal(s1Parts.filter((p) => Boolean(p.inlineData)).length, 2, 'Stage 1 MUST send both page images');
    assert.equal(s2Parts.filter((p) => Boolean(p.inlineData)).length, 2, 'Stage 2 MUST send both page images');
    assert.equal(geminiRequests[0].body.generationConfig.thinkingConfig.thinkingLevel, 'MEDIUM');
    assert.equal(geminiRequests[1].body.generationConfig.thinkingConfig.thinkingLevel, 'HIGH');

    // Real vision capability is now marked verified!
    assert.equal(getVerifiedVisionCapability('gemini', 'gemini-4-neon').status, 'verified');

    // Traceability check: Student A sees full trace with real image resolutions, imageTokens, thinkingTokens & examItemId
    const traceA = await apiReq('GET', '/api/handwriting/grading-traces?questionId=q_hwg_complex', {
      token: stuAToken,
    });
    assert.equal(traceA.status, 200);
    assert.equal(traceA.json.traces.length, 1);
    const t = traceA.json.traces[0];
    assert.equal(t.provider, 'gemini');
    assert.equal(t.model, 'gemini-4-neon');
    assert.equal(t.imageCount, 2);
    assert.deepEqual(
      t.imageResolutions.map((r: any) => `${r.width}x${r.height}`),
      ['1280x720', '1400x900']
    );
    assert.equal(t.imageTokens, 520); // 260 + 260
    assert.equal(t.thinkingTokens, 410); // 90 + 320
    assert.equal(t.examItemId, res.json.examItemId);

    // Strict per-user isolation: Student B MUST see ZERO traces from Student A!
    const traceB = await apiReq('GET', '/api/handwriting/grading-traces', { token: stuBToken });
    assert.equal(traceB.status, 200);
    assert.equal(traceB.json.traces.length, 0);
  });

  test('3. Rubric scoring-point sum consistency guard reconciles mismatched final score automatically', async () => {
    geminiMode = 'rubric_sum_mismatch';
    const res = await apiReq('POST', '/api/questions/q_hwg_short/grade', {
      token: stuAToken,
      body: {
        userAnswer: '',
        userImageData: SAMPLE_PNG_1,
        maxScore: 10,
      },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.gradingStatus, 'graded');
    // Mock returned earnedScore=6 while rubricBreakdown summed to 4 + 3.5 = 7.5 -> reconciled to 7.5!
    assert.equal(res.json.earnedScore, 7.5);
  });

  test('4. Blank sheet gets deterministic 0 score; illegible sheet & vision failure enter pending_grade (NEVER 0 score!)', async () => {
    // 4a. Blank sheet -> 0 score cleanly
    geminiMode = 'blank_sheet';
    const blankRes = await apiReq('POST', '/api/questions/q_hwg_short/grade', {
      token: stuAToken,
      body: { userAnswer: '', userImageData: SAMPLE_PNG_1, maxScore: 10 },
    });
    assert.equal(blankRes.status, 200);
    assert.equal(blankRes.json.gradingStatus, 'graded');
    assert.equal(blankRes.json.earnedScore, 0);
    assert.equal(blankRes.json.recognitionLegibility, 'blank');

    // 4b. Illegible sheet -> pending_grade (earnedScore === null, NEVER 0!)
    geminiMode = 'illegible_sheet';
    const illegRes = await apiReq('POST', '/api/questions/q_hwg_short/grade', {
      token: stuAToken,
      body: { userAnswer: '', userImageData: SAMPLE_PNG_1, maxScore: 10 },
    });
    assert.equal(illegRes.status, 200);
    assert.equal(illegRes.json.gradingStatus, 'pending_grade');
    assert.equal(illegRes.json.earnedScore, null);
    assert.equal(illegRes.json.failureCategory, 'photo_unreadable');
    assert.equal(illegRes.json.recognitionLegibility, 'illegible');

    // 4c. Stage 1 upstream error -> pending_grade (NEVER 0!)
    geminiMode = 'stage1_500_fail';
    const failRes = await apiReq('POST', '/api/questions/q_hwg_short/grade', {
      token: stuAToken,
      body: { userAnswer: '', userImageData: SAMPLE_PNG_1, maxScore: 10 },
    });
    assert.equal(failRes.status, 200);
    assert.equal(failRes.json.gradingStatus, 'pending_grade');
    assert.equal(failRes.json.earnedScore, null);

    // 4d. Real vision-unsupported 400 error -> marks model unsupported in ai_vision_capabilities + enters pending_grade!
    geminiMode = 'vision_400_unsupported';
    const unsupRes = await apiReq('POST', '/api/questions/q_hwg_short/grade', {
      token: stuAToken,
      body: { userAnswer: '', userImageData: SAMPLE_PNG_1, maxScore: 10 },
    });
    assert.equal(unsupRes.status, 200);
    assert.equal(unsupRes.json.gradingStatus, 'pending_grade');
    assert.equal(unsupRes.json.earnedScore, null);
    assert.equal(unsupRes.json.visionUnsupported, true);
    assert.equal(getVerifiedVisionCapability('gemini', 'gemini-4-neon').status, 'unsupported');

    // Restore verified capability for any subsequent tests
    recordVisionCapabilityResult('gemini', 'gemini-4-neon', 'verified', 'restored');
    updateAiRoutingConfig({ defaultHandwritingGradeProvider: 'gemini', defaultHandwritingGradeModel: 'gemini-4-neon' });
  });

  test('5. Image dimension inspector & auto-crop safe padding preserve fine symbols, UML labels & background diagrams', () => {
    const meta = inspectImageDataUrl(SAMPLE_PNG_1);
    assert.equal(meta.width, 1280);
    assert.equal(meta.height, 720);
    assert.equal(meta.mimeType, 'image/png');

    // Small formula near top-left including tiny single-point decimal dot at (0.38, 0.19)
    const formulaPage: HandwritingPage = {
      id: 'pg_crop_1',
      order: 0,
      template: 'ruled',
      orientation: 'portrait',
      width: 1000,
      height: 1414,
      strokes: [
        {
          id: 'st_minus',
          tool: 'pen',
          color: '#0f172a',
          width: 2.2,
          opacity: 1,
          pressureEnabled: true,
          points: [
            [0.12, 0.15, 0.5],
            [0.15, 0.15, 0.5],
          ],
          bbox: [0.12, 0.15, 0.15, 0.15],
        },
        {
          id: 'st_dot',
          tool: 'pen',
          color: '#0f172a',
          width: 2.0,
          opacity: 1,
          pressureEnabled: false,
          points: [[0.38, 0.19, 0.5]],
          bbox: [0.38, 0.19, 0.38, 0.19],
        },
      ],
      shapes: [],
      texts: [],
      updatedAt: nowIso(),
    };
    const rect = computeAnswerExportCropRect(formulaPage);
    assert.equal(rect.cropped, true, 'Excess bottom/right blank area should be auto-cropped');
    assert.ok(rect.x <= 0.11 && rect.x + rect.width >= 0.42, 'Must keep generous horizontal safe padding around minus sign & dot');
    assert.ok(rect.y <= 0.14 && rect.y + rect.height >= 0.23, 'Must keep generous vertical safe padding');
    assert.ok(rect.height < 0.5, 'Should crop away unused bottom half of page');

    // Page with original question diagram background MUST NOT be cropped!
    const diagramPage: HandwritingPage = {
      ...formulaPage,
      backgroundImageUrl: '/api/media/question/bg_1',
    };
    const bgRect = computeAnswerExportCropRect(diagramPage);
    assert.equal(bgRect.cropped, false);
    assert.equal(bgRect.width, 1);
    assert.equal(bgRect.height, 1);
  });
});
