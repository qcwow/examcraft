import { getAISettings, type AISettings } from '../../../db.ts';

/**
 * DeepSeek & OpenAI-compatible provider adapter: endpoint normalization, config validation, and model capabilities.
 * API Keys are strictly read on the backend and never exposed to unprivileged clients.
 */
export function normalizeChatEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  return `${trimmed}/chat/completions`;
}

export function supportsVisionModel(modelName?: string): boolean {
  const m = (modelName || getAISettings().modelName || '').toLowerCase();
  if (m.trim() === 'deepseek-flash') return true;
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
