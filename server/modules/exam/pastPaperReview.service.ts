import type {
  AuthUser,
  ConfirmedNormalSkip,
  ExamTemplateQuestionEntry,
  ExpectedCountSource,
  LegacyReviewStatusMigrationPreview,
  PastPaperAnomalyFilter,
  PastPaperEdition,
  PastPaperFeedbackItem,
  PastPaperFeedbackType,
  PastPaperReviewLogItem,
  PastPaperReviewStatus,
  PastPaperReviewWorkbenchPayload,
  PastPaperWorkbenchSlot,
  Question,
  QuestionDifficulty,
  QuestionScoreSource,
  QuestionType,
} from '../../../shared/contracts/index.ts';
import { db, nowIso, runInTransaction, safeJsonParse, uid } from '../../db.ts';
import { computeStemHash } from '../../services/bankHealth.ts';
import { inspectChoiceQuestion } from '../../services/choiceOptionQuality.ts';
import { assertCourseAccess, assertCourseManage } from '../../services/coursePermissions.ts';
import { invalidatePastPaperAuditCacheByTemplate } from '../../services/pastPaperCacheInvalidator.ts';
import { HttpError } from '../../services/permissions.ts';
import { getQuestionMediaMap } from '../../services/questionMedia.service.ts';
import { normalizeStructuredTables } from '../../services/questionTableQuality.ts';
import {
  analyzeNumberingContinuity,
  buildSkipMatchKey,
  defaultScoreForQuestionType,
  normalizeExpectedCountSource,
  normalizePaperEdition,
  normalizeQuestionScoreSource,
  normalizeReviewStatus,
  parseConfirmedNormalSkips,
  parseTemplateQuestionEntries,
} from './pastPaperCompleteness.ts';
import { buildEnrichedTemplateSummary, resolveOriginalFileInfoForTemplate } from './pastPaper.service.ts';

function assertSuperAdmin(user: AuthUser): void {
  if (user.role !== 'admin') {
    throw new HttpError(403, '仅超级管理员可执行原卷复核与题库维护操作', 'ADMIN_REQUIRED');
  }
}

export function recordPastPaperReviewLog(params: {
  templateId: string;
  courseId: string;
  actorUserId: string;
  action: string;
  prevReviewStatus?: string;
  nextReviewStatus?: string;
  note?: string;
  diff?: Record<string, unknown>;
}): void {
  db.prepare(`
    INSERT INTO past_paper_review_logs (
      id, template_id, course_id, actor_user_id, action,
      prev_review_status, next_review_status, note, diff_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    uid(),
    params.templateId,
    params.courseId,
    params.actorUserId,
    params.action,
    params.prevReviewStatus || '',
    params.nextReviewStatus || '',
    (params.note || '').slice(0, 500),
    JSON.stringify(params.diff || {}),
    nowIso()
  );
}

/**
 * Re-evaluates review_status after structural / question / score edits so a previously verified paper
 * never falsely stays `human_verified` when its structure changes without explicit re-confirmation.
 */
function computeNextReviewStatusAfterEdit(current: PastPaperReviewStatus): PastPaperReviewStatus {
  if (current === 'human_verified') return 'partially_verified';
  if (current === 'pending_review' || current === 'ai_prereviewed') return 'in_review';
  return current;
}

function recomputeSectionSummaryAndTotal(entries: ExamTemplateQuestionEntry[]): {
  totalScore: number;
  sectionSummary: Array<{ type: string; label: string; count: number; scorePerQuestion: number }>;
} {
  const totalScore = Math.round(entries.reduce((s, e) => s + (e.maxScore || 0), 0) * 10) / 10;
  const secAcc = new Map<string, { type: string; label: string; count: number; total: number }>();
  for (const e of entries) {
    const label = e.sectionTitle || e.type || '综合题';
    const cur = secAcc.get(label) || { type: e.type || 'short_answer', label, count: 0, total: 0 };
    cur.count += 1;
    cur.total += e.maxScore || 0;
    secAcc.set(label, cur);
  }
  return {
    totalScore,
    sectionSummary: Array.from(secAcc.values()).map((s) => ({
      type: s.type,
      label: s.label,
      count: s.count,
      scorePerQuestion: Math.round((s.total / Math.max(1, s.count)) * 10) / 10,
    })),
  };
}

function loadTemplateRowOrThrow(templateId: string): Record<string, unknown> {
  const row = db
    .prepare(
      `SELECT t.*, c.school AS course_school, COALESCE(u.display_name, u.username, '平台用户') AS creator_name,
              0 AS my_attempt_count, NULL AS my_best_score
       FROM exam_templates t
       LEFT JOIN courses c ON c.id = t.course_id
       LEFT JOIN users u ON u.id = t.creator_user_id
       WHERE t.id = ?`
    )
    .get(templateId) as Record<string, unknown> | undefined;
  if (!row || String(row.verified_status) === 'disabled') {
    throw new HttpError(404, '试卷模板不存在或已停用', 'NOT_FOUND');
  }
  return row;
}

function loadPageImagesForTemplate(row: Record<string, unknown>): Array<{
  pageNumber: number;
  url: string;
  width: number | null;
  height: number | null;
}> {
  const pages: Array<{ pageNumber: number; url: string; width: number | null; height: number | null }> = [];
  const importJobId = row.import_job_id ? String(row.import_job_id) : null;
  const sourceMaterialId = row.source_material_id ? String(row.source_material_id) : null;

  if (importJobId) {
    const files = db
      .prepare(
        `SELECT id, pages_json FROM question_import_files
         WHERE job_id = ? AND role IN ('paper', 'image')
         ORDER BY sort_order ASC, created_at ASC`
      )
      .all(importJobId) as Array<{ id: string; pages_json: string }>;
    let seq = 1;
    for (const f of files) {
      const arr = safeJsonParse<Array<{ pageNumber?: number; imageUrl?: string; width?: number; height?: number }>>(
        f.pages_json || '[]',
        []
      );
      for (const p of arr) {
        if (p.imageUrl) {
          pages.push({
            pageNumber: Number(p.pageNumber || seq),
            url: p.imageUrl,
            width: typeof p.width === 'number' ? p.width : null,
            height: typeof p.height === 'number' ? p.height : null,
          });
          seq += 1;
        }
      }
    }
  }

  if (pages.length === 0 && sourceMaterialId) {
    const rows = db
      .prepare(
        `SELECT id, page_number, width, height FROM material_media
         WHERE material_id = ?
         ORDER BY COALESCE(page_number, 0) ASC, sort_order ASC LIMIT 60`
      )
      .all(sourceMaterialId) as Array<{
      id: string;
      page_number: number | null;
      width: number | null;
      height: number | null;
    }>;
    rows.forEach((r, idx) => {
      pages.push({
        pageNumber: r.page_number ?? idx + 1,
        url: `/api/media/materials/${r.id}`,
        width: r.width,
        height: r.height,
      });
    });
  }

  if (pages.length === 0) {
    const { info } = resolveOriginalFileInfoForTemplate(row);
    if (info.hasOriginalFile && info.fileType === 'image' && info.previewUrl) {
      pages.push({ pageNumber: 1, url: info.previewUrl, width: null, height: null });
    }
  }

  return pages;
}

/**
 * Full Super-Admin Past-Paper Review Workbench payload:
 * - Split-pane ready (original PDF/images + page list on left; structured slots + suspected gaps on right)
 * - Per-slot anomaly classification & actionable counts
 * - Audit log trail, open student feedbacks, and latest AI pre-review job!
 */
export function getPastPaperReviewWorkbenchForAdmin(
  admin: AuthUser,
  templateId: string
): PastPaperReviewWorkbenchPayload {
  assertSuperAdmin(admin);
  const row = loadTemplateRowOrThrow(templateId);
  const courseId = String(row.course_id);
  assertCourseManage(admin, courseId);

  const summary = buildEnrichedTemplateSummary(row, admin.id);
  const entries = summary.questionItems;
  const qIds = Array.from(new Set(entries.map((e) => e.questionId)));

  const qMap = new Map<string, Question>();
  if (qIds.length > 0) {
    const ph = qIds.map(() => '?').join(',');
    const qRows = db
      .prepare(`SELECT * FROM questions WHERE course_id = ? AND id IN (${ph})`)
      .all(courseId, ...qIds) as Array<Record<string, unknown>>;
    const mediaMap = getQuestionMediaMap(qIds, true);

    for (const qr of qRows) {
      const qid = String(qr.id);
      if (String(qr.quality_status || 'unverified') === 'disabled') continue;
      qMap.set(qid, {
        id: qid,
        courseId,
        chapterId: qr.chapter_id ? String(qr.chapter_id) : null,
        source: String(qr.source || 'extracted_past_exam') as Question['source'],
        type: String(qr.type || 'short_answer') as QuestionType,
        difficulty: String(qr.difficulty || 'medium') as QuestionDifficulty,
        stem: String(qr.stem || ''),
        options: safeJsonParse<string[]>(String(qr.options_json || '[]'), []),
        answer: String(qr.answer || ''),
        rubric: safeJsonParse<string[]>(String(qr.rubric_json || '[]'), []),
        explanation: String(qr.explanation || ''),
        knowledgePoints: safeJsonParse<string[]>(String(qr.knowledge_points_json || '[]'), []),
        tags: safeJsonParse<string[]>(String(qr.tags_json || '[]'), []),
        verifiedStatus: String(qr.verified_status || 'unverified') as Question['verifiedStatus'],
        verifyNote: String(qr.verify_note || ''),
        scopeStatus: String(qr.scope_status || 'in_scope') as Question['scopeStatus'],
        isAiGenerated: Number(qr.is_ai_generated || 0) === 1,
        sourceBasis: String(qr.source_basis || ''),
        commonMistake: String(qr.common_mistake || ''),
        subQuestions: safeJsonParse(String(qr.sub_questions_json || '[]'), []),
        structuredTables: normalizeStructuredTables(safeJsonParse(String(qr.structured_tables_json || '[]'), [])),
        paperSectionLabel: String(qr.paper_section_label || ''),
        referenceDiagramCode: String(qr.reference_diagram_code || ''),
        needsImage: Number(qr.needs_image || 0) === 1,
        media: mediaMap.get(qid) || [],
        createdAt: String(qr.created_at || ''),
      });
    }
  }

  // Count duplicate question IDs & duplicate raw numbers inside same section
  const qidCounts = new Map<string, number>();
  const rawNumKeyCounts = new Map<string, number>();
  for (const e of entries) {
    qidCounts.set(e.questionId, (qidCounts.get(e.questionId) || 0) + 1);
    const rk = `${e.sectionTitle || ''}::${e.rawNumber || ''}`;
    rawNumKeyCounts.set(rk, (rawNumKeyCounts.get(rk) || 0) + 1);
  }

  // Load latest AI pre-review job to attach AI recommendations to gaps/slots
  const latestAiJobRow = db
    .prepare(
      `SELECT * FROM past_paper_ai_review_jobs
       WHERE template_id = ?
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(templateId) as Record<string, unknown> | undefined;

  const latestAiJob = latestAiJobRow
    ? (() => {
        const resObj = safeJsonParse<Record<string, unknown>>(String(latestAiJobRow.result_json || '{}'), {});
        return {
          id: String(latestAiJobRow.id),
          templateId,
          status: String(latestAiJobRow.status || 'pending') as NonNullable<PastPaperReviewWorkbenchPayload['latestAiJob']>['status'],
          totalPages: Number(latestAiJobRow.total_pages || 0),
          processedPages: Number(latestAiJobRow.processed_pages || 0),
          estimatedTokens: Number(latestAiJobRow.estimated_tokens || 0),
          estimatedCost:
            latestAiJobRow.estimated_cost !== null && latestAiJobRow.estimated_cost !== undefined
              ? Number(latestAiJobRow.estimated_cost)
              : null,
          actualTokens: Number(latestAiJobRow.actual_tokens || 0),
          actualCost:
            latestAiJobRow.actual_cost !== null && latestAiJobRow.actual_cost !== undefined
              ? Number(latestAiJobRow.actual_cost)
              : null,
          currency: String(latestAiJobRow.currency || 'CNY'),
          modelUsed: String(latestAiJobRow.model_used || ''),
          detectedExpectedCount:
            typeof resObj.detectedExpectedCount === 'number' ? resObj.detectedExpectedCount : null,
          detectedTotalScore: typeof resObj.detectedTotalScore === 'number' ? resObj.detectedTotalScore : null,
          detectedDurationMinutes:
            typeof resObj.detectedDurationMinutes === 'number' ? resObj.detectedDurationMinutes : null,
          findings: Array.isArray(resObj.findings) ? (resObj.findings as any[]) : [],
          errorMessage: String(latestAiJobRow.error_message || ''),
          createdAt: String(latestAiJobRow.created_at),
          updatedAt: String(latestAiJobRow.updated_at),
        };
      })()
    : null;

  const slots: PastPaperWorkbenchSlot[] = [];

  entries.forEach((entry, idx) => {
    const order = idx + 1;
    const rawNumber = entry.rawNumber || String(order);
    const sectionTitle = entry.sectionTitle || '';
    const scoreSource: QuestionScoreSource = entry.scoreSource || 'estimated_by_type';
    const q = qMap.get(entry.questionId) || null;
    const anomalies: Exclude<PastPaperAnomalyFilter, 'all'>[] = [];
    const anomalyReasons: string[] = [];

    if (!q) {
      anomalies.push('suspected_missing');
      anomalyReasons.push('原关联题库题目已删除、停用或不可访问');
    } else {
      if (q.needsImage && (!q.media || q.media.length === 0)) {
        anomalies.push('missing_image');
        anomalyReasons.push('题目标记需要配图但尚未上传原卷配图');
      }
      if (!q.answer || !q.answer.trim()) {
        anomalies.push('missing_answer');
        anomalyReasons.push('缺少标准答案');
      }
      if (scoreSource === 'estimated_by_type' || scoreSource === 'none') {
        anomalies.push('score_unverified');
        anomalyReasons.push(scoreSource === 'none' ? '暂无分值' : `当前为系统按题型估算分值（${entry.maxScore}分），待核验`);
      }
      if ((qidCounts.get(entry.questionId) || 0) > 1) {
        anomalies.push('duplicate');
        anomalyReasons.push('该题在本试卷中重复引用');
      }
      const rk = `${sectionTitle}::${rawNumber}`;
      if ((rawNumKeyCounts.get(rk) || 0) > 1 || !rawNumber.trim()) {
        anomalies.push('number_anomaly');
        anomalyReasons.push('题号重复或缺失');
      }
      if (entry.matchConfidence !== null && entry.matchConfidence !== undefined && entry.matchConfidence < 0.75) {
        anomalies.push('low_confidence');
        anomalyReasons.push(`匹配置信度偏低（${Math.round(entry.matchConfidence * 100)}%）`);
      }
    }

    const itemReviewStatus =
      entry.itemReviewStatus ||
      (q && q.verifiedStatus === 'human_verified' && anomalies.length === 0 ? 'verified' : 'pending');
    if (itemReviewStatus === 'verified') {
      anomalies.push('verified');
    }

    slots.push({
      slotKey: q ? `linked:${order}:${q.id}` : `missing:${order}:${entry.questionId}`,
      kind: q ? 'linked' : 'missing_slot',
      order,
      rawNumber,
      sectionTitle,
      maxScore: entry.maxScore,
      scoreSource,
      originalScore: entry.originalScore ?? (entry.score && entry.score > 0 ? entry.score : null),
      outOfScope: Boolean(entry.outOfScope || q?.scopeStatus === 'out_of_scope'),
      questionId: entry.questionId,
      question: q,
      matchConfidence: entry.matchConfidence ?? null,
      sourcePage: entry.sourcePage ?? null,
      bbox: entry.bbox ?? null,
      itemReviewStatus,
      reviewNote: entry.reviewNote || '',
      anomalies,
      anomalyReasons,
      missingReason: q ? undefined : '原关联题目缺失，可从题库重新关联、框选识别或手动补录',
    });
  });

  // Add suspected numbering gaps as actionable workbench entries (so super-admin can click to fill OR mark normal skip!)
  const confirmedSkips = summary.audit.confirmedNormalSkips || [];
  const numbering = analyzeNumberingContinuity(entries, confirmedSkips, summary.paperEdition);
  numbering.suspectedGapEntries.forEach((gap, gIdx) => {
    const aiMatches =
      latestAiJob?.findings
        .filter((f) => f.recommendedQuestionId && f.rawNumber === gap.rawNumber)
        .map((f) => ({
          questionId: String(f.recommendedQuestionId),
          stemPreview: f.recommendedStemPreview || f.summary,
          type: 'short_answer',
          score: f.confidence,
          reason: f.summary,
        })) || [];

    slots.push({
      slotKey: `gap:${gap.sectionTitle || 'all'}:${gap.rawNumber}:${gIdx}`,
      kind: 'suspected_gap',
      order: entries.length + gIdx + 1,
      rawNumber: gap.rawNumber,
      sectionTitle: gap.sectionTitle,
      maxScore: 0,
      scoreSource: 'none',
      originalScore: null,
      outOfScope: false,
      questionId: null,
      question: null,
      matchConfidence: null,
      sourcePage: null,
      bbox: null,
      itemReviewStatus: 'flagged',
      reviewNote: '',
      anomalies: ['suspected_missing', 'number_anomaly'],
      anomalyReasons: [`题号连续性检测到疑似缺失「${gap.displayLabel}」（尚未确认是否为原卷本身跳号）`],
      missingReason: '可点击从公共题库关联、框选原卷识别、手动补录，或标记为「原卷本身正常跳号」',
      aiRecommendedMatches: aiMatches,
    });
  });

  const anomalyCounts: Record<PastPaperAnomalyFilter, number> = {
    all: slots.length,
    suspected_missing: 0,
    missing_image: 0,
    missing_answer: 0,
    score_unverified: 0,
    duplicate: 0,
    number_anomaly: 0,
    low_confidence: 0,
    verified: 0,
  };
  for (const s of slots) {
    for (const a of s.anomalies) {
      anomalyCounts[a] = (anomalyCounts[a] || 0) + 1;
    }
  }

  const reviewLogs = (
    db
      .prepare(
        `SELECT l.*, COALESCE(u.display_name, u.username, '超管') AS actor_name
         FROM past_paper_review_logs l
         LEFT JOIN users u ON u.id = l.actor_user_id
         WHERE l.template_id = ?
         ORDER BY l.created_at DESC LIMIT 50`
      )
      .all(templateId) as Array<Record<string, unknown>>
  ).map<PastPaperReviewLogItem>((r) => ({
    id: String(r.id),
    templateId: String(r.template_id),
    actorUserId: String(r.actor_user_id),
    actorName: String(r.actor_name || '超管'),
    action: String(r.action),
    prevReviewStatus: String(r.prev_review_status || ''),
    nextReviewStatus: String(r.next_review_status || ''),
    note: String(r.note || ''),
    diff: safeJsonParse<Record<string, unknown>>(String(r.diff_json || '{}'), {}),
    createdAt: String(r.created_at),
  }));

  const feedbacks = (
    db
      .prepare(
        `SELECT f.*, COALESCE(u.display_name, u.username, '学生') AS reporter_name
         FROM past_paper_feedbacks f
         LEFT JOIN users u ON u.id = f.user_id
         WHERE f.template_id = ?
         ORDER BY CASE f.status WHEN 'open' THEN 0 ELSE 1 END, f.created_at DESC LIMIT 100`
      )
      .all(templateId) as Array<Record<string, unknown>>
  ).map<PastPaperFeedbackItem>((r) => ({
    id: String(r.id),
    templateId: String(r.template_id),
    courseId: String(r.course_id),
    questionId: r.question_id ? String(r.question_id) : null,
    rawNumber: String(r.raw_number || ''),
    userId: String(r.user_id),
    reporterName: String(r.reporter_name || '学生'),
    feedbackType: String(r.feedback_type || 'other') as PastPaperFeedbackType,
    detail: String(r.detail || ''),
    status: String(r.status || 'open') as PastPaperFeedbackItem['status'],
    resolvedBy: r.resolved_by ? String(r.resolved_by) : null,
    resolvedNote: String(r.resolved_note || ''),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  }));

  return {
    template: summary,
    slots,
    anomalyCounts,
    reviewLogs,
    feedbacks,
    latestAiJob,
    pageImages: loadPageImagesForTemplate(row),
  };
}

/**
 * Action 1: Search public course question bank for linking into a missing/wrong slot.
 */
export function searchPublicQuestionsForPaper(
  admin: AuthUser,
  templateId: string,
  params: { query?: string; type?: string; limit?: number }
): Array<{
  id: string;
  type: string;
  stem: string;
  answer: string;
  sourceBasis: string;
  sourceQuestionNo: string;
  needsImage: boolean;
  alreadyInPaper: boolean;
}> {
  assertSuperAdmin(admin);
  const row = loadTemplateRowOrThrow(templateId);
  const courseId = String(row.course_id);
  assertCourseManage(admin, courseId);

  const existingIds = new Set(parseTemplateQuestionEntries(row.question_items_json).map((e) => e.questionId));
  const limit = Math.min(40, Math.max(1, Number(params.limit || 20)));
  const kw = String(params.query || '').trim();
  const typeFilter = String(params.type || '').trim();

  const where: string[] = [
    'course_id = ?',
    'owner_user_id IS NULL',
    "COALESCE(visibility, 'public') = 'public'",
    "COALESCE(quality_status, 'unverified') != 'disabled'",
  ];
  const args: Array<string | number> = [courseId];

  if (typeFilter && typeFilter !== 'all') {
    where.push('type = ?');
    args.push(typeFilter);
  }
  if (kw) {
    where.push('(stem LIKE ? OR answer LIKE ? OR source_basis LIKE ? OR source_question_no LIKE ?)');
    const like = `%${kw}%`;
    args.push(like, like, like, like);
  }

  const rows = db
    .prepare(
      `SELECT id, type, stem, answer, source_basis, source_question_no, needs_image
       FROM questions
       WHERE ${where.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(...args, limit) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    type: String(r.type || 'short_answer'),
    stem: String(r.stem || ''),
    answer: String(r.answer || ''),
    sourceBasis: String(r.source_basis || ''),
    sourceQuestionNo: String(r.source_question_no || ''),
    needsImage: Number(r.needs_image || 0) === 1,
    alreadyInPaper: existingIds.has(String(r.id)),
  }));
}

/**
 * Action 2 & 9: Link an existing public bank question at an exact slot position OR replace a wrongly linked question.
 * NEVER rebuilds or overwrites the entire paper, and NEVER alters historical `exams` snapshots!
 */
export function insertOrReplacePaperSlotQuestionByAdmin(
  admin: AuthUser,
  templateId: string,
  params: {
    questionId: string;
    insertAtOrder?: number;
    replaceOrder?: number;
    rawNumber?: string;
    sectionTitle?: string;
    score?: number | null;
    scoreSource?: QuestionScoreSource;
    sourcePage?: number | null;
    bbox?: [number, number, number, number] | null;
    note?: string;
  }
): PastPaperReviewWorkbenchPayload {
  assertSuperAdmin(admin);
  const row = loadTemplateRowOrThrow(templateId);
  const courseId = String(row.course_id);
  assertCourseManage(admin, courseId);

  const qRow = db
    .prepare(
      `SELECT id, type, scope_status FROM questions
       WHERE id = ? AND course_id = ? AND owner_user_id IS NULL
         AND COALESCE(visibility, 'public') = 'public'
         AND COALESCE(quality_status, 'unverified') != 'disabled'`
    )
    .get(params.questionId, courseId) as { id: string; type: string; scope_status: string } | undefined;

  if (!qRow) {
    throw new HttpError(400, '所选题目不存在或不属于本课程公共题库', 'INVALID_QUESTION');
  }

  const entries = parseTemplateQuestionEntries(row.question_items_json);
  const prevReviewStatus = normalizeReviewStatus(row.review_status);
  const nextReviewStatus = computeNextReviewStatusAfterEdit(prevReviewStatus);

  const explicitScore = typeof params.score === 'number' && Number.isFinite(params.score) && params.score > 0 ? params.score : null;
  const reqSource = normalizeQuestionScoreSource(params.scoreSource);
  const scoreSource: QuestionScoreSource =
    reqSource || (explicitScore !== null ? 'manual_confirmed' : 'estimated_by_type');
  const maxScore =
    scoreSource === 'none'
      ? 0
      : explicitScore !== null
        ? explicitScore
        : defaultScoreForQuestionType(qRow.type);

  const newEntry: ExamTemplateQuestionEntry = {
    questionId: qRow.id,
    maxScore,
    score: scoreSource === 'original_paper' || scoreSource === 'manual_confirmed' ? maxScore : undefined,
    scoreSource,
    originalScore: scoreSource === 'original_paper' || scoreSource === 'manual_confirmed' ? maxScore : null,
    rawNumber: String(params.rawNumber || '').trim() || String(entries.length + 1),
    sectionTitle: String(params.sectionTitle || '').trim(),
    type: qRow.type,
    outOfScope: qRow.scope_status === 'out_of_scope',
    sourcePage: params.sourcePage ?? null,
    bbox: params.bbox ?? null,
    itemReviewStatus: 'verified',
    reviewNote: params.note || '',
  };

  let actionName = 'insert_slot_question';
  if (typeof params.replaceOrder === 'number' && params.replaceOrder >= 1 && params.replaceOrder <= entries.length) {
    const prev = entries[params.replaceOrder - 1];
    entries[params.replaceOrder - 1] = {
      ...newEntry,
      rawNumber: String(params.rawNumber || prev.rawNumber || params.replaceOrder).trim(),
      sectionTitle: params.sectionTitle !== undefined ? String(params.sectionTitle).trim() : prev.sectionTitle || '',
    };
    actionName = 'replace_slot_question';
  } else {
    const idx =
      typeof params.insertAtOrder === 'number'
        ? Math.max(0, Math.min(entries.length, Math.round(params.insertAtOrder) - 1))
        : entries.length;
    entries.splice(idx, 0, newEntry);
  }

  const reordered = entries.map((e, i) => ({ ...e, order: i + 1 }));
  const { totalScore, sectionSummary } = recomputeSectionSummaryAndTotal(reordered);
  const cov = safeJsonParse<Record<string, unknown>>(String(row.scope_coverage_json || '{}'), {});
  cov.sectionSummary = sectionSummary;
  const now = nowIso();

  runInTransaction(() => {
    db.prepare(`
      UPDATE exam_templates
      SET question_items_json = ?, total_score = ?, scope_coverage_json = ?,
          review_status = ?, updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(reordered), totalScore, JSON.stringify(cov), nextReviewStatus, now, templateId);

    recordPastPaperReviewLog({
      templateId,
      courseId,
      actorUserId: admin.id,
      action: actionName,
      prevReviewStatus,
      nextReviewStatus,
      note: params.note || `${actionName === 'replace_slot_question' ? '替换' : '关联插入'}第 ${newEntry.rawNumber} 题`,
      diff: { questionId: qRow.id, rawNumber: newEntry.rawNumber, sectionTitle: newEntry.sectionTitle, maxScore },
    });
  });

  invalidatePastPaperAuditCacheByTemplate(templateId);
  return getPastPaperReviewWorkbenchForAdmin(admin, templateId);
}

/**
 * Action 4: Manually author (or persist AI-cropped) missing question directly into public bank + insert at exact slot!
 */
export function createAndInsertMissingPaperQuestionByAdmin(
  admin: AuthUser,
  templateId: string,
  params: {
    insertAtOrder?: number;
    replaceOrder?: number;
    rawNumber?: string;
    sectionTitle?: string;
    score?: number | null;
    scoreSource?: QuestionScoreSource;
    type: QuestionType;
    difficulty?: QuestionDifficulty;
    stem: string;
    options?: string[];
    answer?: string;
    explanation?: string;
    sourcePage?: number | null;
    bbox?: [number, number, number, number] | null;
    note?: string;
  }
): PastPaperReviewWorkbenchPayload {
  assertSuperAdmin(admin);
  const row = loadTemplateRowOrThrow(templateId);
  const courseId = String(row.course_id);
  assertCourseManage(admin, courseId);

  const stem = String(params.stem || '').trim();
  if (!stem) throw new HttpError(400, '题干不能为空', 'VALIDATION_ERROR');
  const options = Array.isArray(params.options) ? params.options.map((o) => String(o).trim()).filter(Boolean) : [];
  const answer = String(params.answer || '').trim();
  const qType: QuestionType = params.type || 'short_answer';

  if (qType === 'single_choice' || qType === 'multiple_choice') {
    const check = inspectChoiceQuestion({ type: qType, stem, options, answer });
    if (!check.valid) {
      throw new HttpError(400, `选择题结构校验未通过：${check.anomalies.map((i) => i.message).join('；')}`, 'INVALID_CHOICE_STRUCTURE');
    }
  }

  const qid = uid();
  const now = nowIso();
  const rawNumber = String(params.rawNumber || '').trim();
  const sectionTitle = String(params.sectionTitle || '').trim();
  const sourceBasis = `${String(row.title)} ${sectionTitle ? `${sectionTitle} ` : ''}第${rawNumber || '?'}题`.trim();

  runInTransaction(() => {
    db.prepare(`
      INSERT INTO questions (
        id, course_id, type, difficulty, stem, options_json, answer, explanation,
        source, is_ai_generated, visibility, quality_status, verified_status,
        scope_status, source_basis, source_material_id, source_question_no, source_page,
        stem_hash, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'extracted_past_exam', 0, 'public', 'human_verified', 'human_verified', 'in_scope', ?, ?, ?, ?, ?, ?)
    `).run(
      qid,
      courseId,
      qType,
      params.difficulty || 'medium',
      stem,
      JSON.stringify(options),
      answer,
      String(params.explanation || '').trim(),
      sourceBasis,
      row.source_material_id ? String(row.source_material_id) : null,
      rawNumber,
      params.sourcePage ?? null,
      computeStemHash(stem),
      now
    );

    db.prepare(`
      INSERT INTO question_source_records (
        id, question_id, course_id, import_job_id, source_type, exam_year, semester,
        paper_name, paper_variant, raw_number, paper_score, contributor_user_id, created_at
      ) VALUES (?, ?, ?, ?, 'past_exam', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      uid(),
      qid,
      courseId,
      row.import_job_id ? String(row.import_job_id) : null,
      String(row.exam_year || ''),
      String(row.semester || ''),
      String(row.title || ''),
      String(row.paper_variant || ''),
      rawNumber,
      typeof params.score === 'number' && params.score > 0 ? params.score : null,
      admin.id,
      now
    );
  });

  return insertOrReplacePaperSlotQuestionByAdmin(admin, templateId, {
    questionId: qid,
    insertAtOrder: params.insertAtOrder,
    replaceOrder: params.replaceOrder,
    rawNumber: rawNumber || undefined,
    sectionTitle,
    score: params.score,
    scoreSource: params.scoreSource || (typeof params.score === 'number' && params.score > 0 ? 'manual_confirmed' : 'estimated_by_type'),
    sourcePage: params.sourcePage ?? null,
    bbox: params.bbox ?? null,
    note: params.note || '原卷复核工作台补录缺题',
  });
}

/**
 * Action 5: Edit slot rawNumber, sectionTitle, score & scoreSource, page/bbox, itemReviewStatus, reorder, or remove duplicate.
 */
export function patchPaperSlotByAdmin(
  admin: AuthUser,
  templateId: string,
  params: {
    order: number;
    rawNumber?: string;
    sectionTitle?: string;
    maxScore?: number | null;
    scoreSource?: QuestionScoreSource;
    sourcePage?: number | null;
    bbox?: [number, number, number, number] | null;
    itemReviewStatus?: 'pending' | 'ai_checked' | 'verified' | 'flagged';
    reviewNote?: string;
    newOrder?: number;
    remove?: boolean;
  }
): PastPaperReviewWorkbenchPayload {
  assertSuperAdmin(admin);
  const row = loadTemplateRowOrThrow(templateId);
  const courseId = String(row.course_id);
  assertCourseManage(admin, courseId);

  const entries = parseTemplateQuestionEntries(row.question_items_json);
  const idx = Math.round(params.order) - 1;
  if (idx < 0 || idx >= entries.length) {
    throw new HttpError(404, '目标题位不存在', 'NOT_FOUND');
  }

  const prevReviewStatus = normalizeReviewStatus(row.review_status);
  const structuralChange =
    Boolean(params.remove) ||
    params.rawNumber !== undefined ||
    params.sectionTitle !== undefined ||
    params.maxScore !== undefined ||
    params.newOrder !== undefined;
  const nextReviewStatus = structuralChange ? computeNextReviewStatusAfterEdit(prevReviewStatus) : prevReviewStatus;

  const target = { ...entries[idx] };
  if (params.remove) {
    if (entries.length <= 1) {
      throw new HttpError(400, '试卷至少需要保留 1 道题', 'BAD_REQUEST');
    }
    entries.splice(idx, 1);
  } else {
    if (params.rawNumber !== undefined) target.rawNumber = String(params.rawNumber).trim();
    if (params.sectionTitle !== undefined) target.sectionTitle = String(params.sectionTitle).trim();
    if (params.sourcePage !== undefined) target.sourcePage = params.sourcePage;
    if (params.bbox !== undefined) target.bbox = params.bbox;
    if (params.itemReviewStatus !== undefined) target.itemReviewStatus = params.itemReviewStatus;
    if (params.reviewNote !== undefined) target.reviewNote = String(params.reviewNote);

    if (params.maxScore !== undefined || params.scoreSource !== undefined) {
      const reqSrc = normalizeQuestionScoreSource(params.scoreSource);
      const num = typeof params.maxScore === 'number' && Number.isFinite(params.maxScore) && params.maxScore > 0 ? params.maxScore : null;
      if (reqSrc === 'none') {
        target.scoreSource = 'none';
        target.maxScore = 0;
        target.score = undefined;
        target.originalScore = null;
      } else if (num !== null) {
        target.scoreSource = reqSrc || 'manual_confirmed';
        target.maxScore = num;
        if (target.scoreSource === 'original_paper' || target.scoreSource === 'manual_confirmed') {
          target.score = num;
          target.originalScore = num;
        } else {
          target.score = undefined;
          target.originalScore = null;
        }
      } else if (reqSrc) {
        target.scoreSource = reqSrc;
      }
    }

    entries[idx] = target;
    if (typeof params.newOrder === 'number' && params.newOrder >= 1 && params.newOrder <= entries.length && params.newOrder !== params.order) {
      const [moved] = entries.splice(idx, 1);
      entries.splice(Math.round(params.newOrder) - 1, 0, moved);
    }
  }

  const reordered = entries.map((e, i) => ({ ...e, order: i + 1 }));
  const { totalScore, sectionSummary } = recomputeSectionSummaryAndTotal(reordered);
  const cov = safeJsonParse<Record<string, unknown>>(String(row.scope_coverage_json || '{}'), {});
  cov.sectionSummary = sectionSummary;
  const now = nowIso();

  runInTransaction(() => {
    db.prepare(`
      UPDATE exam_templates
      SET question_items_json = ?, total_score = ?, scope_coverage_json = ?,
          review_status = ?, updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(reordered), totalScore, JSON.stringify(cov), nextReviewStatus, now, templateId);

    recordPastPaperReviewLog({
      templateId,
      courseId,
      actorUserId: admin.id,
      action: params.remove ? 'remove_slot' : 'patch_slot',
      prevReviewStatus,
      nextReviewStatus,
      note: params.reviewNote || (params.remove ? `移除第 ${params.order} 位重复/无效题` : `更新第 ${target.rawNumber} 题属性`),
      diff: { order: params.order, rawNumber: target.rawNumber, maxScore: target.maxScore, scoreSource: target.scoreSource },
    });
  });

  invalidatePastPaperAuditCacheByTemplate(templateId);
  return getPastPaperReviewWorkbenchForAdmin(admin, templateId);
}

/**
 * Action 6 & 8: Confirm a numbering skip as normal (`normal_skip`) or mark temporarily unconfirmable (`unconfirmed`).
 * Persisted in `confirmed_normal_skips_json` and ALWAYS preserved across future rescans!
 */
export function confirmNormalSkipByAdmin(
  admin: AuthUser,
  templateId: string,
  params: {
    rawNumber: string;
    sectionTitle?: string;
    reason?: string;
    status?: 'normal_skip' | 'unconfirmed';
    remove?: boolean;
  }
): PastPaperReviewWorkbenchPayload {
  assertSuperAdmin(admin);
  const row = loadTemplateRowOrThrow(templateId);
  const courseId = String(row.course_id);
  assertCourseManage(admin, courseId);

  const rawNumber = String(params.rawNumber || '').trim();
  if (!rawNumber) throw new HttpError(400, '题号不能为空', 'VALIDATION_ERROR');
  const sectionTitle = String(params.sectionTitle || '').trim();
  const targetKey = buildSkipMatchKey(sectionTitle, rawNumber);

  const existing = parseConfirmedNormalSkips(row.confirmed_normal_skips_json);
  const filtered = existing.filter((s) => buildSkipMatchKey(s.sectionTitle, s.rawNumber) !== targetKey);

  const now = nowIso();
  if (!params.remove) {
    const entry: ConfirmedNormalSkip = {
      rawNumber,
      sectionTitle,
      reason: String(params.reason || (params.status === 'unconfirmed' ? '暂时无法确认' : '原卷本身跳号')).trim(),
      confirmedBy: admin.id,
      confirmedAt: now,
      status: params.status === 'unconfirmed' ? 'unconfirmed' : 'normal_skip',
    };
    filtered.push(entry);
  }

  const prevReviewStatus = normalizeReviewStatus(row.review_status);
  const nextReviewStatus = prevReviewStatus === 'pending_review' ? 'in_review' : prevReviewStatus;

  runInTransaction(() => {
    db.prepare(`
      UPDATE exam_templates
      SET confirmed_normal_skips_json = ?, review_status = ?, updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(filtered), nextReviewStatus, now, templateId);

    recordPastPaperReviewLog({
      templateId,
      courseId,
      actorUserId: admin.id,
      action: params.remove ? 'remove_normal_skip' : 'confirm_normal_skip',
      prevReviewStatus,
      nextReviewStatus,
      note: params.remove ? `撤销题号 ${rawNumber} 的跳号确认` : `确认题号 ${rawNumber}：${params.reason || '原卷本身正常跳号'}`,
      diff: { rawNumber, sectionTitle, status: params.status || 'normal_skip' },
    });
  });

  invalidatePastPaperAuditCacheByTemplate(templateId);
  return getPastPaperReviewWorkbenchForAdmin(admin, templateId);
}

/**
 * Action 7: Update paper edition (`full_original` | `recall_edition` | `excerpt` | `teacher_selected` | `partial_original`),
 * manually confirmed expected question count (NEVER overwritten by auto inference!), original total score & duration.
 */
export function updatePaperEditionAndMetaByAdmin(
  admin: AuthUser,
  templateId: string,
  params: {
    paperEdition?: PastPaperEdition;
    expectedQuestionCount?: number | null;
    expectedCountSource?: ExpectedCountSource;
    originalTotalScore?: number | null;
    originalDurationMinutes?: number | null;
    note?: string;
  }
): PastPaperReviewWorkbenchPayload {
  assertSuperAdmin(admin);
  const row = loadTemplateRowOrThrow(templateId);
  const courseId = String(row.course_id);
  assertCourseManage(admin, courseId);

  const paperEdition = params.paperEdition ? normalizePaperEdition(params.paperEdition) : normalizePaperEdition(row.paper_edition);
  const nextExpected =
    params.expectedQuestionCount !== undefined
      ? params.expectedQuestionCount && params.expectedQuestionCount > 0
        ? Math.round(params.expectedQuestionCount)
        : null
      : row.expected_question_count !== null && row.expected_question_count !== undefined
        ? Number(row.expected_question_count)
        : null;

  const nextExpectedSource: ExpectedCountSource =
    nextExpected === null
      ? 'unknown'
      : params.expectedCountSource
        ? normalizeExpectedCountSource(params.expectedCountSource)
        : params.expectedQuestionCount !== undefined
          ? 'manual_confirmed'
          : normalizeExpectedCountSource(row.expected_count_source);

  const nextOrigTotal =
    params.originalTotalScore !== undefined
      ? params.originalTotalScore && params.originalTotalScore > 0
        ? params.originalTotalScore
        : null
      : row.original_total_score !== null && row.original_total_score !== undefined
        ? Number(row.original_total_score)
        : null;

  const nextOrigDur =
    params.originalDurationMinutes !== undefined
      ? params.originalDurationMinutes && params.originalDurationMinutes > 0
        ? Math.round(params.originalDurationMinutes)
        : null
      : row.original_duration_minutes !== null && row.original_duration_minutes !== undefined
        ? Number(row.original_duration_minutes)
        : null;

  const meta = safeJsonParse<Record<string, unknown>>(String(row.paper_meta_json || '{}'), {});
  meta.paperEdition = paperEdition;
  meta.expectedCountSource = nextExpectedSource;
  if (params.originalDurationMinutes !== undefined) {
    meta.durationSource = nextOrigDur !== null ? 'manual_confirmed' : 'unverified';
  }
  if (params.originalTotalScore !== undefined) {
    meta.totalScoreSource = nextOrigTotal !== null ? 'manual_confirmed' : 'unverified';
  }

  const prevReviewStatus = normalizeReviewStatus(row.review_status);
  const nextReviewStatus = prevReviewStatus === 'pending_review' ? 'in_review' : prevReviewStatus;
  const now = nowIso();

  runInTransaction(() => {
    db.prepare(`
      UPDATE exam_templates
      SET paper_edition = ?, expected_question_count = ?, expected_count_source = ?,
          original_total_score = ?, original_duration_minutes = ?,
          duration_minutes = COALESCE(?, duration_minutes),
          paper_meta_json = ?, review_status = ?, updated_at = ?
      WHERE id = ?
    `).run(
      paperEdition,
      nextExpected,
      nextExpectedSource,
      nextOrigTotal,
      nextOrigDur,
      nextOrigDur,
      JSON.stringify(meta),
      nextReviewStatus,
      now,
      templateId
    );

    recordPastPaperReviewLog({
      templateId,
      courseId,
      actorUserId: admin.id,
      action: 'update_edition_and_meta',
      prevReviewStatus,
      nextReviewStatus,
      note: params.note || `更新原卷版本属性（${paperEdition}，总题数=${nextExpected ?? '待确认'}）`,
      diff: { paperEdition, expectedQuestionCount: nextExpected, expectedCountSource: nextExpectedSource, originalTotalScore: nextOrigTotal, originalDurationMinutes: nextOrigDur },
    });
  });

  invalidatePastPaperAuditCacheByTemplate(templateId);
  return getPastPaperReviewWorkbenchForAdmin(admin, templateId);
}

/**
 * Independent Review Status Lifecycle Transition (P0 #5):
 * Allows confirming partial/recall papers as `human_verified` (displayed as 「已核验 · 部分收录」),
 * recording reviewer identity, timestamp, note, and audit history.
 */
export function updatePastPaperReviewStatusByAdmin(
  admin: AuthUser,
  templateId: string,
  params: { reviewStatus: PastPaperReviewStatus; note?: string }
): PastPaperReviewWorkbenchPayload {
  assertSuperAdmin(admin);
  const row = loadTemplateRowOrThrow(templateId);
  const courseId = String(row.course_id);
  assertCourseManage(admin, courseId);

  const nextStatus = normalizeReviewStatus(params.reviewStatus);
  const prevStatus = normalizeReviewStatus(row.review_status);
  const now = nowIso();
  const nextVerifiedStatus =
    nextStatus === 'human_verified'
      ? 'human_verified'
      : nextStatus === 'ai_prereviewed'
        ? 'ai_reviewed'
        : 'unverified';

  runInTransaction(() => {
    db.prepare(`
      UPDATE exam_templates
      SET review_status = ?, verified_status = ?,
          reviewed_by = ?, reviewed_at = ?, review_note = ?,
          legacy_review_unconfirmed = 0, updated_at = ?
      WHERE id = ?
    `).run(
      nextStatus,
      nextVerifiedStatus,
      admin.id,
      now,
      String(params.note || '').slice(0, 500),
      now,
      templateId
    );

    recordPastPaperReviewLog({
      templateId,
      courseId,
      actorUserId: admin.id,
      action: 'update_review_status',
      prevReviewStatus: prevStatus,
      nextReviewStatus: nextStatus,
      note: params.note || `审核状态变更：${prevStatus} -> ${nextStatus}`,
      diff: { prevVerifiedStatus: row.verified_status, nextVerifiedStatus },
    });
  });

  invalidatePastPaperAuditCacheByTemplate(templateId);
  return getPastPaperReviewWorkbenchForAdmin(admin, templateId);
}

// ===== PREVIEWABLE & REVERSIBLE LEGACY VERIFICATION AUDIT MIGRATION =====

export function previewLegacyReviewStatusMigrationForAdmin(
  admin: AuthUser,
  courseId: string
): LegacyReviewStatusMigrationPreview {
  assertSuperAdmin(admin);
  assertCourseManage(admin, courseId);

  const rows = db
    .prepare(
      `SELECT id, title, exam_year, verified_status, review_status, question_items_json, reviewed_by, legacy_review_unconfirmed
       FROM exam_templates
       WHERE course_id = ? AND paper_kind = 'past_exam' AND verified_status = 'human_verified'
         AND (reviewed_by IS NULL OR legacy_review_unconfirmed = 1)
       ORDER BY exam_year DESC, title ASC`
    )
    .all(courseId) as Array<Record<string, unknown>>;

  return {
    courseId,
    affectedCount: rows.length,
    templates: rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      examYear: String(r.exam_year || ''),
      currentVerifiedStatus: String(r.verified_status || 'human_verified'),
      currentReviewStatus: normalizeReviewStatus(r.review_status),
      questionCount: parseTemplateQuestionEntries(r.question_items_json).length,
      hasReviewEvidence: Boolean(r.reviewed_by),
      proposedVerifiedStatus: 'unverified',
      proposedReviewStatus: 'pending_review',
    })),
  };
}

export function applyLegacyReviewStatusMigrationForAdmin(
  admin: AuthUser,
  courseId: string
): { batchId: string; migratedCount: number; templateIds: string[] } {
  assertSuperAdmin(admin);
  assertCourseManage(admin, courseId);

  const preview = previewLegacyReviewStatusMigrationForAdmin(admin, courseId);
  const batchId = `legacy-mig-${uid()}`;
  const now = nowIso();
  const ids = preview.templates.map((t) => t.id);

  runInTransaction(() => {
    for (const t of preview.templates) {
      db.prepare(`
        UPDATE exam_templates
        SET verified_status = 'unverified', review_status = 'pending_review',
            legacy_review_unconfirmed = 1, updated_at = ?
        WHERE id = ?
      `).run(now, t.id);

      recordPastPaperReviewLog({
        templateId: t.id,
        courseId,
        actorUserId: admin.id,
        action: 'legacy_review_migration_apply',
        prevReviewStatus: t.currentReviewStatus,
        nextReviewStatus: 'pending_review',
        note: `历史自动核验状态重置为待复核（批次 ${batchId}，支持一键回滚）`,
        diff: { batchId, prevVerifiedStatus: t.currentVerifiedStatus, prevReviewStatus: t.currentReviewStatus },
      });
    }
  });

  for (const id of ids) invalidatePastPaperAuditCacheByTemplate(id);
  return { batchId, migratedCount: ids.length, templateIds: ids };
}

export function rollbackLegacyReviewStatusMigrationForAdmin(
  admin: AuthUser,
  courseId: string,
  batchId: string
): { restoredCount: number } {
  assertSuperAdmin(admin);
  assertCourseManage(admin, courseId);

  const logs = db
    .prepare(
      `SELECT template_id, diff_json FROM past_paper_review_logs
       WHERE course_id = ? AND action = 'legacy_review_migration_apply' AND diff_json LIKE ?`
    )
    .all(courseId, `%${batchId}%`) as Array<{ template_id: string; diff_json: string }>;

  const now = nowIso();
  let restoredCount = 0;

  runInTransaction(() => {
    for (const log of logs) {
      const diff = safeJsonParse<Record<string, unknown>>(log.diff_json, {});
      if (diff.batchId !== batchId) continue;
      const prevVerified = String(diff.prevVerifiedStatus || 'human_verified');
      const prevReview = normalizeReviewStatus(diff.prevReviewStatus || 'pending_review');
      db.prepare(`
        UPDATE exam_templates
        SET verified_status = ?, review_status = ?, updated_at = ?
        WHERE id = ?
      `).run(prevVerified, prevReview, now, log.template_id);

      recordPastPaperReviewLog({
        templateId: log.template_id,
        courseId,
        actorUserId: admin.id,
        action: 'legacy_review_migration_rollback',
        prevReviewStatus: 'pending_review',
        nextReviewStatus: prevReview,
        note: `回滚历史核验状态迁移批次 ${batchId}`,
        diff: { batchId, restoredVerifiedStatus: prevVerified },
      });
      invalidatePastPaperAuditCacheByTemplate(log.template_id);
      restoredCount += 1;
    }
  });

  return { restoredCount };
}

// ===== STUDENT FEEDBACK SUBMISSION & ADMIN RESOLUTION =====

const VALID_FEEDBACK_TYPES = new Set<PastPaperFeedbackType>([
  'missing_question',
  'wrong_question',
  'wrong_answer',
  'missing_image',
  'other',
]);

export function submitPastPaperFeedbackForUser(
  user: AuthUser,
  templateId: string,
  params: {
    feedbackType: PastPaperFeedbackType;
    detail: string;
    questionId?: string | null;
    rawNumber?: string;
  }
): PastPaperFeedbackItem {
  const row = loadTemplateRowOrThrow(templateId);
  const courseId = String(row.course_id);
  assertCourseAccess(user, courseId);

  const feedbackType: PastPaperFeedbackType = VALID_FEEDBACK_TYPES.has(params.feedbackType)
    ? params.feedbackType
    : 'other';
  const detail = String(params.detail || '').trim();
  if (!detail || detail.length < 2) {
    throw new HttpError(400, '请填写具体的问题说明（如题号、缺题/错题描述）', 'VALIDATION_ERROR');
  }

  const id = uid();
  const now = nowIso();
  db.prepare(`
    INSERT INTO past_paper_feedbacks (
      id, template_id, course_id, question_id, raw_number, user_id,
      feedback_type, detail, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
  `).run(
    id,
    templateId,
    courseId,
    params.questionId || null,
    String(params.rawNumber || '').trim().slice(0, 32),
    user.id,
    feedbackType,
    detail.slice(0, 1000),
    now,
    now
  );

  return {
    id,
    templateId,
    courseId,
    questionId: params.questionId || null,
    rawNumber: String(params.rawNumber || '').trim().slice(0, 32),
    userId: user.id,
    reporterName: user.displayName || user.username,
    feedbackType,
    detail: detail.slice(0, 1000),
    status: 'open',
    resolvedBy: null,
    resolvedNote: '',
    createdAt: now,
    updatedAt: now,
  };
}

export function resolvePastPaperFeedbackByAdmin(
  admin: AuthUser,
  feedbackId: string,
  params: { status: 'resolved' | 'dismissed'; resolvedNote?: string }
): { ok: boolean } {
  assertSuperAdmin(admin);
  const fb = db.prepare('SELECT id, template_id, course_id FROM past_paper_feedbacks WHERE id = ?').get(feedbackId) as
    | { id: string; template_id: string; course_id: string }
    | undefined;
  if (!fb) throw new HttpError(404, '反馈记录不存在', 'NOT_FOUND');
  assertCourseManage(admin, fb.course_id);

  const nextStatus = params.status === 'dismissed' ? 'dismissed' : 'resolved';
  const now = nowIso();
  db.prepare(`
    UPDATE past_paper_feedbacks
    SET status = ?, resolved_by = ?, resolved_note = ?, updated_at = ?
    WHERE id = ?
  `).run(nextStatus, admin.id, String(params.resolvedNote || '').slice(0, 500), now, feedbackId);

  recordPastPaperReviewLog({
    templateId: fb.template_id,
    courseId: fb.course_id,
    actorUserId: admin.id,
    action: 'resolve_student_feedback',
    note: params.resolvedNote || `反馈已标记为 ${nextStatus}`,
    diff: { feedbackId, status: nextStatus },
  });

  return { ok: true };
}
