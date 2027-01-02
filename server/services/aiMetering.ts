import { AsyncLocalStorage } from 'node:async_hooks';
import { db, uid, nowIso, safeJsonParse, withDbRetry } from '../db.ts';
import { getShanghaiDateParts, shiftShanghaiDate } from './time.ts';
export { getShanghaiDateParts, shiftShanghaiDate };

export type AiFeatureKey =
  | 'global_teacher'
  | 'global_teacher_tool'
  | 'global_teacher_compare'
  | 'global_teacher_vision'
  | 'chapter_guide'
  | 'chapter_tutor'
  | 'question_tutor'
  | 'question_tutor_compress'
  | 'question_verify'
  | 'question_generate'
  | 'question_diagram'
  | 'mock_exam_generate'
  | 'subjective_grade'
  | 'handwriting_recognize'
  | 'handwriting_grade'
  | 'exam_grade'
  | 'mistake_variant'
  | 'skim_hint'
  | 'kp_extract'
  | 'material_analyze'
  | 'past_exam_extract'
  | 'memorize_check'
  | 'daily_plan'
  | 'sprint_summary'
  | 'connection_test'
  | 'batch_generate'
  | 'import_vision_ocr'
  | 'import_stage2_refine'
  | 'import_ocr_assist'
  | 'import_structure_extract'
  | 'import_answer_complete'
  | 'import_answer_verify'
  | 'import_kp_match'
  | 'import_semantic_dedupe'
  | 'import_format_repair'
  | 'personal_note_ai'
  | 'other';

export const AI_FEATURE_LABELS: Record<string, string> = {
  global_teacher: '全局 AI 私人教师',
  global_teacher_tool: 'AI Agent 工具调用',
  global_teacher_compare: '双模型老师对比',
  global_teacher_vision: 'AI 看图答疑',
  chapter_guide: 'AI 章节精讲',
  chapter_tutor: '章节 AI 助教',
  question_tutor: '题目 AI 追问',
  question_tutor_compress: '对话上下文压缩',
  question_verify: 'AI 独立复核',
  question_generate: 'AI 生成题目',
  question_diagram: 'AI 题目图解生成',
  mock_exam_generate: 'AI 生成模拟卷',
  subjective_grade: 'AI 主观题批改',
  handwriting_recognize: '手写答卷视觉识别',
  handwriting_grade: '手写答卷推理评分',
  exam_grade: 'AI 整卷批改与诊断',
  mistake_variant: 'AI 错题变式',
  skim_hint: 'AI 看刷渐进提示',
  kp_extract: 'AI 知识点提取',
  material_analyze: 'AI 资料与蓝图分析',
  past_exam_extract: 'AI 真题提取',
  memorize_check: 'AI 默写检查',
  daily_plan: 'AI 复习计划',
  sprint_summary: 'AI 考前总结',
  personal_note_ai: 'AI 手写笔记识别与辅导',
  connection_test: '管理员测试连接',
  batch_generate: '后台批量补题',
  import_vision_ocr: '录题文件视觉识别',
  import_stage2_refine: '录题二阶段异常复核',
  import_ocr_assist: '录题 OCR 辅助识别',
  import_structure_extract: '录题题目结构化提取',
  import_answer_complete: '录题答案补全',
  import_answer_verify: '录题双模型复核',
  import_kp_match: '录题知识点匹配',
  import_semantic_dedupe: '录题语义查重',
  import_format_repair: '录题格式修复',
  other: '其他 AI 调用',
};

export interface AiRequestContextData {
  userId?: string | null;
  role?: 'admin' | 'student';
  feature?: AiFeatureKey;
  courseId?: string | null;
  questionId?: string | null;
  conversationId?: string | null;
  jobId?: string | null;
}

export interface AiUsageContext {
  userId?: string | null;
  feature?: AiFeatureKey;
  courseId?: string | null;
  questionId?: string | null;
  conversationId?: string | null;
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
  dailyCostLimitUsd: number | null;
  monthlyCostLimitUsd: number | null;
  allowBatchGenerate: boolean;
  allowFullMockAi: boolean;
  allowHighCostModel: boolean;
  allowDeepSeek: boolean;
  allowGemini: boolean;
  allowedModels: string[];
  deepseekDailyTokenLimit: number | null;
  deepseekMonthlyTokenLimit: number | null;
  geminiDailyTokenLimit: number | null;
  geminiMonthlyTokenLimit: number | null;
  preferredProvider: string;
  preferredModel: string;
  updatedAt: string;
}

export interface ParsedProviderUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cacheHitTokens: number | null;
  cacheMissTokens: number | null;
  reasoningTokens: number | null;
  modalityTokens?: Record<string, number>;
  rawUsage?: Record<string, unknown>;
  usageSource: 'provider_usage' | 'unknown' | 'estimated';
}

export interface RecordedUsageSummary {
  logId: string;
  requestId: string;
  providerRequestId: string;
  provider: string;
  model: string;
  feature: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cacheHitTokens: number | null;
  cacheMissTokens: number | null;
  reasoningTokens: number | null;
  modalityTokens?: Record<string, number>;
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
  conversationId: string | null;
  jobId: string | null;
  skipQuotaCheck: boolean;
} {
  const ambient = getAmbientAiContext();
  const userId = explicit?.userId !== undefined ? explicit.userId : ambient.userId ?? null;
  return {
    userId,
    feature: explicit?.feature || ambient.feature || 'other',
    courseId: explicit?.courseId !== undefined ? explicit.courseId : ambient.courseId ?? null,
    questionId: explicit?.questionId !== undefined ? explicit.questionId : ambient.questionId ?? null,
    conversationId: explicit?.conversationId !== undefined ? explicit.conversationId : ambient.conversationId ?? null,
    jobId: explicit?.jobId !== undefined ? explicit.jobId : ambient.jobId ?? null,
    skipQuotaCheck: Boolean(explicit?.skipQuotaCheck),
  };
}

export function detectProviderFromUrl(apiBaseUrl: string): string {
  const u = (apiBaseUrl || '').toLowerCase();
  if (u.includes('generativelanguage.googleapis.com') || u.includes('aiplatform.googleapis.com')) return 'gemini';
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

// ===== PRICING LOOKUP & CALCULATION (PROVIDER + MODEL SCOPED) =====
export function listModelPricings(): ModelPricing[] {
  const rows = db
    .prepare(
      "SELECT * FROM ai_model_pricing ORDER BY provider ASC, CASE WHEN model_pattern = '*' THEN 1 ELSE 0 END, model_pattern ASC"
    )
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

/**
 * Lookup pricing strictly prioritizing (provider, model_pattern) to avoid cross-provider collisions.
 */
export function findModelPricing(modelName: string, providerId?: string): ModelPricing | null {
  const target = (modelName || '').trim().toLowerCase();
  if (!target) return null;
  const prov = (providerId || '').trim().toLowerCase();
  const all = listModelPricings();

  const matchWithin = (subset: ModelPricing[]): ModelPricing | null => {
    const exact = subset.find((p) => p.modelPattern.toLowerCase() === target);
    if (exact) return exact;
    const nonWildcard = subset
      .filter((p) => p.modelPattern !== '*')
      .sort((a, b) => b.modelPattern.length - a.modelPattern.length);
    for (const p of nonWildcard) {
      const pat = p.modelPattern.toLowerCase();
      if (target.startsWith(pat) || target.includes(pat)) return p;
    }
    return subset.find((p) => p.modelPattern === '*') || null;
  };

  if (prov) {
    const provRows = all.filter((p) => p.provider.toLowerCase() === prov);
    const hit = matchWithin(provRows);
    if (hit) return hit;
    // Allow global '*' wildcard only if provider-specific rows had no match
    const globalWildcard = all.find((p) => p.provider === '*' && p.modelPattern === '*');
    if (globalWildcard) return globalWildcard;
    // Backwards-compatible fallback when local mock server reports provider='local' with model='deepseek-chat'
    if (prov === 'local' || prov === 'custom') {
      return matchWithin(all);
    }
    return null;
  }

  return matchWithin(all);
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
    rawUsage: u,
    usageSource: 'provider_usage',
  };
}

export function calculateCostAndSnapshot(
  usage: ParsedProviderUsage,
  pricing: ModelPricing | null,
  modelName: string,
  providerId?: string
): { estimatedCost: number | null; currency: string; pricingSnapshot: Record<string, unknown> } {
  const fallbackCurrency = pricing?.currency || (providerId === 'gemini' ? 'USD' : 'CNY');
  if (usage.usageSource !== 'provider_usage' || usage.promptTokens === null || usage.completionTokens === null) {
    return {
      estimatedCost: null,
      currency: fallbackCurrency,
      pricingSnapshot: {
        provider: providerId || pricing?.provider || null,
        model: modelName,
        matchedPattern: pricing?.modelPattern || null,
        currency: fallbackCurrency,
        costBasis: 'usage_unknown',
      },
    };
  }

  if (!pricing) {
    return {
      estimatedCost: null,
      currency: fallbackCurrency,
      pricingSnapshot: {
        provider: providerId || null,
        model: modelName,
        matchedPattern: null,
        currency: fallbackCurrency,
        costBasis: 'price_missing',
      },
    };
  }

  let estimatedCost: number;
  let costBasis: string;

  if (usage.cacheHitTokens !== null && usage.cacheMissTokens !== null) {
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
      provider: pricing.provider,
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

// ===== PER-USER QUOTA RESERVATION & ENFORCEMENT (GLOBAL + PER-PROVIDER) =====
interface InFlightReservation {
  id: string;
  userId: string;
  providerId: string;
  reservedTokens: number;
  reservedCostCny: number;
  reservedCostUsd: number;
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
      dailyCostLimitUsd: null,
      monthlyCostLimitUsd: null,
      allowBatchGenerate: true,
      allowFullMockAi: true,
      allowHighCostModel: true,
      allowDeepSeek: true,
      allowGemini: true,
      allowedModels: [],
      deepseekDailyTokenLimit: null,
      deepseekMonthlyTokenLimit: null,
      geminiDailyTokenLimit: null,
      geminiMonthlyTokenLimit: null,
      preferredProvider: '',
      preferredModel: '',
      updatedAt: '',
    };
  }
  const toNullNum = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    userId: String(row.user_id),
    dailyTokenLimit: toNullNum(row.daily_token_limit),
    monthlyTokenLimit: toNullNum(row.monthly_token_limit),
    dailyCostLimit: toNullNum(row.daily_cost_limit),
    monthlyCostLimit: toNullNum(row.monthly_cost_limit),
    dailyCostLimitUsd: toNullNum(row.daily_cost_limit_usd),
    monthlyCostLimitUsd: toNullNum(row.monthly_cost_limit_usd),
    allowBatchGenerate: Boolean(row.allow_batch_generate),
    allowFullMockAi: Boolean(row.allow_full_mock_ai),
    allowHighCostModel: Boolean(row.allow_high_cost_model),
    allowDeepSeek: row.allow_deepseek === undefined ? true : Boolean(row.allow_deepseek),
    allowGemini: row.allow_gemini === undefined ? true : Boolean(row.allow_gemini),
    allowedModels: safeJsonParse<string[]>(String(row.allowed_models_json || '[]'), []),
    deepseekDailyTokenLimit: toNullNum(row.deepseek_daily_token_limit),
    deepseekMonthlyTokenLimit: toNullNum(row.deepseek_monthly_token_limit),
    geminiDailyTokenLimit: toNullNum(row.gemini_daily_token_limit),
    geminiMonthlyTokenLimit: toNullNum(row.gemini_monthly_token_limit),
    preferredProvider: String(row.preferred_provider || ''),
    preferredModel: String(row.preferred_model || ''),
    updatedAt: String(row.updated_at || ''),
  };
}

export function getUserQuotaStatus(userId: string) {
  const quota = getUserQuotaConfig(userId);
  const { date: today, month: thisMonth } = getShanghaiDateParts();

  const todayRows = db
    .prepare(`
      SELECT provider, currency,
             COALESCE(SUM(total_tokens), 0) AS tokens,
             COALESCE(SUM(estimated_cost), 0) AS cost,
             COUNT(*) AS calls
      FROM ai_usage_logs
      WHERE user_id = ? AND shanghai_date = ? AND usage_source = 'provider_usage'
      GROUP BY provider, currency
    `)
    .all(userId, today) as Array<{ provider: string; currency: string; tokens: number; cost: number; calls: number }>;

  const monthRows = db
    .prepare(`
      SELECT provider, currency,
             COALESCE(SUM(total_tokens), 0) AS tokens,
             COALESCE(SUM(estimated_cost), 0) AS cost,
             COUNT(*) AS calls
      FROM ai_usage_logs
      WHERE user_id = ? AND shanghai_month = ? AND usage_source = 'provider_usage'
      GROUP BY provider, currency
    `)
    .all(userId, thisMonth) as Array<{ provider: string; currency: string; tokens: number; cost: number; calls: number }>;

  let todayTokens = 0;
  let monthTokens = 0;
  let todayCost = 0; // CNY only (never mixes USD!)
  let monthCost = 0; // CNY only (never mixes USD!)
  let todayCostUsd = 0;
  let monthCostUsd = 0;
  const todayCostByCurrency: Record<string, number> = {};
  const monthCostByCurrency: Record<string, number> = {};
  const byProvider: Record<
    string,
    { todayTokens: number; monthTokens: number; todayCostByCurrency: Record<string, number>; monthCostByCurrency: Record<string, number> }
  > = {
    deepseek: { todayTokens: 0, monthTokens: 0, todayCostByCurrency: {}, monthCostByCurrency: {} },
    gemini: { todayTokens: 0, monthTokens: 0, todayCostByCurrency: {}, monthCostByCurrency: {} },
  };

  for (const r of todayRows) {
    const p = (r.provider || 'deepseek').toLowerCase();
    const cur = (r.currency || 'CNY').toUpperCase();
    const t = Number(r.tokens || 0);
    const c = Number(r.cost || 0);
    todayTokens += t;
    if (cur === 'CNY') todayCost += c;
    if (cur === 'USD') todayCostUsd += c;
    todayCostByCurrency[cur] = (todayCostByCurrency[cur] || 0) + c;
    if (!byProvider[p]) byProvider[p] = { todayTokens: 0, monthTokens: 0, todayCostByCurrency: {}, monthCostByCurrency: {} };
    byProvider[p].todayTokens += t;
    byProvider[p].todayCostByCurrency[cur] = (byProvider[p].todayCostByCurrency[cur] || 0) + c;
  }

  for (const r of monthRows) {
    const p = (r.provider || 'deepseek').toLowerCase();
    const cur = (r.currency || 'CNY').toUpperCase();
    const t = Number(r.tokens || 0);
    const c = Number(r.cost || 0);
    monthTokens += t;
    if (cur === 'CNY') monthCost += c;
    if (cur === 'USD') monthCostUsd += c;
    monthCostByCurrency[cur] = (monthCostByCurrency[cur] || 0) + c;
    if (!byProvider[p]) byProvider[p] = { todayTokens: 0, monthTokens: 0, todayCostByCurrency: {}, monthCostByCurrency: {} };
    byProvider[p].monthTokens += t;
    byProvider[p].monthCostByCurrency[cur] = (byProvider[p].monthCostByCurrency[cur] || 0) + c;
  }

  let reservedTokens = 0;
  let reservedCost = 0;
  let reservedCostUsd = 0;
  const reservedByProvider: Record<string, number> = {};
  const now = Date.now();
  for (const [id, r] of activeReservations.entries()) {
    if (now - r.createdAt > 5 * 60_000) {
      activeReservations.delete(id);
      continue;
    }
    if (r.userId === userId) {
      reservedTokens += r.reservedTokens;
      reservedCost += r.reservedCostCny;
      reservedCostUsd += r.reservedCostUsd;
      reservedByProvider[r.providerId] = (reservedByProvider[r.providerId] || 0) + r.reservedTokens;
    }
  }

  const warnings: Array<{ metric: string; level: 80 | 90 | 100; percent: number; message: string; currency?: string }> = [];
  const checkMetric = (label: string, used: number, limit: number | null, unit: string, currency?: string) => {
    if (limit === null || limit <= 0) return;
    const pct = Math.round((used / limit) * 100);
    if (pct >= 100) {
      warnings.push({ metric: label, level: 100, percent: pct, message: `${label}已达上限 (${pct}%)，已暂停对应新的 AI 请求`, currency });
    } else if (pct >= 90) {
      warnings.push({ metric: label, level: 90, percent: pct, message: `${label}已使用 ${pct}%，即将达到上限 (${limit}${unit})`, currency });
    } else if (pct >= 80) {
      warnings.push({ metric: label, level: 80, percent: pct, message: `${label}已使用 ${pct}%`, currency });
    }
  };

  checkMetric('今日总 Token 额度', todayTokens, quota.dailyTokenLimit, ' Tokens');
  checkMetric('本月总 Token 额度', monthTokens, quota.monthlyTokenLimit, ' Tokens');
  checkMetric('DeepSeek 今日 Token', byProvider.deepseek.todayTokens, quota.deepseekDailyTokenLimit, ' Tokens', 'CNY');
  checkMetric('DeepSeek 本月 Token', byProvider.deepseek.monthTokens, quota.deepseekMonthlyTokenLimit, ' Tokens', 'CNY');
  checkMetric('Gemini 今日 Token', byProvider.gemini.todayTokens, quota.geminiDailyTokenLimit, ' Tokens', 'USD');
  checkMetric('Gemini 本月 Token', byProvider.gemini.monthTokens, quota.geminiMonthlyTokenLimit, ' Tokens', 'USD');
  checkMetric('今日人民币预估费用额度', todayCost, quota.dailyCostLimit, ' 元 (¥)', 'CNY');
  checkMetric('本月人民币预估费用额度', monthCost, quota.monthlyCostLimit, ' 元 (¥)', 'CNY');
  checkMetric('今日美元预估费用额度', todayCostUsd, quota.dailyCostLimitUsd, ' 美元 ($)', 'USD');
  checkMetric('本月美元预估费用额度', monthCostUsd, quota.monthlyCostLimitUsd, ' 美元 ($)', 'USD');

  const remainingDailyCostCny = quota.dailyCostLimit !== null ? Math.max(0, quota.dailyCostLimit - todayCost) : null;
  const remainingMonthlyCostCny = quota.monthlyCostLimit !== null ? Math.max(0, quota.monthlyCostLimit - monthCost) : null;
  const remainingDailyCostUsd = quota.dailyCostLimitUsd !== null ? Math.max(0, quota.dailyCostLimitUsd - todayCostUsd) : null;
  const remainingMonthlyCostUsd = quota.monthlyCostLimitUsd !== null ? Math.max(0, quota.monthlyCostLimitUsd - monthCostUsd) : null;

  return {
    quota,
    todayDate: today,
    thisMonth,
    todayTokens,
    todayCost,
    todayCostUsd,
    todayCostByCurrency,
    monthTokens,
    monthCost,
    monthCostUsd,
    monthCostByCurrency,
    byProvider,
    reservedTokens,
    reservedCost,
    reservedCostUsd,
    reservedByProvider,
    remainingDailyTokens: quota.dailyTokenLimit !== null ? Math.max(0, quota.dailyTokenLimit - todayTokens) : null,
    remainingMonthlyTokens: quota.monthlyTokenLimit !== null ? Math.max(0, quota.monthlyTokenLimit - monthTokens) : null,
    remainingDailyCost: remainingDailyCostCny,
    remainingMonthlyCost: remainingMonthlyCostCny,
    remainingDailyCostUsd,
    remainingMonthlyCostUsd,
    remainingCostByCurrency: {
      CNY: { daily: remainingDailyCostCny, monthly: remainingMonthlyCostCny },
      USD: { daily: remainingDailyCostUsd, monthly: remainingMonthlyCostUsd },
    },
    warnings,
    isBlocked: warnings.some((w) => w.level === 100),
  };
}

export function reserveUserQuota(params: {
  userId: string | null;
  feature: AiFeatureKey;
  modelName: string;
  providerId?: string;
  isHighCostModel: boolean;
  estimatedReserveTokens?: number;
}): { release: () => void } {
  const { userId, feature, modelName, isHighCostModel } = params;
  const prov = (params.providerId || 'deepseek').toLowerCase();
  if (!userId || userId === 'system') {
    return { release: () => {} };
  }

  const status = getUserQuotaStatus(userId);
  const q = status.quota;

  if (feature === 'batch_generate' && !q.allowBatchGenerate) {
    throw new AiQuotaExceededError('管理员已限制当前账号使用「AI 批量出题」功能，仍可正常浏览讲义与刷已有题库。');
  }
  if (feature === 'mock_exam_generate' && !q.allowFullMockAi) {
    throw new AiQuotaExceededError('管理员已限制当前账号使用「AI 全卷生成」功能，请选择「仅用本地题库组卷」模式。');
  }
  if (isHighCostModel && !q.allowHighCostModel) {
    throw new AiQuotaExceededError(`管理员已限制当前账号使用高成本推理模型（${modelName}），请联系管理员调整权限。`);
  }

  // Provider-specific token limits
  const provTodayUsed = (status.byProvider[prov]?.todayTokens || 0) + (status.reservedByProvider[prov] || 0);
  const provMonthUsed = (status.byProvider[prov]?.monthTokens || 0) + (status.reservedByProvider[prov] || 0);
  if (prov === 'deepseek') {
    if (q.deepseekDailyTokenLimit !== null && provTodayUsed >= q.deepseekDailyTokenLimit) {
      throw new AiQuotaExceededError(`DeepSeek 今日 Token 额度已达上限（${status.byProvider.deepseek.todayTokens} / ${q.deepseekDailyTokenLimit}），可切换其他可用老师或明日再试。`);
    }
    if (q.deepseekMonthlyTokenLimit !== null && provMonthUsed >= q.deepseekMonthlyTokenLimit) {
      throw new AiQuotaExceededError(`DeepSeek 本月 Token 额度已达上限（${status.byProvider.deepseek.monthTokens} / ${q.deepseekMonthlyTokenLimit}）。`);
    }
  } else if (prov === 'gemini') {
    if (q.geminiDailyTokenLimit !== null && provTodayUsed >= q.geminiDailyTokenLimit) {
      throw new AiQuotaExceededError(`Gemini 今日 Token 额度已达上限（${status.byProvider.gemini.todayTokens} / ${q.geminiDailyTokenLimit}），可切换其他可用老师或明日再试。`);
    }
    if (q.geminiMonthlyTokenLimit !== null && provMonthUsed >= q.geminiMonthlyTokenLimit) {
      throw new AiQuotaExceededError(`Gemini 本月 Token 额度已达上限（${status.byProvider.gemini.monthTokens} / ${q.geminiMonthlyTokenLimit}）。`);
    }
  }

  // Global hard quota checks (Token global + strict per-currency CNY/USD cost isolation)
  const effectiveTodayTokens = status.todayTokens + status.reservedTokens;
  const effectiveMonthTokens = status.monthTokens + status.reservedTokens;
  const effectiveTodayCostCny = status.todayCost + status.reservedCost;
  const effectiveMonthCostCny = status.monthCost + status.reservedCost;
  const effectiveTodayCostUsd = status.todayCostUsd + status.reservedCostUsd;
  const effectiveMonthCostUsd = status.monthCostUsd + status.reservedCostUsd;

  const pricing = findModelPricing(modelName, prov);
  const activeCurrency = (pricing?.currency || (prov === 'gemini' ? 'USD' : 'CNY')).toUpperCase();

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
  if (activeCurrency === 'CNY') {
    if (q.dailyCostLimit !== null && effectiveTodayCostCny >= q.dailyCostLimit) {
      throw new AiQuotaExceededError(
        `今日人民币 (CNY) AI 预估费用已达上限（已用 ¥${status.todayCost.toFixed(4)} / 上限 ¥${q.dailyCostLimit.toFixed(4)}），已暂停人民币计费模型请求。`
      );
    }
    if (q.monthlyCostLimit !== null && effectiveMonthCostCny >= q.monthlyCostLimit) {
      throw new AiQuotaExceededError(
        `本月人民币 (CNY) AI 预估费用已达上限（已用 ¥${status.monthCost.toFixed(4)} / 上限 ¥${q.monthlyCostLimit.toFixed(4)}），已暂停人民币计费模型请求。`
      );
    }
  } else if (activeCurrency === 'USD') {
    if (q.dailyCostLimitUsd !== null && effectiveTodayCostUsd >= q.dailyCostLimitUsd) {
      throw new AiQuotaExceededError(
        `今日美元 (USD) AI 预估费用已达上限（已用 $${status.todayCostUsd.toFixed(4)} / 上限 $${q.dailyCostLimitUsd.toFixed(4)}），已暂停美元计费模型请求。`
      );
    }
    if (q.monthlyCostLimitUsd !== null && effectiveMonthCostUsd >= q.monthlyCostLimitUsd) {
      throw new AiQuotaExceededError(
        `本月美元 (USD) AI 预估费用已达上限（已用 $${status.monthCostUsd.toFixed(4)} / 上限 $${q.monthlyCostLimitUsd.toFixed(4)}），已暂停美元计费模型请求。`
      );
    }
  }

  const reserveTokens = Math.max(256, Math.min(4096, params.estimatedReserveTokens || 1024));
  const reserveCostCny = pricing && pricing.currency === 'CNY' ? (reserveTokens * pricing.outputPer1M) / 1_000_000 : 0;
  const reserveCostUsd = pricing && pricing.currency === 'USD' ? (reserveTokens * pricing.outputPer1M) / 1_000_000 : 0;

  const reservationId = uid();
  activeReservations.set(reservationId, {
    id: reservationId,
    userId,
    providerId: prov,
    reservedTokens: reserveTokens,
    reservedCostCny: reserveCostCny,
    reservedCostUsd: reserveCostUsd,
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
  conversationId?: string | null;
  jobId?: string | null;
  providerRequestId?: string;
  isStream: boolean;
  attemptNo?: number;
  rawUsage?: unknown;
  normalizedUsage?: ParsedProviderUsage;
  status: 'success' | 'error' | 'aborted' | 'timeout';
  errorMessage?: string;
  durationMs: number;
}): RecordedUsageSummary {
  const logId = uid();
  const now = nowIso();
  const { date: shanghaiDate, month: shanghaiMonth } = getShanghaiDateParts();
  const parsed = params.normalizedUsage ?? extractProviderUsage(params.rawUsage);
  const pricing = findModelPricing(params.model, params.provider);
  const { estimatedCost, currency, pricingSnapshot } = calculateCostAndSnapshot(
    parsed,
    pricing,
    params.model,
    params.provider
  );

  withDbRetry(() => {
    db.prepare(`
      INSERT OR IGNORE INTO ai_usage_logs (
        id, user_id, provider, model, feature, course_id, question_id, conversation_id,
        request_id, provider_request_id, job_id, is_stream, attempt_no,
        prompt_tokens, completion_tokens, total_tokens,
        cache_hit_tokens, cache_miss_tokens, reasoning_tokens,
        estimated_cost, currency, pricing_snapshot, usage_source,
        raw_usage_json, modality_tokens_json,
        status, error_message, duration_ms, shanghai_date, shanghai_month, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      logId,
      params.userId ?? null,
      params.provider,
      params.model,
      params.feature,
      params.courseId ?? null,
      params.questionId ?? null,
      params.conversationId ?? null,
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
      JSON.stringify(parsed.rawUsage || {}),
      JSON.stringify(parsed.modalityTokens || {}),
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
    provider: params.provider,
    model: params.model,
    feature: params.feature,
    promptTokens: parsed.promptTokens,
    completionTokens: parsed.completionTokens,
    totalTokens: parsed.totalTokens,
    cacheHitTokens: parsed.cacheHitTokens,
    cacheMissTokens: parsed.cacheMissTokens,
    reasoningTokens: parsed.reasoningTokens,
    modalityTokens: parsed.modalityTokens,
    estimatedCost,
    currency,
    usageSource: parsed.usageSource,
    status: params.status,
    durationMs: Math.max(0, Math.round(params.durationMs)),
  };
}
