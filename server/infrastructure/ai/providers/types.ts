import type { AiProviderId, AiProviderType } from '../../../../shared/contracts/index.ts';

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface UnifiedToolCall {
  id: string;
  name: string;
  argumentsJson: string;
  thoughtSignature?: string;
}

export interface UnifiedChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ContentPart[];
  toolCalls?: UnifiedToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface UnifiedToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface NormalizedProviderUsage {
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

export interface ResolvedProviderRuntime {
  providerId: AiProviderId;
  displayName: string;
  providerType: AiProviderType;
  apiBaseUrl: string;
  apiKey: string;
  gatewayToken?: string;
  modelName: string;
  supportsVision: boolean;
  supportsTools: boolean;
  temperature: number;
  maxTokens: number;
}

export interface ProviderThinkingOptions {
  mode: 'off' | 'low' | 'medium' | 'high';
  budgetTokens?: number;
}

export interface UnifiedProviderRequest {
  runtime: ResolvedProviderRuntime;
  messages: UnifiedChatMessage[];
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  thinking?: ProviderThinkingOptions;
  tools?: UnifiedToolDefinition[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface UnifiedProviderResponse {
  content: string;
  reasoningContent?: string;
  toolCalls: UnifiedToolCall[];
  model: string;
  providerRequestId: string;
  usage: NormalizedProviderUsage;
  attemptNo: number;
  durationMs: number;
  finishReason?: string;
  truncated?: boolean;
}

export interface UnifiedStreamHandlers {
  onDelta: (chunk: string) => void;
  onReasoningDelta?: (chunk: string) => void;
}

export interface ProviderAttemptFailure {
  attemptNo: number;
  durationMs: number;
  status: 'error' | 'timeout' | 'aborted';
  errorMessage: string;
}

export interface AiProviderAdapter {
  readonly providerType: AiProviderType;
  chat(
    req: UnifiedProviderRequest,
    onFailedAttempt?: (info: ProviderAttemptFailure) => void
  ): Promise<UnifiedProviderResponse>;
  streamChat(
    req: UnifiedProviderRequest,
    handlers: UnifiedStreamHandlers,
    onFailedAttempt?: (info: ProviderAttemptFailure) => void
  ): Promise<UnifiedProviderResponse>;
  listModels(apiBaseUrl: string, apiKey: string, gatewayToken?: string): Promise<string[]>;
  supportsVision(modelName: string, providerSupportsVisionFlag: boolean): boolean;
  isReasoningModel(modelName: string): boolean;
}

export function buildGatewayAuthHeaders(gatewayToken?: string): Record<string, string> {
  const raw = (gatewayToken || '').trim().replace(/^Bearer\s+/i, '').trim();
  if (!raw) return {};
  return { 'cf-aig-authorization': `Bearer ${raw}` };
}

export function sanitizeProviderError(message: string, secretKey?: string, extraSecrets?: Array<string | undefined>): string {
  let clean = String(message || '上游 AI 服务异常');
  const secrets = [secretKey, ...(extraSecrets || [])];
  for (const s of secrets) {
    if (s && s.length >= 6) {
      clean = clean.split(s).join('***REDACTED***');
    }
  }
  clean = clean.replace(/(Bearer\s+|AIza|AQ\.|sk-)[A-Za-z0-9_\-.]{8,}/g, '$1***');
  return clean.slice(0, 450);
}
