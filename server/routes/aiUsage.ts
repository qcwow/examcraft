import { Router } from 'express';
import { db, uid, nowIso, safeJsonParse, withDbRetry } from '../db.ts';
import { getReqUserId, requireAdmin, requireAdminStepUp } from '../shared/authContext.ts';
import { getClientIp, getClientUserAgent, logSecurityAudit } from '../services/securityAudit.ts';
import {
  AI_FEATURE_LABELS,
  getShanghaiDateParts,
  shiftShanghaiDate,
  getUserQuotaConfig,
  getUserQuotaStatus,
  listModelPricings,
} from '../services/aiMetering.ts';

const router = Router();

const PROVIDER_LABELS: Record<string, string> = {
  deepseek: 'DeepSeek',
  gemini: 'Google Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  custom: '自定义兼容接口',
};

function normalizeProviderKey(raw: unknown): string {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'deepseek') return 'deepseek';
  if (s === 'gemini' || s.includes('google')) return 'gemini';
  return s;
}

function buildDateFilter(params: {
  range?: string;
  startDate?: string;
  endDate?: string;
}): { whereSql: string; bind: string[]; effectiveStart: string | null; effectiveEnd: string | null } {
  const { date: today, month: thisMonth } = getShanghaiDateParts();
  const range = (params.range || '30d').trim();

  if (range === 'today') {
    return { whereSql: 'l.shanghai_date = ?', bind: [today], effectiveStart: today, effectiveEnd: today };
  }
  if (range === 'yesterday') {
    const y = shiftShanghaiDate(-1);
    return { whereSql: 'l.shanghai_date = ?', bind: [y], effectiveStart: y, effectiveEnd: y };
  }
  if (range === '7d') {
    const start = shiftShanghaiDate(-6);
    return { whereSql: 'l.shanghai_date >= ? AND l.shanghai_date <= ?', bind: [start, today], effectiveStart: start, effectiveEnd: today };
  }
  if (range === '30d') {
    const start = shiftShanghaiDate(-29);
    return { whereSql: 'l.shanghai_date >= ? AND l.shanghai_date <= ?', bind: [start, today], effectiveStart: start, effectiveEnd: today };
  }
  if (range === 'this_month') {
    return { whereSql: 'l.shanghai_month = ?', bind: [thisMonth], effectiveStart: `${thisMonth}-01`, effectiveEnd: today };
  }
  if (range === 'custom') {
    const conds: string[] = [];
    const bind: string[] = [];
    if (params.startDate) {
      conds.push('l.shanghai_date >= ?');
      bind.push(params.startDate.slice(0, 10));
    }
    if (params.endDate) {
      conds.push('l.shanghai_date <= ?');
      bind.push(params.endDate.slice(0, 10));
    }
    return {
      whereSql: conds.length ? conds.join(' AND ') : '1=1',
      bind,
      effectiveStart: params.startDate?.slice(0, 10) || null,
      effectiveEnd: params.endDate?.slice(0, 10) || null,
    };
  }
  return { whereSql: '1=1', bind: [], effectiveStart: null, effectiveEnd: null };
}

function queryCostByCurrency(whereSql: string, binds: string[]): Record<string, number> {
  const rows = db
    .prepare(`
      SELECT UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY')) AS cur,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND l.estimated_cost IS NOT NULL THEN l.estimated_cost ELSE 0 END), 0) AS total_cost
      FROM ai_usage_logs l
      WHERE ${whereSql}
      GROUP BY UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY'))
    `)
    .all(...binds) as Array<{ cur: string; total_cost: number }>;

  const map: Record<string, number> = {};
  for (const r of rows) {
    const v = Number(r.total_cost || 0);
    if (v > 0 || rows.length === 1) {
      map[String(r.cur || 'CNY')] = v;
    }
  }
  return map;
}

function queryProviderBreakdown(whereSql: string, binds: string[]) {
  const rows = db
    .prepare(`
      SELECT LOWER(COALESCE(NULLIF(l.provider, ''), 'deepseek')) AS prov,
             UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY')) AS cur,
             COUNT(*) AS calls,
             SUM(CASE WHEN l.status != 'success' THEN 1 ELSE 0 END) AS failed_calls,
             SUM(CASE WHEN l.usage_source = 'unknown' THEN 1 ELSE 0 END) AS unknown_calls,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.prompt_tokens ELSE 0 END), 0) AS prompt_tokens,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.completion_tokens ELSE 0 END), 0) AS completion_tokens,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.cache_hit_tokens, 0) ELSE 0 END), 0) AS cache_hit_tokens,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.reasoning_tokens, 0) ELSE 0 END), 0) AS reasoning_tokens,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND l.estimated_cost IS NOT NULL THEN l.estimated_cost ELSE 0 END), 0) AS estimated_cost
      FROM ai_usage_logs l
      WHERE ${whereSql}
      GROUP BY LOWER(COALESCE(NULLIF(l.provider, ''), 'deepseek')), UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY'))
    `)
    .all(...binds) as Array<Record<string, unknown>>;

  const grouped = new Map<
    string,
    {
      provider: string;
      label: string;
      calls: number;
      failedCalls: number;
      unknownCalls: number;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      cacheHitTokens: number;
      reasoningTokens: number;
      costByCurrency: Record<string, number>;
    }
  >();

  for (const r of rows) {
    const prov = normalizeProviderKey(r.prov);
    const cur = String(r.cur || (prov === 'gemini' ? 'USD' : 'CNY'));
    const entry = grouped.get(prov) || {
      provider: prov,
      label: PROVIDER_LABELS[prov] || prov,
      calls: 0,
      failedCalls: 0,
      unknownCalls: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cacheHitTokens: 0,
      reasoningTokens: 0,
      costByCurrency: {},
    };
    entry.calls += Number(r.calls || 0);
    entry.failedCalls += Number(r.failed_calls || 0);
    entry.unknownCalls += Number(r.unknown_calls || 0);
    entry.promptTokens += Number(r.prompt_tokens || 0);
    entry.completionTokens += Number(r.completion_tokens || 0);
    entry.totalTokens += Number(r.total_tokens || 0);
    entry.cacheHitTokens += Number(r.cache_hit_tokens || 0);
    entry.reasoningTokens += Number(r.reasoning_tokens || 0);
    const cost = Number(r.estimated_cost || 0);
    if (cost > 0 || !(cur in entry.costByCurrency)) {
      entry.costByCurrency[cur] = (entry.costByCurrency[cur] || 0) + cost;
    }
    grouped.set(prov, entry);
  }

  return Array.from(grouped.values()).sort((a, b) => b.totalTokens - a.totalTokens);
}

interface ProviderCostMatrixRow {
  provider: string;
  label: string;
  currency: string;
  todayCost: number;
  monthCost: number;
  allTimeCost: number;
  todayTokens: number;
  monthTokens: number;
  allTimeTokens: number;
  todayCalls: number;
  monthCalls: number;
  allTimeCalls: number;
  todayUnknownCalls: number;
  monthUnknownCalls: number;
  allTimeUnknownCalls: number;
}

function queryProviderCostMatrix(
  scopeWhere: string,
  scopeBinds: string[],
  today: string,
  thisMonth: string
): ProviderCostMatrixRow[] {
  const rows = db
    .prepare(`
      SELECT LOWER(COALESCE(NULLIF(l.provider, ''), 'deepseek')) AS prov,
             UPPER(COALESCE(NULLIF(l.currency, ''), CASE WHEN LOWER(l.provider) = 'gemini' THEN 'USD' ELSE 'CNY' END)) AS cur,
             SUM(CASE WHEN l.shanghai_date = ? THEN 1 ELSE 0 END) AS today_calls,
             SUM(CASE WHEN l.shanghai_month = ? THEN 1 ELSE 0 END) AS month_calls,
             COUNT(*) AS all_calls,
             SUM(CASE WHEN l.shanghai_date = ? AND l.usage_source = 'unknown' THEN 1 ELSE 0 END) AS today_unknown,
             SUM(CASE WHEN l.shanghai_month = ? AND l.usage_source = 'unknown' THEN 1 ELSE 0 END) AS month_unknown,
             SUM(CASE WHEN l.usage_source = 'unknown' THEN 1 ELSE 0 END) AS all_unknown,
             COALESCE(SUM(CASE WHEN l.shanghai_date = ? AND l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS today_tokens,
             COALESCE(SUM(CASE WHEN l.shanghai_month = ? AND l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS month_tokens,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS all_tokens,
             COALESCE(SUM(CASE WHEN l.shanghai_date = ? AND l.usage_source = 'provider_usage' AND l.estimated_cost IS NOT NULL THEN l.estimated_cost ELSE 0 END), 0) AS today_cost,
             COALESCE(SUM(CASE WHEN l.shanghai_month = ? AND l.usage_source = 'provider_usage' AND l.estimated_cost IS NOT NULL THEN l.estimated_cost ELSE 0 END), 0) AS month_cost,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND l.estimated_cost IS NOT NULL THEN l.estimated_cost ELSE 0 END), 0) AS all_cost
      FROM ai_usage_logs l
      WHERE ${scopeWhere}
      GROUP BY LOWER(COALESCE(NULLIF(l.provider, ''), 'deepseek')), UPPER(COALESCE(NULLIF(l.currency, ''), CASE WHEN LOWER(l.provider) = 'gemini' THEN 'USD' ELSE 'CNY' END))
    `)
    .all(today, thisMonth, today, thisMonth, today, thisMonth, today, thisMonth, ...scopeBinds) as Array<
    Record<string, unknown>
  >;

  const byKey = new Map<string, ProviderCostMatrixRow>();
  // Ensure default primary providers (DeepSeek CNY + Gemini USD) appear cleanly when configured or used
  const configuredCurrencies = new Map<string, string>();
  for (const p of listModelPricings()) {
    const prov = normalizeProviderKey(p.provider);
    if (!configuredCurrencies.has(prov)) configuredCurrencies.set(prov, p.currency.toUpperCase());
  }

  for (const r of rows) {
    const prov = normalizeProviderKey(r.prov);
    const cur = String(r.cur || configuredCurrencies.get(prov) || (prov === 'gemini' ? 'USD' : 'CNY')).toUpperCase();
    const key = `${prov}:${cur}`;
    const existing = byKey.get(key) || {
      provider: prov,
      label: PROVIDER_LABELS[prov] || prov,
      currency: cur,
      todayCost: 0,
      monthCost: 0,
      allTimeCost: 0,
      todayTokens: 0,
      monthTokens: 0,
      allTimeTokens: 0,
      todayCalls: 0,
      monthCalls: 0,
      allTimeCalls: 0,
      todayUnknownCalls: 0,
      monthUnknownCalls: 0,
      allTimeUnknownCalls: 0,
    };
    existing.todayCost += Number(r.today_cost || 0);
    existing.monthCost += Number(r.month_cost || 0);
    existing.allTimeCost += Number(r.all_cost || 0);
    existing.todayTokens += Number(r.today_tokens || 0);
    existing.monthTokens += Number(r.month_tokens || 0);
    existing.allTimeTokens += Number(r.all_tokens || 0);
    existing.todayCalls += Number(r.today_calls || 0);
    existing.monthCalls += Number(r.month_calls || 0);
    existing.allTimeCalls += Number(r.all_calls || 0);
    existing.todayUnknownCalls += Number(r.today_unknown || 0);
    existing.monthUnknownCalls += Number(r.month_unknown || 0);
    existing.allTimeUnknownCalls += Number(r.all_unknown || 0);
    byKey.set(key, existing);
  }

  const result = Array.from(byKey.values());
  const hasProvider = (p: string) => result.some((r) => r.provider === p);
  if (!hasProvider('deepseek')) {
    result.push({
      provider: 'deepseek',
      label: PROVIDER_LABELS.deepseek,
      currency: configuredCurrencies.get('deepseek') || 'CNY',
      todayCost: 0,
      monthCost: 0,
      allTimeCost: 0,
      todayTokens: 0,
      monthTokens: 0,
      allTimeTokens: 0,
      todayCalls: 0,
      monthCalls: 0,
      allTimeCalls: 0,
      todayUnknownCalls: 0,
      monthUnknownCalls: 0,
      allTimeUnknownCalls: 0,
    });
  }
  if (!hasProvider('gemini')) {
    result.push({
      provider: 'gemini',
      label: PROVIDER_LABELS.gemini,
      currency: configuredCurrencies.get('gemini') || 'USD',
      todayCost: 0,
      monthCost: 0,
      allTimeCost: 0,
      todayTokens: 0,
      monthTokens: 0,
      allTimeTokens: 0,
      todayCalls: 0,
      monthCalls: 0,
      allTimeCalls: 0,
      todayUnknownCalls: 0,
      monthUnknownCalls: 0,
      allTimeUnknownCalls: 0,
    });
  }

  const order = (p: string) => (p === 'deepseek' ? 0 : p === 'gemini' ? 1 : 2);
  return result.sort((a, b) => order(a.provider) - order(b.provider) || a.currency.localeCompare(b.currency));
}

function serializeLogRow(r: Record<string, unknown>) {
  const prov = normalizeProviderKey(r.provider);
  return {
    id: String(r.id),
    userId: r.user_id ? String(r.user_id) : null,
    username: r.username ? String(r.username) : r.user_id ? String(r.user_id) : 'system',
    displayName: r.display_name ? String(r.display_name) : r.user_id ? String(r.user_id) : '系统任务',
    provider: prov,
    providerLabel: PROVIDER_LABELS[prov] || prov,
    model: String(r.model || ''),
    feature: String(r.feature || 'other'),
    featureLabel: AI_FEATURE_LABELS[String(r.feature || 'other')] || String(r.feature || 'other'),
    courseId: r.course_id ? String(r.course_id) : null,
    courseName: r.course_name ? String(r.course_name) : null,
    questionId: r.question_id ? String(r.question_id) : null,
    conversationId: r.conversation_id ? String(r.conversation_id) : null,
    requestId: String(r.request_id || ''),
    providerRequestId: String(r.provider_request_id || ''),
    jobId: r.job_id ? String(r.job_id) : null,
    isStream: Boolean(r.is_stream),
    attemptNo: Number(r.attempt_no || 1),
    promptTokens: r.prompt_tokens === null ? null : Number(r.prompt_tokens),
    completionTokens: r.completion_tokens === null ? null : Number(r.completion_tokens),
    totalTokens: r.total_tokens === null ? null : Number(r.total_tokens),
    cacheHitTokens: r.cache_hit_tokens === null ? null : Number(r.cache_hit_tokens),
    cacheMissTokens: r.cache_miss_tokens === null ? null : Number(r.cache_miss_tokens),
    reasoningTokens: r.reasoning_tokens === null ? null : Number(r.reasoning_tokens),
    modalityTokens: safeJsonParse<Record<string, number>>(String(r.modality_tokens_json || '{}'), {}),
    estimatedCost: r.estimated_cost === null ? null : Number(r.estimated_cost),
    currency: String(r.currency || (prov === 'gemini' ? 'USD' : 'CNY')),
    pricingSnapshot: safeJsonParse<Record<string, unknown>>(String(r.pricing_snapshot || '{}'), {}),
    usageSource: String(r.usage_source || 'unknown'),
    status: String(r.status || 'success'),
    errorMessage: String(r.error_message || ''),
    durationMs: Number(r.duration_ms || 0),
    shanghaiDate: String(r.shanghai_date || ''),
    createdAt: String(r.created_at || ''),
  };
}

// =========================================================================
// 1. PERSONAL USAGE (ANY AUTHENTICATED USER — STRICTLY OWN DATA ONLY)
// =========================================================================

router.get('/me', (req, res) => {
  const userId = getReqUserId(req);
  const { date: today, month: thisMonth } = getShanghaiDateParts();
  const start14d = shiftShanghaiDate(-13);

  const aggSql = (extraWhere: string) =>
    `SELECT
       COUNT(*) AS calls,
       SUM(CASE WHEN usage_source = 'provider_usage' THEN 1 ELSE 0 END) AS confirmed_calls,
       SUM(CASE WHEN usage_source = 'unknown' THEN 1 ELSE 0 END) AS unknown_calls,
       SUM(CASE WHEN status != 'success' THEN 1 ELSE 0 END) AS failed_calls,
       COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN prompt_tokens ELSE 0 END), 0) AS prompt_tokens,
       COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN completion_tokens ELSE 0 END), 0) AS completion_tokens,
       COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN total_tokens ELSE 0 END), 0) AS total_tokens,
       COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN COALESCE(cache_hit_tokens, 0) ELSE 0 END), 0) AS cache_hit_tokens,
       COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN COALESCE(estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
     FROM ai_usage_logs l
     WHERE l.user_id = ? ${extraWhere}`;

  const todayAgg = db.prepare(aggSql('AND l.shanghai_date = ?')).get(userId, today) as Record<string, number>;
  const monthAgg = db.prepare(aggSql('AND l.shanghai_month = ?')).get(userId, thisMonth) as Record<string, number>;
  const allAgg = db.prepare(aggSql('')).get(userId) as Record<string, number>;

  const todayCostByCurrency = queryCostByCurrency('l.user_id = ? AND l.shanghai_date = ?', [userId, today]);
  const monthCostByCurrency = queryCostByCurrency('l.user_id = ? AND l.shanghai_month = ?', [userId, thisMonth]);
  const allCostByCurrency = queryCostByCurrency('l.user_id = ?', [userId]);

  const todayByProvider = queryProviderBreakdown('l.user_id = ? AND l.shanghai_date = ?', [userId, today]);
  const monthByProvider = queryProviderBreakdown('l.user_id = ? AND l.shanghai_month = ?', [userId, thisMonth]);
  const providerCostMatrix = queryProviderCostMatrix('l.user_id = ?', [userId], today, thisMonth);

  const quotaStatus = getUserQuotaStatus(userId);

  const byFeatureRows = db
    .prepare(`
      SELECT feature,
             UPPER(COALESCE(NULLIF(currency, ''), 'CNY')) AS cur,
             COUNT(*) AS calls,
             SUM(CASE WHEN usage_source = 'unknown' THEN 1 ELSE 0 END) AS unknown_calls,
             COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN total_tokens ELSE 0 END), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' AND estimated_cost IS NOT NULL THEN estimated_cost ELSE 0 END), 0) AS estimated_cost
      FROM ai_usage_logs
      WHERE user_id = ? AND shanghai_month = ?
      GROUP BY feature, UPPER(COALESCE(NULLIF(currency, ''), 'CNY'))
    `)
    .all(userId, thisMonth) as Array<Record<string, unknown>>;

  const personalFeatureMap = new Map<
    string,
    { feature: string; label: string; calls: number; unknownCalls: number; totalTokens: number; estimatedCost: number; costByCurrency: Record<string, number> }
  >();
  for (const r of byFeatureRows) {
    const f = String(r.feature);
    const cur = String(r.cur || 'CNY');
    const item = personalFeatureMap.get(f) || {
      feature: f,
      label: AI_FEATURE_LABELS[f] || f,
      calls: 0,
      unknownCalls: 0,
      totalTokens: 0,
      estimatedCost: 0,
      costByCurrency: {},
    };
    item.calls += Number(r.calls || 0);
    item.unknownCalls += Number(r.unknown_calls || 0);
    item.totalTokens += Number(r.total_tokens || 0);
    const c = Number(r.estimated_cost || 0);
    if (cur === 'CNY') item.estimatedCost += c;
    if (c > 0) item.costByCurrency[cur] = (item.costByCurrency[cur] || 0) + c;
    personalFeatureMap.set(f, item);
  }
  const byFeature = Array.from(personalFeatureMap.values()).sort((a, b) => b.totalTokens - a.totalTokens);

  const dailyTrend = (
    db
      .prepare(`
        SELECT shanghai_date AS date,
               COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN prompt_tokens ELSE 0 END), 0) AS prompt_tokens,
               COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN completion_tokens ELSE 0 END), 0) AS completion_tokens,
               COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN total_tokens ELSE 0 END), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' AND LOWER(provider) = 'deepseek' THEN total_tokens ELSE 0 END), 0) AS deepseek_tokens,
               COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' AND LOWER(provider) = 'gemini' THEN total_tokens ELSE 0 END), 0) AS gemini_tokens,
               COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN COALESCE(estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
        FROM ai_usage_logs
        WHERE user_id = ? AND shanghai_date >= ?
        GROUP BY shanghai_date
        ORDER BY shanghai_date ASC
      `)
      .all(userId, start14d) as Array<Record<string, unknown>>
  ).map((r) => ({
    date: String(r.date),
    calls: Number(r.calls || 0),
    promptTokens: Number(r.prompt_tokens || 0),
    completionTokens: Number(r.completion_tokens || 0),
    totalTokens: Number(r.total_tokens || 0),
    deepseekTokens: Number(r.deepseek_tokens || 0),
    geminiTokens: Number(r.gemini_tokens || 0),
    estimatedCost: Number(r.estimated_cost || 0),
  }));

  const recentLogs = (
    db
      .prepare(`
        SELECT l.*, c.name AS course_name, u.username, u.display_name
        FROM ai_usage_logs l
        LEFT JOIN courses c ON l.course_id = c.id
        LEFT JOIN users u ON l.user_id = u.id
        WHERE l.user_id = ?
        ORDER BY l.created_at DESC
        LIMIT 50
      `)
      .all(userId) as Array<Record<string, unknown>>
  ).map(serializeLogRow);

  res.json({
    timezone: 'Asia/Shanghai',
    todayDate: today,
    thisMonth,
    today: {
      calls: Number(todayAgg?.calls || 0),
      confirmedCalls: Number(todayAgg?.confirmed_calls || 0),
      unknownCalls: Number(todayAgg?.unknown_calls || 0),
      failedCalls: Number(todayAgg?.failed_calls || 0),
      promptTokens: Number(todayAgg?.prompt_tokens || 0),
      completionTokens: Number(todayAgg?.completion_tokens || 0),
      totalTokens: Number(todayAgg?.total_tokens || 0),
      cacheHitTokens: Number(todayAgg?.cache_hit_tokens || 0),
      estimatedCost: Number(todayCostByCurrency.CNY || 0),
      costByCurrency: todayCostByCurrency,
      byProvider: todayByProvider,
    },
    month: {
      calls: Number(monthAgg?.calls || 0),
      unknownCalls: Number(monthAgg?.unknown_calls || 0),
      promptTokens: Number(monthAgg?.prompt_tokens || 0),
      completionTokens: Number(monthAgg?.completion_tokens || 0),
      totalTokens: Number(monthAgg?.total_tokens || 0),
      cacheHitTokens: Number(monthAgg?.cache_hit_tokens || 0),
      estimatedCost: Number(monthCostByCurrency.CNY || 0),
      costByCurrency: monthCostByCurrency,
      byProvider: monthByProvider,
    },
    allTime: {
      calls: Number(allAgg?.calls || 0),
      unknownCalls: Number(allAgg?.unknown_calls || 0),
      totalTokens: Number(allAgg?.total_tokens || 0),
      estimatedCost: Number(allCostByCurrency.CNY || 0),
      costByCurrency: allCostByCurrency,
    },
    providerCostMatrix,
    quotaStatus,
    byFeature,
    dailyTrend,
    recentLogs,
  });
});

// =========================================================================
// 2. ADMIN ANALYTICS OVERVIEW (ADMIN ONLY)
// =========================================================================

router.get('/admin/overview', requireAdmin, (req, res) => {
  const {
    range = '30d',
    startDate,
    endDate,
    userId,
    courseId,
    provider,
    model,
    feature,
    sortBy = 'totalTokens',
  } = req.query as Record<string, string | undefined>;

  const { date: today, month: thisMonth } = getShanghaiDateParts();

  const kpiSql = (where: string) =>
    `SELECT
       COUNT(*) AS calls,
       SUM(CASE WHEN usage_source = 'unknown' THEN 1 ELSE 0 END) AS unknown_calls,
       COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN total_tokens ELSE 0 END), 0) AS total_tokens,
       COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN COALESCE(estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
     FROM ai_usage_logs l WHERE ${where}`;

  const kpiToday = db.prepare(kpiSql('l.shanghai_date = ?')).get(today) as Record<string, number>;
  const kpiMonth = db.prepare(kpiSql('l.shanghai_month = ?')).get(thisMonth) as Record<string, number>;
  const kpiAll = db.prepare(kpiSql('1=1')).get() as Record<string, number>;

  const kpiTodayCostByCurrency = queryCostByCurrency('l.shanghai_date = ?', [today]);
  const kpiMonthCostByCurrency = queryCostByCurrency('l.shanghai_month = ?', [thisMonth]);
  const kpiAllCostByCurrency = queryCostByCurrency('1=1', []);
  const kpiProviderCostMatrix = queryProviderCostMatrix('1=1', [], today, thisMonth);

  // Filtered query clauses
  const df = buildDateFilter({ range, startDate, endDate });
  const conds: string[] = [df.whereSql];
  const binds: string[] = [...df.bind];

  if (userId && userId !== 'all') {
    if (userId === 'system') {
      conds.push("(l.user_id IS NULL OR l.user_id = 'system')");
    } else {
      conds.push('l.user_id = ?');
      binds.push(userId);
    }
  }
  if (courseId && courseId !== 'all') {
    conds.push('l.course_id = ?');
    binds.push(courseId);
  }
  if (provider && provider !== 'all') {
    conds.push('LOWER(l.provider) = ?');
    binds.push(provider.toLowerCase());
  }
  if (model && model !== 'all') {
    conds.push('l.model = ?');
    binds.push(model);
  }
  if (feature && feature !== 'all') {
    conds.push('l.feature = ?');
    binds.push(feature);
  }

  const whereClause = conds.join(' AND ');

  const summary = db
    .prepare(`
      SELECT
        COUNT(*) AS total_calls,
        SUM(CASE WHEN l.usage_source = 'provider_usage' THEN 1 ELSE 0 END) AS confirmed_calls,
        SUM(CASE WHEN l.usage_source = 'unknown' THEN 1 ELSE 0 END) AS unknown_calls,
        SUM(CASE WHEN l.usage_source = 'estimated' THEN 1 ELSE 0 END) AS estimated_calls,
        SUM(CASE WHEN l.status != 'success' THEN 1 ELSE 0 END) AS failed_calls,
        COUNT(DISTINCT l.user_id) AS active_users,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.prompt_tokens ELSE 0 END), 0) AS prompt_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.completion_tokens ELSE 0 END), 0) AS completion_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.cache_hit_tokens, 0) ELSE 0 END), 0) AS cache_hit_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.cache_miss_tokens, 0) ELSE 0 END), 0) AS cache_miss_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.reasoning_tokens, 0) ELSE 0 END), 0) AS reasoning_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost,
        SUM(CASE WHEN l.usage_source = 'provider_usage' AND l.estimated_cost IS NULL THEN 1 ELSE 0 END) AS unpriced_calls
      FROM ai_usage_logs l
      WHERE ${whereClause}
    `)
    .get(...binds) as Record<string, number>;

  const filteredCostByCurrency = queryCostByCurrency(whereClause, binds);
  const byProvider = queryProviderBreakdown(whereClause, binds);

  const totalPrompt = Number(summary?.prompt_tokens || 0);
  const totalCacheHit = Number(summary?.cache_hit_tokens || 0);
  const totalTokensSum = Number(summary?.total_tokens || 0);
  const totalCostSum = Number(summary?.estimated_cost || 0);
  const cacheHitRate = totalPrompt > 0 ? Math.round((totalCacheHit / totalPrompt) * 1000) / 10 : 0;

  // Per-user breakdown including DeepSeek vs Gemini split
  const userRows = db
    .prepare(`
      SELECT
        COALESCE(l.user_id, 'system') AS uid_key,
        u.username,
        u.display_name,
        u.role,
        COUNT(*) AS calls,
        SUM(CASE WHEN l.status != 'success' THEN 1 ELSE 0 END) AS failed_calls,
        SUM(CASE WHEN l.usage_source = 'unknown' THEN 1 ELSE 0 END) AS unknown_calls,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.prompt_tokens ELSE 0 END), 0) AS prompt_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.completion_tokens ELSE 0 END), 0) AS completion_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND LOWER(l.provider) = 'deepseek' THEN l.total_tokens ELSE 0 END), 0) AS deepseek_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND LOWER(l.provider) = 'gemini' THEN l.total_tokens ELSE 0 END), 0) AS gemini_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.cache_hit_tokens, 0) ELSE 0 END), 0) AS cache_hit_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND LOWER(l.provider) = 'deepseek' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS deepseek_cost,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND LOWER(l.provider) = 'gemini' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS gemini_cost,
        MAX(l.created_at) AS last_used_at
      FROM ai_usage_logs l
      LEFT JOIN users u ON l.user_id = u.id
      WHERE ${whereClause}
      GROUP BY COALESCE(l.user_id, 'system')
    `)
    .all(...binds) as Array<Record<string, unknown>>;

  // Fetch per-user per-currency breakdown in one query
  const userCurrencyRows = db
    .prepare(`
      SELECT COALESCE(l.user_id, 'system') AS uid_key,
             LOWER(COALESCE(NULLIF(l.provider, ''), 'deepseek')) AS prov,
             UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY')) AS cur,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND l.estimated_cost IS NOT NULL THEN l.estimated_cost ELSE 0 END), 0) AS cost
      FROM ai_usage_logs l
      WHERE ${whereClause}
      GROUP BY COALESCE(l.user_id, 'system'), LOWER(COALESCE(NULLIF(l.provider, ''), 'deepseek')), UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY'))
    `)
    .all(...binds) as Array<{ uid_key: string; prov: string; cur: string; cost: number }>;

  const userCurrencyMap = new Map<string, { all: Record<string, number>; deepseek: Record<string, number>; gemini: Record<string, number> }>();
  for (const r of userCurrencyRows) {
    const bucket = userCurrencyMap.get(r.uid_key) || { all: {}, deepseek: {}, gemini: {} };
    const c = Number(r.cost || 0);
    if (c > 0) {
      bucket.all[r.cur] = (bucket.all[r.cur] || 0) + c;
      if (r.prov === 'deepseek') bucket.deepseek[r.cur] = (bucket.deepseek[r.cur] || 0) + c;
      if (r.prov === 'gemini') bucket.gemini[r.cur] = (bucket.gemini[r.cur] || 0) + c;
    }
    userCurrencyMap.set(r.uid_key, bucket);
  }

  const usersBreakdown = userRows.map((r) => {
    const uidKey = String(r.uid_key);
    const t = Number(r.total_tokens || 0);
    const cost = Number(r.estimated_cost || 0);
    const calls = Number(r.calls || 0);
    const curBucket = userCurrencyMap.get(uidKey) || { all: {}, deepseek: {}, gemini: {} };
    return {
      userId: uidKey,
      username: r.username ? String(r.username) : uidKey === 'system' ? 'system' : uidKey,
      displayName: r.display_name ? String(r.display_name) : uidKey === 'system' ? '系统任务' : uidKey,
      role: r.role ? String(r.role) : 'system',
      calls,
      failedCalls: Number(r.failed_calls || 0),
      unknownCalls: Number(r.unknown_calls || 0),
      promptTokens: Number(r.prompt_tokens || 0),
      completionTokens: Number(r.completion_tokens || 0),
      totalTokens: t,
      deepseekTokens: Number(r.deepseek_tokens || 0),
      geminiTokens: Number(r.gemini_tokens || 0),
      cacheHitTokens: Number(r.cache_hit_tokens || 0),
      estimatedCost: cost,
      deepseekCost: Number(r.deepseek_cost || 0),
      geminiCost: Number(r.gemini_cost || 0),
      costByCurrency: curBucket.all,
      deepseekCostByCurrency: curBucket.deepseek,
      geminiCostByCurrency: curBucket.gemini,
      tokenSharePercent: totalTokensSum > 0 ? Math.round((t / totalTokensSum) * 1000) / 10 : 0,
      costSharePercent: totalCostSum > 0 ? Math.round((cost / totalCostSum) * 1000) / 10 : 0,
      avgCostPerCall: calls > 0 ? cost / calls : 0,
      lastUsedAt: String(r.last_used_at || ''),
      quota: uidKey !== 'system' ? getUserQuotaConfig(uidKey) : null,
    };
  });

  if (sortBy === 'estimatedCost') {
    usersBreakdown.sort((a, b) => b.estimatedCost - a.estimatedCost);
  } else if (sortBy === 'calls') {
    usersBreakdown.sort((a, b) => b.calls - a.calls);
  } else if (sortBy === 'geminiTokens') {
    usersBreakdown.sort((a, b) => b.geminiTokens - a.geminiTokens);
  } else if (sortBy === 'deepseekTokens') {
    usersBreakdown.sort((a, b) => b.deepseekTokens - a.deepseekTokens);
  } else {
    usersBreakdown.sort((a, b) => b.totalTokens - a.totalTokens);
  }

  // Daily trend (with DeepSeek & Gemini breakdown)
  const dailyTrend = (
    db
      .prepare(`
        SELECT l.shanghai_date AS date,
               COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.prompt_tokens ELSE 0 END), 0) AS prompt_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.completion_tokens ELSE 0 END), 0) AS completion_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND LOWER(l.provider) = 'deepseek' THEN l.total_tokens ELSE 0 END), 0) AS deepseek_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND LOWER(l.provider) = 'gemini' THEN l.total_tokens ELSE 0 END), 0) AS gemini_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.cache_hit_tokens, 0) ELSE 0 END), 0) AS cache_hit_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
        FROM ai_usage_logs l
        WHERE ${whereClause}
        GROUP BY l.shanghai_date
        ORDER BY l.shanghai_date ASC
      `)
      .all(...binds) as Array<Record<string, unknown>>
  ).map((r) => ({
    date: String(r.date),
    calls: Number(r.calls || 0),
    promptTokens: Number(r.prompt_tokens || 0),
    completionTokens: Number(r.completion_tokens || 0),
    totalTokens: Number(r.total_tokens || 0),
    deepseekTokens: Number(r.deepseek_tokens || 0),
    geminiTokens: Number(r.gemini_tokens || 0),
    cacheHitTokens: Number(r.cache_hit_tokens || 0),
    estimatedCost: Number(r.estimated_cost || 0),
  }));

  // By feature (multi-currency safe)
  const featureRows = db
    .prepare(`
      SELECT l.feature,
             UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY')) AS cur,
             COUNT(*) AS calls,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND l.estimated_cost IS NOT NULL THEN l.estimated_cost ELSE 0 END), 0) AS estimated_cost
      FROM ai_usage_logs l
      WHERE ${whereClause}
      GROUP BY l.feature, UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY'))
    `)
    .all(...binds) as Array<Record<string, unknown>>;

  const featureMap = new Map<string, { feature: string; label: string; calls: number; totalTokens: number; estimatedCost: number; costByCurrency: Record<string, number> }>();
  for (const r of featureRows) {
    const f = String(r.feature);
    const cur = String(r.cur || 'CNY');
    const item = featureMap.get(f) || {
      feature: f,
      label: AI_FEATURE_LABELS[f] || f,
      calls: 0,
      totalTokens: 0,
      estimatedCost: 0,
      costByCurrency: {},
    };
    item.calls += Number(r.calls || 0);
    item.totalTokens += Number(r.total_tokens || 0);
    const cost = Number(r.estimated_cost || 0);
    item.estimatedCost += cost;
    if (cost > 0) item.costByCurrency[cur] = (item.costByCurrency[cur] || 0) + cost;
    featureMap.set(f, item);
  }
  const byFeature = Array.from(featureMap.values()).sort((a, b) => b.totalTokens - a.totalTokens);

  // By course
  const courseRows = db
    .prepare(`
      SELECT COALESCE(l.course_id, 'global') AS cid,
             COALESCE(c.name, '全局/系统') AS course_name,
             UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY')) AS cur,
             COUNT(*) AS calls,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND l.estimated_cost IS NOT NULL THEN l.estimated_cost ELSE 0 END), 0) AS estimated_cost
      FROM ai_usage_logs l
      LEFT JOIN courses c ON l.course_id = c.id
      WHERE ${whereClause}
      GROUP BY COALESCE(l.course_id, 'global'), UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY'))
    `)
    .all(...binds) as Array<Record<string, unknown>>;

  const courseMap = new Map<string, { courseId: string; courseName: string; calls: number; totalTokens: number; estimatedCost: number; costByCurrency: Record<string, number> }>();
  for (const r of courseRows) {
    const cid = String(r.cid);
    const cur = String(r.cur || 'CNY');
    const item = courseMap.get(cid) || {
      courseId: cid,
      courseName: String(r.course_name),
      calls: 0,
      totalTokens: 0,
      estimatedCost: 0,
      costByCurrency: {},
    };
    item.calls += Number(r.calls || 0);
    item.totalTokens += Number(r.total_tokens || 0);
    const cost = Number(r.estimated_cost || 0);
    item.estimatedCost += cost;
    if (cost > 0) item.costByCurrency[cur] = (item.costByCurrency[cur] || 0) + cost;
    courseMap.set(cid, item);
  }
  const byCourse = Array.from(courseMap.values()).sort((a, b) => b.totalTokens - a.totalTokens);

  // By model (grouped by provider + model)
  const byModel = (
    db
      .prepare(`
        SELECT LOWER(COALESCE(NULLIF(l.provider, ''), 'deepseek')) AS prov,
               l.model,
               UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY')) AS cur,
               COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND l.estimated_cost IS NOT NULL THEN l.estimated_cost ELSE 0 END), 0) AS estimated_cost
        FROM ai_usage_logs l
        WHERE ${whereClause}
        GROUP BY LOWER(COALESCE(NULLIF(l.provider, ''), 'deepseek')), l.model, UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY'))
        ORDER BY total_tokens DESC
      `)
      .all(...binds) as Array<Record<string, unknown>>
  ).map((r) => ({
    provider: normalizeProviderKey(r.prov),
    model: String(r.model),
    currency: String(r.cur || 'CNY'),
    calls: Number(r.calls || 0),
    totalTokens: Number(r.total_tokens || 0),
    estimatedCost: Number(r.estimated_cost || 0),
  }));

  const recentLogs = (
    db
      .prepare(`
        SELECT l.*, c.name AS course_name, u.username, u.display_name
        FROM ai_usage_logs l
        LEFT JOIN courses c ON l.course_id = c.id
        LEFT JOIN users u ON l.user_id = u.id
        WHERE ${whereClause}
        ORDER BY l.created_at DESC
        LIMIT 80
      `)
      .all(...binds) as Array<Record<string, unknown>>
  ).map(serializeLogRow);

  const allUsers = db.prepare('SELECT id, username, display_name, role FROM users ORDER BY created_at ASC').all();
  const allCourses = db.prepare('SELECT id, name FROM courses ORDER BY name ASC').all();
  const distinctModels = (
    db.prepare('SELECT DISTINCT model FROM ai_usage_logs ORDER BY model ASC').all() as Array<{ model: string }>
  ).map((m) => m.model);
  const distinctProviders = Array.from(
    new Set([
      'deepseek',
      'gemini',
      ...(db.prepare('SELECT DISTINCT LOWER(provider) AS provider FROM ai_usage_logs WHERE provider != \'\'').all() as Array<{ provider: string }>).map(
        (p) => p.provider
      ),
    ])
  );

  res.json({
    timezone: 'Asia/Shanghai',
    effectiveRange: { range, startDate: df.effectiveStart, endDate: df.effectiveEnd },
    kpi: {
      todayTokens: Number(kpiToday?.total_tokens || 0),
      todayCost: Number(kpiTodayCostByCurrency.CNY || 0),
      todayCostByCurrency: kpiTodayCostByCurrency,
      todayCalls: Number(kpiToday?.calls || 0),
      todayUnknownCalls: Number(kpiToday?.unknown_calls || 0),
      monthTokens: Number(kpiMonth?.total_tokens || 0),
      monthCost: Number(kpiMonthCostByCurrency.CNY || 0),
      monthCostByCurrency: kpiMonthCostByCurrency,
      monthCalls: Number(kpiMonth?.calls || 0),
      monthUnknownCalls: Number(kpiMonth?.unknown_calls || 0),
      allTimeTokens: Number(kpiAll?.total_tokens || 0),
      allTimeCost: Number(kpiAllCostByCurrency.CNY || 0),
      allTimeCostByCurrency: kpiAllCostByCurrency,
      allTimeCalls: Number(kpiAll?.calls || 0),
      allTimeUnknownCalls: Number(kpiAll?.unknown_calls || 0),
      providerCostMatrix: kpiProviderCostMatrix,
    },
    filteredSummary: {
      totalCalls: Number(summary?.total_calls || 0),
      confirmedCalls: Number(summary?.confirmed_calls || 0),
      unknownUsageCalls: Number(summary?.unknown_calls || 0),
      estimatedCalls: Number(summary?.estimated_calls || 0),
      failedCalls: Number(summary?.failed_calls || 0),
      unpricedCalls: Number(summary?.unpriced_calls || 0),
      activeUsers: Number(summary?.active_users || 0),
      promptTokens: totalPrompt,
      completionTokens: Number(summary?.completion_tokens || 0),
      totalTokens: totalTokensSum,
      cacheHitTokens: totalCacheHit,
      cacheMissTokens: Number(summary?.cache_miss_tokens || 0),
      reasoningTokens: Number(summary?.reasoning_tokens || 0),
      cacheHitRate,
      estimatedCost: totalCostSum,
      costByCurrency: filteredCostByCurrency,
    },
    byProvider,
    usersBreakdown,
    dailyTrend,
    byFeature,
    byCourse,
    byModel,
    recentLogs,
    filterOptions: {
      users: allUsers,
      courses: allCourses,
      providers: distinctProviders.map((key) => ({ key, label: PROVIDER_LABELS[key] || key })),
      models: distinctModels,
      features: Object.entries(AI_FEATURE_LABELS).map(([key, label]) => ({ key, label })),
    },
  });
});

// =========================================================================
// 3. ADMIN SINGLE-USER DRILL-DOWN
// =========================================================================

router.get('/admin/user/:userId', requireAdmin, (req, res) => {
  const targetUserId = req.params.userId;
  const { range = '30d', startDate, endDate, provider } = req.query as Record<string, string | undefined>;
  const df = buildDateFilter({ range, startDate, endDate });

  const userCond = targetUserId === 'system' ? "(l.user_id IS NULL OR l.user_id = 'system')" : 'l.user_id = ?';
  const conds: string[] = [df.whereSql, userCond];
  const binds: string[] = targetUserId === 'system' ? [...df.bind] : [...df.bind, targetUserId];
  if (provider && provider !== 'all') {
    conds.push('LOWER(l.provider) = ?');
    binds.push(provider.toLowerCase());
  }
  const whereClause = conds.join(' AND ');

  const userInfo =
    targetUserId === 'system'
      ? { id: 'system', username: 'system', display_name: '系统任务', role: 'system' }
      : (db.prepare('SELECT id, username, display_name, role, is_active, created_at, last_login_at FROM users WHERE id = ?').get(targetUserId) as
          | Record<string, unknown>
          | undefined);

  if (!userInfo) {
    res.status(404).json({ error: '用户不存在' });
    return;
  }

  const summary = db
    .prepare(`
      SELECT COUNT(*) AS calls,
             SUM(CASE WHEN l.status != 'success' THEN 1 ELSE 0 END) AS failed_calls,
             SUM(CASE WHEN l.usage_source = 'unknown' THEN 1 ELSE 0 END) AS unknown_calls,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.prompt_tokens ELSE 0 END), 0) AS prompt_tokens,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.completion_tokens ELSE 0 END), 0) AS completion_tokens,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.cache_hit_tokens, 0) ELSE 0 END), 0) AS cache_hit_tokens,
             COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
      FROM ai_usage_logs l
      WHERE ${whereClause}
    `)
    .get(...binds) as Record<string, number>;

  const costByCurrency = queryCostByCurrency(whereClause, binds);
  const byProvider = queryProviderBreakdown(whereClause, binds);

  const dailyTrend = (
    db
      .prepare(`
        SELECT l.shanghai_date AS date, COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND LOWER(l.provider) = 'deepseek' THEN l.total_tokens ELSE 0 END), 0) AS deepseek_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' AND LOWER(l.provider) = 'gemini' THEN l.total_tokens ELSE 0 END), 0) AS gemini_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
        FROM ai_usage_logs l
        WHERE ${whereClause}
        GROUP BY l.shanghai_date ORDER BY l.shanghai_date ASC
      `)
      .all(...binds) as Array<Record<string, unknown>>
  ).map((r) => ({
    date: String(r.date),
    calls: Number(r.calls || 0),
    totalTokens: Number(r.total_tokens || 0),
    deepseekTokens: Number(r.deepseek_tokens || 0),
    geminiTokens: Number(r.gemini_tokens || 0),
    estimatedCost: Number(r.estimated_cost || 0),
  }));

  const byCourse = (
    db
      .prepare(`
        SELECT COALESCE(l.course_id, 'global') AS cid, COALESCE(c.name, '全局/系统') AS course_name,
               COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
        FROM ai_usage_logs l LEFT JOIN courses c ON l.course_id = c.id
        WHERE ${whereClause}
        GROUP BY COALESCE(l.course_id, 'global') ORDER BY total_tokens DESC
      `)
      .all(...binds) as Array<Record<string, unknown>>
  ).map((r) => ({
    courseId: String(r.cid),
    courseName: String(r.course_name),
    calls: Number(r.calls || 0),
    totalTokens: Number(r.total_tokens || 0),
    estimatedCost: Number(r.estimated_cost || 0),
  }));

  const byFeature = (
    db
      .prepare(`
        SELECT l.feature, COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
        FROM ai_usage_logs l WHERE ${whereClause}
        GROUP BY l.feature ORDER BY total_tokens DESC
      `)
      .all(...binds) as Array<Record<string, unknown>>
  ).map((r) => ({
    feature: String(r.feature),
    label: AI_FEATURE_LABELS[String(r.feature)] || String(r.feature),
    calls: Number(r.calls || 0),
    totalTokens: Number(r.total_tokens || 0),
    estimatedCost: Number(r.estimated_cost || 0),
  }));

  const byModel = (
    db
      .prepare(`
        SELECT LOWER(COALESCE(NULLIF(l.provider, ''), 'deepseek')) AS prov,
               l.model,
               UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY')) AS cur,
               COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
        FROM ai_usage_logs l WHERE ${whereClause}
        GROUP BY LOWER(COALESCE(NULLIF(l.provider, ''), 'deepseek')), l.model, UPPER(COALESCE(NULLIF(l.currency, ''), 'CNY'))
        ORDER BY total_tokens DESC
      `)
      .all(...binds) as Array<Record<string, unknown>>
  ).map((r) => ({
    provider: normalizeProviderKey(r.prov),
    model: String(r.model),
    currency: String(r.cur || 'CNY'),
    calls: Number(r.calls || 0),
    totalTokens: Number(r.total_tokens || 0),
    estimatedCost: Number(r.estimated_cost || 0),
  }));

  const logs = (
    db
      .prepare(`
        SELECT l.*, c.name AS course_name, u.username, u.display_name
        FROM ai_usage_logs l
        LEFT JOIN courses c ON l.course_id = c.id
        LEFT JOIN users u ON l.user_id = u.id
        WHERE ${whereClause}
        ORDER BY l.created_at DESC
        LIMIT 100
      `)
      .all(...binds) as Array<Record<string, unknown>>
  ).map(serializeLogRow);

  const calls = Number(summary?.calls || 0);
  const cost = Number(summary?.estimated_cost || 0);

  res.json({
    user: {
      id: String(userInfo.id),
      username: String(userInfo.username),
      displayName: String(userInfo.display_name),
      role: String(userInfo.role),
    },
    summary: {
      calls,
      failedCalls: Number(summary?.failed_calls || 0),
      unknownCalls: Number(summary?.unknown_calls || 0),
      promptTokens: Number(summary?.prompt_tokens || 0),
      completionTokens: Number(summary?.completion_tokens || 0),
      totalTokens: Number(summary?.total_tokens || 0),
      cacheHitTokens: Number(summary?.cache_hit_tokens || 0),
      estimatedCost: cost,
      costByCurrency,
      avgCostPerCall: calls > 0 ? cost / calls : 0,
    },
    byProvider,
    quotaStatus: targetUserId !== 'system' ? getUserQuotaStatus(targetUserId) : null,
    dailyTrend,
    byCourse,
    byFeature,
    byModel,
    logs,
  });
});

// =========================================================================
// 4. CSV EXPORT (ADMIN ONLY)
// =========================================================================

router.get('/admin/export.csv', requireAdmin, (req, res) => {
  const { range = '30d', startDate, endDate, userId, courseId, provider, model, feature } = req.query as Record<
    string,
    string | undefined
  >;
  const df = buildDateFilter({ range, startDate, endDate });
  const conds: string[] = [df.whereSql];
  const binds: string[] = [...df.bind];

  if (userId && userId !== 'all') {
    if (userId === 'system') conds.push("(l.user_id IS NULL OR l.user_id = 'system')");
    else {
      conds.push('l.user_id = ?');
      binds.push(userId);
    }
  }
  if (courseId && courseId !== 'all') {
    conds.push('l.course_id = ?');
    binds.push(courseId);
  }
  if (provider && provider !== 'all') {
    conds.push('LOWER(l.provider) = ?');
    binds.push(provider.toLowerCase());
  }
  if (model && model !== 'all') {
    conds.push('l.model = ?');
    binds.push(model);
  }
  if (feature && feature !== 'all') {
    conds.push('l.feature = ?');
    binds.push(feature);
  }

  const rows = db
    .prepare(`
      SELECT l.*, c.name AS course_name, u.username, u.display_name
      FROM ai_usage_logs l
      LEFT JOIN courses c ON l.course_id = c.id
      LEFT JOIN users u ON l.user_id = u.id
      WHERE ${conds.join(' AND ')}
      ORDER BY l.created_at DESC
      LIMIT 5000
    `)
    .all(...binds) as Array<Record<string, unknown>>;

  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  const headers = [
    '记录时间(UTC)',
    '统计日期(Asia/Shanghai)',
    '用户名',
    '姓名',
    '服务商',
    '功能',
    '课程',
    '模型',
    '流式',
    '尝试次数',
    '输入Token',
    '输出Token',
    '总Token',
    '缓存命中Token',
    '缓存未命中Token',
    '推理Token',
    '预估费用',
    '币种',
    '用量来源',
    '状态',
    '耗时ms',
    'Provider请求ID',
  ];

  const lines = [headers.join(',')];
  for (const r of rows) {
    const item = serializeLogRow(r);
    lines.push(
      [
        item.createdAt,
        item.shanghaiDate,
        item.username,
        item.displayName,
        item.providerLabel,
        item.featureLabel,
        item.courseName || '',
        item.model,
        item.isStream ? '是' : '否',
        item.attemptNo,
        item.promptTokens ?? '',
        item.completionTokens ?? '',
        item.totalTokens ?? '',
        item.cacheHitTokens ?? '',
        item.cacheMissTokens ?? '',
        item.reasoningTokens ?? '',
        item.estimatedCost !== null ? item.estimatedCost.toFixed(6) : '',
        item.currency,
        item.usageSource,
        item.status,
        item.durationMs,
        item.providerRequestId,
      ]
        .map(esc)
        .join(',')
    );
  }

  const { date: today } = getShanghaiDateParts();
  logSecurityAudit({
    eventType: 'data.export',
    actorUserId: req.user?.id || null,
    actorUsername: req.user?.username || '',
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { resource: 'ai_usage_csv', rowCount: rows.length, range },
  });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="examcraft-ai-usage-${today}.csv"`);
  res.send('\uFEFF' + lines.join('\n'));
});

// =========================================================================
// 5. MODEL PRICING CONFIG (ADMIN ONLY — NEVER MUTATES HISTORICAL COSTS)
// =========================================================================

router.get('/admin/pricing', requireAdmin, (_req, res) => {
  res.json({ items: listModelPricings() });
});

router.put('/admin/pricing', requireAdmin, requireAdminStepUp, (req, res) => {
  const {
    modelPattern = '',
    provider = 'deepseek',
    currency = 'CNY',
    cacheHitPer1M,
    cacheMissPer1M,
    outputPer1M,
    isHighCost = false,
    effectiveFrom,
    notes = '',
  } = (req.body || {}) as Record<string, unknown>;

  const pattern = String(modelPattern).trim();
  const normalizedProv = normalizeProviderKey(provider);
  if (!pattern) {
    res.status(400).json({ error: '请输入模型名称或匹配模式（如 deepseek-chat、gemini-2.5-flash 或 *）' });
    return;
  }

  const hit = Number(cacheHitPer1M);
  const miss = Number(cacheMissPer1M);
  const out = Number(outputPer1M);
  if (!Number.isFinite(hit) || hit < 0 || !Number.isFinite(miss) || miss < 0 || !Number.isFinite(out) || out < 0) {
    res.status(400).json({ error: '价格必须为大于等于 0 的数字' });
    return;
  }

  const now = nowIso();
  const eff = typeof effectiveFrom === 'string' && effectiveFrom.trim() ? effectiveFrom.trim() : now;

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO ai_model_pricing
        (id, model_pattern, provider, currency, cache_hit_per_1m, cache_miss_per_1m, output_per_1m, is_high_cost, effective_from, notes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, model_pattern) DO UPDATE SET
        currency = excluded.currency,
        cache_hit_per_1m = excluded.cache_hit_per_1m,
        cache_miss_per_1m = excluded.cache_miss_per_1m,
        output_per_1m = excluded.output_per_1m,
        is_high_cost = excluded.is_high_cost,
        effective_from = excluded.effective_from,
        notes = excluded.notes,
        updated_at = excluded.updated_at
    `).run(
      uid(),
      pattern,
      normalizedProv,
      String(currency || (normalizedProv === 'gemini' ? 'USD' : 'CNY')).toUpperCase(),
      hit,
      miss,
      out,
      isHighCost ? 1 : 0,
      eff,
      String(notes || ''),
      now
    );
  });

  logSecurityAudit({
    eventType: 'settings.ai.updated',
    actorUserId: req.user?.id || null,
    actorUsername: req.user?.username || '',
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { scope: 'model_pricing', provider: normalizedProv, modelPattern: pattern, currency: String(currency || '').toUpperCase() },
  });
  res.json({ ok: true, items: listModelPricings() });
});

router.delete('/admin/pricing/:id', requireAdmin, requireAdminStepUp, (req, res) => {
  withDbRetry(() => {
    db.prepare('DELETE FROM ai_model_pricing WHERE id = ?').run(req.params.id);
  });
  logSecurityAudit({
    eventType: 'settings.ai.updated',
    actorUserId: req.user?.id || null,
    actorUsername: req.user?.username || '',
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { scope: 'model_pricing_delete', pricingId: req.params.id },
  });
  res.json({ ok: true, items: listModelPricings() });
});

// =========================================================================
// 6. PER-USER QUOTA & PROVIDER PERMISSION CONFIG (ADMIN ONLY)
// =========================================================================

router.get('/admin/quotas', requireAdmin, (_req, res) => {
  const users = db
    .prepare('SELECT id, username, display_name, role, is_active FROM users ORDER BY created_at ASC')
    .all() as Array<{ id: string; username: string; display_name: string; role: string; is_active: number }>;

  res.json({
    items: users.map((u) => ({
      userId: u.id,
      username: u.username,
      displayName: u.display_name,
      role: u.role,
      isActive: Boolean(u.is_active),
      ...getUserQuotaStatus(u.id),
    })),
  });
});

router.put('/admin/quotas/:userId', requireAdmin, requireAdminStepUp, (req, res) => {
  const targetUserId = req.params.userId;
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(targetUserId);
  if (!user) {
    res.status(404).json({ error: '用户不存在' });
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const existing = getUserQuotaConfig(targetUserId);
  const parseNullableNum = (v: unknown, fallback: number | null): number | null => {
    if (v === undefined) return fallback;
    if (v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const parseNullableInt = (v: unknown, fallback: number | null): number | null => {
    const n = parseNullableNum(v, fallback);
    return n === null ? null : Math.round(n);
  };

  const dailyTokenLimit = parseNullableInt(body.dailyTokenLimit, existing.dailyTokenLimit);
  const monthlyTokenLimit = parseNullableInt(body.monthlyTokenLimit, existing.monthlyTokenLimit);
  const dailyCostLimit = parseNullableNum(body.dailyCostLimit, existing.dailyCostLimit);
  const monthlyCostLimit = parseNullableNum(body.monthlyCostLimit, existing.monthlyCostLimit);
  const dailyCostLimitUsd = parseNullableNum(body.dailyCostLimitUsd, existing.dailyCostLimitUsd);
  const monthlyCostLimitUsd = parseNullableNum(body.monthlyCostLimitUsd, existing.monthlyCostLimitUsd);
  const allowBatchGenerate = body.allowBatchGenerate === undefined ? (existing.allowBatchGenerate ? 1 : 0) : body.allowBatchGenerate ? 1 : 0;
  const allowFullMockAi = body.allowFullMockAi === undefined ? (existing.allowFullMockAi ? 1 : 0) : body.allowFullMockAi ? 1 : 0;
  const allowHighCostModel = body.allowHighCostModel === undefined ? (existing.allowHighCostModel ? 1 : 0) : body.allowHighCostModel ? 1 : 0;
  const allowDeepSeek = body.allowDeepSeek === undefined ? (existing.allowDeepSeek ? 1 : 0) : body.allowDeepSeek ? 1 : 0;
  const allowGemini = body.allowGemini === undefined ? (existing.allowGemini ? 1 : 0) : body.allowGemini ? 1 : 0;
  const allowedModels = Array.isArray(body.allowedModels)
    ? Array.from(new Set(body.allowedModels.map((x) => String(x || '').trim()).filter(Boolean)))
    : existing.allowedModels;
  const deepseekDailyTokenLimit = parseNullableInt(body.deepseekDailyTokenLimit, existing.deepseekDailyTokenLimit);
  const deepseekMonthlyTokenLimit = parseNullableInt(body.deepseekMonthlyTokenLimit, existing.deepseekMonthlyTokenLimit);
  const geminiDailyTokenLimit = parseNullableInt(body.geminiDailyTokenLimit, existing.geminiDailyTokenLimit);
  const geminiMonthlyTokenLimit = parseNullableInt(body.geminiMonthlyTokenLimit, existing.geminiMonthlyTokenLimit);
  const now = nowIso();

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO ai_user_quotas (
        user_id, daily_token_limit, monthly_token_limit, daily_cost_limit, monthly_cost_limit,
        daily_cost_limit_usd, monthly_cost_limit_usd,
        allow_batch_generate, allow_full_mock_ai, allow_high_cost_model,
        allow_deepseek, allow_gemini, allowed_models_json,
        deepseek_daily_token_limit, deepseek_monthly_token_limit,
        gemini_daily_token_limit, gemini_monthly_token_limit,
        preferred_provider, preferred_model, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        daily_token_limit = excluded.daily_token_limit,
        monthly_token_limit = excluded.monthly_token_limit,
        daily_cost_limit = excluded.daily_cost_limit,
        monthly_cost_limit = excluded.monthly_cost_limit,
        daily_cost_limit_usd = excluded.daily_cost_limit_usd,
        monthly_cost_limit_usd = excluded.monthly_cost_limit_usd,
        allow_batch_generate = excluded.allow_batch_generate,
        allow_full_mock_ai = excluded.allow_full_mock_ai,
        allow_high_cost_model = excluded.allow_high_cost_model,
        allow_deepseek = excluded.allow_deepseek,
        allow_gemini = excluded.allow_gemini,
        allowed_models_json = excluded.allowed_models_json,
        deepseek_daily_token_limit = excluded.deepseek_daily_token_limit,
        deepseek_monthly_token_limit = excluded.deepseek_monthly_token_limit,
        gemini_daily_token_limit = excluded.gemini_daily_token_limit,
        gemini_monthly_token_limit = excluded.gemini_monthly_token_limit,
        updated_at = excluded.updated_at
    `).run(
      targetUserId,
      dailyTokenLimit,
      monthlyTokenLimit,
      dailyCostLimit,
      monthlyCostLimit,
      dailyCostLimitUsd,
      monthlyCostLimitUsd,
      allowBatchGenerate,
      allowFullMockAi,
      allowHighCostModel,
      allowDeepSeek,
      allowGemini,
      JSON.stringify(allowedModels),
      deepseekDailyTokenLimit,
      deepseekMonthlyTokenLimit,
      geminiDailyTokenLimit,
      geminiMonthlyTokenLimit,
      existing.preferredProvider || '',
      existing.preferredModel || '',
      now
    );
  });

  logSecurityAudit({
    eventType: 'settings.ai.updated',
    actorUserId: req.user?.id || null,
    actorUsername: req.user?.username || '',
    targetUserId,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { scope: 'user_quota', dailyCostLimit, monthlyCostLimit, dailyCostLimitUsd, monthlyCostLimitUsd },
  });

  res.json({ ok: true, quotaStatus: getUserQuotaStatus(targetUserId) });
});

export default router;
