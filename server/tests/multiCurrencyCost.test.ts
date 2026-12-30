import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import express from 'express';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-multicurr-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminCurrencyPass!2026';

const { db, nowIso, uid } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const aiUsageRoutes = (await import('../routes/aiUsage.ts')).default;
const studyHubRoutes = (await import('../routes/studyHub.ts')).default;
const {
  AiQuotaExceededError,
  getShanghaiDateParts,
  recordAiUsageLog,
  reserveUserQuota,
  shiftShanghaiDate,
} = await import('../services/aiMetering.ts');

let server: http.Server;
let baseUrl = '';
let adminToken = '';
let adminId = '';
let userAToken = '';
let userAId = '';
let userBToken = '';
let userBId = '';
let userCToken = '';
let userCId = '';

async function apiReq(method: string, urlPath: string, opts?: { token?: string; body?: unknown }) {
  const headers: Record<string, string> = {};
  if (opts?.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

describe('Multi-Currency AI Cost & Quota Isolation Regression Suite', () => {
  before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRoutes);
    app.use('/api', authMiddleware);
    app.use('/api/ai-usage', aiUsageRoutes);
    app.use('/api/hub', studyHubRoutes);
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

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const loginAdmin = await apiReq('POST', '/api/auth/login', {
      body: { username: 'admin', password: 'AdminCurrencyPass!2026' },
    });
    assert.equal(loginAdmin.status, 200);
    adminToken = String(loginAdmin.json.token);
    adminId = String((loginAdmin.json.user as Record<string, unknown>).id);

    // Seed explicit pricing rules: DeepSeek (CNY) & Gemini (USD)
    await apiReq('PUT', '/api/ai-usage/admin/pricing', {
      token: adminToken,
      body: {
        provider: 'deepseek',
        modelPattern: 'deepseek-chat',
        currency: 'CNY',
        cacheHitPer1M: 0.2,
        cacheMissPer1M: 2.0,
        outputPer1M: 3.0,
      },
    });
    await apiReq('PUT', '/api/ai-usage/admin/pricing', {
      token: adminToken,
      body: {
        provider: 'gemini',
        modelPattern: 'gemini-2.5-flash',
        currency: 'USD',
        cacheHitPer1M: 0.075,
        cacheMissPer1M: 0.3,
        outputPer1M: 2.5,
      },
    });

    // Create 3 students: A (DeepSeek only), B (Gemini only), C (Mixed + prior-month-day + unknown)
    const mkUser = async (username: string, pwd: string) => {
      const c = await apiReq('POST', '/api/auth/users', {
        token: adminToken,
        body: { username, displayName: username, password: pwd, role: 'student' },
      });
      assert.equal(c.status, 201);
      const l = await apiReq('POST', '/api/auth/login', { body: { username, password: pwd } });
      assert.equal(l.status, 200);
      return { id: String(c.json.id), token: String(l.json.token) };
    };
    const uA = await mkUser('curr_stu_a', 'CurrPassA!2026');
    const uB = await mkUser('curr_stu_b', 'CurrPassB!2026');
    const uC = await mkUser('curr_stu_c', 'CurrPassC!2026');
    userAId = uA.id;
    userAToken = uA.token;
    userBId = uB.id;
    userBToken = uB.token;
    userCId = uC.id;
    userCToken = uC.token;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  test('1. DeepSeek-only (CNY) with cache split & reasoning tokens never double-counts', async () => {
    // prompt=100,000 (cache_hit=60,000, cache_miss=40,000), completion=20,000 (includes reasoning=5,000)
    // Expected CNY = (60k*0.2 + 40k*2.0 + 20k*3.0) / 1M = (12000 + 80000 + 60000)/1M = 0.1520 CNY
    const rec = recordAiUsageLog({
      requestId: uid(),
      userId: userAId,
      provider: 'deepseek',
      model: 'deepseek-chat',
      feature: 'global_teacher',
      isStream: false,
      rawUsage: {
        prompt_tokens: 100000,
        completion_tokens: 20000,
        total_tokens: 120000,
        prompt_cache_hit_tokens: 60000,
        prompt_cache_miss_tokens: 40000,
        completion_tokens_details: { reasoning_tokens: 5000 },
      },
      status: 'success',
      durationMs: 250,
    });
    assert.equal(rec.currency, 'CNY');
    assert.ok(Math.abs((rec.estimatedCost ?? 0) - 0.152) < 1e-6, `Expected 0.152 CNY, got ${rec.estimatedCost}`);

    const meA = await apiReq('GET', '/api/ai-usage/me', { token: userAToken });
    assert.equal(meA.status, 200);
    const todayCostMap = (meA.json.today as Record<string, unknown>).costByCurrency as Record<string, number>;
    assert.ok(Math.abs(todayCostMap.CNY - 0.152) < 1e-6);
    assert.equal(todayCostMap.USD, undefined);

    const matrix = meA.json.providerCostMatrix as Array<Record<string, unknown>>;
    const ds = matrix.find((r) => r.provider === 'deepseek')!;
    const gm = matrix.find((r) => r.provider === 'gemini')!;
    assert.equal(ds.currency, 'CNY');
    assert.ok(Math.abs(Number(ds.todayCost) - 0.152) < 1e-6);
    assert.equal(gm.currency, 'USD');
    assert.equal(Number(gm.todayCost), 0);
  });

  test('2. Gemini-only (USD) never mixes USD into CNY on Command Center or Usage API', async () => {
    // prompt=1,000,000 (cache_miss), completion=100,000 -> (1M*0.3 + 0.1M*2.5)/1M = 0.55 USD
    const rec = recordAiUsageLog({
      requestId: uid(),
      userId: userBId,
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      feature: 'global_teacher',
      isStream: false,
      rawUsage: {
        prompt_tokens: 1000000,
        completion_tokens: 100000,
        total_tokens: 1100000,
      },
      status: 'success',
      durationMs: 320,
    });
    assert.equal(rec.currency, 'USD');
    assert.ok(Math.abs((rec.estimatedCost ?? 0) - 0.55) < 1e-6);

    const ccB = await apiReq('GET', '/api/hub/command-center', { token: userBToken });
    assert.equal(ccB.status, 200);
    const summary = ccB.json.studySummary as Record<string, unknown>;
    const ccCostMap = summary.todayCostByCurrency as Record<string, number>;
    assert.ok(Math.abs(ccCostMap.USD - 0.55) < 1e-6);
    assert.equal(Number(summary.todayCost), 0, 'todayCost (CNY compat) MUST NOT include USD amounts');

    // Isolation check: User B must NOT see User A's DeepSeek cost
    assert.equal(ccCostMap.CNY, undefined);
  });

  test('3. Mixed DeepSeek + Gemini, prior-day-in-month spend, and unknown-usage calls stay strictly separated', async () => {
    const { month: thisMonth, date: today } = getShanghaiDateParts();
    // Insert an earlier-in-same-month DeepSeek record (if today is the 1st of month, keep same month with different date string in same month)
    const earlierDate = today.endsWith('-01') ? `${thisMonth}-02` : shiftShanghaiDate(-1);
    db.prepare(`
      INSERT INTO ai_usage_logs (
        id, user_id, provider, model, feature, request_id, is_stream, attempt_no,
        prompt_tokens, completion_tokens, total_tokens, estimated_cost, currency,
        pricing_snapshot, usage_source, status, duration_ms, shanghai_date, shanghai_month, created_at
      ) VALUES (?, ?, 'deepseek', 'deepseek-chat', 'question_tutor', ?, 0, 1, 500000, 100000, 600000, 1.30, 'CNY', '{}', 'provider_usage', 'success', 100, ?, ?, ?)
    `).run(uid(), userCId, uid(), earlierDate, thisMonth, nowIso());

    // Today: User C has 0 DeepSeek calls, 1 Gemini call ($0.55), and 1 aborted unknown-usage Gemini call
    recordAiUsageLog({
      requestId: uid(),
      userId: userCId,
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      feature: 'global_teacher',
      isStream: true,
      rawUsage: { prompt_tokens: 1000000, completion_tokens: 100000, total_tokens: 1100000 },
      status: 'success',
      durationMs: 400,
    });
    recordAiUsageLog({
      requestId: uid(),
      userId: userCId,
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      feature: 'global_teacher',
      isStream: true,
      rawUsage: null,
      status: 'aborted',
      errorMessage: '用户取消生成',
      durationMs: 120,
    });

    const meC = await apiReq('GET', '/api/ai-usage/me', { token: userCToken });
    assert.equal(meC.status, 200);
    const matrix = meC.json.providerCostMatrix as Array<Record<string, unknown>>;
    const ds = matrix.find((r) => r.provider === 'deepseek')!;
    const gm = matrix.find((r) => r.provider === 'gemini')!;

    // DeepSeek: today=0, month=1.30 CNY
    assert.equal(Number(ds.todayCost), 0);
    assert.ok(Math.abs(Number(ds.monthCost) - 1.3) < 1e-6);
    // Gemini: today=0.55 USD, month=0.55 USD, todayUnknownCalls=1
    assert.ok(Math.abs(Number(gm.todayCost) - 0.55) < 1e-6);
    assert.ok(Math.abs(Number(gm.monthCost) - 0.55) < 1e-6);
    assert.equal(Number(gm.todayUnknownCalls), 1);

    // Month costByCurrency has BOTH CNY and USD separately — never summed!
    const monthMap = (meC.json.month as Record<string, unknown>).costByCurrency as Record<string, number>;
    assert.ok(Math.abs(monthMap.CNY - 1.3) < 1e-6);
    assert.ok(Math.abs(monthMap.USD - 0.55) < 1e-6);
  });

  test('4. Independent CNY and USD cost quotas enforce per-currency blocks without cross-currency interference', async () => {
    // Set User A: CNY daily limit = 0.10 (already spent 0.152 -> exhausted!), USD daily limit = 1.00 (spent 0 -> ok!)
    const setQA = await apiReq('PUT', `/api/ai-usage/admin/quotas/${userAId}`, {
      token: adminToken,
      body: { dailyCostLimit: 0.1, dailyCostLimitUsd: 1.0 },
    });
    assert.equal(setQA.status, 200);

    // DeepSeek (CNY) must be blocked
    assert.throws(
      () =>
        reserveUserQuota({
          userId: userAId,
          feature: 'global_teacher',
          modelName: 'deepseek-chat',
          providerId: 'deepseek',
          isHighCostModel: false,
        }),
      /人民币 \(CNY\)/
    );
    // Gemini (USD) must STILL be allowed for User A!
    const resUsdOk = reserveUserQuota({
      userId: userAId,
      feature: 'global_teacher',
      modelName: 'gemini-2.5-flash',
      providerId: 'gemini',
      isHighCostModel: false,
    });
    resUsdOk.release();

    // Set User B: CNY daily limit = 5.00 (spent 0 -> ok!), USD daily limit = 0.50 (already spent 0.55 -> exhausted!)
    const setQB = await apiReq('PUT', `/api/ai-usage/admin/quotas/${userBId}`, {
      token: adminToken,
      body: { dailyCostLimit: 5.0, dailyCostLimitUsd: 0.5 },
    });
    assert.equal(setQB.status, 200);

    // Gemini (USD) must be blocked
    assert.throws(
      () =>
        reserveUserQuota({
          userId: userBId,
          feature: 'global_teacher',
          modelName: 'gemini-2.5-flash',
          providerId: 'gemini',
          isHighCostModel: false,
        }),
      /美元 \(USD\)/
    );
    // DeepSeek (CNY) must STILL be allowed for User B!
    const resCnyOk = reserveUserQuota({
      userId: userBId,
      feature: 'global_teacher',
      modelName: 'deepseek-chat',
      providerId: 'deepseek',
      isHighCostModel: false,
    });
    resCnyOk.release();
  });

  test('5. Admin global overview aggregates all users per currency while admin personal /me stays strictly admin-only', async () => {
    // Admin records 1 personal DeepSeek call (0.152 CNY)
    recordAiUsageLog({
      requestId: uid(),
      userId: adminId,
      provider: 'deepseek',
      model: 'deepseek-chat',
      feature: 'global_teacher',
      isStream: false,
      rawUsage: {
        prompt_tokens: 100000,
        completion_tokens: 20000,
        total_tokens: 120000,
        prompt_cache_hit_tokens: 60000,
        prompt_cache_miss_tokens: 40000,
      },
      status: 'success',
      durationMs: 180,
    });

    // Admin personal /me ONLY sees admin's own 0.152 CNY (zero USD!)
    const meAdmin = await apiReq('GET', '/api/ai-usage/me', { token: adminToken });
    assert.equal(meAdmin.status, 200);
    const adminMeToday = (meAdmin.json.today as Record<string, unknown>).costByCurrency as Record<string, number>;
    assert.ok(Math.abs(adminMeToday.CNY - 0.152) < 1e-6);
    assert.equal(adminMeToday.USD, undefined);

    // Admin global overview sees ALL users separated by provider/currency:
    // Today CNY = 0.152 (A) + 0.152 (admin) = 0.304 CNY; Today USD = 0.55 (B) + 0.55 (C) = 1.10 USD
    // Month CNY = 0.304 + 1.30 (C earlier) = 1.604 CNY; Month USD = 1.10 USD
    const ov = await apiReq('GET', '/api/ai-usage/admin/overview?range=30d', { token: adminToken });
    assert.equal(ov.status, 200);
    const kpi = ov.json.kpi as Record<string, unknown>;
    const matrix = kpi.providerCostMatrix as Array<Record<string, unknown>>;
    const ds = matrix.find((r) => r.provider === 'deepseek')!;
    const gm = matrix.find((r) => r.provider === 'gemini')!;
    assert.ok(Math.abs(Number(ds.todayCost) - 0.304) < 1e-6);
    assert.ok(Math.abs(Number(ds.monthCost) - 1.604) < 1e-6);
    assert.ok(Math.abs(Number(gm.todayCost) - 1.1) < 1e-6);
    assert.ok(Math.abs(Number(gm.monthCost) - 1.1) < 1e-6);

    // Ordinary student gets 403 on admin overview
    assert.equal((await apiReq('GET', '/api/ai-usage/admin/overview?range=30d', { token: userAToken })).status, 403);
  });
});
