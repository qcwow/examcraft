import { AsyncLocalStorage } from 'node:async_hooks';
import { db, uid, nowIso, withDbRetry } from '../db.ts';
import { getShanghaiDateParts, shiftShanghaiDate } from './time.ts';
export { getShanghaiDateParts, shiftShanghaiDate };

export type AiFeatureKey =
  | 'chapter_guide'
  | 'chapter_tutor'
  | 'question_tutor'
  | 'question_tutor_compress'
  | 'question_verify'
  | 'question_generate'
  | 'question_diagram'
  | 'mock_exam_generate'
  | 'subjective_grade'
  | 'exam_grade'
  | 'mistake_variant'
  | 'kp_extract'
  | 'material_analyze'
  | 'past_exam_extract'
  | 'memorize_check'
  | 'daily_plan'
  | 'sprint_summary'
  | 'connection_test'
  | 'batch_generate'
  | 'other';

export const AI_FEATURE_LABELS: Record<string, string> = {
  chapter_guide: 'AI 章节精讲',
  chapter_tutor: '章节 AI 助教',
  question_tutor: '题目 AI 追问',
  question_tutor_compress: '对话上下文压缩',
  question_verify: 'AI 独立复核',
  question_generate: 'AI 生成题目',
  question_diagram: 'AI 题目图解生成',
  mock_exam_generate: 'AI 生成模拟卷',
  subjective_grade: 'AI 主观题批改',
  exam_grade: 'AI 整卷批改与诊断',
  mistake_variant: 'AI 错题变式',
  kp_extract: 'AI 知识点提取',
  material_analyze: 'AI 资料与蓝图分析',
  past_exam_extract: 'AI 真题提取',
  memorize_check: 'AI 默写检查',
  daily_plan: 'AI 复习计划',
  sprint_summary: 'AI 考前总结',
  connection_test: '管理员测试连接',
  batch_generate: '后台批量补题',
  other: '其他 AI 调用',
};

export interface AiRequestContextData {
  userId?: string | null;
  role?: 'admin' | 'student';
  feature?: AiFeatureKey;
  courseId?: string | null;
  questionId?: string | null;
  jobId?: string | null;
}

export interface AiUsageContext {
  userId?: string | null;
  feature?: AiFeatureKey;
  courseId?: string | null;
  questionId?: string | null;
  jobId?: string | null;
  skipQuotaCheck?: boolean;
}

export interface ModelPricing {
  id: string;
  modelPattern: string;
  provider: string;
  currency: string;
  cacheHitPer1M: number;
  cacheMissPer1M: number;
  outputPer1M: number;
  isHighCost: boolean;
  effectiveFrom: string;
  notes: string;
  updatedAt: string;
}

export interface UserAiQuota {
  userId: string;
  dailyTokenLimit: number | null;
  monthlyTokenLimit: number | null;
  dailyCostLimit: number | null;
  monthlyCostLimit: number | null;
  allowBatchGenerate: boolean;
  allowFullMockAi: boolean;
  allowHighCostModel: boolean;
  updatedAt: string;
}

export interface ParsedProviderUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cacheHitTokens: number | null;
  cacheMissTokens: number | null;
  reasoningTokens: number | null;
  usageSource: 'provider_usage' | 'unknown' | 'estimated';
}

export interface RecordedUsageSummary {
  logId: string;
  requestId: string;
  providerRequestId: string;
  model: string;
  feature: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cacheHitTokens: number | null;
  cacheMissTokens: number | null;
  reasoningTokens: number | null;
  estimatedCost: number | null;
  currency: string;
  usageSource: 'provider_usage' | 'unknown' | 'estimated';
  status: 'success' | 'error' | 'aborted' | 'timeout';
  durationMs: number;
}

export class AiQuotaExceededError extends Error {
  public readonly statusCode = 429;
  public readonly code = 'AI_QUOTA_EXCEEDED';
  constructor(message: string) {
    super(message);
    this.name = 'AiQuotaExceededError';
  }
}

// ===== ASYNC LOCAL STORAGE FOR SERVER-SIDE AUTH ATTRIBUTION =====
const aiRequestStorage = new AsyncLocalStorage<AiRequestContextData>();

export function runWithAiContext<T>(ctx: AiRequestContextData, fn: () => T): T {
  const parent = aiRequestStorage.getStore() || {};
  return aiRequestStorage.run({ ...parent, ...ctx }, fn);
}

export function getAmbientAiContext(): AiRequestContextData {
  return aiRequestStorage.getStore() || {};
}

export function resolveEffectiveUsageContext(explicit?: AiUsageContext): Required<
  Pick<AiUsageContext, 'feature'>
> & {
  userId: string | null;
  courseId: string | null;
  questionId: string | null;
  jobId: string | null;
  skipQuotaCheck: boolean;
} {
  const ambient = getAmbientAiContext();
  // Server session (ambient.userId) takes precedence unless explicit userId is passed by trusted server code (e.g. background job)
  const userId = explicit?.userId !== undefined ? explicit.userId : ambient.userId ?? null;
  return {
    userId,
    feature: explicit?.feature || ambient.feature || 'other',
    courseId: explicit?.courseId !== undefined ? explicit.courseId : ambient.courseId ?? null,
    questionId: explicit?.questionId !== undefined ? explicit.questionId : ambient.questionId ?? null,
    jobId: explicit?.jobId !== undefined ? explicit.jobId : ambient.jobId ?? null,
    skipQuotaCheck: Boolean(explicit?.skipQuotaCheck),
  };
}

// Time helpers imported & re-exported from ./time.ts above.

export function detectProviderFromUrl(apiBaseUrl: string): string {
  const u = (apiBaseUrl || '').toLowerCase();
  if (u.includes('deepseek.com')) return 'deepseek';
  if (u.includes('openai.com')) return 'openai';
  if (u.includes('dashscope.aliyuncs.com')) return 'dashscope';
  if (u.includes('siliconflow')) return 'siliconflow';
  if (u.includes('openrouter.ai')) return 'openrouter';
  if (u.includes('anthropic.com')) return 'anthropic';
  if (u.includes('127.0.0.1') || u.includes('localhost')) return 'local';
  try {
    return new URL(apiBaseUrl).hostname.replace(/^api\./, '');
  } catch {
    return 'custom';
  }
}

// ===== PRICING LOOKUP & CALCULATION =====
export function listModelPricings(): ModelPricing[] {
  const rows = db
    .prepare('SELECT * FROM ai_model_pricing ORDER BY CASE WHEN model_pattern = \'*\' THEN 1 ELSE 0 END, model_pattern ASC')
    .all() as Array<Record<string, unknown>>;
  return rows.map(rowToPricing);
}

function rowToPricing(r: Record<string, unknown>): ModelPricing {
  return {
    id: String(r.id),
    modelPattern: String(r.model_pattern),
    provider: String(r.provider || 'deepseek'),
    currency: String(r.currency || 'CNY'),
    cacheHitPer1M: Number(r.cache_hit_per_1m ?? 0),
    cacheMissPer1M: Number(r.cache_miss_per_1m ?? 0),
    outputPer1M: Number(r.output_per_1m ?? 0),
    isHighCost: Boolean(r.is_high_cost),
    effectiveFrom: String(r.effective_from || ''),
    notes: String(r.notes || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

export function findModelPricing(modelName: string): ModelPricing | null {
  const target = (modelName || '').trim().toLowerCase();
  if (!target) return null;
  const all = listModelPricings();
  // 1. Exact match (case-insensitive)
  const exact = all.find((p) => p.modelPattern.toLowerCase() === target);
  if (exact) return exact;
  // 2. Longest prefix / substring match (e.g. deepseek-chat-0324 -> deepseek-chat)
  const nonWildcard = all
    .filter((p) => p.modelPattern !== '*')
    .sort((a, b) => b.modelPattern.length - a.modelPattern.length);
  for (const p of nonWildcard) {
    const pat = p.modelPattern.toLowerCase();
    if (target.startsWith(pat) || target.includes(pat)) return p;
  }
  // 3. Wildcard fallback
  const wildcard = all.find((p) => p.modelPattern === '*');
  return wildcard || null;
}

/**
 * Extract official usage fields from DeepSeek / OpenAI-compatible API payload.
 * Never double-counts cache_hit/cache_miss on top of prompt_tokens or reasoning_tokens on top of completion_tokens.
 */
export function extractProviderUsage(rawUsage: unknown): ParsedProviderUsage {
  if (!rawUsage || typeof rawUsage !== 'object') {
    return {
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      cacheHitTokens: null,
      cacheMissTokens: null,
      reasoningTokens: null,
      usageSource: 'unknown',
    };
  }
  const u = rawUsage as Record<string, unknown>;
  const toNonNegInt = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
  };

  const promptTokens = toNonNegInt(u.prompt_tokens ?? u.input_tokens);
  const completionTokens = toNonNegInt(u.completion_tokens ?? u.output_tokens);
  const rawTotal = toNonNegInt(u.total_tokens);
  const totalTokens =
    rawTotal !== null
      ? rawTotal
      : promptTokens !== null && completionTokens !== null
      ? promptTokens + completionTokens
      : null;

  if (promptTokens === null && completionTokens === null && totalTokens === null) {
    return {
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      cacheHitTokens: null,
      cacheMissTokens: null,
      reasoningTokens: null,
      usageSource: 'unknown',
    };
  }

  const promptDetails = (u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
    ? (u.prompt_tokens_details as Record<string, unknown>)
    : null);
  const completionDetails = (u.completion_tokens_details && typeof u.completion_tokens_details === 'object'
    ? (u.completion_tokens_details as Record<string, unknown>)
    : null);

  const cacheHitTokens = toNonNegInt(
    u.prompt_cache_hit_tokens ?? promptDetails?.cached_tokens ?? u.cache_hit_tokens
  );
  let cacheMissTokens = toNonNegInt(u.prompt_cache_miss_tokens ?? u.cache_miss_tokens);
  if (cacheMissTokens === null && cacheHitTokens !== null && promptTokens !== null) {
    cacheMissTokens = Math.max(0, promptTokens - cacheHitTokens);
  }

  const reasoningTokens = toNonNegInt(
    completionDetails?.reasoning_tokens ?? u.reasoning_tokens
  );

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cacheHitTokens,
    cacheMissTokens,
    reasoningTokens,
    usageSource: 'provider_usage',
  };
}

export function calculateCostAndSnapshot(
  usage: ParsedProviderUsage,
  pricing: ModelPricing | null,
  modelName: string
): { estimatedCost: number | null; currency: string; pricingSnapshot: Record<string, unknown> } {
  if (usage.usageSource !== 'provider_usage' || usage.promptTokens === null || usage.completionTokens === null) {
    return {
      estimatedCost: null,
      currency: pricing?.currency || 'CNY',
      pricingSnapshot: {
        model: modelName,
        matchedPattern: pricing?.modelPattern || null,
        currency: pricing?.currency || 'CNY',
        costBasis: 'usage_unknown',
      },
    };
  }

  if (!pricing) {
    return {
      estimatedCost: null,
      currency: 'CNY',
      pricingSnapshot: {
        model: modelName,
        matchedPattern: null,
        currency: 'CNY',
        costBasis: 'price_missing',
      },
    };
  }

  let estimatedCost: number;
  let costBasis: string;

  if (usage.cacheHitTokens !== null && usage.cacheMissTokens !== null) {
    // Guard against provider reporting cache_hit + cache_miss slightly different from prompt_tokens
    const hit = Math.min(usage.promptTokens, usage.cacheHitTokens);
    const miss = Math.max(0, usage.promptTokens - hit);
    estimatedCost =
      (hit * pricing.cacheHitPer1M +
        miss * pricing.cacheMissPer1M +
        usage.completionTokens * pricing.outputPer1M) /
      1_000_000;
    costBasis = 'exact_cache_split';
  } else {
    estimatedCost =
      (usage.promptTokens * pricing.cacheMissPer1M +
        usage.completionTokens * pricing.outputPer1M) /
      1_000_000;
    costBasis = 'no_cache_split';
  }

  return {
    estimatedCost,
    currency: pricing.currency,
    pricingSnapshot: {
      model: modelName,
      matchedPattern: pricing.modelPattern,
      currency: pricing.currency,
      cacheHitPer1M: pricing.cacheHitPer1M,
      cacheMissPer1M: pricing.cacheMissPer1M,
      outputPer1M: pricing.outputPer1M,
      effectiveFrom: pricing.effectiveFrom,
      costBasis,
    },
  };
}

// ===== PER-USER QUOTA RESERVATION & ENFORCEMENT =====
interface InFlightReservation {
  id: string;
  userId: string;
  reservedTokens: number;
  reservedCost: number;
  createdAt: number;
}

const activeReservations = new Map<string, InFlightReservation>();

export function getUserQuotaConfig(userId: string): UserAiQuota {
  const row = db.prepare('SELECT * FROM ai_user_quotas WHERE user_id = ?').get(userId) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    return {
      userId,
      dailyTokenLimit: null,
      monthlyTokenLimit: null,
      dailyCostLimit: null,
      monthlyCostLimit: null,
      allowBatchGenerate: true,
      allowFullMockAi: true,
      allowHighCostModel: true,
      updatedAt: '',
    };
  }
  return {
    userId: String(row.user_id),
    dailyTokenLimit: row.daily_token_limit === null ? null : Number(row.daily_token_limit),
    monthlyTokenLimit: row.monthly_token_limit === null ? null : Number(row.monthly_token_limit),
    dailyCostLimit: row.daily_cost_limit === null ? null : Number(row.daily_cost_limit),
    monthlyCostLimit: row.monthly_cost_limit === null ? null : Number(row.monthly_cost_limit),
    allowBatchGenerate: Boolean(row.allow_batch_generate),
    allowFullMockAi: Boolean(row.allow_full_mock_ai),
    allowHighCostModel: Boolean(row.allow_high_cost_model),
    updatedAt: String(row.updated_at || ''),
  };
}

export function getUserQuotaStatus(userId: string) {
  const quota = getUserQuotaConfig(userId);
  const { date: today, month: thisMonth } = getShanghaiDateParts();

  const todayRow = db
    .prepare(`
      SELECT COALESCE(SUM(total_tokens), 0) AS tokens,
             COALESCE(SUM(estimated_cost), 0) AS cost,
             COUNT(*) AS calls
      FROM ai_usage_logs
      WHERE user_id = ? AND shanghai_date = ? AND usage_source = 'provider_usage'
    `)
    .get(userId, today) as { tokens: number; cost: number; calls: number };

  const monthRow = db
    .prepare(`
      SELECT COALESCE(SUM(total_tokens), 0) AS tokens,
             COALESCE(SUM(estimated_cost), 0) AS cost,
             COUNT(*) AS calls
      FROM ai_usage_logs
      WHERE user_id = ? AND shanghai_month = ? AND usage_source = 'provider_usage'
    `)
    .get(userId, thisMonth) as { tokens: number; cost: number; calls: number };

  let reservedTokens = 0;
  let reservedCost = 0;
  const now = Date.now();
  for (const [id, r] of activeReservations.entries()) {
    if (now - r.createdAt > 5 * 60_000) {
      activeReservations.delete(id);
      continue;
    }
    if (r.userId === userId) {
      reservedTokens += r.reservedTokens;
      reservedCost += r.reservedCost;
    }
  }

  const todayTokens = Number(todayRow?.tokens || 0);
  const todayCost = Number(todayRow?.cost || 0);
  const monthTokens = Number(monthRow?.tokens || 0);
  const monthCost = Number(monthRow?.cost || 0);

  const warnings: Array<{ metric: string; level: 80 | 90 | 100; percent: number; message: string }> = [];
  const checkMetric = (label: string, used: number, limit: number | null, unit: string) => {
    if (limit === null || limit <= 0) return;
    const pct = Math.round((used / limit) * 100);
    if (pct >= 100) {
      warnings.push({ metric: label, level: 100, percent: pct, message: `${label}已达上限 (${pct}%)，已暂停新的 AI 请求` });
    } else if (pct >= 90) {
      warnings.push({ metric: label, level: 90, percent: pct, message: `${label}已使用 ${pct}%，即将达到上限 (${limit}${unit})` });
    } else if (pct >= 80) {
      warnings.push({ metric: label, level: 80, percent: pct, message: `${label}已使用 ${pct}%` });
    }
  };

  checkMetric('今日 Token 额度', todayTokens, quota.dailyTokenLimit, ' Tokens');
  checkMetric('本月 Token 额度', monthTokens, quota.monthlyTokenLimit, ' Tokens');
  checkMetric('今日预估费用额度', todayCost, quota.dailyCostLimit, ' 元');
  checkMetric('本月预估费用额度', monthCost, quota.monthlyCostLimit, ' 元');

  return {
    quota,
    todayDate: today,
    thisMonth,
    todayTokens,
    todayCost,
    monthTokens,
    monthCost,
    reservedTokens,
    reservedCost,
    remainingDailyTokens: quota.dailyTokenLimit !== null ? Math.max(0, quota.dailyTokenLimit - todayTokens) : null,
    remainingMonthlyTokens: quota.monthlyTokenLimit !== null ? Math.max(0, quota.monthlyTokenLimit - monthTokens) : null,
    remainingDailyCost: quota.dailyCostLimit !== null ? Math.max(0, quota.dailyCostLimit - todayCost) : null,
    remainingMonthlyCost: quota.monthlyCostLimit !== null ? Math.max(0, quota.monthlyCostLimit - monthCost) : null,
    warnings,
    isBlocked: warnings.some((w) => w.level === 100),
  };
}

export function reserveUserQuota(params: {
  userId: string | null;
  feature: AiFeatureKey;
  modelName: string;
  isHighCostModel: boolean;
  estimatedReserveTokens?: number;
}): { release: () => void } {
  const { userId, feature, modelName, isHighCostModel } = params;
  if (!userId || userId === 'system') {
    return { release: () => {} };
  }

  const status = getUserQuotaStatus(userId);
  const q = status.quota;

  // Feature-level switches
  if (feature === 'batch_generate' && !q.allowBatchGenerate) {
    throw new AiQuotaExceededError('管理员已限制当前账号使用「AI 批量出题」功能，仍可正常浏览讲义与刷已有题库。');
  }
  if (feature === 'mock_exam_generate' && !q.allowFullMockAi) {
    throw new AiQuotaExceededError('管理员已限制当前账号使用「AI 全卷生成」功能，请选择「仅用本地题库组卷」模式。');
  }
  if (isHighCostModel && !q.allowHighCostModel) {
    throw new AiQuotaExceededError(`管理员已限制当前账号使用高成本推理模型（${modelName}），请联系管理员调整权限。`);
  }

  // Hard quota checks (including concurrent in-flight reservations)
  const effectiveTodayTokens = status.todayTokens + status.reservedTokens;
  const effectiveMonthTokens = status.monthTokens + status.reservedTokens;
  const effectiveTodayCost = status.todayCost + status.reservedCost;
  const effectiveMonthCost = status.monthCost + status.reservedCost;

  if (q.dailyTokenLimit !== null && effectiveTodayTokens >= q.dailyTokenLimit) {
    throw new AiQuotaExceededError(
      `今日 AI Token 额度已用完（已用 ${status.todayTokens} / 上限 ${q.dailyTokenLimit}）。你仍可继续查看讲义、刷已有题库和复习错题。`
    );
  }
  if (q.monthlyTokenLimit !== null && effectiveMonthTokens >= q.monthlyTokenLimit) {
    throw new AiQuotaExceededError(
      `本月 AI Token 额度已用完（已用 ${status.monthTokens} / 上限 ${q.monthlyTokenLimit}）。你仍可继续使用离线复习功能。`
    );
  }
  if (q.dailyCostLimit !== null && effectiveTodayCost >= q.dailyCostLimit) {
    throw new AiQuotaExceededError(
      `今日 AI 预估费用已达上限（已用 ¥${status.todayCost.toFixed(4)} / 上限 ¥${q.dailyCostLimit}），已暂停新的 AI 请求。`
    );
  }
  if (q.monthlyCostLimit !== null && effectiveMonthCost >= q.monthlyCostLimit) {
    throw new AiQuotaExceededError(
      `本月 AI 预估费用已达上限（已用 ¥${status.monthCost.toFixed(4)} / 上限 ¥${q.monthlyCostLimit}），已暂停新的 AI 请求。`
    );
  }

  const reserveTokens = Math.max(256, Math.min(4096, params.estimatedReserveTokens || 1024));
  const pricing = findModelPricing(modelName);
  const reserveCost = pricing ? (reserveTokens * pricing.outputPer1M) / 1_000_000 : 0;

  const reservationId = uid();
  activeReservations.set(reservationId, {
    id: reservationId,
    userId,
    reservedTokens: reserveTokens,
    reservedCost: reserveCost,
    createdAt: Date.now(),
  });

  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      activeReservations.delete(reservationId);
    },
  };
}

// ===== PERSISTENT IDEMPOTENT USAGE RECORDING =====
export function recordAiUsageLog(params: {
  requestId: string;
  userId: string | null;
  provider: string;
  model: string;
  feature: AiFeatureKey;
  courseId?: string | null;
  questionId?: string | null;
  jobId?: string | null;
  providerRequestId?: string;
  isStream: boolean;
  attemptNo?: number;
  rawUsage?: unknown;
  status: 'success' | 'error' | 'aborted' | 'timeout';
  errorMessage?: string;
  durationMs: number;
}): RecordedUsageSummary {
  const logId = uid();
  const now = nowIso();
  const { date: shanghaiDate, month: shanghaiMonth } = getShanghaiDateParts();
  const parsed = extractProviderUsage(params.rawUsage);
  const pricing = findModelPricing(params.model);
  const { estimatedCost, currency, pricingSnapshot } = calculateCostAndSnapshot(parsed, pricing, params.model);

  withDbRetry(() => {
    db.prepare(`
      INSERT OR IGNORE INTO ai_usage_logs (
        id, user_id, provider, model, feature, course_id, question_id,
        request_id, provider_request_id, job_id, is_stream, attempt_no,
        prompt_tokens, completion_tokens, total_tokens,
        cache_hit_tokens, cache_miss_tokens, reasoning_tokens,
        estimated_cost, currency, pricing_snapshot, usage_source,
        status, error_message, duration_ms, shanghai_date, shanghai_month, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      logId,
      params.userId ?? null,
      params.provider,
      params.model,
      params.feature,
      params.courseId ?? null,
      params.questionId ?? null,
      params.requestId,
      params.providerRequestId || '',
      params.jobId ?? null,
      params.isStream ? 1 : 0,
      params.attemptNo || 1,
      parsed.promptTokens,
      parsed.completionTokens,
      parsed.totalTokens,
      parsed.cacheHitTokens,
      parsed.cacheMissTokens,
      parsed.reasoningTokens,
      estimatedCost,
      currency,
      JSON.stringify(pricingSnapshot),
      parsed.usageSource,
      params.status,
      (params.errorMessage || '').slice(0, 500),
      Math.max(0, Math.round(params.durationMs)),
      shanghaiDate,
      shanghaiMonth,
      now
    );
  });

  return {
    logId,
    requestId: params.requestId,
    providerRequestId: params.providerRequestId || '',
    model: params.model,
    feature: params.feature,
    promptTokens: parsed.promptTokens,
    completionTokens: parsed.completionTokens,
    totalTokens: parsed.totalTokens,
    cacheHitTokens: parsed.cacheHitTokens,
    cacheMissTokens: parsed.cacheMissTokens,
    reasoningTokens: parsed.reasoningTokens,
    estimatedCost,
    currency,
    usageSource: parsed.usageSource,
    status: params.status,
    durationMs: Math.max(0, Math.round(params.durationMs)),
  };
}
