import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import express from 'express';

import {
  clientToNormalized,
  computeStrokeBBox,
  countNonBlankPages,
  decodeAnswerImagesPayload,
  encodeAnswerImagesPayload,
  hitTestShape,
  hitTestStroke,
  hitTestText,
  isPageNonBlank,
  isStrokeInsideLasso,
  pointInPolygon,
  scaleStrokeAround,
  translateStroke,
} from '../../src/features/handwriting/engine/geometry.ts';
import { PalmRejectionController } from '../../src/features/handwriting/engine/palmRejection.ts';
import { computeToolbarPopoverLayout } from '../../src/features/handwriting/engine/popoverPosition.ts';
import {
  eraseStrokesPartially,
  hitTestShapeByCapsule,
  hitTestStrokeByCapsule,
  splitStrokeByEraserCapsule,
} from '../../src/features/handwriting/engine/partialEraser.ts';
import { computeArcToolbarLayout, hitTestArcItems } from '../../src/features/handwriting/engine/arcLayout.ts';
import { StationaryLongPressController } from '../../src/features/handwriting/engine/longPressGesture.ts';
import {
  detectStylusHardwareSupport,
  isHardwareEraserPointer,
  isStylusSideButtonPointer,
} from '../../src/features/handwriting/engine/pencilBridge.ts';
import { computeResponsiveMetrics } from '../../src/shared/hooks/useResponsiveLayout.ts';
import type {
  HandwritingDocument,
  HandwritingPage,
  HandwritingShapeElement,
  HandwritingStroke,
  HandwritingTextElement,
} from '../../shared/contracts/index.ts';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-handwriting-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminHandwriting123!';

const { db, nowIso, uid } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const coursesRoutes = (await import('../routes/courses.ts')).default;
const { handwritingRoutes } = await import('../modules/handwriting/index.ts');
const { gradeSingleAnswer, parseUserAnswerImages } = await import('../modules/question/grading.service.ts');
const { serializeQuestion } = await import('../modules/question/question.repository.ts');
const { updateAdminProviderConfig } = await import('../infrastructure/ai/providerConfig.ts');

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_JPG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

let server: http.Server | undefined;
let mockAiServer: http.Server | undefined;
let baseUrl = '';
let mockAiUrl = '';
const mockAiState: { lastBody: Record<string, unknown> | null; mode: 'normal_grade' | 'unreadable' } = {
  lastBody: null,
  mode: 'normal_grade',
};

let adminToken = '';
let studentAToken = '';
let studentBToken = '';
let courseId = '';
let questionId = '';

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
    json = {};
  }
  return { status: res.status, json };
}

function makeSampleStroke(id = 'st_1'): HandwritingStroke {
  const points: Array<[number, number, number]> = [
    [0.1, 0.2, 0.5],
    [0.2, 0.25, 0.65],
    [0.3, 0.3, 0.7],
  ];
  return {
    id,
    tool: 'pen',
    color: '#0f172a',
    width: 2.5,
    opacity: 1,
    pressureEnabled: true,
    points,
    bbox: computeStrokeBBox(points),
  };
}

function makeSampleDoc(overrides?: Partial<HandwritingDocument>): HandwritingDocument {
  const page: HandwritingPage = {
    id: 'pg_1',
    order: 0,
    label: '第 1 页',
    template: 'ruled',
    orientation: 'portrait',
    width: 1000,
    height: 1414,
    backgroundMediaId: null,
    backgroundImageUrl: null,
    strokes: [makeSampleStroke()],
    shapes: [
      {
        id: 'sh_1',
        kind: 'uml_class',
        x1: 0.4,
        y1: 0.4,
        x2: 0.7,
        y2: 0.6,
        color: '#1d4ed8',
        strokeWidth: 2,
        label: 'Student',
      },
    ],
    texts: [
      {
        id: 'tx_1',
        x: 0.15,
        y: 0.75,
        text: '解：由子网掩码 /26 可得',
        color: '#0f172a',
        fontSize: 16,
      },
    ],
    updatedAt: nowIso(),
  };
  return {
    scopeKey: `ans:${courseId}:${questionId}:drill`,
    sheetKind: 'answer',
    courseId,
    questionId,
    examId: null,
    examItemId: null,
    version: 1,
    activePageId: 'pg_1',
    pages: [page],
    updatedAt: nowIso(),
    ...overrides,
  };
}

before(async () => {
  // 1. Mock OpenAI-compatible Vision AI Server
  mockAiServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      try {
        mockAiState.lastBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        mockAiState.lastBody = null;
      }
      const rawReqText = JSON.stringify(mockAiState.lastBody || {});
      const isStage1 = rawReqText.includes('高精度手写答卷视觉识别专家');
      const content =
        mockAiState.mode === 'unreadable'
          ? JSON.stringify({
              unreadable: true,
              unreadableReason: '图片过于模糊，手写公式无法辨认',
            })
          : isStage1
            ? JSON.stringify({
                legibility: 'clear',
                isBlank: false,
                pages: [{ pageNo: 1, contentType: 'math', transcribedMarkdown: '借用2位主机位，子网掩码 255.255.255.192', illegibleSpans: [] }],
                combinedTranscriptMarkdown: '借用2位主机位，子网掩码 255.255.255.192，4个可用子网',
                unreadableRatio: 0,
                warnings: [],
              })
            : JSON.stringify({
                isCorrect: true,
                earnedScore: 9,
                maxScore: 10,
                rubricBreakdown: [
                  { point: '写出子网划分公式', earned: 5, max: 5, comment: '第1页手写公式完整' },
                  { point: '写出最终主机范围', earned: 4, max: 5, comment: '第2页结论准确' },
                ],
                feedbackMarkdown: '手写步骤清晰，结合文字与多页答卷推导正确。',
                knowledgeReviewMarkdown: '复习 CIDR 子网掩码与广播地址计算。',
              });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-hw-mock',
          model: 'gpt-4o',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 180, completion_tokens: 90, total_tokens: 270 },
        })
      );
    });
  });
  await new Promise<void>((resolve) => mockAiServer!.listen(0, '127.0.0.1', () => resolve()));
  const aiAddr = mockAiServer.address() as { port: number };
  mockAiUrl = `http://127.0.0.1:${aiAddr.port}/v1`;

  // 2. Express test app
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/courses', coursesRoutes);
  app.use('/api/handwriting', handwritingRoutes);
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

  // Login admin
  const loginAdmin = await apiReq('POST', '/api/auth/login', {
    body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
  });
  assert.equal(loginAdmin.status, 200);
  adminToken = String(loginAdmin.json.token);

  // Create Student A & Student B
  for (const stu of [
    { username: 'hw_stu_a', displayName: '平板学生A', password: 'PasswordA123!' },
    { username: 'hw_stu_b', displayName: '平板学生B', password: 'PasswordB123!' },
  ]) {
    const createRes = await apiReq('POST', '/api/auth/users', {
      token: adminToken,
      body: { ...stu, role: 'student' },
    });
    assert.equal(createRes.status, 201);
  }
  const loginA = await apiReq('POST', '/api/auth/login', {
    body: { username: 'hw_stu_a', password: 'PasswordA123!' },
  });
  assert.equal(loginA.status, 200);
  studentAToken = String(loginA.json.token);

  const loginB = await apiReq('POST', '/api/auth/login', {
    body: { username: 'hw_stu_b', password: 'PasswordB123!' },
  });
  assert.equal(loginB.status, 200);
  studentBToken = String(loginB.json.token);

  // Create public course + sample subjective calculation question
  const createCourse = await apiReq('POST', '/api/courses', {
    token: adminToken,
    body: { name: '计算机网络手写测试课', visibility: 'public', targetScore: 90 },
  });
  assert.equal(createCourse.status, 201);
  courseId = String(createCourse.json.id);

  // Seed a calculation question
  questionId = uid();
  db.prepare(
    `INSERT INTO questions (
      id, course_id, type, stem, options_json, answer, explanation, difficulty,
      knowledge_points_json, source, is_ai_generated, verified_status, created_at
    ) VALUES (?, ?, 'calculation', ?, '[]', ?, ?, 'medium', '["子网划分"]', 'manual', 0, 'human_verified', ?)`
  ).run(
    questionId,
    courseId,
    '将 192.168.10.0/24 划分为 4 个等长子网，请写出每个子网的网络号、子网掩码与可用主机数。',
    '掩码 255.255.255.192 (/26)，每个子网可用主机数 62 台。',
    '借用 2 位主机位可得 4 个子网，每子网 2^6 - 2 = 62 台可用主机。',
    nowIso()
  );
});

after(async () => {
  await new Promise<void>((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
  await new Promise<void>((resolve) => {
    if (!mockAiServer) return resolve();
    mockAiServer.close(() => resolve());
  });
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('1. Handwriting Geometry Engine & Payload Helpers', () => {
  test('normalized coordinates remain resolution & orientation invariant', () => {
    const [nx1, ny1] = clientToNormalized(300, 450, { left: 100, top: 50, width: 800, height: 1000 });
    assert.equal(nx1, 0.25);
    assert.equal(ny1, 0.4);
    // Clamping outside page bounds
    const [nx2, ny2] = clientToNormalized(-50, 9999, { left: 0, top: 0, width: 500, height: 500 });
    assert.equal(nx2, 0);
    assert.equal(ny2, 1);
  });

  test('stroke, shape, and text hit-testing + lasso selection & transforms', () => {
    const stroke = makeSampleStroke('st_hit');
    const [minX, minY, maxX, maxY] = computeStrokeBBox(stroke.points);
    assert.equal(minX, 0.1);
    assert.equal(minY, 0.2);
    assert.equal(maxX, 0.3);
    assert.equal(maxY, 0.3);

    // Hit near segment midpoint (0.2, 0.25)
    assert.equal(hitTestStroke(stroke, 0.2, 0.255, 0.02), true);
    assert.equal(hitTestStroke(stroke, 0.85, 0.85, 0.02), false);

    const shape: HandwritingShapeElement = {
      id: 'sh_hit',
      kind: 'uml_class',
      x1: 0.4,
      y1: 0.4,
      x2: 0.6,
      y2: 0.6,
      color: '#000',
      strokeWidth: 2,
    };
    assert.equal(hitTestShape(shape, 0.5, 0.5, 0.02), true);
    assert.equal(hitTestShape(shape, 0.1, 0.1, 0.02), false);

    const txt: HandwritingTextElement = {
      id: 'tx_hit',
      x: 0.5,
      y: 0.8,
      text: 'CIDR',
      color: '#000',
      fontSize: 16,
    };
    assert.equal(hitTestText(txt, 0.52, 0.81), true);
    assert.equal(hitTestText(txt, 0.1, 0.1), false);

    // Lasso polygon enclosing [0.05..0.35, 0.15..0.35]
    const lasso: Array<[number, number]> = [
      [0.05, 0.15],
      [0.35, 0.15],
      [0.35, 0.35],
      [0.05, 0.35],
    ];
    assert.equal(pointInPolygon(0.2, 0.25, lasso), true);
    assert.equal(pointInPolygon(0.8, 0.8, lasso), false);
    assert.equal(isStrokeInsideLasso(stroke, lasso), true);

    // Translate + Scale
    const moved = translateStroke(stroke, 0.1, 0.05);
    assert.equal(moved.points[0][0], 0.2);
    assert.equal(moved.points[0][1], 0.25);

    const scaled = scaleStrokeAround(stroke, 0.2, 0.25, 2);
    assert.equal(scaled.points[0][0], 0);
    assert.equal(scaled.points[2][0], 0.4);
  });

  test('blank page detection and single/multi-page answer payload roundtrip', () => {
    const emptyPage: HandwritingPage = {
      id: 'p0',
      order: 0,
      label: '空页',
      template: 'blank',
      orientation: 'portrait',
      width: 1000,
      height: 1414,
      strokes: [],
      shapes: [],
      texts: [],
      updatedAt: nowIso(),
    };
    assert.equal(isPageNonBlank(emptyPage), false);
    const doc = makeSampleDoc({ pages: [emptyPage, makeSampleDoc().pages[0]] });
    assert.equal(countNonBlankPages(doc), 1);

    assert.equal(encodeAnswerImagesPayload([]), '');
    // Single image stays plain data URL for legacy compatibility
    const encSingle = encodeAnswerImagesPayload([TINY_PNG]);
    assert.equal(encSingle, TINY_PNG);
    assert.deepEqual(decodeAnswerImagesPayload(encSingle), [TINY_PNG]);

    // Multi-page encodes as ordered JSON array
    const encMulti = encodeAnswerImagesPayload([TINY_PNG, TINY_JPG]);
    assert.ok(encMulti.startsWith('['));
    assert.deepEqual(decodeAnswerImagesPayload(encMulti), [TINY_PNG, TINY_JPG]);
  });

  test('toolbar Portal popover positions accurately for top/left/right, bottom edge, and iPad Split View', () => {
    // 1. Top toolbar -> opens downward, clamped within viewport
    const topPos = computeToolbarPopoverLayout({
      anchor: { top: 48, left: 1120, right: 1152, bottom: 80, width: 32, height: 32 },
      toolbarPosition: 'top',
      viewportWidth: 1180,
      viewportHeight: 820,
      measuredHeight: 380,
    });
    assert.equal(topPos.placement, 'bottom');
    assert.ok(topPos.top >= 88);
    assert.ok(topPos.left >= 8 && topPos.left + topPos.width <= 1172);

    // 2. Left vertical toolbar scrolled near bottom -> opens to the right and shifts upward inside viewport!
    const leftBottomPos = computeToolbarPopoverLayout({
      anchor: { top: 740, left: 420, right: 452, bottom: 772, width: 32, height: 32 },
      toolbarPosition: 'left',
      viewportWidth: 1180,
      viewportHeight: 820,
      measuredHeight: 380,
    });
    assert.equal(leftBottomPos.placement, 'right');
    assert.equal(leftBottomPos.left, 460);
    assert.ok(leftBottomPos.top >= 8 && leftBottomPos.top + 380 <= 812);

    // 3. Right vertical toolbar near bottom -> opens to the left and stays fully visible!
    const rightBottomPos = computeToolbarPopoverLayout({
      anchor: { top: 740, left: 1140, right: 1172, bottom: 772, width: 32, height: 32 },
      toolbarPosition: 'right',
      viewportWidth: 1180,
      viewportHeight: 820,
      measuredHeight: 380,
    });
    assert.equal(rightBottomPos.placement, 'left');
    assert.ok(rightBottomPos.left >= 8 && rightBottomPos.left + rightBottomPos.width <= 1132);
    assert.ok(rightBottomPos.top >= 8 && rightBottomPos.top + 380 <= 812);

    // 4. Compact iPad Split View (375x600) -> clamps width & maxHeight cleanly inside viewport
    const splitPos = computeToolbarPopoverLayout({
      anchor: { top: 520, left: 8, right: 40, bottom: 552, width: 32, height: 32 },
      toolbarPosition: 'left',
      viewportWidth: 375,
      viewportHeight: 600,
      measuredHeight: 420,
    });
    assert.ok(splitPos.left >= 8 && splitPos.left + splitPos.width <= 367);
    assert.ok(splitPos.top >= 8 && splitPos.top + splitPos.maxHeight <= 592);
  });

  test('responsive layout metrics classify desktop, compact desktop, touch iPad, Split View, and mobile accurately', () => {
    // Wide Desktop (1920x1080, 1440x900)
    const wide = computeResponsiveMetrics(1440, 900, false);
    assert.equal(wide.tier, 'wide_desktop');
    assert.equal(wide.bucket, 'desktop');
    assert.equal(wide.defaultCollapseLeftSidebar, false);
    assert.equal(wide.defaultCollapseRightPanel, false);

    // Compact Desktop (1280x800, fine pointer)
    const compactDesktop = computeResponsiveMetrics(1280, 800, false);
    assert.equal(compactDesktop.tier, 'compact_desktop');
    assert.equal(compactDesktop.bucket, 'desktop');
    assert.equal(compactDesktop.defaultCollapseLeftSidebar, false);
    assert.equal(compactDesktop.defaultCollapseRightPanel, false);

    // Large Touch iPad Pro 12.9" (1366x1024, coarse pointer) -> respects tablet drawer defaults!
    const ipadPro = computeResponsiveMetrics(1366, 1024, true);
    assert.equal(ipadPro.bucket, 'tablet');
    assert.equal(ipadPro.defaultCollapseLeftSidebar, true);
    assert.equal(ipadPro.defaultCollapseRightPanel, true);
    assert.equal(ipadPro.canDockLeftSidebar, true);

    // Standard iPad Landscape (1180x820, 1024x768)
    for (const [w, h] of [
      [1194, 834],
      [1180, 820],
      [1024, 768],
    ]) {
      const m = computeResponsiveMetrics(w, h, false);
      assert.equal(m.tier, 'tablet');
      assert.equal(m.bucket, 'tablet');
      assert.equal(m.defaultCollapseLeftSidebar, true);
      assert.equal(m.defaultCollapseRightPanel, true);
    }

    // iPad Portrait (834x1194, 768x1024)
    const portrait = computeResponsiveMetrics(768, 1024, true);
    assert.equal(portrait.tier, 'tablet');
    assert.equal(portrait.isPortrait, true);
    assert.equal(portrait.canDockLeftSidebar, false);

    // iPad Split View (600x900) & Mobile (390x844)
    for (const [w, h] of [
      [600, 900],
      [390, 844],
    ]) {
      const m = computeResponsiveMetrics(w, h, true);
      assert.equal(m.tier, 'mobile');
      assert.equal(m.bucket, 'mobile');
      assert.equal(m.defaultCollapseLeftSidebar, true);
      assert.equal(m.defaultCollapseRightPanel, true);
    }
  });
});

describe('2. Stylus & Palm Rejection Controller', () => {
  test('pen_only mode allows pen drawing, rejects 1-finger/palm stray ink, supports 2-finger pinch+pan, and supports palm-first-then-pen', () => {
    const ctrl = new PalmRejectionController();

    // Palm-first-then-pen: resting touch lands BEFORE Apple Pencil!
    assert.equal(
      ctrl.onPointerDown(
        { pointerId: 100, pointerType: 'touch', clientX: 250, clientY: 320, width: 14, height: 14, timestampMs: 900 },
        'pen_only',
        false
      ).action,
      'ignore_palm'
    );
    // Apple Pencil lands 50ms later -> draws cleanly and preempts the resting palm!
    const penStart = ctrl.onPointerDown(
      { pointerId: 1, pointerType: 'pen', clientX: 100, clientY: 100, timestampMs: 950 },
      'pen_only',
      false
    );
    assert.equal(penStart.action, 'draw');
    assert.equal(penStart.preemptTouch, true);
    assert.equal(ctrl.didDetectStylus(), true);

    // Resting palm touches screen while pen is active -> rejected!
    assert.equal(
      ctrl.onPointerDown(
        { pointerId: 2, pointerType: 'touch', clientX: 220, clientY: 300, width: 42, height: 48, timestampMs: 1050 },
        'pen_only',
        false
      ).action,
      'ignore_palm'
    );

    // Pen lifts at t=1100; palm touch within 450ms cooldown (t=1300) -> still rejected!
    ctrl.onPointerUpOrCancel(1, 'pen', 1100);
    assert.equal(
      ctrl.onPointerDown(
        { pointerId: 3, pointerType: 'touch', clientX: 210, clientY: 310, width: 14, height: 14, timestampMs: 1300 },
        'pen_only',
        false
      ).action,
      'ignore_palm'
    );

    // After cooldown (>450ms), 1 finger does NOT produce accidental ink/jump, 2nd finger triggers pinch_zoom + 2-finger pan!
    ctrl.onPointerUpOrCancel(100, 'touch', 1350);
    ctrl.onPointerUpOrCancel(2, 'touch', 1350);
    ctrl.onPointerUpOrCancel(3, 'touch', 1350);
    assert.equal(
      ctrl.onPointerDown(
        { pointerId: 4, pointerType: 'touch', clientX: 100, clientY: 200, width: 12, height: 12, timestampMs: 1700 },
        'pen_only',
        false
      ).action,
      'ignore_palm'
    );
    assert.equal(
      ctrl.onPointerDown(
        { pointerId: 5, pointerType: 'touch', clientX: 200, clientY: 200, width: 12, height: 12, timestampMs: 1720 },
        'pen_only',
        false
      ).action,
      'pinch_zoom'
    );
    const metrics = ctrl.getTwoTouchMetrics();
    assert.ok(metrics);
    assert.equal(metrics.dist, 100);
    assert.equal(metrics.cx, 150);

    // pointercancel / lostpointercapture cleans up cleanly without stuck locks
    ctrl.onPointerUpOrCancel(4, 'touch', 1750);
    ctrl.onPointerUpOrCancel(5, 'touch', 1750);
    assert.equal(ctrl.getActiveTouchCount(), 0);
  });

  test('smart mode draws with finger on touch-only device and auto-locks palm rejection once stylus is seen', () => {
    const ctrl = new PalmRejectionController();

    // Before stylus ever seen: normal finger draws
    assert.equal(
      ctrl.onPointerDown(
        { pointerId: 20, pointerType: 'touch', clientX: 60, clientY: 60, width: 12, height: 12, timestampMs: 1000 },
        'smart',
        false
      ).action,
      'draw'
    );
    ctrl.onPointerUpOrCancel(20, 'touch', 1050);

    // Stylus arrives -> smart mode switches to stylus priority
    assert.equal(
      ctrl.onPointerDown({ pointerId: 21, pointerType: 'pen', clientX: 80, clientY: 80, timestampMs: 1200 }, 'smart', false).action,
      'draw'
    );
    ctrl.onPointerUpOrCancel(21, 'pen', 1250);

    // Even after cooldown, single finger touch no longer drops stray ink in smart mode once stylus is known!
    assert.equal(
      ctrl.onPointerDown(
        { pointerId: 22, pointerType: 'touch', clientX: 90, clientY: 90, width: 12, height: 12, timestampMs: 2000 },
        'smart',
        false
      ).action,
      'ignore_palm'
    );
    // Two fingers still smoothly pinch-zoom + pan
    assert.equal(
      ctrl.onPointerDown(
        { pointerId: 23, pointerType: 'touch', clientX: 190, clientY: 90, width: 12, height: 12, timestampMs: 2020 },
        'smart',
        false
      ).action,
      'pinch_zoom'
    );
  });

  test('pen_and_touch allows normal finger draw but rejects large palm contact; mouse_only draws mouse & pans touch', () => {
    const ctrl = new PalmRejectionController();

    assert.equal(
      ctrl.onPointerDown(
        { pointerId: 10, pointerType: 'touch', clientX: 50, clientY: 50, width: 12, height: 12, timestampMs: 2000 },
        'pen_and_touch',
        false
      ).action,
      'draw'
    );
    ctrl.onPointerUpOrCancel(10, 'touch', 2050);

    // Large palm contact area >= 28px rejected even in pen_and_touch mode
    assert.equal(
      ctrl.onPointerDown(
        { pointerId: 11, pointerType: 'touch', clientX: 90, clientY: 90, width: 45, height: 40, timestampMs: 2100 },
        'pen_and_touch',
        false
      ).action,
      'ignore_palm'
    );

    assert.equal(
      ctrl.onPointerDown({ pointerId: 12, pointerType: 'mouse', clientX: 50, clientY: 50, timestampMs: 2200 }, 'mouse_only', false).action,
      'draw'
    );
    assert.equal(
      ctrl.onPointerDown({ pointerId: 13, pointerType: 'touch', clientX: 60, clientY: 60, width: 12, height: 12, timestampMs: 2210 }, 'mouse_only', false).action,
      'pan_single'
    );
  });
});

describe('3. Backend Stroke Persistence, Optimistic Concurrency & Multi-User Isolation', () => {
  test('saves, loads, updates structured document with optimistic version conflict & force save', async () => {
    const doc = makeSampleDoc();
    const put1 = await apiReq('PUT', '/api/handwriting/doc', {
      token: studentAToken,
      body: { doc, expectedVersion: 0 },
    });
    assert.equal(put1.status, 200);
    const saved1 = put1.json.doc as HandwritingDocument;
    assert.equal(saved1.version, 1);

    const get1 = await apiReq('GET', `/api/handwriting/doc?scopeKey=${encodeURIComponent(doc.scopeKey)}`, {
      token: studentAToken,
    });
    assert.equal(get1.status, 200);
    const loadedDoc = get1.json.doc as HandwritingDocument;
    assert.equal(loadedDoc.version, 1);
    assert.equal(loadedDoc.pages.length, 1);
    assert.equal(loadedDoc.pages[0].strokes.length, 1);
    assert.equal(loadedDoc.pages[0].shapes[0].kind, 'uml_class');
    assert.equal(loadedDoc.pages[0].texts[0].text, '解：由子网掩码 /26 可得');

    // Update with matching expectedVersion=1 -> version=2
    const docV2 = makeSampleDoc({
      pages: [
        ...loadedDoc.pages,
        {
          id: 'pg_2',
          order: 1,
          label: '第 2 页',
          template: 'grid',
          orientation: 'landscape',
          width: 1414,
          height: 1000,
          strokes: [makeSampleStroke('st_page2')],
          shapes: [],
          texts: [],
          updatedAt: nowIso(),
        },
      ],
    });
    const put2 = await apiReq('PUT', '/api/handwriting/doc', {
      token: studentAToken,
      body: { doc: docV2, expectedVersion: 1 },
    });
    assert.equal(put2.status, 200);
    assert.equal((put2.json.doc as { version: number }).version, 2);

    // Stale write with expectedVersion=1 -> 409 conflict!
    const stalePut = await apiReq('PUT', '/api/handwriting/doc', {
      token: studentAToken,
      body: { doc, expectedVersion: 1 },
    });
    assert.equal(stalePut.status, 409);
    assert.equal(stalePut.json.code, 'HANDWRITING_VERSION_CONFLICT');

    // Force save resolves conflict -> version=3
    const forcePut = await apiReq('PUT', '/api/handwriting/doc', {
      token: studentAToken,
      body: { doc: docV2, force: true },
    });
    assert.equal(forcePut.status, 200);
    assert.equal((forcePut.json.doc as { version: number }).version, 3);
  });

  test('strictly isolates handwriting documents and snapshots across users', async () => {
    const scopeKey = `ans:${courseId}:${questionId}:drill`;

    // Student B cannot see Student A's strokes
    const bGet = await apiReq('GET', `/api/handwriting/doc?scopeKey=${encodeURIComponent(scopeKey)}`, {
      token: studentBToken,
    });
    assert.equal(bGet.status, 200);
    assert.equal(bGet.json.doc, null);

    // Student A creates an immutable submission snapshot
    const snapRes = await apiReq('POST', '/api/handwriting/snapshots', {
      token: studentAToken,
      body: {
        courseId,
        questionId,
        doc: makeSampleDoc(),
        exportedImages: [TINY_PNG, TINY_JPG],
      },
    });
    assert.equal(snapRes.status, 201);
    assert.equal(((snapRes.json.snapshot as { exportedImages: string[] }).exportedImages || []).length, 2);

    // Student A sees 1 snapshot; Student B sees 0!
    const listA = await apiReq('GET', `/api/handwriting/snapshots?questionId=${encodeURIComponent(questionId)}`, {
      token: studentAToken,
    });
    assert.equal(listA.status, 200);
    assert.equal((listA.json.snapshots as unknown[]).length, 1);

    const listB = await apiReq('GET', `/api/handwriting/snapshots?questionId=${encodeURIComponent(questionId)}`, {
      token: studentBToken,
    });
    assert.equal(listB.status, 200);
    assert.equal((listB.json.snapshots as unknown[]).length, 0);

    // Even if Student A clears their active working sheet, historical submission snapshot remains immutable!
    const delRes = await apiReq('DELETE', `/api/handwriting/doc?scopeKey=${encodeURIComponent(scopeKey)}`, {
      token: studentAToken,
    });
    assert.equal(delRes.status, 200);
    const listAAfterDelete = await apiReq(
      'GET',
      `/api/handwriting/snapshots?questionId=${encodeURIComponent(questionId)}`,
      { token: studentAToken }
    );
    assert.equal((listAAfterDelete.json.snapshots as unknown[]).length, 1);
  });
});

describe('4. Multi-Page Handwriting + Photo Vision Grading & Safe Pending Fallback', () => {
  test('parseUserAnswerImages supports legacy single image, multi-page JSON array, and rejects invalid payloads', () => {
    assert.deepEqual(parseUserAnswerImages(''), []);
    assert.deepEqual(parseUserAnswerImages(TINY_PNG), [TINY_PNG]);
    assert.deepEqual(parseUserAnswerImages(JSON.stringify([TINY_PNG, TINY_JPG])), [TINY_PNG, TINY_JPG]);
    assert.throws(() => parseUserAnswerImages('https://evil.example/img.png'), /照片格式不正确/);
    assert.throws(() => parseUserAnswerImages(JSON.stringify([TINY_PNG, 'not-an-image'])), /无效图片格式/);
  });

  test('combined text + multi-page handwriting + photo sends ordered image parts to Vision AI', async () => {
    // Configure mock OpenAI-compatible Vision model (`gpt-4o` supports vision!)
    updateAdminProviderConfig('deepseek', {
      enabled: true,
      apiBaseUrl: mockAiUrl,
      apiKey: 'sk-mock-vision-key',
      defaultModel: 'gpt-4o',
      supportsVision: true,
    });
    updateAdminProviderConfig('gemini', { enabled: false });

    mockAiState.mode = 'normal_grade';
    mockAiState.lastBody = null;

    const qRow = db.prepare('SELECT * FROM questions WHERE id = ?').get(questionId) as Record<string, unknown>;
    const serializedQ = serializeQuestion(qRow);

    const encodedThreePages = encodeAnswerImagesPayload([TINY_PNG, TINY_JPG, TINY_PNG]);
    const outcome = await gradeSingleAnswer({
      question: serializedQ,
      userAnswer: '文字说明：借用2位主机位，详见下方2页手写推导与补充照片。',
      userImageData: encodedThreePages,
      maxScore: 10,
      courseName: '计算机网络手写测试课',
    });

    assert.equal(outcome.gradingStatus, 'graded');
    assert.equal(outcome.earnedScore, 9);
    assert.equal(outcome.isCorrect, true);

    // Verify all 3 images were sent in exact order alongside text!
    const capturedBody = mockAiState.lastBody as Record<string, unknown> | null;
    assert.ok(capturedBody, 'Mock Vision AI should have received request');
    const messages = capturedBody.messages as Array<{ role: string; content: unknown }>;
    const userMsg = messages.find((m) => m.role === 'user');
    assert.ok(userMsg && Array.isArray(userMsg.content), 'Vision user content should be multipart array');
    const parts = userMsg.content as Array<{ type: string; image_url?: { url: string }; text?: string }>;
    const imgParts = parts.filter((p) => p.type === 'image_url');
    assert.equal(imgParts.length, 3);
    assert.equal(imgParts[0].image_url?.url, TINY_PNG);
    assert.equal(imgParts[1].image_url?.url, TINY_JPG);
    assert.equal(imgParts[2].image_url?.url, TINY_PNG);
    const textPart = parts.find((p) => p.type === 'text')?.text || '';
    assert.match(textPart, /共3页/);
    assert.match(textPart, /文字说明：借用2位主机位/);
  });

  test('unreadable handwriting or non-vision model enters pending_grade and NEVER assigns 0 score', async () => {
    const qRow = db.prepare('SELECT * FROM questions WHERE id = ?').get(questionId) as Record<string, unknown>;
    const serializedQ = serializeQuestion(qRow);

    // Case A: Vision model returns unreadable -> pending_grade (earnedScore === null, NEVER 0!)
    mockAiState.mode = 'unreadable';
    const unreadableOutcome = await gradeSingleAnswer({
      question: serializedQ,
      userAnswer: '',
      userImageData: encodeAnswerImagesPayload([TINY_PNG, TINY_JPG]),
      maxScore: 10,
      courseName: '计算机网络手写测试课',
    });
    assert.equal(unreadableOutcome.gradingStatus, 'pending_grade');
    assert.equal(unreadableOutcome.earnedScore, null);
    assert.equal(unreadableOutcome.isCorrect, null);

    // Case B: Non-vision model (deepseek-chat) with Gemini disabled -> pending_grade (NEVER 0!)
    updateAdminProviderConfig('deepseek', {
      enabled: true,
      apiBaseUrl: mockAiUrl,
      apiKey: 'sk-mock-text-only',
      defaultModel: 'deepseek-chat',
    });
    updateAdminProviderConfig('gemini', { enabled: false });

    const unsupportedOutcome = await gradeSingleAnswer({
      question: serializedQ,
      userAnswer: '',
      userImageData: encodeAnswerImagesPayload([TINY_PNG]),
      maxScore: 10,
      courseName: '计算机网络手写测试课',
    });
    assert.equal(unsupportedOutcome.gradingStatus, 'pending_grade');
    assert.equal(unsupportedOutcome.earnedScore, null);
    assert.equal(unsupportedOutcome.isCorrect, null);
  });
});

describe('5. Vector Partial Eraser, Swept Stroke Eraser, Arc Layout & Multi-Finger Gestures', () => {
  test('partial eraser splits a long horizontal stroke in the middle into 2 clean pieces preserving properties', () => {
    const linePts: Array<[number, number, number]> = [
      [0.1, 0.5, 0.4],
      [0.5, 0.5, 0.6],
      [0.9, 0.5, 0.8],
    ];
    const stroke: HandwritingStroke = {
      id: 'st_long',
      tool: 'pen',
      color: '#1d4ed8',
      width: 3.2,
      opacity: 1,
      pressureEnabled: true,
      pressureSensitivity: 0.8,
      smoothing: 0.5,
      points: linePts,
      bbox: computeStrokeBBox(linePts),
    };

    let seq = 0;
    const res = splitStrokeByEraserCapsule(
      stroke,
      0.5,
      0.46,
      0.5,
      0.54,
      36, // radius = 18px on 1000px width => 0.018 normalized
      1000,
      1414,
      () => `split_${++seq}`
    );

    assert.equal(res.modified, true);
    assert.equal(res.pieces.length, 2, 'Erasing center of line must yield exact left and right segments');
    const [left, right] = res.pieces;
    assert.equal(left.color, '#1d4ed8');
    assert.equal(left.width, 3.2);
    assert.equal(left.pressureSensitivity, 0.8);
    assert.ok(left.bbox[0] <= 0.101 && left.bbox[2] < 0.49, `Left piece ends before gap: ${left.bbox}`);
    assert.ok(right.bbox[0] > 0.51 && right.bbox[2] >= 0.899, `Right piece starts after gap: ${right.bbox}`);
    // Ensure a clear gap was carved right around x = 0.5
    assert.ok(right.bbox[0] - left.bbox[2] > 0.03);
  });

  test('partial eraser cleanly splits crossing lines and leaves untouched strokes unallocated', () => {
    const horizPts: Array<[number, number, number]> = [
      [0.2, 0.5, 0.5],
      [0.8, 0.5, 0.5],
    ];
    const vertPts: Array<[number, number, number]> = [
      [0.5, 0.2, 0.5],
      [0.5, 0.8, 0.5],
    ];
    const farPts: Array<[number, number, number]> = [
      [0.05, 0.05, 0.5],
      [0.15, 0.05, 0.5],
    ];
    const sH: HandwritingStroke = {
      id: 'h',
      tool: 'ballpoint',
      color: '#0f172a',
      width: 2.2,
      opacity: 1,
      pressureEnabled: false,
      points: horizPts,
      bbox: computeStrokeBBox(horizPts),
    };
    const sV: HandwritingStroke = {
      id: 'v',
      tool: 'ballpoint',
      color: '#dc2626',
      width: 2.2,
      opacity: 1,
      pressureEnabled: false,
      points: vertPts,
      bbox: computeStrokeBBox(vertPts),
    };
    const sFar: HandwritingStroke = {
      id: 'far',
      tool: 'pen',
      color: '#15803d',
      width: 2.5,
      opacity: 1,
      pressureEnabled: true,
      points: farPts,
      bbox: computeStrokeBBox(farPts),
    };

    let n = 0;
    const erased = eraseStrokesPartially({
      strokes: [sH, sV, sFar],
      e0Nx: 0.5,
      e0Ny: 0.5,
      e1Nx: 0.5,
      e1Ny: 0.5,
      eraserWidth: 30,
      pageWidth: 1000,
      pageHeight: 1000,
      makeId: () => `cut_${++n}`,
    });

    assert.equal(erased.changed, true);
    assert.equal(erased.strokes.length, 5, '2 horizontal pieces + 2 vertical pieces + 1 untouched far stroke');
    assert.strictEqual(erased.strokes[4], sFar, 'Untouched stroke keeps exact object identity');
  });

  test('swept stroke eraser catches fast drag across stroke & diagonal UML connector hit-test is segment-accurate', () => {
    const stroke: HandwritingStroke = {
      id: 'thin_v',
      tool: 'pen',
      color: '#0f172a',
      width: 2,
      opacity: 1,
      pressureEnabled: false,
      points: [
        [0.5, 0.2, 0.5],
        [0.5, 0.8, 0.5],
      ],
      bbox: [0.5, 0.2, 0.5, 0.8],
    };
    // Fast horizontal flick from x=0.1 to x=0.9 (endpoints far from x=0.5, but swept segment crosses it!)
    assert.equal(hitTestStrokeByCapsule(stroke, 0.1, 0.5, 0.9, 0.5, 16, 1000, 1414), true);
    assert.equal(hitTestStrokeByCapsule(stroke, 0.1, 0.05, 0.9, 0.05, 16, 1000, 1414), false);

    // Diagonal UML association arrow from (0.1, 0.1) -> (0.9, 0.9)
    const umlArrow: HandwritingShapeElement = {
      id: 'uml_1',
      kind: 'uml_association',
      x1: 0.1,
      y1: 0.1,
      x2: 0.9,
      y2: 0.9,
      color: '#0f172a',
      strokeWidth: 2,
    };
    // Near diagonal midpoint -> hit!
    assert.equal(hitTestShapeByCapsule(umlArrow, 0.5, 0.5, 0.51, 0.51, 16, 1000, 1000), true);
    // In bounding box corner (0.1, 0.9) far from diagonal -> MUST NOT hit!
    assert.equal(hitTestShapeByCapsule(umlArrow, 0.1, 0.9, 0.11, 0.9, 16, 1000, 1000), false);
  });

  test('partial eraser performance across 200 multi-segment strokes stays well under 25ms', () => {
    const strokes: HandwritingStroke[] = [];
    for (let i = 0; i < 200; i++) {
      const y = 0.05 + (i % 50) * 0.018;
      const pts: Array<[number, number, number]> = [];
      for (let k = 0; k < 20; k++) {
        pts.push([0.05 + k * 0.045, y + Math.sin(k) * 0.004, 0.5]);
      }
      strokes.push({
        id: `perf_${i}`,
        tool: 'pen',
        color: '#0f172a',
        width: 2.5,
        opacity: 1,
        pressureEnabled: true,
        points: pts,
        bbox: computeStrokeBBox(pts),
      });
    }
    let idx = 0;
    const t0 = performance.now();
    const res = eraseStrokesPartially({
      strokes,
      e0Nx: 0.45,
      e0Ny: 0.4,
      e1Nx: 0.55,
      e1Ny: 0.45,
      eraserWidth: 24,
      pageWidth: 1000,
      pageHeight: 1414,
      makeId: () => `p_${++idx}`,
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(res.changed, true);
    assert.ok(elapsedMs < 25, `Expected partial erase on 200 strokes < 25ms, got ${elapsedMs.toFixed(2)}ms`);
  });

  test('arc quick toolbar layout stays 100% within safe viewport bounds at all 4 corners & supports slide hit-test', () => {
    const vw = 1180;
    const vh = 820;
    const safeBounds = { left: 420, top: 56, right: 1168, bottom: 772 };

    // Test center + all 4 extreme corners of the canvas area
    const anchors: Array<[number, number]> = [
      [780, 400],
      [430, 70],   // top-left corner
      [1155, 70],  // top-right corner
      [430, 760],  // bottom-left corner
      [1155, 760], // bottom-right corner
    ];

    for (const [ax, ay] of anchors) {
      for (const handedness of ['right', 'left'] as const) {
        const lay = computeArcToolbarLayout({
          anchorX: ax,
          anchorY: ay,
          viewportWidth: vw,
          viewportHeight: vh,
          safeBounds,
          handedness,
          primaryCount: 7,
          secondaryCount: 6,
        });
        assert.equal(lay.primaryItems.length, 7);
        assert.equal(lay.secondaryItems.length, 6);
        assert.ok(lay.svgArcPath.startsWith('M '));

        for (const pt of [...lay.primaryItems, ...lay.secondaryItems]) {
          assert.ok(
            pt.x >= safeBounds.left - 1 && pt.x <= safeBounds.right + 1,
            `Item x=${pt.x} out of [${safeBounds.left}, ${safeBounds.right}] for anchor (${ax},${ay})`
          );
          assert.ok(
            pt.y >= safeBounds.top - 1 && pt.y <= safeBounds.bottom + 1,
            `Item y=${pt.y} out of [${safeBounds.top}, ${safeBounds.bottom}] for anchor (${ax},${ay})`
          );
        }

        // Slide-to-select hit test on primary item 2 and empty anchor
        const p2 = lay.primaryItems[2];
        const hit = hitTestArcItems(p2.x + 2, p2.y - 2, lay, 28);
        assert.deepEqual(hit, { ring: 'primary', index: 2 });
        assert.equal(hitTestArcItems(lay.anchorX, lay.anchorY, lay, 28), null);
      }
    }
  });

  test('stationary long-press fires only when still, cancels immediately on movement, and never drops dots', async () => {
    const ctrl = new StationaryLongPressController();
    let fired = 0;

    // Case 1: Normal writing moves > 9px -> cancels long-press immediately
    ctrl.arm({
      pointerId: 1,
      clientX: 200,
      clientY: 200,
      delayMs: 200,
      tolerancePx: 9,
      onTrigger: () => {
        fired += 1;
      },
    });
    assert.equal(ctrl.onMove(1, 215, 200), true);
    assert.equal(ctrl.isArmed(), false);
    await new Promise((r) => setTimeout(r, 230));
    assert.equal(fired, 0, 'Moving beyond tolerance must NEVER trigger long-press');

    // Case 2: Stationary hold fires cleanly
    ctrl.arm({
      pointerId: 2,
      clientX: 300,
      clientY: 300,
      delayMs: 200,
      tolerancePx: 9,
      onTrigger: () => {
        fired += 1;
      },
    });
    assert.equal(ctrl.onMove(2, 303, 302), false); // micro jitter within 9px
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(fired, 1);
    assert.equal(ctrl.isTriggered(), true);
    ctrl.cancel();
  });

  test('2-finger tap undo & 3-finger tap redo work without triggering on pinch-drag or resting palm', () => {
    const ctrl = new PalmRejectionController();

    // 1. Clean 2-finger tap -> 'two_finger_tap'
    ctrl.onPointerDown({ pointerId: 10, pointerType: 'touch', clientX: 400, clientY: 300, timestampMs: 1000 }, 'pen_only', false);
    ctrl.onPointerDown({ pointerId: 11, pointerType: 'touch', clientX: 460, clientY: 300, timestampMs: 1020 }, 'pen_only', false);
    assert.equal(ctrl.onPointerUpOrCancel(10, 'touch', 1110), null);
    assert.equal(ctrl.onPointerUpOrCancel(11, 'touch', 1120), 'two_finger_tap');

    // 2. Clean 3-finger tap -> 'three_finger_tap'
    ctrl.onPointerDown({ pointerId: 20, pointerType: 'touch', clientX: 400, clientY: 300, timestampMs: 2000 }, 'pen_only', false);
    ctrl.onPointerDown({ pointerId: 21, pointerType: 'touch', clientX: 450, clientY: 300, timestampMs: 2010 }, 'pen_only', false);
    ctrl.onPointerDown({ pointerId: 22, pointerType: 'touch', clientX: 500, clientY: 300, timestampMs: 2020 }, 'pen_only', false);
    assert.equal(ctrl.onPointerUpOrCancel(20, 'touch', 2130), null);
    assert.equal(ctrl.onPointerUpOrCancel(21, 'touch', 2140), null);
    assert.equal(ctrl.onPointerUpOrCancel(22, 'touch', 2150), 'three_finger_tap');

    // 3. Pinch-zoom drag (moves 40px) -> MUST NOT trigger undo!
    ctrl.onPointerDown({ pointerId: 30, pointerType: 'touch', clientX: 400, clientY: 300, timestampMs: 3000 }, 'pen_only', false);
    ctrl.onPointerDown({ pointerId: 31, pointerType: 'touch', clientX: 460, clientY: 300, timestampMs: 3010 }, 'pen_only', false);
    ctrl.onPointerMove({ pointerId: 31, pointerType: 'touch', clientX: 510, clientY: 300, timestampMs: 3050 });
    assert.equal(ctrl.onPointerUpOrCancel(30, 'touch', 3100), null);
    assert.equal(ctrl.onPointerUpOrCancel(31, 'touch', 3110), null);

    // 4. Resting large palm (width 42px) -> rejected, MUST NOT trigger undo!
    ctrl.onPointerDown({ pointerId: 40, pointerType: 'touch', clientX: 400, clientY: 300, width: 42, height: 38, timestampMs: 4000 }, 'pen_only', false);
    assert.equal(ctrl.onPointerUpOrCancel(40, 'touch', 4080), null);
  });

  test('stylus hardware helpers accurately classify eraser tail, side button, and honest browser support', () => {
    assert.equal(isHardwareEraserPointer({ pointerType: 'pen', button: 5, buttons: 32 }), true);
    assert.equal(isHardwareEraserPointer({ pointerType: 'pen', button: 0, buttons: 1 }), false);
    assert.equal(isHardwareEraserPointer({ pointerType: 'mouse', button: 5, buttons: 32 }), false);

    assert.equal(isStylusSideButtonPointer({ pointerType: 'pen', button: 2, buttons: 2 }), true);
    assert.equal(isStylusSideButtonPointer({ pointerType: 'pen', button: 0, buttons: 1 }), false);

    const caps = detectStylusHardwareSupport();
    assert.equal(caps.barrelDoubleTapAvailable, false);
    assert.equal(caps.squeezeAvailable, false);
  });
});
