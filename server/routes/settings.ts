import { Router } from 'express';
import { getAISettings, setSetting, withDbRetry } from '../db.ts';
import { requireAdmin, requireAdminStepUp } from '../shared/authContext.ts';
import { getClientIp, getClientUserAgent, logSecurityAudit } from '../services/securityAudit.ts';
import {
  getAdapterForType,
  getAiRoutingConfig,
  getProviderRowById,
  listAdminProviderConfigs,
  listAuthorizedTeachersForUser,
  maskApiKey,
  runProviderDiagnostic,
  updateAdminProviderConfig,
  updateAiRoutingConfig,
} from '../infrastructure/ai/index.ts';

const router = Router();

router.get('/', (req, res) => {
  const settings = getAISettings();
  const isAdmin = req.user?.role === 'admin';
  const teachers = req.user ? listAuthorizedTeachersForUser(req.user) : [];
  const anyReady = teachers.some((t) => t.ready);

  if (!isAdmin) {
    // Non-admin users NEVER receive API keys, tokens, or arbitrary provider URLs
    res.json({
      apiBaseUrl: anyReady || settings.apiBaseUrl ? '已由管理员统一配置' : '',
      apiKey: '',
      apiKeyMasked: '',
      modelName: settings.modelName,
      verifierModelName: settings.verifierModelName,
      externalTikuUrl: settings.externalTikuUrl ? 'configured' : '',
      externalTikuToken: '',
      mineruToken: '',
      mineruModelVersion: settings.mineruModelVersion,
      temperature: settings.temperature,
      maxTokens: settings.maxTokens,
      hasApiKey: anyReady || Boolean(settings.apiKey || /localhost|127\.0\.0\.1/.test(settings.apiBaseUrl)),
      isAdmin: false,
      teachers,
    });
    return;
  }

  // Admin view: strictly write-only masked secrets (never echo plaintext API keys back to frontend!)
  res.json({
    apiBaseUrl: settings.apiBaseUrl,
    apiKey: '',
    apiKeyMasked: maskApiKey(settings.apiKey),
    modelName: settings.modelName,
    verifierModelName: settings.verifierModelName,
    externalTikuUrl: settings.externalTikuUrl,
    externalTikuToken: '',
    externalTikuTokenMasked: maskApiKey(settings.externalTikuToken),
    hasExternalTikuToken: Boolean(settings.externalTikuToken),
    mineruToken: '',
    mineruTokenMasked: maskApiKey(settings.mineruToken),
    hasMineruToken: Boolean(settings.mineruToken),
    mineruModelVersion: settings.mineruModelVersion,
    temperature: settings.temperature,
    maxTokens: settings.maxTokens,
    hasApiKey: anyReady || Boolean(settings.apiKey),
    isAdmin: true,
    providers: listAdminProviderConfigs(),
    routing: getAiRoutingConfig(),
    teachers,
  });
});

router.put('/', requireAdmin, requireAdminStepUp, (req, res) => {
  const {
    apiBaseUrl,
    apiKey,
    clearApiKey,
    modelName,
    verifierModelName,
    externalTikuUrl,
    externalTikuToken,
    clearExternalTikuToken,
    mineruToken,
    clearMineruToken,
    mineruModelVersion,
    temperature,
    maxTokens,
  } = (req.body || {}) as Record<string, unknown>;

  withDbRetry(() => {
    if (typeof apiBaseUrl === 'string' && apiBaseUrl.trim()) setSetting('apiBaseUrl', apiBaseUrl.trim());
    if (clearApiKey === true) setSetting('apiKey', '');
    else if (typeof apiKey === 'string' && apiKey.trim()) setSetting('apiKey', apiKey.trim());
    if (typeof modelName === 'string' && modelName.trim()) setSetting('modelName', modelName.trim());
    if (typeof verifierModelName === 'string') setSetting('verifierModelName', verifierModelName.trim());
    if (typeof externalTikuUrl === 'string') setSetting('externalTikuUrl', externalTikuUrl.trim());
    if (clearExternalTikuToken === true) setSetting('externalTikuToken', '');
    else if (typeof externalTikuToken === 'string' && externalTikuToken.trim()) setSetting('externalTikuToken', externalTikuToken.trim());
    if (clearMineruToken === true) setSetting('mineruToken', '');
    else if (typeof mineruToken === 'string' && mineruToken.trim()) setSetting('mineruToken', mineruToken.trim());
    if (mineruModelVersion === 'vlm' || mineruModelVersion === 'pipeline') {
      setSetting('mineruModelVersion', mineruModelVersion);
    }
    if (temperature !== undefined) setSetting('temperature', String(Number(temperature) || 0.4));
    if (maxTokens !== undefined) setSetting('maxTokens', String(Number(maxTokens) || 4096));
  });

  // Also synchronize deepseek provider row
  updateAdminProviderConfig('deepseek', {
    apiBaseUrl: typeof apiBaseUrl === 'string' && apiBaseUrl.trim() ? apiBaseUrl.trim() : undefined,
    apiKey: typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : undefined,
    clearApiKey: clearApiKey === true,
    defaultModel: typeof modelName === 'string' && modelName.trim() ? modelName.trim() : undefined,
  });

  const next = getAISettings();
  logSecurityAudit({
    eventType: 'settings.ai.updated',
    actorUserId: req.user?.id || null,
    actorUsername: req.user?.username || '',
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: {
      scope: 'global_settings',
      apiKeyUpdated: Boolean(clearApiKey === true || (typeof apiKey === 'string' && apiKey.trim())),
      modelName: next.modelName,
    },
  });
  res.json({
    ok: true,
    settings: {
      ...next,
      apiKey: '',
      apiKeyMasked: maskApiKey(next.apiKey),
      externalTikuToken: '',
      mineruToken: '',
      hasApiKey: Boolean(next.apiKey || listAdminProviderConfigs().some((p) => p.enabled && p.hasApiKey)),
      isAdmin: true,
      providers: listAdminProviderConfigs(),
      routing: getAiRoutingConfig(),
    },
  });
});

// ===== MULTI-PROVIDER ADMIN MANAGEMENT (DeepSeek + Google Gemini) =====

router.get('/providers', requireAdmin, (_req, res) => {
  res.json({
    providers: listAdminProviderConfigs(),
    routing: getAiRoutingConfig(),
  });
});

router.put('/providers/:providerId', requireAdmin, requireAdminStepUp, (req, res, next) => {
  try {
    const providerId = String(req.params.providerId);
    const body = (req.body || {}) as Record<string, unknown>;
    const updated = updateAdminProviderConfig(providerId, {
      name: typeof body.name === 'string' ? body.name : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      apiBaseUrl: typeof body.apiBaseUrl === 'string' ? body.apiBaseUrl : undefined,
      apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
      clearApiKey: body.clearApiKey === true,
      gatewayToken: typeof body.gatewayToken === 'string' ? body.gatewayToken : undefined,
      clearGatewayToken: body.clearGatewayToken === true,
      defaultModel: typeof body.defaultModel === 'string' ? body.defaultModel : undefined,
      availableModels: Array.isArray(body.availableModels) ? (body.availableModels as string[]) : undefined,
      studentAllowedModels: Array.isArray(body.studentAllowedModels) ? (body.studentAllowedModels as string[]) : undefined,
      supportsVision: typeof body.supportsVision === 'boolean' ? body.supportsVision : undefined,
      supportsTools: typeof body.supportsTools === 'boolean' ? body.supportsTools : undefined,
      notes: typeof body.notes === 'string' ? body.notes : undefined,
    });
    logSecurityAudit({
      eventType: 'settings.ai.updated',
      actorUserId: req.user?.id || null,
      actorUsername: req.user?.username || '',
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'success',
      detail: {
        scope: 'provider_config',
        providerId,
        enabled: updated.enabled,
        apiKeyUpdated: Boolean(body.clearApiKey === true || (typeof body.apiKey === 'string' && body.apiKey.trim())),
        gatewayTokenUpdated: Boolean(
          body.clearGatewayToken === true || (typeof body.gatewayToken === 'string' && body.gatewayToken.trim())
        ),
        defaultModel: updated.defaultModel,
      },
    });
    res.json({
      ok: true,
      provider: updated,
      providers: listAdminProviderConfigs(),
      routing: getAiRoutingConfig(),
    });
  } catch (err) {
    next(err);
  }
});

router.put('/routing', requireAdmin, requireAdminStepUp, (req, res) => {
  const routing = updateAiRoutingConfig((req.body || {}) as Record<string, unknown>);
  logSecurityAudit({
    eventType: 'settings.ai.updated',
    actorUserId: req.user?.id || null,
    actorUsername: req.user?.username || '',
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { scope: 'routing_config', defaultTextProvider: routing.defaultTextProvider },
  });
  res.json({ ok: true, routing });
});

router.post('/providers/:providerId/models', requireAdmin, async (req, res) => {
  try {
    const providerId = String(req.params.providerId);
    const row = getProviderRowById(providerId);
    if (!row) {
      res.status(404).json({ error: `未知服务商: ${providerId}` });
      return;
    }
    const body = (req.body || {}) as Partial<{
      apiBaseUrl: string;
      apiKey: string;
      gatewayToken: string;
      saveToConfig: boolean;
    }>;
    const baseUrl = (body.apiBaseUrl?.trim() || row.api_base_url).trim();
    const apiKey = (body.apiKey?.trim() || row.api_key).trim();
    const gatewayToken = (body.gatewayToken?.trim() || row.gateway_token || '').trim();
    const adapter = getAdapterForType(row.provider_type);
    const models = await adapter.listModels(baseUrl, apiKey, gatewayToken);

    if (body.saveToConfig !== false && models.length > 0) {
      updateAdminProviderConfig(providerId, { availableModels: models });
    }
    res.json({ ok: true, providerId, models, count: models.length });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

router.post('/providers/:providerId/test', requireAdmin, async (req, res) => {
  try {
    const providerId = String(req.params.providerId);
    const body = (req.body || {}) as Partial<{
      testType: 'connection' | 'vision' | 'tools';
      mode: 'connection' | 'vision' | 'tools';
      apiBaseUrl: string;
      apiKey: string;
      gatewayToken: string;
      modelName: string;
    }>;
    const rawType = body.testType || body.mode;
    const testType = rawType === 'vision' || rawType === 'tools' ? rawType : 'connection';
    const result = await runProviderDiagnostic({
      providerId,
      testType,
      overrideApiBaseUrl: body.apiBaseUrl,
      overrideApiKey: body.apiKey,
      overrideGatewayToken: body.gatewayToken,
      overrideModelName: body.modelName,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ ok: false, error: (err as Error).message });
  }
});

// Legacy model fetch & test endpoints (preserved for backwards compatibility, mapped to deepseek provider)
router.post('/models', requireAdmin, async (req, res) => {
  try {
    const row = getProviderRowById('deepseek');
    const body = (req.body || {}) as Partial<{ apiBaseUrl: string; apiKey: string }>;
    const baseUrl = (body.apiBaseUrl?.trim() || row?.api_base_url || '').trim();
    const apiKey = (body.apiKey?.trim() || row?.api_key || '').trim();
    if (!baseUrl) {
      res.status(400).json({ error: '请先填写 API Base URL' });
      return;
    }
    const adapter = getAdapterForType('openai_compatible');
    const models = await adapter.listModels(baseUrl, apiKey);
    res.json({ ok: true, models });
  } catch (err) {
    res.status(400).json({ error: `拉取模型失败: ${(err as Error).message}` });
  }
});

router.post('/test', requireAdmin, async (req, res) => {
  try {
    const body = (req.body || {}) as Partial<{ apiBaseUrl: string; apiKey: string; modelName: string; providerId: string }>;
    const result = await runProviderDiagnostic({
      providerId: body.providerId || 'deepseek',
      testType: 'connection',
      overrideApiBaseUrl: body.apiBaseUrl,
      overrideApiKey: body.apiKey,
      overrideModelName: body.modelName,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ ok: false, error: (err as Error).message });
  }
});

export default router;
