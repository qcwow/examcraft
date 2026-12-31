import type { AuthUser } from '../../shared/contracts/index.ts';
import { db, uid, nowIso, safeJsonParse } from '../db.ts';
import { buildCourseContext } from './courseContext.ts';
import { buildScopePromptInstruction } from './scopeEngine.ts';
import { autoLinkQuestion } from './kpMatcher.ts';
import { computeStemHash } from './bankHealth.ts';
import { inspectChoiceQuestion } from './choiceOptionQuality.ts';
import { stripLargeInlineBase64FromStem } from './questionMedia.service.ts';
import {
  AiJsonParseError,
  chatCompletion,
  extractJsonFromLLM,
  normalizeMermaidReferenceCode,
  QUESTION_TYPE_LABELS,
  STEM_SYSTEM_PROMPT,
  type ChatMessage,
} from './llm.ts';
import { AiQuotaExceededError, findModelPricing, type RecordedUsageSummary } from './aiMetering.ts';
import { resolveProviderRuntime } from '../infrastructure/ai/providerConfig.ts';
import { HttpError } from './permissions.ts';

export type GapFillJobStatus =
  | 'pending'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'partial_completed'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface GapFillItemConfig {
  type: string;
  count: number;
  topic?: string;
  kpName?: string;
}

export interface GapFillItemProgress {
  index: number;
  type: string;
  topic?: string;
  kpName?: string;
  targetCount: number;
  completedCount: number;
}

export interface GapFillProgressState {
  cursor: number;
  currentBatch: number;
  estimatedTotalBatches: number;
  itemStates: GapFillItemProgress[];
  failedAttempts: number;
  upstreamSuccessCalls: number;
  businessFailureCalls: number;
  skippedDuplicates: number;
  rejectedInvalid: number;
  logs: string[];
}

export interface GapFillJobView {
  id: string;
  courseId: string;
  userId: string;
  jobType: 'gap_fill';
  status: GapFillJobStatus;
  totalItems: number;
  completedItems: number;
  remainingItems: number;
  failedItems: number;
  failedAttempts: number;
  currentBatch: number;
  estimatedTotalBatches: number;
  estimatedTokens: number;
  estimatedCostCny: number | null;
  estimatedCostUsd: number | null;
  estimatedCostAvailable: boolean;
  actualTokens: number;
  actualCost: number;
  currency: string;
  provider: string;
  config: {
    items: GapFillItemConfig[];
    batchSize: number;
  };
  progress: GapFillProgressState;
  errorMessage: string;
  createdAt: string;
  updatedAt: string;
}

export interface BatchFillGenerateCallResult {
  rawText: string;
  usage?: Partial<RecordedUsageSummary>;
}

export type CustomBatchFillGeneratorFn = (params: {
  jobId: string;
  courseId: string;
  item: GapFillItemProgress;
  requestedCount: number;
  maxTokens: number;
  attempt: number;
  messages: ChatMessage[];
  signal: AbortSignal;
}) => Promise<BatchFillGenerateCallResult>;

export interface BatchFillExecutionOptions {
  customGenerator?: CustomBatchFillGeneratorFn;
  retryBackoffMs?: number;
  maxConsecutiveRetries?: number;
  /** Test hook invoked inside the DB insert transaction to verify atomic rollback on DB failure */
  onBeforeCommitTx?: (insertedCount: number) => void;
}

const VALID_QUESTION_TYPES = new Set(Object.keys(QUESTION_TYPE_LABELS));
const HEAVY_QUESTION_TYPES = new Set([
  'programming',
  'modeling',
  'material_analysis',
  'proof',
  'calculation',
  'analysis',
]);
const MEDIUM_QUESTION_TYPES = new Set(['short_answer', 'code_reading', 'code_fill']);

const MAX_ITEM_SPECS = 20;
const MAX_COUNT_PER_ITEM = 30;
const MAX_TOTAL_ITEMS = 60;
const MAX_BATCH_SIZE_PARAM = 6;
const DEFAULT_MAX_RETRIES = 3;

// Active in-memory execution handles keyed by jobId (guarded by DB atomic lock_token!)
interface RunningJobHandle {
  lockToken: string;
  pauseRequested: boolean;
  abortController: AbortController;
  donePromise: Promise<void>;
}

const activeGapFillHandles = new Map<string, RunningJobHandle>();

function assertAdminRole(user: AuthUser) {
  if (!user || user.role !== 'admin') {
    throw new HttpError(403, '仅超级管理员可执行批量补题任务管理操作', 'FORBIDDEN');
  }
}

export function getRecommendedBatchSize(type: string, requestedBatchSize?: number): number {
  const base = requestedBatchSize ? Math.max(1, Math.min(MAX_BATCH_SIZE_PARAM, Math.floor(requestedBatchSize))) : 4;
  if (HEAVY_QUESTION_TYPES.has(type)) return Math.min(base, 2);
  if (MEDIUM_QUESTION_TYPES.has(type)) return Math.min(base, 2);
  return Math.min(base, 4);
}

export function computeOutputTokenBudget(type: string, count: number, boostLevel = 0): number {
  const safeCount = Math.max(1, count);
  let perQ = 850;
  if (HEAVY_QUESTION_TYPES.has(type)) perQ = 2200;
  else if (MEDIUM_QUESTION_TYPES.has(type)) perQ = 1600;

  const base = safeCount * perQ + 800;
  const boosted = Math.round(base * (1 + boostLevel * 0.35));
  return Math.max(3072, Math.min(8192, boosted));
}

function estimateTokensPerQuestion(type: string): { promptTokens: number; outputTokens: number } {
  if (HEAVY_QUESTION_TYPES.has(type)) return { promptTokens: 700, outputTokens: 1350 };
  if (MEDIUM_QUESTION_TYPES.has(type)) return { promptTokens: 600, outputTokens: 950 };
  return { promptTokens: 450, outputTokens: 420 };
}

function estimateGapFillBudget(items: GapFillItemConfig[], user: AuthUser): {
  estimatedTokens: number;
  estimatedCostCny: number | null;
  estimatedCostUsd: number | null;
  estimatedCostAvailable: boolean;
  currency: string;
  provider: string;
} {
  let promptTok = 0;
  let outputTok = 0;
  for (const it of items) {
    const unit = estimateTokensPerQuestion(it.type);
    promptTok += unit.promptTokens * it.count;
    outputTok += unit.outputTokens * it.count;
  }
  const estimatedTokens = promptTok + outputTok;

  let provider = 'deepseek';
  let modelName = 'deepseek-chat';
  try {
    const rt = resolveProviderRuntime({ user, purpose: 'generate' });
    provider = rt.providerId;
    modelName = rt.modelName;
  } catch {
    provider = 'deepseek';
    modelName = 'deepseek-chat';
  }

  const pricing = findModelPricing(modelName, provider);
  if (!pricing) {
    return {
      estimatedTokens,
      estimatedCostCny: null,
      estimatedCostUsd: null,
      estimatedCostAvailable: false,
      currency: provider === 'gemini' ? 'USD' : 'CNY',
      provider,
    };
  }

  const cost = Number(
    ((promptTok * pricing.cacheMissPer1M + outputTok * pricing.outputPer1M) / 1_000_000).toFixed(4)
  );
  return {
    estimatedTokens,
    estimatedCostCny: pricing.currency === 'CNY' ? cost : null,
    estimatedCostUsd: pricing.currency === 'USD' ? cost : null,
    estimatedCostAvailable: true,
    currency: pricing.currency,
    provider,
  };
}

/**
 * Sanitize error messages so raw model output fragments (like `Unexpected token '系', "[系统边界]..."`)
 * are NEVER exposed to the frontend UI.
 */
export function formatSafeUserError(err: unknown): string {
  if (err instanceof AiJsonParseError) {
    return err.userMessage;
  }
  if (err instanceof AiQuotaExceededError) {
    return err.message;
  }
  if (err instanceof HttpError) {
    return err.message;
  }
  const e = err as Error | undefined;
  const msg = String(e?.message || '批量补题执行异常');
  if (e?.name === 'AbortError' || /任务已取消/.test(msg)) {
    return '任务已取消';
  }
  if (e?.name === 'TimeoutError' || /超时|timeout/i.test(msg)) {
    return 'AI 服务响应超时，系统已保留已入库题目，可稍后断点重试';
  }
  if (/429|rate limit|限流|配额/i.test(msg)) {
    return 'AI 接口触发限流或额度不足，请稍后重试';
  }
  if (/502|503|504|500|无法连接|ECONN|ENOTFOUND|fetch failed/i.test(msg)) {
    return 'AI 上游网络或服务暂时不可用，已保留已完成题目，可稍后重试';
  }
  if (/Unexpected token|Unterminated string|not valid JSON|Expected property/i.test(msg)) {
    return 'AI 返回格式异常，未能解析为有效题目结构（已自动保护历史进度，可重试）';
  }
  if (/SQLITE|database is locked|constraint failed/i.test(msg)) {
    return '数据库写入冲突，已自动回滚本批次并保留先前已入库题目，请稍后重试';
  }
  if (/数据结构无效|缺少有效题目/.test(msg)) {
    return msg;
  }
  return '本批次补题失败，已保留已完成题目，可点击断点继续重试';
}

function normalizeProgressState(
  rawProgress: unknown,
  items: GapFillItemConfig[],
  batchSize: number,
  completedItemsFromRow: number
): GapFillProgressState {
  const parsed = (rawProgress && typeof rawProgress === 'object' ? rawProgress : {}) as Partial<GapFillProgressState>;

  let itemStates: GapFillItemProgress[];
  if (Array.isArray(parsed.itemStates) && parsed.itemStates.length > 0) {
    itemStates = parsed.itemStates.map((s, idx) => ({
      index: Number.isInteger(s.index) ? s.index : idx,
      type: String(s.type || items[idx]?.type || 'single_choice'),
      topic: s.topic,
      kpName: s.kpName,
      targetCount: Math.max(0, Math.floor(Number(s.targetCount ?? items[idx]?.count ?? 0))),
      completedCount: Math.max(0, Math.floor(Number(s.completedCount ?? 0))),
    }));
  } else {
    // Legacy historical job compatibility (e.g. job 2e2b6603 with only { cursor, logs }):
    // reconstruct per-item completedCount from row's completed_items without resetting or dropping progress!
    let remCompleted = Math.max(0, Math.floor(Number(completedItemsFromRow || 0)));
    itemStates = items.map((it, idx) => {
      const target = Math.max(0, Math.floor(Number(it.count || 0)));
      const done = Math.min(target, remCompleted);
      remCompleted = Math.max(0, remCompleted - done);
      return {
        index: idx,
        type: it.type,
        topic: it.topic,
        kpName: it.kpName,
        targetCount: target,
        completedCount: done,
      };
    });
  }

  const estimatedTotalBatches = itemStates.reduce((acc, it) => {
    const effSize = getRecommendedBatchSize(it.type, batchSize);
    return acc + Math.max(1, Math.ceil(it.targetCount / effSize));
  }, 0);

  return {
    cursor: Math.max(0, Math.floor(Number(parsed.cursor || 0))),
    currentBatch: Math.max(0, Math.floor(Number(parsed.currentBatch ?? parsed.cursor ?? 0))),
    estimatedTotalBatches: Math.max(1, Math.floor(Number(parsed.estimatedTotalBatches || estimatedTotalBatches || 1))),
    itemStates,
    failedAttempts: Math.max(0, Math.floor(Number(parsed.failedAttempts || 0))),
    upstreamSuccessCalls: Math.max(0, Math.floor(Number(parsed.upstreamSuccessCalls || 0))),
    businessFailureCalls: Math.max(0, Math.floor(Number(parsed.businessFailureCalls || 0))),
    skippedDuplicates: Math.max(0, Math.floor(Number(parsed.skippedDuplicates || 0))),
    rejectedInvalid: Math.max(0, Math.floor(Number(parsed.rejectedInvalid || 0))),
    logs: Array.isArray(parsed.logs) ? parsed.logs.map((l) => String(l)).slice(-40) : [],
  };
}

export function serializeGapFillJobRow(row: Record<string, unknown>): GapFillJobView {
  const cfg = safeJsonParse<{ items?: GapFillItemConfig[]; batchSize?: number }>(String(row.config_json || '{}'), {});
  const items = Array.isArray(cfg.items) ? cfg.items : [];
  const batchSize = Math.max(1, Math.min(MAX_BATCH_SIZE_PARAM, Math.floor(Number(cfg.batchSize || 4))));
  const totalItems = Math.max(0, Math.floor(Number(row.total_items || 0)));
  const completedItems = Math.max(0, Math.floor(Number(row.completed_items || 0)));
  const remainingItems = Math.max(0, totalItems - completedItems);
  const status = String(row.status || 'pending') as GapFillJobStatus;
  const failedItems = status === 'completed' ? 0 : Math.max(0, Math.floor(Number(row.failed_items || 0)));
  const progress = normalizeProgressState(
    safeJsonParse<Record<string, unknown>>(String(row.progress_json || '{}'), {}),
    items,
    batchSize,
    completedItems
  );

  const currency = String(row.currency || 'CNY').toUpperCase();
  const estCnyRaw = row.estimated_cost_cny !== null && row.estimated_cost_cny !== undefined ? Number(row.estimated_cost_cny) : null;
  const estUsdRaw = row.estimated_cost_usd !== null && row.estimated_cost_usd !== undefined ? Number(row.estimated_cost_usd) : null;
  const estimatedCostCny = currency === 'CNY' && estCnyRaw !== null && estCnyRaw > 0 ? estCnyRaw : null;
  const estimatedCostUsd = currency === 'USD' && estUsdRaw !== null && estUsdRaw > 0 ? estUsdRaw : null;
  const estimatedCostAvailable = estimatedCostCny !== null || estimatedCostUsd !== null;

  // Sanitize historical raw JSON syntax errors on read too so old rows like 2e2b6603 display cleanly
  const rawErr = String(row.error_message || '').trim();
  const safeErr = rawErr
    ? /Unexpected token|Unterminated string|not valid JSON|Expected property/i.test(rawErr)
      ? '历史批次 AI 返回 JSON 解析异常（已在当前版本修复解析器，点击「断点继续/重试」即可安全续跑）'
      : rawErr
    : '';

  return {
    id: String(row.id),
    courseId: String(row.course_id),
    userId: String(row.user_id || ''),
    jobType: 'gap_fill',
    status,
    totalItems,
    completedItems,
    remainingItems,
    failedItems,
    failedAttempts: progress.failedAttempts,
    currentBatch: progress.currentBatch,
    estimatedTotalBatches: progress.estimatedTotalBatches,
    estimatedTokens: Math.max(0, Math.floor(Number(row.estimated_tokens || 0))),
    estimatedCostCny,
    estimatedCostUsd,
    estimatedCostAvailable,
    actualTokens: Math.max(0, Math.floor(Number(row.actual_tokens || 0))),
    actualCost: Number(row.actual_cost || 0),
    currency,
    provider: String(row.provider || ''),
    config: { items, batchSize },
    progress,
    errorMessage: safeErr,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * List ONLY `gap_fill` jobs for a course (strictly isolated from `kp_smart_match` jobs).
 */
export function listBatchFillJobsForAdmin(user: AuthUser, courseId: string): GapFillJobView[] {
  assertAdminRole(user);
  const course = db.prepare('SELECT id FROM courses WHERE id = ?').get(courseId);
  if (!course) throw new HttpError(404, '课程不存在', 'NOT_FOUND');

  const rows = db
    .prepare(
      "SELECT * FROM batch_jobs WHERE course_id = ? AND job_type = 'gap_fill' ORDER BY created_at DESC LIMIT 20"
    )
    .all(courseId) as Array<Record<string, unknown>>;
  return rows.map(serializeGapFillJobRow);
}

/**
 * Strictly validate batch-fill start request parameters (types, integer ranges, total cap).
 */
export function validateGapFillStartParams(body: {
  items?: unknown;
  batchSize?: unknown;
}): { items: GapFillItemConfig[]; batchSize: number; totalItems: number } {
  if (!Array.isArray(body.items) || body.items.length === 0) {
    throw new HttpError(400, '请至少指定一种需要补齐的题型和数量', 'VALIDATION_ERROR');
  }
  if (body.items.length > MAX_ITEM_SPECS) {
    throw new HttpError(400, `单次任务最多包含 ${MAX_ITEM_SPECS} 项补题规格`, 'VALIDATION_ERROR');
  }

  const normalized: GapFillItemConfig[] = [];
  let totalItems = 0;

  for (const raw of body.items) {
    if (!raw || typeof raw !== 'object') {
      throw new HttpError(400, '补题规格格式无效', 'VALIDATION_ERROR');
    }
    const r = raw as Record<string, unknown>;
    const type = typeof r.type === 'string' ? r.type.trim() : '';
    if (!VALID_QUESTION_TYPES.has(type)) {
      throw new HttpError(400, `不支持的题型：${type || '(空)'}`, 'VALIDATION_ERROR');
    }
    const count = Number(r.count);
    if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT_PER_ITEM) {
      throw new HttpError(
        400,
        `每种题型补题数量必须为 1～${MAX_COUNT_PER_ITEM} 之间的整数`,
        'VALIDATION_ERROR'
      );
    }
    const topic = typeof r.topic === 'string' ? r.topic.trim().slice(0, 120) : undefined;
    const kpName = typeof r.kpName === 'string' ? r.kpName.trim().slice(0, 120) : undefined;
    normalized.push({ type, count, ...(topic ? { topic } : {}), ...(kpName ? { kpName } : {}) });
    totalItems += count;
  }

  if (totalItems < 1 || totalItems > MAX_TOTAL_ITEMS) {
    throw new HttpError(400, `单次批量补题总量必须在 1～${MAX_TOTAL_ITEMS} 题之间`, 'VALIDATION_ERROR');
  }

  let batchSize = 4;
  if (body.batchSize !== undefined && body.batchSize !== null && body.batchSize !== '') {
    const parsed = Number(body.batchSize);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_BATCH_SIZE_PARAM) {
      throw new HttpError(400, `batchSize 必须为 1～${MAX_BATCH_SIZE_PARAM} 之间的整数`, 'VALIDATION_ERROR');
    }
    batchSize = parsed;
  }

  return { items: normalized, batchSize, totalItems };
}

interface ValidatedGeneratedQuestion {
  difficulty: 'easy' | 'medium' | 'hard';
  stem: string;
  options: string[];
  answer: string;
  conciseAnswer: string;
  keywords: string[];
  memoryTip: string;
  rubric: string[];
  explanation: string;
  knowledgePoints: string[];
  sourceBasis: string;
  commonMistake: string;
  referenceDiagramCode: string;
  subQuestions: unknown[];
  stemHash: string;
}

/**
 * Runtime structural validation for AI-generated batch questions.
 * Rejects malformed items, auto-repairs high-confidence choice formatting issues, and strips large Base64 blobs.
 */
function validateAndNormalizeBatchResponse(
  parsed: unknown,
  item: GapFillItemProgress,
  maxCount: number
): { valid: ValidatedGeneratedQuestion[]; rejectedCount: number } {
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as Record<string, unknown>).questions)) {
    throw new Error('AI 返回数据结构无效：缺少 questions 数组');
  }

  const rawList = (parsed as { questions: unknown[] }).questions;
  const valid: ValidatedGeneratedQuestion[] = [];
  let rejectedCount = 0;
  const batchStemHashes = new Set<string>();

  for (const rawQ of rawList) {
    if (valid.length >= maxCount) break;
    if (!rawQ || typeof rawQ !== 'object') {
      rejectedCount += 1;
      continue;
    }
    const q = rawQ as Record<string, unknown>;
    const rawStem = typeof q.stem === 'string' ? stripLargeInlineBase64FromStem(q.stem).cleaned.trim() : '';
    const answer = typeof q.answer === 'string' || typeof q.answer === 'number' ? String(q.answer).trim() : '';

    if (rawStem.length < 6 || !answer) {
      rejectedCount += 1;
      continue;
    }

    let opts = Array.isArray(q.options)
      ? q.options.map((o) => String(o ?? '').trim()).filter(Boolean)
      : item.type === 'true_false'
        ? ['正确', '错误']
        : [];

    if (item.type === 'single_choice' || item.type === 'multiple_choice') {
      const choiceCheck = inspectChoiceQuestion({
        type: item.type,
        stem: rawStem,
        options: opts,
        answer,
      });
      if (!choiceCheck.valid) {
        if (choiceCheck.repairability === 'auto_high' && choiceCheck.proposedOptions) {
          opts = choiceCheck.proposedOptions;
        } else {
          rejectedCount += 1;
          continue;
        }
      }
    }

    const stemHash = computeStemHash(rawStem);
    if (batchStemHashes.has(stemHash)) {
      rejectedCount += 1;
      continue;
    }
    batchStemHashes.add(stemHash);

    const diff = q.difficulty === 'easy' || q.difficulty === 'hard' ? q.difficulty : 'medium';
    const subQuestions = Array.isArray(q.subQuestions)
      ? q.subQuestions.filter((sq) => sq && typeof sq === 'object')
      : [];

    valid.push({
      difficulty: diff,
      stem: rawStem,
      options: opts,
      answer,
      conciseAnswer: typeof q.conciseAnswer === 'string' ? q.conciseAnswer.trim() : '',
      keywords: Array.isArray(q.keywords) ? q.keywords.map((k) => String(k ?? '').trim()).filter(Boolean) : [],
      memoryTip: typeof q.memoryTip === 'string' ? q.memoryTip.trim() : '',
      rubric: Array.isArray(q.rubric) ? q.rubric.map((r) => String(r ?? '').trim()).filter(Boolean) : [],
      explanation: typeof q.explanation === 'string' ? stripLargeInlineBase64FromStem(q.explanation).cleaned.trim() : '',
      knowledgePoints:
        Array.isArray(q.knowledgePoints) && q.knowledgePoints.length > 0
          ? q.knowledgePoints.map((k) => String(k ?? '').trim()).filter(Boolean)
          : item.kpName
            ? [item.kpName]
            : [],
      sourceBasis: typeof q.sourceBasis === 'string' && q.sourceBasis.trim() ? q.sourceBasis.trim() : '依据课程考纲AI补题',
      commonMistake: typeof q.commonMistake === 'string' ? q.commonMistake.trim() : '',
      referenceDiagramCode: normalizeMermaidReferenceCode(q.referenceDiagramCode),
      subQuestions,
      stemHash,
    });
  }

  return { valid, rejectedCount };
}

function buildBatchFillPrompt(courseId: string, item: GapFillItemProgress, count: number): ChatMessage[] {
  const ctx = buildCourseContext(courseId, {
    query: [item.kpName, item.topic, QUESTION_TYPE_LABELS[item.type]].filter(Boolean).join(' '),
    maxTextbookChars: 7500,
  });
  const scopePrompt = buildScopePromptInstruction(courseId, item.type);

  return [
    { role: 'system', content: STEM_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `为《${ctx.courseName}》按缺口批量补题：**${count} 道【${QUESTION_TYPE_LABELS[item.type] || item.type}】**（type="${item.type}"）。
${item.kpName ? `重点覆盖知识点：${item.kpName}` : ''}
${item.topic ? `指定专题：${item.topic}` : ''}
【严格考纲范围】
${scopePrompt}
【老师重点】
${ctx.keyPointsText || '无'}
【课本内容】
${ctx.textbookExcerpt}
要求：
1. 必须生成 ${count} 道互不重复的高质量考纲内题目；
2. 仅返回严格合法的 JSON 对象，不要附加额外解释文字；
3. 若答案或解析含 Mermaid 图、代码或 LaTeX 公式，保留完整内容并确保 JSON 字符串内引号和换行正确转义。
严格返回 JSON：{ "questions": [{ "difficulty": "medium", "stem": "", "options": [], "answer": "", "conciseAnswer": "", "keywords": [], "memoryTip": "", "rubric": [], "explanation": "", "knowledgePoints": [], "sourceBasis": "", "commonMistake": "", "referenceDiagramCode": "", "subQuestions": [] }] }`,
    },
  ];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
    }
  });
}

/**
 * Atomically claim execution ownership of a `gap_fill` job via conditional SQL UPDATE.
 * Guarantees at most ONE active executor per job across double-clicks, rapid pause/resume, or multi-tab clicks.
 */
function claimGapFillJobLock(jobId: string): { lockToken: string; row: Record<string, unknown> } {
  const existing = db.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
  if (!existing) {
    throw new HttpError(404, '批量补题任务不存在', 'NOT_FOUND');
  }
  if (String(existing.job_type) !== 'gap_fill') {
    throw new HttpError(400, '该任务不是批量补题任务，无法在此操作', 'INVALID_JOB_TYPE');
  }
  const curStatus = String(existing.status);
  if (curStatus === 'completed') {
    throw new HttpError(409, '该批量补题任务已全部完成，无需重复执行', 'JOB_ALREADY_COMPLETED');
  }
  if (curStatus === 'running' || curStatus === 'pausing' || activeGapFillHandles.has(jobId)) {
    throw new HttpError(409, '该批量补题任务正在执行或暂停中，请勿重复启动', 'JOB_ALREADY_RUNNING');
  }
  if (!['pending', 'paused', 'failed', 'partial_completed'].includes(curStatus)) {
    throw new HttpError(409, `当前任务状态（${curStatus}）不支持继续执行`, 'INVALID_JOB_STATE');
  }

  const lockToken = uid();
  const now = nowIso();
  const res = db
    .prepare(`
      UPDATE batch_jobs
      SET status = 'running',
          lock_token = ?,
          heartbeat_at = ?,
          error_message = '',
          updated_at = ?
      WHERE id = ?
        AND job_type = 'gap_fill'
        AND status IN ('pending', 'paused', 'failed', 'partial_completed')
    `)
    .run(lockToken, now, now, jobId);

  if (Number(res.changes || 0) !== 1) {
    throw new HttpError(409, '任务已被其他请求接管运行，请勿重复操作', 'JOB_ALREADY_RUNNING');
  }

  const claimed = db.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return { lockToken, row: claimed };
}

function isPauseRequestedForJob(jobId: string, handle: RunningJobHandle): boolean {
  if (handle.pauseRequested) return true;
  const row = db.prepare('SELECT status FROM batch_jobs WHERE id = ?').get(jobId) as { status?: string } | undefined;
  return row?.status === 'pausing' || row?.status === 'paused' || row?.status === 'cancelled';
}

async function runBatchFillJobLocked(
  jobId: string,
  lockToken: string,
  handle: RunningJobHandle,
  options?: BatchFillExecutionOptions
): Promise<void> {
  const row = db.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
  if (!row) return;

  const courseId = String(row.course_id);
  const triggerUserId = row.user_id ? String(row.user_id) : null;
  const totalItems = Math.max(0, Math.floor(Number(row.total_items || 0)));
  const cfg = safeJsonParse<{ items?: GapFillItemConfig[]; batchSize?: number }>(String(row.config_json || '{}'), {});
  const items = Array.isArray(cfg.items) ? cfg.items : [];
  const configuredBatchSize = Math.max(1, Math.min(MAX_BATCH_SIZE_PARAM, Math.floor(Number(cfg.batchSize || 4))));

  const progress = normalizeProgressState(
    safeJsonParse<Record<string, unknown>>(String(row.progress_json || '{}'), {}),
    items,
    configuredBatchSize,
    Number(row.completed_items || 0)
  );

  let actualTokens = Math.max(0, Math.floor(Number(row.actual_tokens || 0)));
  let actualCost = Number(row.actual_cost || 0);
  let currency = String(row.currency || 'CNY').toUpperCase();
  let provider = String(row.provider || '');

  const maxConsecutiveRetries = Math.max(1, Math.min(5, options?.maxConsecutiveRetries ?? DEFAULT_MAX_RETRIES));
  const retryBackoffBaseMs = options?.retryBackoffMs ?? 500;
  const maxTotalCalls = Math.max(8, totalItems * 2 + 2);
  // Generous safety cost ceiling (prevents runaway spend on retry loops)
  const estCostBaseline = Math.max(Number(row.estimated_cost_cny || 0), Number(row.estimated_cost_usd || 0));
  const maxCostCeiling = estCostBaseline > 0 ? Math.max(estCostBaseline * 4, currency === 'USD' ? 0.5 : 3.0) : Infinity;

  let callsMadeInRun = 0;

  const insertQ = db.prepare(`
    INSERT INTO questions (
      id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
      explanation, knowledge_points_json, tags_json, verified_status, quality_status, verify_note,
      scope_status, is_ai_generated, source_basis, common_mistake, sub_questions_json,
      reference_diagram_code, code_verification_status, concise_answer, keywords_json, memory_tip,
      stem_hash, source_job_id, created_at
    )
    VALUES (?, ?, NULL, 'generated', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unverified', 'unverified', 'AI批量补题，待人工核验', 'in_scope', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const checkExistingStemHash = db.prepare(
    'SELECT 1 FROM questions WHERE course_id = ? AND stem_hash = ? LIMIT 1'
  );

  const sumCompleted = () => progress.itemStates.reduce((s, it) => s + it.completedCount, 0);

  const persistJobStatus = (
    nextStatus: GapFillJobStatus,
    failedItemsCount: number,
    errorMessage = '',
    releaseLock = false
  ) => {
    const completed = sumCompleted();
    const now = nowIso();
    db.prepare(`
      UPDATE batch_jobs
      SET status = ?,
          completed_items = ?,
          failed_items = ?,
          actual_tokens = ?,
          actual_cost = ?,
          currency = ?,
          provider = ?,
          progress_json = ?,
          error_message = ?,
          lock_token = CASE WHEN ? = 1 THEN NULL ELSE lock_token END,
          heartbeat_at = ?,
          updated_at = ?
      WHERE id = ? AND lock_token = ?
    `).run(
      nextStatus,
      completed,
      nextStatus === 'completed' ? 0 : Math.max(0, failedItemsCount),
      actualTokens,
      Number(actualCost.toFixed(6)),
      currency,
      provider,
      JSON.stringify(progress),
      errorMessage,
      releaseLock ? 1 : 0,
      now,
      now,
      jobId,
      lockToken
    );
  };

  let lastSafeError = '';
  let stoppedDueToBudgetOrRetries = false;

  for (let itemIdx = 0; itemIdx < progress.itemStates.length; itemIdx++) {
    const item = progress.itemStates[itemIdx];
    let currentBatchSize = getRecommendedBatchSize(item.type, configuredBatchSize);
    let consecutiveFailures = 0;
    let tokenBoostLevel = 0;

    while (item.completedCount < item.targetCount) {
      if (isPauseRequestedForJob(jobId, handle)) {
        progress.logs.push(`任务已安全暂停，已保留入库 ${sumCompleted()}/${totalItems} 题`);
        persistJobStatus('paused', 0, '', true);
        return;
      }

      if (callsMadeInRun >= maxTotalCalls) {
        lastSafeError = `已达到单次任务最大安全调用次数上限（${maxTotalCalls} 次），为控制费用已自动停止`;
        progress.logs.push(lastSafeError);
        stoppedDueToBudgetOrRetries = true;
        break;
      }
      if (actualCost > maxCostCeiling) {
        lastSafeError = `已触发单次任务费用保护上限，为控制成本已自动停止`;
        progress.logs.push(lastSafeError);
        stoppedDueToBudgetOrRetries = true;
        break;
      }

      const deficit = item.targetCount - item.completedCount;
      const reqCount = Math.min(currentBatchSize, deficit);
      const maxTokens = computeOutputTokenBudget(item.type, reqCount, tokenBoostLevel);
      const batchNo = progress.currentBatch + 1;
      callsMadeInRun += 1;

      const messages = buildBatchFillPrompt(courseId, item, reqCount);
      let recordedUsage: Partial<RecordedUsageSummary> | undefined;
      let rawText = '';

      // 1) AI network call runs COMPLETELY OUTSIDE any SQLite transaction!
      try {
        if (options?.customGenerator) {
          const genRes = await options.customGenerator({
            jobId,
            courseId,
            item: { ...item },
            requestedCount: reqCount,
            maxTokens,
            attempt: consecutiveFailures + 1,
            messages,
            signal: handle.abortController.signal,
          });
          rawText = genRes.rawText;
          recordedUsage = genRes.usage;
        } else {
          rawText = await chatCompletion(messages, {
            temperature: 0.3,
            maxTokens,
            jsonMode: true,
            signal: handle.abortController.signal,
            usageContext: {
              feature: 'batch_generate',
              courseId,
              jobId,
              userId: triggerUserId,
            },
            onUsage: (u) => {
              recordedUsage = u;
            },
          });
        }

        // Upstream AI call succeeded! Always accumulate actual token & cost usage BEFORE business parsing!
        progress.upstreamSuccessCalls += 1;
        if (recordedUsage) {
          actualTokens += Number(recordedUsage.totalTokens || 0);
          actualCost += Number(recordedUsage.estimatedCost || 0);
          if (recordedUsage.currency) currency = String(recordedUsage.currency).toUpperCase();
          if (recordedUsage.provider) provider = String(recordedUsage.provider);
        }
      } catch (upstreamErr) {
        if (recordedUsage) {
          actualTokens += Number(recordedUsage.totalTokens || 0);
          actualCost += Number(recordedUsage.estimatedCost || 0);
        }
        consecutiveFailures += 1;
        progress.failedAttempts += 1;
        lastSafeError = formatSafeUserError(upstreamErr);
        progress.logs.push(
          `第 ${batchNo} 批请求失败（第 ${consecutiveFailures}/${maxConsecutiveRetries} 次）：${lastSafeError}`
        );

        // Fail fast on quota exhaustion or explicit pause/abort
        if (upstreamErr instanceof AiQuotaExceededError || isPauseRequestedForJob(jobId, handle)) {
          if (isPauseRequestedForJob(jobId, handle)) {
            persistJobStatus('paused', 0, '', true);
            return;
          }
          stoppedDueToBudgetOrRetries = true;
          break;
        }

        if (consecutiveFailures >= maxConsecutiveRetries) {
          stoppedDueToBudgetOrRetries = true;
          break;
        }

        persistJobStatus('running', Math.max(0, totalItems - sumCompleted()), lastSafeError, false);
        await sleep(retryBackoffBaseMs * Math.pow(2, consecutiveFailures - 1), handle.abortController.signal);
        continue;
      }

      // 2) Parse JSON and run strict runtime schema validation (separating upstream success from business parse failure)
      let validated: { valid: ValidatedGeneratedQuestion[]; rejectedCount: number };
      try {
        const parsed = extractJsonFromLLM<unknown>(rawText);
        validated = validateAndNormalizeBatchResponse(parsed, item, reqCount);
        progress.rejectedInvalid += validated.rejectedCount;
        if (validated.valid.length === 0) {
          throw new Error('AI 返回数据结构无效：未包含可用题目（或均未通过题型与选项校验）');
        }
      } catch (parseOrValidationErr) {
        consecutiveFailures += 1;
        progress.failedAttempts += 1;
        progress.businessFailureCalls += 1;
        lastSafeError = formatSafeUserError(parseOrValidationErr);

        // Shrink batch size on truncation / JSON parse errors & raise token headroom on truncation
        if (parseOrValidationErr instanceof AiJsonParseError && parseOrValidationErr.category === 'truncated_json') {
          currentBatchSize = Math.max(1, Math.floor(reqCount / 2));
          tokenBoostLevel = Math.min(2, tokenBoostLevel + 1);
          progress.logs.push(
            `第 ${batchNo} 批 AI 上游已返回但输出截断，缩小单批至 ${currentBatchSize} 题重试（${consecutiveFailures}/${maxConsecutiveRetries}）`
          );
        } else {
          if (reqCount > 1) currentBatchSize = Math.max(1, Math.floor(reqCount / 2));
          progress.logs.push(
            `第 ${batchNo} 批 AI 上游已返回但结构校验失败（${consecutiveFailures}/${maxConsecutiveRetries}）：${lastSafeError}`
          );
        }

        if (consecutiveFailures >= maxConsecutiveRetries) {
          stoppedDueToBudgetOrRetries = true;
          break;
        }

        persistJobStatus('running', Math.max(0, totalItems - sumCompleted()), lastSafeError, false);
        await sleep(retryBackoffBaseMs * Math.pow(2, consecutiveFailures - 1), handle.abortController.signal);
        continue;
      }

      // 3) Atomic DB transaction: course-scoped stem_hash dedupe + insert questions + autoLinkQuestion + update job progress
      const codeVer = ['code_reading', 'code_fill', 'programming'].includes(item.type)
        ? 'pending_verify'
        : 'not_applicable';
      let insertedInBatch = 0;
      let dupesInBatch = 0;

      try {
        db.exec('BEGIN IMMEDIATE');
        try {
          // Verify lock ownership inside transaction
          const lockRow = db.prepare('SELECT lock_token FROM batch_jobs WHERE id = ?').get(jobId) as
            | { lock_token?: string | null }
            | undefined;
          if (!lockRow || lockRow.lock_token !== lockToken) {
            throw new Error('任务锁已失效，中止本次写入');
          }

          const now = nowIso();
          const remainingForItem = item.targetCount - item.completedCount;
          const insertedIds: string[] = [];

          for (const q of validated.valid) {
            if (insertedInBatch >= remainingForItem) break;
            // Course-scoped stem_hash dedupe
            const exists = checkExistingStemHash.get(courseId, q.stemHash);
            if (exists) {
              dupesInBatch += 1;
              continue;
            }

            const qId = uid();
            insertQ.run(
              qId,
              courseId,
              item.type,
              q.difficulty,
              q.stem,
              JSON.stringify(q.options),
              q.answer,
              JSON.stringify(q.rubric),
              q.explanation,
              JSON.stringify(q.knowledgePoints),
              JSON.stringify(['AI缺口补题', QUESTION_TYPE_LABELS[item.type] || item.type]),
              q.sourceBasis,
              q.commonMistake,
              JSON.stringify(q.subQuestions),
              q.referenceDiagramCode,
              codeVer,
              q.conciseAnswer,
              JSON.stringify(q.keywords),
              q.memoryTip,
              q.stemHash,
              jobId,
              now
            );
            autoLinkQuestion(courseId, qId);
            insertedIds.push(qId);
            insertedInBatch += 1;
          }

          if (options?.onBeforeCommitTx) {
            options.onBeforeCommitTx(insertedInBatch);
          }

          // Commit progress updates atomically with inserted questions!
          item.completedCount += insertedInBatch;
          progress.skippedDuplicates += dupesInBatch;
          progress.currentBatch = batchNo;
          progress.cursor = batchNo;
          const totalDoneNow = sumCompleted();
          const totalRemNow = Math.max(0, totalItems - totalDoneNow);
          const dupNote = dupesInBatch > 0 ? `（已过滤重复题 ${dupesInBatch} 道）` : '';
          const shortNote =
            insertedInBatch < reqCount && item.completedCount < item.targetCount
              ? `，剩余缺口 ${item.targetCount - item.completedCount} 题继续补齐`
              : '';
          progress.logs.push(
            `第 ${batchNo} 批：成功入库 ${insertedInBatch} 道 ${QUESTION_TYPE_LABELS[item.type] || item.type}${dupNote}${shortNote}`
          );

          db.prepare(`
            UPDATE batch_jobs
            SET completed_items = ?,
                failed_items = 0,
                actual_tokens = ?,
                actual_cost = ?,
                currency = ?,
                provider = ?,
                progress_json = ?,
                error_message = '',
                heartbeat_at = ?,
                updated_at = ?
            WHERE id = ? AND lock_token = ?
          `).run(
            totalDoneNow,
            actualTokens,
            Number(actualCost.toFixed(6)),
            currency,
            provider,
            JSON.stringify(progress),
            now,
            now,
            jobId,
            lockToken
          );

          db.exec('COMMIT');
          void insertedIds;
          void totalRemNow;
        } catch (txErr) {
          // Roll back BOTH SQLite inserts and in-memory item.completedCount on DB error!
          try {
            db.exec('ROLLBACK');
          } catch {
            // ignore rollback error if not active
          }
          throw txErr;
        }
      } catch (dbErr) {
        // Restore in-memory progress cleanly to DB truth after rollback
        const fresh = db.prepare('SELECT completed_items, progress_json FROM batch_jobs WHERE id = ?').get(jobId) as
          | { completed_items: number; progress_json: string }
          | undefined;
        if (fresh) {
          const restored = normalizeProgressState(
            safeJsonParse(fresh.progress_json || '{}', {}),
            items,
            configuredBatchSize,
            fresh.completed_items
          );
          progress.itemStates = restored.itemStates;
          progress.currentBatch = restored.currentBatch;
          progress.cursor = restored.cursor;
        }
        consecutiveFailures += 1;
        progress.failedAttempts += 1;
        lastSafeError = formatSafeUserError(dbErr);
        progress.logs.push(`第 ${batchNo} 批数据库事务回滚：${lastSafeError}`);
        if (consecutiveFailures >= maxConsecutiveRetries) {
          stoppedDueToBudgetOrRetries = true;
          break;
        }
        persistJobStatus('running', Math.max(0, totalItems - sumCompleted()), lastSafeError, false);
        await sleep(retryBackoffBaseMs, handle.abortController.signal);
        continue;
      }

      // If all candidates were duplicates (0 newly inserted), count toward consecutive retry ceiling so we never spin forever!
      if (insertedInBatch === 0) {
        consecutiveFailures += 1;
        progress.failedAttempts += 1;
        lastSafeError = '本批次生成题目与题库已有题目重复，未新增有效题目';
        if (consecutiveFailures >= maxConsecutiveRetries) {
          stoppedDueToBudgetOrRetries = true;
          break;
        }
        await sleep(retryBackoffBaseMs, handle.abortController.signal);
      } else {
        // Successful insertion clears consecutive failure streak!
        consecutiveFailures = 0;
        lastSafeError = '';
      }
    }

    if (stoppedDueToBudgetOrRetries) break;
  }

  // Final state determination: ONLY mark `completed` when actual valid inserted count reaches totalItems!
  const finalCompleted = sumCompleted();
  const finalRemaining = Math.max(0, totalItems - finalCompleted);

  if (finalRemaining === 0 && finalCompleted >= totalItems) {
    progress.logs.push(`任务全部完成：共入库 ${finalCompleted}/${totalItems} 题`);
    persistJobStatus('completed', 0, '', true);
    return;
  }

  if (isPauseRequestedForJob(jobId, handle)) {
    progress.logs.push(`任务已暂停：已完成 ${finalCompleted}/${totalItems} 题，剩余 ${finalRemaining} 题`);
    persistJobStatus('paused', 0, '', true);
    return;
  }

  if (finalCompleted > 0) {
    persistJobStatus(
      'partial_completed',
      finalRemaining,
      lastSafeError || `已完成 ${finalCompleted}/${totalItems} 题，剩余 ${finalRemaining} 题待断点重试`,
      true
    );
  } else {
    persistJobStatus(
      'failed',
      finalRemaining,
      lastSafeError || '批量补题未能成功入库有效题目，请稍后重试',
      true
    );
  }
}

function launchJobExecutor(
  jobId: string,
  lockToken: string,
  options?: BatchFillExecutionOptions
): Promise<void> {
  const abortController = new AbortController();
  const handle: RunningJobHandle = {
    lockToken,
    pauseRequested: false,
    abortController,
    donePromise: Promise.resolve(),
  };
  activeGapFillHandles.set(jobId, handle);

  const donePromise = (async () => {
    try {
      await runBatchFillJobLocked(jobId, lockToken, handle, options);
    } catch (unexpected) {
      const safeMsg = formatSafeUserError(unexpected);
      const row = db.prepare('SELECT total_items, completed_items FROM batch_jobs WHERE id = ?').get(jobId) as
        | { total_items: number; completed_items: number }
        | undefined;
      const done = Number(row?.completed_items || 0);
      const rem = Math.max(0, Number(row?.total_items || 0) - done);
      db.prepare(`
        UPDATE batch_jobs
        SET status = ?, failed_items = ?, error_message = ?, lock_token = NULL, updated_at = ?
        WHERE id = ? AND lock_token = ?
      `).run(done > 0 ? 'partial_completed' : 'failed', rem, safeMsg, nowIso(), jobId, lockToken);
    } finally {
      if (activeGapFillHandles.get(jobId)?.lockToken === lockToken) {
        activeGapFillHandles.delete(jobId);
      }
    }
  })();

  handle.donePromise = donePromise;
  return donePromise;
}

/**
 * Create and start a new `gap_fill` batch job (admin only).
 */
export function startBatchFillJobForAdmin(
  user: AuthUser,
  courseId: string,
  body: { items?: unknown; batchSize?: unknown },
  options?: BatchFillExecutionOptions
): { job: GapFillJobView; donePromise: Promise<void> } {
  assertAdminRole(user);
  const course = db.prepare('SELECT id FROM courses WHERE id = ?').get(courseId);
  if (!course) throw new HttpError(404, '课程不存在', 'NOT_FOUND');

  const { items, batchSize, totalItems } = validateGapFillStartParams(body);
  const budget = estimateGapFillBudget(items, user);
  const itemStates: GapFillItemProgress[] = items.map((it, idx) => ({
    index: idx,
    type: it.type,
    topic: it.topic,
    kpName: it.kpName,
    targetCount: it.count,
    completedCount: 0,
  }));
  const estimatedTotalBatches = itemStates.reduce(
    (s, it) => s + Math.max(1, Math.ceil(it.targetCount / getRecommendedBatchSize(it.type, batchSize))),
    0
  );

  const id = uid();
  const now = nowIso();
  const initProgress: GapFillProgressState = {
    cursor: 0,
    currentBatch: 0,
    estimatedTotalBatches,
    itemStates,
    failedAttempts: 0,
    upstreamSuccessCalls: 0,
    businessFailureCalls: 0,
    skippedDuplicates: 0,
    rejectedInvalid: 0,
    logs: [],
  };

  db.prepare(`
    INSERT INTO batch_jobs (
      id, course_id, user_id, job_type, status, total_items, completed_items, failed_items,
      estimated_tokens, estimated_cost_cny, estimated_cost_usd, actual_tokens, actual_cost,
      currency, provider, config_json, progress_json, error_message, created_at, updated_at
    )
    VALUES (?, ?, ?, 'gap_fill', 'pending', ?, 0, 0, ?, ?, ?, 0, 0, ?, ?, ?, ?, '', ?, ?)
  `).run(
    id,
    courseId,
    user.id,
    totalItems,
    budget.estimatedTokens,
    budget.estimatedCostCny ?? 0,
    budget.estimatedCostUsd ?? 0,
    budget.currency,
    budget.provider,
    JSON.stringify({ items, batchSize }),
    JSON.stringify(initProgress),
    now,
    now
  );

  const { lockToken, row } = claimGapFillJobLock(id);
  const donePromise = launchJobExecutor(id, lockToken, options);
  return { job: serializeGapFillJobRow(row), donePromise };
}

/**
 * Request graceful pause of a `gap_fill` job (strictly checks admin + job_type='gap_fill').
 * Transitions `running` -> `pausing` while current in-flight batch settles, or `pending` -> `paused` immediately.
 */
export function pauseBatchFillJobForAdmin(user: AuthUser, jobId: string): GapFillJobView {
  assertAdminRole(user);
  const existing = db.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
  if (!existing) throw new HttpError(404, '批量补题任务不存在', 'NOT_FOUND');
  if (String(existing.job_type) !== 'gap_fill') {
    throw new HttpError(400, '该任务不是批量补题任务，请前往对应管理页操作', 'INVALID_JOB_TYPE');
  }

  const curStatus = String(existing.status);
  const now = nowIso();
  const handle = activeGapFillHandles.get(jobId);

  if (curStatus === 'running' && handle) {
    handle.pauseRequested = true;
    db.prepare("UPDATE batch_jobs SET status = 'pausing', updated_at = ? WHERE id = ? AND status = 'running'").run(
      now,
      jobId
    );
  } else if (curStatus === 'running' || curStatus === 'pausing' || curStatus === 'pending') {
    // Orphaned running/pausing job (e.g. no active handle) or pending -> pause immediately and clear lock
    db.prepare("UPDATE batch_jobs SET status = 'paused', lock_token = NULL, updated_at = ? WHERE id = ?").run(
      now,
      jobId
    );
  } else if (curStatus === 'paused') {
    // Idempotent no-op
  } else {
    throw new HttpError(409, `当前任务状态（${curStatus}）不支持暂停`, 'INVALID_JOB_STATE');
  }

  const updated = db.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return serializeGapFillJobRow(updated);
}

/**
 * Resume / retry a `gap_fill` job from its last checkpoint (strictly checks admin + job_type + atomic lock!).
 */
export function resumeBatchFillJobForAdmin(
  user: AuthUser,
  jobId: string,
  options?: BatchFillExecutionOptions
): { job: GapFillJobView; donePromise: Promise<void> } {
  assertAdminRole(user);
  const { lockToken, row } = claimGapFillJobLock(jobId);
  const donePromise = launchJobExecutor(jobId, lockToken, options);
  return { job: serializeGapFillJobRow(row), donePromise };
}

/**
 * Startup crash/restart recovery for `gap_fill` jobs left in `running` or `pausing`
 * when the previous Node process exited unexpectedly.
 * Preserves all already-inserted questions and transitions interrupted jobs safely to `paused` (or `completed` if full).
 */
export function recoverInterruptedBatchFillJobs(): { recoveredCount: number; completedCount: number; pausedCount: number } {
  const stuckRows = db
    .prepare("SELECT * FROM batch_jobs WHERE job_type = 'gap_fill' AND status IN ('running', 'pausing')")
    .all() as Array<Record<string, unknown>>;

  let completedCount = 0;
  let pausedCount = 0;
  const now = nowIso();

  for (const r of stuckRows) {
    const jobId = String(r.id);
    if (activeGapFillHandles.has(jobId)) continue;

    const total = Math.max(0, Math.floor(Number(r.total_items || 0)));
    const completed = Math.max(0, Math.floor(Number(r.completed_items || 0)));
    const cfg = safeJsonParse<{ items?: GapFillItemConfig[]; batchSize?: number }>(String(r.config_json || '{}'), {});
    const progress = normalizeProgressState(
      safeJsonParse<Record<string, unknown>>(String(r.progress_json || '{}'), {}),
      Array.isArray(cfg.items) ? cfg.items : [],
      Math.max(1, Number(cfg.batchSize || 4)),
      completed
    );

    if (total > 0 && completed >= total) {
      progress.logs.push('服务重启恢复：检测到目标题数已全部入库，自动标记完成');
      db.prepare(`
        UPDATE batch_jobs
        SET status = 'completed', failed_items = 0, lock_token = NULL, progress_json = ?, error_message = '', updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(progress), now, jobId);
      completedCount += 1;
    } else {
      progress.logs.push(`服务重启恢复：已保留先前入库的 ${completed}/${total} 题，任务转为已暂停，可一键断点继续`);
      db.prepare(`
        UPDATE batch_jobs
        SET status = 'paused', lock_token = NULL, progress_json = ?, error_message = '', updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(progress), now, jobId);
      pausedCount += 1;
    }
  }

  const recoveredCount = completedCount + pausedCount;
  if (recoveredCount > 0) {
    console.log(
      `[BatchFill] 启动断点恢复完成：共处理 ${recoveredCount} 个中断补题任务（完成 ${completedCount}，安全暂停 ${pausedCount}）`
    );
  }
  return { recoveredCount, completedCount, pausedCount };
}
