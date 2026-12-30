import { api } from '../../shared/api/client';
import type { AdminAiProviderConfig, AISettings, AiRoutingConfig } from '../../shared/types';

export const adminApi = {
  getSettings: () => api.get<AISettings>('/api/settings'),
  getOwnershipAudit: () => api.get<Record<string, unknown>>('/api/auth/admin/ownership-audit'),
  saveProvider: (
    providerId: string,
    payload: {
      name?: string;
      enabled?: boolean;
      apiBaseUrl?: string;
      apiKey?: string;
      clearApiKey?: boolean;
      gatewayToken?: string;
      clearGatewayToken?: boolean;
      defaultModel?: string;
      availableModels?: string[];
      studentAllowedModels?: string[];
      supportsVision?: boolean;
      supportsTools?: boolean;
      notes?: string;
    }
  ) =>
    api.put<{ ok: boolean; provider: AdminAiProviderConfig; providers: AdminAiProviderConfig[] }>(
      `/api/settings/providers/${encodeURIComponent(providerId)}`,
      payload
    ),
  saveRouting: (routing: Partial<AiRoutingConfig>) =>
    api.put<{ ok: boolean; routing: AiRoutingConfig }>('/api/settings/routing', routing),
  fetchProviderModels: (
    providerId: string,
    payload?: { apiBaseUrl?: string; apiKey?: string; gatewayToken?: string }
  ) =>
    api.post<{ ok: boolean; models: string[]; count?: number }>(
      `/api/settings/providers/${encodeURIComponent(providerId)}/models`,
      payload || {}
    ),
  testProvider: (
    providerId: string,
    payload: {
      mode: 'connection' | 'vision' | 'tools';
      apiBaseUrl?: string;
      apiKey?: string;
      gatewayToken?: string;
      modelName?: string;
    }
  ) =>
    api.post<{
      ok: boolean;
      mode: string;
      providerId: string;
      model: string;
      reply: string;
      toolCallsCount?: number;
      usage: unknown;
      latencyMs?: number;
      durationMs?: number;
    }>(`/api/settings/providers/${encodeURIComponent(providerId)}/test`, payload),
};
