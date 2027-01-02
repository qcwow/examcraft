import { getAISettings, type AISettings } from '../../../db.ts';
import { extractProviderUsage } from '../../../services/aiMetering.ts';
import {
  buildGatewayAuthHeaders,
  sanitizeProviderError,
  type AiProviderAdapter,
  type NormalizedProviderUsage,
  type ProviderAttemptFailure,
  type UnifiedChatMessage,
  type UnifiedProviderRequest,
  type UnifiedProviderResponse,
  type UnifiedToolCall,
} from './types.ts';

/**
 * DeepSeek & OpenAI-compatible provider adapter: endpoint normalization, config validation,
 * unary + streaming chat, tool calling, multimodal image_url, and normalized DeepSeek usage.
 * API Keys are strictly read on the backend and never exposed to unprivileged clients.
 */
export function normalizeChatEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  return `${trimmed}/chat/completions`;
}

export function supportsVisionModel(modelName?: string): boolean {
  const m = (modelName || getAISettings().modelName || '').toLowerCase().trim();
  if (!m) return false;
  // DeepSeek text/reasoning models do NOT natively accept image_url unless explicitly verified by real probe
  if (/^deepseek-(chat|reasoner|flash|r1|v3)/i.test(m)) return false;
  return /gpt-4o|gpt-4\.1|gpt-4-vision|gpt-5|claude-3|claude-4|gemini|qwen.*vl|qwen2\.5-vl|glm-4v|internvl|llava|pixtral|doubao.*vision|moonshot.*vision|vision/i.test(
    m
  );
}

export function isReasoningModel(modelName: string): boolean {
  return /reasoner|deepseek-flash|\br1\b|qwq|thinking|^o[134]/i.test(modelName);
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
  const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(cfg.apiBaseUrl);
  if (!cfg.apiKey && !isLocal) {
    throw new Error(
      '尚未配置 API Key，请先点击右上角「AI 设置」填入你的 OpenAI 兼容 API Key（如 DeepSeek / 通义千问 / 硅基流动等）。'
    );
  }
  return cfg;
}

function buildCombinedSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  return AbortSignal.any([externalSignal, timeoutSignal]);
}

function convertMessagesToOpenAI(messages: UnifiedChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId || 'call_0',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      };
    }
    const base: Record<string, unknown> = {
      role: m.role,
      content: m.content,
    };
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      base.tool_calls = m.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: {
          name: tc.name,
          arguments: tc.argumentsJson || '{}',
        },
      }));
    }
    return base;
  });
}

function normalizeOpenAIUsage(rawUsage: unknown): NormalizedProviderUsage {
  const parsed = extractProviderUsage(rawUsage);
  return {
    ...parsed,
    rawUsage: rawUsage && typeof rawUsage === 'object' ? (rawUsage as Record<string, unknown>) : undefined,
  };
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error) return Promise.reject(reason);
    const err = new Error('用户已停止生成');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const reason = signal?.reason;
      if (reason instanceof Error) {
        reject(reason);
        return;
      }
      const err = new Error('用户已停止生成');
      err.name = 'AbortError';
      reject(err);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchOpenAIWithRetry(
  url: string,
  buildInit: () => RequestInit,
  secretKey: string,
  externalSignal?: AbortSignal,
  onFailedAttempt?: (info: ProviderAttemptFailure) => void
): Promise<{ response: Response; attemptNo: number; attemptStarted: number }> {
  const retries = 2;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const attemptNo = attempt + 1;
    const attemptStarted = Date.now();
    if (externalSignal?.aborted) {
      const reason = externalSignal.reason;
      if (reason instanceof Error) throw reason;
      const err = new Error('用户已停止生成');
      err.name = 'AbortError';
      throw err;
    }
    try {
      const resp = await fetch(url, buildInit());
      if (attempt < retries && (resp.status === 429 || resp.status === 502 || resp.status === 503 || resp.status === 504)) {
        const errBody = await resp.text().catch(() => '');
        onFailedAttempt?.({
          attemptNo,
          durationMs: Date.now() - attemptStarted,
          status: 'error',
          errorMessage: sanitizeProviderError(`HTTP ${resp.status}: ${errBody}`, secretKey),
        });
        const delayMs = 800 * Math.pow(2, attempt) + Math.floor(Math.random() * 300);
        await sleepWithAbort(delayMs, externalSignal);
        continue;
      }
      return { response: resp, attemptNo, attemptStarted };
    } catch (err) {
      lastErr = err;
      const e = err as Error;
      if (externalSignal?.aborted || e.name === 'AbortError') throw err;
      const isTimeout = e.name === 'TimeoutError' || /timeout/i.test(e.message);
      if (attempt < retries && !isTimeout) {
        onFailedAttempt?.({
          attemptNo,
          durationMs: Date.now() - attemptStarted,
          status: 'error',
          errorMessage: sanitizeProviderError(e.message, secretKey),
        });
        const delayMs = 800 * Math.pow(2, attempt) + Math.floor(Math.random() * 300);
        await sleepWithAbort(delayMs, externalSignal);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export const deepseekProviderAdapter: AiProviderAdapter = {
  providerType: 'openai_compatible',

  supportsVision(modelName: string, providerSupportsVisionFlag: boolean): boolean {
    return providerSupportsVisionFlag || supportsVisionModel(modelName);
  },

  isReasoningModel(modelName: string): boolean {
    return isReasoningModel(modelName);
  },

  async listModels(apiBaseUrl: string, apiKey: string, gatewayToken?: string): Promise<string[]> {
    const rawUrl = apiBaseUrl.trim().replace(/\/+$/, '');
    const modelsUrl = rawUrl.endsWith('/chat/completions')
      ? rawUrl.replace(/\/chat\/completions$/, '/models')
      : `${rawUrl}/models`;
    const resp = await fetch(modelsUrl, {
      method: 'GET',
      headers: {
        ...(apiKey ? { Authorization: `Bearer ${apiKey.trim()}` } : {}),
        ...buildGatewayAuthHeaders(gatewayToken),
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(sanitizeProviderError(`拉取模型列表失败 (${resp.status}): ${errText}`, apiKey, [gatewayToken]));
    }
    const json = (await resp.json()) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string; name?: string }> };
    const list = Array.isArray(json.data)
      ? json.data.map((m) => m.id).filter((id): id is string => Boolean(id))
      : Array.isArray(json.models)
        ? json.models.map((m) => m.id || m.name).filter((id): id is string => Boolean(id))
        : [];
    return Array.from(new Set(list)).sort();
  },

  async chat(req, onFailedAttempt): Promise<UnifiedProviderResponse> {
    const endpoint = normalizeChatEndpoint(req.runtime.apiBaseUrl);
    const timeoutMs = req.timeoutMs ?? 120000;
    const baseMax = req.maxTokens ?? req.runtime.maxTokens;
    const effectiveMaxTokens = isReasoningModel(req.runtime.modelName) ? Math.max(baseMax, 16384) : baseMax;

    const body: Record<string, unknown> = {
      model: req.runtime.modelName,
      messages: convertMessagesToOpenAI(req.messages),
      temperature: req.temperature ?? req.runtime.temperature,
      max_tokens: effectiveMaxTokens,
      stream: false,
    };
    if (req.jsonMode) {
      body.response_format = { type: 'json_object' };
    }
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    let { response, attemptNo, attemptStarted } = await fetchOpenAIWithRetry(
      endpoint,
      () => ({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(req.runtime.apiKey ? { Authorization: `Bearer ${req.runtime.apiKey}` } : {}),
          ...buildGatewayAuthHeaders(req.runtime.gatewayToken),
        },
        body: JSON.stringify(body),
        signal: buildCombinedSignal(timeoutMs, req.signal),
      }),
      req.runtime.apiKey,
      req.signal,
      onFailedAttempt
    );

    if (!response.ok && req.jsonMode) {
      const errText = await response.text();
      if (/response_format|json_object|unsupported/i.test(errText)) {
        delete body.response_format;
        const retryRes = await fetchOpenAIWithRetry(
          endpoint,
          () => ({
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(req.runtime.apiKey ? { Authorization: `Bearer ${req.runtime.apiKey}` } : {}),
              ...buildGatewayAuthHeaders(req.runtime.gatewayToken),
            },
            body: JSON.stringify(body),
            signal: buildCombinedSignal(timeoutMs, req.signal),
          }),
          req.runtime.apiKey,
          req.signal,
          onFailedAttempt
        );
        response = retryRes.response;
        attemptNo += retryRes.attemptNo;
        attemptStarted = retryRes.attemptStarted;
      } else {
        throw new Error(sanitizeProviderError(`AI 接口请求失败 (${response.status}): ${errText}`, req.runtime.apiKey));
      }
    }

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(sanitizeProviderError(`AI 接口请求失败 (${response.status}): ${errText}`, req.runtime.apiKey));
    }

    const rawBody = await response.text();
    const data = JSON.parse(rawBody.trim()) as {
      id?: string;
      model?: string;
      usage?: Record<string, unknown>;
      choices?: Array<{
        finish_reason?: string | null;
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
      error?: { message?: string };
    };

    if (data.error?.message) {
      throw new Error(sanitizeProviderError(`AI 返回错误: ${data.error.message}`, req.runtime.apiKey));
    }

    const msg = data.choices?.[0]?.message;
    const toolCalls: UnifiedToolCall[] = (msg?.tool_calls || [])
      .filter((tc) => tc.function?.name)
      .map((tc, i) => ({
        id: tc.id || `call_${Date.now()}_${i}`,
        name: tc.function!.name!,
        argumentsJson: tc.function?.arguments || '{}',
      }));

    const content = (msg?.content || '').trim() || (toolCalls.length === 0 ? (msg?.reasoning_content || '').trim() : '');

    const finishReason = String(data.choices?.[0]?.finish_reason || '');
    const truncated = finishReason === 'length' || finishReason === 'max_tokens';

    return {
      content,
      reasoningContent: (msg?.reasoning_content || '').trim() || undefined,
      toolCalls,
      model: (data.model || req.runtime.modelName).trim(),
      providerRequestId: data.id || '',
      usage: normalizeOpenAIUsage(data.usage),
      attemptNo,
      durationMs: Date.now() - attemptStarted,
      finishReason: finishReason || undefined,
      truncated,
    };
  },

  async streamChat(req, handlers, onFailedAttempt): Promise<UnifiedProviderResponse> {
    const endpoint = normalizeChatEndpoint(req.runtime.apiBaseUrl);
    const timeoutMs = req.timeoutMs ?? 180000;
    const requestedMax = req.maxTokens ?? Math.max(req.runtime.maxTokens, 4096);
    const effectiveMaxTokens = isReasoningModel(req.runtime.modelName) ? Math.max(requestedMax, 16384) : requestedMax;

    const doFetch = (maxTok: number, includeUsageOption: boolean) => {
      const payload: Record<string, unknown> = {
        model: req.runtime.modelName,
        messages: convertMessagesToOpenAI(req.messages),
        temperature: req.temperature ?? req.runtime.temperature,
        max_tokens: maxTok,
        stream: true,
      };
      if (includeUsageOption) {
        payload.stream_options = { include_usage: true };
      }
      if (req.tools && req.tools.length > 0) {
        payload.tools = req.tools.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          },
        }));
      }
      return fetchOpenAIWithRetry(
        endpoint,
        () => ({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(req.runtime.apiKey ? { Authorization: `Bearer ${req.runtime.apiKey}` } : {}),
          },
          body: JSON.stringify(payload),
          signal: buildCombinedSignal(timeoutMs, req.signal),
        }),
        req.runtime.apiKey,
        req.signal,
        onFailedAttempt
      );
    };

    let { response, attemptNo, attemptStarted } = await doFetch(effectiveMaxTokens, true);

    if (!response.ok && response.status === 400) {
      const errText = await response.text();
      if (/stream_options|include_usage/i.test(errText)) {
        const retryRes = await doFetch(effectiveMaxTokens, false);
        response = retryRes.response;
        attemptNo += retryRes.attemptNo;
        attemptStarted = retryRes.attemptStarted;
      } else if (effectiveMaxTokens > 8192 && /max_tokens|range|limit|invalid/i.test(errText)) {
        const retryRes = await doFetch(8192, true);
        response = retryRes.response;
        attemptNo += retryRes.attemptNo;
        attemptStarted = retryRes.attemptStarted;
      } else {
        throw new Error(sanitizeProviderError(`AI 流式请求失败 (${response.status}): ${errText}`, req.runtime.apiKey));
      }
    } else if (!response.ok && effectiveMaxTokens > 8192) {
      const errText = await response.text();
      if (/max_tokens|range|limit|invalid/i.test(errText)) {
        const retryRes = await doFetch(8192, true);
        response = retryRes.response;
        attemptNo += retryRes.attemptNo;
        attemptStarted = retryRes.attemptStarted;
      } else {
        throw new Error(sanitizeProviderError(`AI 流式请求失败 (${response.status}): ${errText}`, req.runtime.apiKey));
      }
    }

    if (!response.ok || !response.body) {
      const errText = await response.text().catch(() => '');
      throw new Error(sanitizeProviderError(`AI 流式请求失败 (${response.status}): ${errText}`, req.runtime.apiKey));
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let content = '';
    let reasoningContent = '';
    let providerRequestId = '';
    let resolvedModel = req.runtime.modelName;
    let latestUsage: Record<string, unknown> | undefined;
    const toolCallAccum = new Map<number, { id: string; name: string; argumentsJson: string }>();

    const parseLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line || !line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      const parsed = JSON.parse(payload) as {
        id?: string;
        model?: string;
        usage?: Record<string, unknown> | null;
        choices?: Array<{
          delta?: {
            content?: string;
            reasoning_content?: string;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
        error?: { message?: string };
      };
      if (parsed.id && !providerRequestId) providerRequestId = parsed.id;
      if (parsed.model) resolvedModel = parsed.model;
      if (parsed.usage && typeof parsed.usage === 'object') {
        latestUsage = parsed.usage;
      }
      if (parsed.error?.message) {
        throw new Error(sanitizeProviderError(`AI 流式返回错误: ${parsed.error.message}`, req.runtime.apiKey));
      }
      const delta = parsed.choices?.[0]?.delta;
      if (delta?.reasoning_content) {
        reasoningContent += delta.reasoning_content;
        handlers.onReasoningDelta?.(delta.reasoning_content);
      }
      if (delta?.content) {
        content += delta.content;
        handlers.onDelta(delta.content);
      }
      if (Array.isArray(delta?.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const prev = toolCallAccum.get(idx) || { id: `call_${Date.now()}_${idx}`, name: '', argumentsJson: '' };
          if (tc.id) prev.id = tc.id;
          if (tc.function?.name) prev.name += tc.function.name;
          if (tc.function?.arguments) prev.argumentsJson += tc.function.arguments;
          toolCallAccum.set(idx, prev);
        }
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const l of lines) {
          try {
            parseLine(l);
          } catch (err) {
            if (err instanceof Error && err.message.startsWith('AI 流式返回错误')) throw err;
          }
        }
      }
      if (buffer.trim()) {
        try {
          parseLine(buffer);
        } catch {
          // ignore trailing partial
        }
      }
    } catch (err) {
      if (req.signal?.aborted) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
      }
      const toolCalls = Array.from(toolCallAccum.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v)
        .filter((v) => v.name);
      throw Object.assign(err as Error, {
        _partialResponse: {
          content,
          reasoningContent,
          toolCalls,
          model: resolvedModel,
          providerRequestId,
          usage: normalizeOpenAIUsage(latestUsage),
          attemptNo,
          durationMs: Date.now() - attemptStarted,
        },
      });
    }

    const toolCalls = Array.from(toolCallAccum.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v)
      .filter((v) => v.name);

    return {
      content,
      reasoningContent: reasoningContent || undefined,
      toolCalls,
      model: resolvedModel,
      providerRequestId,
      usage: normalizeOpenAIUsage(latestUsage),
      attemptNo,
      durationMs: Date.now() - attemptStarted,
    };
  },
};
