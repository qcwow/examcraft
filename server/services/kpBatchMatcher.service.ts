import type { AuthUser } from '../../shared/contracts/index.ts';
import { db, uid, nowIso, safeJsonParse } from '../db.ts';
import {
  getCourseMatchReport,
  loadCourseMatchContext,
  matchQuestionToKPs,
  syncQuestionKpLinkState,
  validInScopeQuestionSql,
  type CourseMatchReport,
  type KPRecord,
} from './kpMatcher.ts';
import { syncLearningDataAfterKpLinkChange } from './mastery.ts';
import { applyScopeRulesToCourseQuestions } from './scopeEngine.ts';
import { assertQuestionManageable, HttpError } from './permissions.ts';
import { assertCourseAccess } from './coursePermissions.ts';
import { findModelPricing } from './aiMetering.ts';
import { resolveProviderRuntime } from '../infrastructure/ai/providerConfig.ts';
import { invokeUnifiedChat } from '../infrastructure/ai/router.ts';
import { extractJsonFromLLM } from './llm.ts';

export type KpLinkFilterStatus = 'all' | 'confirmed' | 'pending_review' | 'unlinked' | 'no_match';
export type ConfidenceBand = 'all' | 'high' | 'medium' | 'low';
export type LinkOwnershipScope = 'public' | 'private' | 'all';

export interface KpLinkItemView {
  questionId: string;
  courseId: string;
  chapterId: string | null;
  chapterTitle: string;
  type: string;
  source: string;
  stemPreview: string;
  visibility: 'public' | 'private';
  ownerUserId: string | null;
  canManage: boolean;
  kpLinkState: 'linked' | 'pending_review' | 'no_match' | 'unlinked';
  suggestedKpName: string;
  rawKpNames: string[];
  links: Array<{
    kpId: string;
    kpName: string;
    confidence: number;
    matchMethod: string;
    status: 'confirmed' | 'pending_review' | 'rejected';
    matchedTerm: string;
    updatedAt: string;
  }>;
  maxConfidence: number | null;
}

export interface KpLinkListResult {
  report: CourseMatchReport;
  totalFiltered: number;
  page: number;
  pageSize: number;
  items: KpLinkItemView[];
  chapters: Array<{ id: string; title: string }>;
}

export interface BatchKpMatchPreview {
  courseId: string;
  courseName: string;
  scope: LinkOwnershipScope;
  totalCandidates: number;
  skippedAlreadyConfirmed: number;
  localAutoConfirmCount: number;
  localPendingCount: number;
  aiCandidateCount: number;
  useAi: boolean;
  autoConfirmThreshold: number;
  batchSize: number;
  estimatedBatches: number;
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
  estimatedTotalTokens: number;
  provider: string;
  model: string;
  currency: string;
  estimatedCost: number | null;
  estimatedCostCny: number | null;
  estimatedCostUsd: number | null;
  pricingNote: string;
  localPreviewSamples: Array<{
    questionId: string;
    stemPreview: string;
    proposedKpName: string;
    confidence: number;
    status: 'confirmed' | 'pending_review';
    matchMethod: string;
  }>;
}

export interface BatchKpMatchJobView {
  id: string;
  courseId: string;
  userId: string;
  jobType: string;
  status: 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  totalItems: number;
  completedItems: number;
  failedItems: number;
  estimatedTokens: number;
  estimatedCostCny: number;
  estimatedCostUsd: number;
  actualTokens: number;
  actualCost: number;
  currency: string;
  provider: string;
  config: Record<string, unknown>;
  progress: {
    phase?: 'local' | 'ai' | 'done';
    cursor?: number;
    localConfirmed?: number;
    localPending?: number;
    aiConfirmed?: number;
    aiPending?: number;
    aiNoMatch?: number;
    skippedConfirmed?: number;
    failedQuestionIds?: string[];
    logs?: string[];
  };
  errorMessage: string;
  createdAt: string;
  updatedAt: string;
}

export interface AiBatchMatchCandidate {
  questionId: string;
  type: string;
  chapterTitle: string;
  stem: string;
  options: string[];
  answer: string;
  explanation: string;
}

export interface AiBatchMatchOutcome {
  matches: Array<{
    questionId: string;
    kpIndices: number[];
    confidence: number;
    reason?: string;
    noMatch?: boolean;
    suggestedKpName?: string;
  }>;
  tokensUsed?: number;
  costUsed?: number;
  currency?: string;
}

export type CustomAiBatchMatcherFn = (params: {
  courseName: string;
  kps: KPRecord[];
  candidates: AiBatchMatchCandidate[];
  signal: AbortSignal;
}) => Promise<AiBatchMatchOutcome>;

// Active abort controllers and pause/cancel flags for kp_smart_match batch jobs
const activeJobControl = new Map<
  string,
  { paused: boolean; cancelled: boolean; abortController: AbortController | null; promise: Promise<void> }
>();

function enforceScopePermission(user: AuthUser, requestedScope?: string): LinkOwnershipScope {
  if (user.role === 'admin') {
    if (requestedScope === 'private' || requestedScope === 'all' || requestedScope === 'public') {
      return requestedScope;
    }
    return 'public';
  }
  // Students may ONLY run batch matching on their own private questions!
  if (requestedScope && requestedScope !== 'private') {
    throw new HttpError(403, '仅超级管理员可批量匹配公共题库；普通学生仅可管理与匹配自己的私人题目', 'FORBIDDEN');
  }
  return 'private';
}

function buildScopeSql(user: AuthUser, scope: LinkOwnershipScope, alias = 'q'): { sql: string; params: string[] } {
  const p = alias ? `${alias}.` : '';
  if (scope === 'public') {
    return { sql: `${p}owner_user_id IS NULL`, params: [] };
  }
  if (scope === 'private') {
    return { sql: `${p}owner_user_id = ?`, params: [user.id] };
  }
  return { sql: `(${p}owner_user_id IS NULL OR ${p}owner_user_id = ?)`, params: [user.id] };
}

/**
 * Query questions & their KP associations for the Association Management Center.
 * Supports filtering by chapter, type, source, linkStatus, confidenceBand, ownership, and keyword.
 */
export function queryKpLinkManagementItems(
  user: AuthUser,
  courseId: string,
  filters: {
    chapterId?: string;
    type?: string;
    source?: string;
    linkStatus?: KpLinkFilterStatus;
    confidenceBand?: ConfidenceBand;
    ownership?: LinkOwnershipScope;
    keyword?: string;
    page?: number;
    pageSize?: number;
  } = {}
): KpLinkListResult {
  assertCourseAccess(user, courseId);

  const report = getCourseMatchReport(courseId, { userId: user.id });
  const ownership: LinkOwnershipScope =
    filters.ownership === 'public' || filters.ownership === 'private' ? filters.ownership : 'all';

  const conds: string[] = ['q.course_id = ?', validInScopeQuestionSql('q')];
  const params: Array<string | number> = [courseId];

  if (ownership === 'public') {
    conds.push('q.owner_user_id IS NULL');
  } else if (ownership === 'private') {
    conds.push('q.owner_user_id = ?');
    params.push(user.id);
  } else {
    conds.push('(q.owner_user_id IS NULL OR q.owner_user_id = ?)');
    params.push(user.id);
  }

  if (filters.chapterId && filters.chapterId !== 'all') {
    if (filters.chapterId === 'none') conds.push('q.chapter_id IS NULL');
    else {
      conds.push('q.chapter_id = ?');
      params.push(filters.chapterId);
    }
  }
  if (filters.type && filters.type !== 'all') {
    conds.push('q.type = ?');
    params.push(filters.type);
  }
  if (filters.source && filters.source !== 'all') {
    conds.push('q.source = ?');
    params.push(filters.source);
  }
  if (filters.keyword && filters.keyword.trim()) {
    conds.push('(q.stem LIKE ? OR q.knowledge_points_json LIKE ? OR q.suggested_kp_name LIKE ?)');
    const kw = `%${filters.keyword.trim()}%`;
    params.push(kw, kw, kw);
  }

  const rows = db
    .prepare(`
      SELECT q.id, q.course_id, q.chapter_id, COALESCE(c.title, '未关联章节') AS chapter_title,
             q.type, q.source, substr(q.stem, 1, 160) AS stem_preview,
             q.owner_user_id, q.knowledge_points_json,
             COALESCE(q.kp_link_state, 'unassessed') AS kp_link_state,
             COALESCE(q.suggested_kp_name, '') AS suggested_kp_name
      FROM questions q
      LEFT JOIN chapters c ON c.id = q.chapter_id
      WHERE ${conds.join(' AND ')}
      ORDER BY q.created_at DESC
    `)
    .all(...params) as Array<Record<string, unknown>>;

  const qIds = rows.map((r) => String(r.id));
  const linksByQ = new Map<string, KpLinkItemView['links']>();
  if (qIds.length > 0) {
    // Batch load in chunks of 400 to stay well below SQLite variable limits
    for (let i = 0; i < qIds.length; i += 400) {
      const slice = qIds.slice(i, i + 400);
      const linkRows = db
        .prepare(`
          SELECT qkp.question_id, qkp.kp_id, kp.name AS kp_name, qkp.confidence,
                 qkp.match_method, qkp.status, COALESCE(qkp.matched_term, '') AS matched_term, qkp.updated_at
          FROM question_knowledge_points qkp
          JOIN knowledge_points kp ON kp.id = qkp.kp_id
          WHERE qkp.question_id IN (${slice.map(() => '?').join(',')})
          ORDER BY CASE qkp.status WHEN 'confirmed' THEN 1 WHEN 'pending_review' THEN 2 ELSE 3 END, qkp.confidence DESC
        `)
        .all(...slice) as Array<Record<string, unknown>>;
      for (const lr of linkRows) {
        const qId = String(lr.question_id);
        const arr = linksByQ.get(qId) || [];
        arr.push({
          kpId: String(lr.kp_id),
          kpName: String(lr.kp_name),
          confidence: Number(lr.confidence || 0),
          matchMethod: String(lr.match_method || ''),
          status: String(lr.status) as 'confirmed' | 'pending_review' | 'rejected',
          matchedTerm: String(lr.matched_term || ''),
          updatedAt: String(lr.updated_at || ''),
        });
        linksByQ.set(qId, arr);
      }
    }
  }

  let items: KpLinkItemView[] = rows.map((r) => {
    const qId = String(r.id);
    const ownerUserId = r.owner_user_id ? String(r.owner_user_id) : null;
    const links = linksByQ.get(qId) || [];
    const hasConfirmed = links.some((l) => l.status === 'confirmed');
    const hasPending = links.some((l) => l.status === 'pending_review');
    const rawState = String(r.kp_link_state || 'unassessed');
    const kpLinkState: KpLinkItemView['kpLinkState'] = hasConfirmed
      ? 'linked'
      : hasPending
        ? 'pending_review'
        : rawState === 'no_match'
          ? 'no_match'
          : 'unlinked';

    const activeLinks = links.filter((l) => l.status === 'confirmed' || l.status === 'pending_review');
    const maxConfidence =
      activeLinks.length > 0 ? Math.max(...activeLinks.map((l) => l.confidence)) : null;

    return {
      questionId: qId,
      courseId: String(r.course_id),
      chapterId: r.chapter_id ? String(r.chapter_id) : null,
      chapterTitle: String(r.chapter_title || '未关联章节'),
      type: String(r.type),
      source: String(r.source || ''),
      stemPreview: String(r.stem_preview || ''),
      visibility: ownerUserId ? 'private' : 'public',
      ownerUserId,
      canManage: user.role === 'admin' || ownerUserId === user.id,
      kpLinkState,
      suggestedKpName: String(r.suggested_kp_name || ''),
      rawKpNames: safeJsonParse<string[]>(String(r.knowledge_points_json || '[]'), []),
      links,
      maxConfidence,
    };
  });

  // Apply linkStatus filter
  if (filters.linkStatus && filters.linkStatus !== 'all') {
    const target = filters.linkStatus;
    items = items.filter((it) => {
      if (target === 'confirmed') return it.kpLinkState === 'linked';
      return it.kpLinkState === target;
    });
  }

  // Apply confidenceBand filter
  if (filters.confidenceBand && filters.confidenceBand !== 'all') {
    const band = filters.confidenceBand;
    items = items.filter((it) => {
      if (it.maxConfidence === null) return false;
      if (band === 'high') return it.maxConfidence >= 0.82;
      if (band === 'medium') return it.maxConfidence >= 0.6 && it.maxConfidence < 0.82;
      return it.maxConfidence < 0.6;
    });
  }

  const totalFiltered = items.length;
  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = Math.max(10, Math.min(100, Number(filters.pageSize) || 30));
  const start = (page - 1) * pageSize;
  const paged = items.slice(start, start + pageSize);

  const chapters = db
    .prepare('SELECT id, title FROM chapters WHERE course_id = ? ORDER BY idx ASC')
    .all(courseId) as Array<{ id: string; title: string }>;

  return {
    report,
    totalFiltered,
    page,
    pageSize,
    items: paged,
    chapters,
  };
}

/**
 * Batch confirm or reject pending/candidate question <-> KP links with strict ownership checks
 * and downstream per-user mastery resync.
 */
export function batchUpdateKpLinksForUser(
  user: AuthUser,
  courseId: string,
  actions: Array<{ questionId: string; kpId: string; status: 'confirmed' | 'rejected' }>
): { updated: number; usersResynced: number; report: CourseMatchReport } {
  assertCourseAccess(user, courseId);
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new HttpError(400, '请至少选择一条待处理的知识点关联', 'VALIDATION_ERROR');
  }

  const affectedQuestionIds: string[] = [];
  let allPrivateOwned = true;
  const now = nowIso();

  const upsert = db.prepare(`
    INSERT INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, matched_term, reviewed_by_user_id, reviewed_at, created_at, updated_at)
    VALUES (?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?)
    ON CONFLICT(question_id, kp_id) DO UPDATE SET
      status = excluded.status,
      match_method = 'manual',
      confidence = CASE WHEN excluded.status = 'confirmed' THEN 1.0 ELSE question_knowledge_points.confidence END,
      reviewed_by_user_id = excluded.reviewed_by_user_id,
      reviewed_at = excluded.reviewed_at,
      updated_at = excluded.updated_at
  `);

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const act of actions) {
      if (!act.questionId || !act.kpId || (act.status !== 'confirmed' && act.status !== 'rejected')) continue;
      const qRow = assertQuestionManageable(act.questionId, user);
      if (String(qRow.course_id) !== courseId) {
        throw new HttpError(400, '题目不属于指定课程', 'COURSE_MISMATCH');
      }
      if (!qRow.owner_user_id) allPrivateOwned = false;
      upsert.run(
        act.questionId,
        act.kpId,
        act.status === 'confirmed' ? 1.0 : 0.0,
        act.status,
        act.status === 'confirmed' ? '人工确认' : '人工拒绝',
        user.id,
        now,
        now,
        now
      );
      syncQuestionKpLinkState(act.questionId);
      affectedQuestionIds.push(act.questionId);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  if (affectedQuestionIds.length > 0) {
    applyScopeRulesToCourseQuestions(courseId);
  }
  const resync = syncLearningDataAfterKpLinkChange(courseId, {
    questionIds: affectedQuestionIds,
    userId: user.id,
    isPrivateOnly: allPrivateOwned,
  });

  return {
    updated: affectedQuestionIds.length,
    usersResynced: resync.usersUpdated,
    report: getCourseMatchReport(courseId, { userId: user.id }),
  };
}

/**
 * Manually replace / set the exact confirmed KP list for a single question (or mark it as `no_match`).
 */
export function manualSetQuestionKpsForUser(
  user: AuthUser,
  questionId: string,
  payload: { kpIds: string[]; markNoMatch?: boolean; suggestedKpName?: string }
): { ok: true; kpIds: string[]; usersResynced: number; report: CourseMatchReport } {
  const qRow = assertQuestionManageable(questionId, user);
  const courseId = String(qRow.course_id);
  assertCourseAccess(user, courseId);

  const uniqueKpIds = Array.from(new Set((payload.kpIds || []).filter((x) => typeof x === 'string' && x.trim())));
  // Verify all requested KP IDs belong to this course
  if (uniqueKpIds.length > 0) {
    const validRows = db
      .prepare(`SELECT id FROM knowledge_points WHERE course_id = ? AND id IN (${uniqueKpIds.map(() => '?').join(',')})`)
      .all(courseId, ...uniqueKpIds) as Array<{ id: string }>;
    if (validRows.length !== uniqueKpIds.length) {
      throw new HttpError(400, '包含不属于本课程的知识点 ID', 'INVALID_KP_ID');
    }
  }

  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    // Remove previous confirmed/pending links not in the new set
    if (uniqueKpIds.length === 0) {
      db.prepare("DELETE FROM question_knowledge_points WHERE question_id = ? AND status IN ('confirmed', 'pending_review')").run(
        questionId
      );
    } else {
      db.prepare(
        `DELETE FROM question_knowledge_points
         WHERE question_id = ? AND status IN ('confirmed', 'pending_review') AND kp_id NOT IN (${uniqueKpIds.map(() => '?').join(',')})`
      ).run(questionId, ...uniqueKpIds);
    }

    const upsert = db.prepare(`
      INSERT INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, matched_term, reviewed_by_user_id, reviewed_at, created_at, updated_at)
      VALUES (?, ?, 1.0, 'manual', 'confirmed', '人工指定', ?, ?, ?, ?)
      ON CONFLICT(question_id, kp_id) DO UPDATE SET
        confidence = 1.0,
        match_method = 'manual',
        status = 'confirmed',
        matched_term = '人工指定',
        reviewed_by_user_id = excluded.reviewed_by_user_id,
        reviewed_at = excluded.reviewed_at,
        updated_at = excluded.updated_at
    `);
    for (const kpId of uniqueKpIds) {
      upsert.run(questionId, kpId, user.id, now, now, now);
    }

    syncQuestionKpLinkState(
      questionId,
      uniqueKpIds.length === 0 && Boolean(payload.markNoMatch),
      uniqueKpIds.length === 0 && payload.markNoMatch ? (payload.suggestedKpName || '').trim() : ''
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  applyScopeRulesToCourseQuestions(courseId);
  const resync = syncLearningDataAfterKpLinkChange(courseId, {
    questionIds: [questionId],
    userId: user.id,
    isPrivateOnly: Boolean(qRow.owner_user_id),
  });

  return {
    ok: true,
    kpIds: uniqueKpIds,
    usersResynced: resync.usersUpdated,
    report: getCourseMatchReport(courseId, { userId: user.id }),
  };
}

/**
 * Revoke an erroneous link (including previously confirmed links) and resync downstream mastery.
 */
export function revokeQuestionKpLinkForUser(
  user: AuthUser,
  questionId: string,
  kpId: string
): { ok: true; usersResynced: number; report: CourseMatchReport } {
  const qRow = assertQuestionManageable(questionId, user);
  const courseId = String(qRow.course_id);
  assertCourseAccess(user, courseId);

  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      UPDATE question_knowledge_points
      SET status = 'rejected', match_method = 'manual', matched_term = '人工撤销错误关联',
          reviewed_by_user_id = ?, reviewed_at = ?, updated_at = ?
      WHERE question_id = ? AND kp_id = ?
    `).run(user.id, now, now, questionId, kpId);
    syncQuestionKpLinkState(questionId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  applyScopeRulesToCourseQuestions(courseId);
  const resync = syncLearningDataAfterKpLinkChange(courseId, {
    questionIds: [questionId],
    userId: user.id,
    isPrivateOnly: Boolean(qRow.owner_user_id),
  });

  return {
    ok: true,
    usersResynced: resync.usersUpdated,
    report: getCourseMatchReport(courseId, { userId: user.id }),
  };
}

function selectBatchCandidates(
  user: AuthUser,
  courseId: string,
  options: {
    scope: LinkOwnershipScope;
    chapterId?: string;
    type?: string;
    source?: string;
    targetStatus?: 'unconfirmed' | 'unlinked' | 'pending_review' | 'no_match' | 'all_unconfirmed';
    questionIds?: string[];
  }
) {
  const scopeClause = buildScopeSql(user, options.scope, 'q');
  const conds: string[] = ['q.course_id = ?', scopeClause.sql, validInScopeQuestionSql('q')];
  const params: Array<string | number> = [courseId, ...scopeClause.params];

  if (options.chapterId && options.chapterId !== 'all') {
    if (options.chapterId === 'none') conds.push('q.chapter_id IS NULL');
    else {
      conds.push('q.chapter_id = ?');
      params.push(options.chapterId);
    }
  }
  if (options.type && options.type !== 'all') {
    conds.push('q.type = ?');
    params.push(options.type);
  }
  if (options.source && options.source !== 'all') {
    conds.push('q.source = ?');
    params.push(options.source);
  }
  if (options.questionIds && options.questionIds.length > 0) {
    const clean = Array.from(new Set(options.questionIds.filter(Boolean)));
    conds.push(`q.id IN (${clean.map(() => '?').join(',')})`);
    params.push(...clean);
  }

  const target = options.targetStatus || 'unconfirmed';
  if (target === 'unlinked') {
    conds.push(
      "NOT EXISTS (SELECT 1 FROM question_knowledge_points qkp WHERE qkp.question_id = q.id AND qkp.status IN ('confirmed', 'pending_review')) AND COALESCE(q.kp_link_state, 'unassessed') != 'no_match'"
    );
  } else if (target === 'pending_review') {
    conds.push(
      "EXISTS (SELECT 1 FROM question_knowledge_points qkp WHERE qkp.question_id = q.id AND qkp.status = 'pending_review') AND NOT EXISTS (SELECT 1 FROM question_knowledge_points q2 WHERE q2.question_id = q.id AND q2.status = 'confirmed')"
    );
  } else if (target === 'no_match') {
    conds.push(
      "COALESCE(q.kp_link_state, 'unassessed') = 'no_match' AND NOT EXISTS (SELECT 1 FROM question_knowledge_points q2 WHERE q2.question_id = q.id AND q2.status = 'confirmed')"
    );
  } else {
    // Default: protect already confirmed questions! Only touch unconfirmed questions.
    conds.push(
      "NOT EXISTS (SELECT 1 FROM question_knowledge_points qkp WHERE qkp.question_id = q.id AND qkp.status = 'confirmed')"
    );
  }

  const rows = db
    .prepare(`
      SELECT q.id, q.chapter_id, COALESCE(c.title, '未关联章节') AS chapter_title,
             q.type, q.source, q.stem, q.options_json, q.answer, q.concise_answer,
             q.explanation, q.knowledge_points_json, q.tags_json, q.specialty_tag, q.owner_user_id
      FROM questions q
      LEFT JOIN chapters c ON c.id = q.chapter_id
      WHERE ${conds.join(' AND ')}
      ORDER BY q.created_at ASC
    `)
    .all(...params) as Array<Record<string, unknown>>;

  return rows;
}

function estimateAiMatchingCost(params: {
  user: AuthUser;
  providerId?: string;
  modelName?: string;
  kpCount: number;
  aiCandidateCount: number;
  batchSize: number;
}) {
  let provider = 'deepseek';
  let model = 'deepseek-chat';
  try {
    const rt = resolveProviderRuntime({
      user: params.user,
      providerId: params.providerId,
      modelName: params.modelName,
      purpose: 'chat',
    });
    provider = rt.providerId;
    model = rt.modelName;
  } catch {
    // Fallback to configured default pricing info for preview even if key not yet configured
    provider = params.providerId || 'deepseek';
    model = params.modelName || (provider === 'gemini' ? 'gemini-2.5-flash' : 'deepseek-chat');
  }

  const batches = params.aiCandidateCount > 0 ? Math.ceil(params.aiCandidateCount / params.batchSize) : 0;
  // Prompt per batch: system + KP catalog (~28 tokens/KP) + questions (~165 tokens/question)
  const kpPromptTokens = Math.min(2600, 260 + params.kpCount * 28);
  const estimatedPromptTokens = batches * kpPromptTokens + params.aiCandidateCount * 165;
  const estimatedCompletionTokens = params.aiCandidateCount * 52 + batches * 40;
  const estimatedTotalTokens = estimatedPromptTokens + estimatedCompletionTokens;

  const pricing = findModelPricing(model, provider);
  const currency = pricing?.currency || (provider === 'gemini' ? 'USD' : 'CNY');
  const estimatedCost = pricing
    ? Number(
        (
          (estimatedPromptTokens * pricing.cacheMissPer1M + estimatedCompletionTokens * pricing.outputPer1M) /
          1_000_000
        ).toFixed(6)
      )
    : null;

  return {
    provider,
    model,
    currency,
    estimatedBatches: batches,
    estimatedPromptTokens,
    estimatedCompletionTokens,
    estimatedTotalTokens,
    estimatedCost,
    estimatedCostCny: currency === 'CNY' ? estimatedCost : null,
    estimatedCostUsd: currency === 'USD' ? estimatedCost : null,
    pricingNote: pricing
      ? `按当前模型 ${model}（${currency}）参考价估算（未计缓存命中折扣，实际费用可能更低）`
      : `未配置模型 ${model} 单价，仅估算 Token 用量`,
  };
}

/**
 * Dry-run preview for Tiered Smart KP Matching:
 * simulates local zero-cost rule matching first and estimates exact AI tokens & CNY/USD cost for remaining items!
 */
export function previewBatchKpMatch(
  user: AuthUser,
  courseId: string,
  options: {
    scope?: string;
    chapterId?: string;
    type?: string;
    source?: string;
    targetStatus?: 'unconfirmed' | 'unlinked' | 'pending_review' | 'no_match';
    questionIds?: string[];
    useAi?: boolean;
    autoConfirmThreshold?: number;
    batchSize?: number;
    providerId?: string;
    modelName?: string;
  } = {}
): BatchKpMatchPreview {
  assertCourseAccess(user, courseId);
  const scope = enforceScopePermission(user, options.scope);
  const course = db.prepare('SELECT id, name FROM courses WHERE id = ?').get(courseId) as
    | { id: string; name: string }
    | undefined;
  if (!course) throw new HttpError(404, '课程不存在', 'NOT_FOUND');

  const autoConfirmThreshold = Math.max(0.65, Math.min(0.98, Number(options.autoConfirmThreshold) || 0.8));
  const batchSize = Math.max(2, Math.min(15, Number(options.batchSize) || 8));
  const useAi = options.useAi !== false;

  const ctx = loadCourseMatchContext(courseId, user.id);
  const candidates = selectBatchCandidates(user, courseId, {
    scope,
    chapterId: options.chapterId,
    type: options.type,
    source: options.source,
    targetStatus: options.targetStatus,
    questionIds: options.questionIds,
  });

  // Count already-confirmed questions in same scope (protected from redundant matching!)
  const scopeSql = buildScopeSql(user, scope, 'q');
  const skippedAlreadyConfirmed = (
    db
      .prepare(`
        SELECT COUNT(DISTINCT q.id) AS c
        FROM questions q
        JOIN question_knowledge_points qkp ON qkp.question_id = q.id AND qkp.status = 'confirmed'
        WHERE q.course_id = ? AND ${scopeSql.sql} AND ${validInScopeQuestionSql('q')}
      `)
      .get(courseId, ...scopeSql.params) as { c: number }
  ).c;

  let localAutoConfirmCount = 0;
  let localPendingCount = 0;
  let aiCandidateCount = 0;
  const localPreviewSamples: BatchKpMatchPreview['localPreviewSamples'] = [];

  for (const row of candidates) {
    const matches = matchQuestionToKPs(
      {
        id: String(row.id),
        chapterId: row.chapter_id ? String(row.chapter_id) : null,
        stem: String(row.stem || ''),
        options: safeJsonParse<string[]>(String(row.options_json || '[]'), []),
        answer: String(row.answer || ''),
        conciseAnswer: String(row.concise_answer || ''),
        explanation: String(row.explanation || ''),
        knowledgePoints: safeJsonParse<string[]>(String(row.knowledge_points_json || '[]'), []),
        tags: safeJsonParse<string[]>(String(row.tags_json || '[]'), []),
        specialtyTag: String(row.specialty_tag || ''),
      },
      ctx.kps,
      { exemplars: ctx.exemplars, autoConfirmThreshold }
    );

    if (matches.length > 0 && matches.some((m) => m.status === 'confirmed')) {
      localAutoConfirmCount += 1;
      if (localPreviewSamples.length < 10) {
        const top = matches[0];
        localPreviewSamples.push({
          questionId: String(row.id),
          stemPreview: String(row.stem || '').slice(0, 80),
          proposedKpName: top.kpName,
          confidence: top.confidence,
          status: top.status,
          matchMethod: top.matchMethod,
        });
      }
    } else if (matches.length > 0) {
      localPendingCount += 1;
      if (useAi) aiCandidateCount += 1; // Medium/low local candidates can optionally be refined by AI
      if (localPreviewSamples.length < 10) {
        const top = matches[0];
        localPreviewSamples.push({
          questionId: String(row.id),
          stemPreview: String(row.stem || '').slice(0, 80),
          proposedKpName: top.kpName,
          confidence: top.confidence,
          status: top.status,
          matchMethod: top.matchMethod,
        });
      }
    } else {
      aiCandidateCount += 1;
    }
  }

  const effectiveAiCount = useAi ? aiCandidateCount : 0;
  const costEst = estimateAiMatchingCost({
    user,
    providerId: options.providerId,
    modelName: options.modelName,
    kpCount: ctx.kps.length,
    aiCandidateCount: effectiveAiCount,
    batchSize,
  });

  return {
    courseId,
    courseName: course.name,
    scope,
    totalCandidates: candidates.length,
    skippedAlreadyConfirmed,
    localAutoConfirmCount,
    localPendingCount,
    aiCandidateCount: effectiveAiCount,
    useAi,
    autoConfirmThreshold,
    batchSize,
    ...costEst,
    localPreviewSamples,
  };
}

function serializeBatchJobRow(r: Record<string, unknown>): BatchKpMatchJobView {
  return {
    id: String(r.id),
    courseId: String(r.course_id),
    userId: String(r.user_id || ''),
    jobType: String(r.job_type),
    status: String(r.status) as BatchKpMatchJobView['status'],
    totalItems: Number(r.total_items || 0),
    completedItems: Number(r.completed_items || 0),
    failedItems: Number(r.failed_items || 0),
    estimatedTokens: Number(r.estimated_tokens || 0),
    estimatedCostCny: Number(r.estimated_cost_cny || 0),
    estimatedCostUsd: Number(r.estimated_cost_usd || 0),
    actualTokens: Number(r.actual_tokens || 0),
    actualCost: Number(r.actual_cost || 0),
    currency: String(r.currency || 'CNY'),
    provider: String(r.provider || ''),
    config: safeJsonParse<Record<string, unknown>>(String(r.config_json || '{}'), {}),
    progress: safeJsonParse<BatchKpMatchJobView['progress']>(String(r.progress_json || '{}'), {}),
    errorMessage: String(r.error_message || ''),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function listKpMatchJobsForUser(user: AuthUser, courseId: string): BatchKpMatchJobView[] {
  assertCourseAccess(user, courseId);
  const rows =
    user.role === 'admin'
      ? (db
          .prepare(
            "SELECT * FROM batch_jobs WHERE course_id = ? AND job_type = 'kp_smart_match' ORDER BY created_at DESC LIMIT 20"
          )
          .all(courseId) as Array<Record<string, unknown>>)
      : (db
          .prepare(
            "SELECT * FROM batch_jobs WHERE course_id = ? AND job_type = 'kp_smart_match' AND user_id = ? ORDER BY created_at DESC LIMIT 20"
          )
          .all(courseId, user.id) as Array<Record<string, unknown>>);
  return rows.map(serializeBatchJobRow);
}

async function defaultAiBatchMatcher(params: {
  user: AuthUser;
  courseId: string;
  jobId: string;
  courseName: string;
  examScopeSummary: string;
  kps: KPRecord[];
  candidates: AiBatchMatchCandidate[];
  providerId?: string;
  modelName?: string;
  signal: AbortSignal;
}): Promise<AiBatchMatchOutcome> {
  const kpList = params.kps
    .map(
      (k, idx) =>
        `[${idx}] ${k.name}${k.chapter_title ? `（${k.chapter_title}）` : ''}${k.aliases.length > 0 ? ` | 别名: ${k.aliases.slice(0, 5).join('/')}` : ''}${k.summary ? ` | 要点: ${k.summary.slice(0, 60)}` : ''}`
    )
    .join('\n');

  const qList = params.candidates
    .map((q) => {
      const opts = q.options.length > 0 ? `\n  选项: ${q.options.slice(0, 5).join(' / ')}` : '';
      const ans = q.answer ? `\n  参考答案: ${q.answer.slice(0, 120)}` : '';
      const exp = q.explanation ? `\n  解析: ${q.explanation.slice(0, 160)}` : '';
      return `- questionId: ${q.questionId} | 章节: ${q.chapterTitle} | 题型: ${q.type}\n  题干: ${q.stem.slice(0, 260)}${opts}${ans}${exp}`;
    })
    .join('\n\n');

  const resp = await invokeUnifiedChat(
    [
      {
        role: 'system',
        content:
          '你是严谨的大学课程教研专家。任务是将题目精准关联到最匹配的考纲知识点。严禁为了提高关联率而强行匹配错误或牵强的知识点！如果课程知识点列表中确实没有合适知识点，必须返回 kpIndices: [], noMatch: true 并给出简短 suggestedKpName。',
      },
      {
        role: 'user',
        content: `课程：《${params.courseName}》
考纲重点摘要：${params.examScopeSummary || '无'}

【课程知识点列表】
${kpList}

【待匹配题目列表】
${qList}

请严格返回 JSON：
{
  "matches": [
    {
      "questionId": "题目ID",
      "kpIndices": [0],
      "confidence": 0.88,
      "reason": "简短匹配依据（不超过25字）",
      "noMatch": false,
      "suggestedKpName": ""
    }
  ]
}
规则：
1. 每题最多关联 1~2 个核心知识点，confidence 范围 0~1；
2. 语义高度明确时 confidence >= 0.82；存在一定歧义或间接相关时 confidence 0.55~0.80；
3. 若确实无合适知识点，设 kpIndices: [], confidence: 0, noMatch: true, suggestedKpName: "建议补充的知识点名称"。`,
      },
    ],
    {
      user: params.user,
      providerId: params.providerId,
      modelName: params.modelName,
      purpose: 'chat',
      jsonMode: true,
      temperature: 0.1,
      maxTokens: Math.min(3200, Math.max(800, params.candidates.length * 180)),
      signal: params.signal,
      usageContext: {
        userId: params.user.id,
        feature: 'kp_extract',
        courseId: params.courseId,
        jobId: params.jobId,
      },
    }
  );

  const parsed = extractJsonFromLLM<{
    matches?: Array<{
      questionId: string;
      kpIndices: number[];
      confidence: number;
      reason?: string;
      noMatch?: boolean;
      suggestedKpName?: string;
    }>;
  }>(resp.content);

  return {
    matches: Array.isArray(parsed.matches) ? parsed.matches : [],
    tokensUsed: resp.usage?.totalTokens ?? 0,
    costUsed: resp.usage?.estimatedCost ?? 0,
    currency: resp.usage?.currency || (resp.providerId === 'gemini' ? 'USD' : 'CNY'),
  };
}

function getJobAndAssertPermission(user: AuthUser, jobId: string): Record<string, unknown> {
  const job = db.prepare("SELECT * FROM batch_jobs WHERE id = ? AND job_type = 'kp_smart_match'").get(jobId) as
    | Record<string, unknown>
    | undefined;
  if (!job) throw new HttpError(404, '批量关联任务不存在', 'NOT_FOUND');
  assertCourseAccess(user, String(job.course_id));
  if (user.role !== 'admin' && String(job.user_id) !== user.id) {
    throw new HttpError(403, '无权操作其他用户的批量关联任务', 'FORBIDDEN');
  }
  return job;
}

async function runBatchKpMatchJobInternal(
  jobId: string,
  user: AuthUser,
  customAiMatcher?: CustomAiBatchMatcherFn
): Promise<void> {
  const job = db.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
  if (!job) return;

  const courseId = String(job.course_id);
  const course = db.prepare('SELECT id, name, exam_scope_summary FROM courses WHERE id = ?').get(courseId) as
    | { id: string; name: string; exam_scope_summary: string }
    | undefined;
  if (!course) return;

  const config = safeJsonParse<{
    scope: LinkOwnershipScope;
    questionIds: string[];
    useAi: boolean;
    autoConfirmThreshold: number;
    batchSize: number;
    providerId?: string;
    modelName?: string;
  }>(String(job.config_json || '{}'), {
    scope: 'public',
    questionIds: [],
    useAi: true,
    autoConfirmThreshold: 0.82,
    batchSize: 8,
  });

  const progress: Required<BatchKpMatchJobView['progress']> = {
    phase: 'local',
    cursor: 0,
    localConfirmed: 0,
    localPending: 0,
    aiConfirmed: 0,
    aiPending: 0,
    aiNoMatch: 0,
    skippedConfirmed: 0,
    failedQuestionIds: [],
    logs: [],
    ...safeJsonParse<BatchKpMatchJobView['progress']>(String(job.progress_json || '{}'), {}),
  };

  let completedItems = Number(job.completed_items || 0);
  let failedItems = Number(job.failed_items || 0);
  let actualTokens = Number(job.actual_tokens || 0);
  let actualCost = Number(job.actual_cost || 0);
  let currency = String(job.currency || 'CNY');

  const ctrl = activeJobControl.get(jobId);
  db.prepare("UPDATE batch_jobs SET status = 'running', error_message = '', updated_at = ? WHERE id = ?").run(
    nowIso(),
    jobId
  );

  const ctx = loadCourseMatchContext(courseId, user.id);
  if (ctx.kps.length === 0) {
    db.prepare("UPDATE batch_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?").run(
      '课程尚无知识点体系，无法执行关联',
      nowIso(),
      jobId
    );
    return;
  }

  const upsertStmt = db.prepare(`
    INSERT INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, matched_term, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(question_id, kp_id) DO UPDATE SET
      confidence = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status = 'confirmed' THEN question_knowledge_points.confidence ELSE excluded.confidence END,
      match_method = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status = 'confirmed' THEN question_knowledge_points.match_method ELSE excluded.match_method END,
      status = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status IN ('confirmed', 'rejected') THEN question_knowledge_points.status ELSE excluded.status END,
      matched_term = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status = 'confirmed' THEN question_knowledge_points.matched_term ELSE excluded.matched_term END,
      updated_at = excluded.updated_at
  `);

  const targetIds = config.questionIds || [];
  const touchedIds: string[] = [];

  // Helper to persist checkpoint
  const persistState = (status?: BatchKpMatchJobView['status'], errorMsg = '') => {
    db.prepare(`
      UPDATE batch_jobs
      SET status = COALESCE(?, status),
          completed_items = ?,
          failed_items = ?,
          actual_tokens = ?,
          actual_cost = ?,
          currency = ?,
          progress_json = ?,
          error_message = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      status || null,
      completedItems,
      failedItems,
      actualTokens,
      Number(actualCost.toFixed(6)),
      currency,
      JSON.stringify(progress),
      errorMsg,
      nowIso(),
      jobId
    );
  };

  // Load candidate question details
  const rowsById = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < targetIds.length; i += 400) {
    const slice = targetIds.slice(i, i + 400);
    const rows = db
      .prepare(`
        SELECT q.id, q.chapter_id, COALESCE(c.title, '未关联章节') AS chapter_title,
               q.type, q.stem, q.options_json, q.answer, q.concise_answer,
               q.explanation, q.knowledge_points_json, q.tags_json, q.specialty_tag, q.owner_user_id
        FROM questions q
        LEFT JOIN chapters c ON c.id = q.chapter_id
        WHERE q.id IN (${slice.map(() => '?').join(',')})
      `)
      .all(...slice) as Array<Record<string, unknown>>;
    for (const r of rows) rowsById.set(String(r.id), r);
  }

  // Process in chunks starting from progress.cursor
  const stepSize = Math.max(2, Math.min(15, config.batchSize || 8));

  for (let idx = progress.cursor; idx < targetIds.length; idx += stepSize) {
    if (ctrl?.cancelled) {
      persistState('cancelled', '用户已取消任务');
      break;
    }
    if (ctrl?.paused) {
      persistState('paused', '');
      break;
    }

    const chunkIds = targetIds.slice(idx, idx + stepSize);
    const aiBatch: AiBatchMatchCandidate[] = [];
    const now = nowIso();

    // Tier 1: Deterministic local matching first (zero AI tokens!)
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const qId of chunkIds) {
        const row = rowsById.get(qId);
        if (!row) {
          completedItems += 1;
          continue;
        }
        // Strictly protect already confirmed questions
        const hasConfirmed = db
          .prepare("SELECT 1 FROM question_knowledge_points WHERE question_id = ? AND status = 'confirmed' LIMIT 1")
          .get(qId);
        if (hasConfirmed) {
          progress.skippedConfirmed += 1;
          completedItems += 1;
          continue;
        }

        const localMatches = matchQuestionToKPs(
          {
            id: qId,
            chapterId: row.chapter_id ? String(row.chapter_id) : null,
            stem: String(row.stem || ''),
            options: safeJsonParse<string[]>(String(row.options_json || '[]'), []),
            answer: String(row.answer || ''),
            conciseAnswer: String(row.concise_answer || ''),
            explanation: String(row.explanation || ''),
            knowledgePoints: safeJsonParse<string[]>(String(row.knowledge_points_json || '[]'), []),
            tags: safeJsonParse<string[]>(String(row.tags_json || '[]'), []),
            specialtyTag: String(row.specialty_tag || ''),
          },
          ctx.kps,
          { exemplars: ctx.exemplars, autoConfirmThreshold: config.autoConfirmThreshold }
        );

        const localHasConfirmed = localMatches.some((m) => m.status === 'confirmed');
        if (localHasConfirmed) {
          for (const m of localMatches) {
            upsertStmt.run(qId, m.kpId, m.confidence, m.matchMethod, m.status, m.matchedTerm, now, now);
          }
          syncQuestionKpLinkState(qId);
          touchedIds.push(qId);
          progress.localConfirmed += 1;
          completedItems += 1;
        } else {
          if (localMatches.length > 0) {
            for (const m of localMatches) {
              upsertStmt.run(qId, m.kpId, m.confidence, m.matchMethod, 'pending_review', m.matchedTerm, now, now);
            }
            syncQuestionKpLinkState(qId);
            touchedIds.push(qId);
            progress.localPending += 1;
          }
          if (config.useAi) {
            aiBatch.push({
              questionId: qId,
              type: String(row.type || ''),
              chapterTitle: String(row.chapter_title || '未关联章节'),
              stem: String(row.stem || ''),
              options: safeJsonParse<string[]>(String(row.options_json || '[]'), []),
              answer: String(row.answer || row.concise_answer || ''),
              explanation: String(row.explanation || ''),
            });
          } else {
            if (localMatches.length === 0) syncQuestionKpLinkState(qId, false);
            completedItems += 1;
          }
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    // Tier 2: AI semantic matching ONLY for candidates not confidently matched locally
    if (aiBatch.length > 0 && config.useAi) {
      if (ctrl?.cancelled) {
        persistState('cancelled', '用户已取消任务');
        break;
      }
      if (ctrl?.paused) {
        persistState('paused', '');
        break;
      }

      progress.phase = 'ai';
      const abortController = new AbortController();
      if (ctrl) ctrl.abortController = abortController;

      try {
        const outcome = customAiMatcher
          ? await customAiMatcher({
              courseName: course.name,
              kps: ctx.kps,
              candidates: aiBatch,
              signal: abortController.signal,
            })
          : await defaultAiBatchMatcher({
              user,
              courseId,
              jobId,
              courseName: course.name,
              examScopeSummary: course.exam_scope_summary || '',
              kps: ctx.kps,
              candidates: aiBatch,
              providerId: config.providerId,
              modelName: config.modelName,
              signal: abortController.signal,
            });

        if (ctrl?.cancelled) {
          persistState('cancelled', '用户已取消任务');
          break;
        }

        actualTokens += Number(outcome.tokensUsed || 0);
        actualCost += Number(outcome.costUsed || 0);
        if (outcome.currency) currency = outcome.currency;

        const matchMap = new Map(outcome.matches.map((m) => [m.questionId, m]));
        const aiNow = nowIso();

        db.exec('BEGIN IMMEDIATE');
        try {
          for (const cand of aiBatch) {
            const m = matchMap.get(cand.questionId);
            // Re-verify human protection right before writing
            const alreadyConfirmed = db
              .prepare("SELECT 1 FROM question_knowledge_points WHERE question_id = ? AND status = 'confirmed' LIMIT 1")
              .get(cand.questionId);
            if (alreadyConfirmed) {
              completedItems += 1;
              continue;
            }

            const kpIndices = Array.isArray(m?.kpIndices) ? m!.kpIndices : [];
            const conf = Math.max(0, Math.min(1, Number(m?.confidence || 0)));

            if (!m || m.noMatch || kpIndices.length === 0 || conf < 0.5) {
              syncQuestionKpLinkState(cand.questionId, true, (m?.suggestedKpName || '').trim());
              progress.aiNoMatch += 1;
              completedItems += 1;
              continue;
            }

            const status: 'confirmed' | 'pending_review' = conf >= config.autoConfirmThreshold ? 'confirmed' : 'pending_review';
            let linkedAny = false;
            for (const kIdx of kpIndices.slice(0, 2)) {
              const kp = ctx.kps[kIdx];
              if (!kp) continue;
              upsertStmt.run(
                cand.questionId,
                kp.id,
                Number(conf.toFixed(2)),
                'ai_semantic',
                status,
                (m.reason || 'AI语义匹配').slice(0, 80),
                aiNow,
                aiNow
              );
              linkedAny = true;
            }
            if (linkedAny) {
              syncQuestionKpLinkState(cand.questionId);
              touchedIds.push(cand.questionId);
              if (status === 'confirmed') progress.aiConfirmed += 1;
              else progress.aiPending += 1;
            } else {
              syncQuestionKpLinkState(cand.questionId, true, (m.suggestedKpName || '').trim());
              progress.aiNoMatch += 1;
            }
            completedItems += 1;
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }

        progress.logs.push(
          `批次 ${Math.floor(idx / stepSize) + 1}：本地直连 + AI 语义分析完成 ${aiBatch.length} 题`
        );
      } catch (err) {
        if (ctrl?.cancelled || abortController.signal.aborted) {
          persistState('cancelled', '用户已取消任务');
          break;
        }
        const errMsg = (err as Error).message || 'AI 批次调用失败';
        for (const cand of aiBatch) {
          if (!progress.failedQuestionIds.includes(cand.questionId)) {
            progress.failedQuestionIds.push(cand.questionId);
          }
        }
        failedItems = progress.failedQuestionIds.length;
        progress.logs.push(`批次 ${Math.floor(idx / stepSize) + 1} 失败（可重试）：${errMsg}`);
        progress.cursor = idx + stepSize;
        persistState('failed', errMsg);
        if (touchedIds.length > 0) {
          applyScopeRulesToCourseQuestions(courseId);
          syncLearningDataAfterKpLinkChange(courseId, {
            questionIds: touchedIds,
            userId: user.id,
            isPrivateOnly: config.scope === 'private',
          });
        }
        return;
      } finally {
        if (ctrl) ctrl.abortController = null;
      }
    } else {
      progress.logs.push(`批次 ${Math.floor(idx / stepSize) + 1}：本地规则完成 ${chunkIds.length} 题（0 Token）`);
    }

    progress.cursor = idx + stepSize;
    persistState();
  }

  // Re-sync affected users' mastery & scope rules
  if (touchedIds.length > 0) {
    applyScopeRulesToCourseQuestions(courseId);
    syncLearningDataAfterKpLinkChange(courseId, {
      questionIds: touchedIds,
      userId: user.id,
      isPrivateOnly: config.scope === 'private',
    });
  }

  if (!ctrl?.cancelled && !ctrl?.paused) {
    progress.phase = 'done';
    persistState('completed', '');
  }
}

export function startBatchKpMatchJob(
  user: AuthUser,
  courseId: string,
  options: {
    scope?: string;
    chapterId?: string;
    type?: string;
    source?: string;
    targetStatus?: 'unconfirmed' | 'unlinked' | 'pending_review' | 'no_match';
    questionIds?: string[];
    useAi?: boolean;
    autoConfirmThreshold?: number;
    batchSize?: number;
    providerId?: string;
    modelName?: string;
    customAiMatcher?: CustomAiBatchMatcherFn;
  } = {}
): { job: BatchKpMatchJobView; donePromise: Promise<void> } {
  const preview = previewBatchKpMatch(user, courseId, options);
  const candidates = selectBatchCandidates(user, courseId, {
    scope: preview.scope,
    chapterId: options.chapterId,
    type: options.type,
    source: options.source,
    targetStatus: options.targetStatus,
    questionIds: options.questionIds,
  });

  if (candidates.length === 0) {
    throw new HttpError(400, '当前筛选条件下没有待匹配的未确认题目', 'NO_CANDIDATES');
  }

  const jobId = uid();
  const now = nowIso();
  const config = {
    scope: preview.scope,
    questionIds: candidates.map((c) => String(c.id)),
    useAi: preview.useAi,
    autoConfirmThreshold: preview.autoConfirmThreshold,
    batchSize: preview.batchSize,
    providerId: options.providerId || preview.provider,
    modelName: options.modelName || preview.model,
  };

  db.prepare(`
    INSERT INTO batch_jobs (
      id, course_id, user_id, job_type, status, total_items, completed_items, failed_items,
      estimated_tokens, estimated_cost_cny, estimated_cost_usd, actual_tokens, actual_cost,
      currency, provider, config_json, progress_json, error_message, created_at, updated_at
    )
    VALUES (?, ?, ?, 'kp_smart_match', 'pending', ?, 0, 0, ?, ?, ?, 0, 0, ?, ?, ?, ?, '', ?, ?)
  `).run(
    jobId,
    courseId,
    user.id,
    candidates.length,
    preview.estimatedTotalTokens,
    preview.estimatedCostCny || 0,
    preview.estimatedCostUsd || 0,
    preview.currency,
    preview.provider,
    JSON.stringify(config),
    JSON.stringify({
      phase: 'local',
      cursor: 0,
      localConfirmed: 0,
      localPending: 0,
      aiConfirmed: 0,
      aiPending: 0,
      aiNoMatch: 0,
      skippedConfirmed: 0,
      failedQuestionIds: [],
      logs: [],
    }),
    now,
    now
  );

  const ctrl = { paused: false, cancelled: false, abortController: null as AbortController | null, promise: Promise.resolve() };
  activeJobControl.set(jobId, ctrl);

  const donePromise = (async () => {
    try {
      await runBatchKpMatchJobInternal(jobId, user, options.customAiMatcher);
    } finally {
      activeJobControl.delete(jobId);
    }
  })();
  ctrl.promise = donePromise;

  const row = db.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return { job: serializeBatchJobRow(row), donePromise };
}

export function pauseBatchKpMatchJob(user: AuthUser, jobId: string): BatchKpMatchJobView {
  getJobAndAssertPermission(user, jobId);
  const ctrl = activeJobControl.get(jobId);
  if (ctrl) ctrl.paused = true;
  db.prepare("UPDATE batch_jobs SET status = 'paused', updated_at = ? WHERE id = ? AND status IN ('pending', 'running')").run(
    nowIso(),
    jobId
  );
  const row = db.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return serializeBatchJobRow(row);
}

export function cancelBatchKpMatchJob(user: AuthUser, jobId: string): BatchKpMatchJobView {
  getJobAndAssertPermission(user, jobId);
  const ctrl = activeJobControl.get(jobId);
  if (ctrl) {
    ctrl.cancelled = true;
    ctrl.abortController?.abort();
  }
  db.prepare(
    "UPDATE batch_jobs SET status = 'cancelled', error_message = '用户已取消任务', updated_at = ? WHERE id = ? AND status IN ('pending', 'running', 'paused')"
  ).run(nowIso(), jobId);
  const row = db.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return serializeBatchJobRow(row);
}

export function resumeBatchKpMatchJob(
  user: AuthUser,
  jobId: string,
  customAiMatcher?: CustomAiBatchMatcherFn
): { job: BatchKpMatchJobView; donePromise: Promise<void> } {
  const job = getJobAndAssertPermission(user, jobId);
  if (!['paused', 'failed'].includes(String(job.status))) {
    throw new HttpError(400, '仅暂停或失败的任务支持继续/恢复执行', 'INVALID_STATE');
  }
  if (activeJobControl.has(jobId)) {
    throw new HttpError(409, '任务正在执行中', 'JOB_RUNNING');
  }

  const ctrl = { paused: false, cancelled: false, abortController: null as AbortController | null, promise: Promise.resolve() };
  activeJobControl.set(jobId, ctrl);

  const donePromise = (async () => {
    try {
      await runBatchKpMatchJobInternal(jobId, user, customAiMatcher);
    } finally {
      activeJobControl.delete(jobId);
    }
  })();
  ctrl.promise = donePromise;
  const row = db.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return { job: serializeBatchJobRow(row), donePromise };
}

/**
 * Retry ONLY the failed questions from a failed/completed batch job without re-running succeeded items!
 */
export function retryFailedKpMatchJob(
  user: AuthUser,
  jobId: string,
  customAiMatcher?: CustomAiBatchMatcherFn
): { job: BatchKpMatchJobView; donePromise: Promise<void> } {
  const job = getJobAndAssertPermission(user, jobId);
  const progress = safeJsonParse<BatchKpMatchJobView['progress']>(String(job.progress_json || '{}'), {});
  const config = safeJsonParse<Record<string, unknown>>(String(job.config_json || '{}'), {});
  const failedIds = Array.isArray(progress.failedQuestionIds) ? progress.failedQuestionIds : [];

  if (failedIds.length === 0) {
    throw new HttpError(400, '该任务没有需要重试的失败题目', 'NO_FAILED_ITEMS');
  }

  return startBatchKpMatchJob(user, String(job.course_id), {
    scope: String(config.scope || 'public'),
    questionIds: failedIds,
    useAi: config.useAi !== false,
    autoConfirmThreshold: Number(config.autoConfirmThreshold) || 0.82,
    batchSize: Number(config.batchSize) || 8,
    providerId: typeof config.providerId === 'string' ? config.providerId : undefined,
    modelName: typeof config.modelName === 'string' ? config.modelName : undefined,
    customAiMatcher,
  });
}

/**
 * Rematch a single question (local first, optional AI fallback) with strict permission & manual-override control.
 */
export async function rematchSingleQuestionForUser(
  user: AuthUser,
  questionId: string,
  options: { useAi?: boolean; providerId?: string; modelName?: string; customAiMatcher?: CustomAiBatchMatcherFn } = {}
): Promise<{ ok: true; report: CourseMatchReport; jobId?: string }> {
  const qRow = assertQuestionManageable(questionId, user);
  const courseId = String(qRow.course_id);
  assertCourseAccess(user, courseId);

  // Clear non-manual / rejected / pending links for this single question so it gets freshly re-evaluated
  db.prepare("DELETE FROM question_knowledge_points WHERE question_id = ? AND match_method != 'manual'").run(questionId);
  db.prepare("UPDATE questions SET kp_link_state = 'unassessed', suggested_kp_name = '' WHERE id = ?").run(questionId);

  const { job, donePromise } = startBatchKpMatchJob(user, courseId, {
    scope: qRow.owner_user_id ? 'private' : 'public',
    questionIds: [questionId],
    useAi: options.useAi === true,
    providerId: options.providerId,
    modelName: options.modelName,
    customAiMatcher: options.customAiMatcher,
  });
  await donePromise;

  return {
    ok: true,
    jobId: job.id,
    report: getCourseMatchReport(courseId, { userId: user.id }),
  };
}
