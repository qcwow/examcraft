import { db, uid, getAISettings, nowIso, type AISettings } from '../db.ts';
import {
  acquireAiSlot,
  releaseAiSlot,
  getAiQueueStats,
  MAX_CONCURRENT_AI,
} from '../infrastructure/ai/queue.ts';
import {
  makeAiCacheKey,
  getCachedAiContent,
  setCachedAiContent,
} from '../infrastructure/ai/cache.ts';
import {
  normalizeChatEndpoint as normalizeEndpoint,
  supportsVisionModel,
  isReasoningModel,
  assertAIConfigured,
} from '../infrastructure/ai/providers/deepseek.ts';
import {
  resolveEffectiveUsageContext,
  reserveUserQuota,
  recordAiUsageLog,
  detectProviderFromUrl,
  findModelPricing,
  type AiUsageContext,
  type RecordedUsageSummary,
} from '../infrastructure/ai/metering.ts';

export {
  getAiQueueStats,
  makeAiCacheKey,
  getCachedAiContent,
  setCachedAiContent,
  supportsVisionModel,
  isReasoningModel,
  assertAIConfigured,
};

interface UpstreamAttemptResult {
  response: Response;
  attemptNo: number;
  attemptStarted: number;
}

function isSignalTimeout(signal?: AbortSignal): boolean {
  const reason = signal?.reason as { name?: string } | undefined;
  return Boolean(signal?.aborted && reason?.name === 'TimeoutError');
}

function createSignalError(signal?: AbortSignal, fallbackMessage = '任务已取消'): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(fallbackMessage);
  err.name = isSignalTimeout(signal) ? 'TimeoutError' : 'AbortError';
  return err;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createSignalError(signal, '用户已停止生成'));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createSignalError(signal, '用户已停止生成'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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
      throw createSignalError(options.externalSignal, '用户已停止生成');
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
        await sleepWithAbort(delayMs, options?.externalSignal);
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
        await sleepWithAbort(delayMs, options?.externalSignal);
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
  signal?: AbortSignal;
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

  if (options?.signal?.aborted) {
    throw createSignalError(options.signal);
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

  try {
    await acquireAiSlot(options?.signal);
  } catch (err) {
    reservation.release();
    throw err;
  }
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
    `[AI] POST ${endpoint} model=${cfg.modelName} feature=${ctx.feature} user=${ctx.userId || 'system'} max_tokens=${effectiveMaxTokens} active=${getAiQueueStats().active}/${MAX_CONCURRENT_AI}`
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
        signal: buildCombinedSignal(timeoutMs, options?.signal),
      }),
      { externalSignal: options?.signal, onFailedAttempt: logFailedRetry }
    );
  } catch (err) {
    const e = err as Error;
    const signalTimedOut = isSignalTimeout(options?.signal);
    const isAborted = !signalTimedOut && (Boolean(options?.signal?.aborted) || e.name === 'AbortError');
    const isTimeout = signalTimedOut || (!isAborted && (e.name === 'TimeoutError' || /timeout/i.test(e.message)));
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
      status: isAborted ? 'aborted' : isTimeout ? 'timeout' : 'error',
      errorMessage: signalTimedOut ? createSignalError(options?.signal).message : e.message,
      durationMs: Date.now() - started,
    });
    if (isAborted) {
      const abortErr = new Error('任务已取消');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    console.error(`[AI] Fetch failed after ${Date.now() - started}ms:`, e.message);
    if (isTimeout) {
      const timeoutErr = new Error(
        signalTimedOut
          ? createSignalError(options?.signal).message
          : `请求上游 AI 接口超时（超过 ${Math.round(timeoutMs / 1000)} 秒无响应），可能是当前模型排队拥堵或接口地址不可达，请稍后重试或检查模型名/Base URL。`
      );
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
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
      try {
        const retryRes = await fetchWithRetry(
          endpoint,
          () => ({
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
            },
            body: JSON.stringify(body),
            signal: buildCombinedSignal(timeoutMs, options?.signal),
          }),
          { externalSignal: options?.signal, onFailedAttempt: logFailedRetry }
        );
        response = retryRes.response;
        attemptNo = attemptNo + retryRes.attemptNo;
        attemptStarted = retryRes.attemptStarted;
      } catch (retryErr) {
        const e = retryErr as Error;
        const signalTimedOut = isSignalTimeout(options?.signal);
        const isAborted = !signalTimedOut && (Boolean(options?.signal?.aborted) || e.name === 'AbortError');
        const isTimeout = signalTimedOut || (!isAborted && (e.name === 'TimeoutError' || /timeout/i.test(e.message)));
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
          attemptNo: attemptNo + 1,
          status: isAborted ? 'aborted' : isTimeout ? 'timeout' : 'error',
          errorMessage: signalTimedOut ? createSignalError(options?.signal).message : e.message,
          durationMs: Date.now() - attemptStarted,
        });
        if (isAborted) {
          const abortErr = new Error('任务已取消');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        if (isTimeout) {
          throw createSignalError(options?.signal, e.message);
        }
        throw retryErr;
      }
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
    const signalTimedOut = isSignalTimeout(options?.signal);
    const isAborted = !signalTimedOut && (Boolean(options?.signal?.aborted) || e.name === 'AbortError');
    const isTimeout = signalTimedOut || (!isAborted && (e.name === 'TimeoutError' || /timeout/i.test(e.message)));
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
      status: isAborted ? 'aborted' : isTimeout ? 'timeout' : 'error',
      errorMessage: signalTimedOut ? createSignalError(options?.signal).message : e.message,
      durationMs: Date.now() - attemptStarted,
    });
    if (isAborted) {
      const abortErr = new Error('任务已取消');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (isTimeout) {
      const timeoutErr = new Error(
        signalTimedOut
          ? createSignalError(options?.signal).message
          : `上游 AI 服务器已接收请求，但等待模型生成超时（>${Math.round(timeoutMs / 1000)}s），请稍后重试。`
      );
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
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
  if (options?.signal?.aborted) {
    throw createSignalError(options.signal);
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
        estimatedReserveTokens: options?.maxTokens ?? Math.max(cfg.maxTokens, 4096),
      });

  try {
    await acquireAiSlot(options?.signal);
  } catch (err) {
    reservation.release();
    throw err;
  }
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
    `[AI-Stream] POST ${endpoint} model=${cfg.modelName} feature=${ctx.feature} user=${ctx.userId || 'system'} max_tokens=${effectiveMaxTokens} active=${getAiQueueStats().active}/${MAX_CONCURRENT_AI}`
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

export type AiJsonErrorCategory = 'empty_response' | 'truncated_json' | 'invalid_json';

export class AiJsonParseError extends Error {
  public readonly category: AiJsonErrorCategory;
  public readonly userMessage: string;
  public readonly rawLength: number;
  constructor(category: AiJsonErrorCategory, message: string, userMessage: string, rawLength: number) {
    super(message);
    this.name = 'AiJsonParseError';
    this.category = category;
    this.userMessage = userMessage;
    this.rawLength = rawLength;
  }
}

/**
 * String-aware repair for unescaped LaTeX backslashes (e.g. \frac, \alpha, \sum) and raw control characters
 * ONLY inside JSON string literals. Preserves all valid escapes, Mermaid, C++/Python code blocks, and Unicode.
 */
function repairJsonStringLiterals(input: string): string {
  let out = '';
  let inString = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      i += 1;
      continue;
    }

    // Inside a JSON string literal
    if (ch === '"') {
      inString = false;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '\\') {
      const next = input[i + 1];
      if (next === undefined) {
        out += '\\\\';
        i += 1;
        continue;
      }
      if (
        next === '"' ||
        next === '\\' ||
        next === '/' ||
        next === 'n' ||
        next === 'r' ||
        next === 't'
      ) {
        out += '\\' + next;
        i += 2;
        continue;
      }
      if ((next === 'b' || next === 'f') && !/^[a-zA-Z]/.test(input[i + 2] || '')) {
        out += '\\' + next;
        i += 2;
        continue;
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(input.slice(i + 2, i + 6))) {
        out += input.slice(i, i + 6);
        i += 6;
        continue;
      }
      // Invalid escape inside JSON string (e.g., LaTeX \frac, \sum, \log, \alpha, \cdot) -> escape backslash
      out += '\\\\';
      i += 1;
      continue;
    }

    // Raw unescaped control chars inside string literals
    const code = ch.charCodeAt(0);
    if (ch === '\n') {
      out += '\\n';
      i += 1;
      continue;
    }
    if (ch === '\r') {
      out += '\\r';
      i += 1;
      continue;
    }
    if (ch === '\t') {
      out += '\\t';
      i += 1;
      continue;
    }
    if (code < 0x20) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function tryParseJsonCandidate<T>(candidate: string): { ok: true; value: T } | { ok: false; error: SyntaxError } {
  const trimmed = candidate.trim();
  if (!trimmed) {
    return { ok: false, error: new SyntaxError('Empty JSON candidate') };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) as T };
  } catch (firstErr) {
    const repaired = repairJsonStringLiterals(trimmed);
    if (repaired !== trimmed) {
      try {
        return { ok: true, value: JSON.parse(repaired) as T };
      } catch {
        // Fall through and report original error
      }
    }
    return { ok: false, error: firstErr as SyntaxError };
  }
}

/**
 * Strips ONLY an outermost markdown code fence (```json ... ``` or ``` ... ```) when the entire response is fenced.
 * Uses lastIndexOf('```') so internal ```mermaid / ```cpp / ```python fences inside JSON strings are NEVER truncated!
 */
function stripOutermostMarkdownFence(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) return null;

  const firstNewline = trimmed.indexOf('\n');
  if (firstNewline === -1) return null;

  const headerLine = trimmed.slice(0, firstNewline).trim();
  if (!/^```(?:json|jsonc)?\s*$/i.test(headerLine)) return null;

  const lastFenceIdx = trimmed.lastIndexOf('```');
  if (lastFenceIdx <= firstNewline) {
    // Opening ```json fence with missing closing fence (likely truncated!)
    return trimmed.slice(firstNewline + 1).trim();
  }
  // Ensure only trailing whitespace follows the closing fence
  const trailing = trimmed.slice(lastFenceIdx + 3).trim();
  if (trailing.length > 0) return null;

  return trimmed.slice(firstNewline + 1, lastFenceIdx).trim();
}

/**
 * String-and-escape-aware balanced JSON object/array extractor.
 * Scans for complete top-level `{...}` or `[...]` values while strictly respecting JSON string boundaries
 * and escape sequences, avoiding naive `indexOf('{') .. lastIndexOf('}')` traps.
 */
function scanBalancedJsonCandidates(text: string): {
  candidates: string[];
  hasUnclosedStructure: boolean;
} {
  const candidates: string[] = [];
  let hasUnclosedStructure = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') {
      i += 1;
      continue;
    }

    const stack: string[] = [ch === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;
    let j = i + 1;
    let matchedEnd = -1;

    while (j < text.length) {
      const c = text[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
      } else {
        if (c === '"') {
          inString = true;
        } else if (c === '{') {
          stack.push('}');
        } else if (c === '[') {
          stack.push(']');
        } else if (c === '}' || c === ']') {
          if (stack.length > 0 && stack[stack.length - 1] === c) {
            stack.pop();
            if (stack.length === 0) {
              matchedEnd = j;
              break;
            }
          } else {
            // Mismatched closer -> abort this start position
            break;
          }
        }
      }
      j += 1;
    }

    if (matchedEnd !== -1) {
      candidates.push(text.slice(i, matchedEnd + 1));
      i = matchedEnd + 1;
    } else {
      if (inString || stack.length > 0) {
        hasUnclosedStructure = true;
      }
      i += 1;
    }
  }

  // Prefer larger outermost JSON structures first
  candidates.sort((a, b) => b.length - a.length);
  return { candidates, hasUnclosedStructure };
}

function isLikelyTruncatedJson(text: string, errMsg: string, hasUnclosedStructure: boolean): boolean {
  if (
    /unterminated string|unexpected end of json|unexpected end of input|end of data/i.test(errMsg)
  ) {
    return true;
  }
  if (hasUnclosedStructure) return true;
  const trimmed = text.trim();
  if ((trimmed.startsWith('{') && !trimmed.endsWith('}')) || (trimmed.startsWith('[') && !trimmed.endsWith(']'))) {
    return true;
  }
  return false;
}

/**
 * Extracts and parses JSON robustly from LLM output WITHOUT regex-slicing inner code blocks.
 * Order of precedence:
 * 1. Parse complete raw response directly (preserves embedded Mermaid, C++, Python, LaTeX, [系统边界], newlines).
 * 2. Strip ONLY an outermost ```json ... ``` fence using lastIndexOf('```') and parse.
 * 3. Use string/escape-aware balanced bracket/brace scanner when conversational prose surrounds the JSON.
 * 4. Classify failure cleanly into empty_response / truncated_json / invalid_json (never uses eval).
 */
export function extractJsonFromLLM<T>(raw: string): T {
  const cleaned = String(raw ?? '').replace(/^\uFEFF/, '').trim();
  if (!cleaned) {
    throw new AiJsonParseError(
      'empty_response',
      'AI 返回空响应，无法解析 JSON',
      'AI 返回内容为空，请稍后重试',
      0
    );
  }

  // 1. Always attempt full raw JSON.parse FIRST!
  const direct = tryParseJsonCandidate<T>(cleaned);
  if (direct.ok) return direct.value;

  let lastError: SyntaxError = direct.error;

  // 2. Only if full parse failed, try stripping ONLY an outermost markdown JSON fence
  const outerFenced = stripOutermostMarkdownFence(cleaned);
  if (outerFenced !== null) {
    const fencedRes = tryParseJsonCandidate<T>(outerFenced);
    if (fencedRes.ok) return fencedRes.value;
    lastError = fencedRes.error;
  }

  // 3. If prose surrounds a ```json block or raw JSON object/array, scan balanced JSON structures
  //    First check if there is an explicit ```json header followed by a balanced object/array
  const scanTarget = outerFenced ?? cleaned;
  const jsonFenceHeader = scanTarget.match(/```(?:json|jsonc)\s*\r?\n/i);
  if (jsonFenceHeader && jsonFenceHeader.index !== undefined) {
    const afterHeader = scanTarget.slice(jsonFenceHeader.index + jsonFenceHeader[0].length);
    const { candidates } = scanBalancedJsonCandidates(afterHeader);
    for (const cand of candidates) {
      const parsed = tryParseJsonCandidate<T>(cand);
      if (parsed.ok) return parsed.value;
      lastError = parsed.error;
    }
  }

  const { candidates, hasUnclosedStructure } = scanBalancedJsonCandidates(scanTarget);
  for (const cand of candidates) {
    const parsed = tryParseJsonCandidate<T>(cand);
    if (parsed.ok) return parsed.value;
    lastError = parsed.error;
  }

  // 4. Classify failure cleanly (truncated vs invalid JSON format)
  if (isLikelyTruncatedJson(scanTarget, lastError.message, hasUnclosedStructure)) {
    throw new AiJsonParseError(
      'truncated_json',
      `AI 返回的 JSON 被截断 (${lastError.message})`,
      'AI 输出内容过长被截断，未能返回完整 JSON（系统将自动缩小批次重试）',
      cleaned.length
    );
  }

  throw new AiJsonParseError(
    'invalid_json',
    `无法解析 AI 返回的 JSON 数据: ${lastError.message}`,
    'AI 返回结果格式不符合预期 JSON 结构，请重试',
    cleaned.length
  );
}

export async function chatJSON<T>(
  messages: ChatMessage[],
  options?: {
    temperature?: number;
    maxTokens?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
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
    timeoutMs: options?.timeoutMs,
    signal: options?.signal,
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
  proof: '证明题',
};

export const MERMAID_SYNTAX_GUIDELINE = `Mermaid v11 图表语法规范（严格遵守，确保可渲染）：
- 仅使用受支持的图表类型：flowchart LR / flowchart TD、classDiagram、sequenceDiagram、stateDiagram-v2、erDiagram；严禁使用 usecaseDiagram、componentDiagram、deploymentDiagram 或 PlantUML(@startuml)。
- 用例图统一用 flowchart LR 绘制：subgraph SYS["系统边界"] 表示系统边界，参与者置于边界外，圆角节点 UC1(["用例名"]) 表示用例，虚线箭头 UC2 -. "«include»" .-> UC3 / UC4 -. "«extend»" .-> UC2 标明关系。
- 节点/参与者 ID 尽量使用英文和数字（如 A1、UC1、S1），包含中文、括号、冒号、斜杠或运算符的标签必须用英文双引号包裹（如 A1["fs.seekg(0, ios::beg)"]），标签内部禁用未转义英文双引号，换行用 <br/>。
- stateDiagram-v2 转换标签（冒号后）禁止出现双冒号 ::（如 C++ ios::ate 请写为 ios_ate 或 ios∶∶ate）；sequenceDiagram 消息文本禁止出现英文分号 ;（请用中文分号 ；）。
- 严禁输出 %%{init:...}%%、click 链接、<script> 或内联 HTML 事件。
- 若填入 JSON 的 referenceDiagramCode 字段，直接输出纯 Mermaid 源码，不要重复套 \`\`\`mermaid 围栏；在 Markdown 正文中则使用闭合的 \`\`\`mermaid ... \`\`\` 代码块。`;

export function normalizeMermaidReferenceCode(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.replace(/\r\n?/g, '\n').trim() : '';
  if (!s) return '';
  const fenced = s.match(/^`{3,}(?:mermaid)?[ \t]*\n([\s\S]*?)\n`{3,}[ \t]*$/i);
  if (fenced && !/^`{3,}/m.test(fenced[1])) {
    return fenced[1].trim();
  }
  return s;
}

export const STEM_SYSTEM_PROMPT = `你是一位顶尖高校理工科与计算机科学金牌教授兼期末复习总教练。
你的输出必须严格遵守以下规范：
1. 数学公式规范：所有行内公式用 $...$ 包裹，所有独立成行公式用 $$...$$ 包裹（例如 $O(n \\log n)$、$$\\int_a^b f(x)dx$$）。
2. 代码规范：涉及代码或伪代码时使用带语言标注的代码块（如 \`\`\`cpp、\`\`\`python、\`\`\`c）。
3. 深度与严谨：理工科推导不跳关键步骤，直击考试高频考点、边界条件和典型扣分坑。
4. 语言风格：中文表达清晰、结构化、重点突出、便于考前高效冲刺。
5. ${MERMAID_SYNTAX_GUIDELINE} JSON 输出需正确转义换行。`;
