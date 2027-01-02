import type { AiProviderId, AuthUser } from '../../../shared/contracts/index.ts';
import { uid } from '../../db.ts';
import { acquireAiSlot, releaseAiSlot } from './queue.ts';
import { getCachedAiContent, makeAiCacheKey, setCachedAiContent } from './cache.ts';
import {
  findModelPricing,
  recordAiUsageLog,
  reserveUserQuota,
  resolveEffectiveUsageContext,
  type AiUsageContext,
  type RecordedUsageSummary,
} from './metering.ts';
import {
  getAiRoutingConfig,
  getProviderRowById,
  isProviderReady,
  isVisionUnsupportedError,
  recordVisionCapabilityResult,
  resolveProviderRuntime,
} from './providerConfig.ts';
import { deepseekProviderAdapter } from './providers/deepseek.ts';
import { geminiProviderAdapter } from './providers/gemini.ts';
import {
  sanitizeProviderError,
  type AiProviderAdapter,
  type ProviderThinkingOptions,
  type ResolvedProviderRuntime,
  type UnifiedChatMessage,
  type UnifiedProviderResponse,
  type UnifiedStreamHandlers,
  type UnifiedToolDefinition,
} from './providers/types.ts';

export function getAdapterForType(providerType: 'openai_compatible' | 'gemini'): AiProviderAdapter {
  return providerType === 'gemini' ? geminiProviderAdapter : deepseekProviderAdapter;
}

export interface UnifiedInvokeOptions {
  user?: AuthUser | null;
  providerId?: AiProviderId;
  modelName?: string;
  purpose?: 'chat' | 'vision' | 'grading' | 'handwriting_grade' | 'generate';
  overrideRuntime?: Partial<ResolvedProviderRuntime>;
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  thinking?: ProviderThinkingOptions;
  tools?: UnifiedToolDefinition[];
  timeoutMs?: number;
  signal?: AbortSignal;
  cacheKey?: string;
  cachePurpose?: string;
  usageContext?: AiUsageContext;
  onUsage?: (usage: RecordedUsageSummary) => void;
}

export interface UnifiedInvokeResult {
  content: string;
  reasoningContent?: string;
  toolCalls: UnifiedProviderResponse['toolCalls'];
  providerId: string;
  model: string;
  usage: RecordedUsageSummary | null;
  fromCache: boolean;
  fallbackFromProvider?: string;
  finishReason?: string;
  truncated?: boolean;
}

function findExplicitFallbackProvider(primaryId: string, user?: AuthUser | null): ResolvedProviderRuntime | null {
  const routing = getAiRoutingConfig();
  if (!routing.allowAutoFallback) return null;
  const candidateId = primaryId === 'deepseek' ? 'gemini' : 'deepseek';
  const row = getProviderRowById(candidateId);
  if (!row || !isProviderReady(row)) return null;
  try {
    return resolveProviderRuntime({ user, providerId: candidateId });
  } catch {
    return null;
  }
}

export async function invokeUnifiedChat(
  messages: UnifiedChatMessage[],
  options?: UnifiedInvokeOptions
): Promise<UnifiedInvokeResult> {
  const runtime = resolveProviderRuntime({
    user: options?.user,
    providerId: options?.providerId,
    modelName: options?.modelName,
    purpose: options?.purpose,
    overrideRuntime: options?.overrideRuntime,
  });

  // Cache key MUST include providerId + modelName to isolate provider outputs cleanly
  const scopedCacheKey =
    options?.cacheKey && !options?.tools?.length
      ? makeAiCacheKey(`${runtime.providerId}:${runtime.modelName}`, options.cacheKey)
      : undefined;

  if (scopedCacheKey) {
    const cached = getCachedAiContent(scopedCacheKey);
    if (cached) {
      return {
        content: cached,
        toolCalls: [],
        providerId: runtime.providerId,
        model: runtime.modelName,
        usage: null,
        fromCache: true,
      };
    }
  }

  const runWithRuntime = async (rt: ResolvedProviderRuntime): Promise<UnifiedInvokeResult> => {
    if (options?.signal?.aborted) {
      const reason = options.signal.reason;
      if (reason instanceof Error) throw reason;
      const err = new Error('任务已取消');
      err.name = 'AbortError';
      throw err;
    }

    const adapter = getAdapterForType(rt.providerType);
    const ctx = resolveEffectiveUsageContext(options?.usageContext);
    const pricing = findModelPricing(rt.modelName, rt.providerId);
    const isHighCost = Boolean(pricing?.isHighCost) || adapter.isReasoningModel(rt.modelName);

    const reservation = ctx.skipQuotaCheck
      ? { release: () => {} }
      : reserveUserQuota({
          userId: ctx.userId,
          feature: ctx.feature,
          providerId: rt.providerId,
          modelName: rt.modelName,
          isHighCostModel: isHighCost,
          estimatedReserveTokens: options?.maxTokens ?? rt.maxTokens,
        });

    try {
      await acquireAiSlot(options?.signal);
    } catch (err) {
      reservation.release();
      throw err;
    }
    const started = Date.now();
    let usageLogged = false;
    try {
      const resp = await adapter.chat(
        {
          runtime: rt,
          messages,
          temperature: options?.temperature,
          maxTokens: options?.maxTokens,
          jsonMode: options?.jsonMode,
          thinking: options?.thinking,
          tools: options?.tools,
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
        },
        (failed) => {
          recordAiUsageLog({
            requestId: uid(),
            userId: ctx.userId,
            provider: rt.providerId,
            model: rt.modelName,
            feature: ctx.feature,
            courseId: ctx.courseId,
            questionId: ctx.questionId,
            conversationId: ctx.conversationId,
            jobId: ctx.jobId,
            isStream: false,
            attemptNo: failed.attemptNo,
            status: failed.status,
            errorMessage: failed.errorMessage,
            durationMs: failed.durationMs,
          });
        }
      );

      const recorded = recordAiUsageLog({
        requestId: uid(),
        userId: ctx.userId,
        provider: rt.providerId,
        model: resp.model,
        feature: ctx.feature,
        courseId: ctx.courseId,
        questionId: ctx.questionId,
        conversationId: ctx.conversationId,
        jobId: ctx.jobId,
        providerRequestId: resp.providerRequestId,
        isStream: false,
        attemptNo: resp.attemptNo,
        normalizedUsage: resp.usage,
        status: resp.content || resp.toolCalls.length > 0 ? 'success' : 'error',
        errorMessage: resp.content || resp.toolCalls.length > 0 ? '' : 'Empty assistant content',
        durationMs: resp.durationMs,
      });
      usageLogged = true;
      options?.onUsage?.(recorded);

      if (!resp.content && resp.toolCalls.length === 0) {
        throw new Error('AI 返回内容为空，请检查模型配置或重试。');
      }

      if (scopedCacheKey && resp.content && resp.toolCalls.length === 0) {
        setCachedAiContent(scopedCacheKey, options?.cachePurpose || 'general', resp.content);
      }

      return {
        content: resp.content,
        reasoningContent: resp.reasoningContent,
        toolCalls: resp.toolCalls,
        providerId: rt.providerId,
        model: resp.model,
        usage: recorded,
        fromCache: false,
        finishReason: resp.finishReason,
        truncated: resp.truncated,
      };
    } catch (err) {
      const e = err as Error;
      const reason = options?.signal?.reason as { name?: string } | undefined;
      const signalTimedOut = Boolean(options?.signal?.aborted && reason?.name === 'TimeoutError');
      const isAborted = !signalTimedOut && (Boolean(options?.signal?.aborted) || e.name === 'AbortError');
      const isTimeout = signalTimedOut || (!isAborted && (e.name === 'TimeoutError' || /timeout/i.test(e.message)));
      const cleanErr = sanitizeProviderError(e.message, rt.apiKey, [rt.gatewayToken]);
      if (!usageLogged) {
        recordAiUsageLog({
          requestId: uid(),
          userId: ctx.userId,
          provider: rt.providerId,
          model: rt.modelName,
          feature: ctx.feature,
          courseId: ctx.courseId,
          questionId: ctx.questionId,
          conversationId: ctx.conversationId,
          jobId: ctx.jobId,
          isStream: false,
          attemptNo: 1,
          status: isAborted ? 'aborted' : isTimeout ? 'timeout' : 'error',
          errorMessage: cleanErr,
          durationMs: Date.now() - started,
        });
      }
      if (isAborted) {
        const abortErr = new Error('任务已取消');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (isTimeout) {
        const timeoutErr = new Error(cleanErr);
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      throw new Error(cleanErr);
    } finally {
      releaseAiSlot();
      reservation.release();
    }
  };

  try {
    return await runWithRuntime(runtime);
  } catch (primaryErr) {
    if (options?.signal?.aborted) throw primaryErr;
    const fb = findExplicitFallbackProvider(runtime.providerId, options?.user);
    if (!fb) throw primaryErr;
    const fbRes = await runWithRuntime(fb);
    return { ...fbRes, fallbackFromProvider: runtime.providerId };
  }
}

export async function invokeUnifiedStream(
  messages: UnifiedChatMessage[],
  handlers: UnifiedStreamHandlers,
  options?: UnifiedInvokeOptions
): Promise<UnifiedInvokeResult> {
  const runtime = resolveProviderRuntime({
    user: options?.user,
    providerId: options?.providerId,
    modelName: options?.modelName,
    purpose: options?.purpose,
    overrideRuntime: options?.overrideRuntime,
  });

  const runStreamWithRuntime = async (rt: ResolvedProviderRuntime): Promise<UnifiedInvokeResult> => {
    if (options?.signal?.aborted) {
      const reason = options.signal.reason;
      if (reason instanceof Error) throw reason;
      const err = new Error('任务已取消');
      err.name = 'AbortError';
      throw err;
    }

    const adapter = getAdapterForType(rt.providerType);
    const ctx = resolveEffectiveUsageContext(options?.usageContext);
    const pricing = findModelPricing(rt.modelName, rt.providerId);
    const isHighCost = Boolean(pricing?.isHighCost) || adapter.isReasoningModel(rt.modelName);

    const reservation = ctx.skipQuotaCheck
      ? { release: () => {} }
      : reserveUserQuota({
          userId: ctx.userId,
          feature: ctx.feature,
          providerId: rt.providerId,
          modelName: rt.modelName,
          isHighCostModel: isHighCost,
          estimatedReserveTokens: options?.maxTokens ?? Math.max(rt.maxTokens, 4096),
        });

    try {
      await acquireAiSlot(options?.signal);
    } catch (err) {
      reservation.release();
      throw err;
    }
    const started = Date.now();
    const requestId = uid();

    try {
      const resp = await adapter.streamChat(
        {
          runtime: rt,
          messages,
          temperature: options?.temperature,
          maxTokens: options?.maxTokens,
          jsonMode: options?.jsonMode,
          thinking: options?.thinking,
          tools: options?.tools,
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
        },
        handlers,
        (failed) => {
          recordAiUsageLog({
            requestId: uid(),
            userId: ctx.userId,
            provider: rt.providerId,
            model: rt.modelName,
            feature: ctx.feature,
            courseId: ctx.courseId,
            questionId: ctx.questionId,
            conversationId: ctx.conversationId,
            jobId: ctx.jobId,
            isStream: true,
            attemptNo: failed.attemptNo,
            status: failed.status,
            errorMessage: failed.errorMessage,
            durationMs: failed.durationMs,
          });
        }
      );

      const recorded = recordAiUsageLog({
        requestId,
        userId: ctx.userId,
        provider: rt.providerId,
        model: resp.model,
        feature: ctx.feature,
        courseId: ctx.courseId,
        questionId: ctx.questionId,
        conversationId: ctx.conversationId,
        jobId: ctx.jobId,
        providerRequestId: resp.providerRequestId,
        isStream: true,
        attemptNo: resp.attemptNo,
        normalizedUsage: resp.usage,
        status: 'success',
        durationMs: resp.durationMs,
      });
      options?.onUsage?.(recorded);

      return {
        content: resp.content,
        reasoningContent: resp.reasoningContent,
        toolCalls: resp.toolCalls,
        providerId: rt.providerId,
        model: resp.model,
        usage: recorded,
        fromCache: false,
        finishReason: resp.finishReason,
        truncated: resp.truncated,
      };
    } catch (err) {
      const e = err as Error & { _partialResponse?: UnifiedProviderResponse };
      const partial = e._partialResponse;
      const isAborted = Boolean(options?.signal?.aborted) || e.name === 'AbortError';
      const isTimeout = !isAborted && (e.name === 'TimeoutError' || /timeout/i.test(e.message));
      const cleanErr = isAborted ? '用户停止生成' : sanitizeProviderError(e.message, rt.apiKey, [rt.gatewayToken]);

      const recorded = recordAiUsageLog({
        requestId,
        userId: ctx.userId,
        provider: rt.providerId,
        model: partial?.model || rt.modelName,
        feature: ctx.feature,
        courseId: ctx.courseId,
        questionId: ctx.questionId,
        conversationId: ctx.conversationId,
        jobId: ctx.jobId,
        providerRequestId: partial?.providerRequestId || '',
        isStream: true,
        attemptNo: partial?.attemptNo || 1,
        normalizedUsage: partial?.usage,
        status: isAborted ? 'aborted' : isTimeout ? 'timeout' : 'error',
        errorMessage: cleanErr,
        durationMs: partial?.durationMs ?? Date.now() - started,
      });
      options?.onUsage?.(recorded);

      if (isAborted) {
        return {
          content: partial?.content || '',
          reasoningContent: partial?.reasoningContent,
          toolCalls: partial?.toolCalls || [],
          providerId: rt.providerId,
          model: partial?.model || rt.modelName,
          usage: recorded,
          fromCache: false,
        };
      }
      throw new Error(cleanErr);
    } finally {
      releaseAiSlot();
      reservation.release();
    }
  };

  let streamedAnyChunk = false;
  const wrappedHandlers: UnifiedStreamHandlers = {
    onDelta: (chunk) => {
      streamedAnyChunk = true;
      handlers.onDelta(chunk);
    },
    onReasoningDelta: (chunk) => {
      handlers.onReasoningDelta?.(chunk);
    },
  };

  try {
    return await runStreamWithRuntime(runtime);
  } catch (primaryErr) {
    // Only consider explicit admin-enabled fallback if no content has streamed yet and user didn't abort
    if (streamedAnyChunk || options?.signal?.aborted) throw primaryErr;
    const fb = findExplicitFallbackProvider(runtime.providerId, options?.user);
    if (!fb) throw primaryErr;
    const fbRes = await runStreamWithRuntime(fb);
    return { ...fbRes, fallbackFromProvider: runtime.providerId };
  }
}

// Tiny 1x1 valid PNG (68 bytes) for admin vision capability verification without spending user images
const TINY_TEST_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export async function runProviderDiagnostic(params: {
  providerId: string;
  testType: 'connection' | 'vision' | 'tools';
  overrideApiBaseUrl?: string;
  overrideApiKey?: string;
  overrideGatewayToken?: string;
  overrideModelName?: string;
}) {
  const row = getProviderRowById(params.providerId);
  if (!row) throw new Error(`未知服务商: ${params.providerId}`);
  const runtime: ResolvedProviderRuntime = {
    providerId: row.id,
    displayName: row.name,
    providerType: row.provider_type,
    apiBaseUrl: (params.overrideApiBaseUrl?.trim() || row.api_base_url).trim(),
    apiKey: (params.overrideApiKey?.trim() || row.api_key).trim(),
    gatewayToken: (params.overrideGatewayToken?.trim() || row.gateway_token || '').trim(),
    modelName: (params.overrideModelName?.trim() || row.default_model).trim(),
    supportsVision: Boolean(row.supports_vision) || row.provider_type === 'gemini',
    supportsTools: Boolean(row.supports_tools),
    temperature: 0,
    maxTokens: 2048,
  };

  const started = Date.now();
  if (params.testType === 'connection') {
    const res = await invokeUnifiedChat(
      [{ role: 'user', content: '请简短回复“连接成功”，并附上 $1+1=2$ 测试公式渲染。' }],
      {
        overrideRuntime: runtime,
        maxTokens: 2048,
        temperature: 0,
        timeoutMs: 60000,
        usageContext: { feature: 'connection_test', skipQuotaCheck: true },
      }
    );
    return {
      ok: true,
      testType: 'connection',
      providerId: runtime.providerId,
      model: res.model,
      latencyMs: Date.now() - started,
      reply: res.content,
      usage: res.usage,
    };
  }

  if (params.testType === 'vision') {
    try {
      const res = await invokeUnifiedChat(
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: '这是一张测试图片，请用一句话回复你是否成功接收到了图片（以及大致颜色）。' },
              { type: 'image_url', image_url: { url: TINY_TEST_PNG_DATA_URL } },
            ],
          },
        ],
        {
          overrideRuntime: runtime,
          maxTokens: 2048,
          temperature: 0,
          timeoutMs: 60000,
          usageContext: { feature: 'connection_test', skipQuotaCheck: true },
        }
      );
      recordVisionCapabilityResult(runtime.providerId, runtime.modelName, 'verified', '管理员视觉连通性探针验证通过');
      return {
        ok: true,
        testType: 'vision',
        providerId: runtime.providerId,
        model: res.model,
        latencyMs: Date.now() - started,
        reply: res.content,
        usage: res.usage,
      };
    } catch (err) {
      const msg = (err as Error)?.message || '视觉验证失败';
      recordVisionCapabilityResult(
        runtime.providerId,
        runtime.modelName,
        isVisionUnsupportedError(msg) ? 'unsupported' : 'error',
        msg
      );
      throw err;
    }
  }

  // Tool calling test
  const res = await invokeUnifiedChat(
    [{ role: 'user', content: '请务必调用 ping_examcraft 工具并传入 message="ok" 来验证工具调用能力。' }],
    {
      overrideRuntime: runtime,
      maxTokens: 2048,
      temperature: 0,
      timeoutMs: 60000,
      tools: [
        {
          name: 'ping_examcraft',
          description: '测试 ExamCraft 工具调用连通性',
          parameters: {
            type: 'object',
            properties: { message: { type: 'string', description: '测试消息' } },
            required: ['message'],
          },
        },
      ],
      usageContext: { feature: 'connection_test', skipQuotaCheck: true },
    }
  );
  return {
    ok: res.toolCalls.length > 0,
    testType: 'tools',
    providerId: runtime.providerId,
    model: res.model,
    latencyMs: Date.now() - started,
    toolCalls: res.toolCalls,
    toolCallsCount: res.toolCalls.length,
    reply: res.toolCalls.length > 0 ? `成功触发工具调用: ${res.toolCalls[0].name}(${res.toolCalls[0].argumentsJson})` : res.content || '模型未触发工具调用',
    usage: res.usage,
  };
}
