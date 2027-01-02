import type {
  AuthUser,
  GradeAppealRecord,
  GradeAppealType,
  GradeAppealVerdict,
  RubricPointResult,
} from '../../../shared/contracts/index.ts';
import { db, nowIso, runInTransaction, safeJsonParse, uid } from '../../db.ts';
import { getProviderRowById, isProviderReady } from '../../infrastructure/ai/providerConfig.ts';
import { invokeUnifiedChat } from '../../infrastructure/ai/router.ts';
import type { ContentPart } from '../../infrastructure/ai/providers/types.ts';
import { recomputeExamSummaryScore, validateSubjectiveGradePayload } from '../../services/grading.ts';
import { extractJsonFromLLM, QUESTION_TYPE_LABELS, STEM_SYSTEM_PROMPT } from '../../services/llm.ts';
import { recordQuestionAttempt } from '../../services/mastery.ts';
import { assertExamItemOwned, assertQuestionVisible, HttpError } from '../../services/permissions.ts';
import { loadQuestionMediaForAi } from '../../services/questionMedia.service.ts';
import { formatStructuredTablesForAiPrompt } from '../../services/questionTableQuality.ts';
import { compareParsedValues, extractFinalAnswerSegment, parseCalcValue } from './calculationGrader.service.ts';
import { isObjectiveQuestionType, normalizeObjectiveAnswer, parseUserAnswerImages } from './grading.service.ts';
import { findCourseNameById, serializeQuestion } from './question.repository.ts';
import { hasPolarityOrNumericConflict, normalizeShortText } from './shortAnswerGrader.service.ts';

const MAX_APPEALS_PER_ITEM = 3;
const DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

function serializeAppealRow(row: Record<string, unknown>, cached = false): GradeAppealRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    courseId: String(row.course_id),
    questionId: String(row.question_id),
    examId: row.exam_id ? String(row.exam_id) : null,
    examItemId: row.exam_item_id ? String(row.exam_item_id) : null,
    appealType: String(row.appeal_type) as GradeAppealType,
    status: String(row.status || 'completed') === 'failed' ? 'failed' : 'completed',
    originalScore: row.original_score !== null && row.original_score !== undefined ? Number(row.original_score) : null,
    maxScore: Number(row.max_score || 10),
    suggestedScore: row.suggested_score !== null && row.suggested_score !== undefined ? Number(row.suggested_score) : null,
    originalAnswer: String(row.original_answer || ''),
    independentAnswer: String(row.independent_answer || ''),
    verdict: String(row.verdict || 'consistent') as GradeAppealVerdict,
    discrepancyReason: String(row.discrepancy_reason || ''),
    rubricBreakdown: safeJsonParse<RubricPointResult[]>(String(row.rubric_breakdown_json || '[]'), []),
    derivationMarkdown: String(row.derivation_markdown || ''),
    verifierProvider: String(row.verifier_provider || ''),
    verifierModel: String(row.verifier_model || ''),
    appliedRevision: Boolean(row.applied_revision),
    appliedAt: row.applied_at ? String(row.applied_at) : null,
    publicFeedbackId: row.public_feedback_id ? String(row.public_feedback_id) : null,
    durationMs: Number(row.duration_ms || 0),
    cached,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * Selects an independent verifier provider/model (preferring a DIFFERENT provider/model from the original grader
 * with elevated thinking when available, and vision capability whenever images are included).
 */
function selectIndependentVerifierTarget(params: {
  priorProvider?: string;
  needsVision: boolean;
}): { providerId?: string; modelName?: string; thinkingMode: 'high' | 'medium' } {
  const gemini = getProviderRowById('gemini');
  const deepseek = getProviderRowById('deepseek');
  const geminiReady = Boolean(gemini && isProviderReady(gemini));
  const deepseekReady = Boolean(deepseek && isProviderReady(deepseek));

  if (params.needsVision) {
    if (geminiReady && gemini?.supports_vision) {
      return { providerId: 'gemini', modelName: gemini.default_model || undefined, thinkingMode: 'high' };
    }
    if (deepseekReady && deepseek?.supports_vision) {
      return { providerId: 'deepseek', modelName: deepseek.default_model || undefined, thinkingMode: 'high' };
    }
    return { thinkingMode: 'high' };
  }

  // Prefer alternate provider from priorProvider for genuine independent blind cross-check!
  if (params.priorProvider === 'deepseek' && geminiReady) {
    return { providerId: 'gemini', modelName: gemini!.default_model || undefined, thinkingMode: 'high' };
  }
  if (params.priorProvider === 'gemini' && deepseekReady) {
    const models = safeJsonParse<string[]>(String(deepseek!.available_models_json || '[]'), []);
    const reasoner = models.find((m) => /reasoner|r1/i.test(m));
    return { providerId: 'deepseek', modelName: reasoner || deepseek!.default_model || undefined, thinkingMode: 'high' };
  }

  // Default independent preference: Gemini (thinking high) > DeepSeek reasoner > default ready provider
  if (geminiReady) {
    return { providerId: 'gemini', modelName: gemini!.default_model || undefined, thinkingMode: 'high' };
  }
  if (deepseekReady) {
    const models = safeJsonParse<string[]>(String(deepseek!.available_models_json || '[]'), []);
    const reasoner = models.find((m) => /reasoner|r1/i.test(m));
    return { providerId: 'deepseek', modelName: reasoner || deepseek!.default_model || undefined, thinkingMode: 'high' };
  }
  return { thinkingMode: 'medium' };
}

function compareReferenceAnswersLocally(type: string, independentAnswer: string, referenceAnswer: string): boolean | null {
  if (!independentAnswer.trim() || !referenceAnswer.trim()) return null;
  if (isObjectiveQuestionType(type)) {
    const a = normalizeObjectiveAnswer(type, independentAnswer);
    const b = normalizeObjectiveAnswer(type, referenceAnswer);
    if (!a || !b) return null;
    return a === b;
  }
  if (type === 'calculation') {
    const pA = parseCalcValue(extractFinalAnswerSegment(independentAnswer).segment);
    const pB = parseCalcValue(extractFinalAnswerSegment(referenceAnswer).segment);
    if (pA && pB) {
      return compareParsedValues(pA, pB).matched;
    }
  }
  if (!hasPolarityOrNumericConflict(independentAnswer, referenceAnswer)) {
    if (normalizeShortText(independentAnswer) === normalizeShortText(referenceAnswer)) {
      return true;
    }
  }
  return null;
}

export function listGradeAppealsForUser(
  userId: string,
  filter: { questionId?: string; examId?: string; examItemId?: string }
): GradeAppealRecord[] {
  const conds = ['user_id = ?'];
  const params: Array<string> = [userId];
  if (filter.examItemId) {
    conds.push('exam_item_id = ?');
    params.push(filter.examItemId);
  }
  if (filter.examId) {
    conds.push('exam_id = ?');
    params.push(filter.examId);
  }
  if (filter.questionId) {
    conds.push('question_id = ?');
    params.push(filter.questionId);
  }
  const rows = db
    .prepare(`SELECT * FROM grade_appeals WHERE ${conds.join(' AND ')} ORDER BY created_at DESC LIMIT 20`)
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map((r) => serializeAppealRow(r));
}

/**
 * Single-question Independent Blind AI Appeal Engine (Tier 5).
 *
 * Mode 1 (`verify_reference_answer`):
 *  - Strictly hides reference standard answer, student answer, and original score from the verifier model.
 *  - Independently solves from stem + options + stem media only, then compares with reference answer.
 *  - Submits a super-admin review proposal (`question_feedbacks`) if a discrepancy is found on a public question.
 *
 * Mode 2 (`review_my_score`):
 *  - Strictly hides prior score, prior AI feedback, and prior grading model verdict.
 *  - Independently evaluates student's full answer (text + formal handwriting) against rubric & reference answer.
 */
export async function runBlindGradeAppealForUser(
  user: AuthUser,
  params: {
    questionId: string;
    examId?: string | null;
    examItemId?: string | null;
    appealType: GradeAppealType;
    force?: boolean;
  }
): Promise<GradeAppealRecord> {
  const startedAt = Date.now();
  const { appealType } = params;
  if (appealType !== 'verify_reference_answer' && appealType !== 'review_my_score') {
    throw new HttpError(400, '无效的复核类型，仅支持 verify_reference_answer 或 review_my_score', 'BAD_REQUEST');
  }

  const qRow = assertQuestionVisible(params.questionId, user);
  const question = serializeQuestion(qRow);
  const courseName = findCourseNameById(question.courseId);

  let ownedItem: Record<string, unknown> | null = null;
  if (params.examItemId) {
    ownedItem = assertExamItemOwned(params.examItemId, user.id);
    if (String(ownedItem.question_id) !== question.id) {
      throw new HttpError(400, '试卷题目与目标题目不匹配', 'BAD_REQUEST');
    }
  }

  const effectiveExamId = ownedItem ? String(ownedItem.exam_id) : params.examId || null;
  const effectiveItemId = ownedItem ? String(ownedItem.id) : null;
  const maxScore = ownedItem ? Math.max(0.5, Number(ownedItem.max_score) || 10) : 10;
  const originalScore =
    ownedItem && ownedItem.earned_score !== null && ownedItem.earned_score !== undefined
      ? Number(ownedItem.earned_score)
      : null;

  // Dedupe & anti-abuse rate limit (strictly per user)
  const existingRows = effectiveItemId
    ? (db
        .prepare(
          'SELECT * FROM grade_appeals WHERE user_id = ? AND exam_item_id = ? AND appeal_type = ? ORDER BY created_at DESC'
        )
        .all(user.id, effectiveItemId, appealType) as Array<Record<string, unknown>>)
    : (db
        .prepare(
          'SELECT * FROM grade_appeals WHERE user_id = ? AND question_id = ? AND appeal_type = ? AND exam_item_id IS NULL ORDER BY created_at DESC'
        )
        .all(user.id, question.id, appealType) as Array<Record<string, unknown>>);

  if (existingRows.length > 0 && !params.force) {
    const latest = existingRows[0];
    const ageMs = Date.now() - Date.parse(String(latest.created_at || ''));
    if (Number.isFinite(ageMs) && ageMs < DEDUPE_WINDOW_MS && String(latest.status) === 'completed') {
      return serializeAppealRow(latest, true);
    }
  }

  const totalItemAppeals = effectiveItemId
    ? Number(
        (
          db
            .prepare('SELECT COUNT(*) AS c FROM grade_appeals WHERE user_id = ? AND exam_item_id = ?')
            .get(user.id, effectiveItemId) as { c: number }
        ).c
      )
    : existingRows.length;

  if (totalItemAppeals >= MAX_APPEALS_PER_ITEM) {
    throw new HttpError(
      429,
      `该题已达到独立 AI 复核次数上限（最多 ${MAX_APPEALS_PER_ITEM} 次），请查看已有复核结论或联系管理员处理`,
      'APPEAL_RATE_LIMIT'
    );
  }

  const priorBasis = ownedItem
    ? safeJsonParse<{ provider?: string }>(String(ownedItem.grading_basis_json || '{}'), {})
    : {};

  const stemImages = loadQuestionMediaForAi(question.id, {
    includeStem: true,
    includeReferenceAnswer: false,
    maxImages: 3,
  });
  const structuredTablePrompt = formatStructuredTablesForAiPrompt(question.structuredTables, { includeAnswers: false });
  const optionBlock =
    Array.isArray(question.options) && question.options.length > 0
      ? `\n【选项】\n${question.options.join('\n')}`
      : '';

  // ==================== MODE 1: Independent Blind Reference Answer Verification ====================
  if (appealType === 'verify_reference_answer') {
    const target = selectIndependentVerifierTarget({
      priorProvider: priorBasis.provider,
      needsVision: stemImages.length > 0,
    });

    // STRICTLY BLIND PROMPT: NO standard answer, NO student answer, NO original score!
    const blindSolvePrompt = `你是《${courseName}》独立盲审专家。请**完全独立**地求解下面这道题。
注意：系统已故意屏蔽原有参考答案与学生作答，以消除确认偏误，请严格依据题目条件与学科定理独立推导。

【题型】${QUESTION_TYPE_LABELS[question.type] || question.type}
【题干】
${question.stem}${optionBlock}${structuredTablePrompt ? `\n${structuredTablePrompt}` : ''}

严格返回 JSON：
{
  "independentAnswer": "你独立求解出的最终明确答案（选择题写选项字母，判断题写正确或错误，计算题写最终数值与单位）",
  "derivationMarkdown": "完整、严谨的独立推导与验证过程（支持 Markdown 与 LaTeX）",
  "confidence": "high | medium | low"
}`;

    const userContent: string | ContentPart[] =
      stemImages.length > 0
        ? [
            { type: 'text', text: blindSolvePrompt },
            ...stemImages.map((m) => ({ type: 'image_url' as const, image_url: { url: m.dataUrl } })),
          ]
        : blindSolvePrompt;

    const solveResp = await invokeUnifiedChat(
      [
        { role: 'system', content: STEM_SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ],
      {
        providerId: target.providerId,
        modelName: target.modelName,
        purpose: 'grading',
        jsonMode: true,
        temperature: 0.1,
        maxTokens: 2048,
        thinking: { mode: target.thinkingMode },
        usageContext: {
          userId: user.id,
          feature: 'question_verify',
          courseId: question.courseId,
          questionId: question.id,
        },
      }
    );

    const parsedSolve = extractJsonFromLLM<{
      independentAnswer?: string;
      derivationMarkdown?: string;
      confidence?: string;
    }>(solveResp.content);

    const independentAnswer = String(parsedSolve.independentAnswer || '').trim();
    const derivationMarkdown = String(parsedSolve.derivationMarkdown || '').trim();
    const referenceAnswer = String(question.answer || '').trim();

    let isEquivalent = compareReferenceAnswersLocally(question.type, independentAnswer, referenceAnswer);
    let discrepancyReason = '';

    if (isEquivalent === null) {
      // Semantic equivalence comparison between independent answer and reference answer
      const cmpResp = await invokeUnifiedChat(
        [
          { role: 'system', content: STEM_SYSTEM_PROMPT },
          {
            role: 'user',
            content: `请客观判断以下两个答案是否实质等价（仅比较最终结论与核心要点，不盲从任何一方）：
【题干】${question.stem}
【独立盲审答案】${independentAnswer}
【原题库参考答案】${referenceAnswer || '（空）'}

返回 JSON：
{
  "equivalent": true,
  "discrepancyReason": "若不一致，请简明指出差异点及哪一方推导更符合题意；若一致请说明等价依据"
}`,
          },
        ],
        {
          providerId: target.providerId,
          modelName: target.modelName,
          purpose: 'grading',
          jsonMode: true,
          temperature: 0.05,
          maxTokens: 512,
          thinking: { mode: 'off' },
          usageContext: {
            userId: user.id,
            feature: 'question_verify',
            courseId: question.courseId,
            questionId: question.id,
          },
        }
      );
      const cmp = extractJsonFromLLM<{ equivalent?: boolean; discrepancyReason?: string }>(cmpResp.content);
      isEquivalent = cmp.equivalent === true;
      discrepancyReason = String(cmp.discrepancyReason || '').trim();
    } else {
      discrepancyReason = isEquivalent
        ? `独立盲审答案「${independentAnswer}」与原参考答案「${referenceAnswer}」精确一致。`
        : `独立盲审答案「${independentAnswer}」与原参考答案「${referenceAnswer}」存在实质分歧，建议超管人工复核！`;
    }

    const verdict: GradeAppealVerdict = isEquivalent ? 'consistent' : 'discrepancy_found';
    const now = nowIso();
    const appealId = uid();
    let publicFeedbackId: string | null = null;

    // For objective question where student matched the independent answer, compute suggestedScore preview (student/admin can inspect)
    let suggestedScore: number | null = originalScore;
    if (verdict === 'discrepancy_found' && ownedItem && isObjectiveQuestionType(question.type)) {
      const stuNorm = normalizeObjectiveAnswer(question.type, String(ownedItem.user_answer || ''));
      const indNorm = normalizeObjectiveAnswer(question.type, independentAnswer);
      if (stuNorm && indNorm && stuNorm === indNorm) {
        suggestedScore = maxScore;
      }
    }

    runInTransaction(() => {
      // If discrepancy found on a public question, automatically file a public bank correction proposal for super-admin review!
      // NEVER mutate public question answers directly from student actions!
      if (verdict === 'discrepancy_found' && (!qRow.owner_user_id || String(qRow.visibility || 'public') === 'public')) {
        publicFeedbackId = uid();
        db.prepare(
          `INSERT INTO question_feedbacks (id, question_id, course_id, user_id, issue_type, description, suggested_answer, status, created_at)
           VALUES (?, ?, ?, ?, 'wrong_answer', ?, ?, 'open', ?)`
        ).run(
          publicFeedbackId,
          question.id,
          question.courseId,
          user.id,
          `[独立AI盲审复核发现参考答案争议] 原参考答案：${referenceAnswer || '（空）'}；独立盲审模型(${solveResp.model})答案：${independentAnswer}。差异说明：${discrepancyReason}`,
          independentAnswer,
          now
        );
      }

      db.prepare(
        `INSERT INTO grade_appeals (
          id, user_id, course_id, question_id, exam_id, exam_item_id, appeal_type, status,
          original_score, max_score, suggested_score, original_answer, independent_answer,
          verdict, discrepancy_reason, rubric_breakdown_json, derivation_markdown,
          verifier_provider, verifier_model, applied_revision, public_feedback_id, duration_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, 0, ?, ?, ?, ?)`
      ).run(
        appealId,
        user.id,
        question.courseId,
        question.id,
        effectiveExamId,
        effectiveItemId,
        appealType,
        originalScore,
        maxScore,
        suggestedScore,
        referenceAnswer,
        independentAnswer,
        verdict,
        discrepancyReason,
        derivationMarkdown,
        solveResp.providerId,
        solveResp.model,
        publicFeedbackId,
        Date.now() - startedAt,
        now,
        now
      );
    });

    const saved = db.prepare('SELECT * FROM grade_appeals WHERE id = ?').get(appealId) as Record<string, unknown>;
    return serializeAppealRow(saved);
  }

  // ==================== MODE 2: Independent Blind Score Review (`review_my_score`) ====================
  if (!ownedItem) {
    throw new HttpError(400, '复核我的得分需要提供有效的答题记录 examItemId', 'BAD_REQUEST');
  }

  const studentText = String(ownedItem.user_answer || '').trim();
  const studentImages = parseUserAnswerImages(String(ownedItem.user_image_data || ''));
  const studentDiagram = String(ownedItem.user_diagram_code || '').trim();

  if (!studentText && studentImages.length === 0 && !studentDiagram) {
    throw new HttpError(400, '本题未提交任何作答内容，无法发起得分复核', 'EMPTY_ANSWER');
  }

  const needsVision = studentImages.length > 0 || stemImages.length > 0;
  const target = selectIndependentVerifierTarget({
    priorProvider: priorBasis.provider,
    needsVision,
  });

  const rubricBlock =
    question.rubric && question.rubric.length > 0
      ? question.rubric.map((r, i) => `${i + 1}. ${r}`).join('\n')
      : '请依据标准答案拆分清晰采分点，逐项公正打分。';

  // STRICTLY BLIND SCORE REVIEW PROMPT: NO prior score, NO prior AI feedback, NO prior model verdict!
  const blindGradePrompt = `你是《${courseName}》独立盲审阅卷复核专家。请**完全独立**地重新评阅学生作答。
注意：为杜绝锚定偏误，系统已完全屏蔽之前的打分结果与原阅卷点评。请严格依据题目、标准答案与采分点公正、独立地逐项核分。

【评分原则】
1. 语义等价即得分：学生用自己的语言表达正确含义，或使用不同但数学/逻辑等价的正确解题方法，均应给予对应采分点分数。
2. 过程分公平：计算题即使最终数字出错，只要公式与关键步骤正确，应给予合理过程分；但否定词反转、核心概念颠倒或凭空猜数不得给分。
3. 各采分点 earned 之和必须严格等于 earnedScore，且 0 <= earnedScore <= ${maxScore}（保留 0.5 分粒度）。

【题型】${QUESTION_TYPE_LABELS[question.type] || question.type}（满分 ${maxScore} 分）
【题干】
${question.stem}${optionBlock}${structuredTablePrompt ? `\n${structuredTablePrompt}` : ''}
【参考标准答案】
${question.answer || '（无）'}
【评分细则】
${rubricBlock}
【学生文字作答】
${studentText || '（无文字作答，请结合所附手写答卷图片独立评分）'}
${studentDiagram ? `\n【学生图形/建模代码】\n${studentDiagram}\n` : ''}

严格返回 JSON：
{
  "earnedScore": 0,
  "isCorrect": false,
  "rubricBreakdown": [
    { "point": "采分点名称", "earned": 2, "max": 2, "comment": "独立盲审核分依据" }
  ],
  "feedbackMarkdown": "独立盲审综合评审说明（明确每个采分点的得分/扣分依据）"
}`;

  const contentParts: ContentPart[] = [{ type: 'text', text: blindGradePrompt }];
  for (const m of stemImages) {
    contentParts.push({ type: 'image_url', image_url: { url: m.dataUrl } });
  }
  for (const img of studentImages) {
    contentParts.push({ type: 'image_url', image_url: { url: img } });
  }

  const gradeResp = await invokeUnifiedChat(
    [
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      { role: 'user', content: contentParts.length > 1 ? contentParts : blindGradePrompt },
    ],
    {
      providerId: target.providerId,
      modelName: target.modelName,
      purpose: needsVision ? 'handwriting_grade' : 'grading',
      jsonMode: true,
      temperature: 0.08,
      maxTokens: 2048,
      thinking: { mode: target.thinkingMode },
      usageContext: {
        userId: user.id,
        feature: 'question_verify',
        courseId: question.courseId,
        questionId: question.id,
      },
    }
  );

  const parsedGrade = extractJsonFromLLM<Record<string, unknown>>(gradeResp.content);
  const validated = validateSubjectiveGradePayload({
    raw: parsedGrade,
    maxScore,
    passThresholdRatio: 0.6,
    fallbackReview: '',
    hasPhoto: studentImages.length > 0,
  });

  if (validated.gradingStatus === 'pending_grade' || validated.earnedScore === null) {
    throw new HttpError(502, `独立盲审返回结构异常：${validated.gradingError || '请稍后重试'}`, 'APPEAL_INVALID_OUTPUT');
  }

  const suggestedScore = validated.earnedScore;
  let verdict: GradeAppealVerdict = 'consistent';
  let discrepancyReason = '';

  if (originalScore === null) {
    verdict = 'score_up';
    discrepancyReason = `原题处于待批改状态，独立盲审建议得分 ${suggestedScore} / ${maxScore} 分。`;
  } else if (Math.abs(suggestedScore - originalScore) < 0.25) {
    verdict = 'consistent';
    discrepancyReason = `独立盲审得分（${suggestedScore}/${maxScore}）与原得分（${originalScore}/${maxScore}）一致，维持原判。`;
  } else if (suggestedScore > originalScore) {
    verdict = 'score_up';
    discrepancyReason = `独立盲审认为学生作答覆盖了更多有效采分点/过程分，建议由原分 ${originalScore} 分调增至 ${suggestedScore} 分（+${Math.round((suggestedScore - originalScore) * 10) / 10} 分）。`;
  } else {
    verdict = 'score_down';
    discrepancyReason = `独立盲审识别到遗漏或错误步骤，建议得分为 ${suggestedScore} 分（低于原分 ${originalScore} 分），你可自行决定是否采纳修订。`;
  }

  const now = nowIso();
  const appealId = uid();

  db.prepare(
    `INSERT INTO grade_appeals (
      id, user_id, course_id, question_id, exam_id, exam_item_id, appeal_type, status,
      original_score, max_score, suggested_score, original_answer, independent_answer,
      verdict, discrepancy_reason, rubric_breakdown_json, derivation_markdown,
      verifier_provider, verifier_model, applied_revision, public_feedback_id, duration_ms, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`
  ).run(
    appealId,
    user.id,
    question.courseId,
    question.id,
    effectiveExamId,
    effectiveItemId,
    appealType,
    originalScore,
    maxScore,
    suggestedScore,
    studentText,
    `${suggestedScore}/${maxScore}`,
    verdict,
    discrepancyReason,
    JSON.stringify(validated.rubricBreakdown),
    validated.aiFeedbackMarkdown,
    gradeResp.providerId,
    gradeResp.model,
    Date.now() - startedAt,
    now,
    now
  );

  const saved = db.prepare('SELECT * FROM grade_appeals WHERE id = ?').get(appealId) as Record<string, unknown>;
  return serializeAppealRow(saved);
}

/**
 * Explicitly applies a completed blind appeal's suggested score revision to the student's exam item.
 * Guarantees:
 *  - Preserves `exam_items.original_earned_score` immutably and increments `appeal_revision_count`.
 *  - Updates `exam_items`, `exams.earned_score`, `question_attempts` (in-place, zero double counting!),
 *    `mistake_records`, and `user_kp_mastery` inside ONE atomic SQLite transaction.
 *  - Strictly scoped to the owning user (`appeal.user_id === user.id`).
 */
export function applyGradeAppealRevisionForUser(
  user: AuthUser,
  appealId: string
): {
  appeal: GradeAppealRecord;
  examSummary: { earnedScore: number; totalScore: number; pendingCount: number; status: string };
} {
  const appealRow = db
    .prepare('SELECT * FROM grade_appeals WHERE id = ? AND user_id = ?')
    .get(appealId, user.id) as Record<string, unknown> | undefined;

  if (!appealRow) {
    throw new HttpError(404, '复核记录不存在或无权操作', 'NOT_FOUND');
  }
  if (!appealRow.exam_item_id) {
    throw new HttpError(400, '该复核记录未关联具体答题项，无法修订成绩', 'BAD_REQUEST');
  }
  if (appealRow.suggested_score === null || appealRow.suggested_score === undefined) {
    throw new HttpError(400, '该复核记录没有可采纳的建议分数', 'BAD_REQUEST');
  }

  const itemRow = assertExamItemOwned(String(appealRow.exam_item_id), user.id);
  const examId = String(itemRow.exam_id);
  const questionId = String(itemRow.question_id);
  const courseId = String(appealRow.course_id);
  const maxScore = Math.max(0.5, Number(itemRow.max_score) || 10);
  const newScore = Math.min(maxScore, Math.max(0, Number(appealRow.suggested_score)));
  const isCorrect = newScore >= Math.round(maxScore * 0.6 * 2) / 2;
  const now = nowIso();

  const qRow = db.prepare('SELECT difficulty FROM questions WHERE id = ?').get(questionId) as
    | { difficulty?: string }
    | undefined;
  const difficulty = String(qRow?.difficulty || 'medium');

  const revisionNote = `\n\n---\n> **独立 AI 盲审复核修订**（${String(appealRow.verifier_model || '独立模型')}）：原得分 ${
    itemRow.original_earned_score ?? itemRow.earned_score ?? '待批改'
  } 分 → 修订后 **${newScore} / ${maxScore}** 分。原因：${String(appealRow.discrepancy_reason || '')}`;

  const nextFeedback = `${String(itemRow.ai_feedback_markdown || '')}${revisionNote}`.trim();
  const nextRubricJson =
    String(appealRow.rubric_breakdown_json || '[]') !== '[]'
      ? String(appealRow.rubric_breakdown_json)
      : String(itemRow.rubric_breakdown_json || '[]');

  let examSummary = { earnedScore: 0, totalScore: 100, pendingCount: 0, status: 'graded' };

  runInTransaction(() => {
    db.prepare(
      `UPDATE exam_items
       SET original_earned_score = COALESCE(original_earned_score, earned_score),
           earned_score = ?,
           is_correct = ?,
           grading_status = 'graded',
           grading_error = '',
           grading_tier = 'appeal_revised',
           appeal_revision_count = COALESCE(appeal_revision_count, 0) + 1,
           ai_feedback_markdown = ?,
           rubric_breakdown_json = ?
       WHERE id = ?`
    ).run(newScore, isCorrect ? 1 : 0, nextFeedback, nextRubricJson, String(itemRow.id));

    db.prepare(
      'UPDATE grade_appeals SET applied_revision = 1, applied_at = ?, updated_at = ? WHERE id = ? AND user_id = ?'
    ).run(now, now, appealId, user.id);

    // Update attempt IN PLACE by examItemId -> zero double counting in accuracy, mistake book, and KP mastery!
    recordQuestionAttempt({
      userId: user.id,
      courseId,
      questionId,
      examId,
      examItemId: String(itemRow.id),
      sourceMode: String(itemRow.exam_mode || 'mock_exam'),
      earnedScore: newScore,
      maxScore,
      isCorrect,
      difficulty,
      gradingStatus: 'graded',
      attemptedAt: String(itemRow.submitted_at || now),
    });

    const summary = recomputeExamSummaryScore(examId);
    const examRow = db.prepare('SELECT total_score FROM exams WHERE id = ?').get(examId) as { total_score?: number } | undefined;
    examSummary = {
      earnedScore: summary.earnedScore,
      totalScore: Number(examRow?.total_score || 100),
      pendingCount: summary.pendingCount,
      status: summary.status,
    };
  });

  const updatedAppeal = db.prepare('SELECT * FROM grade_appeals WHERE id = ?').get(appealId) as Record<string, unknown>;
  return {
    appeal: serializeAppealRow(updatedAppeal),
    examSummary,
  };
}
