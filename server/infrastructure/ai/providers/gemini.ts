import {
  buildGatewayAuthHeaders,
  sanitizeProviderError,
  type AiProviderAdapter,
  type ContentPart,
  type NormalizedProviderUsage,
  type ProviderAttemptFailure,
  type UnifiedChatMessage,
  type UnifiedProviderRequest,
  type UnifiedProviderResponse,
  type UnifiedStreamHandlers,
  type UnifiedToolCall,
} from './types.ts';

function normalizeGeminiBaseUrl(baseUrl: string): string {
  const trimmed = (baseUrl || 'https://generativelanguage.googleapis.com/v1beta').trim().replace(/\/+$/, '');
  return trimmed || 'https://generativelanguage.googleapis.com/v1beta';
}

function buildCombinedSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  return AbortSignal.any([externalSignal, timeoutSignal]);
}

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const m = url.match(/^data:([^;]+);base64,([\s\S]+)$/);
  if (!m) return null;
  return { mimeType: m[1].trim(), data: m[2].trim() };
}

/**
 * Clean JSON Schema for Gemini functionDeclarations (strips unsupported keys like `additionalProperties` / `default` if needed).
 */
function sanitizeGeminiSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === 'additionalProperties' || k === 'default' || k === '$schema') continue;
    out[k] = sanitizeGeminiSchema(v);
  }
  return out;
}

function convertMessagesToGemini(messages: UnifiedChatMessage[]): {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }>;
} {
  const systemParts: Array<{ text: string }> = [];
  const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      const text = typeof msg.content === 'string'
        ? msg.content
        : msg.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
      if (text.trim()) systemParts.push({ text: text.trim() });
      continue;
    }

    if (msg.role === 'tool') {
      let parsedResp: Record<string, unknown>;
      const rawText = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
      try {
        const parsed = JSON.parse(rawText);
        parsedResp = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : { result: parsed };
      } catch {
        parsedResp = { result: rawText };
      }
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: msg.toolName || 'tool_result',
              response: parsedResp,
            },
          },
        ],
      });
      continue;
    }

    const role: 'user' | 'model' = msg.role === 'assistant' ? 'model' : 'user';
    const parts: Array<Record<string, unknown>> = [];

    if (typeof msg.content === 'string') {
      if (msg.content) parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const p of msg.content as ContentPart[]) {
        if (p.type === 'text' && p.text) {
          parts.push({ text: p.text });
        } else if (p.type === 'image_url' && p.image_url?.url) {
          const parsed = parseDataUrl(p.image_url.url);
          if (parsed) {
            parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.data } });
          } else {
            parts.push({ fileData: { mimeType: 'image/png', fileUri: p.image_url.url } });
          }
        }
      }
    }

    if (msg.toolCalls && msg.toolCalls.length > 0) {
      for (const tc of msg.toolCalls) {
        let argsObj: Record<string, unknown> = {};
        try {
          argsObj = JSON.parse(tc.argumentsJson || '{}') as Record<string, unknown>;
        } catch {
          argsObj = {};
        }
        const part: Record<string, unknown> = {
          functionCall: {
            name: tc.name,
            args: argsObj,
          },
        };
        if (tc.thoughtSignature) {
          part.thoughtSignature = tc.thoughtSignature;
        }
        parts.push(part);
      }
    }

    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  }

  return {
    ...(systemParts.length > 0 ? { systemInstruction: { parts: systemParts } } : {}),
    contents,
  };
}

/**
 * Normalize official Google Gemini `usageMetadata` into unified usage without double-counting cached or thought tokens.
 */
export function normalizeGeminiUsage(meta: unknown): NormalizedProviderUsage {
  if (!meta || typeof meta !== 'object') {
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
  const u = meta as Record<string, unknown>;
  const toInt = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
  };

  const promptTokens = toInt(u.promptTokenCount);
  const candidatesTokens = toInt(u.candidatesTokenCount);
  const thoughtsTokens = toInt(u.thoughtsTokenCount);
  const cachedTokens = toInt(u.cachedContentTokenCount);
  const rawTotal = toInt(u.totalTokenCount);

  if (promptTokens === null && candidatesTokens === null && rawTotal === null) {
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

  // Gemini bills thoughtsTokenCount as output tokens. Check against totalTokenCount to avoid any double-counting.
  let completionTokens = candidatesTokens;
  if (thoughtsTokens !== null && thoughtsTokens > 0) {
    if (
      promptTokens !== null &&
      candidatesTokens !== null &&
      rawTotal !== null &&
      rawTotal === promptTokens + candidatesTokens + thoughtsTokens
    ) {
      completionTokens = candidatesTokens + thoughtsTokens;
    } else if (candidatesTokens === null && promptTokens !== null && rawTotal !== null) {
      completionTokens = Math.max(0, rawTotal - promptTokens);
    }
  }

  const totalTokens =
    rawTotal !== null
      ? rawTotal
      : promptTokens !== null && completionTokens !== null
        ? promptTokens + completionTokens
        : null;

  const cacheHitTokens = cachedTokens;
  const cacheMissTokens =
    cacheHitTokens !== null && promptTokens !== null ? Math.max(0, promptTokens - cacheHitTokens) : null;

  const modalityTokens: Record<string, number> = {};
  if (Array.isArray(u.promptTokensDetails)) {
    for (const item of u.promptTokensDetails as Array<{ modality?: string; tokenCount?: number }>) {
      if (item?.modality && typeof item.tokenCount === 'number') {
        modalityTokens[String(item.modality).toLowerCase()] = item.tokenCount;
      }
    }
  }

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cacheHitTokens,
    cacheMissTokens,
    reasoningTokens: thoughtsTokens,
    modalityTokens: Object.keys(modalityTokens).length > 0 ? modalityTokens : undefined,
    rawUsage: u,
    usageSource: 'provider_usage',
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

async function fetchGeminiWithRetry(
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

function isGeminiReasoningModel(modelName: string): boolean {
  return /thinking|2\.5-pro|2\.5-flash|gemini-3|gemini-4|pro-latest|flash-latest|helium|argon|neon|carbon|hydrogen/i.test(
    modelName
  );
}

export function buildGeminiThinkingConfig(
  modelName: string,
  thinking?: UnifiedProviderRequest['thinking']
): Record<string, unknown> | undefined {
  if (!thinking || !isGeminiReasoningModel(modelName)) return undefined;
  const low = modelName.toLowerCase();

  // Gemini 3 / Gemini 4 families support thinkingLevel ('LOW' | 'MEDIUM' | 'HIGH')
  if (/gemini-3|gemini-4|neon|carbon|hydrogen|helium|argon/.test(low)) {
    if (thinking.mode === 'off') return undefined;
    const levelMap: Record<'low' | 'medium' | 'high', string> = {
      low: 'LOW',
      medium: 'MEDIUM',
      high: 'HIGH',
    };
    return { thinkingLevel: levelMap[thinking.mode] };
  }

  // Gemini 2.5 Flash / 2.5 Pro family supports thinkingBudget
  if (/2\.5-flash|2\.5-pro|thinking/.test(low)) {
    if (thinking.mode === 'off') {
      // 2.5-pro cannot use 0 budget; use minimal 128 on pro, 0 on flash
      return { thinkingBudget: /pro/.test(low) ? 128 : 0 };
    }
    const defaultBudgets: Record<'low' | 'medium' | 'high', number> = {
      low: 1024,
      medium: 2048,
      high: 4096,
    };
    const budget =
      typeof thinking.budgetTokens === 'number' && Number.isFinite(thinking.budgetTokens) && thinking.budgetTokens >= 0
        ? Math.round(thinking.budgetTokens)
        : defaultBudgets[thinking.mode];
    return { thinkingBudget: budget };
  }

  return undefined;
}

function buildGeminiBody(req: UnifiedProviderRequest): Record<string, unknown> {
  const { systemInstruction, contents } = convertMessagesToGemini(req.messages);
  const requestedMax = req.maxTokens ?? req.runtime.maxTokens;
  // Gemini counts internal thinking tokens against maxOutputTokens!
  // On high-thinking reasoning models (e.g. gemini-4-neon), thoughts alone can use 4000-8000 tokens,
  // so reserve dedicated thinking headroom on top of requestedMax so JSON output is NEVER starved/truncated.
  let effectiveMaxOutputTokens = requestedMax;
  if (isGeminiReasoningModel(req.runtime.modelName)) {
    const thinkingReserve =
      req.thinking?.mode === 'high'
        ? 8192
        : req.thinking?.mode === 'medium'
          ? 4096
          : req.thinking?.mode === 'low'
            ? 2048
            : 2048;
    effectiveMaxOutputTokens =
      requestedMax <= 1024
        ? Math.max(requestedMax, 2048)
        : Math.min(32768, Math.max(requestedMax + thinkingReserve, 8192));
  }
  const generationConfig: Record<string, unknown> = {
    temperature: req.temperature ?? req.runtime.temperature,
    maxOutputTokens: effectiveMaxOutputTokens,
  };
  if (req.jsonMode) {
    generationConfig.responseMimeType = 'application/json';
  }
  const thinkingConfig = buildGeminiThinkingConfig(req.runtime.modelName, req.thinking);
  if (thinkingConfig) {
    generationConfig.thinkingConfig = thinkingConfig;
  }

  const body: Record<string, unknown> = {
    contents,
    generationConfig,
  };
  if (systemInstruction) {
    body.systemInstruction = systemInstruction;
  }
  if (req.tools && req.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: sanitizeGeminiSchema(t.parameters),
        })),
      },
    ];
  }
  return body;
}

export const geminiProviderAdapter: AiProviderAdapter = {
  providerType: 'gemini',

  supportsVision(_modelName: string, providerSupportsVisionFlag: boolean): boolean {
    return providerSupportsVisionFlag !== false;
  },

  isReasoningModel(modelName: string): boolean {
    return isGeminiReasoningModel(modelName);
  },

  async listModels(apiBaseUrl: string, apiKey: string, gatewayToken?: string): Promise<string[]> {
    const base = normalizeGeminiBaseUrl(apiBaseUrl);
    const resp = await fetch(`${base}/models?pageSize=100`, {
      method: 'GET',
      headers: {
        'x-goog-api-key': apiKey.trim(),
        ...buildGatewayAuthHeaders(gatewayToken),
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(sanitizeProviderError(`拉取 Gemini 模型列表失败 (${resp.status}): ${errText}`, apiKey, [gatewayToken]));
    }
    const data = (await resp.json()) as {
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
    };
    const ids = (data.models || [])
      .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(
        (id) =>
          id &&
          /gemini/i.test(id) &&
          !/embedding|aqa|imagen|veo|-tts\b|transcribe|-live\b|nano-banana|robotics|computer-use|-image\b|-image-/i.test(id)
      );
    return Array.from(new Set(ids)).sort();
  },

  async chat(req, onFailedAttempt): Promise<UnifiedProviderResponse> {
    const base = normalizeGeminiBaseUrl(req.runtime.apiBaseUrl);
    const modelPath = req.runtime.modelName.replace(/^models\//, '');
    const url = `${base}/models/${encodeURIComponent(modelPath)}:generateContent`;
    const body = buildGeminiBody(req);
    const timeoutMs = req.timeoutMs ?? 120000;

    let { response, attemptNo, attemptStarted } = await fetchGeminiWithRetry(
      url,
      () => ({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': req.runtime.apiKey,
          ...buildGatewayAuthHeaders(req.runtime.gatewayToken),
        },
        body: JSON.stringify(body),
        signal: buildCombinedSignal(timeoutMs, req.signal),
      }),
      req.runtime.apiKey,
      req.signal,
      onFailedAttempt
    );

    let rawText = await response.text();
    // Graceful degradation when a Gemini model does not support responseMimeType=application/json or thinkingConfig
    if (
      !response.ok &&
      response.status === 400 &&
      ((req.jsonMode && /response_mime_type|responseMimeType|json mode|unsupported|mime/i.test(rawText)) ||
        /thinkingConfig|thinking_config|thinkingLevel|thinking_level|thinkingBudget|thinking_budget/i.test(rawText))
    ) {
      const genCfg = body.generationConfig as Record<string, unknown> | undefined;
      if (genCfg) {
        if (/response_mime_type|responseMimeType|json mode|mime/i.test(rawText)) {
          delete genCfg.responseMimeType;
        }
        if (/thinkingConfig|thinking_config|thinkingLevel|thinking_level|thinkingBudget|thinking_budget/i.test(rawText)) {
          delete genCfg.thinkingConfig;
        }
      }
      const retryRes = await fetchGeminiWithRetry(
        url,
        () => ({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': req.runtime.apiKey,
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
      attemptNo = retryRes.attemptNo;
      attemptStarted = retryRes.attemptStarted;
      rawText = await response.text();
    }

    if (!response.ok) {
      throw new Error(
        sanitizeProviderError(`Gemini 接口请求失败 (${response.status}): ${rawText}`, req.runtime.apiKey, [
          req.runtime.gatewayToken,
        ])
      );
    }

    const parsed = JSON.parse(rawText.trim()) as {
      responseId?: string;
      modelVersion?: string;
      usageMetadata?: Record<string, unknown>;
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            thought?: boolean;
            thoughtSignature?: string;
            functionCall?: { name?: string; args?: Record<string, unknown> };
          }>;
        };
        finishReason?: string;
      }>;
      error?: { message?: string };
    };

    if (parsed.error?.message) {
      throw new Error(sanitizeProviderError(`Gemini 返回错误: ${parsed.error.message}`, req.runtime.apiKey));
    }

    let content = '';
    let reasoningContent = '';
    const toolCalls: UnifiedToolCall[] = [];
    const parts = parsed.candidates?.[0]?.content?.parts || [];
    let callIdx = 0;
    for (const part of parts) {
      if (part.thought && part.text) {
        reasoningContent += part.text;
      } else if (part.text) {
        content += part.text;
      }
      if (part.functionCall?.name) {
        callIdx += 1;
        toolCalls.push({
          id: `gemini_call_${Date.now()}_${callIdx}`,
          name: part.functionCall.name,
          argumentsJson: JSON.stringify(part.functionCall.args || {}),
          thoughtSignature: part.thoughtSignature,
        });
      }
    }

    const finishReason = parsed.candidates?.[0]?.finishReason || '';
    const truncated = finishReason === 'MAX_TOKENS' || finishReason === 'LENGTH';

    return {
      content: content.trim(),
      reasoningContent: reasoningContent.trim() || undefined,
      toolCalls,
      model: parsed.modelVersion || req.runtime.modelName,
      providerRequestId: parsed.responseId || '',
      usage: normalizeGeminiUsage(parsed.usageMetadata),
      attemptNo,
      durationMs: Date.now() - attemptStarted,
      finishReason: finishReason || undefined,
      truncated,
    };
  },

  async streamChat(req, handlers, onFailedAttempt): Promise<UnifiedProviderResponse> {
    const base = normalizeGeminiBaseUrl(req.runtime.apiBaseUrl);
    const modelPath = req.runtime.modelName.replace(/^models\//, '');
    const url = `${base}/models/${encodeURIComponent(modelPath)}:streamGenerateContent?alt=sse`;
    const body = buildGeminiBody(req);
    const timeoutMs = req.timeoutMs ?? 180000;

    const { response, attemptNo, attemptStarted } = await fetchGeminiWithRetry(
      url,
      () => ({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': req.runtime.apiKey,
          ...buildGatewayAuthHeaders(req.runtime.gatewayToken),
        },
        body: JSON.stringify(body),
        signal: buildCombinedSignal(timeoutMs, req.signal),
      }),
      req.runtime.apiKey,
      req.signal,
      onFailedAttempt
    );

    if (!response.ok || !response.body) {
      const errText = await response.text().catch(() => '');
      throw new Error(
        sanitizeProviderError(`Gemini 流式请求失败 (${response.status}): ${errText}`, req.runtime.apiKey, [
          req.runtime.gatewayToken,
        ])
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let content = '';
    let reasoningContent = '';
    const toolCalls: UnifiedToolCall[] = [];
    let latestUsageMeta: Record<string, unknown> | undefined;
    let providerRequestId = '';
    let resolvedModel = req.runtime.modelName;
    let callIdx = 0;

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line || !line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      const parsed = JSON.parse(payload) as {
        responseId?: string;
        modelVersion?: string;
        usageMetadata?: Record<string, unknown>;
        candidates?: Array<{
          content?: {
            parts?: Array<{
              text?: string;
              thought?: boolean;
              thoughtSignature?: string;
              functionCall?: { name?: string; args?: Record<string, unknown> };
            }>;
          };
        }>;
        error?: { message?: string };
      };
      if (parsed.error?.message) {
        throw new Error(sanitizeProviderError(`Gemini 流式返回错误: ${parsed.error.message}`, req.runtime.apiKey));
      }
      if (parsed.responseId && !providerRequestId) providerRequestId = parsed.responseId;
      if (parsed.modelVersion) resolvedModel = parsed.modelVersion;
      if (parsed.usageMetadata) latestUsageMeta = parsed.usageMetadata;

      const parts = parsed.candidates?.[0]?.content?.parts || [];
      for (const part of parts) {
        if (part.thought && part.text) {
          reasoningContent += part.text;
          handlers.onReasoningDelta?.(part.text);
        } else if (part.text) {
          content += part.text;
          handlers.onDelta(part.text);
        }
        if (part.functionCall?.name) {
          callIdx += 1;
          toolCalls.push({
            id: `gemini_call_${Date.now()}_${callIdx}`,
            name: part.functionCall.name,
            argumentsJson: JSON.stringify(part.functionCall.args || {}),
            thoughtSignature: part.thoughtSignature,
          });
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
            processLine(l);
          } catch (err) {
            if (err instanceof Error && err.message.startsWith('Gemini 流式返回错误')) throw err;
          }
        }
      }
      if (buffer.trim()) {
        try {
          processLine(buffer);
        } catch {
          // ignore trailing fragment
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
      throw Object.assign(err as Error, {
        _partialResponse: {
          content,
          reasoningContent,
          toolCalls,
          model: resolvedModel,
          providerRequestId,
          usage: normalizeGeminiUsage(latestUsageMeta),
          attemptNo,
          durationMs: Date.now() - attemptStarted,
        },
      });
    }

    return {
      content,
      reasoningContent: reasoningContent || undefined,
      toolCalls,
      model: resolvedModel,
      providerRequestId,
      usage: normalizeGeminiUsage(latestUsageMeta),
      attemptNo,
      durationMs: Date.now() - attemptStarted,
    };
  },
};
