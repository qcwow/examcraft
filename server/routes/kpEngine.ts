import { Router } from 'express';
import { db, uid, nowIso, safeJsonParse, DB_PATH } from '../db.ts';
import {
  syncCourseCanonicalKPs,
  batchMatchCourseQuestions,
  getCourseMatchReport,
  autoLinkQuestion,
} from '../services/kpMatcher.ts';
import {
  batchUpdateKpLinksForUser,
  cancelBatchKpMatchJob,
  listKpMatchJobsForUser,
  manualSetQuestionKpsForUser,
  pauseBatchKpMatchJob,
  previewBatchKpMatch,
  queryKpLinkManagementItems,
  rematchSingleQuestionForUser,
  resumeBatchKpMatchJob,
  retryFailedKpMatchJob,
  revokeQuestionKpLinkForUser,
  startBatchKpMatchJob,
  type ConfidenceBand,
  type KpLinkFilterStatus,
  type LinkOwnershipScope,
} from '../services/kpBatchMatcher.service.ts';
import { recomputeCourseMastery, recomputeCourseMasteryForAllUsers, getMasteryDetailFromRow } from '../services/mastery.ts';
import {
  syncCourseDefaultScopeRules,
  applyScopeRulesToCourseQuestions,
  serializeScopeRule,
  buildScopePromptInstruction,
  type ScopeStatus,
} from '../services/scopeEngine.ts';
import { analyzeBankHealth, deduplicateCourseQuestions, computeStemHash } from '../services/bankHealth.ts';
import {
  inspectChoiceQuestion,
  previewChoiceGradeImpact,
  repairChoiceQuestionsByAdmin,
  rollbackChoiceQuestionsByAdmin,
  scanQuestionBankChoiceQuality,
} from '../services/choiceOptionQuality.ts';
import { createConsistentBackup } from '../migrations.ts';
import { chatJSON, QUESTION_TYPE_LABELS, STEM_SYSTEM_PROMPT } from '../services/llm.ts';
import { buildCourseContext } from '../services/courseContext.ts';
import { getReqUser, getReqUserId, requireAdmin } from '../shared/authContext.ts';
import { assertCourseAccess } from '../services/coursePermissions.ts';
import { getClientIp, getClientUserAgent, logSecurityAudit } from '../services/securityAudit.ts';

const router = Router();

// ===== 1. KNOWLEDGE POINT ASSOCIATION & TAXONOMY ENGINE =====

router.get('/course/:courseId/report', (req, res, next) => {
  try {
    const user = getReqUser(req);
    assertCourseAccess(user, req.params.courseId);
    res.json(getCourseMatchReport(req.params.courseId, { userId: user.id }));
  } catch (err) {
    next(err);
  }
});

/**
 * Filterable, paginated KP Association Management Center list (respects multi-account isolation).
 */
router.get('/course/:courseId/links', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const q = req.query as Record<string, string | undefined>;
    res.json(
      queryKpLinkManagementItems(user, req.params.courseId, {
        chapterId: q.chapterId,
        type: q.type,
        source: q.source,
        linkStatus: (q.linkStatus as KpLinkFilterStatus) || 'all',
        confidenceBand: (q.confidenceBand as ConfidenceBand) || 'all',
        ownership: (q.ownership as LinkOwnershipScope) || 'all',
        keyword: q.keyword,
        page: q.page ? Number(q.page) : 1,
        pageSize: q.pageSize ? Number(q.pageSize) : 30,
      })
    );
  } catch (err) {
    next(err);
  }
});

/**
 * Batch confirm or reject candidate KP links (admin for public, student for own private questions).
 */
router.post('/course/:courseId/links/batch-update', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const actions = Array.isArray(req.body?.actions) ? req.body.actions : [];
    res.json({ ok: true, ...batchUpdateKpLinksForUser(user, req.params.courseId, actions) });
  } catch (err) {
    next(err);
  }
});

/**
 * Manually replace / set confirmed KPs for a single question (or mark no_match with suggested KP).
 */
router.put('/questions/:questionId/links', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const body = (req.body || {}) as { kpIds?: string[]; markNoMatch?: boolean; suggestedKpName?: string };
    res.json(
      manualSetQuestionKpsForUser(user, req.params.questionId, {
        kpIds: Array.isArray(body.kpIds) ? body.kpIds : [],
        markNoMatch: body.markNoMatch === true,
        suggestedKpName: typeof body.suggestedKpName === 'string' ? body.suggestedKpName : undefined,
      })
    );
  } catch (err) {
    next(err);
  }
});

/**
 * Revoke an erroneous link (including already-confirmed links) and resync downstream mastery.
 */
router.delete('/questions/:questionId/links/:kpId', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(revokeQuestionKpLinkForUser(user, req.params.questionId, req.params.kpId));
  } catch (err) {
    next(err);
  }
});

/**
 * Re-match a single question (local deterministic first, optional AI fallback).
 */
router.post('/questions/:questionId/rematch', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    const body = (req.body || {}) as { useAi?: boolean; providerId?: string; modelName?: string };
    const result = await rematchSingleQuestionForUser(user, req.params.questionId, {
      useAi: body.useAi === true,
      providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
      modelName: typeof body.modelName === 'string' ? body.modelName : undefined,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * Dry-run preview & multi-currency cost estimation before running Tiered Smart KP Matching!
 */
router.post('/course/:courseId/smart-match/preview', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    res.json(
      previewBatchKpMatch(user, req.params.courseId, {
        scope: typeof body.scope === 'string' ? body.scope : undefined,
        chapterId: typeof body.chapterId === 'string' ? body.chapterId : undefined,
        type: typeof body.type === 'string' ? body.type : undefined,
        source: typeof body.source === 'string' ? body.source : undefined,
        targetStatus: typeof body.targetStatus === 'string'
          ? (body.targetStatus as 'unconfirmed' | 'unlinked' | 'pending_review' | 'no_match')
          : undefined,
        questionIds: Array.isArray(body.questionIds) ? body.questionIds.map(String) : undefined,
        useAi: body.useAi !== false,
        autoConfirmThreshold: typeof body.autoConfirmThreshold === 'number' ? body.autoConfirmThreshold : undefined,
        batchSize: typeof body.batchSize === 'number' ? body.batchSize : undefined,
        providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
        modelName: typeof body.modelName === 'string' ? body.modelName : undefined,
      })
    );
  } catch (err) {
    next(err);
  }
});

/**
 * Start a resumable Tiered Smart KP Matching batch job (admin for public; student for own private).
 */
router.post('/course/:courseId/smart-match/start', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const { job } = startBatchKpMatchJob(user, req.params.courseId, {
      scope: typeof body.scope === 'string' ? body.scope : undefined,
      chapterId: typeof body.chapterId === 'string' ? body.chapterId : undefined,
      type: typeof body.type === 'string' ? body.type : undefined,
      source: typeof body.source === 'string' ? body.source : undefined,
      targetStatus: typeof body.targetStatus === 'string'
        ? (body.targetStatus as 'unconfirmed' | 'unlinked' | 'pending_review' | 'no_match')
        : undefined,
      questionIds: Array.isArray(body.questionIds) ? body.questionIds.map(String) : undefined,
      useAi: body.useAi !== false,
      autoConfirmThreshold: typeof body.autoConfirmThreshold === 'number' ? body.autoConfirmThreshold : undefined,
      batchSize: typeof body.batchSize === 'number' ? body.batchSize : undefined,
      providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
      modelName: typeof body.modelName === 'string' ? body.modelName : undefined,
    });
    res.status(201).json({ ok: true, job });
  } catch (err) {
    next(err);
  }
});

router.get('/course/:courseId/smart-match/jobs', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(listKpMatchJobsForUser(user, req.params.courseId));
  } catch (err) {
    next(err);
  }
});

router.post('/smart-match/jobs/:jobId/pause', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json({ ok: true, job: pauseBatchKpMatchJob(user, req.params.jobId) });
  } catch (err) {
    next(err);
  }
});

router.post('/smart-match/jobs/:jobId/resume', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const { job } = resumeBatchKpMatchJob(user, req.params.jobId);
    res.json({ ok: true, job });
  } catch (err) {
    next(err);
  }
});

router.post('/smart-match/jobs/:jobId/cancel', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json({ ok: true, job: cancelBatchKpMatchJob(user, req.params.jobId) });
  } catch (err) {
    next(err);
  }
});

router.post('/smart-match/jobs/:jobId/retry-failed', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const { job } = retryFailedKpMatchJob(user, req.params.jobId);
    res.json({ ok: true, job });
  } catch (err) {
    next(err);
  }
});

/**
 * One-click full repair for a course:
 * 1) Sync canonical KPs (idempotent)
 * 2) Sync default exam scope rules (idempotent)
 * 3) Batch match all questions to KPs via normalized rules & aliases
 * 4) Re-apply exam scope tagging to questions
 * 5) Recompute mastery from real question_attempts history
 */
router.post('/course/:courseId/repair-all', requireAdmin, (req, res) => {
  try {
    const courseId = req.params.courseId;
    const tax = syncCourseCanonicalKPs(courseId);
    const scope = syncCourseDefaultScopeRules(courseId);
    const match = batchMatchCourseQuestions(courseId);
    const outOfScope = applyScopeRulesToCourseQuestions(courseId);
    const mastery = recomputeCourseMasteryForAllUsers(courseId);
    const report = getCourseMatchReport(courseId);
    res.json({ ok: true, tax, scope, match, outOfScope, mastery, report });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

router.post('/course/:courseId/sync-taxonomy', requireAdmin, (req, res) => {
  try {
    const result = syncCourseCanonicalKPs(req.params.courseId);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

router.post('/course/:courseId/match-all', requireAdmin, (req, res) => {
  try {
    const result = batchMatchCourseQuestions(req.params.courseId);
    applyScopeRulesToCourseQuestions(req.params.courseId);
    recomputeCourseMasteryForAllUsers(req.params.courseId);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * Optional AI-assisted matching ONLY for currently unlinked questions (admin only).
 */
router.post('/course/:courseId/ai-match-unlinked', requireAdmin, async (req, res) => {
  try {
    const courseId = req.params.courseId;
    const limit = Math.max(1, Math.min(25, Number(req.body?.limit) || 15));
    const kps = db
      .prepare('SELECT id, kp_code, name, summary FROM knowledge_points WHERE course_id = ?')
      .all(courseId) as Array<{ id: string; kp_code: string; name: string; summary: string }>;
    if (kps.length === 0) {
      res.status(400).json({ error: '请先建立课程知识点体系' });
      return;
    }

    const unlinked = db
      .prepare(`
        SELECT q.id, q.type, substr(q.stem, 1, 260) AS stem
        FROM questions q
        WHERE q.course_id = ? AND q.scope_status != 'out_of_scope'
          AND q.id NOT IN (SELECT question_id FROM question_knowledge_points WHERE status IN ('confirmed', 'pending_review'))
        LIMIT ?
      `)
      .all(courseId, limit) as Array<{ id: string; type: string; stem: string }>;

    if (unlinked.length === 0) {
      res.json({ ok: true, processed: 0, matched: 0 });
      return;
    }

    const kpList = kps.map((k, idx) => `[${idx}] ${k.name} (${k.summary.slice(0, 60)})`).join('\n');
    const qList = unlinked.map((q, idx) => `Q${idx} (${q.id}): ${q.stem}`).join('\n');

    const result = await chatJSON<{
      matches: Array<{ questionId: string; kpIndices: number[]; confidence: number; reason: string }>;
    }>([
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `请将下面未关联知识点的题目精准匹配到最相关的知识点编号。如果某题确实与列表中的所有知识点无关，kpIndices 请返回 []，严禁强行关联无关知识点！
【知识点列表】
${kpList}

【待匹配题目】
${qList}

返回 JSON：
{
  "matches": [
    { "questionId": "...", "kpIndices": [0], "confidence": 0.85, "reason": "简短理由" }
  ]
}`,
      },
    ], { usageContext: { feature: 'kp_extract', courseId } });

    const now = nowIso();
    const upsert = db.prepare(`
      INSERT INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, matched_term, created_at, updated_at)
      VALUES (?, ?, ?, 'ai_assisted', ?, ?, ?, ?)
      ON CONFLICT(question_id, kp_id) DO UPDATE SET
        confidence = excluded.confidence,
        match_method = 'ai_assisted',
        status = excluded.status,
        matched_term = excluded.matched_term,
        updated_at = excluded.updated_at
    `);

    let matched = 0;
    for (const m of result.matches || []) {
      if (!m.questionId || !Array.isArray(m.kpIndices)) continue;
      const conf = Math.max(0, Math.min(1, Number(m.confidence) || 0));
      if (conf < 0.5) continue;
      const status = conf >= 0.78 ? 'confirmed' : 'pending_review';
      for (const idx of m.kpIndices.slice(0, 2)) {
        const kp = kps[idx];
        if (!kp) continue;
        upsert.run(m.questionId, kp.id, conf, status, m.reason || 'AI辅助匹配', now, now);
        matched += 1;
      }
    }

    recomputeCourseMasteryForAllUsers(courseId);
    res.json({ ok: true, processed: unlinked.length, matched });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

router.post('/course/:courseId/recompute-mastery', (req, res, next) => {
  try {
    const user = getReqUser(req);
    assertCourseAccess(user, req.params.courseId);
    const result = recomputeCourseMastery(req.params.courseId, user.id);
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

/**
 * Confirm, reject, or manually set a question <-> KP association (admin for public, student for own private).
 */
router.patch('/links', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const { questionId, kpId, status, courseId } = req.body as {
      questionId?: string;
      kpId?: string;
      status?: 'confirmed' | 'pending_review' | 'rejected';
      courseId?: string;
    };
    if (!questionId || !kpId || !status) {
      res.status(400).json({ error: '缺少 questionId / kpId / status' });
      return;
    }
    const targetCourseId =
      courseId ||
      String(
        (db.prepare('SELECT course_id FROM questions WHERE id = ?').get(questionId) as { course_id?: string } | undefined)
          ?.course_id || ''
      );
    if (!targetCourseId) {
      res.status(404).json({ error: '题目不存在' });
      return;
    }
    if (status === 'confirmed' || status === 'rejected') {
      const result = batchUpdateKpLinksForUser(user, targetCourseId, [{ questionId, kpId, status }]);
      res.json({ ok: true, ...result });
      return;
    }
    res.status(400).json({ error: 'status 必须为 confirmed 或 rejected' });
  } catch (err) {
    next(err);
  }
});

/**
 * Full Syllabus Coverage Matrix (考点地图) data for a course (strictly per-user mastery & mistakes!).
 */
router.get('/course/:courseId/matrix', (req, res) => {
  const courseId = req.params.courseId;
  const user = getReqUser(req);
  const userId = user.id;
  assertCourseAccess(user, courseId);
  const rows = db
    .prepare(`
      SELECT kp.id, kp.course_id, kp.chapter_id, kp.kp_code, kp.name, kp.aliases_json, kp.importance,
             kp.scope_status, kp.scope_source, kp.allowed_types_json, kp.category, kp.summary, kp.formulas, kp.textbook_ref,
             c.title AS chapter_title, c.idx AS chapter_idx,
             ukm.kp_id AS ukm_kp_id, ukm.user_id,
             COALESCE(ukm.mastery_level, 0) AS mastery_level,
             COALESCE(ukm.mastery_status, 'unlearned') AS mastery_status,
             COALESCE(ukm.mastery_detail_json, '{}') AS mastery_detail_json,
             COALESCE(ukm.coverage_rate, 0) AS coverage_rate,
             COALESCE(ukm.accuracy_rate, 0) AS accuracy_rate,
             COALESCE(ukm.practiced_count, 0) AS practiced_count,
             COALESCE(ukm.wrong_count, 0) AS wrong_count,
             COALESCE(ukm.consecutive_correct, 0) AS consecutive_correct,
             COALESCE(ukm.distinct_questions_practiced, 0) AS distinct_questions_practiced,
             COALESCE(ukm.total_effective_attempts, 0) AS total_effective_attempts,
             COALESCE(ukm.last_practiced_at, '') AS last_practiced_at,
             COALESCE(ukm.next_review_at, '') AS next_review_at,
             COUNT(DISTINCT CASE WHEN qkp.status = 'confirmed' AND q.scope_status != 'out_of_scope' THEN qkp.question_id END) AS linked_question_count,
             COUNT(DISTINCT CASE WHEN qkp.status = 'confirmed' AND q.source = 'extracted_past_exam' THEN qkp.question_id END) AS past_exam_count,
             (SELECT COUNT(*) FROM mistake_records mr
              JOIN question_knowledge_points mqkp ON mr.question_id = mqkp.question_id
              WHERE mqkp.kp_id = kp.id AND mqkp.status = 'confirmed' AND mr.user_id = ? AND mr.status != 'graduated') AS active_mistake_count
      FROM knowledge_points kp
      LEFT JOIN user_kp_mastery ukm ON kp.id = ukm.kp_id AND ukm.user_id = ?
      LEFT JOIN chapters c ON kp.chapter_id = c.id
      LEFT JOIN question_knowledge_points qkp ON kp.id = qkp.kp_id
      LEFT JOIN questions q ON qkp.question_id = q.id
      WHERE kp.course_id = ?
      GROUP BY kp.id
      ORDER BY COALESCE(c.idx, 999) ASC, CASE kp.scope_status WHEN 'must_exam' THEN 1 WHEN 'high_freq' THEN 2 ELSE 3 END, kp.kp_code ASC
    `)
    .all(userId, userId, courseId) as Array<Record<string, unknown>>;

  const items = rows.map((r) => {
    const detail = getMasteryDetailFromRow(r);
    const linkedCount = Number(r.linked_question_count || 0);
    let suggestedAction = '专项刷题巩固';
    if (linkedCount === 0) suggestedAction = '补充关联题目';
    else if (detail.masteryStatus === 'unlearned') suggestedAction = '先看章节精讲再刷题';
    else if (detail.masteryStatus === 'learned_unpracticed') suggestedAction = '立即做题检验';
    else if (detail.masteryStatus === 'weak_focus') suggestedAction = '重点攻坚错题与变式';
    else if (detail.masteryStatus === 'needs_review') suggestedAction = '安排一次间隔复测';
    else if (detail.masteryStatus === 'proficient') suggestedAction = '考前速览保持手感';

    return {
      id: String(r.id),
      courseId: String(r.course_id),
      chapterId: r.chapter_id ? String(r.chapter_id) : null,
      chapterTitle: String(r.chapter_title || '未关联章节'),
      kpCode: String(r.kp_code || ''),
      name: String(r.name),
      aliases: safeJsonParse<string[]>(String(r.aliases_json || '[]'), []),
      importance: String(r.importance || 'medium'),
      scopeStatus: String(r.scope_status || 'normal'),
      scopeSource: String(r.scope_source || ''),
      allowedTypes: safeJsonParse<string[]>(String(r.allowed_types_json || '[]'), []),
      category: String(r.category || 'concept'),
      summary: String(r.summary || ''),
      formulas: String(r.formulas || ''),
      textbookRef: String(r.textbook_ref || ''),
      linkedQuestionCount: linkedCount,
      pastExamCount: Number(r.past_exam_count || 0),
      activeMistakeCount: Number(r.active_mistake_count || 0),
      lastPracticedAt: String(r.last_practiced_at || ''),
      nextReviewAt: String(r.next_review_at || ''),
      mastery: { ...detail, totalLinkedQuestions: linkedCount },
      suggestedAction,
    };
  });

  const matchReport = getCourseMatchReport(courseId, { userId });
  res.json({ items, matchReport });
});

// ===== 2. EXAM SCOPE RULES MANAGEMENT =====

router.get('/course/:courseId/scope-rules', (req, res) => {
  assertCourseAccess(getReqUser(req), req.params.courseId);
  const rows = db
    .prepare('SELECT * FROM exam_scope_rules WHERE course_id = ? ORDER BY source_priority ASC, target_type ASC, target_label ASC')
    .all(req.params.courseId) as Array<Record<string, unknown>>;
  res.json(rows.map(serializeScopeRule));
});

router.post('/course/:courseId/scope-rules/sync-defaults', requireAdmin, (req, res) => {
  try {
    const result = syncCourseDefaultScopeRules(req.params.courseId);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

router.post('/course/:courseId/scope-rules', requireAdmin, (req, res) => {
  const courseId = req.params.courseId;
  const {
    targetType = 'chapter',
    targetId = '',
    targetLabel = '',
    scopeStatus = 'must_exam',
    allowedTypes = [],
    excludedTypes = [],
    sourcePriority = 1,
    sourceLabel = '人工确认考纲',
    notes = '',
  } = req.body as {
    targetType?: 'chapter' | 'kp' | 'question_type' | 'question';
    targetId?: string;
    targetLabel?: string;
    scopeStatus?: ScopeStatus;
    allowedTypes?: string[];
    excludedTypes?: string[];
    sourcePriority?: number;
    sourceLabel?: string;
    notes?: string;
  };

  if (!targetLabel.trim() && !targetId.trim()) {
    res.status(400).json({ error: '请填写范围目标名称或ID' });
    return;
  }

  const id = uid();
  const now = nowIso();
  db.prepare(`
    INSERT INTO exam_scope_rules
      (id, course_id, target_type, target_id, target_label, scope_status, allowed_types_json, excluded_types_json, source_priority, source_label, conflict_info_json, confirmed_by_user, notes, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 1, ?, ?)
  `).run(
    id,
    courseId,
    targetType,
    targetId,
    targetLabel.trim(),
    scopeStatus,
    JSON.stringify(allowedTypes),
    JSON.stringify(excludedTypes),
    sourcePriority,
    sourceLabel,
    notes,
    now
  );

  if (targetType === 'chapter' && targetId) {
    db.prepare('UPDATE chapters SET scope_status = ?, allowed_types_json = ? WHERE id = ?').run(
      scopeStatus,
      JSON.stringify(allowedTypes),
      targetId
    );
  } else if (targetType === 'kp' && targetId) {
    db.prepare('UPDATE knowledge_points SET scope_status = ?, allowed_types_json = ?, scope_source = ? WHERE id = ?').run(
      scopeStatus,
      JSON.stringify(allowedTypes),
      sourceLabel,
      targetId
    );
  }

  applyScopeRulesToCourseQuestions(courseId);
  const created = db.prepare('SELECT * FROM exam_scope_rules WHERE id = ?').get(id) as Record<string, unknown>;
  res.status(201).json(serializeScopeRule(created));
});

router.put('/scope-rules/:id', requireAdmin, (req, res) => {
  const existing = db.prepare('SELECT * FROM exam_scope_rules WHERE id = ?').get(req.params.id) as
    | Record<string, unknown>
    | undefined;
  if (!existing) {
    res.status(404).json({ error: '范围规则不存在' });
    return;
  }

  const { scopeStatus, allowedTypes, excludedTypes, notes, confirmedByUser = true } = req.body as {
    scopeStatus?: ScopeStatus;
    allowedTypes?: string[];
    excludedTypes?: string[];
    notes?: string;
    confirmedByUser?: boolean;
  };

  const nextScope = scopeStatus || String(existing.scope_status);
  const nextAllowed = allowedTypes !== undefined ? allowedTypes : safeJsonParse<string[]>(String(existing.allowed_types_json || '[]'), []);
  const nextExcluded = excludedTypes !== undefined ? excludedTypes : safeJsonParse<string[]>(String(existing.excluded_types_json || '[]'), []);

  db.prepare(`
    UPDATE exam_scope_rules
    SET scope_status = ?, allowed_types_json = ?, excluded_types_json = ?, notes = ?, confirmed_by_user = ?, conflict_info_json = CASE WHEN ? = 1 THEN '[]' ELSE conflict_info_json END, updated_at = ?
    WHERE id = ?
  `).run(
    nextScope,
    JSON.stringify(nextAllowed),
    JSON.stringify(nextExcluded),
    notes !== undefined ? notes : String(existing.notes || ''),
    confirmedByUser ? 1 : 0,
    confirmedByUser ? 1 : 0,
    nowIso(),
    req.params.id
  );

  if (existing.target_type === 'chapter' && existing.target_id) {
    db.prepare('UPDATE chapters SET scope_status = ?, allowed_types_json = ? WHERE id = ?').run(
      nextScope,
      JSON.stringify(nextAllowed),
      String(existing.target_id)
    );
  } else if (existing.target_type === 'kp' && existing.target_id) {
    db.prepare('UPDATE knowledge_points SET scope_status = ?, allowed_types_json = ? WHERE id = ?').run(
      nextScope,
      JSON.stringify(nextAllowed),
      String(existing.target_id)
    );
  }

  applyScopeRulesToCourseQuestions(String(existing.course_id));
  const updated = db.prepare('SELECT * FROM exam_scope_rules WHERE id = ?').get(req.params.id) as Record<string, unknown>;
  res.json(serializeScopeRule(updated));
});

router.delete('/scope-rules/:id', requireAdmin, (req, res) => {
  const existing = db.prepare('SELECT course_id FROM exam_scope_rules WHERE id = ?').get(req.params.id) as
    | { course_id: string }
    | undefined;
  db.prepare('DELETE FROM exam_scope_rules WHERE id = ?').run(req.params.id);
  if (existing) applyScopeRulesToCourseQuestions(existing.course_id);
  res.json({ ok: true });
});

// ===== 3. QUESTION BANK HEALTH CHECK, DEDUPE, RECLASSIFY & RESUMABLE BATCH GAP-FILL =====

router.get('/course/:courseId/bank-health', (req, res, next) => {
  try {
    const user = getReqUser(req);
    assertCourseAccess(user, req.params.courseId);
    res.json(analyzeBankHealth(req.params.courseId, user.id));
  } catch (err) {
    next(err);
  }
});

router.post('/course/:courseId/dedupe', requireAdmin, (req, res) => {
  try {
    const result = deduplicateCourseQuestions(req.params.courseId);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

router.post('/course/:courseId/fix-misclassified', requireAdmin, (req, res) => {
  try {
    const health = analyzeBankHealth(req.params.courseId);
    const upd = db.prepare('UPDATE questions SET type = ? WHERE id = ?');
    let fixed = 0;
    for (const item of health.misclassifiedQuestions) {
      upd.run(item.suggestedType, item.questionId);
      fixed += 1;
    }
    applyScopeRulesToCourseQuestions(req.params.courseId);
    res.json({ ok: true, fixed });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

router.get('/course/:courseId/choice-quality', requireAdmin, (req, res, next) => {
  try {
    res.json(scanQuestionBankChoiceQuality({ courseId: req.params.courseId }));
  } catch (err) {
    next(err);
  }
});

router.get('/course/:courseId/choice-quality/impact-preview', requireAdmin, (req, res, next) => {
  try {
    res.json(previewChoiceGradeImpact({ courseId: req.params.courseId }));
  } catch (err) {
    next(err);
  }
});

router.post('/course/:courseId/choice-quality/repair', requireAdmin, (req, res, next) => {
  try {
    const admin = getReqUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const mode = body.mode === 'single' ? 'single' : 'batch_auto';
    const result = repairChoiceQuestionsByAdmin(admin, {
      courseId: req.params.courseId,
      mode,
      questionId: typeof body.questionId === 'string' ? body.questionId : undefined,
      questionIds: Array.isArray(body.questionIds) ? body.questionIds.map((x) => String(x)) : undefined,
      manualOptions: Array.isArray(body.manualOptions) ? body.manualOptions.map((x) => String(x)) : undefined,
      manualAnswer: typeof body.manualAnswer === 'string' ? body.manualAnswer : undefined,
      manualStem: typeof body.manualStem === 'string' ? body.manualStem : undefined,
      markVerified: body.markVerified === true,
      dryRun: body.dryRun === true,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

router.get('/system/choice-quality', requireAdmin, (_req, res, next) => {
  try {
    res.json(scanQuestionBankChoiceQuality());
  } catch (err) {
    next(err);
  }
});

router.get('/system/choice-quality/impact-preview', requireAdmin, (_req, res, next) => {
  try {
    res.json(previewChoiceGradeImpact());
  } catch (err) {
    next(err);
  }
});

router.post('/system/choice-quality/rollback', requireAdmin, (req, res, next) => {
  try {
    const admin = getReqUser(req);
    const rollbackFileName = typeof req.body?.rollbackFileName === 'string' ? req.body.rollbackFileName : '';
    const result = rollbackChoiceQuestionsByAdmin(admin, rollbackFileName);
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

// Active in-memory runner handles for pause/resume of batch gap-fill jobs
const runningBatchAbort = new Map<string, boolean>();

router.get('/course/:courseId/batch-jobs', requireAdmin, (req, res) => {
  const rows = db
    .prepare('SELECT * FROM batch_jobs WHERE course_id = ? ORDER BY created_at DESC LIMIT 20')
    .all(req.params.courseId) as Array<Record<string, unknown>>;
  res.json(
    rows.map((r) => ({
      id: r.id,
      courseId: r.course_id,
      jobType: r.job_type,
      status: r.status,
      totalItems: r.total_items,
      completedItems: r.completed_items,
      failedItems: r.failed_items,
      estimatedTokens: r.estimated_tokens,
      estimatedCostCny: r.estimated_cost_cny,
      config: safeJsonParse(String(r.config_json || '{}'), {}),
      progress: safeJsonParse(String(r.progress_json || '{}'), {}),
      errorMessage: r.error_message || '',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  );
});

async function executeBatchFillJob(jobId: string) {
  const job = db.prepare('SELECT * FROM batch_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
  if (!job) return;
  const courseId = String(job.course_id);
  const config = safeJsonParse<{
    items: Array<{ type: string; count: number; topic?: string; kpName?: string }>;
    batchSize?: number;
  }>(String(job.config_json || '{}'), { items: [] });

  const progress = safeJsonParse<{ cursor: number; logs: string[] }>(String(job.progress_json || '{}'), {
    cursor: 0,
    logs: [],
  });

  // Expand into chunked steps of max 5 questions per API call (checkpointable!)
  const chunks: Array<{ type: string; count: number; topic?: string; kpName?: string }> = [];
  const stepSize = Math.max(1, Math.min(5, config.batchSize || 4));
  for (const item of config.items) {
    let rem = item.count;
    while (rem > 0) {
      const n = Math.min(stepSize, rem);
      chunks.push({ type: item.type, count: n, topic: item.topic, kpName: item.kpName });
      rem -= n;
    }
  }

  runningBatchAbort.set(jobId, false);
  db.prepare("UPDATE batch_jobs SET status = 'running', error_message = '', updated_at = ? WHERE id = ?").run(
    nowIso(),
    jobId
  );

  let completedItems = Number(job.completed_items || 0);
  let failedItems = Number(job.failed_items || 0);

  const insertQ = db.prepare(`
    INSERT INTO questions (
      id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
      explanation, knowledge_points_json, tags_json, verified_status, verify_note,
      scope_status, is_ai_generated, source_basis, common_mistake, sub_questions_json,
      reference_diagram_code, code_verification_status, concise_answer, keywords_json, memory_tip, stem_hash, created_at
    )
    VALUES (?, ?, NULL, 'generated', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unverified', 'AI批量补题，待人工核验', 'in_scope', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (let i = progress.cursor; i < chunks.length; i++) {
    if (runningBatchAbort.get(jobId)) {
      db.prepare("UPDATE batch_jobs SET status = 'paused', progress_json = ?, updated_at = ? WHERE id = ?").run(
        JSON.stringify(progress),
        nowIso(),
        jobId
      );
      return;
    }

    const chunk = chunks[i];
    try {
      const ctx = buildCourseContext(courseId, {
        query: [chunk.kpName, chunk.topic, QUESTION_TYPE_LABELS[chunk.type]].filter(Boolean).join(' '),
        maxTextbookChars: 7500,
      });
      const scopePrompt = buildScopePromptInstruction(courseId, chunk.type);

      const generated = await chatJSON<{
        questions: Array<{
          difficulty?: string;
          stem: string;
          options?: string[];
          answer: string;
          conciseAnswer?: string;
          keywords?: string[];
          memoryTip?: string;
          rubric?: string[];
          explanation?: string;
          knowledgePoints?: string[];
          sourceBasis?: string;
          commonMistake?: string;
          referenceDiagramCode?: string;
          subQuestions?: unknown[];
        }>;
      }>([
        { role: 'system', content: STEM_SYSTEM_PROMPT },
        {
          role: 'user',
          content: `为《${ctx.courseName}》按缺口批量补题：**${chunk.count} 道【${QUESTION_TYPE_LABELS[chunk.type] || chunk.type}】**（type="${chunk.type}"）。
${chunk.kpName ? `重点覆盖知识点：${chunk.kpName}` : ''}
${chunk.topic ? `指定专题：${chunk.topic}` : ''}
【严格考纲范围】
${scopePrompt}
【老师重点】
${ctx.keyPointsText || '无'}
【课本内容】
${ctx.textbookExcerpt}
严格返回 JSON：{ "questions": [{ "difficulty": "medium", "stem": "", "options": [], "answer": "", "conciseAnswer": "", "keywords": [], "memoryTip": "", "rubric": [], "explanation": "", "knowledgePoints": [], "sourceBasis": "", "commonMistake": "", "referenceDiagramCode": "", "subQuestions": [] }] }`,
        },
      ], { usageContext: { feature: 'batch_generate', courseId, jobId, userId: job.user_id ? String(job.user_id) : null } });

      const now = nowIso();
      const codeVer = ['code_reading', 'code_fill', 'programming'].includes(chunk.type) ? 'pending_verify' : 'not_applicable';
      let added = 0;
      let rejectedInvalid = 0;
      for (const q of (generated.questions || []).slice(0, chunk.count)) {
        if (!q.stem || !q.answer) continue;
        let opts = Array.isArray(q.options)
          ? q.options.map((o) => String(o ?? '').trim())
          : chunk.type === 'true_false'
            ? ['正确', '错误']
            : [];
        if (chunk.type === 'single_choice' || chunk.type === 'multiple_choice') {
          const choiceCheck = inspectChoiceQuestion({
            type: chunk.type,
            stem: q.stem,
            options: opts,
            answer: String(q.answer),
          });
          if (!choiceCheck.valid) {
            if (choiceCheck.repairability === 'auto_high' && choiceCheck.proposedOptions) {
              opts = choiceCheck.proposedOptions;
            } else {
              rejectedInvalid += 1;
              continue;
            }
          }
        }
        const qId = uid();
        insertQ.run(
          qId,
          courseId,
          chunk.type,
          q.difficulty === 'easy' || q.difficulty === 'hard' ? q.difficulty : 'medium',
          q.stem,
          JSON.stringify(opts),
          String(q.answer),
          JSON.stringify(Array.isArray(q.rubric) ? q.rubric : []),
          q.explanation || '',
          JSON.stringify(Array.isArray(q.knowledgePoints) ? q.knowledgePoints : chunk.kpName ? [chunk.kpName] : []),
          JSON.stringify(['AI缺口补题', QUESTION_TYPE_LABELS[chunk.type] || chunk.type]),
          q.sourceBasis || '依据课程考纲AI补题',
          q.commonMistake || '',
          JSON.stringify(Array.isArray(q.subQuestions) ? q.subQuestions : []),
          q.referenceDiagramCode || '',
          codeVer,
          q.conciseAnswer || '',
          JSON.stringify(Array.isArray(q.keywords) ? q.keywords : []),
          q.memoryTip || '',
          computeStemHash(q.stem),
          now
        );
        autoLinkQuestion(courseId, qId);
        added += 1;
      }
      completedItems += added;
      progress.cursor = i + 1;
      progress.logs.push(`批次 ${i + 1}/${chunks.length}：成功补齐 ${added} 道 ${QUESTION_TYPE_LABELS[chunk.type] || chunk.type}`);
    } catch (err) {
      failedItems += chunk.count;
      progress.logs.push(`批次 ${i + 1}/${chunks.length} 失败：${(err as Error).message}`);
      db.prepare(
        "UPDATE batch_jobs SET status = 'failed', completed_items = ?, failed_items = ?, progress_json = ?, error_message = ?, updated_at = ? WHERE id = ?"
      ).run(completedItems, failedItems, JSON.stringify(progress), (err as Error).message, nowIso(), jobId);
      return;
    }

    db.prepare(
      'UPDATE batch_jobs SET completed_items = ?, failed_items = ?, progress_json = ?, updated_at = ? WHERE id = ?'
    ).run(completedItems, failedItems, JSON.stringify(progress), nowIso(), jobId);
  }

  db.prepare("UPDATE batch_jobs SET status = 'completed', completed_items = ?, progress_json = ?, updated_at = ? WHERE id = ?").run(
    completedItems,
    JSON.stringify(progress),
    nowIso(),
    jobId
  );
}

router.post('/course/:courseId/batch-jobs/start', requireAdmin, (req, res) => {
  const courseId = req.params.courseId;
  const { items = [], batchSize = 4 } = req.body as {
    items?: Array<{ type: string; count: number; topic?: string; kpName?: string }>;
    batchSize?: number;
  };
  const validItems = items.filter((i) => i.type && i.count > 0);
  if (validItems.length === 0) {
    res.status(400).json({ error: '请至少指定一种需要补齐的题型和数量' });
    return;
  }

  const totalItems = validItems.reduce((s, x) => s + x.count, 0);
  const estimatedTokens = totalItems * 650;
  const estimatedCostCny = Number(((estimatedTokens / 1000) * 0.003).toFixed(2));
  const id = uid();
  const now = nowIso();

  const userId = getReqUserId(req);
  db.prepare(`
    INSERT INTO batch_jobs (id, course_id, user_id, job_type, status, total_items, completed_items, failed_items, estimated_tokens, estimated_cost_cny, config_json, progress_json, error_message, created_at, updated_at)
    VALUES (?, ?, ?, 'gap_fill', 'pending', ?, 0, 0, ?, ?, ?, ?, '', ?, ?)
  `).run(
    id,
    courseId,
    userId,
    totalItems,
    estimatedTokens,
    estimatedCostCny,
    JSON.stringify({ items: validItems, batchSize }),
    JSON.stringify({ cursor: 0, logs: [] }),
    now,
    now
  );

  void executeBatchFillJob(id);
  res.status(201).json({ id, totalItems, estimatedTokens, estimatedCostCny, status: 'running' });
});

router.post('/batch-jobs/:jobId/pause', requireAdmin, (req, res) => {
  runningBatchAbort.set(req.params.jobId, true);
  db.prepare("UPDATE batch_jobs SET status = 'paused', updated_at = ? WHERE id = ?").run(nowIso(), req.params.jobId);
  res.json({ ok: true });
});

router.post('/batch-jobs/:jobId/resume', requireAdmin, (req, res) => {
  void executeBatchFillJob(req.params.jobId);
  res.json({ ok: true, status: 'running' });
});

// ===== 4. MANUAL BACKUP TRIGGER =====

router.post('/system/backup', requireAdmin, (req, res) => {
  const backupPath = createConsistentBackup(db, DB_PATH, 'manual');
  if (!backupPath) {
    res.status(500).json({ error: '备份创建失败' });
    return;
  }
  logSecurityAudit({
    eventType: 'data.export',
    actorUserId: req.user?.id || null,
    actorUsername: req.user?.username || '',
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { resource: 'sqlite_backup' },
  });
  res.json({ ok: true, backupPath });
});

export default router;
