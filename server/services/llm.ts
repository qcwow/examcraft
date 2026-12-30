import crypto from 'node:crypto';
import { db, uid, getAISettings, nowIso, withDbRetry, type AISettings } from '../db.ts';
import {
  resolveEffectiveUsageContext,
  reserveUserQuota,
  recordAiUsageLog,
  detectProviderFromUrl,
  findModelPricing,
  type AiUsageContext,
  type RecordedUsageSummary,
} from './aiMetering.ts';

// ===== MULTI-USER AI CONCURRENCY LIMITER, QUEUE & SHARED RESPONSE CACHE =====
const MAX_CONCURRENT_AI = Number(process.env.AI_MAX_CONCURRENCY) || 4;
let activeAiCalls = 0;
const aiWaitQueue: Array<() => void> = [];

async function acquireAiSlot(): Promise<void> {
  if (activeAiCalls < MAX_CONCURRENT_AI) {
    activeAiCalls += 1;
    return;
  }
  await new Promise<void>((resolve) => {
    aiWaitQueue.push(() => {
      activeAiCalls += 1;
      resolve();
    });
  });
}

function releaseAiSlot(): void {
  activeAiCalls = Math.max(0, activeAiCalls - 1);
  const next = aiWaitQueue.shift();
  if (next) next();
}

export function getAiQueueStats() {
  return { active: activeAiCalls, queued: aiWaitQueue.length, maxConcurrency: MAX_CONCURRENT_AI };
}

export function makeAiCacheKey(purpose: string, payload: unknown): string {
  return crypto.createHash('sha256').update(`${purpose}:${JSON.stringify(payload)}`).digest('hex');
}

export function getCachedAiContent(cacheKey: string): string | null {
  try {
    const row = db.prepare('SELECT content FROM ai_response_cache WHERE cache_key = ?').get(cacheKey) as
      | { content: string }
      | undefined;
    if (!row) return null;
    withDbRetry(() => {
      db.prepare('UPDATE ai_response_cache SET hit_count = hit_count + 1, updated_at = ? WHERE cache_key = ?').run(
        nowIso(),
        cacheKey
      );
    });
    return row.content;
  } catch {
    return null;
  }
}

export function setCachedAiContent(cacheKey: string, purpose: string, content: string): void {
  if (!content || content.length < 10) return;
  try {
    const now = nowIso();
    withDbRetry(() => {
      db.prepare(`
        INSERT INTO ai_response_cache (cache_key, purpose, content, hit_count, created_at, updated_at)
        VALUES (?, ?, ?, 0, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
      `).run(cacheKey, purpose, content, now, now);
    });
  } catch {
    // non-fatal cache write error
  }
}

interface UpstreamAttemptResult {
  response: Response;
  attemptNo: number;
  attemptStarted: number;
}

/**
 * Fetch wrapper with exponential backoff on 429/502/503/504 & transient network errors.
 * Calls onFailedAttempt whenever a retryable attempt fails so each real upstream attempt can be logged separately.
 */
async function fetchWithRetry(
  url: string,
  buildInit: () => RequestInit,
  options?: {
    retries?: number;
    externalSignal?: AbortSignal;
    onFailedAttempt?: (info: { attemptNo: number; durationMs: number; status: 'error' | 'timeout' | 'aborted'; errorMessage: string }) => void;
  }
): Promise<UpstreamAttemptResult> {
  const retries = options?.retries ?? 2;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const attemptNo = attempt + 1;
    const attemptStarted = Date.now();
    if (options?.externalSignal?.aborted) {
      const abortErr = new Error('用户已停止生成');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    try {
      const resp = await fetch(url, buildInit());
      if (attempt < retries && (resp.status === 429 || resp.status === 502 || resp.status === 503 || resp.status === 504)) {
        const errBody = await resp.text().catch(() => '');
        options?.onFailedAttempt?.({
          attemptNo,
          durationMs: Date.now() - attemptStarted,
          status: 'error',
          errorMessage: `HTTP ${resp.status}: ${errBody.slice(0, 200)}`,
        });
        const delayMs = 800 * Math.pow(2, attempt) + Math.floor(Math.random() * 300);
        console.warn(`[AI] Transient HTTP ${resp.status}, retrying in ${delayMs}ms (${attemptNo}/${retries + 1})`);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      return { response: resp, attemptNo, attemptStarted };
    } catch (err) {
      lastErr = err;
      const e = err as Error;
      const isUserAbort = Boolean(options?.externalSignal?.aborted);
      const isTimeout = !isUserAbort && (e.name === 'TimeoutError' || /timeout/i.test(e.message));
      if (isUserAbort) {
        throw err;
      }
      if (attempt < retries && !isTimeout) {
        options?.onFailedAttempt?.({
          attemptNo,
          durationMs: Date.now() - attemptStarted,
          status: 'error',
          errorMessage: e.message,
        });
        const delayMs = 800 * Math.pow(2, attempt) + Math.floor(Math.random() * 300);
        console.warn(`[AI] Transient network error (${e.message}), retrying in ${delayMs}ms (${attemptNo}/${retries + 1})`);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
}

/**
 * Heuristic check for whether the currently configured model supports multimodal image vision input.
 */
export function supportsVisionModel(modelName?: string): boolean {
  const m = (modelName || getAISettings().modelName || '').toLowerCase();
  if (m.trim() === 'deepseek-flash') return true;
  return /gpt-4o|gpt-4\.1|gpt-4-vision|gpt-5|claude-3|claude-4|gemini|qwen.*vl|qwen2\.5-vl|glm-4v|internvl|llava|pixtral|doubao.*vision|moonshot.*vision|vision/i.test(
    m
  );
}

function normalizeEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  return `${trimmed}/chat/completions`;
}

export function assertAIConfigured(custom?: Partial<AISettings>): AISettings {
  const base = getAISettings();
  const cfg: AISettings = {
    apiBaseUrl: (custom?.apiBaseUrl ?? base.apiBaseUrl).trim(),
    apiKey: (custom?.apiKey ?? base.apiKey).trim(),
    modelName: (custom?.modelName ?? base.modelName).trim(),
    verifierModelName: (custom?.verifierModelName ?? base.verifierModelName).trim(),
    externalTikuUrl: (custom?.externalTikuUrl ?? base.externalTikuUrl).trim(),
    externalTikuToken: (custom?.externalTikuToken ?? base.externalTikuToken).trim(),
    mineruToken: (custom?.mineruToken ?? base.mineruToken).trim(),
    mineruModelVersion: custom?.mineruModelVersion ?? base.mineruModelVersion,
    temperature: custom?.temperature ?? base.temperature,
    maxTokens: custom?.maxTokens ?? base.maxTokens,
  };

  if (!cfg.apiBaseUrl) {
    throw new Error('尚未配置 AI 接口地址 (Base URL)，请先点击右上角「AI 设置」进行配置。');
  }
  if (!cfg.modelName) {
    throw new Error('尚未配置模型名称 (Model)，请先在「AI 设置」中填写。');
  }
  // Allow empty key only for local Ollama/vLLM endpoints
  const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(cfg.apiBaseUrl);
  if (!cfg.apiKey && !isLocal) {
    throw new Error('尚未配置 API Key，请先点击右上角「AI 设置」填入你的 OpenAI 兼容 API Key（如 DeepSeek / 通义千问 / 硅基流动等）。');
  }
  return cfg;
}

export function isReasoningModel(modelName: string): boolean {
  return /reasoner|deepseek-flash|\br1\b|qwq|thinking|^o[134]/i.test(modelName);
}

function buildCombinedSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  return AbortSignal.any([externalSignal, timeoutSignal]);
}

export interface ChatCompletionOptions {
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
  overrideSettings?: Partial<AISettings>;
  cacheKey?: string;
  cachePurpose?: string;
  usageContext?: AiUsageContext;
  onUsage?: (usage: RecordedUsageSummary) => void;
}

export async function chatCompletion(
  messages: ChatMessage[],
  options?: ChatCompletionOptions
): Promise<string> {
  // Shared cache HIT: do NOT make upstream request and do NOT bill again!
  if (options?.cacheKey) {
    const cached = getCachedAiContent(options.cacheKey);
    if (cached) {
      console.log(`[AI-Cache] HIT purpose=${options.cachePurpose || 'general'} key=${options.cacheKey.slice(0, 10)}`);
      return cached;
    }
  }

  const cfg = assertAIConfigured(options?.overrideSettings);
  const ctx = resolveEffectiveUsageContext(options?.usageContext);
  const pricing = findModelPricing(cfg.modelName);
  const isHighCost = Boolean(pricing?.isHighCost) || isReasoningModel(cfg.modelName);

  const reservation = ctx.skipQuotaCheck
    ? { release: () => {} }
    : reserveUserQuota({
        userId: ctx.userId,
        feature: ctx.feature,
        modelName: cfg.modelName,
        isHighCostModel: isHighCost,
        estimatedReserveTokens: options?.maxTokens ?? cfg.maxTokens,
      });

  await acquireAiSlot();
  try {
    return await chatCompletionInner(messages, cfg, ctx, options);
  } finally {
    releaseAiSlot();
    reservation.release();
  }
}

async function chatCompletionInner(
  messages: ChatMessage[],
  cfg: AISettings,
  ctx: ReturnType<typeof resolveEffectiveUsageContext>,
  options?: ChatCompletionOptions
): Promise<string> {
  const endpoint = normalizeEndpoint(cfg.apiBaseUrl);
  const provider = detectProviderFromUrl(cfg.apiBaseUrl);
  const timeoutMs = options?.timeoutMs ?? 120000;
  const baseMaxTokens = options?.maxTokens ?? cfg.maxTokens;
  const effectiveMaxTokens = isReasoningModel(cfg.modelName) ? Math.max(baseMaxTokens, 16384) : baseMaxTokens;
  console.log(
    `[AI] POST ${endpoint} model=${cfg.modelName} feature=${ctx.feature} user=${ctx.userId || 'system'} max_tokens=${effectiveMaxTokens} active=${activeAiCalls}/${MAX_CONCURRENT_AI}`
  );

  const body: Record<string, unknown> = {
    model: cfg.modelName,
    messages,
    temperature: options?.temperature ?? cfg.temperature,
    max_tokens: effectiveMaxTokens,
    stream: false,
  };

  if (options?.jsonMode) {
    body.response_format = { type: 'json_object' };
  }

  const logFailedRetry = (info: { attemptNo: number; durationMs: number; status: 'error' | 'timeout' | 'aborted'; errorMessage: string }) => {
    recordAiUsageLog({
      requestId: uid(),
      userId: ctx.userId,
      provider,
      model: cfg.modelName,
      feature: ctx.feature,
      courseId: ctx.courseId,
      questionId: ctx.questionId,
      jobId: ctx.jobId,
      isStream: false,
      attemptNo: info.attemptNo,
      status: info.status,
      errorMessage: info.errorMessage,
      durationMs: info.durationMs,
    });
  };

  const started = Date.now();
  let attemptResult: UpstreamAttemptResult;
  try {
    attemptResult = await fetchWithRetry(
      endpoint,
      () => ({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      }),
      { onFailedAttempt: logFailedRetry }
    );
  } catch (err) {
    const e = err as Error;
    const isTimeout = e.name === 'TimeoutError' || /timeout|aborted/i.test(e.message);
    recordAiUsageLog({
      requestId: uid(),
      userId: ctx.userId,
      provider,
      model: cfg.modelName,
      feature: ctx.feature,
      courseId: ctx.courseId,
      questionId: ctx.questionId,
      jobId: ctx.jobId,
      isStream: false,
      attemptNo: 1,
      status: isTimeout ? 'timeout' : 'error',
      errorMessage: e.message,
      durationMs: Date.now() - started,
    });
    console.error(`[AI] Fetch failed after ${Date.now() - started}ms:`, e.message);
    if (isTimeout) {
      throw new Error(`请求上游 AI 接口超时（超过 ${Math.round(timeoutMs / 1000)} 秒无响应），可能是当前模型排队拥堵或接口地址不可达，请稍后重试或检查模型名/Base URL。`);
    }
    throw new Error(`无法连接 AI 接口 (${endpoint}): ${e.message}`);
  }

  let { response, attemptNo, attemptStarted } = attemptResult;

  if (!response.ok && options?.jsonMode) {
    const errText = await response.text();
    if (/response_format|json_object|unsupported/i.test(errText)) {
      recordAiUsageLog({
        requestId: uid(),
        userId: ctx.userId,
        provider,
        model: cfg.modelName,
        feature: ctx.feature,
        courseId: ctx.courseId,
        questionId: ctx.questionId,
        jobId: ctx.jobId,
        isStream: false,
        attemptNo,
        status: 'error',
        errorMessage: `response_format unsupported (${response.status})`,
        durationMs: Date.now() - attemptStarted,
      });
      delete body.response_format;
      const retryRes = await fetchWithRetry(
        endpoint,
        () => ({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        }),
        { onFailedAttempt: logFailedRetry }
      );
      response = retryRes.response;
      attemptNo = attemptNo + retryRes.attemptNo;
      attemptStarted = retryRes.attemptStarted;
    } else {
      recordAiUsageLog({
        requestId: uid(),
        userId: ctx.userId,
        provider,
        model: cfg.modelName,
        feature: ctx.feature,
        courseId: ctx.courseId,
        questionId: ctx.questionId,
        jobId: ctx.jobId,
        isStream: false,
        attemptNo,
        status: 'error',
        errorMessage: `HTTP ${response.status}: ${errText.slice(0, 300)}`,
        durationMs: Date.now() - attemptStarted,
      });
      throw new Error(`AI 接口请求失败 (${response.status}): ${errText.slice(0, 400)}`);
    }
  }

  if (!response.ok) {
    const errText = await response.text();
    recordAiUsageLog({
      requestId: uid(),
      userId: ctx.userId,
      provider,
      model: cfg.modelName,
      feature: ctx.feature,
      courseId: ctx.courseId,
      questionId: ctx.questionId,
      jobId: ctx.jobId,
      isStream: false,
      attemptNo,
      status: 'error',
      errorMessage: `HTTP ${response.status}: ${errText.slice(0, 300)}`,
      durationMs: Date.now() - attemptStarted,
    });
    console.error(`[AI] HTTP ${response.status} after ${Date.now() - started}ms:`, errText.slice(0, 200));
    throw new Error(`AI 接口请求失败 (${response.status}): ${errText.slice(0, 400)}`);
  }

  let rawBody: string;
  try {
    rawBody = await response.text();
  } catch (err) {
    const e = err as Error;
    const isTimeout = e.name === 'TimeoutError' || /timeout|aborted/i.test(e.message);
    recordAiUsageLog({
      requestId: uid(),
      userId: ctx.userId,
      provider,
      model: cfg.modelName,
      feature: ctx.feature,
      courseId: ctx.courseId,
      questionId: ctx.questionId,
      jobId: ctx.jobId,
      isStream: false,
      attemptNo,
      status: isTimeout ? 'timeout' : 'error',
      errorMessage: e.message,
      durationMs: Date.now() - attemptStarted,
    });
    if (isTimeout) {
      throw new Error(`上游 AI 服务器已接收请求，但等待模型生成超时（>${Math.round(timeoutMs / 1000)}s），请稍后重试。`);
    }
    throw err;
  }

  const data = JSON.parse(rawBody.trim()) as {
    id?: string;
    model?: string;
    usage?: Record<string, unknown>;
    choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
    error?: { message?: string };
  };

  const durationMs = Date.now() - attemptStarted;
  const resolvedModel = (data.model || cfg.modelName || '').trim();

  if (data.error?.message) {
    recordAiUsageLog({
      requestId: uid(),
      userId: ctx.userId,
      provider,
      model: resolvedModel,
      feature: ctx.feature,
      courseId: ctx.courseId,
      questionId: ctx.questionId,
      jobId: ctx.jobId,
      providerRequestId: data.id || '',
      isStream: false,
      attemptNo,
      rawUsage: data.usage,
      status: 'error',
      errorMessage: data.error.message,
      durationMs,
    });
    throw new Error(`AI 返回错误: ${data.error.message}`);
  }

  const msg = data.choices?.[0]?.message;
  const content = msg?.content?.trim() || msg?.reasoning_content?.trim();

  const recorded = recordAiUsageLog({
    requestId: uid(),
    userId: ctx.userId,
    provider,
    model: resolvedModel,
    feature: ctx.feature,
    courseId: ctx.courseId,
    questionId: ctx.questionId,
    jobId: ctx.jobId,
    providerRequestId: data.id || '',
    isStream: false,
    attemptNo,
    rawUsage: data.usage,
    status: content ? 'success' : 'error',
    errorMessage: content ? '' : 'Empty assistant content',
    durationMs,
  });
  options?.onUsage?.(recorded);

  console.log(
    `[AI] OK model=${resolvedModel} feature=${ctx.feature} tokens=${recorded.totalTokens ?? 'unknown'} cost=${recorded.estimatedCost !== null ? recorded.estimatedCost.toFixed(6) : 'n/a'} elapsed=${durationMs}ms`
  );

  if (!content) {
    throw new Error('AI 返回内容为空，请检查模型配置或重试。');
  }
  if (options?.cacheKey) {
    setCachedAiContent(options.cacheKey, options.cachePurpose || 'general', content);
  }
  return content;
}

export interface StreamChatOptions {
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  overrideSettings?: Partial<AISettings>;
  onReasoningDelta?: (chunk: string) => void;
  signal?: AbortSignal;
  usageContext?: AiUsageContext;
  onUsage?: (usage: RecordedUsageSummary) => void;
}

export async function streamChatCompletion(
  messages: ChatMessage[],
  onDelta: (chunk: string) => void,
  options?: StreamChatOptions
): Promise<string> {
  const cfg = assertAIConfigured(options?.overrideSettings);
  const ctx = resolveEffectiveUsageContext(options?.usageContext);
  const pricing = findModelPricing(cfg.modelName);
  const isHighCost = Boolean(pricing?.isHighCost) || isReasoningModel(cfg.modelName);

  const reservation = ctx.skipQuotaCheck
    ? { release: () => {} }
    : reserveUserQuota({
        userId: ctx.userId,
        feature: ctx.feature,
        modelName: cfg.modelName,
        isHighCostModel: isHighCost,
        estimatedReserveTokens: options?.maxTokens ?? Math.max(cfg.maxTokens, 4096),
      });

  await acquireAiSlot();
  try {
    return await streamChatCompletionInner(messages, onDelta, cfg, ctx, options);
  } finally {
    releaseAiSlot();
    reservation.release();
  }
}

async function streamChatCompletionInner(
  messages: ChatMessage[],
  onDelta: (chunk: string) => void,
  cfg: AISettings,
  ctx: ReturnType<typeof resolveEffectiveUsageContext>,
  options?: StreamChatOptions
): Promise<string> {
  const endpoint = normalizeEndpoint(cfg.apiBaseUrl);
  const provider = detectProviderFromUrl(cfg.apiBaseUrl);
  const timeoutMs = options?.timeoutMs ?? 180000;
  const started = Date.now();
  const requestedMax = options?.maxTokens ?? Math.max(cfg.maxTokens, 4096);
  const effectiveMaxTokens = isReasoningModel(cfg.modelName) ? Math.max(requestedMax, 16384) : requestedMax;
  console.log(
    `[AI-Stream] POST ${endpoint} model=${cfg.modelName} feature=${ctx.feature} user=${ctx.userId || 'system'} max_tokens=${effectiveMaxTokens} active=${activeAiCalls}/${MAX_CONCURRENT_AI}`
  );

  const logFailedRetry = (info: { attemptNo: number; durationMs: number; status: 'error' | 'timeout' | 'aborted'; errorMessage: string }) => {
    recordAiUsageLog({
      requestId: uid(),
      userId: ctx.userId,
      provider,
      model: cfg.modelName,
      feature: ctx.feature,
      courseId: ctx.courseId,
      questionId: ctx.questionId,
      jobId: ctx.jobId,
      isStream: true,
      attemptNo: info.attemptNo,
      status: info.status,
      errorMessage: info.errorMessage,
      durationMs: info.durationMs,
    });
  };

  const doStreamFetch = (maxTok: number, includeUsageOption: boolean) => {
    const payload: Record<string, unknown> = {
      model: cfg.modelName,
      messages,
      temperature: options?.temperature ?? cfg.temperature,
      max_tokens: maxTok,
      stream: true,
    };
    if (includeUsageOption) {
      payload.stream_options = { include_usage: true };
    }
    return fetchWithRetry(
      endpoint,
      () => ({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: buildCombinedSignal(timeoutMs, options?.signal),
      }),
      { externalSignal: options?.signal, onFailedAttempt: logFailedRetry }
    );
  };

  let attemptRes: UpstreamAttemptResult;
  try {
    attemptRes = await doStreamFetch(effectiveMaxTokens, true);
  } catch (err) {
    const e = err as Error;
    const isAborted = Boolean(options?.signal?.aborted) || e.name === 'AbortError';
    const isTimeout = !isAborted && (e.name === 'TimeoutError' || /timeout/i.test(e.message));
    const rec = recordAiUsageLog({
      requestId: uid(),
      userId: ctx.userId,
      provider,
      model: cfg.modelName,
      feature: ctx.feature,
      courseId: ctx.courseId,
      questionId: ctx.questionId,
      jobId: ctx.jobId,
      isStream: true,
      attemptNo: 1,
      status: isAborted ? 'aborted' : isTimeout ? 'timeout' : 'error',
      errorMessage: e.message,
      durationMs: Date.now() - started,
    });
    options?.onUsage?.(rec);
    throw err;
  }

  let { response, attemptNo, attemptStarted } = attemptRes;

  // Fallback 1: if an upstream proxy rejects stream_options with 400
  if (!response.ok && response.status === 400) {
    const errText = await response.text();
    if (/stream_options|include_usage/i.test(errText)) {
      console.log(`[AI-Stream] stream_options unsupported, retrying without stream_options`);
      const retryRes = await doStreamFetch(effectiveMaxTokens, false);
      response = retryRes.response;
      attemptNo += retryRes.attemptNo;
      attemptStarted = retryRes.attemptStarted;
    } else if (effectiveMaxTokens > 8192 && /max_tokens|range|limit|invalid/i.test(errText)) {
      console.log(`[AI-Stream] max_tokens=${effectiveMaxTokens} rejected, retrying with 8192`);
      const retryRes = await doStreamFetch(8192, true);
      response = retryRes.response;
      attemptNo += retryRes.attemptNo;
      attemptStarted = retryRes.attemptStarted;
    } else {
      const rec = recordAiUsageLog({
        requestId: uid(),
        userId: ctx.userId,
        provider,
        model: cfg.modelName,
        feature: ctx.feature,
        courseId: ctx.courseId,
        questionId: ctx.questionId,
        jobId: ctx.jobId,
        isStream: true,
        attemptNo,
        status: 'error',
        errorMessage: `HTTP ${response.status}: ${errText.slice(0, 300)}`,
        durationMs: Date.now() - attemptStarted,
      });
      options?.onUsage?.(rec);
      throw new Error(`AI 流式请求失败 (${response.status}): ${errText.slice(0, 400)}`);
    }
  } else if (!response.ok && effectiveMaxTokens > 8192) {
    const errText = await response.text();
    if (/max_tokens|range|limit|invalid/i.test(errText)) {
      console.log(`[AI-Stream] max_tokens=${effectiveMaxTokens} rejected, retrying with 8192`);
      const retryRes = await doStreamFetch(8192, true);
      response = retryRes.response;
      attemptNo += retryRes.attemptNo;
      attemptStarted = retryRes.attemptStarted;
    } else {
      const rec = recordAiUsageLog({
        requestId: uid(),
        userId: ctx.userId,
        provider,
        model: cfg.modelName,
        feature: ctx.feature,
        courseId: ctx.courseId,
        questionId: ctx.questionId,
        jobId: ctx.jobId,
        isStream: true,
        attemptNo,
        status: 'error',
        errorMessage: `HTTP ${response.status}: ${errText.slice(0, 300)}`,
        durationMs: Date.now() - attemptStarted,
      });
      options?.onUsage?.(rec);
      throw new Error(`AI 流式请求失败 (${response.status}): ${errText.slice(0, 400)}`);
    }
  }

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => '');
    const rec = recordAiUsageLog({
      requestId: uid(),
      userId: ctx.userId,
      provider,
      model: cfg.modelName,
      feature: ctx.feature,
      courseId: ctx.courseId,
      questionId: ctx.questionId,
      jobId: ctx.jobId,
      isStream: true,
      attemptNo,
      status: 'error',
      errorMessage: `HTTP ${response.status}: ${errText.slice(0, 300)}`,
      durationMs: Date.now() - attemptStarted,
    });
    options?.onUsage?.(rec);
    throw new Error(`AI 流式请求失败 (${response.status}): ${errText.slice(0, 400)}`);
  }

  console.log(`[AI-Stream] Headers HTTP ${response.status} after ${Date.now() - started}ms`);

  const requestId = uid();
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullText = '';
  let reasoningText = '';
  let providerRequestId = '';
  let resolvedModel = cfg.modelName;
  let latestUsage: Record<string, unknown> | undefined = undefined;
  let finalStatus: 'success' | 'error' | 'aborted' | 'timeout' = 'success';
  let finalError = '';

  const parseSseLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || !line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    try {
      const parsed = JSON.parse(payload) as {
        id?: string;
        model?: string;
        usage?: Record<string, unknown> | null;
        choices?: Array<{ delta?: { content?: string; reasoning_content?: string } }>;
        error?: { message?: string };
      };
      if (parsed.id && !providerRequestId) providerRequestId = parsed.id;
      if (parsed.model) resolvedModel = parsed.model;
      // DeepSeek / OpenAI returns usage in the final chunk before [DONE]; overwrite with latest non-null usage (never accumulate!)
      if (parsed.usage && typeof parsed.usage === 'object') {
        latestUsage = parsed.usage;
      }
      if (parsed.error?.message) {
        throw new Error(`AI 流式返回错误: ${parsed.error.message}`);
      }
      const deltaObj = parsed.choices?.[0]?.delta;
      if (deltaObj?.reasoning_content) {
        reasoningText += deltaObj.reasoning_content;
        options?.onReasoningDelta?.(deltaObj.reasoning_content);
      }
      if (deltaObj?.content) {
        fullText += deltaObj.content;
        onDelta(deltaObj.content);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('AI 流式返回错误')) {
        throw err;
      }
      // Ignore partial/malformed SSE lines
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const rawLine of lines) {
        parseSseLine(rawLine);
      }
    }
    // Flush any remaining trailing line without trailing newline
    if (buffer.trim()) {
      parseSseLine(buffer);
    }
  } catch (err) {
    const e = err as Error;
    if (options?.signal?.aborted || e.name === 'AbortError') {
      finalStatus = 'aborted';
      finalError = '用户停止生成';
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    } else if (e.name === 'TimeoutError' || /timeout/i.test(e.message)) {
      finalStatus = 'timeout';
      finalError = e.message;
      throw err;
    } else {
      finalStatus = 'error';
      finalError = e.message;
      throw err;
    }
  } finally {
    // Guaranteed single idempotent metering record per upstream stream (never double-billed!)
    const recorded = recordAiUsageLog({
      requestId,
      userId: ctx.userId,
      provider,
      model: resolvedModel,
      feature: ctx.feature,
      courseId: ctx.courseId,
      questionId: ctx.questionId,
      jobId: ctx.jobId,
      providerRequestId,
      isStream: true,
      attemptNo,
      rawUsage: latestUsage,
      status: finalStatus,
      errorMessage: finalError,
      durationMs: Date.now() - attemptStarted,
    });
    options?.onUsage?.(recorded);
    console.log(
      `[AI-Stream] Done status=${finalStatus} model=${resolvedModel} feature=${ctx.feature} tokens=${recorded.totalTokens ?? 'unknown'} cost=${recorded.estimatedCost !== null ? recorded.estimatedCost.toFixed(6) : 'n/a'} elapsed=${Date.now() - attemptStarted}ms content=${fullText.length} reasoning=${reasoningText.length}`
    );
  }

  return fullText;
}

/**
 * Extracts and parses JSON robustly from LLM output (handles markdown fences and LaTeX backslashes).
 */
export function extractJsonFromLLM<T>(raw: string): T {
  let cleaned = raw.trim();

  // Strip ```json ... ``` fences if present
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  // Locate outermost { ... } or [ ... ]
  const firstBrace = cleaned.indexOf('{');
  const firstBracket = cleaned.indexOf('[');
  let start = -1;
  let end = -1;

  if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
    start = firstBrace;
    end = cleaned.lastIndexOf('}');
  } else if (firstBracket !== -1) {
    start = firstBracket;
    end = cleaned.lastIndexOf(']');
  }

  if (start !== -1 && end > start) {
    cleaned = cleaned.slice(start, end + 1);
  }

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Common LLM issue with STEM LaTeX: unescaped backslashes like \frac, \alpha, \sum inside JSON strings
    const fixed = cleaned.replace(/\\(?!["\\/bfnrtu])/g, '\\\\');
    try {
      return JSON.parse(fixed) as T;
    } catch (err) {
      throw new Error(`无法解析 AI 返回的 JSON 数据: ${(err as Error).message}`);
    }
  }
}

export async function chatJSON<T>(
  messages: ChatMessage[],
  options?: {
    temperature?: number;
    maxTokens?: number;
    overrideSettings?: Partial<AISettings>;
    cacheKey?: string;
    cachePurpose?: string;
    usageContext?: AiUsageContext;
    onUsage?: (usage: RecordedUsageSummary) => void;
  }
): Promise<T> {
  const raw = await chatCompletion(messages, {
    temperature: options?.temperature ?? 0.3,
    maxTokens: options?.maxTokens ?? 4096,
    jsonMode: true,
    overrideSettings: options?.overrideSettings,
    cacheKey: options?.cacheKey,
    cachePurpose: options?.cachePurpose,
    usageContext: options?.usageContext,
    onUsage: options?.onUsage,
  });
  return extractJsonFromLLM<T>(raw);
}

export const QUESTION_TYPE_LABELS: Record<string, string> = {
  single_choice: '单选题',
  multiple_choice: '多选题',
  true_false: '判断题',
  fill_blank: '填空题',
  short_answer: '简答题',
  analysis: '分析题',
  calculation: '计算与推导/综合题',
  programming: '编程与算法设计题',
  modeling: 'UML 分析建模题',
  material_analysis: '材料分析题（多问）',
  code_reading: '程序阅读写结果题',
  code_fill: '程序填空题',
};

export const STEM_SYSTEM_PROMPT = `你是一位顶尖高校理工科与计算机科学金牌教授兼期末复习总教练。
你的输出必须严格遵守以下规范：
1. 数学公式规范：所有行内公式用 $...$ 包裹，所有独立成行公式用 $$...$$ 包裹（例如 $O(n \\log n)$、$$\\int_a^b f(x)dx$$）。
2. 代码规范：涉及代码或伪代码时使用带语言标注的代码块（如 \`\`\`cpp、\`\`\`python、\`\`\`c）。
3. 深度与严谨：理工科推导不跳关键步骤，直击考试高频考点、边界条件和典型扣分坑。
4. 语言风格：中文表达清晰、结构化、重点突出、便于考前高效冲刺。
5. 遇到画图题或用户要求画图，在答案或解析中给出可渲染的 mermaid 围栏代码块。类图用 classDiagram，时序图用 sequenceDiagram，状态图用 stateDiagram-v2，用例图用 flowchart LR，以 subgraph 表示系统边界、参与者置于边界外、圆角节点表示用例、虚线箭头标明 include 或 extend。不要使用 usecaseDiagram。JSON 输出需正确转义换行。`;
