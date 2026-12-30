import { Router } from 'express';
import { db, uid, nowIso, safeJsonParse, withDbRetry } from '../db.ts';
import { getReqUserId, requireAdmin } from '../shared/authContext.ts';
import {
  AI_FEATURE_LABELS,
  getShanghaiDateParts,
  shiftShanghaiDate,
  getUserQuotaConfig,
  getUserQuotaStatus,
  listModelPricings,
} from '../services/aiMetering.ts';

const router = Router();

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
  // 'all'
  return { whereSql: '1=1', bind: [], effectiveStart: null, effectiveEnd: null };
}

function serializeLogRow(r: Record<string, unknown>) {
  return {
    id: String(r.id),
    userId: r.user_id ? String(r.user_id) : null,
    username: r.username ? String(r.username) : r.user_id ? String(r.user_id) : 'system',
    displayName: r.display_name ? String(r.display_name) : r.user_id ? String(r.user_id) : '系统任务',
    provider: String(r.provider || ''),
    model: String(r.model || ''),
    feature: String(r.feature || 'other'),
    featureLabel: AI_FEATURE_LABELS[String(r.feature || 'other')] || String(r.feature || 'other'),
    courseId: r.course_id ? String(r.course_id) : null,
    courseName: r.course_name ? String(r.course_name) : null,
    questionId: r.question_id ? String(r.question_id) : null,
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
    estimatedCost: r.estimated_cost === null ? null : Number(r.estimated_cost),
    currency: String(r.currency || 'CNY'),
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
     FROM ai_usage_logs
     WHERE user_id = ? ${extraWhere}`;

  const todayAgg = db.prepare(aggSql('AND shanghai_date = ?')).get(userId, today) as Record<string, number>;
  const monthAgg = db.prepare(aggSql('AND shanghai_month = ?')).get(userId, thisMonth) as Record<string, number>;
  const allAgg = db.prepare(aggSql('')).get(userId) as Record<string, number>;

  const quotaStatus = getUserQuotaStatus(userId);

  const byFeature = (
    db
      .prepare(`
        SELECT feature,
               COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN total_tokens ELSE 0 END), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN COALESCE(estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
        FROM ai_usage_logs
        WHERE user_id = ? AND shanghai_month = ?
        GROUP BY feature
        ORDER BY total_tokens DESC
      `)
      .all(userId, thisMonth) as Array<Record<string, unknown>>
  ).map((r) => ({
    feature: String(r.feature),
    label: AI_FEATURE_LABELS[String(r.feature)] || String(r.feature),
    calls: Number(r.calls || 0),
    totalTokens: Number(r.total_tokens || 0),
    estimatedCost: Number(r.estimated_cost || 0),
  }));

  const dailyTrend = (
    db
      .prepare(`
        SELECT shanghai_date AS date,
               COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN prompt_tokens ELSE 0 END), 0) AS prompt_tokens,
               COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN completion_tokens ELSE 0 END), 0) AS completion_tokens,
               COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN total_tokens ELSE 0 END), 0) AS total_tokens,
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
      estimatedCost: Number(todayAgg?.estimated_cost || 0),
    },
    month: {
      calls: Number(monthAgg?.calls || 0),
      unknownCalls: Number(monthAgg?.unknown_calls || 0),
      promptTokens: Number(monthAgg?.prompt_tokens || 0),
      completionTokens: Number(monthAgg?.completion_tokens || 0),
      totalTokens: Number(monthAgg?.total_tokens || 0),
      cacheHitTokens: Number(monthAgg?.cache_hit_tokens || 0),
      estimatedCost: Number(monthAgg?.estimated_cost || 0),
    },
    allTime: {
      calls: Number(allAgg?.calls || 0),
      unknownCalls: Number(allAgg?.unknown_calls || 0),
      totalTokens: Number(allAgg?.total_tokens || 0),
      estimatedCost: Number(allAgg?.estimated_cost || 0),
    },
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
    model,
    feature,
    sortBy = 'totalTokens',
  } = req.query as Record<string, string | undefined>;

  const { date: today, month: thisMonth } = getShanghaiDateParts();

  // Global KPI header (unfiltered by range so admin always sees Today / Month / Cumulative)
  const kpiSql = (where: string) =>
    `SELECT
       COUNT(*) AS calls,
       SUM(CASE WHEN usage_source = 'unknown' THEN 1 ELSE 0 END) AS unknown_calls,
       COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN total_tokens ELSE 0 END), 0) AS total_tokens,
       COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN COALESCE(estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
     FROM ai_usage_logs WHERE ${where}`;

  const kpiToday = db.prepare(kpiSql('shanghai_date = ?')).get(today) as Record<string, number>;
  const kpiMonth = db.prepare(kpiSql('shanghai_month = ?')).get(thisMonth) as Record<string, number>;
  const kpiAll = db.prepare(kpiSql('1=1')).get() as Record<string, number>;

  // Filtered query clauses
  const df = buildDateFilter({ range, startDate, endDate });
  const conds: string[] = [df.whereSql];
  const binds: string[] = [...df.bind];

  if (userId && userId !== 'all') {
    if (userId === 'system') {
      conds.push('(l.user_id IS NULL OR l.user_id = \'system\')');
    } else {
      conds.push('l.user_id = ?');
      binds.push(userId);
    }
  }
  if (courseId && courseId !== 'all') {
    conds.push('l.course_id = ?');
    binds.push(courseId);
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

  const totalPrompt = Number(summary?.prompt_tokens || 0);
  const totalCacheHit = Number(summary?.cache_hit_tokens || 0);
  const totalTokensSum = Number(summary?.total_tokens || 0);
  const totalCostSum = Number(summary?.estimated_cost || 0);
  const cacheHitRate = totalPrompt > 0 ? Math.round((totalCacheHit / totalPrompt) * 1000) / 10 : 0;

  // Per-user breakdown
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
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.cache_hit_tokens, 0) ELSE 0 END), 0) AS cache_hit_tokens,
        COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost,
        MAX(l.created_at) AS last_used_at
      FROM ai_usage_logs l
      LEFT JOIN users u ON l.user_id = u.id
      WHERE ${whereClause}
      GROUP BY COALESCE(l.user_id, 'system')
    `)
    .all(...binds) as Array<Record<string, unknown>>;

  const usersBreakdown = userRows.map((r) => {
    const uidKey = String(r.uid_key);
    const t = Number(r.total_tokens || 0);
    const cost = Number(r.estimated_cost || 0);
    const calls = Number(r.calls || 0);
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
      cacheHitTokens: Number(r.cache_hit_tokens || 0),
      estimatedCost: cost,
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
  } else {
    usersBreakdown.sort((a, b) => b.totalTokens - a.totalTokens);
  }

  // Daily trend
  const dailyTrend = (
    db
      .prepare(`
        SELECT l.shanghai_date AS date,
               COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.prompt_tokens ELSE 0 END), 0) AS prompt_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.completion_tokens ELSE 0 END), 0) AS completion_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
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
    cacheHitTokens: Number(r.cache_hit_tokens || 0),
    estimatedCost: Number(r.estimated_cost || 0),
  }));

  // By feature
  const byFeature = (
    db
      .prepare(`
        SELECT l.feature,
               COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
        FROM ai_usage_logs l
        WHERE ${whereClause}
        GROUP BY l.feature
        ORDER BY estimated_cost DESC, total_tokens DESC
      `)
      .all(...binds) as Array<Record<string, unknown>>
  ).map((r) => ({
    feature: String(r.feature),
    label: AI_FEATURE_LABELS[String(r.feature)] || String(r.feature),
    calls: Number(r.calls || 0),
    totalTokens: Number(r.total_tokens || 0),
    estimatedCost: Number(r.estimated_cost || 0),
  }));

  // By course
  const byCourse = (
    db
      .prepare(`
        SELECT COALESCE(l.course_id, 'global') AS cid,
               COALESCE(c.name, '全局/系统') AS course_name,
               COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
        FROM ai_usage_logs l
        LEFT JOIN courses c ON l.course_id = c.id
        WHERE ${whereClause}
        GROUP BY COALESCE(l.course_id, 'global')
        ORDER BY estimated_cost DESC, total_tokens DESC
      `)
      .all(...binds) as Array<Record<string, unknown>>
  ).map((r) => ({
    courseId: String(r.cid),
    courseName: String(r.course_name),
    calls: Number(r.calls || 0),
    totalTokens: Number(r.total_tokens || 0),
    estimatedCost: Number(r.estimated_cost || 0),
  }));

  // By model
  const byModel = (
    db
      .prepare(`
        SELECT l.model,
               COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
        FROM ai_usage_logs l
        WHERE ${whereClause}
        GROUP BY l.model
        ORDER BY total_tokens DESC
      `)
      .all(...binds) as Array<Record<string, unknown>>
  ).map((r) => ({
    model: String(r.model),
    calls: Number(r.calls || 0),
    totalTokens: Number(r.total_tokens || 0),
    estimatedCost: Number(r.estimated_cost || 0),
  }));

  // Recent individual logs (for inspection)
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

  // Filter dropdown options
  const allUsers = db.prepare('SELECT id, username, display_name, role FROM users ORDER BY created_at ASC').all();
  const allCourses = db.prepare('SELECT id, name FROM courses ORDER BY name ASC').all();
  const distinctModels = (
    db.prepare('SELECT DISTINCT model FROM ai_usage_logs ORDER BY model ASC').all() as Array<{ model: string }>
  ).map((m) => m.model);

  res.json({
    timezone: 'Asia/Shanghai',
    effectiveRange: { range, startDate: df.effectiveStart, endDate: df.effectiveEnd },
    kpi: {
      todayTokens: Number(kpiToday?.total_tokens || 0),
      todayCost: Number(kpiToday?.estimated_cost || 0),
      todayCalls: Number(kpiToday?.calls || 0),
      monthTokens: Number(kpiMonth?.total_tokens || 0),
      monthCost: Number(kpiMonth?.estimated_cost || 0),
      monthCalls: Number(kpiMonth?.calls || 0),
      allTimeTokens: Number(kpiAll?.total_tokens || 0),
      allTimeCost: Number(kpiAll?.estimated_cost || 0),
      allTimeCalls: Number(kpiAll?.calls || 0),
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
    },
    usersBreakdown,
    dailyTrend,
    byFeature,
    byCourse,
    byModel,
    recentLogs,
    filterOptions: {
      users: allUsers,
      courses: allCourses,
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
  const { range = '30d', startDate, endDate } = req.query as Record<string, string | undefined>;
  const df = buildDateFilter({ range, startDate, endDate });

  const userCond = targetUserId === 'system' ? "(l.user_id IS NULL OR l.user_id = 'system')" : 'l.user_id = ?';
  const binds = targetUserId === 'system' ? [...df.bind] : [...df.bind, targetUserId];
  const whereClause = `${df.whereSql} AND ${userCond}`;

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

  const dailyTrend = (
    db
      .prepare(`
        SELECT l.shanghai_date AS date, COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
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
        SELECT l.model, COUNT(*) AS calls,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN l.total_tokens ELSE 0 END), 0) AS total_tokens,
               COALESCE(SUM(CASE WHEN l.usage_source = 'provider_usage' THEN COALESCE(l.estimated_cost, 0) ELSE 0 END), 0) AS estimated_cost
        FROM ai_usage_logs l WHERE ${whereClause}
        GROUP BY l.model ORDER BY total_tokens DESC
      `)
      .all(...binds) as Array<Record<string, unknown>>
  ).map((r) => ({
    model: String(r.model),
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
      avgCostPerCall: calls > 0 ? cost / calls : 0,
    },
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
  const { range = '30d', startDate, endDate, userId, courseId, model, feature } = req.query as Record<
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

router.put('/admin/pricing', requireAdmin, (req, res) => {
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
  if (!pattern) {
    res.status(400).json({ error: '请输入模型名称或匹配模式（如 deepseek-chat 或 *）' });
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
      ON CONFLICT(model_pattern) DO UPDATE SET
        provider = excluded.provider,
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
      String(provider || 'deepseek'),
      String(currency || 'CNY').toUpperCase(),
      hit,
      miss,
      out,
      isHighCost ? 1 : 0,
      eff,
      String(notes || ''),
      now
    );
  });

  res.json({ ok: true, items: listModelPricings() });
});

router.delete('/admin/pricing/:id', requireAdmin, (req, res) => {
  withDbRetry(() => {
    db.prepare('DELETE FROM ai_model_pricing WHERE id = ?').run(req.params.id);
  });
  res.json({ ok: true, items: listModelPricings() });
});

// =========================================================================
// 6. PER-USER QUOTA CONFIG (ADMIN ONLY)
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

router.put('/admin/quotas/:userId', requireAdmin, (req, res) => {
  const targetUserId = req.params.userId;
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(targetUserId);
  if (!user) {
    res.status(404).json({ error: '用户不存在' });
    return;
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const parseNullableNum = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const parseNullableInt = (v: unknown): number | null => {
    const n = parseNullableNum(v);
    return n === null ? null : Math.round(n);
  };

  const dailyTokenLimit = parseNullableInt(body.dailyTokenLimit);
  const monthlyTokenLimit = parseNullableInt(body.monthlyTokenLimit);
  const dailyCostLimit = parseNullableNum(body.dailyCostLimit);
  const monthlyCostLimit = parseNullableNum(body.monthlyCostLimit);
  const allowBatchGenerate = body.allowBatchGenerate === undefined ? 1 : body.allowBatchGenerate ? 1 : 0;
  const allowFullMockAi = body.allowFullMockAi === undefined ? 1 : body.allowFullMockAi ? 1 : 0;
  const allowHighCostModel = body.allowHighCostModel === undefined ? 1 : body.allowHighCostModel ? 1 : 0;
  const now = nowIso();

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO ai_user_quotas (
        user_id, daily_token_limit, monthly_token_limit, daily_cost_limit, monthly_cost_limit,
        allow_batch_generate, allow_full_mock_ai, allow_high_cost_model, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        daily_token_limit = excluded.daily_token_limit,
        monthly_token_limit = excluded.monthly_token_limit,
        daily_cost_limit = excluded.daily_cost_limit,
        monthly_cost_limit = excluded.monthly_cost_limit,
        allow_batch_generate = excluded.allow_batch_generate,
        allow_full_mock_ai = excluded.allow_full_mock_ai,
        allow_high_cost_model = excluded.allow_high_cost_model,
        updated_at = excluded.updated_at
    `).run(
      targetUserId,
      dailyTokenLimit,
      monthlyTokenLimit,
      dailyCostLimit,
      monthlyCostLimit,
      allowBatchGenerate,
      allowFullMockAi,
      allowHighCostModel,
      now
    );
  });

  res.json({ ok: true, quotaStatus: getUserQuotaStatus(targetUserId) });
});

export default router;
