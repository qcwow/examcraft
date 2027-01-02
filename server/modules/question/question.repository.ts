import type { AuthUser } from '../../../shared/contracts/index.ts';
import { db, nowIso, runInTransaction, safeJsonParse, uid } from '../../db.ts';
import { canAccessCourse, getCourseRowById } from '../../services/coursePermissions.ts';
import { computeStemHash } from '../../services/bankHealth.ts';
import {
  assertChoiceQuestionValidForVerification,
  isChoiceQuestionStructurallyValid,
} from '../../services/choiceOptionQuality.ts';
import {
  cloneQuestionMediaToPublicCopy,
  containsLargeInlineBase64Image,
  getQuestionMediaMap,
  listQuestionMedia,
} from '../../services/questionMedia.service.ts';
import { autoLinkQuestion } from '../../services/kpMatcher.ts';
import { HttpError } from '../../services/permissions.ts';
import { normalizeStructuredTables } from '../../services/questionTableQuality.ts';
import type { GradeOutcome, QuestionBankFilter, QuestionListFilter, SerializedQuestion, SubQuestionDef } from './question.types.ts';

export function getQuestionLinkedKPs(
  questionId: string
): Array<{ kpId: string; kpName: string; confidence: number; status: string }> {
  const rows = db
    .prepare(`
      SELECT qkp.kp_id, kp.name AS kp_name, qkp.confidence, qkp.status
      FROM question_knowledge_points qkp
      JOIN knowledge_points kp ON qkp.kp_id = kp.id
      WHERE qkp.question_id = ? AND qkp.status != 'rejected'
      ORDER BY CASE qkp.status WHEN 'confirmed' THEN 1 ELSE 2 END, qkp.confidence DESC
    `)
    .all(questionId) as Array<{ kp_id: string; kp_name: string; confidence: number; status: string }>;
  return rows.map((r) => ({
    kpId: r.kp_id,
    kpName: r.kp_name,
    confidence: Number(r.confidence),
    status: r.status,
  }));
}

export function serializeQuestion(row: Record<string, unknown>, includeLinks = true): SerializedQuestion {
  const id = String(row.id);
  const linkedKps = includeLinks ? getQuestionLinkedKPs(id) : [];
  const rawKps = safeJsonParse<string[]>(String(row.knowledge_points_json || '[]'), []);
  const effectiveKps = linkedKps.filter((l) => l.status === 'confirmed').map((l) => l.kpName);
  const ownerUserId = row.owner_user_id ? String(row.owner_user_id) : null;
  const rawVis = String(row.visibility || (ownerUserId ? 'private' : 'public'));
  const visibility: 'public' | 'private' | 'pending_review' =
    rawVis === 'private' || rawVis === 'pending_review' ? rawVis : 'public';
  const rawShare = String(row.share_status || 'none');
  const shareStatus: 'none' | 'pending_review' | 'approved' | 'rejected' =
    rawShare === 'pending_review' || rawShare === 'approved' || rawShare === 'rejected' ? rawShare : 'none';
  const rawQuality = String(row.quality_status || '');
  const qualityStatus: SerializedQuestion['qualityStatus'] =
    rawQuality === 'ai_reviewed' ||
    rawQuality === 'human_verified' ||
    rawQuality === 'disputed' ||
    rawQuality === 'corrected' ||
    rawQuality === 'disabled'
      ? rawQuality
      : row.verified_status === 'human_verified'
        ? 'human_verified'
        : row.verified_status === 'ai_consistent'
          ? 'ai_reviewed'
          : row.verified_status === 'ai_conflict'
            ? 'disputed'
            : 'unverified';
  const generationScope: 'course_shared' | 'private_custom' =
    String(row.generation_scope || (ownerUserId ? 'private_custom' : 'course_shared')) === 'private_custom'
      ? 'private_custom'
      : 'course_shared';

  return {
    id,
    courseId: String(row.course_id),
    courseName: row.course_name ? String(row.course_name) : undefined,
    chapterId: row.chapter_id ? String(row.chapter_id) : null,
    source: String(row.source),
    type: String(row.type),
    difficulty: String(row.difficulty),
    stem: String(row.stem),
    options: safeJsonParse<string[]>(String(row.options_json || '[]'), []),
    answer: String(row.answer),
    rubric: safeJsonParse<string[]>(String(row.rubric_json || '[]'), []),
    explanation: String(row.explanation || ''),
    knowledgePoints: effectiveKps.length > 0 ? effectiveKps : rawKps,
    linkedKps,
    tags: safeJsonParse<string[]>(String(row.tags_json || '[]'), []),
    verifiedStatus: String(row.verified_status || 'unverified') as SerializedQuestion['verifiedStatus'],
    qualityStatus,
    verifyNote: String(row.verify_note || ''),
    scopeStatus: String(row.scope_status || 'in_scope'),
    isAiGenerated: Boolean(row.is_ai_generated) || row.source === 'generated' || row.source === 'variant',
    isSharedCandidate: Boolean(row.is_shared_candidate),
    generationScope,
    feedbackCount: Number(row.feedback_count || 0),
    ownerUserId,
    creatorUserId: row.creator_user_id ? String(row.creator_user_id) : ownerUserId,
    creatorName: row.creator_name ? String(row.creator_name) : undefined,
    visibility,
    generationModel: String(row.generation_model || ''),
    originExamId: row.origin_exam_id ? String(row.origin_exam_id) : null,
    originExamTitle: row.origin_exam_title ? String(row.origin_exam_title) : undefined,
    originQuestionId: row.origin_question_id ? String(row.origin_question_id) : null,
    shareStatus,
    shareSubmittedAt: row.share_submitted_at ? String(row.share_submitted_at) : null,
    shareReviewNote: String(row.share_review_note || ''),
    usageCount: Number(row.usage_count || 0),
    isBookmarked: row.is_bookmarked !== undefined ? Boolean(row.is_bookmarked) : undefined,
    sourceBasis: String(row.source_basis || ''),
    commonMistake: String(row.common_mistake || ''),
    subQuestions: safeJsonParse<SubQuestionDef[]>(String(row.sub_questions_json || '[]'), []),
    referenceDiagramCode: String(row.reference_diagram_code || ''),
    codeVerificationStatus: String(row.code_verification_status || 'not_applicable'),
    specialtyTag: String(row.specialty_tag || ''),
    conciseAnswer: String(row.concise_answer || ''),
    keywords: safeJsonParse<string[]>(String(row.keywords_json || '[]'), []),
    memoryTip: String(row.memory_tip || ''),
    textbookRef: String(row.textbook_ref || ''),
    media: includeLinks ? listQuestionMedia(id, true) : undefined,
    structuredTables: normalizeStructuredTables(safeJsonParse(String(row.structured_tables_json || '[]'), [])),
    paperSectionLabel: String(row.paper_section_label || ''),
    needsImage: Boolean(row.needs_image),
    missingImageReason: String(row.missing_image_reason || ''),
    imageReviewStatus: String(row.image_review_status || 'none') as SerializedQuestion['imageReviewStatus'],
    sourceMaterialId: row.source_material_id ? String(row.source_material_id) : null,
    sourcePage: row.source_page !== null && row.source_page !== undefined ? Number(row.source_page) : null,
    sourceQuestionNo: row.source_question_no ? String(row.source_question_no) : undefined,
    createdAt: String(row.created_at),
  };
}

export function findQuestionRowById(questionId: string): Record<string, unknown> | undefined {
  return db.prepare('SELECT * FROM questions WHERE id = ?').get(questionId) as Record<string, unknown> | undefined;
}

export function findCourseNameById(courseId: string): string {
  const row = db.prepare('SELECT name FROM courses WHERE id = ?').get(courseId) as { name: string } | undefined;
  return row?.name || '期末课程';
}

export function listVisibleQuestions(filter: QuestionListFilter): SerializedQuestion[] {
  const conditions = [
    'q.course_id = ?',
    "((q.owner_user_id IS NULL AND COALESCE(q.visibility, 'public') = 'public') OR q.owner_user_id = ?)",
    "COALESCE(q.quality_status, 'unverified') != 'disabled'",
    'COALESCE(q.needs_image, 0) = 0',
  ];
  const params: string[] = [filter.courseId, filter.userId];

  if (!filter.includeOutOfScope) {
    conditions.push("q.scope_status != 'out_of_scope'");
  }
  if (filter.includeUnverified === false) {
    conditions.push("COALESCE(q.quality_status, 'unverified') IN ('human_verified', 'corrected', 'ai_reviewed')");
  }
  if (filter.type && filter.type !== 'all') {
    conditions.push('q.type = ?');
    params.push(filter.type);
  }
  if (filter.chapterId && filter.chapterId !== 'all') {
    conditions.push('q.chapter_id = ?');
    params.push(filter.chapterId);
  }
  if (filter.difficulty && filter.difficulty !== 'all') {
    conditions.push('q.difficulty = ?');
    params.push(filter.difficulty);
  }
  if (filter.specialtyTag && filter.specialtyTag !== 'all') {
    conditions.push('q.specialty_tag = ?');
    params.push(filter.specialtyTag);
  }

  let sql = `SELECT q.* FROM questions q WHERE ${conditions.join(' AND ')} ORDER BY q.created_at DESC`;
  if (filter.kpId && filter.kpId !== 'all') {
    sql = `
      SELECT DISTINCT q.*
      FROM questions q
      JOIN question_knowledge_points qkp ON q.id = qkp.question_id
      WHERE ${conditions.join(' AND ')} AND qkp.kp_id = ? AND qkp.status = 'confirmed'
      ORDER BY q.created_at DESC
    `;
    params.push(filter.kpId);
  }

  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  const linkRows = db
    .prepare(`
      SELECT qkp.question_id, qkp.kp_id, kp.name AS kp_name, qkp.confidence, qkp.status
      FROM question_knowledge_points qkp
      JOIN knowledge_points kp ON qkp.kp_id = kp.id
      WHERE kp.course_id = ? AND qkp.status != 'rejected'
    `)
    .all(filter.courseId) as Array<{
      question_id: string;
      kp_id: string;
      kp_name: string;
      confidence: number;
      status: string;
    }>;

  const linkMap = new Map<string, Array<{ kpId: string; kpName: string; confidence: number; status: string }>>();
  for (const lr of linkRows) {
    const arr = linkMap.get(lr.question_id) || [];
    arr.push({ kpId: lr.kp_id, kpName: lr.kp_name, confidence: Number(lr.confidence), status: lr.status });
    linkMap.set(lr.question_id, arr);
  }

  const validRows = rows.filter((r) =>
    isChoiceQuestionStructurallyValid({
      type: String(r.type || ''),
      stem: String(r.stem || ''),
      options: r.options_json,
      answer: String(r.answer || ''),
    })
  );
  const mediaMap = getQuestionMediaMap(
    validRows.map((r) => String(r.id)),
    true
  );

  return validRows.map((r) => {
    const q = serializeQuestion(r, false);
    const links = linkMap.get(q.id) || [];
    q.linkedKps = links;
    const confirmedNames = links.filter((l) => l.status === 'confirmed').map((l) => l.kpName);
    if (confirmedNames.length > 0) q.knowledgePoints = confirmedNames;
    q.media = mediaMap.get(q.id) || [];
    return q;
  });
}

export interface InsertQuestionParams {
  id: string;
  courseId: string;
  chapterId: string | null;
  source: string;
  type: string;
  difficulty: string;
  stem: string;
  options: string[];
  answer: string;
  rubric: string[];
  explanation: string;
  knowledgePoints: string[];
  tags: string[];
  verifiedStatus: string;
  verifyNote: string;
  scopeStatus: string;
  isAiGenerated: boolean;
  sourceBasis: string;
  commonMistake: string;
  subQuestions?: SubQuestionDef[];
  referenceDiagramCode?: string;
  codeVerificationStatus?: string;
  specialtyTag?: string;
  conciseAnswer?: string;
  keywords?: string[];
  memoryTip?: string;
  textbookRef?: string;
  stemHash: string;
  normalizedFingerprint?: string;
  qualityStatus?: 'unverified' | 'ai_reviewed' | 'human_verified' | 'disputed' | 'corrected' | 'disabled';
  generationScope?: 'course_shared' | 'private_custom';
  isSharedCandidate?: boolean;
  ownerUserId: string | null;
  creatorUserId?: string | null;
  visibility?: 'public' | 'private' | 'pending_review';
  generationModel?: string;
  originExamId?: string | null;
  originQuestionId?: string | null;
  shareStatus?: 'none' | 'pending_review' | 'approved' | 'rejected';
  createdAt: string;
}

export function insertQuestionRecord(p: InsertQuestionParams): void {
  if (containsLargeInlineBase64Image(p.stem)) {
    throw new HttpError(400, '禁止将大体积 Base64 图片直接写入题干，请通过独立媒体接口上传题目图片', 'INLINE_BASE64_FORBIDDEN');
  }
  const visibility = p.visibility || (p.ownerUserId ? 'private' : 'public');
  const creatorUserId = p.creatorUserId !== undefined ? p.creatorUserId : p.ownerUserId;
  const shareStatus = p.shareStatus || (visibility === 'pending_review' ? 'pending_review' : 'none');
  const qualityStatus = p.qualityStatus || 'unverified';
  const generationScope = p.generationScope || (p.ownerUserId ? 'private_custom' : 'course_shared');
  const isSharedCandidate =
    p.isSharedCandidate !== undefined
      ? p.isSharedCandidate
      : !p.ownerUserId && visibility === 'public' && p.isAiGenerated;

  db.prepare(`
    INSERT INTO questions (
      id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
      explanation, knowledge_points_json, tags_json, verified_status, verify_note,
      scope_status, is_ai_generated, source_basis, common_mistake, sub_questions_json,
      reference_diagram_code, code_verification_status, specialty_tag, concise_answer,
      keywords_json, memory_tip, textbook_ref, stem_hash, owner_user_id,
      visibility, creator_user_id, generation_model, origin_exam_id, origin_question_id, share_status,
      quality_status, normalized_fingerprint, generation_scope, is_shared_candidate,
      created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    p.id,
    p.courseId,
    p.chapterId,
    p.source,
    p.type,
    p.difficulty,
    p.stem,
    JSON.stringify(p.options),
    p.answer,
    JSON.stringify(p.rubric),
    p.explanation,
    JSON.stringify(p.knowledgePoints),
    JSON.stringify(p.tags),
    p.verifiedStatus,
    p.verifyNote,
    p.scopeStatus,
    p.isAiGenerated ? 1 : 0,
    p.sourceBasis,
    p.commonMistake,
    JSON.stringify(p.subQuestions || []),
    p.referenceDiagramCode || '',
    p.codeVerificationStatus || 'not_applicable',
    p.specialtyTag || '',
    p.conciseAnswer || '',
    JSON.stringify(p.keywords || []),
    p.memoryTip || '',
    p.textbookRef || '',
    p.stemHash,
    p.ownerUserId,
    visibility,
    creatorUserId,
    p.generationModel || '',
    p.originExamId || null,
    p.originQuestionId || null,
    shareStatus,
    qualityStatus,
    p.normalizedFingerprint || p.stemHash,
    generationScope,
    isSharedCandidate ? 1 : 0,
    p.createdAt
  );
}

export function incrementQuestionUsage(questionId: string): void {
  db.prepare('UPDATE questions SET usage_count = COALESCE(usage_count, 0) + 1 WHERE id = ?').run(questionId);
}

export function queryQuestionBankForUser(user: AuthUser, filter: QuestionBankFilter) {
  const allCourses = db.prepare('SELECT id, name FROM courses').all() as Array<{ id: string; name: string }>;
  const accessibleIds = allCourses
    .filter((c) => {
      const row = getCourseRowById(c.id);
      return row ? canAccessCourse(user, row) : false;
    })
    .map((c) => c.id);

  if (accessibleIds.length === 0) {
    return {
      questions: [],
      categoryCounts: {
        all: 0,
        course_public: 0,
        my_ai: 0,
        my_mock_ai: 0,
        my_variants: 0,
        past_exam: 0,
        my_bookmarks: 0,
        pending_verify: 0,
        my_contributions: 0,
      },
      models: [],
    };
  }

  const coursePlaceholders = accessibleIds.map(() => '?').join(',');
  const baseWhere = `q.course_id IN (${coursePlaceholders}) AND ((q.owner_user_id IS NULL AND COALESCE(q.visibility, 'public') = 'public') OR q.owner_user_id = ? OR q.creator_user_id = ?)`;
  const baseParams: Array<string | number> = [...accessibleIds, user.id, user.id];

  // Category counts across user's accessible scope (optionally narrowed by courseId)
  const countScopeConds = [baseWhere];
  const countScopeParams: Array<string | number> = [...baseParams];
  if (filter.courseId && filter.courseId !== 'all') {
    countScopeConds.push('q.course_id = ?');
    countScopeParams.push(filter.courseId);
  }
  const countRow = db
    .prepare(`
      SELECT
        COUNT(*) AS all_cnt,
        SUM(CASE WHEN q.owner_user_id IS NULL AND COALESCE(q.visibility, 'public') = 'public' THEN 1 ELSE 0 END) AS course_public_cnt,
        SUM(CASE WHEN q.owner_user_id = ? AND (COALESCE(q.is_ai_generated, 0) = 1 OR q.source IN ('generated', 'variant')) THEN 1 ELSE 0 END) AS my_ai_cnt,
        SUM(CASE WHEN q.owner_user_id = ? AND q.origin_exam_id IS NOT NULL AND q.origin_exam_id != '' THEN 1 ELSE 0 END) AS my_mock_ai_cnt,
        SUM(CASE WHEN (q.owner_user_id = ? OR q.creator_user_id = ?) AND (q.source = 'variant' OR (q.origin_question_id IS NOT NULL AND q.origin_question_id != '')) THEN 1 ELSE 0 END) AS my_variants_cnt,
        SUM(CASE WHEN q.source = 'extracted_past_exam' THEN 1 ELSE 0 END) AS past_exam_cnt,
        SUM(CASE WHEN EXISTS (SELECT 1 FROM user_notes_bookmarks b WHERE b.user_id = ? AND b.target_type = 'question' AND b.target_id = q.id AND b.is_bookmarked = 1) THEN 1 ELSE 0 END) AS my_bookmarks_cnt,
        SUM(CASE WHEN COALESCE(q.verified_status, 'unverified') = 'unverified' THEN 1 ELSE 0 END) AS pending_verify_cnt,
        SUM(CASE WHEN q.creator_user_id = ? AND (q.share_status IN ('pending_review', 'approved', 'rejected') OR q.visibility = 'pending_review') THEN 1 ELSE 0 END) AS my_contributions_cnt
      FROM questions q
      WHERE ${countScopeConds.join(' AND ')}
    `)
    .get(user.id, user.id, user.id, user.id, user.id, user.id, ...countScopeParams) as Record<string, number>;

  // Filter rows
  const conds: string[] = [baseWhere];
  const params: Array<string | number> = [...baseParams];

  if (filter.courseId && filter.courseId !== 'all') {
    conds.push('q.course_id = ?');
    params.push(filter.courseId);
  }
  if (filter.chapterId && filter.chapterId !== 'all') {
    conds.push('q.chapter_id = ?');
    params.push(filter.chapterId);
  }
  if (filter.source && filter.source !== 'all') {
    conds.push('q.source = ?');
    params.push(filter.source);
  }
  if (filter.model && filter.model !== 'all') {
    conds.push('q.generation_model = ?');
    params.push(filter.model);
  }
  if (filter.difficulty && filter.difficulty !== 'all') {
    conds.push('q.difficulty = ?');
    params.push(filter.difficulty);
  }
  if (filter.verifiedStatus && filter.verifiedStatus !== 'all') {
    conds.push('q.verified_status = ?');
    params.push(filter.verifiedStatus);
  }
  if (filter.qualityStatus && filter.qualityStatus !== 'all') {
    conds.push("COALESCE(q.quality_status, 'unverified') = ?");
    params.push(filter.qualityStatus);
  } else if (user.role !== 'admin') {
    conds.push("COALESCE(q.quality_status, 'unverified') != 'disabled'");
  }
  if (filter.dateFrom) {
    conds.push('q.created_at >= ?');
    params.push(filter.dateFrom);
  }
  if (filter.dateTo) {
    conds.push('q.created_at <= ?');
    params.push(`${filter.dateTo}T23:59:59.999Z`);
  }
  if (filter.keyword && filter.keyword.trim()) {
    const kw = `%${filter.keyword.trim()}%`;
    conds.push('(q.stem LIKE ? OR q.explanation LIKE ? OR q.knowledge_points_json LIKE ? OR q.source_basis LIKE ?)');
    params.push(kw, kw, kw, kw);
  }

  switch (filter.category) {
    case 'course_public':
      conds.push("q.owner_user_id IS NULL AND COALESCE(q.visibility, 'public') = 'public'");
      break;
    case 'my_ai':
      conds.push("q.owner_user_id = ? AND (COALESCE(q.is_ai_generated, 0) = 1 OR q.source IN ('generated', 'variant'))");
      params.push(user.id);
      break;
    case 'my_mock_ai':
      conds.push("q.owner_user_id = ? AND q.origin_exam_id IS NOT NULL AND q.origin_exam_id != ''");
      params.push(user.id);
      break;
    case 'my_variants':
      conds.push("(q.owner_user_id = ? OR q.creator_user_id = ?) AND (q.source = 'variant' OR (q.origin_question_id IS NOT NULL AND q.origin_question_id != ''))");
      params.push(user.id, user.id);
      break;
    case 'past_exam':
      conds.push("q.source = 'extracted_past_exam'");
      break;
    case 'my_bookmarks':
      conds.push("EXISTS (SELECT 1 FROM user_notes_bookmarks b WHERE b.user_id = ? AND b.target_type = 'question' AND b.target_id = q.id AND b.is_bookmarked = 1)");
      params.push(user.id);
      break;
    case 'pending_verify':
      conds.push("COALESCE(q.verified_status, 'unverified') = 'unverified'");
      break;
    case 'my_contributions':
      conds.push("q.creator_user_id = ? AND (q.share_status IN ('pending_review', 'approved', 'rejected') OR q.visibility = 'pending_review')");
      params.push(user.id);
      break;
    default:
      break;
  }

  let joinKp = '';
  if (filter.kpId && filter.kpId !== 'all') {
    joinKp = "JOIN question_knowledge_points qkp_f ON qkp_f.question_id = q.id AND qkp_f.kp_id = ? AND qkp_f.status != 'rejected'";
    params.unshift(filter.kpId);
  }

  const safeLimit = Math.max(10, Math.min(200, Number(filter.limit || 80)));

  const sql = `
    SELECT DISTINCT q.*,
      c.name AS course_name,
      COALESCE(u.display_name, u.username, '平台题库') AS creator_name,
      e.title AS origin_exam_title,
      CASE WHEN EXISTS (
        SELECT 1 FROM user_notes_bookmarks b
        WHERE b.user_id = ? AND b.target_type = 'question' AND b.target_id = q.id AND b.is_bookmarked = 1
      ) THEN 1 ELSE 0 END AS is_bookmarked
    FROM questions q
    JOIN courses c ON q.course_id = c.id
    LEFT JOIN users u ON q.creator_user_id = u.id
    LEFT JOIN exams e ON q.origin_exam_id = e.id AND e.user_id = ?
    ${joinKp}
    WHERE ${conds.join(' AND ')}
    ORDER BY q.created_at DESC
    LIMIT ?
  `;

  const rows = db.prepare(sql).all(user.id, user.id, ...params, safeLimit) as Array<Record<string, unknown>>;
  const modelRows = db
    .prepare(`SELECT DISTINCT generation_model FROM questions q WHERE ${baseWhere} AND generation_model != '' ORDER BY generation_model ASC`)
    .all(...baseParams) as Array<{ generation_model: string }>;

  return {
    questions: rows.map((r) => serializeQuestion(r, true)),
    categoryCounts: {
      all: Number(countRow?.all_cnt || 0),
      course_public: Number(countRow?.course_public_cnt || 0),
      my_ai: Number(countRow?.my_ai_cnt || 0),
      my_mock_ai: Number(countRow?.my_mock_ai_cnt || 0),
      my_variants: Number(countRow?.my_variants_cnt || 0),
      past_exam: Number(countRow?.past_exam_cnt || 0),
      my_bookmarks: Number(countRow?.my_bookmarks_cnt || 0),
      pending_verify: Number(countRow?.pending_verify_cnt || 0),
      my_contributions: Number(countRow?.my_contributions_cnt || 0),
    },
    models: modelRows.map((m) => m.generation_model),
  };
}

export function submitQuestionShareRequest(user: AuthUser, questionId: string) {
  const row = findQuestionRowById(questionId);
  if (!row) throw new HttpError(404, '题目不存在', 'NOT_FOUND');
  const owner = row.owner_user_id ? String(row.owner_user_id) : null;
  if (!owner) {
    return { ok: true, shareStatus: 'approved', message: '该题目已在课程公共题库中' };
  }
  if (owner !== user.id && user.role !== 'admin') {
    throw new HttpError(403, '只能申请共享自己创建的私有题目', 'FORBIDDEN');
  }

  const stemHash = String(row.stem_hash || computeStemHash(String(row.stem || '')));
  const dupPublic = db
    .prepare("SELECT id FROM questions WHERE course_id = ? AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public' AND stem_hash = ? LIMIT 1")
    .get(String(row.course_id), stemHash);
  if (dupPublic) {
    throw new HttpError(409, '公共题库中已存在高度相似或相同题干的题目，无需重复共享', 'DUPLICATE_PUBLIC_QUESTION');
  }

  const now = nowIso();
  db.prepare(`
    UPDATE questions
    SET share_status = 'pending_review', share_submitted_at = ?, share_review_note = '', stem_hash = ?
    WHERE id = ?
  `).run(now, stemHash, questionId);

  return { ok: true, shareStatus: 'pending_review', message: '已提交共享申请，审核通过后仅公开题目与解析，绝不共享个人作答与笔记' };
}

/**
 * Admin review of a shared question contribution.
 * On approve: runs stem_hash dedupe + quality check and creates a clean public question copy
 * containing ONLY question content, options, answer, rubric, explanation, KPs, sourceBasis, diagram
 * (ZERO personal attempts, scores, mistakes, notes, or AI chat history!).
 */
export function reviewQuestionShareRequest(
  admin: AuthUser,
  questionId: string,
  decision: 'approve' | 'reject',
  note = ''
) {
  if (admin.role !== 'admin') {
    throw new HttpError(403, '仅管理员可审核共享题目', 'FORBIDDEN');
  }
  const row = findQuestionRowById(questionId);
  if (!row) throw new HttpError(404, '题目不存在', 'NOT_FOUND');

  const now = nowIso();
  if (decision === 'reject') {
    db.prepare(`
      UPDATE questions
      SET share_status = 'rejected',
          visibility = CASE WHEN visibility = 'pending_review' THEN 'private' ELSE visibility END,
          share_reviewed_by = ?,
          share_review_note = ?
      WHERE id = ?
    `).run(admin.id, note.trim() || '未通过质量/去重审核', questionId);
    return { ok: true, shareStatus: 'rejected', publicQuestionId: null };
  }

  // Quality & dedupe check before entering public bank
  const stem = String(row.stem || '').trim();
  const answer = String(row.answer || '').trim();
  if (stem.length < 6 || !answer) {
    throw new HttpError(400, '题目题干或标准答案不完整，无法进入公共题库', 'QUALITY_CHECK_FAILED');
  }
  assertChoiceQuestionValidForVerification(
    {
      type: String(row.type || ''),
      stem,
      options: row.options_json,
      answer,
    },
    '审核发布至公共题库'
  );
  const stemHash = String(row.stem_hash || computeStemHash(stem));
  const dupPublic = db
    .prepare("SELECT id FROM questions WHERE course_id = ? AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public' AND stem_hash = ? AND id != ? LIMIT 1")
    .get(String(row.course_id), stemHash, questionId) as { id: string } | undefined;
  if (dupPublic) {
    throw new HttpError(409, `公共题库已存在重复题目（ID: ${dupPublic.id.slice(0, 8)}），请拒绝重复提交`, 'DUPLICATE_PUBLIC_QUESTION');
  }

  let publicQuestionId = questionId;
  runInTransaction(() => {
    if (row.owner_user_id) {
      // Clone ONLY clean question content into a brand-new public row so the contributor's private attempts/notes/chats stay 100% isolated on their original private row!
      publicQuestionId = uid();
      db.prepare(`
        INSERT INTO questions (
          id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
          explanation, knowledge_points_json, tags_json, verified_status, verify_note,
          scope_status, is_ai_generated, source_basis, common_mistake, sub_questions_json,
          reference_diagram_code, code_verification_status, specialty_tag, concise_answer,
          keywords_json, memory_tip, textbook_ref, stem_hash, owner_user_id,
          visibility, creator_user_id, generation_model, share_status, share_reviewed_by, share_review_note, shared_from_question_id,
          created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'public', ?, ?, 'approved', ?, ?, ?, ?)
      `).run(
        publicQuestionId,
        String(row.course_id),
        row.chapter_id ? String(row.chapter_id) : null,
        String(row.source || 'generated'),
        String(row.type || 'single_choice'),
        String(row.difficulty || 'medium'),
        stem,
        String(row.options_json || '[]'),
        answer,
        String(row.rubric_json || '[]'),
        String(row.explanation || ''),
        String(row.knowledge_points_json || '[]'),
        String(row.tags_json || '[]'),
        'human_verified',
        note.trim() || '经管理员审核共享至公共题库',
        String(row.scope_status || 'in_scope'),
        Number(row.is_ai_generated || 0),
        String(row.source_basis || '用户贡献并审核通过'),
        String(row.common_mistake || ''),
        String(row.sub_questions_json || '[]'),
        String(row.reference_diagram_code || ''),
        String(row.code_verification_status || 'not_applicable'),
        String(row.specialty_tag || ''),
        String(row.concise_answer || ''),
        String(row.keywords_json || '[]'),
        String(row.memory_tip || ''),
        String(row.textbook_ref || ''),
        stemHash,
        row.creator_user_id ? String(row.creator_user_id) : row.owner_user_id ? String(row.owner_user_id) : null,
        String(row.generation_model || ''),
        admin.id,
        note.trim() || '审核通过',
        questionId,
        now
      );

      db.prepare(`
        UPDATE questions
        SET share_status = 'approved', share_reviewed_by = ?, share_review_note = ?
        WHERE id = ?
      `).run(admin.id, note.trim() || '已审核通过并发布至公共题库', questionId);
    } else {
      // Admin-created pending_review question -> promote directly in place
      db.prepare(`
        UPDATE questions
        SET visibility = 'public', owner_user_id = NULL, share_status = 'approved',
            verified_status = 'human_verified', share_reviewed_by = ?, share_review_note = ?
        WHERE id = ?
      `).run(admin.id, note.trim() || '审核通过', questionId);
    }
  });

  if (publicQuestionId !== questionId) {
    cloneQuestionMediaToPublicCopy(questionId, publicQuestionId);
    // Carry over any confirmed KP links from the source private question (same course) before auto-linking
    const confirmedSrcLinks = db
      .prepare("SELECT kp_id, confidence, match_method, matched_term FROM question_knowledge_points WHERE question_id = ? AND status = 'confirmed'")
      .all(questionId) as Array<{ kp_id: string; confidence: number; match_method: string; matched_term: string }>;
    if (confirmedSrcLinks.length > 0) {
      const insLink = db.prepare(`
        INSERT OR IGNORE INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, matched_term, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'confirmed', ?, ?, ?)
      `);
      for (const l of confirmedSrcLinks) {
        insLink.run(publicQuestionId, l.kp_id, l.confidence, l.match_method, l.matched_term || '共享继承已确认关联', now, now);
      }
      db.prepare("UPDATE questions SET kp_link_state = 'linked' WHERE id = ?").run(publicQuestionId);
    }
    autoLinkQuestion(String(row.course_id), publicQuestionId);
  }

  return { ok: true, shareStatus: 'approved', publicQuestionId };
}

export function updateQuestionFields(
  questionId: string,
  fields: Record<string, unknown>
): Record<string, unknown> | undefined {
  const { type, scopeStatus, difficulty, stem, options, answer, explanation, chapterId, specialtyTag, codeVerificationStatus } =
    fields;
  const nextStem = typeof stem === 'string' && stem.trim() ? stem.trim() : null;
  const nextOptionsJson = Array.isArray(options) ? JSON.stringify(options.map((o) => String(o ?? '').trim())) : null;
  const nextStemHash = nextStem ? computeStemHash(nextStem) : null;
  db.prepare(`
    UPDATE questions
    SET type = COALESCE(?, type),
        scope_status = COALESCE(?, scope_status),
        difficulty = COALESCE(?, difficulty),
        stem = COALESCE(?, stem),
        options_json = COALESCE(?, options_json),
        stem_hash = COALESCE(?, stem_hash),
        answer = COALESCE(?, answer),
        explanation = COALESCE(?, explanation),
        chapter_id = CASE WHEN ? IS NOT NULL THEN ? ELSE chapter_id END,
        specialty_tag = COALESCE(?, specialty_tag),
        code_verification_status = COALESCE(?, code_verification_status)
    WHERE id = ?
  `).run(
    typeof type === 'string' ? type : null,
    typeof scopeStatus === 'string' ? scopeStatus : null,
    typeof difficulty === 'string' ? difficulty : null,
    nextStem,
    nextOptionsJson,
    nextStemHash,
    typeof answer === 'string' ? answer : null,
    typeof explanation === 'string' ? explanation : null,
    chapterId !== undefined ? 1 : null,
    typeof chapterId === 'string' ? chapterId : null,
    typeof specialtyTag === 'string' ? specialtyTag : null,
    typeof codeVerificationStatus === 'string' ? codeVerificationStatus : null,
    questionId
  );
  return findQuestionRowById(questionId);
}

export function updateHumanVerification(
  questionId: string,
  answer: string,
  explanation: string,
  verifyNote: string
): Record<string, unknown> | undefined {
  db.prepare(`
    UPDATE questions
    SET answer = ?, explanation = ?, verified_status = 'human_verified', quality_status = 'human_verified', verify_note = ?,
        code_verification_status = CASE WHEN type IN ('code_reading','code_fill','programming') THEN 'verified' ELSE code_verification_status END
    WHERE id = ?
  `).run(answer, explanation, verifyNote, questionId);
  return findQuestionRowById(questionId);
}

export function updateCrossCheckStatus(
  questionId: string,
  verifiedStatus: string,
  verifyNote: string
): Record<string, unknown> | undefined {
  const nextQuality =
    verifiedStatus === 'ai_consistent'
      ? 'ai_reviewed'
      : verifiedStatus === 'ai_conflict'
        ? 'disputed'
        : verifiedStatus === 'human_verified'
          ? 'human_verified'
          : 'unverified';
  db.prepare('UPDATE questions SET verified_status = ?, quality_status = ?, verify_note = ? WHERE id = ?').run(
    verifiedStatus,
    nextQuality,
    verifyNote,
    questionId
  );
  return findQuestionRowById(questionId);
}

export function deleteQuestionById(questionId: string): void {
  db.prepare('DELETE FROM questions WHERE id = ?').run(questionId);
}

export function updateDrillExamItemRow(params: {
  examItemId: string;
  serializedAnswer: string;
  result: GradeOutcome;
  userImageData: string;
  userDiagramCode: string;
}): void {
  db.prepare(`
    UPDATE exam_items
    SET user_answer = ?, is_correct = ?, earned_score = ?,
        ai_feedback_markdown = ?, rubric_breakdown_json = ?, knowledge_review_markdown = ?,
        grading_status = ?, grading_error = ?, sub_scores_json = ?,
        user_image_data = ?, user_diagram_code = ?,
        grading_tier = ?, grading_duration_ms = ?, grading_basis_json = ?,
        original_earned_score = COALESCE(original_earned_score, ?)
    WHERE id = ?
  `).run(
    params.serializedAnswer,
    params.result.isCorrect === null ? null : params.result.isCorrect ? 1 : 0,
    params.result.earnedScore,
    params.result.aiFeedbackMarkdown,
    JSON.stringify(params.result.rubricBreakdown),
    params.result.knowledgeReviewMarkdown,
    params.result.gradingStatus,
    params.result.gradingError || '',
    JSON.stringify(params.result.subScores || []),
    params.userImageData,
    params.userDiagramCode,
    params.result.gradingTier || '',
    params.result.gradingDurationMs ?? null,
    JSON.stringify(params.result.gradingBasis || {}),
    params.result.earnedScore,
    params.examItemId
  );
}

export function insertDrillExamAndItem(params: {
  examId: string;
  examItemId: string;
  userId: string;
  courseId: string;
  questionId: string;
  title: string;
  mode: string;
  maxScore: number;
  examStatus: string;
  serializedAnswer: string;
  result: GradeOutcome;
  userImageData: string;
  userDiagramCode: string;
  now: string;
}): void {
  db.prepare(`
    INSERT INTO exams (id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score, status, ai_summary_markdown, started_at, submitted_at)
    VALUES (?, ?, ?, ?, ?, '{}', 0, ?, ?, ?, '', ?, ?)
  `).run(
    params.examId,
    params.userId,
    params.courseId,
    params.title,
    params.mode,
    params.maxScore,
    params.result.earnedScore,
    params.examStatus,
    params.now,
    params.now
  );

  db.prepare(`
    INSERT INTO exam_items (
      id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score,
      ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown,
      flagged, mastered_mistake, grading_status, grading_error, sub_scores_json, user_image_data, user_diagram_code,
      grading_tier, grading_duration_ms, grading_basis_json, original_earned_score
    )
    VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.examItemId,
    params.examId,
    params.questionId,
    params.maxScore,
    params.serializedAnswer,
    params.result.isCorrect === null ? null : params.result.isCorrect ? 1 : 0,
    params.result.earnedScore,
    params.result.aiFeedbackMarkdown,
    JSON.stringify(params.result.rubricBreakdown),
    params.result.knowledgeReviewMarkdown,
    params.result.gradingStatus,
    params.result.gradingError || '',
    JSON.stringify(params.result.subScores || []),
    params.userImageData,
    params.userDiagramCode,
    params.result.gradingTier || '',
    params.result.gradingDurationMs ?? null,
    JSON.stringify(params.result.gradingBasis || {}),
    params.result.earnedScore
  );
}
