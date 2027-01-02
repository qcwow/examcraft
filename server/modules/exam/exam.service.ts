import type { AuthUser, ExamGradingJobStatus } from '../../../shared/contracts/index.ts';
import {
  DEFAULT_BLUEPRINT,
  getAISettings,
  nowIso,
  runInTransaction,
  safeJsonParse,
  uid,
  type BlueprintSection,
  type ExamBlueprint,
} from '../../db.ts';
import { runWithAiContext } from '../../infrastructure/ai/metering.ts';
import { computeStemHash } from '../../services/bankHealth.ts';
import { getQuestionMediaMap } from '../../services/questionMedia.service.ts';
import {
  formatStructuredTablesForAiPrompt,
  normalizeStructuredTables,
  sanitizeStructuredTablesForExam,
} from '../../services/questionTableQuality.ts';
import { buildCourseContext } from '../../services/courseContext.ts';
import { assertCourseAccess, assertCourseManage, getCourseRowById, getEffectiveCourseConfigForUser, getEffectiveExamDateForUser } from '../../services/coursePermissions.ts';
import { runAiQuestionQualityGate } from '../../services/questionQuality.ts';
import {
  applyManualGrade,
  makePendingOutcome,
  parseStoredSubAnswers,
  recomputeExamSummaryScore,
} from '../../services/grading.ts';
import { autoLinkQuestion } from '../../services/kpMatcher.ts';
import {
  chatCompletion,
  chatJSON,
  normalizeMermaidReferenceCode,
  QUESTION_TYPE_LABELS,
  STEM_SYSTEM_PROMPT,
} from '../../services/llm.ts';
import { deleteUserExamAndSync, recordQuestionAttempt } from '../../services/mastery.ts';
import { assertExamOwned, HttpError } from '../../services/permissions.ts';
import { buildScopePromptInstruction, isQuestionAllowedInExamSlot } from '../../services/scopeEngine.ts';
import { computeDaysUntilShanghai, getShanghaiDate } from '../../services/time.ts';
import {
  gradeSingleAnswer,
  requestShareQuestionForUser,
  reviewShareQuestionByAdmin,
  serializeQuestion,
  type SerializedQuestion,
} from '../question/index.ts';
import {
  claimExamGradingRecoveryTransaction,
  countPendingExamItems,
  findApprovedPublicCopyForPrivateQuestion,
  findConfirmedCourseKpLinks,
  findCourseName,
  findExamExportItems,
  findExamItemQuestionRef,
  findExamItemsForGrading,
  findExamItemsWithQuestions,
  findExamRowById,
  findExamTemplateById,
  findInterruptedSubmittedExams,
  findQuestionAvailabilityForTemplate,
  findShareablePublicQuestionsByType,
  findUserPracticedQuestionIds,
  findVisibleCourseQuestionsByType,
  findVisibleCourseQuestionsForPreflight,
  incrementExamTemplateUsage,
  insertExamTemplateRow,
  insertExamWithItems,
  insertGeneratedMockQuestion,
  isQuestionPublicShareable,
  listCourseExamRows,
  listExamTemplateRows,
  lockExamSubmittedTransaction,
  persistExamDraftTransaction,
  sumMockGenerationUsageSince,
  updateExamTemplateStatusRow,
  recordExamGradingFailure,
  touchExamGradingHeartbeat,
  updateExamFinalSummary,
  updateExamItemGradeRow,
  updateExamItemGradingError,
  updateExamPausedAt,
  updateExamResumed,
} from './exam.repository.ts';
import { computeExamTimingState } from './exam.timing.ts';
import {
  classifyTemplatePaperKind,
  computePastPaperAudit,
  parseTemplateQuestionEntries,
  resolveOriginalFileInfoForTemplate,
} from './pastPaper.service.ts';
import { listAllCourseTemplatesOptimizedForUser } from './pastPaperList.service.ts';
import { invalidatePastPaperAuditCacheByTemplate } from '../../services/pastPaperCacheInvalidator.ts';
import { recordPastPaperReviewLog } from './pastPaperReview.service.ts';

export const MAX_GRADING_RECOVERY_RETRIES = 3;
export const GRADING_STALE_TIMEOUT_MS = 120_000;
export const GRADING_ITEM_TIMEOUT_MS = 90_000;

const inFlightExamSubmits = new Set<string>();
let recoverySweepTimer: ReturnType<typeof setInterval> | null = null;

export interface PreflightSectionCheck {
  type: string;
  label: string;
  requiredCount: number;
  scorePerQuestion: number;
  sectionScore: number;
  availableInScope: number;
  unpracticedAvailable: number;
  verifiedOrPastExamAvailable: number;
  gap: number;
}

export function runMockPreflightForUser(courseId: string, userId: string, bp: ExamBlueprint) {
  const activeSections = bp.sections.filter((s) => s.count > 0);
  const allQuestions = findVisibleCourseQuestionsForPreflight(courseId, userId);
  const practicedSet = findUserPracticedQuestionIds(userId, courseId);

  const sections: PreflightSectionCheck[] = activeSections.map((sec) => {
    const seenHashes = new Set<string>();
    const eligible = allQuestions.filter((q) => {
      if (
        !isQuestionAllowedInExamSlot(
          courseId,
          { id: q.id, chapterId: q.chapter_id, type: q.type, scopeStatus: q.scope_status },
          sec.type
        )
      ) {
        return false;
      }
      const h = computeStemHash(q.stem);
      if (seenHashes.has(h)) return false;
      seenHashes.add(h);
      return true;
    });

    const unpracticed = eligible.filter((q) => !practicedSet.has(q.id)).length;
    const verifiedOrPast = eligible.filter(
      (q) => q.verified_status === 'human_verified' || q.source === 'extracted_past_exam'
    ).length;

    return {
      type: sec.type,
      label: sec.label,
      requiredCount: sec.count,
      scorePerQuestion: sec.scorePerQuestion,
      sectionScore: sec.count * sec.scorePerQuestion,
      availableInScope: eligible.length,
      unpracticedAvailable: unpracticed,
      verifiedOrPastExamAvailable: verifiedOrPast,
      gap: Math.max(0, sec.count - eligible.length),
    };
  });

  const blueprintTotalScore = sections.reduce((s, x) => s + x.sectionScore, 0);
  const totalRequired = sections.reduce((s, x) => s + x.requiredCount, 0);
  const totalGap = sections.reduce((s, x) => s + x.gap, 0);

  return {
    canBuildCompleteFromBank: totalGap === 0 && totalRequired > 0,
    blueprintTotalScore,
    totalRequired,
    totalGap,
    sections,
  };
}

export function listCourseExamsForUser(userId: string, courseId: string) {
  return listCourseExamRows(userId, courseId);
}

export function getExamDetailForUser(userId: string, examId: string) {
  const exam = assertExamOwned(examId, userId);
  const items = findExamItemsWithQuestions(examId);
  const showAnswers = exam.status === 'graded' || exam.status === 'partially_graded';
  const timing = computeExamTimingState(exam);

  const pendingItems = items.filter((i) => i.grading_status === 'pending_grade').length;
  const gradedItems = items.filter(
    (i) => i.grading_status === 'graded' || i.grading_status === 'manual_graded'
  ).length;
  const remainingItems = items.filter((i) => !i.grading_status || i.grading_status === 'not_graded').length;
  const rawJobStatus = String(exam.grading_job_status || 'idle');
  const jobStatus: ExamGradingJobStatus =
    rawJobStatus === 'running' ||
    rawJobStatus === 'recovering' ||
    rawJobStatus === 'completed' ||
    rawJobStatus === 'needs_manual_review'
      ? rawJobStatus
      : 'idle';

  const configObj = safeJsonParse<Record<string, unknown>>(String(exam.config_json || '{}'), {});
  const itemMetaList = Array.isArray(configObj.paperItemMeta)
    ? (configObj.paperItemMeta as Array<{ questionId?: string; rawNumber?: string; sectionTitle?: string }>)
    : [];
  const tplRow = exam.template_id ? findExamTemplateById(String(exam.template_id)) : undefined;
  const tplPaperKind = tplRow ? classifyTemplatePaperKind(tplRow) : (configObj.paperKind as string | undefined);
  const isPastExam = tplPaperKind === 'past_exam' || Boolean(configObj.isPastExam);
  const origFileRes = tplRow ? resolveOriginalFileInfoForTemplate(tplRow) : null;
  const originalFileBlockedDuringExam = Boolean(
    exam.status === 'in_progress' && origFileRes?.info.hasOriginalFile && origFileRes.info.containsAnswers
  );
  const missingQuestionNumbers = Array.isArray(configObj.missingQuestionNumbers)
    ? (configObj.missingQuestionNumbers as string[])
    : [];
  const missingQuestionCount = Number(configObj.missingQuestionCount || missingQuestionNumbers.length || 0);
  const isPartialPaper = Boolean(configObj.isPartialPaper || missingQuestionCount > 0);
  const originalTotalScore =
    typeof configObj.originalTotalScore === 'number'
      ? configObj.originalTotalScore
      : tplRow?.original_total_score !== null && tplRow?.original_total_score !== undefined
        ? Number(tplRow.original_total_score)
        : null;

  const mediaMap = getQuestionMediaMap(
    items.map((row) => String(row.question_id)),
    showAnswers
  );

  return {
    id: exam.id,
    courseId: exam.course_id,
    title: exam.title,
    mode: exam.mode,
    config: configObj,
    durationMinutes: exam.duration_minutes,
    totalScore: exam.total_score,
    earnedScore: exam.earned_score,
    status: exam.status,
    templateId: exam.template_id ? String(exam.template_id) : null,
    isPastExam,
    paperKind: tplPaperKind || undefined,
    examYear: String(tplRow?.exam_year || configObj.examYear || ''),
    semester: String(tplRow?.semester || configObj.semester || ''),
    schoolName: String(tplRow?.school_name || configObj.schoolName || ''),
    paperVariant: String(tplRow?.paper_variant || configObj.paperVariant || ''),
    isPartialPaper,
    originalTotalScore,
    missingQuestionCount,
    missingQuestionNumbers,
    hasOriginalFile: Boolean(origFileRes?.info.hasOriginalFile),
    originalFileBlockedDuringExam,
    reusedQuestionCount: Number(exam.reused_question_count || 0),
    generatedQuestionCount: Number(exam.generated_question_count || 0),
    generationTokens: Number(exam.generation_tokens || 0),
    generationCost: exam.generation_cost !== null && exam.generation_cost !== undefined ? Number(exam.generation_cost) : null,
    generationCurrency: String(exam.generation_currency || 'CNY'),
    aiSummaryMarkdown: exam.ai_summary_markdown || '',
    startedAt: exam.started_at,
    submittedAt: exam.submitted_at,
    timingMode: timing.timingMode,
    pausedSeconds: timing.pausedSeconds,
    pausedAt: timing.pausedAt,
    isPaused: timing.isPaused,
    expiresAt: timing.expiresAt,
    remainingSeconds: timing.remainingSeconds,
    elapsedSeconds: timing.elapsedSeconds,
    isExpired: timing.isExpired,
    draftVersion: Number(exam.draft_version || 0),
    draftUpdatedAt: String(exam.draft_updated_at || ''),
    pendingGradeCount: pendingItems,
    gradingProgress: {
      totalItems: items.length,
      gradedItems,
      pendingItems,
      remainingItems,
      jobStatus,
      retryCount: Number(exam.grading_retry_count || 0),
      maxRetries: MAX_GRADING_RECOVERY_RETRIES,
      lastError: String(exam.grading_last_error || ''),
      startedAt: exam.grading_started_at ? String(exam.grading_started_at) : null,
      heartbeatAt: exam.grading_heartbeat_at ? String(exam.grading_heartbeat_at) : null,
    },
    items: items.map((row, idx) => {
      const meta = itemMetaList[idx];
      return {
        id: row.id,
        examId: row.exam_id,
        questionId: row.question_id,
        idx: row.idx,
        maxScore: row.max_score,
        rawNumber: meta?.rawNumber || String(row.source_question_no || idx + 1),
        sectionTitle: meta?.sectionTitle || '',
        outOfScope: String(row.scope_status || 'in_scope') === 'out_of_scope',
        userAnswer: row.user_answer || '',
        isCorrect: row.is_correct === null ? null : Boolean(row.is_correct),
        earnedScore: row.earned_score,
        gradingStatus: row.grading_status || (row.earned_score !== null ? 'graded' : 'not_graded'),
        gradingError: row.grading_error || '',
        subScores: safeJsonParse(String(row.sub_scores_json || '[]'), []),
        userImageData: row.user_image_data || '',
        userDiagramCode: row.user_diagram_code || '',
        aiFeedbackMarkdown: row.ai_feedback_markdown || '',
        rubricBreakdown: safeJsonParse(String(row.rubric_breakdown_json || '[]'), []),
        knowledgeReviewMarkdown: row.knowledge_review_markdown || '',
        flagged: Boolean(row.flagged),
        masteredMistake: Boolean(row.mastered_mistake),
        question: {
          id: row.question_id,
          chapterId: row.chapter_id || null,
          source: row.source,
          type: row.type,
          difficulty: row.difficulty,
          stem: row.stem,
          options: safeJsonParse<string[]>(String(row.options_json || '[]'), []),
          answer: showAnswers ? row.answer : undefined,
          rubric: showAnswers ? safeJsonParse<string[]>(String(row.rubric_json || '[]'), []) : undefined,
          explanation: showAnswers ? row.explanation : undefined,
          knowledgePoints: safeJsonParse<string[]>(String(row.knowledge_points_json || '[]'), []),
          verifiedStatus: row.verified_status || 'unverified',
          verifyNote: row.verify_note || '',
          scopeStatus: row.scope_status || 'in_scope',
          isAiGenerated: Boolean(row.is_ai_generated),
          subQuestions: safeJsonParse(String(row.sub_questions_json || '[]'), []),
          structuredTables: sanitizeStructuredTablesForExam(
            normalizeStructuredTables(safeJsonParse(String(row.structured_tables_json || '[]'), [])),
            !showAnswers
          ),
          paperSectionLabel: String(row.paper_section_label || meta?.sectionTitle || ''),
        referenceDiagramCode: showAnswers ? row.reference_diagram_code || '' : '',
        codeVerificationStatus: row.code_verification_status || 'not_applicable',
        commonMistake: showAnswers ? row.common_mistake || '' : '',
        sourceBasis: row.source_basis || '',
        media: mediaMap.get(String(row.question_id)) || [],
        needsImage: Boolean(row.needs_image),
        missingImageReason: String(row.missing_image_reason || ''),
        imageReviewStatus: String(row.image_review_status || 'none'),
      },
      };
    }),
  };
}

async function generateSectionQuestions(params: {
  courseId: string;
  ctx: ReturnType<typeof buildCourseContext>;
  section: BlueprintSection;
  count: number;
  existingStems: string[];
  difficultyDist?: { easy: number; medium: number; hard: number };
  extraInstructions?: string;
  userId?: string;
  signal?: AbortSignal;
}) {
  const { courseId, ctx, section, count, existingStems, difficultyDist, extraInstructions, userId, signal } = params;
  const typeLabel = section.label || QUESTION_TYPE_LABELS[section.type] || section.type;

  const formatHint =
    section.type === 'single_choice'
      ? 'options 必须是 4 个选项 ["A. ...", "B. ...", "C. ...", "D. ..."]，answer 写单个大写字母如 "C"。'
      : section.type === 'multiple_choice'
        ? 'options 必须是 4~5 个选项，answer 写正确字母组合如 "ABD"。'
        : section.type === 'true_false'
          ? 'options 固定为 ["正确", "错误"]，answer 写 "正确" 或 "错误"。'
          : section.type === 'fill_blank'
            ? '题干用 ______ 留空，options 为 []，answer 写精确填空答案。'
            : section.type === 'modeling'
              ? `options 为 []，每题满分 ${section.scorePerQuestion} 分，给出业务场景要求绘制指定UML图（严禁组件/部署/包图），必须提供 referenceDiagramCode (Mermaid) 和对象/关系/方向/多重性采分点。`
              : section.type === 'material_analysis'
                ? `options 为 []，每题满分 ${section.scorePerQuestion} 分，给出完整背景材料并在 subQuestions 中提供 2 个子问（每问 ${section.scorePerQuestion / 2} 分，含 id, prompt, score, answer, rubric, keywords）。`
                : section.type === 'code_reading'
                  ? `options 为 []，每题满分 ${section.scorePerQuestion} 分，给出规范无 UB 的完整 C++ 程序代码，answer 写精确运行输出，explanation 逐行追踪变量和容器变化。`
                  : section.type === 'proof'
                    ? `options 为 []，每题满分 ${section.scorePerQuestion} 分，给出严密的数学/理论证明题（明确所有前提条件），rubric 按总分 ${section.scorePerQuestion} 分拆出分步采分点，answer 写出不跳步的完整 LaTeX 严谨证明。`
                    : `options 为 []，每题满分 ${section.scorePerQuestion} 分，rubric 必须按总分 ${section.scorePerQuestion} 分拆出明确采分点，answer 写完整标准推导/代码/论述。`;

  const res = await chatJSON<{
    questions: Array<{
      difficulty: string;
      stem: string;
      options?: string[];
      answer: string;
      rubric?: string[];
      explanation: string;
      knowledgePoints?: string[];
      sourceBasis?: string;
      commonMistake?: string;
      referenceDiagramCode?: string;
      subQuestions?: Array<{ id: string; prompt: string; score: number; answer: string; rubric: string[]; keywords?: string[] }>;
    }>;
  }>(
    [
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `正在组一套《${ctx.courseName}》期末全真模拟试卷，现在需要命制【${typeLabel}】（type="${section.type}"），共 **${count} 题**，每题 **${section.scorePerQuestion} 分**。
大题备注：${section.notes || '无'}
整卷难度比例参考：基础 ${difficultyDist?.easy ?? 30}% / 中等 ${difficultyDist?.medium ?? 50}% / 拔高 ${difficultyDist?.hard ?? 20}%。
命题总要求与严格范围约束：
${extraInstructions || '紧扣课本与老师重点'}

格式要求：
- ${formatHint}
- 不要与本卷已出题目重复：${existingStems.slice(-15).join(' | ') || '（暂无）'}
- 知识点名称优先复用：${ctx.knowledgePointNames.slice(0, 25).join('、') || '自动提炼'}

【老师划的重点】
${ctx.keyPointsText || '（无）'}

【往年真题参考】
${ctx.pastExamStyleText || '（无）'}

【课本核心内容】
${ctx.textbookExcerpt}

严格返回 JSON：
{
  "questions": [
    {
      "difficulty": "easy | medium | hard",
      "stem": "题干",
      "options": [],
      "answer": "标准答案",
      "rubric": ["采分点1 (X分)", "采分点2 (Y分)"],
      "explanation": "详细解析与易错提醒",
      "knowledgePoints": ["知识点1"],
      "sourceBasis": "对应章节/重点依据",
      "commonMistake": "易错原因",
      "referenceDiagramCode": "",
      "subQuestions": []
    }
  ]
}`,
      },
    ],
    { maxTokens: 6000, temperature: 0.4, signal, usageContext: { userId, feature: 'mock_exam_generate', courseId } }
  );

  return (res.questions || []).filter((q) => q.stem && q.answer);
}

export interface CreateMockExamInput {
  courseId: string;
  title?: string;
  sourceMode?: 'ai_fresh' | 'hybrid' | 'bank_only';
  sharePolicy?: 'course_shared' | 'private';
  chapterIds?: string[];
  customBlueprint?: ExamBlueprint;
  preferUnpracticed?: boolean;
  allowIncomplete?: boolean;
  timingMode?: 'timed' | 'untimed';
  signal?: AbortSignal;
}

export async function createMockExamForUser(user: AuthUser, input: CreateMockExamInput) {
  const userId = user.id;
  const {
    courseId,
    title,
    sourceMode = 'hybrid',
    sharePolicy = 'course_shared',
    chapterIds = [],
    customBlueprint,
    preferUnpracticed = true,
    allowIncomplete = false,
    timingMode = 'timed',
    signal,
  } = input;

  assertCourseAccess(user, courseId);
  // Default 'course_shared' enters course AI shared candidate pool (for both students & admins) to maximize reuse & save Tokens!
  const isSharedTarget = sharePolicy !== 'private';
  const ownerUserId = isSharedTarget ? null : userId;
  const visibility: 'public' | 'private' = isSharedTarget ? 'public' : 'private';
  const generationScope: 'course_shared' | 'private_custom' = isSharedTarget ? 'course_shared' : 'private_custom';

  const examId = uid();
  const genStartedAtIso = nowIso();
  const generationModel = getAISettings().modelName || 'deepseek-chat';

  const ctx = buildCourseContext(courseId, {
    user,
    chapterIds: Array.isArray(chapterIds) ? chapterIds : [],
    query: '期末 模拟卷 重点 必考 综合 计算',
    maxTextbookChars: 9500,
  });

  const bp: ExamBlueprint = customBlueprint?.sections?.length ? customBlueprint : ctx.blueprint || DEFAULT_BLUEPRINT;
  const activeSections = bp.sections.filter((s) => s.count > 0);
  if (activeSections.length === 0) {
    throw new HttpError(400, '试卷蓝图中至少需要一种数量大于 0 的题型', 'BAD_REQUEST');
  }

  const blueprintTotalScore = activeSections.reduce((s, sec) => s + sec.count * sec.scorePerQuestion, 0);

  if (sourceMode === 'bank_only') {
    const preflight = runMockPreflightForUser(courseId, userId, bp);
    if (!preflight.canBuildCompleteFromBank && !allowIncomplete) {
      const gapDesc = preflight.sections
        .filter((s) => s.gap > 0)
        .map((s) => `${s.label}缺 ${s.gap} 题（需 ${s.requiredCount}，考纲内可用 ${s.availableInScope}）`)
        .join('；');
      const err = new HttpError(
        422,
        `考纲范围内本地题库不足，无法组成完整 ${blueprintTotalScore} 分模拟卷：${gapDesc}。请切换为「混合组卷（AI补齐缺口）」或先去题库健康检查补题。`,
        'BANK_INSUFFICIENT'
      );
      (err as HttpError & { preflight?: unknown }).preflight = preflight;
      throw err;
    }
  }

  const practicedSet = findUserPracticedQuestionIds(userId, courseId);
  const qKpMap = new Map<string, Array<{ kpId: string; importance: string }>>();
  for (const r of findConfirmedCourseKpLinks(courseId)) {
    const arr = qKpMap.get(r.question_id) || [];
    arr.push({ kpId: r.kp_id, importance: r.importance });
    qKpMap.set(r.question_id, arr);
  }

  const pickedItems: Array<{ questionId: string; maxScore: number }> = [];
  let reusedQuestionCount = 0;
  let generatedQuestionCount = 0;
  const usedIds = new Set<string>();
  const usedHashes = new Set<string>();
  const usedStems: string[] = [];
  const coveredKpCounts = new Map<string, number>();

  for (const sec of activeSections) {
    let needed = sec.count;

    if (sourceMode === 'hybrid' || sourceMode === 'bank_only') {
      const candidates = findVisibleCourseQuestionsByType(courseId, sec.type, userId);
      const eligible = candidates.filter((q) => {
        if (usedIds.has(q.id)) return false;
        if (Array.isArray(chapterIds) && chapterIds.length > 0 && q.chapter_id && !chapterIds.includes(q.chapter_id)) {
          return false;
        }
        return isQuestionAllowedInExamSlot(
          courseId,
          { id: q.id, chapterId: q.chapter_id, type: q.type, scopeStatus: q.scope_status },
          sec.type
        );
      });

      // Default shared assembly (`course_shared`) STRICTLY prioritizes shareable public questions first.
      // Private questions are never randomly mixed ahead of eligible public questions; they are only used
      // when `sharePolicy === 'private_only'` or as a last-resort fallback in `bank_only` when public bank is insufficient.
      const isPublicShareable = (q: (typeof eligible)[number]) =>
        !q.owner_user_id && String(q.visibility || 'public') === 'public';

      const pools: Array<typeof eligible> =
        sharePolicy === 'course_shared'
          ? sourceMode === 'bank_only'
            ? [eligible.filter(isPublicShareable), eligible.filter((q) => !isPublicShareable(q))]
            : [eligible.filter(isPublicShareable)]
          : [eligible];

      for (const pool of pools) {
        while (needed > 0 && pool.length > 0) {
          let bestIdx = -1;
          let bestScore = -1e9;

          for (let i = 0; i < pool.length; i++) {
            const c = pool[i];
            const h = computeStemHash(c.stem);
            if (usedHashes.has(h)) continue;

            let sc = Math.random() * 5;
            const qs = c.quality_status || 'unverified';
            if (qs === 'human_verified' || qs === 'corrected' || c.verified_status === 'human_verified') sc += 36;
            else if (qs === 'ai_reviewed' || c.verified_status === 'ai_consistent') sc += 20;
            else if (qs === 'disputed' || c.verified_status === 'ai_conflict') sc -= 40;
            if (c.source === 'extracted_past_exam') sc += 25;
            else if (c.source === 'textbook_bank') sc += 12;
            if (preferUnpracticed && !practicedSet.has(c.id)) sc += 24;

            const kps = qKpMap.get(c.id) || [];
            if (kps.length > 0) {
              const uncoveredHigh = kps.filter((k) => k.importance === 'high' && (coveredKpCounts.get(k.kpId) || 0) === 0).length;
              const minUse = Math.min(...kps.map((k) => coveredKpCounts.get(k.kpId) || 0));
              sc += uncoveredHigh * 18 - minUse * 8;
            }

            if (sc > bestScore) {
              bestScore = sc;
              bestIdx = i;
            }
          }

          if (bestIdx === -1) break;
          const chosen = pool.splice(bestIdx, 1)[0];
          const h = computeStemHash(chosen.stem);
          usedIds.add(chosen.id);
          usedHashes.add(h);
          pickedItems.push({ questionId: chosen.id, maxScore: sec.scorePerQuestion });
          reusedQuestionCount += 1;
          usedStems.push(chosen.stem.slice(0, 60));
          for (const k of qKpMap.get(chosen.id) || []) {
            coveredKpCounts.set(k.kpId, (coveredKpCounts.get(k.kpId) || 0) + 1);
          }
          needed -= 1;
        }
      }
    }

    if (needed > 0 && sourceMode !== 'bank_only') {
      const scopePrompt = buildScopePromptInstruction(courseId, sec.type);
      const generatedList = await generateSectionQuestions({
        courseId,
        ctx,
        section: sec,
        count: needed,
        existingStems: usedStems,
        difficultyDist: bp.difficultyDistribution,
        extraInstructions: [bp.extraInstructions, scopePrompt].filter(Boolean).join('\n'),
        userId,
        signal,
      });

      if (signal?.aborted) {
        const abortErr = new Error('任务已取消');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const now = nowIso();
      const codeVerStatus = ['code_reading', 'code_fill', 'programming'].includes(sec.type)
        ? 'pending_verify'
        : 'not_applicable';

      for (const q of generatedList.slice(0, needed)) {
        const opts = Array.isArray(q.options) ? q.options : sec.type === 'true_false' ? ['正确', '错误'] : [];
        const gate = runAiQuestionQualityGate({
          courseId,
          type: sec.type,
          stem: q.stem,
          options: opts,
          answer: String(q.answer),
          userId,
          targetShared: isSharedTarget,
        });
        if (gate.action === 'reject') continue;
        if (gate.action === 'reuse_existing' && gate.existingQuestionId && !usedIds.has(gate.existingQuestionId)) {
          usedIds.add(gate.existingQuestionId);
          pickedItems.push({ questionId: gate.existingQuestionId, maxScore: sec.scorePerQuestion });
          reusedQuestionCount += 1;
          continue;
        }

        const qId = uid();
        const diff = q.difficulty === 'easy' || q.difficulty === 'hard' ? q.difficulty : 'medium';
        insertGeneratedMockQuestion({
          id: qId,
          courseId,
          type: gate.normalizedType,
          difficulty: diff,
          stem: q.stem,
          options: opts,
          answer: String(q.answer),
          rubric: Array.isArray(q.rubric) ? q.rubric : [],
          explanation: q.explanation || '',
          knowledgePoints: Array.isArray(q.knowledgePoints) ? q.knowledgePoints : [],
          tags: ['AI模拟卷', sec.label],
          sourceBasis: q.sourceBasis || '依据考纲与课本AI补题',
          commonMistake: q.commonMistake || '',
          subQuestions: Array.isArray(q.subQuestions) ? q.subQuestions : [],
          referenceDiagramCode: normalizeMermaidReferenceCode(q.referenceDiagramCode),
          codeVerificationStatus: codeVerStatus,
          stemHash: gate.stemHash,
          normalizedFingerprint: gate.fingerprint,
          verifyNote: gate.similarityNote || undefined,
          scopeStatus: gate.scopeStatus,
          ownerUserId,
          creatorUserId: userId,
          visibility,
          generationScope,
          isSharedCandidate: isSharedTarget,
          generationModel,
          originExamId: examId,
          createdAt: now,
        });
        autoLinkQuestion(courseId, qId);
        usedIds.add(qId);
        pickedItems.push({ questionId: qId, maxScore: sec.scorePerQuestion });
        generatedQuestionCount += 1;
        usedStems.push(q.stem.slice(0, 60));
        usedHashes.add(gate.stemHash);
      }
    }
  }

  if (pickedItems.length === 0) {
    throw new HttpError(400, '当前考纲范围内没有可用题目，请先补充题库或选择「智能混合组卷」。', 'BAD_REQUEST');
  }

  const totalScore = Math.round(pickedItems.reduce((sum, item) => sum + item.maxScore, 0) * 2) / 2;
  if (!allowIncomplete && Math.abs(totalScore - blueprintTotalScore) > 0.01) {
    throw new HttpError(
      422,
      `生成试卷总分（${totalScore} 分）与蓝图总分（${blueprintTotalScore} 分）不一致，已中止生成以防不完整试卷。请检查题库缺口或重试 AI 补齐。`,
      'SCORE_MISMATCH'
    );
  }

  const now = nowIso();
  const safeTimingMode: 'timed' | 'untimed' = timingMode === 'untimed' ? 'untimed' : 'timed';
  const durationMins = bp.durationMinutes || 120;
  const expiresAt = safeTimingMode === 'timed' ? new Date(Date.now() + durationMins * 60_000).toISOString() : null;
  const examTitle = title?.trim() || `《${ctx.courseName}》期末全真模拟卷 (${getShanghaiDate()})`;
  const usageStats =
    generatedQuestionCount > 0 || sourceMode !== 'bank_only'
      ? sumMockGenerationUsageSince(userId, courseId, genStartedAtIso)
      : { tokens: 0, cost: null, currency: 'CNY' };

  insertExamWithItems({
    examId,
    userId,
    courseId,
    title: examTitle,
    mode: 'mock_exam',
    configJson: JSON.stringify({ sourceMode, sharePolicy, preferUnpracticed, timingMode: safeTimingMode, blueprint: bp }),
    durationMinutes: durationMins,
    totalScore,
    startedAt: now,
    timingMode: safeTimingMode,
    expiresAt,
    reusedQuestionCount,
    generatedQuestionCount,
    generationTokens: usageStats.tokens,
    generationCost: usageStats.cost,
    generationCurrency: usageStats.currency,
    items: pickedItems,
  });

  return {
    id: examId,
    title: examTitle,
    questionCount: pickedItems.length,
    totalScore,
    timingMode: safeTimingMode,
    expiresAt,
    sourceMode,
    sharePolicy,
    reusedQuestionCount,
    generatedQuestionCount,
    generationTokens: usageStats.tokens,
    generationCost: usageStats.cost,
    generationCurrency: usageStats.currency,
  };
}

// ===== SHARED MOCK EXAM PAPER LIBRARY =====

export function listCourseExamTemplatesForUser(
  user: AuthUser,
  courseId: string,
  options?: { includeQuestionItems?: boolean; kind?: 'all' | 'mock_only' | 'past_only' }
) {
  return listAllCourseTemplatesOptimizedForUser(user, courseId, options);
}

export interface ExamPublishPrivateItemInfo {
  examItemId: string;
  questionId: string;
  idx: number;
  type: string;
  typeLabel: string;
  stemPreview: string;
  shareStatus: string;
  approvedPublicQuestionId: string | null;
  canReplaceWithPublic: boolean;
}

export interface ExamPublishPreflight {
  examId: string;
  courseId: string;
  totalQuestionCount: number;
  publicQuestionCount: number;
  privateQuestionCount: number;
  approvedSharedCopyCount: number;
  pendingReviewCount: number;
  unauthorizedPrivateCount: number;
  canPublishDirectly: boolean;
  canReplaceAllWithPublic: boolean;
  privateQuestions: ExamPublishPrivateItemInfo[];
  impactSummary: string;
}

/**
 * Inspect every question in an exam before publishing it to the course Shared Paper Library.
 * Strictly checks public visibility & super-admin share approval — NEVER expands private question visibility automatically.
 */
export function getExamPublishPreflightForUser(user: AuthUser, examId: string): ExamPublishPreflight {
  const exam = assertExamOwned(examId, user.id);
  const courseId = String(exam.course_id);
  assertCourseAccess(user, courseId);

  const items = findExamItemsWithQuestions(examId);
  if (items.length === 0) {
    throw new HttpError(400, '空试卷无法发布到课程试卷库', 'BAD_REQUEST');
  }

  const usedQuestionIds = new Set(items.map((it) => String(it.question_id)));
  const usedStemHashes = new Set(items.map((it) => computeStemHash(String(it.stem || ''))));
  let publicQuestionCount = 0;
  let approvedSharedCopyCount = 0;
  let pendingReviewCount = 0;
  let unauthorizedPrivateCount = 0;

  const privateItemsRaw: Array<{
    examItemId: string;
    questionId: string;
    idx: number;
    type: string;
    typeLabel: string;
    stemPreview: string;
    shareStatus: string;
    approvedPublicQuestionId: string | null;
  }> = [];

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const qId = String(it.question_id);
    const isPublic = !it.owner_user_id && String(it.visibility || 'public') === 'public';
    const isDisabled = String(it.quality_status || 'unverified') === 'disabled';

    if (isPublic && !isDisabled) {
      publicQuestionCount += 1;
      continue;
    }

    const shareStatus = String(it.share_status || 'none');
    const approvedPublicId =
      shareStatus === 'approved' ? findApprovedPublicCopyForPrivateQuestion(qId, courseId) : null;

    if (approvedPublicId) {
      approvedSharedCopyCount += 1;
      usedQuestionIds.add(approvedPublicId);
    } else {
      unauthorizedPrivateCount += 1;
      if (shareStatus === 'pending') pendingReviewCount += 1;
    }

    const qType = String(it.type || 'single_choice');
    privateItemsRaw.push({
      examItemId: String(it.id),
      questionId: qId,
      idx: i,
      type: qType,
      typeLabel: QUESTION_TYPE_LABELS[qType] || qType,
      stemPreview: String(it.stem || '').replace(/\s+/g, ' ').slice(0, 80),
      shareStatus,
      approvedPublicQuestionId: approvedPublicId,
    });
  }

  const replacementPoolsByType = new Map<string, string[]>();
  const getPool = (qType: string) => {
    let pool = replacementPoolsByType.get(qType);
    if (!pool) {
      pool = findShareablePublicQuestionsByType(courseId, qType)
        .filter((cand) => !usedQuestionIds.has(cand.id) && !usedStemHashes.has(computeStemHash(cand.stem)))
        .map((cand) => cand.id);
      replacementPoolsByType.set(qType, pool);
    }
    return pool;
  };

  let canReplaceAllWithPublic = true;
  const privateQuestions: ExamPublishPrivateItemInfo[] = privateItemsRaw.map((p) => {
    if (p.approvedPublicQuestionId) {
      return { ...p, canReplaceWithPublic: true };
    }
    const pool = getPool(p.type);
    if (pool.length > 0) {
      pool.shift();
      return { ...p, canReplaceWithPublic: true };
    }
    canReplaceAllWithPublic = false;
    return { ...p, canReplaceWithPublic: false };
  });

  const canPublishDirectly = unauthorizedPrivateCount === 0;
  const impactSummary = canPublishDirectly
    ? approvedSharedCopyCount > 0
      ? `本卷共 ${items.length} 题，均具备公开共享资格（其中 ${approvedSharedCopyCount} 道私人题将复用超管已审核通过的干净公共副本），不会泄露个人作答、笔记或对话。`
      : `本卷共 ${items.length} 题，全部为公共可共享题目，可直接发布为课程共享模拟试卷模板（不含任何个人作答与隐私数据）。`
    : `本卷包含 ${unauthorizedPrivateCount} 道尚未公开的私人题目${
        pendingReviewCount > 0 ? `（其中 ${pendingReviewCount} 道正在等待超级管理员审核）` : ''
      }。为保护私人题库归属，发布试卷模板不会自动公开私人题目；您可以选择「使用同题型公共题替换后发布」或「明确授权并提交超级管理员审核通过后再发布」。`;

  return {
    examId,
    courseId,
    totalQuestionCount: items.length,
    publicQuestionCount,
    privateQuestionCount: privateQuestions.length,
    approvedSharedCopyCount,
    pendingReviewCount,
    unauthorizedPrivateCount,
    canPublishDirectly,
    canReplaceAllWithPublic,
    privateQuestions,
    impactSummary,
  };
}

export function publishExamAsTemplateForUser(
  user: AuthUser,
  examId: string,
  payload?: {
    title?: string;
    description?: string;
    difficultyLabel?: string;
    privateQuestionAction?: 'reject' | 'replace_with_public' | 'submit_for_review';
    authorizePrivateShare?: unknown;
  }
) {
  const exam = assertExamOwned(examId, user.id);
  const courseId = String(exam.course_id);
  assertCourseAccess(user, courseId);

  const items = findExamItemsWithQuestions(examId);
  if (items.length === 0) {
    throw new HttpError(400, '空试卷无法发布到课程试卷库', 'BAD_REQUEST');
  }

  const preflight = getExamPublishPreflightForUser(user, examId);
  const action = payload?.privateQuestionAction || 'reject';
  const now = nowIso();
  const replacedItems: Array<{ idx: number; fromQuestionId: string; toQuestionId: string; type: string }> = [];

  const resolvedPublicByIdx = new Map<
    number,
    {
      questionId: string;
      type: string;
      scopeStatus: string;
      qualityStatus: string;
      verifiedStatus: string;
      knowledgePointsJson: string;
    }
  >();

  if (!preflight.canPublishDirectly) {
    if (action === 'reject') {
      const err = new HttpError(
        409,
        `本试卷包含 ${preflight.unauthorizedPrivateCount} 道未授权公开的私人题目，禁止自动进入公共题库。请选择使用同题型公共题替换，或明确授权后提交超级管理员审核。`,
        'PRIVATE_QUESTIONS_IN_EXAM'
      );
      (err as HttpError & { preflight?: ExamPublishPreflight }).preflight = preflight;
      throw err;
    }

    if (action === 'replace_with_public') {
      if (!preflight.canReplaceAllWithPublic) {
        const err = new HttpError(
          422,
          '课程公共题库中缺少足够数量的同题型公共题目来替换全部私人题，请先补充公共题库或选择提交私人题审核。',
          'INSUFFICIENT_PUBLIC_REPLACEMENTS'
        );
        (err as HttpError & { preflight?: ExamPublishPreflight }).preflight = preflight;
        throw err;
      }

      const usedIds = new Set(items.map((it) => String(it.question_id)));
      const usedHashes = new Set(items.map((it) => computeStemHash(String(it.stem || ''))));
      const poolByType = new Map<string, ReturnType<typeof findShareablePublicQuestionsByType>>();

      for (const p of preflight.privateQuestions) {
        if (p.approvedPublicQuestionId) {
          usedIds.add(p.approvedPublicQuestionId);
          continue;
        }
        let pool = poolByType.get(p.type);
        if (!pool) {
          pool = findShareablePublicQuestionsByType(courseId, p.type).filter(
            (c) => !usedIds.has(c.id) && !usedHashes.has(computeStemHash(c.stem))
          );
          poolByType.set(p.type, pool);
        }
        const replacement = pool.shift();
        if (!replacement) {
          const err = new HttpError(
            422,
            `题型「${p.typeLabel}」暂无可用的公共替换题，已中止发布。`,
            'INSUFFICIENT_PUBLIC_REPLACEMENTS'
          );
          (err as HttpError & { preflight?: ExamPublishPreflight }).preflight = preflight;
          throw err;
        }
        usedIds.add(replacement.id);
        usedHashes.add(computeStemHash(replacement.stem));
        resolvedPublicByIdx.set(p.idx, {
          questionId: replacement.id,
          type: replacement.type,
          scopeStatus: replacement.scope_status,
          qualityStatus: replacement.quality_status,
          verifiedStatus: replacement.verified_status,
          knowledgePointsJson: replacement.knowledge_points_json,
        });
        replacedItems.push({
          idx: p.idx,
          fromQuestionId: p.questionId,
          toQuestionId: replacement.id,
          type: p.type,
        });
      }
    } else if (action === 'submit_for_review') {
      if (payload?.authorizePrivateShare !== true) {
        throw new HttpError(
          400,
          '提交私人题目进入公共题库审核前，必须明确授权确认（authorizePrivateShare 必须为布尔值 true）。',
          'AUTHORIZATION_REQUIRED'
        );
      }

      const submittedQuestionIds: string[] = [];
      const alreadyPendingQuestionIds: string[] = [];

      for (const p of preflight.privateQuestions) {
        if (p.approvedPublicQuestionId) continue;
        if (p.shareStatus === 'pending') {
          alreadyPendingQuestionIds.push(p.questionId);
        } else {
          requestShareQuestionForUser(user, p.questionId);
          submittedQuestionIds.push(p.questionId);
        }

        if (user.role === 'admin') {
          const approved = reviewShareQuestionByAdmin(user, p.questionId, 'approve', '超级管理员明确授权随共享模拟卷公开');
          if (approved.publicQuestionId) {
            const origItem = items[p.idx];
            resolvedPublicByIdx.set(p.idx, {
              questionId: approved.publicQuestionId,
              type: String(origItem.type || 'single_choice'),
              scopeStatus: String(origItem.scope_status || 'in_scope'),
              qualityStatus: String(origItem.quality_status || 'unverified'),
              verifiedStatus: String(origItem.verified_status || 'unverified'),
              knowledgePointsJson: String(origItem.knowledge_points_json || '[]'),
            });
          }
        }
      }

      if (user.role !== 'admin') {
        const pendingCount = submittedQuestionIds.length + alreadyPendingQuestionIds.length;
        return {
          ok: true,
          published: false,
          awaitingAdminReview: true,
          templateId: null,
          questionCount: items.length,
          totalScore: Number(exam.total_score || 100),
          submittedQuestionIds,
          alreadyPendingQuestionIds,
          pendingQuestionCount: pendingCount,
          message: `已将 ${pendingCount} 道私人题目提交至超级管理员审核队列。审核通过前相应私人题目保持私有，待审核通过后即可发布本共享模拟卷。`,
        };
      }
    } else {
      throw new HttpError(400, '无效的私人题目处理策略', 'BAD_REQUEST');
    }
  }

  const templateId = uid();
  const config = safeJsonParse<{ sourceMode?: string; blueprint?: ExamBlueprint }>(String(exam.config_json || '{}'), {});
  const sectionMap = new Map<string, { type: string; label: string; count: number; scorePerQuestion: number }>();
  const kpNames = new Set<string>();
  let inScopeCount = 0;
  let verifiedCount = 0;

  const templateItems: Array<{ questionId: string; idx: number; maxScore: number; sectionType: string; sectionLabel: string }> = [];

  runInTransaction(() => {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const override = resolvedPublicByIdx.get(i);
      const qId = String(it.question_id);
      const isPublic = !it.owner_user_id && String(it.visibility || 'public') === 'public';

      let finalPublicQId = override?.questionId || '';
      if (!finalPublicQId) {
        if (isPublic) {
          finalPublicQId = qId;
        } else {
          const approvedCopy =
            String(it.share_status || 'none') === 'approved'
              ? findApprovedPublicCopyForPrivateQuestion(qId, courseId)
              : null;
          if (!approvedCopy) {
            throw new HttpError(
              409,
              '检测到未授权或未审核通过的私人题目，已阻止发布共享试卷。',
              'PRIVATE_QUESTIONS_IN_EXAM'
            );
          }
          finalPublicQId = approvedCopy;
        }
      }

      if (!isQuestionPublicShareable(finalPublicQId, courseId)) {
        throw new HttpError(
          409,
          '发布校验失败：共享试卷模板仅允许引用已审核公开且未停用的公共题目。',
          'PRIVATE_QUESTIONS_IN_EXAM'
        );
      }

      const qType = override?.type || String(it.type || 'single_choice');
      const label = QUESTION_TYPE_LABELS[qType] || qType;
      const maxScore = Number(it.max_score || 5);
      templateItems.push({
        questionId: finalPublicQId,
        idx: i,
        maxScore,
        sectionType: qType,
        sectionLabel: label,
      });

      const secKey = `${qType}:${maxScore}`;
      const existingSec = sectionMap.get(secKey);
      if (existingSec) {
        existingSec.count += 1;
      } else {
        sectionMap.set(secKey, { type: qType, label, count: 1, scorePerQuestion: maxScore });
      }
      const effScope = override?.scopeStatus || String(it.scope_status || 'in_scope');
      if (effScope !== 'out_of_scope') inScopeCount += 1;
      const qs = override?.qualityStatus || String(it.quality_status || '');
      const vs = override?.verifiedStatus || String(it.verified_status || '');
      if (qs === 'human_verified' || qs === 'corrected' || vs === 'human_verified') {
        verifiedCount += 1;
      }
      const kpJson = override?.knowledgePointsJson || String(it.knowledge_points_json || '[]');
      for (const kp of safeJsonParse<string[]>(kpJson, [])) {
        if (kp) kpNames.add(kp);
      }
    }

    const templateTitle = (payload?.title || String(exam.title || '')).trim() || `共享模拟试卷 (${getShanghaiDate()})`;
    const allVerified = verifiedCount === items.length && items.length > 0;

    insertExamTemplateRow({
      id: templateId,
      courseId,
      title: templateTitle,
      description: String(payload?.description || '').trim(),
      questionItemsJson: JSON.stringify(templateItems),
      blueprintJson: JSON.stringify(config.blueprint || {}),
      durationMinutes: Number(exam.duration_minutes || 120),
      totalScore: Number(exam.total_score || 100),
      difficultyLabel: String(payload?.difficultyLabel || 'medium'),
      scopeCoverageJson: JSON.stringify({
        inScopeCount,
        verifiedCount,
        kpCount: kpNames.size,
        sectionSummary: Array.from(sectionMap.values()),
      }),
      sourceMode: String(config.sourceMode || 'hybrid'),
      verifiedStatus: user.role === 'admin' && allVerified ? 'human_verified' : 'unverified',
      creatorUserId: user.id,
      originExamId: examId,
      now,
    });
  });

  return {
    ok: true,
    published: true,
    awaitingAdminReview: false,
    templateId,
    questionCount: templateItems.length,
    totalScore: Number(exam.total_score || 100),
    replacedPrivateCount: replacedItems.length,
    replacedItems,
  };
}

export function startExamFromTemplateForUser(
  user: AuthUser,
  templateId: string,
  options?: { timingMode?: 'timed' | 'untimed'; allowPartial?: boolean }
) {
  const tpl = findExamTemplateById(templateId);
  if (!tpl || String(tpl.verified_status) === 'disabled') {
    throw new HttpError(404, '共享模拟试卷模板不存在或已停用', 'NOT_FOUND');
  }
  const courseId = String(tpl.course_id);
  assertCourseAccess(user, courseId);

  // Strictly preserve original question IDs, exact order, original numbering, sections & scores —
  // NEVER shuffle, replace, drop out-of-scope questions, or call AI to fill missing questions!
  const tplItems = parseTemplateQuestionEntries(tpl.question_items_json);
  if (tplItems.length === 0) {
    throw new HttpError(400, '该试卷模板无有效题目', 'BAD_REQUEST');
  }

  const availableItems: typeof tplItems = [];
  const missingSlotNumbers: string[] = [];
  for (let i = 0; i < tplItems.length; i++) {
    const it = tplItems[i];
    const qRow = findQuestionAvailabilityForTemplate(String(it.questionId));
    if (qRow && qRow.course_id === courseId && (qRow.owner_user_id || qRow.visibility === 'private')) {
      throw new HttpError(
        409,
        '该共享试卷模板包含非公开私人题目，已阻止开考以保护数据权限。',
        'TEMPLATE_QUESTION_UNAVAILABLE'
      );
    }
    if (!qRow || qRow.course_id !== courseId || qRow.quality_status === 'disabled' || !isQuestionPublicShareable(String(it.questionId), courseId)) {
      missingSlotNumbers.push(`第${it.rawNumber || i + 1}题`);
      continue;
    }
    availableItems.push(it);
  }

  if (availableItems.length === 0) {
    throw new HttpError(
      409,
      '该试卷模板中的所有题目均已缺失或停用，无法开考。',
      'TEMPLATE_QUESTION_UNAVAILABLE'
    );
  }

  if (missingSlotNumbers.length > 0 && !options?.allowPartial) {
    throw new HttpError(
      409,
      `原卷缺失 ${missingSlotNumbers.length} 道题（${missingSlotNumbers.slice(0, 8).join('、')}${
        missingSlotNumbers.length > 8 ? ' 等' : ''
      }），请确认以现有 ${availableItems.length}/${tplItems.length} 题开考（绝不会静默跳题或用 AI 补题）。`,
      'TEMPLATE_PARTIAL_MISSING_QUESTIONS'
    );
  }

  const auditRes = computePastPaperAudit(courseId, tpl);
  const allMissingNums = Array.from(new Set([...missingSlotNumbers, ...auditRes.audit.missingNumbers]));
  const isPartialPaper = auditRes.audit.isPartialPaper || missingSlotNumbers.length > 0;

  const examId = uid();
  const now = nowIso();
  const paperKind = classifyTemplatePaperKind(tpl);
  const isPastExam = paperKind === 'past_exam';
  const safeTimingMode: 'timed' | 'untimed' = options?.timingMode === 'untimed' ? 'untimed' : 'timed';
  const durationMins = Number(tpl.original_duration_minutes ?? tpl.duration_minutes ?? 120);
  const scoredItems = availableItems.map((it) => ({
    ...it,
    effectiveMaxScore: Number(it.maxScore || 0) > 0 ? Number(it.maxScore) : 5,
  }));
  const totalScore =
    Math.round(scoredItems.reduce((s, it) => s + it.effectiveMaxScore, 0) * 10) / 10 ||
    Number(tpl.total_score || 100);
  const expiresAt = safeTimingMode === 'timed' ? new Date(Date.now() + durationMins * 60_000).toISOString() : null;

  insertExamWithItems({
    examId,
    userId: user.id,
    courseId,
    title: `${String(tpl.title)}`,
    mode: 'mock_exam',
    configJson: JSON.stringify({
      sourceMode: isPastExam ? 'past_exam' : 'template',
      paperKind,
      isPastExam,
      templateId,
      examYear: String(tpl.exam_year || ''),
      semester: String(tpl.semester || ''),
      schoolName: String(tpl.school_name || ''),
      paperVariant: String(tpl.paper_variant || ''),
      isPartialPaper,
      originalTotalScore: auditRes.audit.originalTotalScore,
      missingQuestionCount: allMissingNums.length,
      missingQuestionNumbers: allMissingNums,
      timingMode: safeTimingMode,
      blueprint: safeJsonParse(String(tpl.blueprint_json || '{}'), {}),
      paperItemMeta: scoredItems.map((it) => ({
        questionId: it.questionId,
        rawNumber: it.rawNumber || '',
        sectionTitle: it.sectionTitle || '',
        scoreSource: it.scoreSource || 'estimated_by_type',
      })),
    }),
    durationMinutes: durationMins,
    totalScore,
    startedAt: now,
    timingMode: safeTimingMode,
    expiresAt,
    templateId,
    reusedQuestionCount: scoredItems.length,
    generatedQuestionCount: 0,
    generationTokens: 0,
    generationCost: null,
    generationCurrency: 'CNY',
    items: scoredItems.map((it) => ({ questionId: String(it.questionId), maxScore: it.effectiveMaxScore })),
  });
  incrementExamTemplateUsage(templateId);

  return {
    id: examId,
    templateId,
    title: String(tpl.title),
    isPastExam,
    paperKind,
    isPartialPaper,
    originalTotalScore: auditRes.audit.originalTotalScore,
    missingQuestionCount: allMissingNums.length,
    missingQuestionNumbers: allMissingNums,
    questionCount: scoredItems.length,
    totalScore,
    timingMode: safeTimingMode,
    expiresAt,
    reusedQuestionCount: scoredItems.length,
    generatedQuestionCount: 0,
    generationTokens: 0,
  };
}

export function updateExamTemplateStatusByManager(
  user: AuthUser,
  templateId: string,
  verifiedStatus: 'unverified' | 'ai_reviewed' | 'human_verified' | 'disputed' | 'disabled'
) {
  const tpl = findExamTemplateById(templateId);
  if (!tpl) throw new HttpError(404, '试卷模板不存在', 'NOT_FOUND');
  assertCourseManage(user, String(tpl.course_id));
  const now = nowIso();
  const nextReviewStatus =
    verifiedStatus === 'human_verified'
      ? 'human_verified'
      : verifiedStatus === 'ai_reviewed'
        ? 'ai_prereviewed'
        : 'pending_review';
  updateExamTemplateStatusRow(templateId, verifiedStatus, now, {
    reviewStatus: nextReviewStatus,
    reviewedBy: user.id,
  });
  recordPastPaperReviewLog({
    templateId,
    courseId: String(tpl.course_id),
    actorUserId: user.id,
    action: 'toggle_verified_status',
    prevReviewStatus: String(tpl.review_status || 'pending_review'),
    nextReviewStatus,
    note: `管理状态调整为 ${verifiedStatus}`,
  });
  invalidatePastPaperAuditCacheByTemplate(templateId);
  return { ok: true, templateId, verifiedStatus, reviewStatus: nextReviewStatus };
}

export function createWeaknessExamForUser(
  userId: string,
  courseId: string,
  params: { questionIds?: string[]; title?: string; mode?: 'weakness_drill' | 'retest_drill' }
) {
  const { questionIds, title, mode = 'weakness_drill' } = params;
  if (!Array.isArray(questionIds) || questionIds.length === 0) {
    throw new HttpError(400, '请选择至少一道错题', 'BAD_REQUEST');
  }

  const examId = uid();
  const totalScore = questionIds.length * 10;
  const durationMins = Math.max(20, questionIds.length * 5);
  const examTitle = title?.trim() || `错题攻坚复测卷 (${getShanghaiDate()})`;

  insertExamWithItems({
    examId,
    userId,
    courseId,
    title: examTitle,
    mode: mode === 'retest_drill' ? 'retest_drill' : 'weakness_drill',
    configJson: '{}',
    durationMinutes: durationMins,
    totalScore,
    startedAt: nowIso(),
    timingMode: 'untimed',
    expiresAt: null,
    items: questionIds.map((questionId) => ({ questionId, maxScore: 10 })),
  });

  return { id: examId, title: examTitle, questionCount: questionIds.length };
}

export function pauseExamForUser(userId: string, examId: string) {
  const exam = assertExamOwned(examId, userId);
  if (exam.status !== 'in_progress') {
    throw new HttpError(409, '试卷已交卷，无法暂停计时', 'EXAM_LOCKED');
  }
  if (!exam.paused_at) {
    updateExamPausedAt(examId, userId, nowIso());
  }
  const updated = findExamRowById(examId)!;
  return { ok: true, ...computeExamTimingState(updated) };
}

export function resumeExamForUser(userId: string, examId: string) {
  const exam = assertExamOwned(examId, userId);
  if (exam.status !== 'in_progress') {
    throw new HttpError(409, '试卷已交卷，无法恢复计时', 'EXAM_LOCKED');
  }
  if (exam.paused_at) {
    const pausedMs = Date.now() - new Date(String(exam.paused_at)).getTime();
    const addSec = Math.max(0, Math.floor(pausedMs / 1000));
    const nextPausedSec = Math.max(0, Number(exam.paused_seconds || 0)) + addSec;
    const startMs = new Date(String(exam.started_at)).getTime();
    const durationSec = Math.max(0, Number(exam.duration_minutes || 0)) * 60;
    const nextExpiresAt =
      String(exam.timing_mode || 'timed') === 'timed' && durationSec > 0
        ? new Date(startMs + (durationSec + nextPausedSec) * 1000).toISOString()
        : null;
    updateExamResumed(examId, userId, nextPausedSec, nextExpiresAt);
  }
  const updated = findExamRowById(examId)!;
  return { ok: true, ...computeExamTimingState(updated) };
}

export function saveExamDraftForUser(
  userId: string,
  examId: string,
  body: {
    items?: Array<{ id: string; userAnswer?: string; flagged?: boolean; userImageData?: string; userDiagramCode?: string }>;
    draftVersion?: number;
    clientUpdatedAt?: string;
  }
) {
  const exam = assertExamOwned(examId, userId);
  if (exam.status !== 'in_progress') {
    return {
      conflict: true as const,
      statusCode: 409,
      payload: {
        error: '试卷已提交或已批改，禁止覆盖已交卷答案',
        code: 'EXAM_ALREADY_SUBMITTED',
        status: exam.status,
      },
    };
  }
  if (!Array.isArray(body.items)) {
    throw new HttpError(400, '缺少答题数据', 'BAD_REQUEST');
  }

  const currentVersion = Number(exam.draft_version || 0);
  const currentUpdatedAt = String(exam.draft_updated_at || '');

  // When monotonic `draftVersion` is provided, rely strictly on server version (immune to client device clock skew!).
  // Only fall back to `clientUpdatedAt` comparison for legacy callers omitting `draftVersion`.
  if (typeof body.draftVersion === 'number') {
    if (body.draftVersion !== currentVersion) {
      return {
        conflict: true as const,
        statusCode: 409,
        payload: {
          error: '检测到更新的草稿版本，已忽略过期保存请求',
          code: 'STALE_DRAFT',
          draftVersion: currentVersion,
          draftUpdatedAt: currentUpdatedAt,
        },
      };
    }
  } else if (body.clientUpdatedAt && currentUpdatedAt && body.clientUpdatedAt < currentUpdatedAt) {
    return {
      conflict: true as const,
      statusCode: 409,
      payload: {
        error: '检测到更新的草稿时间戳，已忽略过期保存请求',
        code: 'STALE_DRAFT',
        draftVersion: currentVersion,
        draftUpdatedAt: currentUpdatedAt,
      },
    };
  }

  const nextVersion = currentVersion + 1;
  const savedAt = nowIso();

  persistExamDraftTransaction({
    examId,
    userId,
    nextVersion,
    savedAt,
    items: body.items,
  });

  const refreshed = findExamRowById(examId)!;
  return {
    conflict: false as const,
    payload: {
      ok: true,
      draftVersion: nextVersion,
      draftUpdatedAt: savedAt,
      ...computeExamTimingState(refreshed),
    },
  };
}

/**
 * Real AbortController-backed timeout wrapper:
 * - Passes an active `AbortSignal` all the way into `gradeSingleAnswer` / `chatCompletion` / HTTP `fetch`.
 * - On timeout, immediately aborts the underlying HTTP connection, stops retries, and releases AI concurrency slots.
 * - Even if a late response races with the timeout boundary, the timed-out call deterministically throws `TimeoutError`
 *   so the caller handles it cleanly (e.g. `pending_grade`) while any real upstream usage already returned stays truthfully logged.
 */
async function runWithTimeoutAbort<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fn(new AbortController().signal);
  }

  const ac = new AbortController();
  let timedOut = false;
  let timeoutError: Error | null = null;
  const timer = setTimeout(() => {
    timedOut = true;
    const err = new Error(timeoutMessage);
    err.name = 'TimeoutError';
    timeoutError = err;
    ac.abort(err);
  }, timeoutMs);

  try {
    const result = await fn(ac.signal);
    if (timedOut) {
      throw timeoutError!;
    }
    return result;
  } catch (err) {
    if (timedOut) {
      throw timeoutError!;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Idempotent grading pipeline for an already-locked `submitted` exam.
 * - Skips any item already `graded`, `manual_graded`, or (during recovery) `pending_grade`.
 * - Refreshes durable heartbeat in SQLite before and after every item so crashes/restarts are detectable.
 * - Uses `runWithAiContext({ userId })` so background recovery bills & isolates strictly under the exam owner.
 */
async function runExamGradingPipeline(params: {
  userId: string;
  examId: string;
  examRow: Record<string, unknown>;
  submittedAt: string;
  isRecovery?: boolean;
  itemTimeoutMs?: number;
  summaryTimeoutMs?: number;
}) {
  const { userId, examId, examRow, submittedAt, isRecovery = false } = params;
  const itemTimeoutMs = params.itemTimeoutMs ?? GRADING_ITEM_TIMEOUT_MS;
  const summaryTimeoutMs = params.summaryTimeoutMs ?? itemTimeoutMs;

  return runWithAiContext({ userId }, async () => {
    const courseName = findCourseName(String(examRow.course_id));
    const rows = findExamItemsForGrading(examId);
    const summaryLines: string[] = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const existingStatus = String(r.grading_status || 'not_graded');
      const q: SerializedQuestion = serializeQuestion(r);
      const maxScore = Math.max(0.5, Number(r.max_score) || 5);

      // NEVER re-grade or re-bill already graded or manually graded items!
      if (existingStatus === 'manual_graded' || existingStatus === 'graded') {
        summaryLines.push(
          `第${i + 1}题 [${QUESTION_TYPE_LABELS[q.type] || q.type}] 得分 ${Number(r.earned_score ?? 0)}/${maxScore} | 知识点: ${q.knowledgePoints.join('、') || '综合'} | 结果: ${r.is_correct ? '通过' : '失分'}`
        );
        continue;
      }
      // During automatic crash recovery, do not silently re-bill items already escalated to pending_grade
      if (isRecovery && existingStatus === 'pending_grade') {
        summaryLines.push(`第${i + 1}题 [${QUESTION_TYPE_LABELS[q.type] || q.type}] 状态：待批改（暂不计分）`);
        continue;
      }

      touchExamGradingHeartbeat(examId, userId, nowIso());

      const userAnswer = String(r.user_answer || '');
      const userImageData = String(r.user_image_data || '');
      const userDiagramCode = String(r.user_diagram_code || '');

      let subAnswers: Record<string, string> | undefined;
      if (q.type === 'material_analysis' && q.subQuestions.length > 0) {
        const parsed = parseStoredSubAnswers(userAnswer, q.subQuestions);
        if (parsed.structured) subAnswers = parsed.structured;
      }

      let graded;
      try {
        graded = await runWithTimeoutAbort(
          (signal) =>
            gradeSingleAnswer({
              question: q,
              userAnswer,
              maxScore,
              courseName,
              userImageData,
              userDiagramCode,
              subAnswers,
              signal,
              timeoutMs: itemTimeoutMs,
              examId,
              examItemId: String(r.item_id),
            }),
          itemTimeoutMs,
          `单题 AI 阅卷超时（>${Math.max(1, Math.round(itemTimeoutMs / 1000))}s），已取消底层请求并转为待批改`
        );
      } catch (gradeErr) {
        graded = makePendingOutcome({
          maxScore,
          category: 'network_or_api_error',
          error: (gradeErr as Error).message,
          fallbackReview: q.explanation,
        });
      }

      runInTransaction(() => {
        updateExamItemGradeRow({
          itemId: String(r.item_id),
          isCorrect: graded.isCorrect,
          earnedScore: graded.earnedScore,
          gradingStatus: graded.gradingStatus,
          gradingError: graded.gradingError || '',
          aiFeedbackMarkdown: graded.aiFeedbackMarkdown,
          rubricBreakdownJson: JSON.stringify(graded.rubricBreakdown),
          subScoresJson: JSON.stringify(graded.subScores || []),
          knowledgeReviewMarkdown: graded.knowledgeReviewMarkdown,
        });

        recordQuestionAttempt({
          userId,
          courseId: String(examRow.course_id),
          questionId: q.id,
          examId,
          examItemId: String(r.item_id),
          sourceMode: String(examRow.mode || 'mock_exam'),
          earnedScore: graded.earnedScore,
          maxScore,
          isCorrect: graded.isCorrect,
          difficulty: q.difficulty,
          gradingStatus: graded.gradingStatus,
          attemptedAt: submittedAt,
        });
      });

      touchExamGradingHeartbeat(examId, userId, nowIso());

      summaryLines.push(
        graded.gradingStatus === 'pending_grade'
          ? `第${i + 1}题 [${QUESTION_TYPE_LABELS[q.type] || q.type}] 状态：待批改（暂不计分）`
          : `第${i + 1}题 [${QUESTION_TYPE_LABELS[q.type] || q.type}] 得分 ${graded.earnedScore}/${maxScore} | 知识点: ${q.knowledgePoints.join('、') || '综合'} | 结果: ${graded.isCorrect ? '通过' : '失分'}`
      );
    }

    const { earnedScore, pendingCount, status } = recomputeExamSummaryScore(examId);
    const totalScore = Number(examRow.total_score) || 100;
    const existingSummary = String(examRow.ai_summary_markdown || '').trim();

    let aiSummary =
      existingSummary ||
      (pendingCount > 0
        ? `当前已批改得分 **${earnedScore} / ${totalScore}**，另有 **${pendingCount} 道主观题处于「待批改」状态**（未按 0 分计算）。完成重新批改或人工自评后将自动汇总最终成绩。`
        : `本次考试总分 **${earnedScore} / ${totalScore}**（得分率 **${Math.round((earnedScore / Math.max(1, totalScore)) * 100)}%**）。`);

    if (pendingCount === 0 && !existingSummary) {
      const courseRow = getCourseRowById(String(examRow.course_id));
      const effConfig = courseRow ? getEffectiveCourseConfigForUser(userId, courseRow) : null;
      const effectiveExamDate = getEffectiveExamDateForUser(userId, String(examRow.course_id));
      const daysLeft = computeDaysUntilShanghai(effectiveExamDate);
      const personalGoalLine = effConfig
        ? `个人考试日期：${effectiveExamDate || '未设置'}${daysLeft !== null ? `（距考试 ${daysLeft} 天）` : ''} ｜ 个人目标分：${effConfig.targetScore} 分`
        : '';
      try {
        aiSummary = await runWithTimeoutAbort(
          (signal) =>
            chatCompletion(
              [
                { role: 'system', content: STEM_SYSTEM_PROMPT },
                {
                  role: 'user',
                  content: `学生刚完成《${courseName}》模拟卷《${examRow.title}》，得分 **${earnedScore} / ${totalScore}**。
${personalGoalLine}
各题得分情况如下：
${summaryLines.join('\n')}

请用简洁有力的 Markdown 写一份**考后诊断与提分处方**（300~500字），包含：
1. 总体水平定位（对照个人目标分）与各题型表现亮点/短板；
2. 失分最集中的 Top 3 薄弱知识点；
3. 结合个人剩余备考天数，给出接下来最有性价比的复习行动建议。`,
                },
              ],
              {
                maxTokens: 1200,
                temperature: 0.4,
                signal,
                timeoutMs: summaryTimeoutMs,
                usageContext: { userId, feature: 'exam_grade', courseId: String(examRow.course_id) },
              }
            ),
          summaryTimeoutMs,
          `整卷 AI 诊断总结超时（>${Math.max(1, Math.round(summaryTimeoutMs / 1000))}s），已取消请求并使用确定性总结`
        );
      } catch {
        // keep deterministic fallback
      }
    }

    updateExamFinalSummary({
      examId,
      earnedScore,
      status,
      aiSummaryMarkdown: aiSummary,
      submittedAt,
      gradingJobStatus: pendingCount > 0 ? 'needs_manual_review' : 'completed',
      gradingLastError: pendingCount > 0 ? `有 ${pendingCount} 道题暂未完成 AI 批改，支持重试或人工自评` : '',
      heartbeatAt: nowIso(),
    });

    return { earnedScore, totalScore, pendingCount, status };
  });
}

export async function submitExamForUser(
  userId: string,
  examId: string,
  incomingItems?: Array<{ id: string; userAnswer?: string; flagged?: boolean; userImageData?: string; userDiagramCode?: string }>,
  options?: { draftVersion?: number; itemTimeoutMs?: number; summaryTimeoutMs?: number }
) {
  let acquired = false;
  try {
    const exam = assertExamOwned(examId, userId);

    if (exam.status === 'graded' || exam.status === 'partially_graded') {
      const pendingCount = countPendingExamItems(examId);
      return {
        ok: true,
        idempotent: true,
        examId,
        earnedScore: Number(exam.earned_score ?? 0),
        totalScore: Number(exam.total_score || 100),
        pendingCount,
        status: String(exam.status),
      };
    }

    if (inFlightExamSubmits.has(examId)) {
      throw new HttpError(409, '该试卷正在交卷阅卷中，请勿重复提交', 'SUBMIT_IN_PROGRESS');
    }

    if (
      options?.draftVersion !== undefined &&
      (!Number.isInteger(options.draftVersion) || options.draftVersion < 0)
    ) {
      throw new HttpError(400, 'draftVersion 必须是非负整数', 'BAD_REQUEST');
    }

    inFlightExamSubmits.add(examId);
    acquired = true;

    const submittedAt = String(exam.submitted_at || nowIso());
    const lockRes = lockExamSubmittedTransaction({
      examId,
      userId,
      submittedAt,
      expectedDraftVersion: options?.draftVersion,
      incomingItems,
    });

    if (lockRes.outcome === 'not_found') {
      throw new HttpError(404, '试卷不存在或无权访问', 'NOT_FOUND');
    }

    if (lockRes.outcome === 'already_finished') {
      const pendingCount = countPendingExamItems(examId);
      return {
        ok: true,
        idempotent: true,
        examId,
        earnedScore: Number(lockRes.row.earned_score ?? 0),
        totalScore: Number(lockRes.row.total_score || 100),
        pendingCount,
        status: String(lockRes.row.status),
      };
    }

    if (lockRes.outcome === 'version_required') {
      const err = new HttpError(
        409,
        '提交完整答卷时必须携带有效的草稿版本号 (draftVersion)，请先重新同步最新草稿后再交卷',
        'DRAFT_VERSION_REQUIRED'
      ) as HttpError & { conflictPayload?: Record<string, unknown> };
      err.conflictPayload = {
        error: err.message,
        code: 'DRAFT_VERSION_REQUIRED',
        resyncRequired: true,
        draftVersion: lockRes.currentVersion,
        draftUpdatedAt: lockRes.currentUpdatedAt,
      };
      throw err;
    }

    if (lockRes.outcome === 'stale_draft') {
      const err = new HttpError(
        409,
        '检测到另一设备已更新本试卷草稿，已阻止旧版本交卷覆盖最新作答，请先同步草稿后再交卷',
        'STALE_DRAFT'
      ) as HttpError & { conflictPayload?: Record<string, unknown> };
      err.conflictPayload = {
        error: err.message,
        code: 'STALE_DRAFT',
        draftVersion: lockRes.currentVersion,
        draftUpdatedAt: lockRes.currentUpdatedAt,
      };
      throw err;
    }

    const activeRow = lockRes.row;
    const summary = await runExamGradingPipeline({
      userId,
      examId,
      examRow: activeRow,
      submittedAt,
      isRecovery: lockRes.outcome === 'already_submitted',
      itemTimeoutMs: options?.itemTimeoutMs,
      summaryTimeoutMs: options?.summaryTimeoutMs,
    });

    return { ok: true, idempotent: false, examId, ...summary };
  } catch (err) {
    if (acquired && !(err instanceof HttpError)) {
      recordExamGradingFailure(examId, userId, (err as Error)?.message || '阅卷任务异常中断');
    }
    throw err;
  } finally {
    if (acquired) inFlightExamSubmits.delete(examId);
  }
}

export interface RecoverExamGradingSummary {
  scanned: number;
  recovered: number;
  escalatedToManual: number;
  failed: number;
  examIds: string[];
}

/**
 * Durable crash/restart recovery for exams left in `status = 'submitted'`.
 * - Runs on server startup (picking up all `submitted` exams from before restart) and periodically for stale heartbeats.
 * - Enforces `maxRetries`: exhausted jobs cleanly escalate remaining `not_graded` items to `pending_grade` (never 0 score).
 * - Skips all already `graded` / `manual_graded` items so AI calls, usage logs, and mastery stats are NEVER duplicated.
 */
export async function recoverInterruptedExamGradingJobs(options?: {
  forceOnStartup?: boolean;
  staleTimeoutMs?: number;
  maxRetries?: number;
  itemTimeoutMs?: number;
  summaryTimeoutMs?: number;
}): Promise<RecoverExamGradingSummary> {
  const staleTimeoutMs = options?.staleTimeoutMs ?? GRADING_STALE_TIMEOUT_MS;
  const maxRetries = options?.maxRetries ?? MAX_GRADING_RECOVERY_RETRIES;
  const staleBeforeIso = new Date(Date.now() - staleTimeoutMs).toISOString();

  const candidates = findInterruptedSubmittedExams({
    forceOnStartup: options?.forceOnStartup,
    staleBeforeIso,
  });

  const summary: RecoverExamGradingSummary = {
    scanned: candidates.length,
    recovered: 0,
    escalatedToManual: 0,
    failed: 0,
    examIds: [],
  };

  for (const cand of candidates) {
    if (inFlightExamSubmits.has(cand.id)) continue;

    const claim = claimExamGradingRecoveryTransaction({
      examId: cand.id,
      userId: cand.user_id,
      maxRetries,
      now: nowIso(),
    });

    if (claim.action === 'skip') continue;

    if (claim.action === 'escalate_manual') {
      const { earnedScore, pendingCount, status } = recomputeExamSummaryScore(cand.id);
      const examRow = findExamRowById(cand.id);
      const totalScore = Number(examRow?.total_score || 100);
      const msg =
        pendingCount > 0
          ? `阅卷任务在达到最大自动恢复次数（${maxRetries} 次）后仍未全部完成，当前已批改得分 **${earnedScore} / ${totalScore}**，剩余 **${pendingCount} 道题**已转为「待批改」状态（未计 0 分），可点击重试 AI 批改或人工自评。`
          : `本次考试总分 **${earnedScore} / ${totalScore}**。`;
      updateExamFinalSummary({
        examId: cand.id,
        earnedScore,
        status,
        aiSummaryMarkdown: String(examRow?.ai_summary_markdown || '').trim() || msg,
        submittedAt: String(cand.submitted_at || nowIso()),
        gradingJobStatus: 'needs_manual_review',
        gradingLastError: `自动恢复已达上限（${maxRetries} 次），剩余 ${pendingCount} 题已转为待批改供人工处理`,
        heartbeatAt: nowIso(),
      });
      summary.escalatedToManual += 1;
      summary.examIds.push(cand.id);
      continue;
    }

    inFlightExamSubmits.add(cand.id);
    try {
      const examRow = findExamRowById(cand.id);
      if (!examRow) continue;
      await runExamGradingPipeline({
        userId: cand.user_id,
        examId: cand.id,
        examRow,
        submittedAt: String(cand.submitted_at || nowIso()),
        isRecovery: true,
        itemTimeoutMs: options?.itemTimeoutMs,
        summaryTimeoutMs: options?.summaryTimeoutMs,
      });
      summary.recovered += 1;
      summary.examIds.push(cand.id);
    } catch (err) {
      summary.failed += 1;
      recordExamGradingFailure(cand.id, cand.user_id, (err as Error)?.message || '恢复阅卷失败');
    } finally {
      inFlightExamSubmits.delete(cand.id);
    }
  }

  return summary;
}

export function startExamGradingRecoveryScheduler(): void {
  void recoverInterruptedExamGradingJobs({ forceOnStartup: true })
    .then((res) => {
      if (res.recovered > 0 || res.escalatedToManual > 0) {
        console.log(
          `[ExamRecovery] Startup sweep complete: recovered=${res.recovered}, escalated=${res.escalatedToManual}, failed=${res.failed}`
        );
      }
    })
    .catch((err) => {
      console.error('[ExamRecovery] Startup sweep failed:', (err as Error).message);
    });

  if (recoverySweepTimer) return;
  recoverySweepTimer = setInterval(() => {
    void recoverInterruptedExamGradingJobs({ forceOnStartup: false }).catch(() => {});
  }, 60_000);
  recoverySweepTimer.unref?.();
}

export async function regradeExamPendingItemsForUser(
  userId: string,
  examId: string,
  itemId?: string,
  options?: { itemTimeoutMs?: number }
) {
  const exam = assertExamOwned(examId, userId);
  const courseName = findCourseName(String(exam.course_id));
  const rows = findExamItemsForGrading(examId, itemId ? { itemId } : { onlyPending: true });
  const itemTimeoutMs = options?.itemTimeoutMs ?? GRADING_ITEM_TIMEOUT_MS;

  let regraded = 0;
  let stillPending = 0;
  const submittedAt = String(exam.submitted_at || nowIso());

  return runWithAiContext({ userId }, async () => {
    for (const r of rows) {
      const q = serializeQuestion(r);
      const maxScore = Math.max(0.5, Number(r.max_score) || 5);
      const userAnswer = String(r.user_answer || '');
      let subAnswers: Record<string, string> | undefined;
      if (q.type === 'material_analysis' && q.subQuestions.length > 0) {
        const parsed = parseStoredSubAnswers(userAnswer, q.subQuestions);
        if (parsed.structured) subAnswers = parsed.structured;
      }

      try {
        const graded = await runWithTimeoutAbort(
          (signal) =>
            gradeSingleAnswer({
              question: q,
              userAnswer,
              maxScore,
              courseName,
              userImageData: String(r.user_image_data || ''),
              userDiagramCode: String(r.user_diagram_code || ''),
              subAnswers,
              signal,
              timeoutMs: itemTimeoutMs,
              examId,
              examItemId: String(r.item_id),
            }),
          itemTimeoutMs,
          `重试 AI 批改超时（>${Math.max(1, Math.round(itemTimeoutMs / 1000))}s），已取消底层请求并保持待批改状态`
        );

        runInTransaction(() => {
          updateExamItemGradeRow({
            itemId: String(r.item_id),
            isCorrect: graded.isCorrect,
            earnedScore: graded.earnedScore,
            gradingStatus: graded.gradingStatus,
            gradingError: graded.gradingError || '',
            aiFeedbackMarkdown: graded.aiFeedbackMarkdown,
            rubricBreakdownJson: JSON.stringify(graded.rubricBreakdown),
            subScoresJson: JSON.stringify(graded.subScores || []),
            knowledgeReviewMarkdown: graded.knowledgeReviewMarkdown,
          });

          recordQuestionAttempt({
            userId,
            courseId: String(exam.course_id),
            questionId: q.id,
            examId,
            examItemId: String(r.item_id),
            sourceMode: String(exam.mode || 'mock_exam'),
            earnedScore: graded.earnedScore,
            maxScore,
            isCorrect: graded.isCorrect,
            difficulty: q.difficulty,
            gradingStatus: graded.gradingStatus,
            attemptedAt: submittedAt,
          });
        });

        if (graded.gradingStatus === 'pending_grade') stillPending += 1;
        else regraded += 1;
      } catch (err) {
        stillPending += 1;
        updateExamItemGradingError(String(r.item_id), (err as Error).message);
      }
    }

    const summary = recomputeExamSummaryScore(examId);
    return { ok: true, regraded, stillPending, ...summary };
  });
}

export function manualGradeExamItemForUser(
  userId: string,
  examId: string,
  itemId: string,
  earnedScore: number | undefined,
  comment = ''
) {
  const itemRow = findExamItemQuestionRef(examId, itemId);
  if (!itemRow) {
    throw new HttpError(404, '试卷题目不存在', 'NOT_FOUND');
  }

  const outcome = applyManualGrade({
    userId,
    questionId: itemRow.question_id,
    examItemId: itemId,
    earnedScore,
    comment,
  });

  return {
    ok: true,
    earnedScore: outcome.earnedScore,
    maxScore: outcome.maxScore,
    isCorrect: outcome.isCorrect,
    aiFeedbackMarkdown: outcome.aiFeedbackMarkdown,
    examSummary: outcome.examSummary,
  };
}

export function exportExamMarkdownForUser(userId: string, examId: string, includeAnswers: boolean): string {
  const exam = assertExamOwned(examId, userId);
  const items = findExamExportItems(examId);
  const mediaMap = getQuestionMediaMap(
    items.map((it) => String(it.question_id)),
    includeAnswers
  );

  const lines: string[] = [
    `# ${exam.title}`,
    `> 考试时长：${exam.duration_minutes} 分钟 ｜ 试卷总分：${exam.total_score} 分 ｜ 共 ${items.length} 题`,
    '',
  ];

  items.forEach((it, idx) => {
    const typeLabel = QUESTION_TYPE_LABELS[String(it.type)] || String(it.type);
    const opts = safeJsonParse<string[]>(String(it.options_json || '[]'), []);
    const subs = safeJsonParse<Array<{ prompt: string; score: number }>>(String(it.sub_questions_json || '[]'), []);
    const qMedia = mediaMap.get(String(it.question_id)) || [];
    const stemMedia = qMedia.filter((m) => m.role === 'stem' || m.role === 'sub_question' || m.role === 'shared_material');
    const optionMedia = qMedia.filter((m) => m.role === 'option');
    const answerMedia = includeAnswers ? qMedia.filter((m) => m.role === 'reference_answer') : [];
    const explMedia = includeAnswers ? qMedia.filter((m) => m.role === 'explanation') : [];
    const tables = normalizeStructuredTables(safeJsonParse(String(it.structured_tables_json || '[]'), []));

    lines.push(`### ${idx + 1}. 【${typeLabel}】（${it.max_score} 分）`);
    lines.push('');
    lines.push(String(it.stem));
    if (tables.length > 0) {
      lines.push('');
      lines.push(formatStructuredTablesForAiPrompt(tables, { includeAnswers }));
    }
    if (stemMedia.length > 0) {
      lines.push('');
      stemMedia.forEach((m, mi) => {
        const cap = m.caption || `题干配图 ${mi + 1}`;
        lines.push(`![${cap}](${m.url})`);
      });
    }
    if (opts.length > 0) {
      lines.push('');
      opts.forEach((o, oi) => {
        lines.push(`- ${o}`);
        const letter = o.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + oi);
        optionMedia
          .filter((m) => (m.optionKey || '').toUpperCase() === letter)
          .forEach((m) => lines.push(`  ![选项${letter}配图：${m.caption || ''}](${m.url})`));
      });
    }
    if (subs.length > 0) {
      lines.push('');
      subs.forEach((s, si) => lines.push(`(${si + 1}) ${s.prompt}（${s.score} 分）`));
    }
    if (includeAnswers) {
      lines.push('');
      lines.push(`**【标准答案】** ${it.answer}`);
      if (answerMedia.length > 0) {
        lines.push('');
        answerMedia.forEach((m, mi) => {
          lines.push(`![参考答案图 ${mi + 1}${m.caption ? `：${m.caption}` : ''}](${m.url})`);
        });
      }
      if (it.explanation) {
        lines.push('');
        lines.push(`**【解析】** ${it.explanation}`);
      }
      if (explMedia.length > 0) {
        lines.push('');
        explMedia.forEach((m, mi) => {
          lines.push(`![解析配图 ${mi + 1}${m.caption ? `：${m.caption}` : ''}](${m.url})`);
        });
      }
    }
    lines.push('\n---\n');
  });

  return lines.join('\n');
}

export function deleteExamForUser(userId: string, examId: string): void {
  assertExamOwned(examId, userId);
  const deleted = deleteUserExamAndSync(userId, examId);
  if (!deleted) {
    throw new HttpError(404, '试卷不存在或无权删除', 'NOT_FOUND');
  }
}
