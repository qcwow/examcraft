import type {
  AdminAiProviderConfig,
  AiProviderId,
  AiProviderType,
  AiRoutingConfig,
  AuthUser,
  PublicAiTeacherInfo,
} from '../../../shared/contracts/index.ts';
import { db, getAISettings, getSetting, nowIso, safeJsonParse, setSetting, withDbRetry } from '../../db.ts';
import { HttpError } from '../../services/permissions.ts';
import type { ResolvedProviderRuntime } from './providers/types.ts';

export function maskApiKey(key: string): string {
  const k = (key || '').trim();
  if (!k) return '';
  if (k.length <= 8) return `${k.slice(0, 2)}••••`;
  return `${k.slice(0, 4)}••••${k.slice(-4)}`;
}

interface ProviderDbRow {
  id: string;
  name: string;
  provider_type: AiProviderType;
  enabled: number;
  api_base_url: string;
  api_key: string;
  gateway_token?: string;
  default_model: string;
  available_models_json: string;
  student_allowed_models_json: string;
  supports_vision: number;
  supports_tools: number;
  notes: string;
  updated_at: string;
}

function getAllProviderRows(): ProviderDbRow[] {
  const rows = db
    .prepare("SELECT * FROM ai_providers ORDER BY CASE id WHEN 'deepseek' THEN 0 WHEN 'gemini' THEN 1 ELSE 2 END, id ASC")
    .all() as unknown as ProviderDbRow[];

  // Keep deepseek provider synchronized with legacy settings table if legacy settings were updated directly (e.g. regression tests)
  const legacy = getAISettings();
  return rows.map((r) => {
    if (r.id === 'deepseek') {
      const legacyUrl = legacy.apiBaseUrl.trim();
      const legacyKey = legacy.apiKey.trim();
      const legacyModel = legacy.modelName.trim();
      return {
        ...r,
        api_base_url: legacyUrl || r.api_base_url,
        api_key: legacyKey || r.api_key,
        default_model: legacyModel || r.default_model,
      };
    }
    return r;
  });
}

export function getProviderRowById(providerId: string): ProviderDbRow | undefined {
  return getAllProviderRows().find((r) => r.id === providerId);
}

export function isProviderReady(row: ProviderDbRow): boolean {
  if (!row.enabled) return false;
  if (!row.default_model?.trim()) return false;
  if (row.provider_type === 'gemini') {
    return Boolean(row.api_key?.trim());
  }
  if (!row.api_base_url?.trim()) return false;
  const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(row.api_base_url);
  return Boolean(row.api_key?.trim() || isLocal);
}

export function listAdminProviderConfigs(): AdminAiProviderConfig[] {
  return getAllProviderRows().map((r) => ({
    id: r.id,
    name: r.name,
    providerType: r.provider_type,
    enabled: Boolean(r.enabled),
    apiBaseUrl: r.api_base_url,
    hasApiKey: Boolean(r.api_key?.trim()),
    apiKeyMasked: maskApiKey(r.api_key),
    hasGatewayToken: Boolean(r.gateway_token?.trim()),
    gatewayTokenMasked: maskApiKey(r.gateway_token || ''),
    defaultModel: r.default_model,
    availableModels: safeJsonParse<string[]>(r.available_models_json, []),
    studentAllowedModels: safeJsonParse<string[]>(r.student_allowed_models_json, []),
    supportsVision: Boolean(r.supports_vision),
    supportsTools: Boolean(r.supports_tools),
    notes: r.notes || '',
    updatedAt: r.updated_at,
  }));
}

export function getAiRoutingConfig(): AiRoutingConfig {
  const ds = getProviderRowById('deepseek');
  const gm = getProviderRowById('gemini');
  const geminiReady = Boolean(gm && isProviderReady(gm));
  const defaultTeacher = getSetting('defaultTeacherProvider', 'deepseek') || 'deepseek';
  const rawThinkingMode = getSetting('handwritingThinkingMode', 'auto');
  const handwritingThinkingMode: 'auto' | 'medium' | 'high' =
    rawThinkingMode === 'medium' || rawThinkingMode === 'high' ? rawThinkingMode : 'auto';
  return {
    defaultTeacherProvider: defaultTeacher,
    defaultTextProvider: getSetting('defaultTextProvider', defaultTeacher) || 'deepseek',
    defaultTextModel: getSetting('defaultTextModel', ds?.default_model || 'deepseek-chat'),
    defaultVisionProvider: getSetting('defaultVisionProvider', geminiReady ? 'gemini' : 'deepseek'),
    defaultVisionModel: getSetting('defaultVisionModel', gm?.default_model || 'gemini-2.5-flash'),
    defaultGradingProvider: getSetting('defaultGradingProvider', defaultTeacher) || 'deepseek',
    defaultGradingModel: getSetting('defaultGradingModel', ds?.default_model || 'deepseek-chat'),
    defaultHandwritingGradeProvider: getSetting(
      'defaultHandwritingGradeProvider',
      geminiReady ? 'gemini' : getSetting('defaultVisionProvider', 'gemini') || 'gemini'
    ),
    defaultHandwritingGradeModel: getSetting(
      'defaultHandwritingGradeModel',
      geminiReady ? gm?.default_model || '' : getSetting('defaultVisionModel', '')
    ),
    handwritingThinkingMode,
    defaultGenerateProvider: getSetting('defaultGenerateProvider', defaultTeacher) || 'deepseek',
    defaultGenerateModel: getSetting('defaultGenerateModel', ds?.default_model || 'deepseek-chat'),
    allowAutoFallback: getSetting('allowAutoFallback', '0') === '1',
  };
}

export function updateAiRoutingConfig(patch: Partial<AiRoutingConfig>): AiRoutingConfig {
  withDbRetry(() => {
    if (typeof patch.defaultTeacherProvider === 'string' && patch.defaultTeacherProvider.trim()) {
      setSetting('defaultTeacherProvider', patch.defaultTeacherProvider.trim());
    }
    if (typeof patch.defaultTextProvider === 'string') setSetting('defaultTextProvider', patch.defaultTextProvider.trim());
    if (typeof patch.defaultTextModel === 'string') setSetting('defaultTextModel', patch.defaultTextModel.trim());
    if (typeof patch.defaultVisionProvider === 'string') setSetting('defaultVisionProvider', patch.defaultVisionProvider.trim());
    if (typeof patch.defaultVisionModel === 'string') setSetting('defaultVisionModel', patch.defaultVisionModel.trim());
    if (typeof patch.defaultGradingProvider === 'string') setSetting('defaultGradingProvider', patch.defaultGradingProvider.trim());
    if (typeof patch.defaultGradingModel === 'string') setSetting('defaultGradingModel', patch.defaultGradingModel.trim());
    if (typeof patch.defaultHandwritingGradeProvider === 'string') {
      setSetting('defaultHandwritingGradeProvider', patch.defaultHandwritingGradeProvider.trim());
    }
    if (typeof patch.defaultHandwritingGradeModel === 'string') {
      setSetting('defaultHandwritingGradeModel', patch.defaultHandwritingGradeModel.trim());
    }
    if (patch.handwritingThinkingMode === 'auto' || patch.handwritingThinkingMode === 'medium' || patch.handwritingThinkingMode === 'high') {
      setSetting('handwritingThinkingMode', patch.handwritingThinkingMode);
    }
    if (typeof patch.defaultGenerateProvider === 'string') setSetting('defaultGenerateProvider', patch.defaultGenerateProvider.trim());
    if (typeof patch.defaultGenerateModel === 'string') setSetting('defaultGenerateModel', patch.defaultGenerateModel.trim());
    if (typeof patch.allowAutoFallback === 'boolean') setSetting('allowAutoFallback', patch.allowAutoFallback ? '1' : '0');
  });
  return getAiRoutingConfig();
}

export type VerifiedVisionCapabilityStatus = 'verified' | 'unsupported' | 'error' | 'unknown';

export function getVerifiedVisionCapability(
  providerId: string,
  modelName: string
): { status: VerifiedVisionCapabilityStatus; detail: string; lastCheckedAt: string | null } {
  const pid = (providerId || '').trim();
  const model = (modelName || '').trim();
  if (!pid || !model) return { status: 'unknown', detail: '', lastCheckedAt: null };
  try {
    const row = db
      .prepare('SELECT status, detail, last_checked_at FROM ai_vision_capabilities WHERE provider_id = ? AND model_name = ?')
      .get(pid, model) as { status?: string; detail?: string; last_checked_at?: string } | undefined;
    if (!row?.status) return { status: 'unknown', detail: '', lastCheckedAt: null };
    const status =
      row.status === 'verified' || row.status === 'unsupported' || row.status === 'error'
        ? row.status
        : 'unknown';
    return {
      status,
      detail: String(row.detail || ''),
      lastCheckedAt: row.last_checked_at ? String(row.last_checked_at) : null,
    };
  } catch {
    return { status: 'unknown', detail: '', lastCheckedAt: null };
  }
}

export function recordVisionCapabilityResult(
  providerId: string,
  modelName: string,
  status: 'verified' | 'unsupported' | 'error',
  detail = ''
): void {
  const pid = (providerId || '').trim();
  const model = (modelName || '').trim();
  if (!pid || !model) return;
  try {
    withDbRetry(() => {
      db.prepare(`
        INSERT INTO ai_vision_capabilities (provider_id, model_name, status, detail, last_checked_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(provider_id, model_name) DO UPDATE SET
          status = excluded.status,
          detail = excluded.detail,
          last_checked_at = excluded.last_checked_at
      `).run(pid, model, status, String(detail || '').slice(0, 400), nowIso());
    });
  } catch {
    // non-fatal
  }
}

/**
 * Detects real upstream provider errors indicating the target model does NOT support image/vision input.
 */
export function isVisionUnsupportedError(errMessage: string): boolean {
  const msg = String(errMessage || '');
  return /unknown variant `image_url`|does not support image|image_url.*not supported|multimodal.*not supported|vision.*not supported|invalid.*image_url|expected.*string.*content|unsupported.*modality|cannot process image|image input.*unsupported/i.test(
    msg
  );
}

export function updateAdminProviderConfig(
  providerId: string,
  patch: {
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
): AdminAiProviderConfig {
  const existing = getProviderRowById(providerId);
  if (!existing) {
    throw new HttpError(404, `未知的 AI 服务商: ${providerId}`, 'PROVIDER_NOT_FOUND');
  }

  const nextName = typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim() : existing.name;
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
  const nextBaseUrl = typeof patch.apiBaseUrl === 'string' ? patch.apiBaseUrl.trim() : existing.api_base_url;

  // Write-only API key semantics: blank keeps existing key; explicit clearApiKey deletes it
  let nextApiKey = existing.api_key;
  if (patch.clearApiKey === true) {
    nextApiKey = '';
  } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
    nextApiKey = patch.apiKey.trim();
  }

  // Write-only optional Gateway Auth Token semantics (e.g. Cloudflare AI Gateway cf-aig-authorization)
  let nextGatewayToken = existing.gateway_token || '';
  if (patch.clearGatewayToken === true) {
    nextGatewayToken = '';
  } else if (typeof patch.gatewayToken === 'string' && patch.gatewayToken.trim()) {
    nextGatewayToken = patch.gatewayToken.trim().replace(/^Bearer\s+/i, '').trim();
  }

  const nextDefaultModel = typeof patch.defaultModel === 'string' && patch.defaultModel.trim()
    ? patch.defaultModel.trim()
    : existing.default_model;

  const existingAvail = safeJsonParse<string[]>(existing.available_models_json, []);
  const nextAvail = Array.isArray(patch.availableModels)
    ? Array.from(new Set(patch.availableModels.map((m) => String(m).trim()).filter(Boolean)))
    : Array.from(new Set([nextDefaultModel, ...existingAvail].filter(Boolean)));

  const existingStudent = safeJsonParse<string[]>(existing.student_allowed_models_json, []);
  const nextStudent = Array.isArray(patch.studentAllowedModels)
    ? Array.from(new Set(patch.studentAllowedModels.map((m) => String(m).trim()).filter(Boolean)))
    : existingStudent.length > 0
      ? existingStudent
      : nextAvail;

  const nextVision = patch.supportsVision !== undefined ? (patch.supportsVision ? 1 : 0) : existing.supports_vision;
  const nextTools = patch.supportsTools !== undefined ? (patch.supportsTools ? 1 : 0) : existing.supports_tools;
  const nextNotes = typeof patch.notes === 'string' ? patch.notes.trim() : existing.notes;
  const now = nowIso();

  withDbRetry(() => {
    db.prepare(`
      UPDATE ai_providers
      SET name = ?, enabled = ?, api_base_url = ?, api_key = ?, gateway_token = ?, default_model = ?,
          available_models_json = ?, student_allowed_models_json = ?, supports_vision = ?, supports_tools = ?, notes = ?, updated_at = ?
      WHERE id = ?
    `).run(
      nextName,
      nextEnabled,
      nextBaseUrl,
      nextApiKey,
      nextGatewayToken,
      nextDefaultModel,
      JSON.stringify(nextAvail),
      JSON.stringify(nextStudent),
      nextVision,
      nextTools,
      nextNotes,
      now,
      providerId
    );

    // Keep legacy settings keys synced when deepseek is updated for full backwards compatibility
    if (providerId === 'deepseek') {
      if (nextBaseUrl) setSetting('apiBaseUrl', nextBaseUrl);
      if (patch.clearApiKey === true) setSetting('apiKey', '');
      else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) setSetting('apiKey', nextApiKey);
      if (nextDefaultModel) setSetting('modelName', nextDefaultModel);
    }
  });

  return listAdminProviderConfigs().find((p) => p.id === providerId)!;
}

export interface UserTeacherPermissionRow {
  preferredProvider: string;
  preferredModel: string;
  allowDeepSeek: boolean;
  allowGemini: boolean;
  allowedModels: string[];
}

export function getUserTeacherPermissions(userId: string): UserTeacherPermissionRow {
  const row = db
    .prepare(
      'SELECT preferred_provider, preferred_model, allow_deepseek, allow_gemini, allowed_models_json FROM ai_user_quotas WHERE user_id = ?'
    )
    .get(userId) as
    | {
        preferred_provider?: string;
        preferred_model?: string;
        allow_deepseek?: number;
        allow_gemini?: number;
        allowed_models_json?: string;
      }
    | undefined;
  return {
    preferredProvider: String(row?.preferred_provider || ''),
    preferredModel: String(row?.preferred_model || ''),
    allowDeepSeek: row?.allow_deepseek === undefined ? true : Boolean(row.allow_deepseek),
    allowGemini: row?.allow_gemini === undefined ? true : Boolean(row.allow_gemini),
    allowedModels: safeJsonParse<string[]>(row?.allowed_models_json, []),
  };
}

export function saveUserTeacherPreference(user: AuthUser, providerId: string, modelName?: string): { providerId: string; modelName: string } {
  const teachers = listAuthorizedTeachersForUser(user);
  const teacher = teachers.find((t) => t.providerId === providerId && t.enabled);
  if (!teacher) {
    throw new HttpError(403, `当前账号无权选择服务商 "${providerId}" 或该服务商未启用`, 'PROVIDER_FORBIDDEN');
  }
  const cleanModel = (modelName || teacher.defaultModel).trim();
  if (user.role !== 'admin' && teacher.allowedModels.length > 0 && !teacher.allowedModels.includes(cleanModel)) {
    throw new HttpError(403, `模型 "${cleanModel}" 未向普通用户开放`, 'MODEL_FORBIDDEN');
  }

  const now = nowIso();
  withDbRetry(() => {
    db.prepare(`
      INSERT INTO ai_user_quotas (user_id, preferred_provider, preferred_model, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        preferred_provider = excluded.preferred_provider,
        preferred_model = excluded.preferred_model,
        updated_at = excluded.updated_at
    `).run(user.id, providerId, cleanModel, now);
  });
  return { providerId, modelName: cleanModel };
}

export function listAuthorizedTeachersForUser(user: AuthUser): PublicAiTeacherInfo[] {
  const perms = getUserTeacherPermissions(user.id);
  const rows = getAllProviderRows();
  const isAdmin = user.role === 'admin';

  return rows.map((r) => {
    const avail = safeJsonParse<string[]>(r.available_models_json, []);
    const studentModels = safeJsonParse<string[]>(r.student_allowed_models_json, []);
    const providerAllowed =
      isAdmin || (r.id === 'deepseek' ? perms.allowDeepSeek : r.id === 'gemini' ? perms.allowGemini : true);

    let allowedModels = isAdmin
      ? Array.from(new Set([r.default_model, ...avail].filter(Boolean)))
      : Array.from(new Set((studentModels.length > 0 ? studentModels : [r.default_model]).filter(Boolean)));

    if (!isAdmin && perms.allowedModels.length > 0) {
      const userFilter = new Set(perms.allowedModels);
      allowedModels = allowedModels.filter((m) => userFilter.has(m));
    }

    const ready = isProviderReady(r) && providerAllowed && allowedModels.length > 0;
    const statusNote = !r.enabled
      ? '管理员未启用'
      : !providerAllowed
        ? '当前账号未开通此老师权限'
        : !isProviderReady(r)
          ? '管理员尚未配置 API Key'
          : '服务就绪';

    return {
      providerId: r.id,
      displayName: r.name,
      providerType: r.provider_type,
      enabled: Boolean(r.enabled) && providerAllowed,
      ready,
      defaultModel: allowedModels.includes(r.default_model) ? r.default_model : allowedModels[0] || r.default_model,
      allowedModels,
      supportsVision: Boolean(r.supports_vision) || r.provider_type === 'gemini',
      supportsTools: Boolean(r.supports_tools),
      statusNote,
    };
  });
}

/**
 * Per-request immutable provider runtime resolver.
 * NEVER mutates global settings — supports 3+ concurrent users on completely different providers & models!
 */
export function resolveProviderRuntime(params: {
  user?: AuthUser | null;
  providerId?: AiProviderId;
  modelName?: string;
  purpose?: 'chat' | 'vision' | 'grading' | 'handwriting_grade' | 'generate';
  overrideRuntime?: Partial<ResolvedProviderRuntime>;
}): ResolvedProviderRuntime {
  const legacy = getAISettings();
  const routing = getAiRoutingConfig();

  // Admin test/override path (explicitly used only by admin /settings/test or legacy verifierModelName)
  if (params.overrideRuntime?.apiBaseUrl && params.overrideRuntime.providerType) {
    return {
      providerId: params.overrideRuntime.providerId || 'deepseek',
      displayName: params.overrideRuntime.displayName || '自定义测试',
      providerType: params.overrideRuntime.providerType,
      apiBaseUrl: params.overrideRuntime.apiBaseUrl,
      apiKey: params.overrideRuntime.apiKey ?? '',
      gatewayToken: (params.overrideRuntime.gatewayToken || '').trim(),
      modelName: params.overrideRuntime.modelName || 'deepseek-chat',
      supportsVision: Boolean(params.overrideRuntime.supportsVision),
      supportsTools: params.overrideRuntime.supportsTools !== false,
      temperature: params.overrideRuntime.temperature ?? legacy.temperature,
      maxTokens: params.overrideRuntime.maxTokens ?? legacy.maxTokens,
    };
  }

  let targetProviderId = (params.providerId || '').trim();
  if (!targetProviderId) {
    if (params.purpose === 'handwriting_grade') {
      targetProviderId = routing.defaultHandwritingGradeProvider || routing.defaultVisionProvider || 'gemini';
    } else if (params.purpose === 'vision') targetProviderId = routing.defaultVisionProvider;
    else if (params.purpose === 'grading') targetProviderId = routing.defaultGradingProvider;
    else if (params.purpose === 'generate') targetProviderId = routing.defaultGenerateProvider;
    else if (params.user) {
      const pref = getUserTeacherPermissions(params.user.id);
      targetProviderId = pref.preferredProvider || routing.defaultTeacherProvider || 'deepseek';
    } else {
      targetProviderId = routing.defaultTextProvider || 'deepseek';
    }
  }

  let row = getProviderRowById(targetProviderId);
  if (!row) {
    throw new HttpError(400, `未找到 AI 服务商 "${targetProviderId}"`, 'PROVIDER_NOT_FOUND');
  }

  // Validate per-user permissions strictly on server
  if (params.user && params.user.role !== 'admin') {
    const perms = getUserTeacherPermissions(params.user.id);
    if (row.id === 'deepseek' && !perms.allowDeepSeek) {
      throw new HttpError(403, '管理员尚未向你的账号开放 DeepSeek 老师权限', 'PROVIDER_FORBIDDEN');
    }
    if (row.id === 'gemini' && !perms.allowGemini) {
      throw new HttpError(403, '管理员尚未向你的账号开放 Gemini 老师权限', 'PROVIDER_FORBIDDEN');
    }
    if (!row.enabled) {
      throw new HttpError(403, `${row.name}当前已停用，请切换其他可用老师`, 'PROVIDER_DISABLED');
    }
  }

  let resolvedModel = (params.modelName || '').trim();
  if (!resolvedModel) {
    if (
      params.purpose === 'handwriting_grade' &&
      routing.defaultHandwritingGradeProvider === row.id &&
      routing.defaultHandwritingGradeModel
    ) {
      resolvedModel = routing.defaultHandwritingGradeModel;
    } else if (params.purpose === 'vision' && routing.defaultVisionProvider === row.id && routing.defaultVisionModel) {
      resolvedModel = routing.defaultVisionModel;
    } else if (params.purpose === 'grading' && routing.defaultGradingProvider === row.id && routing.defaultGradingModel) {
      resolvedModel = routing.defaultGradingModel;
    } else if (params.purpose === 'generate' && routing.defaultGenerateProvider === row.id && routing.defaultGenerateModel) {
      resolvedModel = routing.defaultGenerateModel;
    } else if (params.user) {
      const pref = getUserTeacherPermissions(params.user.id);
      if (pref.preferredProvider === row.id && pref.preferredModel) {
        resolvedModel = pref.preferredModel;
      }
    }
  }
  if (!resolvedModel) resolvedModel = row.default_model;

  if (params.user && params.user.role !== 'admin') {
    const studentModels = safeJsonParse<string[]>(row.student_allowed_models_json, []);
    const perms = getUserTeacherPermissions(params.user.id);
    if (studentModels.length > 0 && !studentModels.includes(resolvedModel)) {
      throw new HttpError(403, `模型 "${resolvedModel}" 未向普通用户开放`, 'MODEL_FORBIDDEN');
    }
    if (perms.allowedModels.length > 0 && !perms.allowedModels.includes(resolvedModel)) {
      throw new HttpError(403, `当前账号未获授权使用模型 "${resolvedModel}"`, 'MODEL_FORBIDDEN');
    }
  }

  const effectiveBaseUrl = (params.overrideRuntime?.apiBaseUrl ?? row.api_base_url).trim();
  const effectiveApiKey = (params.overrideRuntime?.apiKey !== undefined ? params.overrideRuntime.apiKey : row.api_key).trim();
  const effectiveGatewayToken = (
    params.overrideRuntime?.gatewayToken !== undefined ? params.overrideRuntime.gatewayToken : row.gateway_token || ''
  ).trim();
  const effectiveModel = (params.overrideRuntime?.modelName || resolvedModel).trim();

  if (!effectiveModel) {
    throw new HttpError(400, `${row.name}尚未配置默认模型，请联系管理员在「AI 设置」中配置。`, 'AI_NOT_CONFIGURED');
  }
  const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(effectiveBaseUrl);
  if (!effectiveApiKey && !isLocal) {
    throw new HttpError(400, `${row.name}尚未配置 API Key，请联系管理员在「AI 设置」中配置。`, 'AI_NOT_CONFIGURED');
  }

  return {
    providerId: row.id,
    displayName: row.name,
    providerType: row.provider_type,
    apiBaseUrl: effectiveBaseUrl,
    apiKey: effectiveApiKey,
    gatewayToken: effectiveGatewayToken,
    modelName: effectiveModel,
    supportsVision: Boolean(row.supports_vision) || row.provider_type === 'gemini',
    supportsTools: Boolean(row.supports_tools),
    temperature: params.overrideRuntime?.temperature ?? legacy.temperature,
    maxTokens: params.overrideRuntime?.maxTokens ?? legacy.maxTokens,
  };
}
