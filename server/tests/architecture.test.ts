import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-arch-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminArchPassword123!';

const { db, nowIso, DEFAULT_BLUEPRINT, setSetting } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const { authMiddleware } = await import('../shared/authContext.ts');
const coursesRoutes = (await import('../routes/courses.ts')).default;
const { questionRoutes } = await import('../modules/question/index.ts');
const {
  examRoutes,
  recoverInterruptedExamGradingJobs,
  regradeExamPendingItemsForUser,
  submitExamForUser,
} = await import('../modules/exam/index.ts');
const studyHubRoutes = (await import('../routes/studyHub.ts')).default;
const { aiAgentRoutes, runAgentTool } = await import('../modules/ai-agent/index.ts');

// Pure frontend utilities (zero DOM/React dependencies) imported directly for behavioral race testing
const { ApiHttpError } = await import('../../src/lib/api.ts');
const { createExamDraftStorage } = await import('../../src/features/exam/utils/draftStorage.ts');
const {
  ExamAutoSaveCoordinator,
  mergeExamSnapshotsThreeWay,
} = await import('../../src/features/exam/utils/autoSaveCoordinator.ts');
const { submitExamSafely } = await import('../../src/features/exam/utils/submitRecovery.ts');
const { getAiQueueStats } = await import('../infrastructure/ai/queue.ts');

let server: http.Server;
let baseUrl = '';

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

function walkTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkTsFiles(full));
    else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) results.push(full);
  }
  return results;
}

function extractImportSpecifiers(content: string): string[] {
  const specs: string[] = [];
  for (const m of content.matchAll(/(?:import|export)\s+[\s\S]*?from\s+['"]([^'"]+)['"]/g)) {
    specs.push(m[1]);
  }
  for (const m of content.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specs.push(m[1]);
  }
  return specs;
}

function resolveRelativeTsFile(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

before(async () => {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/courses', coursesRoutes);
  app.use('/api/questions', questionRoutes);
  app.use('/api/exams', examRoutes);
  app.use('/api/hub', studyHubRoutes);
  app.use('/api/ai-agent', aiAgentRoutes);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code, authRequired: err.statusCode === 401 });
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
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('Architecture Boundary Guardrails (Static Graph Verification)', () => {
  const rootDir = process.cwd();

  test('1. Zero Route -> Route direct dependencies', () => {
    const routeFiles = [
      ...walkTsFiles(path.join(rootDir, 'server/routes')),
      ...walkTsFiles(path.join(rootDir, 'server/modules')).filter((f) => f.endsWith('.routes.ts')),
    ];
    const violations: string[] = [];

    for (const file of routeFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        if (
          spec.endsWith('.routes.ts') ||
          /(^|\/)routes\/[^/]+\.ts$/.test(spec) ||
          (file.includes(`${path.sep}server${path.sep}routes${path.sep}`) && spec.startsWith('./'))
        ) {
          violations.push(`${path.relative(rootDir, file)} -> ${spec}`);
        }
      }
    }
    assert.deepEqual(violations, [], `Found forbidden Route -> Route imports: ${violations.join(', ')}`);
  });

  test('2. Zero Service / Repository / Infrastructure -> Route reverse dependencies', () => {
    const nonRouteFiles = [
      ...walkTsFiles(path.join(rootDir, 'server/services')),
      ...walkTsFiles(path.join(rootDir, 'server/infrastructure')),
      ...walkTsFiles(path.join(rootDir, 'server/modules')).filter(
        (f) => !f.endsWith('.routes.ts') && !f.endsWith(`${path.sep}index.ts`)
      ),
    ];
    const violations: string[] = [];

    for (const file of nonRouteFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        if (spec.includes('/routes/') || spec.endsWith('.routes.ts')) {
          violations.push(`${path.relative(rootDir, file)} -> ${spec}`);
        }
      }
    }
    assert.deepEqual(violations, [], `Found forbidden Service -> Route imports: ${violations.join(', ')}`);
  });

  test('3. Zero Cross-Module Internal File Imports (must import via module index.ts only)', () => {
    const modulesRoot = path.join(rootDir, 'server/modules');
    const moduleFiles = walkTsFiles(modulesRoot);
    const violations: string[] = [];

    for (const file of moduleFiles) {
      const relFromModules = path.relative(modulesRoot, file);
      const sourceModule = relFromModules.split(path.sep)[0];
      const content = fs.readFileSync(file, 'utf8');

      for (const spec of extractImportSpecifiers(content)) {
        const resolved = resolveRelativeTsFile(file, spec);
        if (!resolved || !resolved.startsWith(modulesRoot + path.sep)) continue;
        const targetRel = path.relative(modulesRoot, resolved);
        const targetModule = targetRel.split(path.sep)[0];
        if (targetModule !== sourceModule && targetRel !== path.join(targetModule, 'index.ts')) {
          violations.push(`${path.relative(rootDir, file)} -> ${path.relative(rootDir, resolved)}`);
        }
      }
    }
    assert.deepEqual(violations, [], `Found cross-module internal imports: ${violations.join(', ')}`);
  });

  test('4. AI Agent module has ZERO direct database access (no db.ts import or db.prepare)', () => {
    const agentFiles = walkTsFiles(path.join(rootDir, 'server/modules/ai-agent'));
    assert.ok(agentFiles.length >= 4);
    const violations: string[] = [];

    for (const file of agentFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        if (spec.endsWith('/db.ts') || spec === './db.ts' || spec.includes('node:sqlite')) {
          violations.push(`${path.relative(rootDir, file)} imports ${spec}`);
        }
      }
      if (/\bdb\.prepare\s*\(/.test(content) || /\bdb\.exec\s*\(/.test(content)) {
        violations.push(`${path.relative(rootDir, file)} executes raw SQL via db.prepare/exec`);
      }
    }
    assert.deepEqual(violations, [], `AI Agent must not access DB directly: ${violations.join(', ')}`);
  });

  test('5. Zero circular dependencies across server/modules, shared/contracts, and src/features', () => {
    const targetRoots = [
      path.join(rootDir, 'shared/contracts'),
      path.join(rootDir, 'server/modules'),
      path.join(rootDir, 'src/features'),
    ];
    const files = targetRoots.flatMap((r) => walkTsFiles(r));
    const fileSet = new Set(files);
    const adj = new Map<string, string[]>();

    for (const f of files) {
      const content = fs.readFileSync(f, 'utf8');
      const deps: string[] = [];
      for (const spec of extractImportSpecifiers(content)) {
        const res = resolveRelativeTsFile(f, spec);
        if (res && fileSet.has(res)) deps.push(res);
      }
      adj.set(f, deps);
    }

    const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
    const cycles: string[] = [];
    const stack: string[] = [];

    const dfs = (node: string) => {
      state.set(node, 1);
      stack.push(node);
      for (const next of adj.get(node) || []) {
        const s = state.get(next) || 0;
        if (s === 1) {
          const idx = stack.indexOf(next);
          cycles.push(stack.slice(idx).concat(next).map((p) => path.relative(rootDir, p)).join(' -> '));
        } else if (s === 0) {
          dfs(next);
        }
      }
      stack.pop();
      state.set(node, 2);
    };

    for (const f of files) {
      if ((state.get(f) || 0) === 0) dfs(f);
    }
    assert.deepEqual(cycles, [], `Detected circular dependencies: ${cycles.join(' | ')}`);
  });

  test('6. Every exported business API wrapper in src/features/*/api.ts is actually consumed by UI code', () => {
    const apiFiles = walkTsFiles(path.join(rootDir, 'src/features')).filter((f) => f.endsWith(`${path.sep}api.ts`));
    assert.ok(apiFiles.length >= 10, `Expected >= 10 feature api.ts files, found ${apiFiles.length}`);

    const consumerFiles = walkTsFiles(path.join(rootDir, 'src')).filter(
      (f) => !f.endsWith(`${path.sep}api.ts`) && !f.match(/src\/features\/[^/]+\/index\.ts$/)
    );
    const consumerCorpus = consumerFiles.map((f) => ({
      file: path.relative(rootDir, f),
      text: fs.readFileSync(f, 'utf8'),
    }));

    const unusedApis: string[] = [];
    for (const apiFile of apiFiles) {
      const content = fs.readFileSync(apiFile, 'utf8');
      for (const m of content.matchAll(/export\s+const\s+(\w+Api)\s*=/g)) {
        const apiName = m[1];
        const usedBy = consumerCorpus.filter((c) => new RegExp(`\\b${apiName}\\.`).test(c.text));
        if (usedBy.length === 0) {
          unusedApis.push(`${apiName} (${path.relative(rootDir, apiFile)})`);
        }
      }
    }
    assert.deepEqual(unusedApis, [], `Found unused feature API wrappers: ${unusedApis.join(', ')}`);

    // Also verify examDraftStorage, ExamAutoSaveCoordinator, and submitExamSafely are actually consumed by MockExamView
    const mockViewText = fs.readFileSync(path.join(rootDir, 'src/components/MockExamView.tsx'), 'utf8');
    assert.ok(mockViewText.includes('examDraftStorage.'), 'MockExamView must use examDraftStorage');
    assert.ok(mockViewText.includes('ExamAutoSaveCoordinator'), 'MockExamView must use ExamAutoSaveCoordinator');
    assert.ok(mockViewText.includes('submitExamSafely'), 'MockExamView must use submitExamSafely');
    assert.ok(mockViewText.includes('examApi.'), 'MockExamView must use examApi');
  });

  test('7. shared/contracts/ is 100% platform-agnostic (zero DB, Express, Node, React, or Browser imports)', () => {
    const contractFiles = walkTsFiles(path.join(rootDir, 'shared/contracts'));
    assert.ok(contractFiles.length >= 7);
    const violations: string[] = [];

    for (const file of contractFiles) {
      const content = fs.readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(content)) {
        if (!spec.startsWith('./')) {
          violations.push(`${path.relative(rootDir, file)} -> ${spec}`);
        }
      }
    }
    assert.deepEqual(violations, [], `shared/contracts must only import sibling contracts: ${violations.join(', ')}`);
  });
});

describe('P1 #1: AI Agent Strict Confirmation, Parameter Validation, AbortSignal & Isolation', () => {
  test('Enforces strict confirmed === true, rejects malformed args, propagates AbortSignal/timeout, and isolates users', async () => {
    const unauth = await apiReq('GET', '/api/ai-agent/tools');
    assert.equal(unauth.status, 401);

    const adminLogin = await apiReq('POST', '/api/auth/login', {
      body: { username: 'admin', password: 'AdminArchPassword123!' },
    });
    assert.equal(adminLogin.status, 200);
    const adminToken = String(adminLogin.json.token);

    const cRes = await apiReq('POST', '/api/courses', {
      token: adminToken,
      body: {
        name: '操作系统原理（架构测试课）',
        examDate: '2027-01-12',
        examBlueprint: {
          ...DEFAULT_BLUEPRINT,
          durationMinutes: 90,
          sections: [{ type: 'single_choice', label: '单选题', count: 2, scorePerQuestion: 5 }],
        },
      },
    });
    assert.equal(cRes.status, 201);
    const courseId = String(cRes.json.id);

    const now = nowIso();
    for (let i = 1; i <= 2; i++) {
      db.prepare(`
        INSERT INTO questions (id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json, explanation, knowledge_points_json, tags_json, verified_status, scope_status, is_ai_generated, owner_user_id, created_at)
        VALUES (?, ?, NULL, 'textbook_bank', 'single_choice', 'medium', ?, '["A.正确","B.错误"]', 'A', '[]', '解析', '[]', '[]', 'human_verified', 'in_scope', 0, NULL, ?)
      `).run(`arch-q-${i}`, courseId, `操作系统测试题 ${i}`, now);
    }

    await apiReq('POST', '/api/auth/users', {
      token: adminToken,
      body: { username: 'agentUserA', displayName: 'Agent测试A', password: 'passwordA1', role: 'student' },
    });
    await apiReq('POST', '/api/auth/users', {
      token: adminToken,
      body: { username: 'agentUserB', displayName: 'Agent测试B', password: 'passwordB1', role: 'student' },
    });
    const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'agentUserA', password: 'passwordA1' } });
    const loginB = await apiReq('POST', '/api/auth/login', { body: { username: 'agentUserB', password: 'passwordB1' } });
    const tokenA = String(loginA.json.token);
    const tokenB = String(loginB.json.token);
    const userA = loginA.json.user as { id: string; username: string; displayName: string; role: 'student' };

    // Strict confirmation: EVERY truthy non-boolean value MUST be rejected with 403!
    for (const badConfirm of [false, undefined, null, 'true', 'false', 1, '1', {}, []]) {
      const r = await apiReq('POST', '/api/ai-agent/tools/create_mock_exam/execute', {
        token: tokenA,
        body: { args: { courseId, sourceMode: 'bank_only' }, confirmed: badConfirm },
      });
      assert.equal(r.status, 403, `Expected 403 for confirmed=${JSON.stringify(badConfirm)}, got ${r.status}`);
      assert.equal(r.json.code, 'CONFIRMATION_REQUIRED');
    }

    // Strict runtime parameter validation: all invalid types/ranges/enums rejected with 400!
    const badArgCases: Array<{ tool: string; args: unknown; confirmed?: boolean }> = [
      { tool: 'get_personal_mastery', args: 'not-an-object' },
      { tool: 'get_personal_mastery', args: { courseId: '' } },
      { tool: 'get_personal_mastery', args: { courseId, limit: 999 } },
      { tool: 'list_personal_mistakes', args: { courseId, status: 'hacked' } },
      { tool: 'list_personal_mistakes', args: { courseId, dueOnly: 'true' } },
      { tool: 'create_daily_study_plan', args: { availableHours: 0 }, confirmed: true },
      { tool: 'create_daily_study_plan', args: { availableHours: 25 }, confirmed: true },
      { tool: 'create_daily_study_plan', args: { availableHours: '4' }, confirmed: true },
      { tool: 'generate_targeted_drill', args: { courseId, useAi: 'false' }, confirmed: true },
      { tool: 'generate_targeted_drill', args: { courseId, useAi: true, count: 10 }, confirmed: true },
      { tool: 'generate_targeted_drill', args: { courseId, count: -1 }, confirmed: true },
      { tool: 'create_mock_exam', args: { courseId, sourceMode: 'invalid_mode' }, confirmed: true },
    ];
    for (const tc of badArgCases) {
      const r = await apiReq('POST', `/api/ai-agent/tools/${tc.tool}/execute`, {
        token: tokenA,
        body: { args: tc.args, ...(tc.confirmed !== undefined ? { confirmed: tc.confirmed } : {}) },
      });
      assert.equal(r.status, 400, `Expected 400 for ${tc.tool} args=${JSON.stringify(tc.args)}, got ${r.status}`);
      assert.equal(r.json.code, 'INVALID_TOOL_ARGS');
    }

    // Per-user data isolation via Agent tools
    await apiReq('POST', '/api/questions/arch-q-1/grade', { token: tokenA, body: { userAnswer: 'B', maxScore: 5 } });
    const mA = await apiReq('POST', '/api/ai-agent/tools/list_personal_mistakes/execute', {
      token: tokenA,
      body: { args: { courseId } },
    });
    const mB = await apiReq('POST', '/api/ai-agent/tools/list_personal_mistakes/execute', {
      token: tokenB,
      body: { args: { courseId } },
    });
    assert.equal(mA.status, 200);
    assert.equal(mB.status, 200);
    assert.equal(((mA.json.data as Record<string, unknown>).mistakes as unknown[]).length, 1);
    assert.equal(((mB.json.data as Record<string, unknown>).mistakes as unknown[]).length, 0);

    // Explicit boolean `confirmed: true` succeeds for A and leaves B untouched
    const confirmedMock = await apiReq('POST', '/api/ai-agent/tools/create_mock_exam/execute', {
      token: tokenA,
      body: { args: { courseId, sourceMode: 'bank_only' }, confirmed: true },
    });
    assert.equal(confirmedMock.status, 200);
    assert.ok((confirmedMock.json.data as Record<string, unknown>).id);
    assert.equal(((await apiReq('GET', `/api/exams/course/${courseId}`, { token: tokenA })).json as unknown as unknown[]).length, 1);
    assert.equal(((await apiReq('GET', `/api/exams/course/${courseId}`, { token: tokenB })).json as unknown as unknown[]).length, 0);

    // AbortSignal propagation: pre-aborted & mid-flight abort + timeoutMs
    let signalSeenAborted = false;
    const ac = new AbortController();
    const slowTool = {
      name: 'slow_test_tool',
      description: 'test abort & timeout',
      permission: 'read_personal' as const,
      requiresConfirmation: false,
      inputSchema: { type: 'object' },
      execute: (ctx: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            signalSeenAborted = true;
          });
          setTimeout(() => resolve({ ok: true }), 500);
        }),
    };

    // Mid-flight manual cancel
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(
      () => runAgentTool({ user: userA, toolName: 'slow_test_tool', signal: ac.signal, customTool: slowTool }),
      (err: unknown) => err instanceof HttpError && err.statusCode === 499 && err.code === 'TASK_ABORTED'
    );
    assert.equal(signalSeenAborted, true);

    // Timeout enforcement
    let timeoutSignalAborted = false;
    const slowTool2 = {
      ...slowTool,
      execute: (ctx: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            timeoutSignalAborted = true;
          });
          setTimeout(() => resolve({ ok: true }), 500);
        }),
    };
    await assert.rejects(
      () => runAgentTool({ user: userA, toolName: 'slow_test_tool', timeoutMs: 60, customTool: slowTool2 }),
      (err: unknown) => err instanceof HttpError && err.statusCode === 504 && err.code === 'TOOL_TIMEOUT'
    );
    assert.equal(timeoutSignalAborted, true);
  });
});

describe('P1 #2: Mock Exam Auto-Save Race Condition & Dual-Key Draft Recovery', () => {
  function makeMemoryBackend() {
    const store = new Map<string, string>();
    return {
      store,
      backend: {
        getItem: (userId: string, key: string) => store.get(`${userId}::${key}`) ?? null,
        setItem: (userId: string, key: string, value: string) => {
          store.set(`${userId}::${key}`, value);
        },
        removeItem: (userId: string, key: string) => {
          store.delete(`${userId}::${key}`);
        },
      },
    };
  }

  test('Reads legacy exam_draft_ and canonical mock_draft_ seamlessly and migrates cleanly on save/clear', () => {
    const { store, backend } = makeMemoryBackend();
    const storage = createExamDraftStorage(backend);

    // Simulate legacy draft saved under `exam_draft_<id>`
    store.set(
      'userA::exam_draft_ex1',
      JSON.stringify({
        examId: 'ex1',
        updatedAt: '2026-12-30T10:00:00.000Z',
        answers: { i1: 'legacy-answer' },
        photos: { i1: 'data:image/png;base64,abc' },
        flags: { i1: true },
      })
    );

    const loaded = storage.load('userA', 'ex1');
    assert.ok(loaded);
    assert.equal(loaded.answers.i1, 'legacy-answer');
    assert.equal(loaded.photos.i1, 'data:image/png;base64,abc');
    assert.equal(loaded.flags.i1, true);

    // Saving migrates to `mock_draft_ex1` and removes `exam_draft_ex1`
    storage.save('userA', { ...loaded, localEditSeq: 2, answers: { i1: 'new-answer' } });
    assert.equal(store.has('userA::exam_draft_ex1'), false);
    assert.equal(store.has('userA::mock_draft_ex1'), true);

    // Race-safe clear: older editSeq (1) must NOT wipe newer localEditSeq (2)
    assert.equal(storage.clearIfEditSeqMatches('userA', 'ex1', 1), false);
    assert.equal(storage.load('userA', 'ex1')?.answers.i1, 'new-answer');

    // Matching editSeq (2) clears cleanly
    assert.equal(storage.clearIfEditSeqMatches('userA', 'ex1', 2), true);
    assert.equal(storage.load('userA', 'ex1'), null);
  });

  test('Continuous editing during slow network preserves newer local draft for refresh recovery and chains follow-up sync', async () => {
    const { backend } = makeMemoryBackend();
    const storage = createExamDraftStorage(backend);

    const sentPayloads: Array<{ answer: string; draftVersion: number }> = [];
    const deferredResolvers: Array<(res: { ok: boolean; draftVersion: number; draftUpdatedAt: string }) => void> = [];
    const statuses: string[] = [];

    const coordinator = new ExamAutoSaveCoordinator({
      examId: 'exam-race-1',
      userId: 'userA',
      itemIds: ['item-1'],
      initialDraftVersion: 0,
      storage,
      saveToServer: (_examId, payload) => {
        sentPayloads.push({ answer: payload.items[0].userAnswer, draftVersion: payload.draftVersion });
        return new Promise((resolve) => {
          deferredResolvers.push(resolve);
        });
      },
      onStatusChange: (s) => statuses.push(s),
    });

    // 1. User types Edit #1 ("A") and auto-save starts (slow network)
    const seq1 = coordinator.recordEdit({ answers: { 'item-1': 'A' }, photos: {}, flags: {} });
    assert.equal(seq1, 1);
    const flushPromise = coordinator.flush();
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].answer, 'A');

    // 2. While Request #1 is STILL IN FLIGHT, user continues typing Edit #2 ("AB") and Edit #3 ("ABC")!
    const seq2 = coordinator.recordEdit({ answers: { 'item-1': 'AB' }, photos: {}, flags: {} });
    const seq3 = coordinator.recordEdit({ answers: { 'item-1': 'ABC' }, photos: {}, flags: {} });
    assert.equal(seq2, 2);
    assert.equal(seq3, 3);

    // Concurrent flush call while in-flight is safely absorbed (never fires colliding parallel PUT!)
    const parallelFlush = await coordinator.flush();
    assert.equal(parallelFlush, false);
    assert.equal(sentPayloads.length, 1);

    // 3. Slow Request #1 finally resolves!
    deferredResolvers[0]({ ok: true, draftVersion: 1, draftUpdatedAt: '2026-12-30T10:00:01.000Z' });
    await new Promise((r) => setTimeout(r, 10));

    // CRITICAL ASSERTION: Request #1 finishing MUST NOT wipe newer local draft ("ABC")!
    // If the student refreshes right here, local draft STILL recovers "ABC"!
    const midCrashRecover = storage.load('userA', 'exam-race-1');
    assert.ok(midCrashRecover, 'Newer local draft must survive completion of older save request');
    assert.equal(midCrashRecover.answers['item-1'], 'ABC');
    assert.equal(midCrashRecover.localEditSeq, 3);

    // Coordinator automatically chained Request #2 with latest snapshot ("ABC") and updated draftVersion=1!
    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads[1].answer, 'ABC');
    assert.equal(sentPayloads[1].draftVersion, 1);

    // 4. Request #2 resolves -> NOW localEditSeq === syncedEditSeq === 3 -> draft safely cleared & status='saved'!
    deferredResolvers[1]({ ok: true, draftVersion: 2, draftUpdatedAt: '2026-12-30T10:00:02.000Z' });
    const done = await flushPromise;
    assert.equal(done, true);
    assert.equal(storage.load('userA', 'exam-race-1'), null);
    assert.equal(coordinator.getState().dirty, false);
    assert.equal(coordinator.getState().serverDraftVersion, 2);
    assert.equal(statuses[statuses.length - 1], 'saved');
  });

  test('Per-user draft isolation: User A drafts are invisible and untouched by User B', () => {
    const { store, backend } = makeMemoryBackend();
    const storage = createExamDraftStorage(backend);

    // User A saves canonical draft + has a legacy key on another exam
    storage.save('userA', {
      examId: 'shared-exam-id',
      localEditSeq: 4,
      draftVersion: 2,
      baseDraftVersion: 2,
      updatedAt: '2026-12-30T10:00:00.000Z',
      answers: { q1: 'userA-secret-answer' },
      photos: { q1: 'data:image/png;base64,userA' },
      flags: { q1: true },
    });
    store.set(
      'userA::exam_draft_legacy-id',
      JSON.stringify({
        examId: 'legacy-id',
        updatedAt: '2026-12-30T10:00:00.000Z',
        answers: { q1: 'userA-legacy' },
        photos: {},
        flags: {},
      })
    );

    // User B MUST NOT see User A's canonical or legacy drafts
    assert.equal(storage.load('userB', 'shared-exam-id'), null);
    assert.equal(storage.load('userB', 'legacy-id'), null);

    // User B saving and clearing the same examId MUST NOT affect User A
    storage.save('userB', {
      examId: 'shared-exam-id',
      localEditSeq: 1,
      draftVersion: 0,
      updatedAt: '2026-12-30T10:01:00.000Z',
      answers: { q1: 'userB-answer' },
      photos: {},
      flags: {},
    });
    storage.clear('userB', 'shared-exam-id');

    const stillA = storage.load('userA', 'shared-exam-id');
    assert.ok(stillA);
    assert.equal(stillA.answers.q1, 'userA-secret-answer');
    assert.equal(stillA.photos.q1, 'data:image/png;base64,userA');
    assert.equal(stillA.flags.q1, true);
    assert.equal(storage.load('userA', 'legacy-id')?.answers.q1, 'userA-legacy');
  });

  test('Handles real ApiHttpError(409 STALE_DRAFT) via payload, auto-merges 2 tabs editing DIFFERENT questions, and bounds retries', async () => {
    const { backend } = makeMemoryBackend();
    const storage = createExamDraftStorage(backend);

    // Simulated authoritative server state with optimistic locking (draftVersion)
    let serverVersion = 0;
    let serverSnap = {
      answers: { 'item-1': '', 'item-2': '' } as Record<string, string>,
      photos: { 'item-1': '', 'item-2': '' } as Record<string, string>,
      flags: { 'item-1': false, 'item-2': false } as Record<string, boolean>,
    };

    const serverPut = async (
      _id: string,
      payload: { items: Array<{ id: string; userAnswer: string; userImageData: string; flagged: boolean }>; draftVersion: number }
    ) => {
      if (payload.draftVersion !== serverVersion) {
        // Real ApiHttpError storing server JSON in `.payload` (NOT `.details`)!
        throw new ApiHttpError(409, '草稿已被其他页面更新', 'STALE_DRAFT', {
          code: 'STALE_DRAFT',
          draftVersion: serverVersion,
          draftUpdatedAt: '2026-12-30T10:05:00.000Z',
        });
      }
      serverVersion += 1;
      const nextAns: Record<string, string> = {};
      const nextPhotos: Record<string, string> = {};
      const nextFlags: Record<string, boolean> = {};
      for (const it of payload.items) {
        nextAns[it.id] = it.userAnswer;
        nextPhotos[it.id] = it.userImageData;
        nextFlags[it.id] = it.flagged;
      }
      serverSnap = { answers: nextAns, photos: nextPhotos, flags: nextFlags };
      return { ok: true, draftVersion: serverVersion, draftUpdatedAt: '2026-12-30T10:05:01.000Z' };
    };

    const fetchLatest = async () => ({
      status: 'in_progress',
      draftVersion: serverVersion,
      draftUpdatedAt: '2026-12-30T10:05:00.000Z',
      snapshot: {
        answers: { ...serverSnap.answers },
        photos: { ...serverSnap.photos },
        flags: { ...serverSnap.flags },
      },
    });

    const tabA = new ExamAutoSaveCoordinator({
      examId: 'exam-2tab-diff',
      userId: 'userA',
      itemIds: ['item-1', 'item-2'],
      initialDraftVersion: 0,
      storage,
      saveToServer: serverPut,
      fetchLatestServerDraft: fetchLatest,
    });
    const tabB = new ExamAutoSaveCoordinator({
      examId: 'exam-2tab-diff',
      userId: 'userA',
      itemIds: ['item-1', 'item-2'],
      initialDraftVersion: 0,
      storage: createExamDraftStorage(makeMemoryBackend().backend),
      saveToServer: serverPut,
      fetchLatestServerDraft: fetchLatest,
    });
    tabA.hydrate(serverSnap, 0);
    tabB.hydrate(serverSnap, 0);

    // Tab B edits Q2 (answer + photo) and syncs first (serverVersion: 0 -> 1)
    tabB.recordEdit({
      answers: { 'item-1': '', 'item-2': 'TabB-Q2-Answer' },
      photos: { 'item-1': '', 'item-2': 'data:image/png;base64,tabB-photo' },
      flags: { 'item-1': false, 'item-2': false },
    });
    assert.equal(await tabB.flush(), true);
    assert.equal(serverVersion, 1);

    // Tab A independently edits Q1 (answer + flag) while still holding draftVersion=0
    let mergedEventCount = 0;
    const tabA2 = new ExamAutoSaveCoordinator({
      examId: 'exam-2tab-diff',
      userId: 'userA',
      itemIds: ['item-1', 'item-2'],
      initialDraftVersion: 0,
      storage,
      saveToServer: serverPut,
      fetchLatestServerDraft: fetchLatest,
      onMergedSnapshot: () => {
        mergedEventCount += 1;
      },
    });
    tabA2.hydrate({ answers: { 'item-1': '', 'item-2': '' }, photos: { 'item-1': '', 'item-2': '' }, flags: { 'item-1': false, 'item-2': false } }, 0);
    tabA2.recordEdit({
      answers: { 'item-1': 'TabA-Q1-Answer', 'item-2': '' },
      photos: { 'item-1': '', 'item-2': '' },
      flags: { 'item-1': true, 'item-2': false },
    });

    const synced = await tabA2.flush();
    assert.equal(synced, true);
    assert.equal(mergedEventCount, 1);
    assert.equal(serverVersion, 2);
    // CRITICAL: Neither Tab A's Q1 nor Tab B's Q2 was clobbered!
    assert.equal(serverSnap.answers['item-1'], 'TabA-Q1-Answer');
    assert.equal(serverSnap.flags['item-1'], true);
    assert.equal(serverSnap.answers['item-2'], 'TabB-Q2-Answer');
    assert.equal(serverSnap.photos['item-2'], 'data:image/png;base64,tabB-photo');
    assert.equal(storage.load('userA', 'exam-2tab-diff'), null);

    // Bounded conflict retry limit: persistent 409 STALE_DRAFT stops after maxConflictRetries without infinite loop
    let persistentAttempts = 0;
    let lastStatus = '';
    const boundedCoord = new ExamAutoSaveCoordinator({
      examId: 'exam-retry-limit',
      userId: 'userA',
      itemIds: ['item-1'],
      initialDraftVersion: 0,
      maxConflictRetries: 2,
      storage,
      saveToServer: async () => {
        persistentAttempts += 1;
        throw new ApiHttpError(409, 'always stale', 'STALE_DRAFT', { draftVersion: persistentAttempts + 1 });
      },
      fetchLatestServerDraft: async () => ({
        status: 'in_progress',
        draftVersion: persistentAttempts + 1,
        draftUpdatedAt: '2026-12-30T10:06:00.000Z',
        snapshot: { answers: { 'item-1': '' }, photos: { 'item-1': '' }, flags: { 'item-1': false } },
      }),
      onStatusChange: (s) => {
        lastStatus = s;
      },
    });
    boundedCoord.recordEdit({ answers: { 'item-1': 'my-work' }, photos: { 'item-1': '' }, flags: { 'item-1': false } });
    const boundedOk = await boundedCoord.flush();
    assert.equal(boundedOk, false);
    assert.equal(persistentAttempts, 3, '1 initial attempt + 2 bounded retries = 3 total attempts');
    assert.equal(lastStatus, 'error');
    assert.equal(storage.load('userA', 'exam-retry-limit')?.answers['item-1'], 'my-work');
  });

  test('Two tabs editing the SAME question simultaneously preserve both sides, prompt user choice, and resolve cleanly', async () => {
    const { backend } = makeMemoryBackend();
    const storage = createExamDraftStorage(backend);

    // Base state: Q1 = "base", Q2 = ""
    const base = {
      answers: { 'item-1': 'base', 'item-2': '' },
      photos: { 'item-1': '', 'item-2': '' },
      flags: { 'item-1': false, 'item-2': false },
    };

    // Server already updated by Tab B: Q1 changed on ALL 3 fields + Q2 added independently
    let serverVersion = 1;
    let serverSnap = {
      answers: { 'item-1': 'TabB-Q1-version', 'item-2': 'TabB-Q2-independent' },
      photos: { 'item-1': 'data:image/png;base64,server-photo', 'item-2': '' },
      flags: { 'item-1': true, 'item-2': false },
    };

    // Sanity check pure 3-way merge helper directly
    const pureRes = mergeExamSnapshotsThreeWay(
      ['item-1', 'item-2'],
      base,
      {
        answers: { 'item-1': 'TabA-Q1-version', 'item-2': '' },
        photos: { 'item-1': 'data:image/png;base64,local-photo', 'item-2': '' },
        flags: { 'item-1': false, 'item-2': false },
      },
      serverSnap
    );
    assert.equal(pureRes.conflicts.length, 1);
    assert.deepEqual(pureRes.conflicts[0].fields, ['answer', 'photo']);
    assert.equal(pureRes.merged.answers['item-2'], 'TabB-Q2-independent');

    let detectedConflicts: Array<{ itemId: string; fields: string[]; local: { answer: string }; server: { answer: string } }> = [];
    let putCalls = 0;

    const coord = new ExamAutoSaveCoordinator({
      examId: 'exam-2tab-same',
      userId: 'userA',
      itemIds: ['item-1', 'item-2'],
      initialDraftVersion: 0,
      storage,
      saveToServer: async (_id, payload) => {
        putCalls += 1;
        if (payload.draftVersion !== serverVersion) {
          throw new ApiHttpError(409, 'stale', 'STALE_DRAFT', { draftVersion: serverVersion });
        }
        serverVersion += 1;
        for (const it of payload.items) {
          serverSnap.answers[it.id as 'item-1' | 'item-2'] = it.userAnswer;
          serverSnap.photos[it.id as 'item-1' | 'item-2'] = it.userImageData;
          serverSnap.flags[it.id as 'item-1' | 'item-2'] = it.flagged;
        }
        return { ok: true, draftVersion: serverVersion, draftUpdatedAt: '2026-12-30T10:10:00.000Z' };
      },
      fetchLatestServerDraft: async () => ({
        status: 'in_progress',
        draftVersion: serverVersion,
        draftUpdatedAt: '2026-12-30T10:09:00.000Z',
        snapshot: {
          answers: { ...serverSnap.answers },
          photos: { ...serverSnap.photos },
          flags: { ...serverSnap.flags },
        },
      }),
      onConflictsDetected: (conflicts) => {
        detectedConflicts = conflicts;
      },
    });
    coord.hydrate(base, 0);

    // Tab A edits Q1 answer + photo (diverging from Tab B!) while NOT editing Q2
    coord.recordEdit({
      answers: { 'item-1': 'TabA-Q1-version', 'item-2': '' },
      photos: { 'item-1': 'data:image/png;base64,local-photo', 'item-2': '' },
      flags: { 'item-1': false, 'item-2': false },
    });

    const firstFlush = await coord.flush();
    assert.equal(firstFlush, false);
    assert.equal(coord.getState().status, 'conflict');
    assert.equal(coord.getState().hasConflicts, true);
    assert.equal(detectedConflicts.length, 1);
    assert.equal(detectedConflicts[0].itemId, 'item-1');
    assert.equal(detectedConflicts[0].local.answer, 'TabA-Q1-version');
    assert.equal(detectedConflicts[0].server.answer, 'TabB-Q1-version');
    // Server was NOT overwritten blindly!
    assert.equal(serverSnap.answers['item-1'], 'TabB-Q1-version');
    assert.equal(putCalls, 1);

    // Attempting to flush before user chooses MUST stay paused in conflict state
    assert.equal(await coord.flush(), false);
    assert.equal(putCalls, 1);

    // User chooses 'merge_text' -> preserves BOTH versions in text, keeps non-conflicting Q2 from Tab B, and syncs!
    const { resolvedSnapshot, synced } = await coord.resolveConflicts({ 'item-1': 'merge_text' });
    assert.equal(synced, true);
    assert.equal(coord.getState().hasConflicts, false);
    assert.equal(coord.getState().status, 'saved');
    assert.ok(resolvedSnapshot.answers['item-1'].includes('TabA-Q1-version'));
    assert.ok(resolvedSnapshot.answers['item-1'].includes('TabB-Q1-version'));
    assert.equal(resolvedSnapshot.answers['item-2'], 'TabB-Q2-independent');
    assert.equal(serverVersion, 2);
    assert.equal(serverSnap.answers['item-2'], 'TabB-Q2-independent');
    assert.equal(storage.load('userA', 'exam-2tab-same'), null);
  });

  test('Offline submit failure preserves answers & resumes auto-save; lost submit response probes server without duplicate submit', async () => {
    const { backend } = makeMemoryBackend();
    const storage = createExamDraftStorage(backend);

    // Scenario A: Offline submit failure -> continue editing -> network recovers -> auto-save & submit succeed
    let online = false;
    let serverSavedAnswer = '';
    let serverVersion = 0;

    const coord = new ExamAutoSaveCoordinator({
      examId: 'exam-offline-submit',
      userId: 'userA',
      itemIds: ['item-1'],
      initialDraftVersion: 0,
      storage,
      saveToServer: async (_id, payload) => {
        if (!online) throw new Error('Failed to fetch');
        serverVersion += 1;
        serverSavedAnswer = payload.items[0].userAnswer;
        return { ok: true, draftVersion: serverVersion, draftUpdatedAt: '2026-12-30T11:00:00.000Z' };
      },
    });
    coord.recordEdit({ answers: { 'item-1': 'before-offline-submit' }, photos: {}, flags: {} });

    const failOutcome = await submitExamSafely({
      examId: 'exam-offline-submit',
      userId: 'userA',
      items: [{ id: 'item-1', userAnswer: 'before-offline-submit', userImageData: '', flagged: false }],
      coordinator: coord,
      storage,
      submitToServer: async () => {
        throw new Error('Network offline');
      },
      fetchExamDetail: async () => {
        throw new Error('Network offline');
      },
    });

    assert.equal(failOutcome.outcome, 'failed_recoverable');
    // CRITICAL: Coordinator is STILL alive & unpaused, and local draft is STILL preserved!
    assert.equal(coord.getState().disposed, false);
    assert.equal(coord.getState().pausedForSubmit, false);
    assert.equal(storage.load('userA', 'exam-offline-submit')?.answers['item-1'], 'before-offline-submit');

    // User continues answering after failed submit!
    coord.recordEdit({ answers: { 'item-1': 'continued-after-failed-submit' }, photos: {}, flags: {} });
    assert.equal(storage.load('userA', 'exam-offline-submit')?.answers['item-1'], 'continued-after-failed-submit');

    // Network recovers -> auto-save works again!
    online = true;
    assert.equal(await coord.flush(), true);
    assert.equal(serverSavedAnswer, 'continued-after-failed-submit');

    // Final submit succeeds -> NOW coordinator is disposed & draft cleared
    const okOutcome = await submitExamSafely({
      examId: 'exam-offline-submit',
      userId: 'userA',
      items: [{ id: 'item-1', userAnswer: 'continued-after-failed-submit', userImageData: '', flagged: false }],
      coordinator: coord,
      storage,
      submitToServer: async () => ({ ok: true }),
      fetchExamDetail: async () => {
        throw new Error('should not be called on success');
      },
    });
    assert.equal(okOutcome.outcome, 'submitted');
    assert.equal(coord.getState().disposed, true);
    assert.equal(storage.load('userA', 'exam-offline-submit'), null);

    // Scenario B: Server actually committed submit (`status: 'graded'`), but client HTTP response was lost!
    const coordLost = new ExamAutoSaveCoordinator({
      examId: 'exam-lost-resp',
      userId: 'userA',
      itemIds: ['item-1'],
      initialDraftVersion: 1,
      storage,
      saveToServer: async () => ({ ok: true, draftVersion: 2, draftUpdatedAt: '2026-12-30T11:05:00.000Z' }),
    });
    coordLost.recordEdit({ answers: { 'item-1': 'final-submit-answer' }, photos: {}, flags: {} });

    let submitAttempts = 0;
    const lostOutcome = await submitExamSafely({
      examId: 'exam-lost-resp',
      userId: 'userA',
      items: [{ id: 'item-1', userAnswer: 'final-submit-answer', userImageData: '', flagged: false }],
      coordinator: coordLost,
      storage,
      submitToServer: async () => {
        submitAttempts += 1;
        throw new Error('socket hang up');
      },
      fetchExamDetail: async () =>
        ({
          id: 'exam-lost-resp',
          status: 'graded',
          earnedScore: 92,
          totalScore: 100,
          items: [],
        }) as unknown as import('../../shared/contracts/index.ts').ExamDetail,
    });

    assert.equal(submitAttempts, 1, 'Must NOT duplicate submit when server already graded exam');
    assert.equal(lostOutcome.outcome, 'already_submitted_on_server');
    assert.equal(coordLost.getState().disposed, true);
    assert.equal(storage.load('userA', 'exam-lost-resp'), null);

    // Also verify real ApiHttpError EXAM_ALREADY_SUBMITTED handling on coordinator
    let submittedNotified = false;
    const coord2 = new ExamAutoSaveCoordinator({
      examId: 'exam-done',
      userId: 'userA',
      itemIds: ['item-1'],
      initialDraftVersion: 1,
      storage,
      saveToServer: async () => {
        throw new ApiHttpError(409, '试卷已交卷', 'EXAM_ALREADY_SUBMITTED', { code: 'EXAM_ALREADY_SUBMITTED' });
      },
      onAlreadySubmitted: () => {
        submittedNotified = true;
      },
    });
    coord2.recordEdit({ answers: { 'item-1': 'late' }, photos: {}, flags: {} });
    await coord2.flush();
    assert.equal(submittedNotified, true);
    assert.equal(storage.load('userA', 'exam-done'), null);
  });

  test('Device clock skew on HTTP PUT /api/exams/:id/progress does not cause false STALE_DRAFT when draftVersion matches', async () => {
    const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'agentUserA', password: 'passwordA1' } });
    assert.equal(loginA.status, 200);
    const tokenA = String(loginA.json.token);

    const coursesRes = await apiReq('GET', '/api/courses', { token: tokenA });
    const courses = coursesRes.json as unknown as Array<{ id: string }>;
    const courseId = courses[0].id;

    const genRes = await apiReq('POST', `/api/exams/course/${courseId}/generate-mock`, {
      token: tokenA,
      body: { sourceMode: 'bank_only', timingMode: 'timed', title: '时钟偏移测试卷' },
    });
    assert.equal(genRes.status, 201);
    const examId = String(genRes.json.id);

    const detail = (await apiReq('GET', `/api/exams/${examId}`, { token: tokenA })).json as {
      items: Array<{ id: string }>;
      draftVersion: number;
    };
    const itemId = detail.items[0].id;

    // Save #1 at draftVersion=0 -> succeeds -> draftVersion=1
    const put1 = await apiReq('PUT', `/api/exams/${examId}/progress`, {
      token: tokenA,
      body: {
        draftVersion: 0,
        items: [{ id: itemId, userAnswer: 'A', userImageData: '', flagged: false }],
      },
    });
    assert.equal(put1.status, 200);
    assert.equal(put1.json.draftVersion, 1);

    // Save #2 with valid draftVersion=1 BUT client clock 2 hours behind server clock -> MUST STILL SUCCEED (200)!
    const skewedPast = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const put2 = await apiReq('PUT', `/api/exams/${examId}/progress`, {
      token: tokenA,
      body: {
        draftVersion: 1,
        clientUpdatedAt: skewedPast,
        items: [{ id: itemId, userAnswer: 'B', userImageData: '', flagged: true }],
      },
    });
    assert.equal(put2.status, 200, `Clock-skewed client with valid draftVersion must succeed, got ${put2.status}`);
    assert.equal(put2.json.draftVersion, 2);

    // Save #3 with actually stale draftVersion=0 -> MUST return 409 STALE_DRAFT with current draftVersion=2
    const putStale = await apiReq('PUT', `/api/exams/${examId}/progress`, {
      token: tokenA,
      body: {
        draftVersion: 0,
        items: [{ id: itemId, userAnswer: 'A', userImageData: '', flagged: false }],
      },
    });
    assert.equal(putStale.status, 409);
    assert.equal(putStale.json.code, 'STALE_DRAFT');
    assert.equal(putStale.json.draftVersion, 2);
  });

  test('[Regression #7] Multi-device exam submit version conflict blocks stale overwrite and preserves newer answers', async () => {
    const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'agentUserA', password: 'passwordA1' } });
    const tokenA = String(loginA.json.token);
    const courses = (await apiReq('GET', '/api/courses', { token: tokenA })).json as unknown as Array<{ id: string }>;
    const courseId = courses[0].id;

    const genRes = await apiReq('POST', `/api/exams/course/${courseId}/generate-mock`, {
      token: tokenA,
      body: { sourceMode: 'bank_only', timingMode: 'timed', title: '多设备交卷冲突测试卷' },
    });
    assert.equal(genRes.status, 201);
    const examId = String(genRes.json.id);

    const detail0 = (await apiReq('GET', `/api/exams/${examId}`, { token: tokenA })).json as {
      items: Array<{ id: string }>;
      draftVersion: number;
    };
    const [item1, item2] = detail0.items;

    // Device B saves newer answers ('A' for both -> full score) bumping draftVersion: 0 -> 1
    const devBSave = await apiReq('PUT', `/api/exams/${examId}/progress`, {
      token: tokenA,
      body: {
        draftVersion: 0,
        items: [
          { id: item1.id, userAnswer: 'A', userImageData: '', flagged: false },
          { id: item2.id, userAnswer: 'A', userImageData: '', flagged: false },
        ],
      },
    });
    assert.equal(devBSave.status, 200);
    assert.equal(devBSave.json.draftVersion, 1);

    // Device A (stale draftVersion=0 with wrong answer 'B') attempts to submit!
    const staleSubmit = await apiReq('POST', `/api/exams/${examId}/submit`, {
      token: tokenA,
      body: {
        draftVersion: 0,
        items: [
          { id: item1.id, userAnswer: 'B', userImageData: '', flagged: false },
          { id: item2.id, userAnswer: 'B', userImageData: '', flagged: false },
        ],
      },
    });
    assert.equal(staleSubmit.status, 409, 'Stale device submit MUST be rejected with 409 STALE_DRAFT');
    assert.equal(staleSubmit.json.code, 'STALE_DRAFT');
    assert.equal(staleSubmit.json.draftVersion, 1);

    // Verify exam is STILL in_progress AND Device B's 'A' answers were NOT overwritten!
    const afterReject = (await apiReq('GET', `/api/exams/${examId}`, { token: tokenA })).json as {
      status: string;
      draftVersion: number;
      items: Array<{ id: string; userAnswer: string }>;
    };
    assert.equal(afterReject.status, 'in_progress');
    assert.equal(afterReject.draftVersion, 1);
    assert.equal(afterReject.items[0].userAnswer, 'A');
    assert.equal(afterReject.items[1].userAnswer, 'A');

    // Verify frontend submitExamSafely handles real 409 STALE_DRAFT cleanly without disposing coordinator or losing draft
    const { backend } = makeMemoryBackend();
    const storage = createExamDraftStorage(backend);
    const coord = new ExamAutoSaveCoordinator({
      examId,
      userId: 'userA',
      itemIds: [item1.id, item2.id],
      initialDraftVersion: 0,
      storage,
      saveToServer: async () => ({ ok: true, draftVersion: 1, draftUpdatedAt: nowIso() }),
    });
    coord.recordEdit({ answers: { [item1.id]: 'B', [item2.id]: 'B' }, photos: {}, flags: {} });

    const conflictOutcome = await submitExamSafely({
      examId,
      userId: 'userA',
      items: [{ id: item1.id, userAnswer: 'B' }],
      draftVersion: 0,
      coordinator: coord,
      storage,
      submitToServer: async () => {
        throw new ApiHttpError(409, 'stale submit', 'STALE_DRAFT', { code: 'STALE_DRAFT', draftVersion: 1 });
      },
      fetchExamDetail: async () => {
        throw new Error('should not need probe on explicit STALE_DRAFT');
      },
    });
    assert.equal(conflictOutcome.outcome, 'draft_conflict');
    assert.equal(conflictOutcome.serverDraftVersion, 1);
    assert.equal(coord.getState().disposed, false);
    assert.equal(coord.getState().pausedForSubmit, false);
    assert.equal(storage.load('userA', examId)?.answers[item1.id], 'B');

    // Now submitting with matching draftVersion=1 succeeds and preserves Device B's 'A' answers -> full 10/10 score!
    const validSubmit = await apiReq('POST', `/api/exams/${examId}/submit`, {
      token: tokenA,
      body: {
        draftVersion: 1,
        items: [
          { id: item1.id, userAnswer: 'A', userImageData: '', flagged: false },
          { id: item2.id, userAnswer: 'A', userImageData: '', flagged: false },
        ],
      },
    });
    assert.equal(validSubmit.status, 200);
    assert.equal(validSubmit.json.status, 'graded');
    assert.equal(validSubmit.json.earnedScore, 10);
  });

  test('[Regression #8] Refreshing while exam is in submitted grading state recovers read-only progress and transitions cleanly to graded', async () => {
    const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'agentUserA', password: 'passwordA1' } });
    const tokenA = String(loginA.json.token);
    const courses = (await apiReq('GET', '/api/courses', { token: tokenA })).json as unknown as Array<{ id: string }>;
    const courseId = courses[0].id;

    const genRes = await apiReq('POST', `/api/exams/course/${courseId}/generate-mock`, {
      token: tokenA,
      body: { sourceMode: 'bank_only', timingMode: 'timed', title: '阅卷中刷新恢复测试卷' },
    });
    assert.equal(genRes.status, 201);
    const examId = String(genRes.json.id);

    const detail0 = (await apiReq('GET', `/api/exams/${examId}`, { token: tokenA })).json as {
      items: Array<{ id: string }>;
    };
    const [item1, item2] = detail0.items;

    // Simulate mid-grading `submitted` state (e.g. client refreshed while AI was grading item 2!)
    db.prepare("UPDATE exams SET status = 'submitted', submitted_at = ? WHERE id = ?").run(nowIso(), examId);
    db.prepare(
      "UPDATE exam_items SET user_answer = 'A', grading_status = 'graded', is_correct = 1, earned_score = 5 WHERE id = ?"
    ).run(item1.id);
    db.prepare("UPDATE exam_items SET user_answer = 'A', grading_status = 'not_graded' WHERE id = ?").run(item2.id);

    // 1) Page refresh GET /api/exams/:id returns read-only `submitted` status with live per-item progress (1/2 graded)
    const midDetail = await apiReq('GET', `/api/exams/${examId}`, { token: tokenA });
    assert.equal(midDetail.status, 200);
    assert.equal(midDetail.json.status, 'submitted');
    const midItems = midDetail.json.items as Array<{ id: string; gradingStatus: string; earnedScore: number | null }>;
    assert.equal(midItems[0].gradingStatus, 'graded');
    assert.equal(midItems[0].earnedScore, 5);
    assert.equal(midItems[1].gradingStatus, 'not_graded');

    // 2) Late draft save during `submitted` MUST be blocked with 409 EXAM_ALREADY_SUBMITTED!
    const lateSave = await apiReq('PUT', `/api/exams/${examId}/progress`, {
      token: tokenA,
      body: {
        draftVersion: 0,
        items: [{ id: item2.id, userAnswer: 'B', userImageData: '', flagged: false }],
      },
    });
    assert.equal(lateSave.status, 409);
    assert.equal(lateSave.json.code, 'EXAM_ALREADY_SUBMITTED');

    // 3) Frontend submitExamSafely probing a `submitted` exam after a dropped response clears draft & stops duplicate submit
    const { backend } = makeMemoryBackend();
    const storage = createExamDraftStorage(backend);
    const coord = new ExamAutoSaveCoordinator({
      examId,
      userId: 'userA',
      itemIds: [item1.id, item2.id],
      initialDraftVersion: 0,
      storage,
      saveToServer: async () => ({ ok: true, draftVersion: 1, draftUpdatedAt: nowIso() }),
    });
    coord.recordEdit({ answers: { [item1.id]: 'A', [item2.id]: 'A' }, photos: {}, flags: {} });

    const probeOutcome = await submitExamSafely({
      examId,
      userId: 'userA',
      items: [{ id: item1.id, userAnswer: 'A' }],
      coordinator: coord,
      storage,
      submitToServer: async () => {
        throw new Error('network dropped after submit accepted');
      },
      fetchExamDetail: async () => midDetail.json as unknown as import('../../shared/contracts/index.ts').ExamDetail,
    });
    assert.equal(probeOutcome.outcome, 'already_submitted_on_server');
    assert.equal(probeOutcome.serverDetail.status, 'submitted');
    assert.equal(coord.getState().disposed, true);
    assert.equal(storage.load('userA', examId), null);

    // 4) Resuming/completing grading of remaining item 2 transitions exam cleanly to `graded` without overwriting saved answers
    const finishRes = await apiReq('POST', `/api/exams/${examId}/submit`, {
      token: tokenA,
      body: {
        items: [{ id: item2.id, userAnswer: 'B' }], // MUST BE IGNORED because exam is already `submitted`!
      },
    });
    assert.equal(finishRes.status, 200);
    assert.equal(finishRes.json.status, 'graded');
    assert.equal(finishRes.json.earnedScore, 10, 'Saved answer A on item2 must not be overwritten during submitted recovery');

    const finalDetail = await apiReq('GET', `/api/exams/${examId}`, { token: tokenA });
    assert.equal(finalDetail.status, 200);
    assert.equal(finalDetail.json.status, 'graded');
    assert.equal(finalDetail.json.earnedScore, 10);
  });

  test('[Round 4 #5] Mock exam submit carrying answers without draftVersion is rejected with 409 DRAFT_VERSION_REQUIRED and never overwrites server draft', async () => {
    const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'agentUserA', password: 'passwordA1' } });
    const tokenA = String(loginA.json.token);
    const courses = (await apiReq('GET', '/api/courses', { token: tokenA })).json as unknown as Array<{ id: string }>;
    const courseId = courses[0].id;

    const genRes = await apiReq('POST', `/api/exams/course/${courseId}/generate-mock`, {
      token: tokenA,
      body: { sourceMode: 'bank_only', timingMode: 'timed', title: '无版本号交卷拦截测试卷' },
    });
    assert.equal(genRes.status, 201);
    const examId = String(genRes.json.id);

    const detail0 = (await apiReq('GET', `/api/exams/${examId}`, { token: tokenA })).json as {
      items: Array<{ id: string }>;
    };
    const [item1, item2] = detail0.items;

    // Save newer draft on Device B (draftVersion: 0 -> 1)
    const putB = await apiReq('PUT', `/api/exams/${examId}/progress`, {
      token: tokenA,
      body: {
        draftVersion: 0,
        items: [
          { id: item1.id, userAnswer: 'A', userImageData: '', flagged: false },
          { id: item2.id, userAnswer: 'A', userImageData: '', flagged: false },
        ],
      },
    });
    assert.equal(putB.status, 200);
    assert.equal(putB.json.draftVersion, 1);

    // Legacy client calls /submit with full items BUT omits draftVersion!
    const missingVerSubmit = await apiReq('POST', `/api/exams/${examId}/submit`, {
      token: tokenA,
      body: {
        items: [
          { id: item1.id, userAnswer: 'B', userImageData: '', flagged: false },
          { id: item2.id, userAnswer: 'B', userImageData: '', flagged: false },
        ],
      },
    });
    assert.equal(missingVerSubmit.status, 409, 'Submit carrying answers without draftVersion MUST return 409');
    assert.equal(missingVerSubmit.json.code, 'DRAFT_VERSION_REQUIRED');
    assert.equal(missingVerSubmit.json.resyncRequired, true);
    assert.equal(missingVerSubmit.json.draftVersion, 1);

    // Verify exam is STILL in_progress and Device B's 'A' answers were NOT overwritten!
    const checkAfter = (await apiReq('GET', `/api/exams/${examId}`, { token: tokenA })).json as {
      status: string;
      draftVersion: number;
      items: Array<{ userAnswer: string }>;
    };
    assert.equal(checkAfter.status, 'in_progress');
    assert.equal(checkAfter.draftVersion, 1);
    assert.equal(checkAfter.items[0].userAnswer, 'A');
    assert.equal(checkAfter.items[1].userAnswer, 'A');

    // Frontend submitExamSafely handles real 409 DRAFT_VERSION_REQUIRED as recoverable draft_conflict
    const { backend } = makeMemoryBackend();
    const storage = createExamDraftStorage(backend);
    const coord = new ExamAutoSaveCoordinator({
      examId,
      userId: 'userA',
      itemIds: [item1.id, item2.id],
      initialDraftVersion: 0,
      storage,
      saveToServer: async () => ({ ok: true, draftVersion: 1, draftUpdatedAt: nowIso() }),
    });
    coord.recordEdit({ answers: { [item1.id]: 'B', [item2.id]: 'B' }, photos: {}, flags: {} });

    const out = await submitExamSafely({
      examId,
      userId: 'userA',
      items: [{ id: item1.id, userAnswer: 'B' }],
      coordinator: coord,
      storage,
      submitToServer: async () => {
        throw new ApiHttpError(409, 'version required', 'DRAFT_VERSION_REQUIRED', {
          code: 'DRAFT_VERSION_REQUIRED',
          draftVersion: 1,
        });
      },
      fetchExamDetail: async () => {
        throw new Error('should not probe on explicit DRAFT_VERSION_REQUIRED');
      },
    });
    assert.equal(out.outcome, 'draft_conflict');
    assert.equal(out.serverDraftVersion, 1);
    assert.equal(coord.getState().disposed, false);
  });

  test('[Round 4 #6, #7 & #8b] Server restart recovers interrupted grading jobs without duplicate billing/attempts, escalates exhausted jobs to pending_grade, and isolates multi-account exams', async () => {
    const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'agentUserA', password: 'passwordA1' } });
    const loginB = await apiReq('POST', '/api/auth/login', { body: { username: 'agentUserB', password: 'passwordB1' } });
    const tokenA = String(loginA.json.token);
    const tokenB = String(loginB.json.token);
    const userA = loginA.json.user as { id: string };
    const userB = loginB.json.user as { id: string };
    const courses = (await apiReq('GET', '/api/courses', { token: tokenA })).json as unknown as Array<{ id: string }>;
    const courseId = courses[0].id;

    // Seed two subjective questions for testing real AI grading calls on restart recovery
    const now = nowIso();
    const subjQ1 = 'arch-subj-q-1';
    const subjQ2 = 'arch-subj-q-2';
    db.prepare(`
      INSERT OR IGNORE INTO questions (id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json, explanation, knowledge_points_json, tags_json, verified_status, scope_status, is_ai_generated, owner_user_id, created_at)
      VALUES (?, ?, NULL, 'textbook_bank', 'short_answer', 'medium', '简述虚拟内存分页机制', '[]', '通过页表将逻辑地址映射到物理页框', '["页表映射(5分)"]', '标准解析', '[]', '[]', 'human_verified', 'in_scope', 0, NULL, ?)
    `).run(subjQ1, courseId, now);
    db.prepare(`
      INSERT OR IGNORE INTO questions (id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json, explanation, knowledge_points_json, tags_json, verified_status, scope_status, is_ai_generated, owner_user_id, created_at)
      VALUES (?, ?, NULL, 'textbook_bank', 'short_answer', 'medium', '简述死锁的四个必要条件', '[]', '互斥、占有并等待、非抢占、循环等待', '["四个条件(5分)"]', '标准解析', '[]', '[]', 'human_verified', 'in_scope', 0, NULL, ?)
    `).run(subjQ2, courseId, now);

    // Local mock OpenAI server counting EVERY grading request & returning valid subjective grade JSON (ZERO paid API calls!)
    let llmGradeCalls = 0;
    let llmSummaryCalls = 0;
    const mockGradeServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          messages?: Array<{ content?: string }>;
        };
        const userText = String(body.messages?.[1]?.content || '');
        const isSummary = userText.includes('考后诊断与提分处方');
        if (isSummary) {
          llmSummaryCalls += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `mock-sum-${llmSummaryCalls}`,
              model: 'deepseek-chat',
              usage: { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90 },
              choices: [{ message: { content: '恢复完成后的考后诊断报告' } }],
            })
          );
          return;
        }
        llmGradeCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `mock-grade-${llmGradeCalls}`,
            model: 'deepseek-chat',
            usage: { prompt_tokens: 100, completion_tokens: 60, total_tokens: 160 },
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    earnedScore: 4,
                    isCorrect: true,
                    feedbackMarkdown: '回答准确',
                    rubricBreakdown: [{ point: '要点', earned: 4, max: 5, comment: '基本完整' }],
                    knowledgeReviewMarkdown: '复习建议',
                  }),
                },
              },
            ],
          })
        );
      });
    });

    await new Promise<void>((resolve) => mockGradeServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockGradeServer.address();
    assert.ok(addr && typeof addr === 'object');
    setSetting('apiBaseUrl', `http://127.0.0.1:${addr.port}/v1`);
    setSetting('apiKey', 'local-mock-key');
    setSetting('modelName', 'deepseek-chat');

    try {
      // Seed interrupted submitted exam for User A:
      // - Item A1: ALREADY graded (5/5) + attempt already in question_attempts (MUST BE SKIPPED!)
      // - Item A2: ALREADY manual_graded (4/5) + attempt already in question_attempts (MUST BE SKIPPED!)
      // - Item A3: NOT graded yet (subjQ2) -> ONLY this item should trigger an AI grading call!
      const examAId = 'exam-restart-userA';
      const itemA1 = 'item-restart-A1';
      const itemA2 = 'item-restart-A2';
      const itemA3 = 'item-restart-A3';
      db.prepare(`
        INSERT INTO exams (id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score, status, ai_summary_markdown, started_at, submitted_at, grading_job_status, grading_started_at, grading_heartbeat_at, grading_retry_count, grading_last_error)
        VALUES (?, ?, ?, '重启恢复测试卷A', 'mock_exam', '{}', 60, 15, NULL, 'submitted', '', ?, ?, 'running', ?, ?, 0, '')
      `).run(examAId, userA.id, courseId, now, now, now, now);
      db.prepare(`
        INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score, ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown, flagged, mastered_mistake, grading_status, grading_error)
        VALUES
          (?, ?, 'arch-q-1', 0, 5, 'A', 1, 5, '已阅客观题', '[]', '', 0, 0, 'graded', ''),
          (?, ?, ?, 1, 5, '人工已评答卷', 1, 4, '人工自评', '[]', '', 0, 0, 'manual_graded', ''),
          (?, ?, ?, 2, 5, '互斥条件、占有且等待、不可抢占以及循环等待', NULL, NULL, '', '[]', '', 0, 0, 'not_graded', '')
      `).run(itemA1, examAId, itemA2, examAId, subjQ1, itemA3, examAId, subjQ2);
      db.prepare(`
        INSERT INTO question_attempts (id, user_id, course_id, question_id, exam_id, exam_item_id, source_mode, score_ratio, earned_score, max_score, is_correct, difficulty, grading_status, attempted_at, shanghai_date)
        VALUES
          ('att-item-restart-A1', ?, ?, 'arch-q-1', ?, ?, 'mock_exam', 1.0, 5, 5, 1, 'medium', 'graded', ?, '2026-12-30'),
          ('att-item-restart-A2', ?, ?, ?, ?, ?, 'mock_exam', 0.8, 4, 5, 1, 'medium', 'manual_graded', ?, '2026-12-30')
      `).run(userA.id, courseId, examAId, itemA1, now, userA.id, courseId, subjQ1, examAId, itemA2, now);

      // Seed interrupted submitted exam for User B concurrently on the same shared course (1 not_graded subjective item)
      const examBId = 'exam-restart-userB';
      const itemB1 = 'item-restart-B1';
      db.prepare(`
        INSERT INTO exams (id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score, status, ai_summary_markdown, started_at, submitted_at, grading_job_status, grading_started_at, grading_heartbeat_at, grading_retry_count, grading_last_error)
        VALUES (?, ?, ?, '重启恢复测试卷B', 'mock_exam', '{}', 60, 5, NULL, 'submitted', '', ?, ?, 'running', ?, ?, 0, '')
      `).run(examBId, userB.id, courseId, now, now, now, now);
      db.prepare(`
        INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score, ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown, flagged, mastered_mistake, grading_status, grading_error)
        VALUES (?, ?, ?, 0, 5, '用户B的页表答案', NULL, NULL, '', '[]', '', 0, 0, 'not_graded', '')
      `).run(itemB1, examBId, subjQ1);

      // Seed an exhausted exam for User A (`grading_retry_count = 3 >= maxRetries`) -> MUST escalate to pending_grade (never 0 score!)
      const examExhaustedId = 'exam-restart-exhausted';
      const itemEx1 = 'item-restart-Ex1';
      db.prepare(`
        INSERT INTO exams (id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score, status, ai_summary_markdown, started_at, submitted_at, grading_job_status, grading_started_at, grading_heartbeat_at, grading_retry_count, grading_last_error)
        VALUES (?, ?, ?, '超限转人工测试卷', 'mock_exam', '{}', 60, 5, NULL, 'submitted', '', ?, ?, 'recovering', ?, ?, 3, '多次异常')
      `).run(examExhaustedId, userA.id, courseId, now, now, now, now);
      db.prepare(`
        INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score, ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown, flagged, mastered_mistake, grading_status, grading_error)
        VALUES (?, ?, ?, 0, 5, '未批改答案', NULL, NULL, '', '[]', '', 0, 0, 'not_graded', '')
      `).run(itemEx1, examExhaustedId, subjQ2);

      const logsBeforeA = (
        db.prepare("SELECT COUNT(*) AS c FROM ai_usage_logs WHERE user_id = ? AND feature = 'subjective_grade'").get(userA.id) as { c: number }
      ).c;
      const logsBeforeB = (
        db.prepare("SELECT COUNT(*) AS c FROM ai_usage_logs WHERE user_id = ? AND feature = 'subjective_grade'").get(userB.id) as { c: number }
      ).c;

      // Simulate server restart recovery sweep!
      const recSummary = await recoverInterruptedExamGradingJobs({ forceOnStartup: true, maxRetries: 3 });
      assert.equal(recSummary.recovered, 2, 'Both User A and User B interrupted exams should recover');
      assert.equal(recSummary.escalatedToManual, 1, 'Exhausted exam should cleanly escalate to manual pending_grade');
      assert.equal(llmGradeCalls, 2, 'ONLY the 2 ungraded items (A3 + B1) should call LLM; A1(graded) & A2(manual_graded) MUST be skipped!');

      // Verify User A's recovered exam: 5 + 4 + 4 = 13/15, grading_job_status='completed', 3 attempts total (NO duplicates!)
      const detailA = await apiReq('GET', `/api/exams/${examAId}`, { token: tokenA });
      assert.equal(detailA.status, 200);
      assert.equal(detailA.json.status, 'graded');
      assert.equal(detailA.json.earnedScore, 13);
      assert.equal((detailA.json.gradingProgress as { jobStatus: string; retryCount: number }).jobStatus, 'completed');
      assert.equal((detailA.json.gradingProgress as { retryCount: number }).retryCount, 1);

      const attCountA = (
        db.prepare('SELECT COUNT(*) AS c FROM question_attempts WHERE exam_id = ? AND user_id = ?').get(examAId, userA.id) as { c: number }
      ).c;
      assert.equal(attCountA, 3, 'Must have exactly 3 attempts (1 per item), zero duplicate attempts on restart recovery');

      // Verify per-user billing isolation: User A billed ONLY +1 subjective_grade (A3), User B billed ONLY +1 subjective_grade (B1)!
      const logsAfterA = (
        db.prepare("SELECT COUNT(*) AS c FROM ai_usage_logs WHERE user_id = ? AND feature = 'subjective_grade'").get(userA.id) as { c: number }
      ).c;
      const logsAfterB = (
        db.prepare("SELECT COUNT(*) AS c FROM ai_usage_logs WHERE user_id = ? AND feature = 'subjective_grade'").get(userB.id) as { c: number }
      ).c;
      assert.equal(logsAfterA, logsBeforeA + 1, 'User A must be billed exactly once for item A3 only');
      assert.equal(logsAfterB, logsBeforeB + 1, 'User B must be billed exactly once for item B1 only');

      // Verify User B's exam recovered independently & User A cannot access User B's exam
      const detailB = await apiReq('GET', `/api/exams/${examBId}`, { token: tokenB });
      assert.equal(detailB.status, 200);
      assert.equal(detailB.json.status, 'graded');
      assert.equal(detailB.json.earnedScore, 4);
      const crossAccess = await apiReq('GET', `/api/exams/${examBId}`, { token: tokenA });
      assert.ok(crossAccess.status === 403 || crossAccess.status === 404);

      // Verify exhausted exam escalated cleanly to partially_graded + pending_grade (NOT 0 score!)
      const detailEx = await apiReq('GET', `/api/exams/${examExhaustedId}`, { token: tokenA });
      assert.equal(detailEx.status, 200);
      assert.equal(detailEx.json.status, 'partially_graded');
      assert.equal((detailEx.json.gradingProgress as { jobStatus: string; pendingItems: number }).jobStatus, 'needs_manual_review');
      assert.equal((detailEx.json.gradingProgress as { pendingItems: number }).pendingItems, 1);
      assert.equal((detailEx.json.items as Array<{ gradingStatus: string; earnedScore: number | null }>)[0].gradingStatus, 'pending_grade');
      assert.equal((detailEx.json.items as Array<{ earnedScore: number | null }>)[0].earnedScore, null);

      // Running recovery a second time MUST be a complete no-op (0 calls, 0 duplicate stats, 0 extra billing!)
      const secondSweep = await recoverInterruptedExamGradingJobs({ forceOnStartup: true, maxRetries: 3 });
      assert.equal(secondSweep.scanned, 0);
      assert.equal(llmGradeCalls, 2);
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS c FROM question_attempts WHERE exam_id = ?').get(examAId) as { c: number }).c,
        3
      );
    } finally {
      await new Promise<void>((resolve) => mockGradeServer.close(() => resolve()));
    }
  });

  test('[Round 5] Slow AI model timeout genuinely aborts upstream HTTP for item grading & exam summary, stops retries, frees AI slots, keeps pending_grade (never 0), logs unknown cost, and regrades cleanly', async () => {
    const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'agentUserA', password: 'passwordA1' } });
    const userA = loginA.json.user as { id: string };
    const tokenA = String(loginA.json.token);
    const courses = (await apiReq('GET', '/api/courses', { token: tokenA })).json as unknown as Array<{ id: string }>;
    const courseId = courses[0].id;
    const now = nowIso();

    const subjQId = 'arch-slow-subj-q';
    db.prepare(`
      INSERT OR IGNORE INTO questions (id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json, explanation, knowledge_points_json, tags_json, verified_status, scope_status, is_ai_generated, owner_user_id, created_at)
      VALUES (?, ?, NULL, 'textbook_bank', 'short_answer', 'medium', '简述TCP三次握手过程', '[]', 'SYN -> SYN+ACK -> ACK', '["三次握手报文(5分)"]', '标准解析', '[]', '[]', 'human_verified', 'in_scope', 0, NULL, ?)
    `).run(subjQId, courseId, now);

    type MockMode = 'slow_hang' | 'fast_ok' | 'transient_503';
    let mode: MockMode = 'slow_hang';
    let gradeRequests = 0;
    let gradeAborted = 0;
    let summaryRequests = 0;
    let summaryAborted = 0;
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();

    const slowMockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          messages?: Array<{ content?: string }>;
        };
        const userText = String(body.messages?.[1]?.content || '');
        const isSummary = userText.includes('考后诊断与提分处方');
        if (isSummary) summaryRequests += 1;
        else gradeRequests += 1;

        req.on('close', () => {
          if (!res.writableEnded) {
            if (isSummary) summaryAborted += 1;
            else gradeAborted += 1;
          }
        });

        if (mode === 'transient_503') {
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('Upstream overloaded');
          return;
        }

        if (mode === 'fast_ok') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `fast-${Date.now()}`,
              model: 'deepseek-chat',
              usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
              choices: [
                {
                  message: {
                    content: isSummary
                      ? '快速考后诊断报告'
                      : JSON.stringify({
                          earnedScore: 4,
                          isCorrect: true,
                          feedbackMarkdown: '三次握手描述准确',
                          rubricBreakdown: [{ point: '三次握手', earned: 4, max: 5, comment: '清晰' }],
                          knowledgeReviewMarkdown: '复习建议',
                        }),
                  },
                },
              ],
            })
          );
          return;
        }

        // mode === 'slow_hang': stall 1500ms so 120ms timeout must genuinely abort socket before response
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'late-never-accepted',
                model: 'deepseek-chat',
                usage: { prompt_tokens: 99, completion_tokens: 99, total_tokens: 198 },
                choices: [{ message: { content: JSON.stringify({ earnedScore: 5, isCorrect: true, feedbackMarkdown: 'late' }) } }],
              })
            );
          }
        }, 1500);
        activeTimers.add(timer);
        req.on('close', () => {
          clearTimeout(timer);
          activeTimers.delete(timer);
        });
      });
    });

    await new Promise<void>((resolve) => slowMockServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = slowMockServer.address();
    assert.ok(addr && typeof addr === 'object');
    setSetting('apiBaseUrl', `http://127.0.0.1:${addr.port}/v1`);
    setSetting('apiKey', 'local-mock-key');
    setSetting('modelName', 'deepseek-chat');

    try {
      // === Scenario A: Single-item subjective grading times out -> real TCP abort, pending_grade (NOT 0), slot=0, cost=null ===
      const examSlowItemId = 'exam-slow-item-1';
      const itemSlowId = 'item-slow-1';
      db.prepare(`
        INSERT INTO exams (id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score, status, ai_summary_markdown, started_at, submitted_at, draft_version)
        VALUES (?, ?, ?, '慢模型单题超时测试卷', 'mock_exam', '{}', 60, 5, NULL, 'in_progress', '', ?, NULL, 0)
      `).run(examSlowItemId, userA.id, courseId, now);
      db.prepare(`
        INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score, ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown, flagged, mastered_mistake, grading_status, grading_error)
        VALUES (?, ?, ?, 0, 5, '客户端发送SYN，服务端回复SYN+ACK，客户端再发ACK完成连接', NULL, NULL, '', '[]', '', 0, 0, 'not_graded', '')
      `).run(itemSlowId, examSlowItemId, subjQId);

      const timeoutLogsBefore = (
        db.prepare("SELECT COUNT(*) AS c FROM ai_usage_logs WHERE user_id = ? AND status = 'timeout'").get(userA.id) as { c: number }
      ).c;

      mode = 'slow_hang';
      const subRes = await submitExamForUser(
        userA.id,
        examSlowItemId,
        [{ id: itemSlowId, userAnswer: '客户端发送SYN，服务端回复SYN+ACK，客户端再发ACK完成连接' }],
        { draftVersion: 0, itemTimeoutMs: 120, summaryTimeoutMs: 120 }
      );
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(subRes.status, 'partially_graded');
      assert.equal(subRes.pendingCount, 1);
      assert.equal(gradeRequests, 1, 'Must NOT retry after timeout abort');
      assert.equal(gradeAborted, 1, 'Underlying HTTP connection must be aborted on timeout');
      assert.equal(getAiQueueStats().active, 0, 'AI concurrency slot must be released immediately after timeout');

      // Item MUST be pending_grade with earnedScore=null (NEVER false 0!)
      const itemRow = db
        .prepare('SELECT grading_status, earned_score, grading_error FROM exam_items WHERE id = ?')
        .get(itemSlowId) as { grading_status: string; earned_score: number | null; grading_error: string };
      assert.equal(itemRow.grading_status, 'pending_grade');
      assert.equal(itemRow.earned_score, null);
      assert.ok(itemRow.grading_error.includes('超时'));

      // Usage log records status='timeout' with unknown tokens & null cost
      const timeoutLog = db
        .prepare("SELECT status, feature, total_tokens, estimated_cost, usage_source FROM ai_usage_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 1")
        .get(userA.id) as {
        status: string;
        feature: string;
        total_tokens: number | null;
        estimated_cost: number | null;
        usage_source: string;
      };
      assert.equal(timeoutLog.status, 'timeout');
      assert.equal(timeoutLog.feature, 'subjective_grade');
      assert.equal(timeoutLog.total_tokens, null);
      assert.equal(timeoutLog.estimated_cost, null);
      assert.equal(timeoutLog.usage_source, 'unknown');
      assert.equal(
        (db.prepare("SELECT COUNT(*) AS c FROM ai_usage_logs WHERE user_id = ? AND status = 'timeout'").get(userA.id) as { c: number }).c,
        timeoutLogsBefore + 1
      );

      // === Scenario B: Re-grade timed-out pending_grade item once model recovers -> clean score, zero duplicate attempts ===
      mode = 'fast_ok';
      const regradeRes = await regradeExamPendingItemsForUser(userA.id, examSlowItemId, itemSlowId, {
        itemTimeoutMs: 2000,
      });
      assert.equal(regradeRes.regraded, 1);
      assert.equal(regradeRes.stillPending, 0);
      assert.equal(regradeRes.status, 'graded');
      assert.equal(regradeRes.earnedScore, 4);

      const attCountAfterRegrade = (
        db.prepare('SELECT COUNT(*) AS c FROM question_attempts WHERE exam_item_id = ?').get(itemSlowId) as { c: number }
      ).c;
      assert.equal(attCountAfterRegrade, 1, 'Re-grading pending_grade item must update attempt in place without duplicates');

      const successLog = db
        .prepare("SELECT status, total_tokens, usage_source FROM ai_usage_logs WHERE user_id = ? AND feature = 'subjective_grade' ORDER BY created_at DESC LIMIT 1")
        .get(userA.id) as { status: string; total_tokens: number | null; usage_source: string };
      assert.equal(successLog.status, 'success');
      assert.equal(successLog.total_tokens, 120);
      assert.equal(successLog.usage_source, 'provider_usage');

      // Calling regrade again without itemId (onlyPending=true) is a complete no-op (0 extra LLM calls!)
      const callsBeforeNoop = gradeRequests;
      const noopRegrade = await regradeExamPendingItemsForUser(userA.id, examSlowItemId);
      assert.equal(noopRegrade.regraded, 0);
      assert.equal(gradeRequests, callsBeforeNoop);

      // === Scenario C: Whole-exam AI summary slow timeout -> aborts summary HTTP, keeps objective score & fallback summary ===
      const examSlowSumId = 'exam-slow-summary-1';
      const itemObjId = 'item-slow-sum-obj-1';
      db.prepare(`
        INSERT INTO exams (id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score, status, ai_summary_markdown, started_at, submitted_at, draft_version)
        VALUES (?, ?, ?, '慢模型整卷总结超时测试卷', 'mock_exam', '{}', 60, 5, NULL, 'in_progress', '', ?, NULL, 0)
      `).run(examSlowSumId, userA.id, courseId, now);
      db.prepare(`
        INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score, ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown, flagged, mastered_mistake, grading_status, grading_error)
        VALUES (?, ?, 'arch-q-1', 0, 5, 'A', NULL, NULL, '', '[]', '', 0, 0, 'not_graded', '')
      `).run(itemObjId, examSlowSumId);

      mode = 'slow_hang';
      const sumTimeoutRes = await submitExamForUser(
        userA.id,
        examSlowSumId,
        [{ id: itemObjId, userAnswer: 'A' }],
        { draftVersion: 0, itemTimeoutMs: 1000, summaryTimeoutMs: 120 }
      );
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(sumTimeoutRes.status, 'graded');
      assert.equal(sumTimeoutRes.earnedScore, 5);
      assert.equal(summaryRequests, 1);
      assert.equal(summaryAborted, 1, 'Slow exam AI summary request must be genuinely aborted on timeout');
      assert.equal(getAiQueueStats().active, 0, 'AI slot must be released after summary timeout');

      const sumLog = db
        .prepare("SELECT status, feature, total_tokens, estimated_cost FROM ai_usage_logs WHERE user_id = ? AND feature = 'exam_grade' ORDER BY created_at DESC LIMIT 1")
        .get(userA.id) as { status: string; feature: string; total_tokens: number | null; estimated_cost: number | null };
      assert.equal(sumLog.status, 'timeout');
      assert.equal(sumLog.total_tokens, null);
      assert.equal(sumLog.estimated_cost, null);

      const sumExamDetail = await apiReq('GET', `/api/exams/${examSlowSumId}`, { token: tokenA });
      assert.ok(String(sumExamDetail.json.aiSummaryMarkdown).includes('5 / 5'), 'Deterministic fallback summary must be preserved');

      // === Scenario D: Transient 503 retry backoff MUST abort immediately on timeout without sending retry #2 ===
      const exam503Id = 'exam-503-backoff-abort';
      const item503Id = 'item-503-1';
      db.prepare(`
        INSERT INTO exams (id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score, status, ai_summary_markdown, started_at, submitted_at, draft_version)
        VALUES (?, ?, ?, '503退避取消测试卷', 'mock_exam', '{}', 60, 5, NULL, 'in_progress', '', ?, NULL, 0)
      `).run(exam503Id, userA.id, courseId, now);
      db.prepare(`
        INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score, ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown, flagged, mastered_mistake, grading_status, grading_error)
        VALUES (?, ?, ?, 0, 5, 'TCP三次握手', NULL, NULL, '', '[]', '', 0, 0, 'not_graded', '')
      `).run(item503Id, exam503Id, subjQId);

      const reqsBefore503 = gradeRequests;
      mode = 'transient_503';
      const started503 = Date.now();
      const res503 = await submitExamForUser(
        userA.id,
        exam503Id,
        [{ id: item503Id, userAnswer: 'TCP三次握手' }],
        { draftVersion: 0, itemTimeoutMs: 120 }
      );
      const elapsed503 = Date.now() - started503;

      assert.equal(res503.status, 'partially_graded');
      assert.equal(res503.pendingCount, 1);
      assert.equal(gradeRequests, reqsBefore503 + 1, 'Timeout during 503 retry backoff must cancel retry #2 immediately');
      assert.ok(elapsed503 < 600, `Expected immediate abort around 120ms (not 800ms+ retry sleep), took ${elapsed503}ms`);
      assert.equal(getAiQueueStats().active, 0);
    } finally {
      for (const t of activeTimers) clearTimeout(t);
      await new Promise<void>((resolve) => slowMockServer.close(() => resolve()));
    }
  });
});

describe('Round 3 #5: End-to-End AI Agent AbortSignal Propagation Across Real HTTP LLM Call Chain', () => {
  test('Aborting an AI-generating Agent tool cancels upstream HTTP request, writes 0 questions to DB, logs aborted usage with null cost, and releases AI slot', async () => {
    let upstreamRequests = 0;
    let upstreamAborted = false;

    // Local mock OpenAI-compatible HTTP server (ZERO real paid API calls!)
    const mockLlmServer = http.createServer((req, res) => {
      upstreamRequests += 1;
      req.on('close', () => {
        if (!res.writableEnded) {
          upstreamAborted = true;
        }
      });
      // Hold response open long enough for mid-flight cancellation
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'mock-late-resp',
              model: 'deepseek-chat',
              usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      questions: [
                        {
                          stem: '不应该落库的取消题',
                          options: ['A.1', 'B.2'],
                          answer: 'A',
                          explanation: '解析',
                        },
                      ],
                    }),
                  },
                },
              ],
            })
          );
        }
      }, 1200);
      req.on('close', () => clearTimeout(timer));
    });

    await new Promise<void>((resolve) => mockLlmServer.listen(0, '127.0.0.1', () => resolve()));
    const mockAddr = mockLlmServer.address();
    assert.ok(mockAddr && typeof mockAddr === 'object');
    const mockBaseUrl = `http://127.0.0.1:${mockAddr.port}/v1`;

    try {
      // Point isolated test DB's AI settings to local mock server
      setSetting('apiBaseUrl', mockBaseUrl);
      setSetting('apiKey', 'local-mock-key');
      setSetting('modelName', 'deepseek-chat');

      const loginA = await apiReq('POST', '/api/auth/login', { body: { username: 'agentUserA', password: 'passwordA1' } });
      const userA = loginA.json.user as { id: string; username: string; displayName: string; role: 'student' };
      const tokenA = String(loginA.json.token);
      const courses = (await apiReq('GET', '/api/courses', { token: tokenA })).json as unknown as Array<{ id: string }>;
      const courseId = courses[0].id;

      const beforeQuestions = (db.prepare('SELECT COUNT(*) AS cnt FROM questions').get() as { cnt: number }).cnt;
      const beforeAbortedLogs = (
        db.prepare("SELECT COUNT(*) AS cnt FROM ai_usage_logs WHERE user_id = ? AND status = 'aborted'").get(userA.id) as {
          cnt: number;
        }
      ).cnt;
      const beforeSuccessLogs = (
        db.prepare("SELECT COUNT(*) AS cnt FROM ai_usage_logs WHERE user_id = ? AND status = 'success'").get(userA.id) as {
          cnt: number;
        }
      ).cnt;

      // 1) Programmatic AbortController cancellation through runAgentTool -> question.service -> llm.chatJSON -> real HTTP fetch
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);

      await assert.rejects(
        () =>
          runAgentTool({
            user: userA,
            toolName: 'generate_targeted_drill',
            args: { courseId, useAi: true, type: 'single_choice', count: 2, customTopic: '进程调度' },
            confirmed: true,
            signal: ac.signal,
          }),
        (err: unknown) => err instanceof HttpError && err.statusCode === 499 && err.code === 'TASK_ABORTED'
      );

      // Give mock server socket close event a brief tick to settle
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(upstreamRequests, 1, 'Request should have reached upstream mock LLM');
      assert.equal(upstreamAborted, true, 'AbortSignal must cancel the actual upstream HTTP request');

      const afterQuestions = (db.prepare('SELECT COUNT(*) AS cnt FROM questions').get() as { cnt: number }).cnt;
      assert.equal(afterQuestions, beforeQuestions, 'Aborted AI Agent call MUST NOT insert any questions into DB');

      const afterAbortedLogs = (
        db.prepare("SELECT COUNT(*) AS cnt FROM ai_usage_logs WHERE user_id = ? AND status = 'aborted'").get(userA.id) as {
          cnt: number;
        }
      ).cnt;
      const afterSuccessLogs = (
        db.prepare("SELECT COUNT(*) AS cnt FROM ai_usage_logs WHERE user_id = ? AND status = 'success'").get(userA.id) as {
          cnt: number;
        }
      ).cnt;
      assert.equal(afterAbortedLogs, beforeAbortedLogs + 1, 'Usage metering must record status=aborted for userA');
      assert.equal(afterSuccessLogs, beforeSuccessLogs, 'Aborted request must NEVER be billed as status=success');

      const latestLog = db
        .prepare("SELECT user_id, status, total_tokens, estimated_cost FROM ai_usage_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 1")
        .get(userA.id) as { user_id: string; status: string; total_tokens: number | null; estimated_cost: number | null };
      assert.equal(latestLog.user_id, userA.id);
      assert.equal(latestLog.status, 'aborted');
      assert.equal(latestLog.total_tokens, null);
      assert.equal(latestLog.estimated_cost, null);
      assert.equal(getAiQueueStats().active, 0, 'AI concurrency slot must be released after abort');

      // 2) HTTP-level client disconnect on POST /api/ai-agent/tools/:name/execute propagates abort to mock LLM too
      upstreamAborted = false;
      const httpAc = new AbortController();
      setTimeout(() => httpAc.abort(), 80);
      await assert.rejects(() =>
        fetch(`${baseUrl}/api/ai-agent/tools/generate_targeted_drill/execute`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            args: { courseId, useAi: true, type: 'single_choice', count: 1 },
            confirmed: true,
          }),
          signal: httpAc.signal,
        })
      );
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(upstreamRequests, 2);
      assert.equal(upstreamAborted, true, 'Express res.on(close) must propagate HTTP disconnect to upstream LLM');
      const finalQuestions = (db.prepare('SELECT COUNT(*) AS cnt FROM questions').get() as { cnt: number }).cnt;
      assert.equal(finalQuestions, beforeQuestions, 'HTTP-aborted Agent call must insert 0 questions');
      assert.equal(getAiQueueStats().active, 0, 'AI slot must remain 0 after HTTP abort');
    } finally {
      await new Promise<void>((resolve) => mockLlmServer.close(() => resolve()));
    }
  });
});
