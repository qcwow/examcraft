import type {
  DeductionReasonItem,
  GradingBasis,
  GradingTier,
  HandwritingGradingTraceSummary,
  HandwritingLegibility,
} from '../../shared/contracts/index.ts';
import { db, nowIso, runInTransaction, safeJsonParse } from '../db.ts';
import { assertExamItemOwned, HttpError } from './permissions.ts';
import { recordQuestionAttempt } from './mastery.ts';

export interface SubQuestionDef {
  id: string;
  prompt: string;
  score: number;
  answer: string;
  rubric: string[];
  keywords?: string[];
}

export interface RubricPointOutcome {
  point: string;
  earned: number;
  max: number;
  comment: string;
}

export interface SubScoreOutcome {
  subId: string;
  prompt: string;
  earned: number;
  max: number;
  comment: string;
}

export type GradeFailureCategory =
  | 'none'
  | 'unanswered'
  | 'missing_image_exempt'
  | 'vision_unsupported'
  | 'photo_unreadable'
  | 'model_invalid_output'
  | 'network_or_api_error';

export interface GradeOutcome {
  gradingStatus: 'graded' | 'pending_grade';
  failureCategory?: GradeFailureCategory;
  gradingError?: string;
  isCorrect: boolean | null;
  earnedScore: number | null;
  maxScore: number;
  aiFeedbackMarkdown: string;
  rubricBreakdown: RubricPointOutcome[];
  subScores?: SubScoreOutcome[];
  knowledgeReviewMarkdown: string;
  visionUnsupported?: boolean;
  recognizedAnswerMarkdown?: string;
  recognitionLegibility?: HandwritingLegibility;
  recognitionWarnings?: string[];
  deductionReasons?: DeductionReasonItem[];
  gradingTraceId?: string;
  gradingMeta?: HandwritingGradingTraceSummary;
  gradingTier?: GradingTier;
  gradingDurationMs?: number;
  gradingBasis?: GradingBasis;
  canGenerateDetail?: boolean;
}

/**
 * Parse a strict finite number in [min, max]. Rejects null, undefined, empty string, booleans, NaN, Infinity, objects.
 */
export function parseStrictScore(raw: unknown, min: number, max: number): number | null {
  if (raw === null || raw === undefined || typeof raw === 'boolean' || typeof raw === 'object') {
    return null;
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    return null;
  }
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return null;
  if (n < min - 1e-6 || n > max + 1e-6) return null;
  const clamped = Math.max(min, Math.min(max, n));
  return Math.round(clamped * 2) / 2;
}

/**
 * Validate and sanitize rubric breakdown array from LLM output.
 * Returns null if `raw` is provided in a broken non-array shape.
 */
export function validateRubricBreakdown(raw: unknown, maxScore: number): RubricPointOutcome[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const out: RubricPointOutcome[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const obj = item as Record<string, unknown>;
    const point = typeof obj.point === 'string' ? obj.point.trim() : '';
    const maxVal = parseStrictScore(obj.max, 0, Math.max(maxScore, 100));
    const earnedVal = parseStrictScore(obj.earned, 0, maxVal !== null && maxVal > 0 ? maxVal : maxScore);
    if (!point || earnedVal === null || maxVal === null) {
      return null;
    }
    out.push({
      point,
      earned: earnedVal,
      max: maxVal,
      comment: typeof obj.comment === 'string' ? obj.comment : '',
    });
  }
  return out;
}

/**
 * Strictly validate an AI grading JSON object for single-question subjective/modeling grading.
 * Distinguishes true 0 score from empty/malformed/missing-score LLM outputs!
 */
export function validateSubjectiveGradePayload(params: {
  raw: unknown;
  maxScore: number;
  passThresholdRatio: number;
  fallbackReview: string;
  hasPhoto?: boolean;
}): GradeOutcome {
  const { raw, maxScore, passThresholdRatio, fallbackReview, hasPhoto } = params;

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return makePendingOutcome({
      maxScore,
      category: 'model_invalid_output',
      error: 'AI 阅卷返回非 JSON 对象，已转为待批改',
      fallbackReview,
    });
  }

  const obj = raw as Record<string, unknown>;
  if (obj.unreadable === true) {
    return makePendingOutcome({
      maxScore,
      category: 'photo_unreadable',
      error: '答卷照片字迹或关键步骤无法可靠辨认，请拍清后重交或对照答案自评',
      fallbackReview,
    });
  }

  if (Object.keys(obj).length === 0) {
    return makePendingOutcome({
      maxScore,
      category: 'model_invalid_output',
      error: 'AI 阅卷返回空对象 {}，已转为待批改（未判 0 分）',
      fallbackReview,
    });
  }

  const parsedEarned = parseStrictScore(obj.earnedScore, 0, maxScore);
  if (parsedEarned === null) {
    return makePendingOutcome({
      maxScore,
      category: hasPhoto ? 'photo_unreadable' : 'model_invalid_output',
      error: `AI 阅卷缺少有效分数（earnedScore=${JSON.stringify(obj.earnedScore)}，允许范围 0~${maxScore}），已转为待批改`,
      fallbackReview,
    });
  }

  const rubric = validateRubricBreakdown(obj.rubricBreakdown, maxScore);
  if (rubric === null) {
    return makePendingOutcome({
      maxScore,
      category: 'model_invalid_output',
      error: 'AI 阅卷返回的采分点数组格式异常，已转为待批改',
      fallbackReview,
    });
  }

  const feedback = typeof obj.feedbackMarkdown === 'string' ? obj.feedbackMarkdown.trim() : '';
  // Guard: if earnedScore is 0 AND there is neither feedback nor rubric, treat as suspicious empty response
  if (parsedEarned === 0 && !feedback && rubric.length === 0) {
    return makePendingOutcome({
      maxScore,
      category: 'model_invalid_output',
      error: 'AI 阅卷返回 0 分但无任何点评或采分点依据，为防误判已转为待批改',
      fallbackReview,
    });
  }

  // Enforce mathematical consistency between rubric point sum and final earnedScore
  let finalEarned = parsedEarned;
  if (rubric.length > 0) {
    const sumMax = Math.round(rubric.reduce((acc, r) => acc + r.max, 0) * 2) / 2;
    const sumEarned = Math.round(rubric.reduce((acc, r) => acc + r.earned, 0) * 2) / 2;
    if (Math.abs(sumMax - maxScore) <= 0.5 && Math.abs(sumEarned - parsedEarned) > 0.01) {
      finalEarned = Math.max(0, Math.min(maxScore, sumEarned));
    }
  }

  const deductionReasons: DeductionReasonItem[] = [];
  if (Array.isArray(obj.deductionReasons)) {
    for (const rawItem of obj.deductionReasons) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const d = rawItem as Record<string, unknown>;
      const reason = typeof d.reason === 'string' ? d.reason.trim() : '';
      if (!reason) continue;
      const rawType = String(d.errorType || 'other');
      const errorType: DeductionReasonItem['errorType'] =
        rawType === 'calculation_error' ||
        rawType === 'conceptual_error' ||
        rawType === 'missing_point' ||
        rawType === 'recognition_uncertain'
          ? rawType
          : 'other';
      const deducted = parseStrictScore(d.deducted, 0, maxScore) ?? 0;
      deductionReasons.push({
        point: typeof d.point === 'string' && d.point.trim() ? d.point.trim() : '扣分项',
        errorType,
        deducted,
        reason,
      });
    }
  }

  const isCorrect =
    finalEarned !== parsedEarned
      ? finalEarned >= maxScore * passThresholdRatio
      : typeof obj.isCorrect === 'boolean'
        ? obj.isCorrect
        : finalEarned >= maxScore * passThresholdRatio;

  return {
    gradingStatus: 'graded',
    failureCategory: 'none',
    isCorrect,
    earnedScore: finalEarned,
    maxScore,
    aiFeedbackMarkdown: feedback,
    rubricBreakdown: rubric,
    ...(deductionReasons.length > 0 ? { deductionReasons } : {}),
    knowledgeReviewMarkdown:
      typeof obj.knowledgeReviewMarkdown === 'string' && obj.knowledgeReviewMarkdown.trim()
        ? obj.knowledgeReviewMarkdown.trim()
        : fallbackReview,
  };
}

/**
 * Strictly validate and align material_analysis sub-question scores by stable subId.
 * Handles reordered, missing, duplicate, and extra sub-questions cleanly.
 */
export function validateMaterialAnalysisGradePayload(params: {
  raw: unknown;
  subQuestions: SubQuestionDef[];
  maxScore: number;
  fallbackReview: string;
  hasPhoto?: boolean;
}): GradeOutcome {
  const { raw, subQuestions, maxScore, fallbackReview, hasPhoto } = params;

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return makePendingOutcome({
      maxScore,
      category: 'model_invalid_output',
      error: 'AI 材料分析题阅卷返回非 JSON 对象，已转为待批改',
      fallbackReview,
    });
  }

  const obj = raw as Record<string, unknown>;
  if (obj.unreadable === true) {
    return makePendingOutcome({
      maxScore,
      category: 'photo_unreadable',
      error: '答卷照片无法可靠辨认，请拍清后重交或人工自评',
      fallbackReview,
    });
  }

  if (!Array.isArray(obj.subScores) || obj.subScores.length === 0) {
    return makePendingOutcome({
      maxScore,
      category: hasPhoto ? 'photo_unreadable' : 'model_invalid_output',
      error: 'AI 材料分析题阅卷缺少有效 subScores 评分数组，已转为待批改',
      fallbackReview,
    });
  }

  const expectedMap = new Map<string, SubQuestionDef>();
  for (const sq of subQuestions) {
    expectedMap.set(sq.id.trim(), sq);
  }

  const matchedBySubId = new Map<string, SubScoreOutcome>();
  const duplicateIds: string[] = [];

  for (const item of obj.subScores) {
    if (!item || typeof item !== 'object') {
      return makePendingOutcome({
        maxScore,
        category: 'model_invalid_output',
        error: 'AI 返回的 subScores 包含非法元素，已转为待批改',
        fallbackReview,
      });
    }
    const rec = item as Record<string, unknown>;
    const rawSubId = typeof rec.subId === 'string' ? rec.subId.trim() : '';
    if (!rawSubId) {
      return makePendingOutcome({
        maxScore,
        category: 'model_invalid_output',
        error: 'AI 返回的子题评分缺少稳定的 subId，已转为待批改',
        fallbackReview,
      });
    }

    const def = expectedMap.get(rawSubId);
    if (!def) {
      // Extra unrecognized subId from LLM -> safely ignore so it cannot corrupt total score
      continue;
    }

    if (matchedBySubId.has(def.id)) {
      duplicateIds.push(def.id);
      continue;
    }

    const subMax = Math.max(0.5, Number(def.score) || 1);
    const parsedEarned = parseStrictScore(rec.earned, 0, subMax);
    if (parsedEarned === null) {
      return makePendingOutcome({
        maxScore,
        category: 'model_invalid_output',
        error: `子题 ${def.id} 缺少有效分数（earned=${JSON.stringify(rec.earned)}，满分 ${subMax}），已转为待批改`,
        fallbackReview,
      });
    }

    matchedBySubId.set(def.id, {
      subId: def.id,
      prompt: def.prompt,
      earned: parsedEarned,
      max: subMax,
      comment: typeof rec.comment === 'string' ? rec.comment : '',
    });
  }

  if (duplicateIds.length > 0) {
    return makePendingOutcome({
      maxScore,
      category: 'model_invalid_output',
      error: `AI 返回了重复的子题评分（${Array.from(new Set(duplicateIds)).join(', ')}），已转为待批改`,
      fallbackReview,
    });
  }

  const missingIds = subQuestions.filter((sq) => !matchedBySubId.has(sq.id)).map((sq) => sq.id);
  if (missingIds.length > 0) {
    return makePendingOutcome({
      maxScore,
      category: 'model_invalid_output',
      error: `AI 漏评了子题（${missingIds.join(', ')}），已转为待批改`,
      fallbackReview,
    });
  }

  // Align strictly in canonical definition order and normalize to total maxScore
  const orderedRawScores = subQuestions.map((sq) => matchedBySubId.get(sq.id)!);
  const totalDefinedMax = orderedRawScores.reduce((acc, s) => acc + s.max, 0);
  const scaleFactor = totalDefinedMax > 0 && Math.abs(totalDefinedMax - maxScore) > 0.01 ? maxScore / totalDefinedMax : 1;

  let normalizedSubScores: SubScoreOutcome[];
  if (scaleFactor === 1) {
    normalizedSubScores = orderedRawScores;
  } else {
    normalizedSubScores = orderedRawScores.map((s) => ({
      ...s,
      max: Math.round(s.max * scaleFactor * 2) / 2,
      earned: Math.round(s.earned * scaleFactor * 2) / 2,
    }));
    // Adjust final sub-question max rounding drift so sum(max) === maxScore
    const sumMax = normalizedSubScores.reduce((a, s) => a + s.max, 0);
    const drift = Math.round((maxScore - sumMax) * 2) / 2;
    if (Math.abs(drift) > 0 && normalizedSubScores.length > 0) {
      const last = normalizedSubScores[normalizedSubScores.length - 1];
      last.max = Math.max(0.5, Math.round((last.max + drift) * 2) / 2);
      last.earned = Math.min(last.max, last.earned);
    }
  }

  const totalEarned = Math.max(
    0,
    Math.min(maxScore, Math.round(normalizedSubScores.reduce((acc, s) => acc + s.earned, 0) * 2) / 2)
  );

  return {
    gradingStatus: 'graded',
    failureCategory: 'none',
    isCorrect: totalEarned >= maxScore * 0.75,
    earnedScore: totalEarned,
    maxScore,
    aiFeedbackMarkdown: typeof obj.feedbackMarkdown === 'string' ? obj.feedbackMarkdown.trim() : '',
    rubricBreakdown: normalizedSubScores.map((s) => ({
      point: `${s.prompt}`,
      earned: s.earned,
      max: s.max,
      comment: s.comment,
    })),
    subScores: normalizedSubScores,
    knowledgeReviewMarkdown:
      typeof obj.knowledgeReviewMarkdown === 'string' && obj.knowledgeReviewMarkdown.trim()
        ? obj.knowledgeReviewMarkdown.trim()
        : fallbackReview,
  };
}

export function makePendingOutcome(params: {
  maxScore: number;
  category: GradeFailureCategory;
  error: string;
  fallbackReview: string;
  visionUnsupported?: boolean;
}): GradeOutcome {
  return {
    gradingStatus: 'pending_grade',
    failureCategory: params.category,
    gradingError: params.error,
    isCorrect: null,
    earnedScore: null,
    maxScore: params.maxScore,
    visionUnsupported: params.visionUnsupported,
    aiFeedbackMarkdown: `AI 阅卷暂未完成（${params.error}）。本题已转为**待批改状态**（不计 0 分、不会误入错题本、不影响知识点掌握率），请点击「重新 AI 批改」或使用「人工自评」。`,
    rubricBreakdown: [],
    subScores: [],
    knowledgeReviewMarkdown: params.fallbackReview,
  };
}

/**
 * Recompute an exam's aggregate score and status from its exam_items cleanly.
 */
export function recomputeExamSummaryScore(examId: string): {
  earnedScore: number;
  totalScore: number;
  pendingCount: number;
  status: 'partially_graded' | 'graded';
} {
  const items = db
    .prepare('SELECT earned_score, max_score, grading_status FROM exam_items WHERE exam_id = ?')
    .all(examId) as Array<{ earned_score: number | null; max_score: number; grading_status: string }>;

  let earned = 0;
  let total = 0;
  let pendingCount = 0;
  for (const it of items) {
    total += Number(it.max_score || 0);
    if (it.grading_status === 'pending_grade' || it.grading_status === 'not_graded') {
      pendingCount += 1;
    } else if (it.earned_score !== null) {
      earned += Number(it.earned_score);
    }
  }
  const roundedEarned = Math.round(earned * 2) / 2;
  const roundedTotal = Math.round(total * 2) / 2;
  const status: 'partially_graded' | 'graded' = pendingCount > 0 ? 'partially_graded' : 'graded';
  db.prepare('UPDATE exams SET earned_score = ?, status = ? WHERE id = ?').run(roundedEarned, status, examId);
  return { earnedScore: roundedEarned, totalScore: roundedTotal, pendingCount, status };
}

/**
 * Parse stored material_analysis answer (supports both JSON map `{ [subId]: text }` and legacy plain text).
 */
export function parseStoredSubAnswers(
  rawAnswer: string,
  subQuestions: SubQuestionDef[]
): { structured: Record<string, string> | null; legacyText: string } {
  const trimmed = (rawAnswer || '').trim();
  if (!trimmed) return { structured: null, legacyText: '' };
  if (trimmed.startsWith('{')) {
    const parsed = safeJsonParse<Record<string, unknown> | null>(trimmed, null);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const sq of subQuestions) {
        const v = parsed[sq.id];
        out[sq.id] = typeof v === 'string' ? v : '';
      }
      return { structured: out, legacyText: '' };
    }
  }
  return { structured: null, legacyText: trimmed };
}

/**
 * Unified transactional manual self-grading for both Drill and Mock Exam items.
 * Always reads canonical `max_score` from DB `exam_items` when `examItemId` exists.
 * Updates exam_items, exams summary, question_attempts (idempotently), mistake_records, and user_kp_mastery atomically!
 */
export function applyManualGrade(params: {
  userId: string;
  questionId: string;
  examItemId?: string | null;
  earnedScore: unknown;
  comment?: string;
  fallbackMaxScore?: number;
}): {
  examId: string | null;
  examItemId: string | null;
  gradingStatus: 'manual_graded';
  earnedScore: number;
  maxScore: number;
  isCorrect: boolean;
  aiFeedbackMarkdown: string;
  examSummary: { earnedScore: number; totalScore: number; pendingCount: number; status: string } | null;
} {
  const { userId, questionId, examItemId, earnedScore, comment = '', fallbackMaxScore = 10 } = params;
  if (!userId) {
    throw new HttpError(401, '未登录或会话已失效', 'AUTH_REQUIRED');
  }

  return runInTransaction(() => {
    const qRow = db
      .prepare('SELECT id, course_id, difficulty FROM questions WHERE id = ?')
      .get(questionId) as { id: string; course_id: string; difficulty: string } | undefined;
    if (!qRow) {
      throw new HttpError(404, '题目不存在', 'NOT_FOUND');
    }

    let canonicalMax = Math.max(0.5, Number(fallbackMaxScore) || 10);
    let examId: string | null = null;
    let sourceMode = 'manual_grade';
    let attemptedAt = nowIso();

    if (examItemId) {
      const owned = assertExamItemOwned(examItemId, userId);
      if (String(owned.question_id) !== questionId) {
        throw new HttpError(400, '作答记录与题目不匹配', 'BAD_REQUEST');
      }
      canonicalMax = Math.max(0.5, Number(owned.max_score) || canonicalMax);
      examId = String(owned.exam_id);
      sourceMode = String(owned.exam_mode || 'type_drill');
      attemptedAt = owned.submitted_at ? String(owned.submitted_at) : attemptedAt;
    }

    const parsedEarned = parseStrictScore(earnedScore, 0, canonicalMax);
    if (parsedEarned === null) {
      throw new HttpError(400, `自评分数无效，请输入 0 到 ${canonicalMax} 之间的数字`, 'INVALID_SCORE');
    }

    const isCorrect = parsedEarned >= canonicalMax * 0.75;
    const now = nowIso();
    const cleanComment = comment.trim();
    const feedback = `【人工自评】得分 **${parsedEarned} / ${canonicalMax}**${cleanComment ? `。备注：${cleanComment}` : ''}`;

    let examSummary: { earnedScore: number; totalScore: number; pendingCount: number; status: string } | null = null;

    if (examItemId && examId) {
      db.prepare(`
        UPDATE exam_items
        SET earned_score = ?, is_correct = ?, grading_status = 'manual_graded', grading_error = '',
            ai_feedback_markdown = ?, manual_graded_at = ?
        WHERE id = ?
      `).run(parsedEarned, isCorrect ? 1 : 0, feedback, now, examItemId);

      examSummary = recomputeExamSummaryScore(examId);
    }

    recordQuestionAttempt({
      userId,
      courseId: qRow.course_id,
      questionId: qRow.id,
      examId,
      examItemId: examItemId || null,
      sourceMode,
      earnedScore: parsedEarned,
      maxScore: canonicalMax,
      isCorrect,
      difficulty: qRow.difficulty || 'medium',
      gradingStatus: 'manual_graded',
      attemptedAt,
    });

    return {
      examId,
      examItemId: examItemId || null,
      gradingStatus: 'manual_graded',
      earnedScore: parsedEarned,
      maxScore: canonicalMax,
      isCorrect,
      aiFeedbackMarkdown: feedback,
      examSummary,
    };
  });
}
