import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  RefreshCw,
  Shield,
  Sliders,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { adminApi } from '../features/admin/api';
import type { AdminAiProviderConfig, AISettings, AiRoutingConfig } from '../types';
import { RichContent } from './RichContent';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  onSaved: (settings: AISettings) => void;
}

interface ProviderDraft {
  id: string;
  name: string;
  providerType: 'openai_compatible' | 'gemini';
  enabled: boolean;
  apiBaseUrl: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  newApiKey: string;
  clearApiKey: boolean;
  showKey: boolean;
  hasGatewayToken: boolean;
  gatewayTokenMasked: string;
  newGatewayToken: string;
  clearGatewayToken: boolean;
  showGatewayToken: boolean;
  defaultModel: string;
  availableModels: string[];
  studentAllowedModels: string[];
  supportsVision: boolean;
  supportsTools: boolean;
  notes: string;
}

const DEFAULT_ROUTING: AiRoutingConfig = {
  defaultTeacherProvider: 'deepseek',
  defaultTextProvider: 'deepseek',
  defaultTextModel: 'deepseek-chat',
  defaultVisionProvider: 'gemini',
  defaultVisionModel: 'gemini-2.5-flash',
  defaultGradingProvider: 'deepseek',
  defaultGradingModel: 'deepseek-chat',
  defaultHandwritingGradeProvider: 'gemini',
  defaultHandwritingGradeModel: 'gemini-2.5-flash',
  handwritingThinkingMode: 'auto',
  defaultGenerateProvider: 'deepseek',
  defaultGenerateModel: 'deepseek-chat',
  allowAutoFallback: false,
};

function toDraft(p: AdminAiProviderConfig): ProviderDraft {
  return {
    id: p.id,
    name: p.name,
    providerType: p.providerType,
    enabled: p.enabled,
    apiBaseUrl: p.apiBaseUrl,
    hasApiKey: p.hasApiKey,
    apiKeyMasked: p.apiKeyMasked,
    newApiKey: '',
    clearApiKey: false,
    showKey: false,
    hasGatewayToken: Boolean(p.hasGatewayToken),
    gatewayTokenMasked: p.gatewayTokenMasked || '',
    newGatewayToken: '',
    clearGatewayToken: false,
    showGatewayToken: false,
    defaultModel: p.defaultModel,
    availableModels: p.availableModels || [],
    studentAllowedModels: p.studentAllowedModels || [],
    supportsVision: p.supportsVision,
    supportsTools: p.supportsTools,
    notes: p.notes || '',
  };
}

export const SettingsModal: React.FC<SettingsModalProps> = ({ open, onClose, onSaved }) => {
  const [activeTab, setActiveTab] = useState<'providers' | 'routing' | 'advanced'>('providers');
  const [providers, setProviders] = useState<ProviderDraft[]>([]);
  const [routing, setRouting] = useState<AiRoutingConfig>(DEFAULT_ROUTING);
  const [form, setForm] = useState<AISettings>({
    apiBaseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    modelName: 'deepseek-chat',
    verifierModelName: '',
    externalTikuUrl: '',
    externalTikuToken: '',
    mineruToken: '',
    mineruModelVersion: 'vlm',
    temperature: 0.4,
    maxTokens: 4096,
  });

  const [savingProviderId, setSavingProviderId] = useState<string | null>(null);
  const [fetchingProviderId, setFetchingProviderId] = useState<string | null>(null);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [providerMsg, setProviderMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [savingRouting, setSavingRouting] = useState(false);
  const [savingAdvanced, setSavingAdvanced] = useState(false);
  const [globalNotice, setGlobalNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const loadSettings = async () => {
    try {
      const s = await adminApi.getSettings();
      setForm({ ...s, apiKey: '' });
      if (s.providers && s.providers.length > 0) {
        setProviders(s.providers.map(toDraft));
      }
      if (s.routing) {
        setRouting({ ...DEFAULT_ROUTING, ...s.routing });
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (!open) return;
    setGlobalNotice(null);
    setProviderMsg({});
    void loadSettings();
  }, [open]);

  if (!open) return null;

  const updateProviderDraft = (id: string, patch: Partial<ProviderDraft>) => {
    setProviders((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  };

  const toggleStudentModel = (providerId: string, model: string) => {
    setProviders((prev) =>
      prev.map((p) => {
        if (p.id !== providerId) return p;
        const set = new Set(p.studentAllowedModels);
        if (set.has(model)) set.delete(model);
        else set.add(model);
        return { ...p, studentAllowedModels: Array.from(set) };
      })
    );
  };

  const handleSaveProvider = async (p: ProviderDraft) => {
    setSavingProviderId(p.id);
    setProviderMsg((prev) => ({ ...prev, [p.id]: { ok: true, text: '' } }));
    try {
      const res = await adminApi.saveProvider(p.id, {
        name: p.name,
        enabled: p.enabled,
        apiBaseUrl: p.apiBaseUrl.trim(),
        apiKey: p.newApiKey.trim() ? p.newApiKey.trim() : undefined,
        clearApiKey: p.clearApiKey,
        gatewayToken: p.newGatewayToken.trim() ? p.newGatewayToken.trim() : undefined,
        clearGatewayToken: p.clearGatewayToken,
        defaultModel: p.defaultModel.trim(),
        availableModels: p.availableModels,
        studentAllowedModels: p.studentAllowedModels,
        supportsVision: p.supportsVision,
        supportsTools: p.supportsTools,
        notes: p.notes,
      });
      setProviders(res.providers.map(toDraft));
      setProviderMsg((prev) => ({
        ...prev,
        [p.id]: { ok: true, text: `${p.name} 配置已保存（密钥仅存储于后端数据库）` },
      }));
      const fresh = await adminApi.getSettings();
      onSaved(fresh);
    } catch (err) {
      setProviderMsg((prev) => ({
        ...prev,
        [p.id]: { ok: false, text: (err as Error).message || '保存失败' },
      }));
    } finally {
      setSavingProviderId(null);
    }
  };

  const handleFetchProviderModels = async (p: ProviderDraft) => {
    setFetchingProviderId(p.id);
    try {
      const res = await adminApi.fetchProviderModels(p.id, {
        apiBaseUrl: p.apiBaseUrl.trim(),
        apiKey: p.newApiKey.trim() || undefined,
        gatewayToken: p.newGatewayToken.trim() || undefined,
      });
      const merged = Array.from(new Set([p.defaultModel, ...res.models].filter(Boolean)));
      updateProviderDraft(p.id, { availableModels: merged });
      setProviderMsg((prev) => ({
        ...prev,
        [p.id]: { ok: true, text: `已拉取 ${res.count ?? res.models.length} 个模型，点击下方标签可设为默认或开放给学生` },
      }));
    } catch (err) {
      setProviderMsg((prev) => ({
        ...prev,
        [p.id]: { ok: false, text: `拉取模型失败：${(err as Error).message}` },
      }));
    } finally {
      setFetchingProviderId(null);
    }
  };

  const handleTestProvider = async (p: ProviderDraft, mode: 'connection' | 'vision' | 'tools') => {
    const key = `${p.id}:${mode}`;
    setTestingKey(key);
    try {
      const res = await adminApi.testProvider(p.id, {
        mode,
        apiBaseUrl: p.apiBaseUrl.trim(),
        apiKey: p.newApiKey.trim() || undefined,
        gatewayToken: p.newGatewayToken.trim() || undefined,
        modelName: p.defaultModel.trim(),
      });
      const modeLabel = mode === 'connection' ? '连接测试' : mode === 'vision' ? '视觉识图测试' : '工具调用测试';
      const elapsed = res.latencyMs ?? res.durationMs ?? 0;
      setProviderMsg((prev) => ({
        ...prev,
        [p.id]: {
          ok: true,
          text: `${modeLabel}成功（${res.model} · ${elapsed}ms${
            mode === 'tools' ? ` · 触发工具调用 ${res.toolCallsCount || 0} 次` : ''
          }）：${res.reply.slice(0, 160)}`,
        },
      }));
    } catch (err) {
      setProviderMsg((prev) => ({
        ...prev,
        [p.id]: { ok: false, text: `测试失败：${(err as Error).message}` },
      }));
    } finally {
      setTestingKey(null);
    }
  };

  const handleSaveRouting = async () => {
    setSavingRouting(true);
    setGlobalNotice(null);
    try {
      const res = await adminApi.saveRouting(routing);
      setRouting(res.routing);
      setGlobalNotice({ ok: true, text: '场景默认模型路由与降级策略已保存' });
      const fresh = await adminApi.getSettings();
      onSaved(fresh);
    } catch (err) {
      setGlobalNotice({ ok: false, text: (err as Error).message });
    } finally {
      setSavingRouting(false);
    }
  };

  const handleSaveAdvanced = async () => {
    setSavingAdvanced(true);
    setGlobalNotice(null);
    try {
      const res = await api.put<{ ok: boolean; settings: AISettings }>('/api/settings', {
        temperature: form.temperature,
        maxTokens: form.maxTokens,
        verifierModelName: form.verifierModelName,
        externalTikuUrl: form.externalTikuUrl,
        externalTikuToken: form.externalTikuToken,
        mineruToken: form.mineruToken,
        mineruModelVersion: form.mineruModelVersion,
      });
      setGlobalNotice({ ok: true, text: '高级参数与 MinerU 解析配置已保存' });
      onSaved(res.settings);
    } catch (err) {
      setGlobalNotice({ ok: false, text: (err as Error).message });
    } finally {
      setSavingAdvanced(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-3 sm:p-4">
      <div className="w-full max-w-4xl rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4 bg-slate-50/80 shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-600 text-white">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900">AI 老师与双服务商管理中心（仅管理员）</h2>
              <p className="text-xs text-slate-500">
                支持同时配置 DeepSeek 与 Google Gemini；API Key 仅保存在后端受保护存储中，普通用户无法读取
              </p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700">
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex items-center gap-1.5 border-b border-slate-100 bg-white px-5 py-2.5 shrink-0">
          {[
            { id: 'providers', label: 'DeepSeek & Gemini API 配置', icon: Shield },
            { id: 'routing', label: '场景默认模型与降级', icon: Sliders },
            { id: 'advanced', label: 'MinerU PDF 与高级参数', icon: Wrench },
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveTab(t.id as typeof activeTab)}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold transition ${
                  activeTab === t.id
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {globalNotice && (
            <div
              className={`rounded-xl border px-4 py-2.5 text-xs font-semibold flex items-center gap-2 ${
                globalNotice.ok
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-rose-200 bg-rose-50 text-rose-800'
              }`}
            >
              {globalNotice.ok ? <CheckCircle2 className="h-4 w-4 shrink-0" /> : <AlertCircle className="h-4 w-4 shrink-0" />}
              <span>{globalNotice.text}</span>
            </div>
          )}

          {/* TAB 1: DeepSeek & Gemini Providers */}
          {activeTab === 'providers' && (
            <div className="space-y-4">
              {providers.map((p) => {
                const isGemini = p.providerType === 'gemini' || p.id === 'gemini';
                const statusMsg = providerMsg[p.id];
                return (
                  <div
                    key={p.id}
                    data-testid={`provider-card-${p.id}`}
                    className={`rounded-2xl border p-4 space-y-3.5 ${
                      p.enabled ? 'border-slate-200 bg-white' : 'border-slate-200 bg-slate-50/70 opacity-85'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <span
                          className={`inline-flex h-8 w-8 items-center justify-center rounded-xl text-xs font-black text-white ${
                            isGemini ? 'bg-sky-500' : 'bg-indigo-600'
                          }`}
                        >
                          {isGemini ? 'GM' : 'DS'}
                        </span>
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-extrabold text-slate-900">{p.name}</span>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                p.enabled && p.hasApiKey
                                  ? 'bg-emerald-100 text-emerald-700'
                                  : p.enabled
                                    ? 'bg-amber-100 text-amber-800'
                                    : 'bg-slate-200 text-slate-600'
                              }`}
                            >
                              {!p.enabled ? '已停用' : p.hasApiKey ? '密钥已配置 · 就绪' : '待填入 API Key'}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {isGemini
                              ? 'Google Gemini 官方 REST / SSE 协议 · 原生支持多模态图片与工具调用'
                              : 'DeepSeek / OpenAI 兼容协议 · 理工推导与中文解题性价比高'}
                          </div>
                        </div>
                      </div>

                      <label className="inline-flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={p.enabled}
                          onChange={(e) => updateProviderDraft(p.id, { enabled: e.target.checked })}
                          className="h-4 w-4 rounded border-slate-300 text-indigo-600"
                        />
                        启用此服务商
                      </label>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                      <div>
                        <label className="block font-semibold text-slate-700 mb-1">API Base URL</label>
                        <input
                          type="text"
                          value={p.apiBaseUrl}
                          onChange={(e) => updateProviderDraft(p.id, { apiBaseUrl: e.target.value })}
                          placeholder={
                            isGemini ? 'https://generativelanguage.googleapis.com/v1beta' : 'https://api.deepseek.com/v1'
                          }
                          className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs font-mono focus:border-indigo-500 focus:outline-none"
                        />
                      </div>

                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <label className="font-semibold text-slate-700">
                            API Key（只写保护：{p.hasApiKey ? `当前 ${p.apiKeyMasked}` : '未配置'}）
                          </label>
                          {p.hasApiKey && (
                            <button
                              type="button"
                              onClick={() => updateProviderDraft(p.id, { clearApiKey: !p.clearApiKey, newApiKey: '' })}
                              className={`inline-flex items-center gap-0.5 text-[10px] font-bold ${
                                p.clearApiKey ? 'text-rose-700 underline' : 'text-slate-400 hover:text-rose-600'
                              }`}
                            >
                              <Trash2 className="h-3 w-3" /> {p.clearApiKey ? '保存时将清空密钥' : '清除密钥'}
                            </button>
                          )}
                        </div>
                        <div className="relative">
                          <input
                            type={p.showKey ? 'text' : 'password'}
                            value={p.newApiKey}
                            disabled={p.clearApiKey}
                            onChange={(e) => updateProviderDraft(p.id, { newApiKey: e.target.value, clearApiKey: false })}
                            placeholder={
                              p.clearApiKey
                                ? '已标记清除旧密钥'
                                : p.hasApiKey
                                  ? '留空则保留现有密钥；输入新密钥以替换'
                                  : isGemini
                                    ? 'AIza... 或 AQ....'
                                    : 'sk-...'
                            }
                            className="w-full rounded-xl border border-slate-300 px-3 py-2 pr-9 text-xs font-mono focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
                          />
                          <button
                            type="button"
                            onClick={() => updateProviderDraft(p.id, { showKey: !p.showKey })}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                          >
                            {p.showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          </button>
                        </div>
                      </div>
                    </div>

                    {(isGemini || p.hasGatewayToken || /cloudflare/i.test(p.apiBaseUrl)) && (
                      <div className="text-xs">
                        <div className="flex items-center justify-between mb-1">
                          <label className="font-semibold text-slate-700">
                            Gateway Auth Token（可选，用于 Cloudflare AI Gateway `cf-aig-authorization`：
                            {p.hasGatewayToken ? `当前 ${p.gatewayTokenMasked}` : '未配置'}）
                          </label>
                          {p.hasGatewayToken && (
                            <button
                              type="button"
                              onClick={() =>
                                updateProviderDraft(p.id, {
                                  clearGatewayToken: !p.clearGatewayToken,
                                  newGatewayToken: '',
                                })
                              }
                              className={`inline-flex items-center gap-0.5 text-[10px] font-bold ${
                                p.clearGatewayToken ? 'text-rose-700 underline' : 'text-slate-400 hover:text-rose-600'
                              }`}
                            >
                              <Trash2 className="h-3 w-3" /> {p.clearGatewayToken ? '保存时将清空令牌' : '清除令牌'}
                            </button>
                          )}
                        </div>
                        <div className="relative">
                          <input
                            type={p.showGatewayToken ? 'text' : 'password'}
                            value={p.newGatewayToken}
                            disabled={p.clearGatewayToken}
                            onChange={(e) =>
                              updateProviderDraft(p.id, { newGatewayToken: e.target.value, clearGatewayToken: false })
                            }
                            placeholder={
                              p.clearGatewayToken
                                ? '已标记清除网关令牌'
                                : p.hasGatewayToken
                                  ? '留空则保留现有网关令牌；输入新令牌以替换'
                                  : '直连官方地址可留空；使用 Cloudflare AI Gateway 时填入网关 Token'
                            }
                            className="w-full rounded-xl border border-slate-300 px-3 py-2 pr-9 text-xs font-mono focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
                          />
                          <button
                            type="button"
                            onClick={() => updateProviderDraft(p.id, { showGatewayToken: !p.showGatewayToken })}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                          >
                            {p.showGatewayToken ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs items-end">
                      <div className="sm:col-span-2">
                        <div className="flex items-center justify-between mb-1">
                          <label className="font-semibold text-slate-700">默认模型 (Default Model)</label>
                          <button
                            type="button"
                            disabled={fetchingProviderId === p.id}
                            onClick={() => void handleFetchProviderModels(p)}
                            className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
                          >
                            {fetchingProviderId === p.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <RefreshCw className="h-3 w-3" />
                            )}
                            在线拉取模型列表
                          </button>
                        </div>
                        <input
                          type="text"
                          value={p.defaultModel}
                          onChange={(e) => updateProviderDraft(p.id, { defaultModel: e.target.value })}
                          placeholder={isGemini ? 'gemini-2.5-flash' : 'deepseek-chat'}
                          className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs font-mono focus:border-indigo-500 focus:outline-none"
                        />
                      </div>

                      <div className="flex items-center gap-4 pb-2">
                        <label className="inline-flex items-center gap-1.5 text-slate-700">
                          <input
                            type="checkbox"
                            checked={p.supportsVision}
                            onChange={(e) => updateProviderDraft(p.id, { supportsVision: e.target.checked })}
                          />
                          支持图片识别
                        </label>
                        <label className="inline-flex items-center gap-1.5 text-slate-700">
                          <input
                            type="checkbox"
                            checked={p.supportsTools}
                            onChange={(e) => updateProviderDraft(p.id, { supportsTools: e.target.checked })}
                          />
                          支持工具调用
                        </label>
                      </div>
                    </div>

                    {/* Available & Student-Allowed Models */}
                    {p.availableModels.length > 0 && (
                      <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-2.5 space-y-1.5">
                        <div className="text-[11px] font-semibold text-slate-600">
                          可用模型（点击模型名设为默认；点击「学生可用」控制普通用户授权列表）：
                        </div>
                        <div className="flex flex-wrap gap-1.5 max-h-56 overflow-y-auto">
                          {p.availableModels.map((m) => {
                            const isDefault = p.defaultModel === m;
                            const isAllowed = p.studentAllowedModels.includes(m);
                            return (
                              <div
                                key={m}
                                className="inline-flex items-center rounded-lg border border-slate-200 bg-white overflow-hidden text-[11px]"
                              >
                                <button
                                  type="button"
                                  onClick={() => updateProviderDraft(p.id, { defaultModel: m })}
                                  className={`px-2 py-0.5 font-mono transition ${
                                    isDefault ? 'bg-indigo-600 text-white font-bold' : 'text-slate-700 hover:bg-indigo-50'
                                  }`}
                                  title="设为默认模型"
                                >
                                  {m}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => toggleStudentModel(p.id, m)}
                                  className={`border-l border-slate-200 px-1.5 py-0.5 text-[10px] font-semibold transition ${
                                    isAllowed
                                      ? 'bg-emerald-50 text-emerald-700'
                                      : 'bg-slate-50 text-slate-400 hover:text-slate-700'
                                  }`}
                                  title="切换是否开放给普通学生选择"
                                >
                                  {isAllowed ? '学生可用' : '仅管理'}
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Action & Diagnostics Bar */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={testingKey !== null}
                          onClick={() => void handleTestProvider(p, 'connection')}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                        >
                          {testingKey === `${p.id}:connection` && <Loader2 className="h-3 w-3 animate-spin" />}
                          测试连接
                        </button>
                        <button
                          type="button"
                          disabled={testingKey !== null}
                          onClick={() => void handleTestProvider(p, 'vision')}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                        >
                          {testingKey === `${p.id}:vision` && <Loader2 className="h-3 w-3 animate-spin" />}
                          测试视觉能力
                        </button>
                        <button
                          type="button"
                          disabled={testingKey !== null}
                          onClick={() => void handleTestProvider(p, 'tools')}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                        >
                          {testingKey === `${p.id}:tools` && <Loader2 className="h-3 w-3 animate-spin" />}
                          测试工具调用
                        </button>
                      </div>

                      <button
                        type="button"
                        disabled={savingProviderId === p.id}
                        onClick={() => void handleSaveProvider(p)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                      >
                        {savingProviderId === p.id && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                        保存 {p.name}
                      </button>
                    </div>

                    {statusMsg?.text && (
                      <div
                        className={`rounded-xl border px-3 py-2 text-xs ${
                          statusMsg.ok
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                            : 'border-rose-200 bg-rose-50 text-rose-800'
                        }`}
                      >
                        <RichContent content={statusMsg.text} className="text-xs" />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* TAB 2: Scenario Routing Defaults */}
          {activeTab === 'routing' && (
            <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4 text-xs">
              <div>
                <h3 className="text-sm font-bold text-slate-900">全站默认 AI 老师与分场景模型路由</h3>
                <p className="text-slate-500 mt-0.5">
                  用户切换自己的聊天 AI 老师时，仅影响其个人对话偏好，不会改变系统阅卷或批量出题模型。
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">系统默认 AI 老师</label>
                  <select
                    value={routing.defaultTeacherProvider}
                    onChange={(e) => setRouting({ ...routing, defaultTeacherProvider: e.target.value })}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2"
                  >
                    <option value="deepseek">DeepSeek 老师</option>
                    <option value="gemini">Gemini 老师</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">默认视觉/看图服务商 & 模型</label>
                  <div className="flex gap-2">
                    <select
                      value={routing.defaultVisionProvider}
                      onChange={(e) => setRouting({ ...routing, defaultVisionProvider: e.target.value })}
                      className="w-32 rounded-xl border border-slate-300 px-2.5 py-2"
                    >
                      <option value="gemini">Gemini</option>
                      <option value="deepseek">DeepSeek</option>
                    </select>
                    <input
                      value={routing.defaultVisionModel}
                      onChange={(e) => setRouting({ ...routing, defaultVisionModel: e.target.value })}
                      placeholder="gemini-2.5-flash"
                      className="flex-1 rounded-xl border border-slate-300 px-3 py-2 font-mono"
                    />
                  </div>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">默认批改/阅卷服务商 & 模型</label>
                  <div className="flex gap-2">
                    <select
                      value={routing.defaultGradingProvider}
                      onChange={(e) => setRouting({ ...routing, defaultGradingProvider: e.target.value })}
                      className="w-32 rounded-xl border border-slate-300 px-2.5 py-2"
                    >
                      <option value="deepseek">DeepSeek</option>
                      <option value="gemini">Gemini</option>
                    </select>
                    <input
                      value={routing.defaultGradingModel}
                      onChange={(e) => setRouting({ ...routing, defaultGradingModel: e.target.value })}
                      placeholder="deepseek-chat"
                      className="flex-1 rounded-xl border border-slate-300 px-3 py-2 font-mono"
                    />
                  </div>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">默认出题/精讲服务商 & 模型</label>
                  <div className="flex gap-2">
                    <select
                      value={routing.defaultGenerateProvider}
                      onChange={(e) => setRouting({ ...routing, defaultGenerateProvider: e.target.value })}
                      className="w-32 rounded-xl border border-slate-300 px-2.5 py-2"
                    >
                      <option value="deepseek">DeepSeek</option>
                      <option value="gemini">Gemini</option>
                    </select>
                    <input
                      value={routing.defaultGenerateModel}
                      onChange={(e) => setRouting({ ...routing, defaultGenerateModel: e.target.value })}
                      placeholder="deepseek-chat"
                      className="flex-1 rounded-xl border border-slate-300 px-3 py-2 font-mono"
                    />
                  </div>
                </div>

                <div className="sm:col-span-2 rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 space-y-2">
                  <div className="font-bold text-indigo-900">手写答卷 AI 视觉评分独立模型与推理强度（优先 Gemini 多模态）</div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <select
                      value={routing.defaultHandwritingGradeProvider || 'gemini'}
                      onChange={(e) => setRouting({ ...routing, defaultHandwritingGradeProvider: e.target.value })}
                      className="rounded-xl border border-slate-300 bg-white px-2.5 py-2"
                    >
                      <option value="gemini">Gemini 多模态（推荐）</option>
                      <option value="deepseek">DeepSeek / OpenAI 兼容视觉模型</option>
                    </select>
                    <input
                      value={routing.defaultHandwritingGradeModel || ''}
                      onChange={(e) => setRouting({ ...routing, defaultHandwritingGradeModel: e.target.value })}
                      placeholder="gemini-2.5-flash / gemini-4-neon"
                      className="rounded-xl border border-slate-300 bg-white px-3 py-2 font-mono"
                    />
                    <select
                      value={routing.handwritingThinkingMode || 'auto'}
                      onChange={(e) =>
                        setRouting({
                          ...routing,
                          handwritingThinkingMode: e.target.value as 'auto' | 'medium' | 'high',
                        })
                      }
                      className="rounded-xl border border-slate-300 bg-white px-2.5 py-2"
                    >
                      <option value="auto">推理强度：自动（普通中 / 复杂高）</option>
                      <option value="medium">推理强度：标准（Medium）</option>
                      <option value="high">推理强度：深度（High）</option>
                    </select>
                  </div>
                  <div className="text-[11px] text-indigo-800/80">
                    手写评分采用「一阶段忠实视觉转写 + 二阶段推理核分」；复杂计算、证明、代码、UML 及网络拓扑题自动启用高推理强度，识别失败时进入待批改状态不判 0 分。
                  </div>
                </div>
              </div>

              <label className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/70 p-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={routing.allowAutoFallback}
                  onChange={(e) => setRouting({ ...routing, allowAutoFallback: e.target.checked })}
                  className="mt-0.5 h-4 w-4 rounded border-amber-400"
                />
                <div>
                  <div className="font-bold text-amber-900">允许异常时自动降级到另一家服务商（默认关闭）</div>
                  <div className="text-[11px] text-amber-800/90 mt-0.5">
                    关闭时，如果当前老师调用失败会明确报错并由用户手动切换，绝不会静默把用户输入发给另一家服务商。
                  </div>
                </div>
              </label>

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={savingRouting}
                  onClick={() => void handleSaveRouting()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-5 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {savingRouting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  保存路由策略
                </button>
              </div>
            </div>
          )}

          {/* TAB 3: Legacy MinerU & Advanced Parameters */}
          {activeTab === 'advanced' && (
            <div className="space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 rounded-2xl border border-slate-200 bg-white p-4">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">全局默认温度 (Temperature)</label>
                  <input
                    type="number"
                    step="0.1"
                    min="0"
                    max="1.5"
                    value={form.temperature}
                    onChange={(e) => setForm({ ...form, temperature: Number(e.target.value) })}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">默认最大输出 Tokens</label>
                  <input
                    type="number"
                    step="512"
                    min="1024"
                    max="16384"
                    value={form.maxTokens}
                    onChange={(e) => setForm({ ...form, maxTokens: Number(e.target.value) })}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">独立复核模型（留空复用默认）</label>
                  <input
                    type="text"
                    value={form.verifierModelName || ''}
                    onChange={(e) => setForm({ ...form, verifierModelName: e.target.value })}
                    placeholder="例如 deepseek-reasoner"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">外部题库查题 API（可选）</label>
                  <input
                    type="text"
                    value={form.externalTikuUrl || ''}
                    onChange={(e) => setForm({ ...form, externalTikuUrl: e.target.value })}
                    placeholder="http://.../adapter-service/search"
                    className="w-full rounded-xl border border-slate-300 px-3 py-2"
                  />
                </div>
              </div>

              <div className="rounded-2xl border border-indigo-200 bg-indigo-50/50 p-4 space-y-3">
                <div className="font-bold text-indigo-900">MinerU 云端高精度 PDF 解析</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block font-medium text-slate-700 mb-1">MinerU API Token（留空保留现有）</label>
                    <input
                      type="password"
                      value={form.mineruToken || ''}
                      onChange={(e) => setForm({ ...form, mineruToken: e.target.value })}
                      placeholder="粘贴 mineru.net API Token"
                      className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">解析模式</label>
                    <select
                      value={form.mineruModelVersion || 'vlm'}
                      onChange={(e) =>
                        setForm({ ...form, mineruModelVersion: e.target.value as 'vlm' | 'pipeline' })
                      }
                      className="w-full rounded-xl border border-slate-300 bg-white px-2.5 py-2"
                    >
                      <option value="vlm">VLM 多模态</option>
                      <option value="pipeline">Pipeline 极速</option>
                    </select>
                  </div>
                </div>
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={savingAdvanced}
                  onClick={() => void handleSaveAdvanced()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-5 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {savingAdvanced && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  保存高级配置
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end border-t border-slate-100 bg-slate-50/70 px-5 py-3 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-slate-300 bg-white px-4 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  );
};
