import React, { useEffect, useState } from 'react';
import { X, Sparkles, CheckCircle2, AlertCircle, Loader2, Eye, EyeOff, RefreshCw } from 'lucide-react';
import { api } from '../lib/api';
import type { AISettings } from '../types';
import { RichContent } from './RichContent';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  onSaved: (settings: AISettings) => void;
}

const PRESETS = [
  {
    name: 'DeepSeek (推荐)',
    apiBaseUrl: 'https://api.deepseek.com/v1',
    modelName: 'deepseek-chat',
    hint: '性价比高，理工公式推导与出题表现极佳',
  },
  {
    name: '通义千问 DashScope',
    apiBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelName: 'qwen-plus',
    hint: '阿里云百炼 OpenAI 兼容接口',
  },
  {
    name: '硅基流动 SiliconFlow',
    apiBaseUrl: 'https://api.siliconflow.cn/v1',
    modelName: 'deepseek-ai/DeepSeek-V3',
    hint: '国内直连聚合多种开源大模型',
  },
  {
    name: 'OpenAI 官方',
    apiBaseUrl: 'https://api.openai.com/v1',
    modelName: 'gpt-4o-mini',
    hint: '也可改成你的中转站 Base URL',
  },
  {
    name: '本地 Ollama',
    apiBaseUrl: 'http://127.0.0.1:11434/v1',
    modelName: 'qwen2.5:14b',
    hint: '完全本地离线运行，API Key 可留空',
  },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({ open, onClose, onSaved }) => {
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
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelsMsg, setModelsMsg] = useState('');
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string; latencyMs?: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    setTestResult(null);
    setModelsMsg('');
    api.get<AISettings>('/api/settings').then((s) => setForm(s)).catch(() => {});
  }, [open]);

  const handleFetchModels = async () => {
    setFetchingModels(true);
    setModelsMsg('');
    try {
      const res = await api.post<{ ok: boolean; models: string[] }>('/api/settings/models', {
        apiBaseUrl: form.apiBaseUrl,
        apiKey: form.apiKey,
      });
      setAvailableModels(res.models);
      setModelsMsg(res.models.length > 0 ? `已拉取 ${res.models.length} 个可用模型，点击下方标签即可填入` : '接口返回模型列表为空');
    } catch (err) {
      setModelsMsg(`拉取失败：${(err as Error).message}`);
    } finally {
      setFetchingModels(false);
    }
  };

  if (!open) return null;

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await api.put<{ ok: boolean; settings: AISettings }>('/api/settings', form);
      onSaved(res.settings);
      onClose();
    } catch (err) {
      setTestResult({ ok: false, text: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.post<{ ok: boolean; latencyMs: number; reply: string }>('/api/settings/test', form);
      setTestResult({ ok: true, text: res.reply, latencyMs: res.latencyMs });
    } catch (err) {
      setTestResult({ ok: false, text: (err as Error).message });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4">
      <div className="w-full max-w-2xl rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
        <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4 bg-slate-50/70">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-600 text-white">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900">AI 模型接口配置（OpenAI 兼容格式）</h2>
              <p className="text-xs text-slate-500">所有配置仅保存在你本机 SQLite 数据库中，不会上传到第三方服务器</p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="p-6 space-y-5 max-h-[78vh] overflow-y-auto">
          <div>
            <div className="text-xs font-semibold text-slate-500 mb-2">一键填入常用服务商预设：</div>
            <div className="flex flex-wrap gap-2">
              {PRESETS.map((p) => (
                <button
                  key={p.name}
                  type="button"
                  onClick={() =>
                    setForm((prev) => ({
                      ...prev,
                      apiBaseUrl: p.apiBaseUrl,
                      modelName: p.modelName,
                    }))
                  }
                  className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 transition"
                  title={p.hint}
                >
                  {p.name}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">API Base URL</label>
              <input
                type="text"
                value={form.apiBaseUrl}
                onChange={(e) => setForm({ ...form, apiBaseUrl: e.target.value })}
                placeholder="https://api.deepseek.com/v1"
                className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">API Key</label>
              <div className="relative">
                <input
                  type={showKey ? 'text' : 'password'}
                  value={form.apiKey}
                  onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                  placeholder="sk-..."
                  className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 pr-10 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                >
                  {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="sm:col-span-1">
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-sm font-medium text-slate-700">模型名称 (Model)</label>
                  <button
                    type="button"
                    onClick={handleFetchModels}
                    disabled={fetchingModels}
                    className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
                  >
                    {fetchingModels ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                    拉取模型
                  </button>
                </div>
                <input
                  type="text"
                  value={form.modelName}
                  onChange={(e) => setForm({ ...form, modelName: e.target.value })}
                  placeholder="deepseek-chat"
                  className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">
                  温度 (Temperature)
                </label>
                <input
                  type="number"
                  step="0.1"
                  min="0"
                  max="1.5"
                  value={form.temperature}
                  onChange={(e) => setForm({ ...form, temperature: Number(e.target.value) })}
                  className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
                />
                <p className="mt-1 text-[11px] text-slate-400">越低越严谨、越高越发散；理工科推荐 0.3~0.4</p>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">最大输出 Tokens</label>
                <input
                  type="number"
                  step="512"
                  min="1024"
                  max="16384"
                  value={form.maxTokens}
                  onChange={(e) => setForm({ ...form, maxTokens: Number(e.target.value) })}
                  className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
                />
                <p className="mt-1 text-[11px] text-slate-400">单次回答长度上限，长精讲推荐 4096~8192</p>
              </div>
            </div>

            {(modelsMsg || availableModels.length > 0) && (
              <div className="rounded-xl border border-indigo-100 bg-indigo-50/40 p-3 space-y-2">
                {modelsMsg && <div className="text-xs font-medium text-indigo-800">{modelsMsg}</div>}
                {availableModels.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto">
                    {availableModels.map((m) => (
                      <div
                        key={m}
                        className="inline-flex items-center rounded-lg border border-slate-200 bg-white overflow-hidden text-xs"
                      >
                        <button
                          type="button"
                          onClick={() => setForm((prev) => ({ ...prev, modelName: m }))}
                          className={`px-2.5 py-1 font-medium hover:bg-indigo-50 ${
                            form.modelName === m ? 'bg-indigo-600 text-white hover:bg-indigo-700' : 'text-slate-700'
                          }`}
                          title="设为主模型"
                        >
                          {m}
                        </button>
                        <button
                          type="button"
                          onClick={() => setForm((prev) => ({ ...prev, verifierModelName: m }))}
                          className={`border-l border-slate-200 px-1.5 py-1 text-[10px] hover:bg-emerald-50 ${
                            form.verifierModelName === m ? 'bg-emerald-600 text-white' : 'text-slate-400'
                          }`}
                          title="设为独立复核模型"
                        >
                          复核
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-3">
              <div className="text-xs font-bold text-slate-700">进阶：答案防幻觉核验与外部题库（可选）</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">
                    独立复核模型（留空则复用主模型）
                  </label>
                  <input
                    type="text"
                    value={form.verifierModelName || ''}
                    onChange={(e) => setForm({ ...form, verifierModelName: e.target.value })}
                    placeholder="例如：deepseek-reasoner / qwq-plus"
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">
                    外部题库查题 API（兼容 tikuAdapter）
                  </label>
                  <input
                    type="text"
                    value={form.externalTikuUrl || ''}
                    onChange={(e) => setForm({ ...form, externalTikuUrl: e.target.value })}
                    placeholder="http://.../adapter-service/search"
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs"
                  />
                </div>
              </div>
              {form.externalTikuUrl && (
                <div>
                  <label className="block text-xs font-medium text-slate-600 mb-1">外部题库 Token（可选）</label>
                  <input
                    type="password"
                    value={form.externalTikuToken || ''}
                    onChange={(e) => setForm({ ...form, externalTikuToken: e.target.value })}
                    placeholder="Bearer Token（如接口不需要可留空）"
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs"
                  />
                </div>
              )}
            </div>

            <div className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-bold text-indigo-900">
                  MinerU 云端高精度 PDF 解析（强烈推荐用于扫描版厚教材）
                </div>
                <a
                  href="https://mineru.net"
                  target="_blank"
                  rel="noreferrer"
                  className="text-[11px] font-semibold text-indigo-600 hover:underline shrink-0"
                >
                  去 mineru.net 免费领 Token →
                </a>
              </div>
              <p className="text-[11px] text-indigo-800/80 leading-relaxed">
                填入免费 Token 后，扫描版 PDF（哪怕 500 页厚书也会自动按 180 页切段并行提交）将直接走 MinerU 云端 GPU 解析为带 LaTeX 公式和表格的 Markdown，速度快、极准确且完全不占你的阿里云服务器 CPU。留空则回退到本地慢速 OCR。
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-slate-700 mb-1">MinerU API Token</label>
                  <input
                    type="password"
                    value={form.mineruToken || ''}
                    onChange={(e) => setForm({ ...form, mineruToken: e.target.value })}
                    placeholder="粘贴在 mineru.net 申请的 API Token"
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">解析模式</label>
                  <select
                    value={form.mineruModelVersion || 'vlm'}
                    onChange={(e) =>
                      setForm({ ...form, mineruModelVersion: e.target.value as 'vlm' | 'pipeline' })
                    }
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs"
                  >
                    <option value="vlm">VLM 多模态（公式/表格最准）</option>
                    <option value="pipeline">Pipeline（极速无幻觉）</option>
                  </select>
                </div>
              </div>
            </div>
          </div>

          {testResult && (
            <div
              className={`rounded-xl border p-3.5 text-sm ${
                testResult.ok
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                  : 'border-rose-200 bg-rose-50 text-rose-800'
              }`}
            >
              <div className="flex items-center gap-2 font-semibold mb-1">
                {testResult.ok ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                    <span>连接测试成功（耗时 {testResult.latencyMs} ms）</span>
                  </>
                ) : (
                  <>
                    <AlertCircle className="h-4 w-4 text-rose-600" />
                    <span>连接测试失败</span>
                  </>
                )}
              </div>
              <RichContent content={testResult.text} className="text-xs" />
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-slate-100 bg-slate-50/70 px-6 py-4">
          <button
            type="button"
            onClick={handleTest}
            disabled={testing}
            className="inline-flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {testing && <Loader2 className="h-4 w-4 animate-spin" />}
            测试连接
          </button>
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-200/60"
            >
              取消
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              保存配置
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
