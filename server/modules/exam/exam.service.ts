import type { AuthUser } from '../../../shared/contracts/index.ts';
import {
  DEFAULT_BLUEPRINT,
  nowIso,
  runInTransaction,
  safeJsonParse,
  uid,
  type BlueprintSection,
  type ExamBlueprint,
} from '../../db.ts';
import { computeStemHash } from '../../services/bankHealth.ts';
import { buildCourseContext } from '../../services/courseContext.ts';
import {
  applyManualGrade,
  makePendingOutcome,
  parseStoredSubAnswers,
  recomputeExamSummaryScore,
} from '../../services/grading.ts';
import { autoLinkQuestion } from '../../services/kpMatcher.ts';
import { chatCompletion, chatJSON, QUESTION_TYPE_LABELS, STEM_SYSTEM_PROMPT } from '../../services/llm.ts';
import { deleteUserExamAndSync, recordQuestionAttempt } from '../../services/mastery.ts';
import { assertExamOwned, HttpError } from '../../services/permissions.ts';
import { buildScopePromptInstruction, isQuestionAllowedInExamSlot } from '../../services/scopeEngine.ts';
import { getShanghaiDate } from '../../services/time.ts';
import { gradeSingleAnswer, serializeQuestion, type SerializedQuestion } from '../question/index.ts';
import {
  countPendingExamItems,
  findConfirmedCourseKpLinks,
  findCourseName,
  findExamExportItems,
  findExamItemQuestionRef,
  findExamItemsForGrading,
  findExamItemsWithQuestions,
  findExamRowById,
  findUserPracticedQuestionIds,
  findVisibleCourseQuestionsByType,
  findVisibleCourseQuestionsForPreflight,
  insertExamWithItems,
  insertGeneratedMockQuestion,
  listCourseExamRows,
  lockExamSubmittedTransaction,
  persistExamDraftTransaction,
  updateExamFinalSummary,
  updateExamItemGradeRow,
  updateExamItemGradingError,
  updateExamPausedAt,
  updateExamResumed,
} from './exam.repository.ts';
import { computeExamTimingState } from './exam.timing.ts';

const inFlightExamSubmits = new Set<string>();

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

  return {
    id: exam.id,
    courseId: exam.course_id,
    title: exam.title,
    mode: exam.mode,
    config: safeJsonParse(String(exam.config_json || '{}'), {}),
    durationMinutes: exam.duration_minutes,
    totalScore: exam.total_score,
    earnedScore: exam.earned_score,
    status: exam.status,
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
    pendingGradeCount: items.filter((i) => i.grading_status === 'pending_grade').length,
    items: items.map((row) => ({
      id: row.id,
      examId: row.exam_id,
      questionId: row.question_id,
      idx: row.idx,
      maxScore: row.max_score,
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
        referenceDiagramCode: showAnswers ? row.reference_diagram_code || '' : '',
        codeVerificationStatus: row.code_verification_status || 'not_applicable',
        commonMistake: showAnswers ? row.common_mistake || '' : '',
        sourceBasis: row.source_basis || '',
      },
    })),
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
  chapterIds?: string[];
  customBlueprint?: ExamBlueprint;
  preferUnpracticed?: boolean;
  allowIncomplete?: boolean;
  timingMode?: 'timed' | 'untimed';
  signal?: AbortSignal;
}

export async function createMockExamForUser(user: AuthUser, input: CreateMockExamInput) {
  const userId = user.id;
  const ownerUserId = user.role === 'admin' ? null : user.id;
  const {
    courseId,
    title,
    sourceMode = 'hybrid',
    chapterIds = [],
    customBlueprint,
    preferUnpracticed = true,
    allowIncomplete = false,
    timingMode = 'timed',
    signal,
  } = input;

  const ctx = buildCourseContext(courseId, {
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

      while (needed > 0 && eligible.length > 0) {
        let bestIdx = -1;
        let bestScore = -1e9;

        for (let i = 0; i < eligible.length; i++) {
          const c = eligible[i];
          const h = computeStemHash(c.stem);
          if (usedHashes.has(h)) continue;

          let sc = Math.random() * 6;
          if (c.verified_status === 'human_verified') sc += 30;
          else if (c.verified_status === 'ai_consistent') sc += 15;
          if (c.source === 'extracted_past_exam') sc += 25;
          else if (c.source === 'textbook_bank') sc += 12;
          if (preferUnpracticed && !practicedSet.has(c.id)) sc += 22;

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
        const chosen = eligible.splice(bestIdx, 1)[0];
        const h = computeStemHash(chosen.stem);
        usedIds.add(chosen.id);
        usedHashes.add(h);
        pickedItems.push({ questionId: chosen.id, maxScore: sec.scorePerQuestion });
        usedStems.push(chosen.stem.slice(0, 60));
        for (const k of qKpMap.get(chosen.id) || []) {
          coveredKpCounts.set(k.kpId, (coveredKpCounts.get(k.kpId) || 0) + 1);
        }
        needed -= 1;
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
        const qId = uid();
        const diff = q.difficulty === 'easy' || q.difficulty === 'hard' ? q.difficulty : 'medium';
        const opts = Array.isArray(q.options) ? q.options : sec.type === 'true_false' ? ['正确', '错误'] : [];
        const h = computeStemHash(q.stem);
        insertGeneratedMockQuestion({
          id: qId,
          courseId,
          type: sec.type,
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
          referenceDiagramCode: q.referenceDiagramCode || '',
          codeVerificationStatus: codeVerStatus,
          stemHash: h,
          ownerUserId,
          createdAt: now,
        });
        autoLinkQuestion(courseId, qId);
        pickedItems.push({ questionId: qId, maxScore: sec.scorePerQuestion });
        usedStems.push(q.stem.slice(0, 60));
        usedHashes.add(h);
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

  const examId = uid();
  const now = nowIso();
  const safeTimingMode: 'timed' | 'untimed' = timingMode === 'untimed' ? 'untimed' : 'timed';
  const durationMins = bp.durationMinutes || 120;
  const expiresAt = safeTimingMode === 'timed' ? new Date(Date.now() + durationMins * 60_000).toISOString() : null;
  const examTitle = title?.trim() || `《${ctx.courseName}》期末全真模拟卷 (${getShanghaiDate()})`;

  insertExamWithItems({
    examId,
    userId,
    courseId,
    title: examTitle,
    mode: 'mock_exam',
    configJson: JSON.stringify({ sourceMode, preferUnpracticed, timingMode: safeTimingMode, blueprint: bp }),
    durationMinutes: durationMins,
    totalScore,
    startedAt: now,
    timingMode: safeTimingMode,
    expiresAt,
    items: pickedItems,
  });

  return { id: examId, title: examTitle, questionCount: pickedItems.length, totalScore, timingMode: safeTimingMode, expiresAt };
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

export async function submitExamForUser(
  userId: string,
  examId: string,
  incomingItems?: Array<{ id: string; userAnswer?: string; flagged?: boolean; userImageData?: string; userDiagramCode?: string }>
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
    inFlightExamSubmits.add(examId);
    acquired = true;

    const submittedAt = String(exam.submitted_at || nowIso());
    lockExamSubmittedTransaction({
      examId,
      userId,
      isInProgress: exam.status === 'in_progress',
      submittedAt,
      incomingItems,
    });

    const courseName = findCourseName(String(exam.course_id));
    const rows = findExamItemsForGrading(examId);
    const summaryLines: string[] = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.grading_status === 'manual_graded' || r.grading_status === 'graded') continue;

      const q: SerializedQuestion = serializeQuestion(r);
      const maxScore = Math.max(0.5, Number(r.max_score) || 5);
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
        graded = await gradeSingleAnswer({
          question: q,
          userAnswer,
          maxScore,
          courseName,
          userImageData,
          userDiagramCode,
          subAnswers,
        });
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

      summaryLines.push(
        graded.gradingStatus === 'pending_grade'
          ? `第${i + 1}题 [${QUESTION_TYPE_LABELS[q.type] || q.type}] 状态：待批改（暂不计分）`
          : `第${i + 1}题 [${QUESTION_TYPE_LABELS[q.type] || q.type}] 得分 ${graded.earnedScore}/${maxScore} | 知识点: ${q.knowledgePoints.join('、') || '综合'} | 结果: ${graded.isCorrect ? '通过' : '失分'}`
      );
    }

    const { earnedScore, pendingCount, status } = recomputeExamSummaryScore(examId);
    const totalScore = Number(exam.total_score) || 100;

    let aiSummary =
      pendingCount > 0
        ? `当前已批改得分 **${earnedScore} / ${totalScore}**，另有 **${pendingCount} 道主观题处于「待批改」状态**（未按 0 分计算）。完成重新批改或人工自评后将自动汇总最终成绩。`
        : `本次考试总分 **${earnedScore} / ${totalScore}**（得分率 **${Math.round((earnedScore / Math.max(1, totalScore)) * 100)}%**）。`;

    if (pendingCount === 0) {
      try {
        aiSummary = await chatCompletion(
          [
            { role: 'system', content: STEM_SYSTEM_PROMPT },
            {
              role: 'user',
              content: `学生刚完成《${courseName}》模拟卷《${exam.title}》，得分 **${earnedScore} / ${totalScore}**。
各题得分情况如下：
${summaryLines.join('\n')}

请用简洁有力的 Markdown 写一份**考后诊断与提分处方**（300~500字），包含：
1. 总体水平定位与各题型表现亮点/短板；
2. 失分最集中的 Top 3 薄弱知识点；
3. 接下来 48 小时最有性价比的复习行动建议。`,
            },
          ],
          { maxTokens: 1200, temperature: 0.4, usageContext: { userId, feature: 'exam_grade', courseId: String(exam.course_id) } }
        );
      } catch {
        // keep deterministic fallback
      }
    }

    updateExamFinalSummary({ examId, earnedScore, status, aiSummaryMarkdown: aiSummary, submittedAt });

    return { ok: true, idempotent: false, examId, earnedScore, totalScore, pendingCount, status };
  } finally {
    if (acquired) inFlightExamSubmits.delete(examId);
  }
}

export async function regradeExamPendingItemsForUser(userId: string, examId: string, itemId?: string) {
  const exam = assertExamOwned(examId, userId);
  const courseName = findCourseName(String(exam.course_id));
  const rows = findExamItemsForGrading(examId, itemId ? { itemId } : { onlyPending: true });

  let regraded = 0;
  let stillPending = 0;
  const submittedAt = String(exam.submitted_at || nowIso());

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
      const graded = await gradeSingleAnswer({
        question: q,
        userAnswer,
        maxScore,
        courseName,
        userImageData: String(r.user_image_data || ''),
        userDiagramCode: String(r.user_diagram_code || ''),
        subAnswers,
      });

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

  const lines: string[] = [
    `# ${exam.title}`,
    `> 考试时长：${exam.duration_minutes} 分钟 ｜ 试卷总分：${exam.total_score} 分 ｜ 共 ${items.length} 题`,
    '',
  ];

  items.forEach((it, idx) => {
    const typeLabel = QUESTION_TYPE_LABELS[String(it.type)] || String(it.type);
    const opts = safeJsonParse<string[]>(String(it.options_json || '[]'), []);
    const subs = safeJsonParse<Array<{ prompt: string; score: number }>>(String(it.sub_questions_json || '[]'), []);
    lines.push(`### ${idx + 1}. 【${typeLabel}】（${it.max_score} 分）`);
    lines.push('');
    lines.push(String(it.stem));
    if (opts.length > 0) {
      lines.push('');
      opts.forEach((o) => lines.push(`- ${o}`));
    }
    if (subs.length > 0) {
      lines.push('');
      subs.forEach((s, si) => lines.push(`(${si + 1}) ${s.prompt}（${s.score} 分）`));
    }
    if (includeAnswers) {
      lines.push('');
      lines.push(`**【标准答案】** ${it.answer}`);
      if (it.explanation) {
        lines.push('');
        lines.push(`**【解析】** ${it.explanation}`);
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
