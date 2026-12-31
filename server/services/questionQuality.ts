import crypto from 'node:crypto';
import type { AuthUser, QuestionFeedbackItem, QuestionQualityStatus } from '../../shared/contracts/index.ts';
import { db, nowIso, runInTransaction, safeJsonParse, uid } from '../db.ts';
import { computeStemHash } from './bankHealth.ts';
import { assertChoiceQuestionValidForVerification, inspectChoiceQuestion } from './choiceOptionQuality.ts';
import { assertCourseAccess } from './coursePermissions.ts';
import { assertQuestionVisible, HttpError } from './permissions.ts';
import { isQuestionAllowedInExamSlot } from './scopeEngine.ts';

const VALID_TYPES = new Set([
  'single_choice',
  'multiple_choice',
  'true_false',
  'fill_blank',
  'short_answer',
  'analysis',
  'calculation',
  'programming',
  'modeling',
  'material_analysis',
  'code_reading',
  'code_fill',
  'proof',
]);

function normalizeForCompare(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/^[a-e][\.、:：\)\s]+/i, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

export function computeQuestionFingerprint(stem: string, options: string[] = []): string {
  const normStem = normalizeForCompare(stem);
  const normOpts = options
    .map((o) => normalizeForCompare(o))
    .filter(Boolean)
    .sort()
    .join('|');
  return crypto.createHash('sha1').update(`${normStem}##${normOpts}`).digest('hex').slice(0, 24);
}

function buildBigrams(normText: string): Set<string> {
  const set = new Set<string>();
  if (normText.length <= 2) {
    if (normText) set.add(normText);
    return set;
  }
  for (let i = 0; i < normText.length - 1; i++) {
    set.add(normText.slice(i, i + 2));
  }
  return set;
}

export function computeTextSimilarity(a: string, b: string): number {
  const na = normalizeForCompare(a);
  const nb = normalizeForCompare(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const sa = buildBigrams(na);
  const sb = buildBigrams(nb);
  let inter = 0;
  for (const g of sa) {
    if (sb.has(g)) inter += 1;
  }
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

export interface QualityCheckResult {
  action: 'accept' | 'reuse_existing' | 'reject';
  existingQuestionId?: string;
  rejectReason?: string;
  normalizedType: string;
  stemHash: string;
  fingerprint: string;
  scopeStatus: 'in_scope' | 'out_of_scope';
  similarityNote: string;
}

/**
 * Deterministic quality gate executed before inserting any AI-generated question:
 * 1. Answer & option completeness check
 * 2. Exact stem + options fingerprint dedupe (within same course & target visibility scope)
 * 3. Near-duplicate similarity detection (Jaccard >= 0.88 reuses existing; 0.72-0.88 annotates warning)
 * 4. Exam scope rule check
 */
export function runAiQuestionQualityGate(params: {
  courseId: string;
  chapterId?: string | null;
  type: string;
  stem: string;
  options?: string[];
  answer: string;
  userId: string;
  targetShared: boolean;
}): QualityCheckResult {
  const normalizedType = VALID_TYPES.has(params.type) ? params.type : 'short_answer';
  const cleanStem = String(params.stem || '').trim();
  const cleanAnswer = String(params.answer || '').trim();
  const opts = Array.isArray(params.options) ? params.options.map((o) => String(o || '').trim()).filter(Boolean) : [];
  const stemHash = computeStemHash(cleanStem);
  const fingerprint = computeQuestionFingerprint(cleanStem, opts);

  // 1. Answer completeness check
  if (cleanStem.length < 6 || !cleanAnswer) {
    return {
      action: 'reject',
      rejectReason: '题干过短或缺少标准答案',
      normalizedType,
      stemHash,
      fingerprint,
      scopeStatus: 'in_scope',
      similarityNote: '',
    };
  }
  if (normalizedType === 'single_choice' || normalizedType === 'multiple_choice') {
    const choiceCheck = inspectChoiceQuestion({
      type: normalizedType,
      stem: cleanStem,
      options: opts,
      answer: cleanAnswer,
    });
    if (!choiceCheck.valid) {
      return {
        action: 'reject',
        rejectReason: `选择题结构校验未通过：${choiceCheck.anomalies.map((a) => a.message).join('；')}`,
        normalizedType,
        stemHash,
        fingerprint,
        scopeStatus: 'in_scope',
        similarityNote: '',
      };
    }
  }

  // 2. Exact dedupe (stem_hash OR stem+options fingerprint) against non-disabled questions in this course
  const visClause = params.targetShared
    ? "(owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public')"
    : "((owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') OR owner_user_id = ?)";
  const visParams = params.targetShared ? [] : [params.userId];

  const exactDup = db
    .prepare(`
      SELECT id FROM questions
      WHERE course_id = ? AND COALESCE(quality_status, 'unverified') != 'disabled'
        AND ${visClause}
        AND (normalized_fingerprint = ? OR stem_hash = ?)
      LIMIT 1
    `)
    .get(params.courseId, ...visParams, fingerprint, stemHash) as { id: string } | undefined;

  if (exactDup) {
    return {
      action: 'reuse_existing',
      existingQuestionId: exactDup.id,
      normalizedType,
      stemHash,
      fingerprint,
      scopeStatus: 'in_scope',
      similarityNote: '',
    };
  }

  // 3. Near-duplicate similarity detection against same-type questions in this course
  const candidates = db
    .prepare(`
      SELECT id, stem, options_json FROM questions
      WHERE course_id = ? AND type = ? AND COALESCE(quality_status, 'unverified') != 'disabled'
        AND ${visClause}
      ORDER BY created_at DESC LIMIT 250
    `)
    .all(params.courseId, normalizedType, ...visParams) as Array<{ id: string; stem: string; options_json: string }>;

  let bestSim = 0;
  let bestId = '';
  for (const cand of candidates) {
    const sim = computeTextSimilarity(cleanStem, cand.stem);
    if (sim > bestSim) {
      bestSim = sim;
      bestId = cand.id;
    }
    if (bestSim >= 0.88) break;
  }

  if (bestSim >= 0.88 && bestId) {
    return {
      action: 'reuse_existing',
      existingQuestionId: bestId,
      normalizedType,
      stemHash,
      fingerprint,
      scopeStatus: 'in_scope',
      similarityNote: '',
    };
  }

  // 4. Exam scope check
  const inScope = isQuestionAllowedInExamSlot(
    params.courseId,
    { id: '', chapterId: params.chapterId || null, type: normalizedType, scopeStatus: 'in_scope' },
    normalizedType
  );

  const similarityNote =
    bestSim >= 0.72 ? `相似题提醒：与题库已有题（${bestId.slice(0, 8)}）相似度约 ${Math.round(bestSim * 100)}%，建议复核` : '';

  return {
    action: 'accept',
    normalizedType,
    stemHash,
    fingerprint,
    scopeStatus: inScope ? 'in_scope' : 'out_of_scope',
    similarityNote,
  };
}

export function mapQualityToVerifiedStatus(qStatus: QuestionQualityStatus): 'unverified' | 'human_verified' | 'ai_consistent' | 'ai_conflict' {
  switch (qStatus) {
    case 'human_verified':
    case 'corrected':
      return 'human_verified';
    case 'ai_reviewed':
      return 'ai_consistent';
    case 'disputed':
      return 'ai_conflict';
    default:
      return 'unverified';
  }
}

export function submitQuestionFeedbackForUser(
  user: AuthUser,
  questionId: string,
  payload: { issueType?: string; description: string; suggestedAnswer?: string }
): QuestionFeedbackItem {
  const qRow = assertQuestionVisible(questionId, user);
  const courseId = String(qRow.course_id);
  assertCourseAccess(user, courseId);

  const desc = String(payload.description || '').trim();
  if (desc.length < 3) {
    throw new HttpError(400, '请简要说明题目存在的问题（至少 3 个字）', 'VALIDATION_ERROR');
  }
  const allowedIssues = new Set([
    'wrong_answer',
    'typo',
    'out_of_scope',
    'duplicate',
    'unclear',
    'missing_image',
    'wrong_image',
    'cropped_image',
    'answer_leaked_in_image',
    'blurry_image',
    'other',
  ]);
  const issueType = allowedIssues.has(String(payload.issueType || '')) ? String(payload.issueType) : 'wrong_answer';
  const suggestedAnswer = String(payload.suggestedAnswer || '').trim();
  const id = uid();
  const now = nowIso();

  runInTransaction(() => {
    db.prepare(`
      INSERT INTO question_feedbacks (id, question_id, course_id, user_id, issue_type, description, suggested_answer, status, admin_note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'open', '', ?)
    `).run(id, questionId, courseId, user.id, issueType, desc, suggestedAnswer, now);

    db.prepare(`
      UPDATE questions
      SET feedback_count = COALESCE(feedback_count, 0) + 1,
          quality_status = CASE WHEN COALESCE(quality_status, 'unverified') = 'disabled' THEN 'disabled' ELSE 'disputed' END,
          verified_status = CASE WHEN COALESCE(quality_status, 'unverified') = 'disabled' THEN verified_status ELSE 'ai_conflict' END
      WHERE id = ?
    `).run(questionId);
  });

  return {
    id,
    questionId,
    courseId,
    userId: user.id,
    reporterName: user.displayName || user.username,
    issueType,
    description: desc,
    suggestedAnswer,
    status: 'open',
    adminNote: '',
    createdAt: now,
    resolvedAt: null,
  };
}

export function listQuestionFeedbacksForAdmin(
  admin: AuthUser,
  filter?: { status?: string; courseId?: string }
): QuestionFeedbackItem[] {
  if (admin.role !== 'admin') {
    throw new HttpError(403, '仅管理员可查看题目报错审核队列', 'FORBIDDEN');
  }
  const conds: string[] = ['1=1'];
  const params: string[] = [];
  if (filter?.status && filter.status !== 'all') {
    conds.push('f.status = ?');
    params.push(filter.status);
  }
  if (filter?.courseId && filter.courseId !== 'all') {
    conds.push('f.course_id = ?');
    params.push(filter.courseId);
  }

  const rows = db
    .prepare(`
      SELECT f.*, c.name AS course_name, q.stem AS question_stem, q.answer AS question_answer,
             q.type AS question_type, COALESCE(q.quality_status, 'unverified') AS quality_status,
             COALESCE(u.display_name, u.username, '未知用户') AS reporter_name
      FROM question_feedbacks f
      JOIN courses c ON f.course_id = c.id
      JOIN questions q ON f.question_id = q.id
      LEFT JOIN users u ON f.user_id = u.id
      WHERE ${conds.join(' AND ')}
      ORDER BY CASE f.status WHEN 'open' THEN 0 ELSE 1 END, f.created_at DESC
      LIMIT 150
    `)
    .all(...params) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    questionId: String(r.question_id),
    courseId: String(r.course_id),
    courseName: String(r.course_name || ''),
    questionStem: String(r.question_stem || ''),
    questionAnswer: String(r.question_answer || ''),
    questionType: String(r.question_type || ''),
    qualityStatus: String(r.quality_status || 'unverified') as QuestionQualityStatus,
    userId: String(r.user_id),
    reporterName: String(r.reporter_name || ''),
    issueType: String(r.issue_type || 'wrong_answer'),
    description: String(r.description || ''),
    suggestedAnswer: String(r.suggested_answer || ''),
    status: String(r.status || 'open') as 'open' | 'resolved' | 'dismissed',
    adminNote: String(r.admin_note || ''),
    createdAt: String(r.created_at),
    resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
  }));
}

export function resolveQuestionFeedbackByAdmin(
  admin: AuthUser,
  feedbackId: string,
  payload: {
    action: 'correct' | 'verify' | 'disable' | 'dismiss';
    answer?: string;
    explanation?: string;
    adminNote?: string;
  }
) {
  if (admin.role !== 'admin') {
    throw new HttpError(403, '仅管理员可处理题目报错反馈', 'FORBIDDEN');
  }
  const fb = db.prepare('SELECT * FROM question_feedbacks WHERE id = ?').get(feedbackId) as Record<string, unknown> | undefined;
  if (!fb) throw new HttpError(404, '报错记录不存在', 'NOT_FOUND');

  const questionId = String(fb.question_id);
  const now = nowIso();
  const note = String(payload.adminNote || '').trim();

  let nextQuality: QuestionQualityStatus = 'human_verified';
  let nextFeedbackStatus: 'resolved' | 'dismissed' = 'resolved';
  if (payload.action === 'correct') {
    nextQuality = 'corrected';
  } else if (payload.action === 'disable') {
    nextQuality = 'disabled';
  } else if (payload.action === 'dismiss') {
    nextQuality = 'human_verified';
    nextFeedbackStatus = 'dismissed';
  }

  const qCur = db.prepare('SELECT type, stem, options_json, answer, explanation FROM questions WHERE id = ?').get(questionId) as {
    type: string;
    stem: string;
    options_json: string;
    answer: string;
    explanation: string;
  };
  const effectiveAnswer =
    payload.action === 'correct' && payload.answer?.trim() ? payload.answer.trim() : qCur.answer;

  if (nextQuality === 'human_verified' || nextQuality === 'corrected') {
    assertChoiceQuestionValidForVerification(
      {
        type: qCur.type,
        stem: qCur.stem,
        options: qCur.options_json,
        answer: effectiveAnswer,
      },
      '标记人工已核验/已纠正'
    );
  }

  runInTransaction(() => {
    db.prepare(`
      UPDATE question_feedbacks
      SET status = ?, admin_note = ?, reviewed_by = ?, resolved_at = ?
      WHERE id = ?
    `).run(nextFeedbackStatus, note, admin.id, now, feedbackId);

    const openRemaining = (
      db.prepare("SELECT COUNT(*) AS c FROM question_feedbacks WHERE question_id = ? AND status = 'open'").get(questionId) as {
        c: number;
      }
    ).c;

    const verStatus = mapQualityToVerifiedStatus(nextQuality);
    if (payload.action === 'correct') {
      db.prepare(`
        UPDATE questions
        SET answer = ?, explanation = ?, quality_status = 'corrected', verified_status = 'human_verified',
            verify_note = ?, feedback_count = ?
        WHERE id = ?
      `).run(
        effectiveAnswer,
        payload.explanation !== undefined ? payload.explanation : qCur.explanation,
        note || '管理员已根据用户反馈纠正答案与解析',
        openRemaining,
        questionId
      );
    } else {
      db.prepare(`
        UPDATE questions
        SET quality_status = ?, verified_status = ?, verify_note = COALESCE(NULLIF(?, ''), verify_note), feedback_count = ?
        WHERE id = ?
      `).run(nextQuality, verStatus, note, openRemaining, questionId);
    }
  });

  return { ok: true, feedbackId, questionId, qualityStatus: nextQuality, status: nextFeedbackStatus };
}

export function updateQuestionQualityStatusByAdmin(
  admin: AuthUser,
  questionId: string,
  payload: { qualityStatus: QuestionQualityStatus; answer?: string; explanation?: string; verifyNote?: string }
) {
  if (admin.role !== 'admin') {
    throw new HttpError(403, '仅管理员可修改题目质量状态', 'FORBIDDEN');
  }
  const valid = new Set<QuestionQualityStatus>([
    'unverified',
    'ai_reviewed',
    'human_verified',
    'disputed',
    'corrected',
    'disabled',
  ]);
  if (!valid.has(payload.qualityStatus)) {
    throw new HttpError(400, '无效的题目质量状态', 'VALIDATION_ERROR');
  }
  const existing = db
    .prepare('SELECT id, type, stem, options_json, answer, explanation, verify_note FROM questions WHERE id = ?')
    .get(questionId) as
    | { id: string; type: string; stem: string; options_json: string; answer: string; explanation: string; verify_note: string }
    | undefined;
  if (!existing) throw new HttpError(404, '题目不存在', 'NOT_FOUND');

  const nextAnswer = payload.answer !== undefined && payload.answer.trim() ? payload.answer.trim() : existing.answer;
  if (payload.qualityStatus === 'human_verified' || payload.qualityStatus === 'corrected') {
    assertChoiceQuestionValidForVerification(
      {
        type: existing.type,
        stem: existing.stem,
        options: existing.options_json,
        answer: nextAnswer,
      },
      '标记人工已核验/已纠正'
    );
  }

  const verStatus = mapQualityToVerifiedStatus(payload.qualityStatus);
  db.prepare(`
    UPDATE questions
    SET quality_status = ?, verified_status = ?, answer = ?, explanation = ?, verify_note = ?
    WHERE id = ?
  `).run(
    payload.qualityStatus,
    verStatus,
    nextAnswer,
    payload.explanation !== undefined ? payload.explanation : existing.explanation,
    payload.verifyNote !== undefined ? payload.verifyNote : existing.verify_note,
    questionId
  );

  return { ok: true, questionId, qualityStatus: payload.qualityStatus, verifiedStatus: verStatus };
}

export function getQualityStatusLabel(status: string): string {
  switch (status) {
    case 'ai_reviewed':
      return 'AI已复核';
    case 'human_verified':
      return '人工已核验';
    case 'disputed':
      return '存在争议';
    case 'corrected':
      return '已纠正';
    case 'disabled':
      return '已停用';
    default:
      return '待核验';
  }
}

export { safeJsonParse };
