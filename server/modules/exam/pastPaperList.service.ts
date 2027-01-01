import type {
  AuthUser,
  ExamCompletenessStatus,
  ExamTemplateItemSummary,
  PaperSourceCategory,
  PastPaperEdition,
  PastPaperListCardItem,
  PastPaperListFacets,
  PastPaperPaginatedResponse,
  PastPaperReviewStatus,
} from '../../../shared/contracts/index.ts';
import { db, safeJsonParse } from '../../db.ts';
import { assertCourseAccess } from '../../services/coursePermissions.ts';
import { getOrComputeBatchPublicTemplateCache } from './pastPaperCache.service.ts';
import {
  classifyTemplatePaperKind,
  normalizeExpectedCountSource,
  normalizePaperEdition,
  normalizePaperSourceCategory,
  normalizeReviewStatus,
  parseTemplateQuestionEntries,
} from './pastPaperCompleteness.ts';

export interface PastPaperListQueryParams {
  page?: number;
  pageSize?: number;
  sourceCategory?: string;
  year?: string;
  semester?: string;
  variant?: string;
  status?: string;
  reviewStatus?: string;
  edition?: string;
  keyword?: string;
}

interface UserTemplateAttemptStat {
  attemptCount: number;
  bestScore: number | null;
  lastAttemptAt: string | null;
}

/**
 * Fetches current user's attempt count, best score, and last attempt timestamp for ALL templates in a course
 * in ONE SINGLE indexed GROUP BY query (strict per-user isolation, zero N+1!).
 */
export function fetchUserTemplateAttemptStatsBatch(
  courseId: string,
  userId: string
): Map<string, UserTemplateAttemptStat> {
  const rows = db
    .prepare(
      `SELECT template_id,
              COUNT(*) AS attempt_count,
              MAX(CASE WHEN status IN ('graded', 'partially_graded') THEN earned_score ELSE NULL END) AS best_score,
              MAX(started_at) AS last_attempt_at
       FROM exams
       WHERE user_id = ? AND course_id = ? AND template_id IS NOT NULL
       GROUP BY template_id`
    )
    .all(userId, courseId) as Array<{
    template_id: string;
    attempt_count: number;
    best_score: number | null;
    last_attempt_at: string | null;
  }>;

  const map = new Map<string, UserTemplateAttemptStat>();
  for (const r of rows) {
    map.set(String(r.template_id), {
      attemptCount: Number(r.attempt_count || 0),
      bestScore: r.best_score !== null && r.best_score !== undefined ? Number(r.best_score) : null,
      lastAttemptAt: r.last_attempt_at ? String(r.last_attempt_at) : null,
    });
  }
  return map;
}

function fetchOpenFeedbackCountMap(courseId: string): Map<string, number> {
  const map = new Map<string, number>();
  try {
    const rows = db
      .prepare(
        `SELECT template_id, COUNT(*) AS cnt
         FROM past_paper_feedbacks
         WHERE course_id = ? AND status = 'open'
         GROUP BY template_id`
      )
      .all(courseId) as Array<{ template_id: string; cnt: number }>;
    for (const r of rows) map.set(String(r.template_id), Number(r.cnt || 0));
  } catch {
    // ignore if table absent
  }
  return map;
}

function fetchLightweightCourseTemplateRows(courseId: string, pastOnly: boolean): Array<Record<string, unknown>> {
  // Notice: ZERO correlated subqueries per row!
  const whereExtra = pastOnly ? " AND t.paper_kind = 'past_exam'" : '';
  return db
    .prepare(
      `SELECT t.*,
              c.school AS course_school,
              COALESCE(u.display_name, u.username, '平台用户') AS creator_name
       FROM exam_templates t
       LEFT JOIN courses c ON t.course_id = c.id
       LEFT JOIN users u ON t.creator_user_id = u.id
       WHERE t.course_id = ? AND t.verified_status != 'disabled'${whereExtra}
       ORDER BY CASE t.paper_kind WHEN 'past_exam' THEN 0 ELSE 1 END,
                t.exam_year DESC,
                CASE t.verified_status WHEN 'human_verified' THEN 1 WHEN 'ai_reviewed' THEN 2 WHEN 'unverified' THEN 3 ELSE 4 END,
                t.usage_count DESC, t.created_at DESC`
    )
    .all(courseId) as Array<Record<string, unknown>>;
}

function assembleCardItem(params: {
  row: Record<string, unknown>;
  cached: ReturnType<typeof getOrComputeBatchPublicTemplateCache>['map'] extends Map<string, infer V> ? V : never;
  userStat?: UserTemplateAttemptStat;
  openFeedbackCount: number;
}): PastPaperListCardItem {
  const { row, cached, userStat, openFeedbackCount } = params;
  const templateId = String(row.id);
  const courseId = String(row.course_id);
  const paperKind = classifyTemplatePaperKind(row);
  const cov = safeJsonParse<Record<string, unknown>>(String(row.scope_coverage_json || '{}'), {});
  const paperMeta = safeJsonParse<Record<string, unknown>>(String(row.paper_meta_json || '{}'), {});
  const paperSourceCategory = normalizePaperSourceCategory(row.paper_source_category, paperMeta);
  const examYear = String(row.exam_year || cov.examYear || '').trim();
  const semester = String(row.semester || cov.semester || '').trim();
  const paperVariantRaw = String(row.paper_variant || cov.paperVariant || '').trim().toUpperCase();
  const paperVariant: '' | 'A' | 'B' = paperVariantRaw === 'A' || paperVariantRaw === 'B' ? paperVariantRaw : '';
  const schoolName = String(row.school_name || row.course_school || '').trim();
  const reviewStatus = normalizeReviewStatus(row.review_status);
  const paperEdition = normalizePaperEdition(row.paper_edition || paperMeta.paperEdition);
  const expectedCountSource = normalizeExpectedCountSource(
    row.expected_count_source || cached.audit.expectedCountSource
  );

  return {
    id: templateId,
    courseId,
    title: String(row.title),
    description: String(row.description || ''),
    questionCount: cached.questionCount,
    durationMinutes: Number(row.original_duration_minutes ?? row.duration_minutes ?? 120),
    totalScore: Number(row.total_score || cached.audit.actualTotalScore || 0),
    difficultyLabel: String(row.difficulty_label || 'medium'),
    scopeCoverage: {
      inScopeCount: Number(cov.inScopeCount ?? Math.max(0, cached.questionCount - cached.audit.outOfScopeCount)),
      verifiedCount: Number(cov.verifiedCount ?? 0),
      kpCount: Number(cov.kpCount ?? 0),
      sectionSummary: Array.isArray(cov.sectionSummary)
        ? (cov.sectionSummary as Array<{ type: string; label: string; count: number; scorePerQuestion: number }>)
        : [],
    },
    sourceMode: String(row.source_mode || 'hybrid'),
    paperKind,
    paperSourceCategory,
    isPastExam: paperKind === 'past_exam',
    examYear,
    semester,
    schoolName,
    paperVariant,
    sourceMaterialId: row.source_material_id ? String(row.source_material_id) : null,
    importJobId: row.import_job_id ? String(row.import_job_id) : cov.importJobId ? String(cov.importJobId) : null,
    verifiedStatus: String(row.verified_status || 'unverified') as ExamTemplateItemSummary['verifiedStatus'],
    reviewStatus,
    paperEdition,
    expectedCountSource,
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewedAt: row.reviewed_at ? String(row.reviewed_at) : null,
    reviewNote: String(row.review_note || ''),
    legacyReviewUnconfirmed: Number(row.legacy_review_unconfirmed || 0) === 1,
    openFeedbackCount,
    creatorUserId: String(row.creator_user_id),
    creatorName: String(row.creator_name || '平台用户'),
    usageCount: Number(row.usage_count || 0),
    myAttemptCount: userStat?.attemptCount ?? 0,
    myBestScore: userStat?.bestScore ?? null,
    myLastAttemptAt: userStat?.lastAttemptAt ?? null,
    audit: cached.audit,
    originalFile: cached.originalFile,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

const CAT_RANK: Record<PaperSourceCategory, number> = {
  past_exam: 0,
  teacher_paper: 1,
  textbook_paper: 2,
  practice_set: 3,
};

function extractPaperIndex(title: string): number {
  const m = title.match(/试卷\s*(\d+)/);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * Lightweight, paginated Past-Paper Repository endpoint.
 * - Warm path executes ONLY 3–4 fast indexed SQL queries total (regardless of 66, 200, or 500 papers!)
 * - ZERO per-paper N+1 SQL queries
 * - ZERO synchronous disk `fs` calls on warm cache
 * - ZERO `questionItems` array serialized in list payload!
 * - Computes full-dataset facet counts across ALL papers in the course (not just the current page!)
 * - Strict multi-account isolation: public audit cache + per-user attempt stats joined at request time!
 */
export function listPastPapersPaginatedForUser(
  user: AuthUser,
  courseId: string,
  query: PastPaperListQueryParams = {}
): PastPaperPaginatedResponse {
  assertCourseAccess(user, courseId);

  const pageSize = Math.min(50, Math.max(1, Math.round(Number(query.pageSize) || 16)));
  const requestedPage = Math.max(1, Math.round(Number(query.page) || 1));

  // Query 1: Lightweight template rows (only past_exam)
  const rows = fetchLightweightCourseTemplateRows(courseId, true);
  // Query 2: Public audit cache (1 SQL on warm hit, batch chunked on cold miss)
  const { map: cacheMap, cacheHitCount } = getOrComputeBatchPublicTemplateCache(courseId, rows);
  // Query 3: Current user's personal exam attempts in 1 single GROUP BY query
  const userStatsMap = fetchUserTemplateAttemptStatsBatch(courseId, user.id);
  // Query 4: Open feedback counts for admin visibility (only fetched for admin!)
  const feedbackCountMap = user.role === 'admin' ? fetchOpenFeedbackCountMap(courseId) : new Map<string, number>();

  const allCards: PastPaperListCardItem[] = [];
  for (const row of rows) {
    const tid = String(row.id);
    const cached = cacheMap.get(tid);
    if (!cached) continue;
    allCards.push(
      assembleCardItem({
        row,
        cached,
        userStat: userStatsMap.get(tid),
        openFeedbackCount: feedbackCountMap.get(tid) || 0,
      })
    );
  }

  // Compute full-dataset facets across ALL past papers in the course
  const bySourceCategory: Record<'all' | PaperSourceCategory, number> = {
    all: allCards.length,
    past_exam: 0,
    textbook_paper: 0,
    teacher_paper: 0,
    practice_set: 0,
  };
  const yearMap = new Map<string, number>();
  const semesterMap = new Map<string, number>();
  const byVariant: Record<'all' | 'A' | 'B', number> = { all: allCards.length, A: 0, B: 0 };
  const byEdition: Record<'all' | PastPaperEdition, number> = {
    all: allCards.length,
    full_original: 0,
    recall_edition: 0,
    excerpt: 0,
    teacher_selected: 0,
    partial_original: 0,
  };
  const byReviewStatus: Record<'all' | PastPaperReviewStatus, number> = {
    all: allCards.length,
    pending_review: 0,
    ai_prereviewed: 0,
    in_review: 0,
    partially_verified: 0,
    human_verified: 0,
  };
  const byCompleteness: Record<'all' | ExamCompletenessStatus, number> = {
    all: allCards.length,
    complete: 0,
    partial: 0,
    needs_manual_confirm: 0,
    missing_image: 0,
    missing_answer: 0,
  };

  for (const c of allCards) {
    bySourceCategory[c.paperSourceCategory] = (bySourceCategory[c.paperSourceCategory] || 0) + 1;
    if (c.examYear) yearMap.set(c.examYear, (yearMap.get(c.examYear) || 0) + 1);
    if (c.semester) semesterMap.set(c.semester, (semesterMap.get(c.semester) || 0) + 1);
    if (c.paperVariant === 'A' || c.paperVariant === 'B') byVariant[c.paperVariant] += 1;
    byEdition[c.paperEdition] = (byEdition[c.paperEdition] || 0) + 1;
    byReviewStatus[c.reviewStatus] = (byReviewStatus[c.reviewStatus] || 0) + 1;
    byCompleteness[c.audit.completenessStatus] = (byCompleteness[c.audit.completenessStatus] || 0) + 1;
  }

  const facets: PastPaperListFacets = {
    total: allCards.length,
    bySourceCategory,
    byYear: Array.from(yearMap.entries())
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.value.localeCompare(a.value)),
    bySemester: Array.from(semesterMap.entries()).map(([value, count]) => ({ value, count })),
    byVariant,
    byEdition,
    byReviewStatus,
    byCompleteness,
  };

  // Apply server-side filters over full dataset
  const kw = String(query.keyword || '').trim().toLowerCase();
  const filtered = allCards
    .filter((p) => {
      if (query.sourceCategory && query.sourceCategory !== 'all' && p.paperSourceCategory !== query.sourceCategory) {
        return false;
      }
      if (query.year && query.year !== 'all' && p.examYear !== query.year) return false;
      if (query.semester && query.semester !== 'all' && p.semester !== query.semester) return false;
      if (query.variant && query.variant !== 'all' && p.paperVariant !== query.variant) return false;
      if (query.status && query.status !== 'all' && p.audit.completenessStatus !== query.status) return false;
      if (query.reviewStatus && query.reviewStatus !== 'all' && p.reviewStatus !== query.reviewStatus) return false;
      if (query.edition && query.edition !== 'all' && p.paperEdition !== query.edition) return false;
      if (kw) {
        const hay = `${p.title} ${p.examYear} ${p.semester} ${p.schoolName} ${p.description}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (CAT_RANK[a.paperSourceCategory] !== CAT_RANK[b.paperSourceCategory]) {
        return CAT_RANK[a.paperSourceCategory] - CAT_RANK[b.paperSourceCategory];
      }
      if (a.paperSourceCategory === 'textbook_paper') {
        const ia = extractPaperIndex(a.title);
        const ib = extractPaperIndex(b.title);
        if (ia !== ib) return ia - ib;
      }
      if (a.examYear !== b.examYear) return b.examYear.localeCompare(a.examYear);
      return a.title.localeCompare(b.title, 'zh-CN');
    });

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const start = (page - 1) * pageSize;
  const items = filtered.slice(start, start + pageSize);

  return {
    items,
    page,
    pageSize,
    total,
    totalPages,
    facets,
    cacheHitCount,
  };
}

/**
 * Optimized batch implementation for backward-compatible `GET /api/exams/course/:courseId/templates`.
 * Uses the exact same public cache + 1-query user attempt stats to eliminate N+1 SQL & sync `fs` overhead!
 */
export function listAllCourseTemplatesOptimizedForUser(
  user: AuthUser,
  courseId: string,
  options?: { includeQuestionItems?: boolean; kind?: 'all' | 'mock_only' | 'past_only' }
): ExamTemplateItemSummary[] {
  assertCourseAccess(user, courseId);
  const includeItems = options?.includeQuestionItems !== false;
  const allRows = fetchLightweightCourseTemplateRows(courseId, options?.kind === 'past_only');
  const rows =
    options?.kind === 'mock_only'
      ? allRows.filter((r) => classifyTemplatePaperKind(r) !== 'past_exam')
      : allRows;

  const { map: cacheMap } = getOrComputeBatchPublicTemplateCache(courseId, rows);
  const userStatsMap = fetchUserTemplateAttemptStatsBatch(courseId, user.id);
  const feedbackCountMap = user.role === 'admin' ? fetchOpenFeedbackCountMap(courseId) : new Map<string, number>();

  const result: ExamTemplateItemSummary[] = [];
  for (const row of rows) {
    const tid = String(row.id);
    const cached = cacheMap.get(tid);
    if (!cached) continue;
    const card = assembleCardItem({
      row,
      cached,
      userStat: userStatsMap.get(tid),
      openFeedbackCount: feedbackCountMap.get(tid) || 0,
    });
    result.push({
      ...card,
      questionItems: includeItems ? parseTemplateQuestionEntries(row.question_items_json) : [],
    });
  }
  return result;
}
