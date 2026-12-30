import { Router } from 'express';
import { getAISettings, setSetting, withDbRetry } from '../db.ts';
import { streamChatCompletion } from '../services/llm.ts';
import { requireAdmin } from '../shared/authContext.ts';

const router = Router();

router.get('/', (req, res) => {
  const settings = getAISettings();
  const isAdmin = req.user?.role === 'admin';
  if (!isAdmin) {
    // Non-admin users only see AI readiness & model name — NEVER secrets or keys!
    res.json({
      apiBaseUrl: settings.apiBaseUrl ? '已由管理员统一配置' : '',
      apiKey: '',
      modelName: settings.modelName,
      verifierModelName: settings.verifierModelName,
      externalTikuUrl: settings.externalTikuUrl ? 'configured' : '',
      externalTikuToken: '',
      mineruToken: '',
      mineruModelVersion: settings.mineruModelVersion,
      temperature: settings.temperature,
      maxTokens: settings.maxTokens,
      hasApiKey: Boolean(settings.apiKey || /localhost|127\.0\.0\.1/.test(settings.apiBaseUrl)),
      isAdmin: false,
    });
    return;
  }

  res.json({
    ...settings,
    hasApiKey: Boolean(settings.apiKey),
    isAdmin: true,
  });
});

router.put('/', requireAdmin, (req, res) => {
  const {
    apiBaseUrl,
    apiKey,
    modelName,
    verifierModelName,
    externalTikuUrl,
    externalTikuToken,
    mineruToken,
    mineruModelVersion,
    temperature,
    maxTokens,
  } = req.body as Record<string, unknown>;

  withDbRetry(() => {
    if (typeof apiBaseUrl === 'string') setSetting('apiBaseUrl', apiBaseUrl.trim());
    if (typeof apiKey === 'string') setSetting('apiKey', apiKey.trim());
    if (typeof modelName === 'string') setSetting('modelName', modelName.trim());
    if (typeof verifierModelName === 'string') setSetting('verifierModelName', verifierModelName.trim());
    if (typeof externalTikuUrl === 'string') setSetting('externalTikuUrl', externalTikuUrl.trim());
    if (typeof externalTikuToken === 'string') setSetting('externalTikuToken', externalTikuToken.trim());
    if (typeof mineruToken === 'string') setSetting('mineruToken', mineruToken.trim());
    if (mineruModelVersion === 'vlm' || mineruModelVersion === 'pipeline') {
      setSetting('mineruModelVersion', mineruModelVersion);
    }
    if (temperature !== undefined) setSetting('temperature', String(Number(temperature) || 0.4));
    if (maxTokens !== undefined) setSetting('maxTokens', String(Number(maxTokens) || 4096));
  });

  res.json({ ok: true, settings: getAISettings() });
});

router.post('/models', requireAdmin, async (req, res) => {
  try {
    const base = getAISettings();
    const body = (req.body || {}) as Partial<{ apiBaseUrl: string; apiKey: string }>;
    const rawUrl = (body.apiBaseUrl ?? base.apiBaseUrl).trim().replace(/\/+$/, '');
    const apiKey = (body.apiKey ?? base.apiKey).trim();
    if (!rawUrl) {
      res.status(400).json({ error: '请先填写 API Base URL' });
      return;
    }

    const modelsUrl = rawUrl.endsWith('/chat/completions')
      ? rawUrl.replace(/\/chat\/completions$/, '/models')
      : `${rawUrl}/models`;

    const resp = await fetch(modelsUrl, {
      method: 'GET',
      headers: {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(15000),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      res.status(400).json({ error: `拉取模型列表失败 (${resp.status}): ${errText.slice(0, 300)}` });
      return;
    }

    const json = (await resp.json()) as { data?: Array<{ id?: string }>; models?: Array<{ id?: string; name?: string }> };
    const list = Array.isArray(json.data)
      ? json.data.map((m) => m.id).filter((id): id is string => Boolean(id))
      : Array.isArray(json.models)
        ? json.models.map((m) => m.id || m.name).filter((id): id is string => Boolean(id))
        : [];

    const uniqueSorted = Array.from(new Set(list)).sort();
    res.json({ ok: true, models: uniqueSorted });
  } catch (err) {
    res.status(400).json({ error: `拉取模型失败: ${(err as Error).message}` });
  }
});

router.post('/test', requireAdmin, async (req, res) => {
  try {
    const body = req.body as Partial<{ apiBaseUrl: string; apiKey: string; modelName: string }>;
    const start = Date.now();
    const reply = await streamChatCompletion(
      [{ role: 'user', content: '请简短回复“连接成功”，并附上 $1+1=2$ 测试公式渲染。' }],
      () => {},
      {
        maxTokens: 128,
        temperature: 0,
        timeoutMs: 60000,
        overrideSettings: {
          apiBaseUrl: body.apiBaseUrl,
          apiKey: body.apiKey,
          modelName: body.modelName,
        },
        usageContext: { feature: 'connection_test', skipQuotaCheck: true },
      }
    );
    res.json({
      ok: true,
      latencyMs: Date.now() - start,
      reply,
    });
  } catch (err) {
    res.status(400).json({
      ok: false,
      error: (err as Error).message,
    });
  }
});

export default router;
