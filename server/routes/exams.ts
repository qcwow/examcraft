import { Router } from 'express';
import { db, uid, nowIso, safeJsonParse, withDbRetry, runInTransaction, DEFAULT_BLUEPRINT, type ExamBlueprint, type BlueprintSection } from '../db.ts';
import { buildCourseContext } from '../services/courseContext.ts';
import { chatCompletion, chatJSON, QUESTION_TYPE_LABELS, STEM_SYSTEM_PROMPT } from '../services/llm.ts';
import { gradeSingleAnswer, serializeQuestion, type SerializedQuestion } from './questions.ts';
import { autoLinkQuestion } from '../services/kpMatcher.ts';
import { deleteUserExamAndSync, recordQuestionAttempt } from '../services/mastery.ts';
import { buildScopePromptInstruction, isQuestionAllowedInExamSlot } from '../services/scopeEngine.ts';
import { computeStemHash } from '../services/bankHealth.ts';
import { getReqUserId } from './auth.ts';
import { assertExamOwned, HttpError, requireAuthUser } from '../services/permissions.ts';
import { applyManualGrade, makePendingOutcome, parseStoredSubAnswers, recomputeExamSummaryScore } from '../services/grading.ts';
import { getShanghaiDate } from '../services/time.ts';

const router = Router();
const inFlightExamSubmits = new Set<string>();

/**
 * Compute authoritative remaining seconds from persisted started_at, paused_seconds, paused_at, and duration_minutes.
 */
export function computeExamTimingState(exam: Record<string, unknown>, nowMs = Date.now()) {
  const timingMode = String(exam.timing_mode || 'timed') === 'untimed' ? 'untimed' : 'timed';
  const durationMinutes = Math.max(0, Number(exam.duration_minutes || 0));
  const totalDurationSec = durationMinutes * 60;
  const pausedSeconds = Math.max(0, Number(exam.paused_seconds || 0));
  const pausedAt = exam.paused_at ? String(exam.paused_at) : null;
  const status = String(exam.status || 'in_progress');

  if (timingMode === 'untimed' || totalDurationSec === 0) {
    return {
      timingMode,
      pausedSeconds,
      pausedAt,
      isPaused: Boolean(pausedAt),
      expiresAt: null as string | null,
      remainingSeconds: null as number | null,
      elapsedSeconds: Math.max(0, Math.floor((nowMs - new Date(String(exam.started_at)).getTime()) / 1000) - pausedSeconds),
      isExpired: false,
    };
  }

  const startMs = new Date(String(exam.started_at)).getTime();
  const effectiveNowMs =
    status !== 'in_progress' && exam.submitted_at
      ? new Date(String(exam.submitted_at)).getTime()
      : pausedAt
        ? new Date(pausedAt).getTime()
        : nowMs;

  const elapsedActiveSec = Math.max(0, Math.floor((effectiveNowMs - startMs) / 1000) - pausedSeconds);
  const remainingSeconds = Math.max(0, totalDurationSec - elapsedActiveSec);
  const expiresAt = pausedAt
    ? null
    : new Date(startMs + (totalDurationSec + pausedSeconds) * 1000).toISOString();

  return {
    timingMode,
    pausedSeconds,
    pausedAt,
    isPaused: Boolean(pausedAt),
    expiresAt,
    remainingSeconds,
    elapsedSeconds: elapsedActiveSec,
    isExpired: status === 'in_progress' && !pausedAt && remainingSeconds <= 0,
  };
}

interface PreflightSectionCheck {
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

function runMockPreflight(courseId: string, userId: string, bp: ExamBlueprint) {
  const activeSections = bp.sections.filter((s) => s.count > 0);
  const allQuestions = db
    .prepare('SELECT id, chapter_id, type, scope_status, source, verified_status, stem FROM questions WHERE course_id = ? AND (owner_user_id IS NULL OR owner_user_id = ?)')
    .all(courseId, userId) as Array<{
      id: string;
      chapter_id: string | null;
      type: string;
      scope_status: string;
      source: string;
      verified_status: string;
      stem: string;
    }>;

  const practicedSet = new Set(
    (
      db
        .prepare("SELECT DISTINCT question_id FROM question_attempts WHERE user_id = ? AND course_id = ? AND grading_status != 'pending_grade'")
        .all(userId, courseId) as Array<{ question_id: string }>
    ).map((r) => r.question_id)
  );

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

router.get('/course/:courseId', (req, res) => {
  const userId = getReqUserId(req);
  const rows = db
    .prepare(
      `SELECT id, course_id, title, mode, duration_minutes, total_score, earned_score, status, started_at, submitted_at,
              (SELECT COUNT(*) FROM exam_items WHERE exam_id = exams.id) AS question_count,
              (SELECT COUNT(*) FROM exam_items WHERE exam_id = exams.id AND grading_status = 'pending_grade') AS pending_grade_count
       FROM exams
       WHERE course_id = ? AND user_id = ? AND mode NOT IN ('type_drill', 'specialty_drill')
       ORDER BY started_at DESC`
    )
    .all(req.params.courseId, userId);
  res.json(rows);
});

router.post('/course/:courseId/preflight', (req, res) => {
  try {
    const courseId = req.params.courseId;
    const userId = getReqUserId(req);
    const { customBlueprint } = (req.body || {}) as { customBlueprint?: ExamBlueprint };
    const ctx = buildCourseContext(courseId, { maxTextbookChars: 1000 });
    const bp: ExamBlueprint = customBlueprint?.sections?.length ? customBlueprint : ctx.blueprint || DEFAULT_BLUEPRINT;
    res.json(runMockPreflight(courseId, userId, bp));
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

router.get('/:id', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const exam = assertExamOwned(req.params.id, userId);

    const items = db
      .prepare(
        `SELECT ei.*, q.type, q.difficulty, q.stem, q.options_json, q.answer, q.rubric_json, q.explanation,
                q.knowledge_points_json, q.chapter_id, q.source, q.verified_status, q.verify_note,
                q.scope_status, q.is_ai_generated, q.sub_questions_json, q.reference_diagram_code,
                q.code_verification_status, q.common_mistake, q.source_basis
         FROM exam_items ei
         JOIN questions q ON ei.question_id = q.id
         WHERE ei.exam_id = ?
         ORDER BY ei.idx ASC`
      )
      .all(req.params.id) as Array<Record<string, unknown>>;

    const showAnswers = exam.status === 'graded' || exam.status === 'partially_graded';
    const timing = computeExamTimingState(exam);

    res.json({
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
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Generate a complete Mock Exam strictly following ExamBlueprint, exam scope rules,
 * quality prioritization (human_verified > past_exam > textbook > AI), deduplication,
 * KP coverage balancing, and optional unpracticed-first preference.
 */
router.post('/course/:courseId/generate-mock', async (req, res, next) => {
  try {
    const courseId = req.params.courseId;
    const user = requireAuthUser(req);
    const userId = user.id;
    const ownerUserId = user.role === 'admin' ? null : user.id;
    const {
      title,
      sourceMode = 'hybrid',
      chapterIds = [],
      customBlueprint,
      preferUnpracticed = true,
      allowIncomplete = false,
      timingMode = 'timed',
    } = req.body as {
      title?: string;
      sourceMode?: 'ai_fresh' | 'hybrid' | 'bank_only';
      chapterIds?: string[];
      customBlueprint?: ExamBlueprint;
      preferUnpracticed?: boolean;
      allowIncomplete?: boolean;
      timingMode?: 'timed' | 'untimed';
    };

    const ctx = buildCourseContext(courseId, {
      chapterIds: Array.isArray(chapterIds) ? chapterIds : [],
      query: '期末 模拟卷 重点 必考 综合 计算',
      maxTextbookChars: 9500,
    });

    const bp: ExamBlueprint = customBlueprint?.sections?.length ? customBlueprint : ctx.blueprint || DEFAULT_BLUEPRINT;
    const activeSections = bp.sections.filter((s) => s.count > 0);
    if (activeSections.length === 0) {
      res.status(400).json({ error: '试卷蓝图中至少需要一种数量大于 0 的题型' });
      return;
    }

    const blueprintTotalScore = activeSections.reduce((s, sec) => s + sec.count * sec.scorePerQuestion, 0);

    // Pre-check bank completeness when bank_only is selected!
    if (sourceMode === 'bank_only') {
      const preflight = runMockPreflight(courseId, userId, bp);
      if (!preflight.canBuildCompleteFromBank && !allowIncomplete) {
        const gapDesc = preflight.sections
          .filter((s) => s.gap > 0)
          .map((s) => `${s.label}缺 ${s.gap} 题（需 ${s.requiredCount}，考纲内可用 ${s.availableInScope}）`)
          .join('；');
        res.status(422).json({
          error: `考纲范围内本地题库不足，无法组成完整 ${blueprintTotalScore} 分模拟卷：${gapDesc}。请切换为「混合组卷（AI补齐缺口）」或先去题库健康检查补题。`,
          preflight,
        });
        return;
      }
    }

    const practicedSet = new Set(
      (
        db
          .prepare("SELECT DISTINCT question_id FROM question_attempts WHERE user_id = ? AND course_id = ? AND grading_status != 'pending_grade'")
          .all(userId, courseId) as Array<{ question_id: string }>
      ).map((r) => r.question_id)
    );

    // Map question -> confirmed KP IDs + KP importance for balanced KP coverage
    const qKpMap = new Map<string, Array<{ kpId: string; importance: string }>>();
    const kpLinkRows = db
      .prepare(`
        SELECT qkp.question_id, qkp.kp_id, kp.importance
        FROM question_knowledge_points qkp
        JOIN knowledge_points kp ON qkp.kp_id = kp.id
        WHERE kp.course_id = ? AND qkp.status = 'confirmed'
      `)
      .all(courseId) as Array<{ question_id: string; kp_id: string; importance: string }>;
    for (const r of kpLinkRows) {
      const arr = qKpMap.get(r.question_id) || [];
      arr.push({ kpId: r.kp_id, importance: r.importance });
      qKpMap.set(r.question_id, arr);
    }

    const pickedItems: Array<{ questionId: string; maxScore: number }> = [];
    const usedIds = new Set<string>();
    const usedHashes = new Set<string>();
    const usedStems: string[] = [];
    const coveredKpCounts = new Map<string, number>();

    const insertQ = db.prepare(`
      INSERT INTO questions (
        id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
        explanation, knowledge_points_json, tags_json, verified_status, verify_note,
        scope_status, is_ai_generated, source_basis, common_mistake, sub_questions_json,
        reference_diagram_code, code_verification_status, stem_hash, owner_user_id, created_at
      )
      VALUES (?, ?, NULL, 'generated', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unverified', 'AI模拟卷补题，待人工核验', 'in_scope', 1, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const sec of activeSections) {
      let needed = sec.count;

      if (sourceMode === 'hybrid' || sourceMode === 'bank_only') {
        const candidates = db
          .prepare(`
            SELECT id, chapter_id, type, difficulty, stem, source, verified_status, scope_status
            FROM questions
            WHERE course_id = ? AND type = ? AND scope_status != 'out_of_scope' AND (owner_user_id IS NULL OR owner_user_id = ?)
          `)
          .all(courseId, sec.type, userId) as Array<{
            id: string;
            chapter_id: string | null;
            type: string;
            difficulty: string;
            stem: string;
            source: string;
            verified_status: string;
            scope_status: string;
          }>;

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

        // Greedy selection maximizing: verified/past-exam priority + unpracticed + uncovered high-importance KPs + deduplication
        while (needed > 0 && eligible.length > 0) {
          let bestIdx = -1;
          let bestScore = -1e9;

          for (let i = 0; i < eligible.length; i++) {
            const c = eligible[i];
            const h = computeStemHash(c.stem);
            if (usedHashes.has(h)) continue;

            let sc = Math.random() * 6; // small tie-breaker jitter so successive papers vary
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

      // Step 2: Generate remaining needed questions via AI (strictly scoped)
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
        });

        const now = nowIso();
        const codeVerStatus = ['code_reading', 'code_fill', 'programming'].includes(sec.type)
          ? 'pending_verify'
          : 'not_applicable';

        for (const q of generatedList.slice(0, needed)) {
          const qId = uid();
          const diff = q.difficulty === 'easy' || q.difficulty === 'hard' ? q.difficulty : 'medium';
          const opts = Array.isArray(q.options) ? q.options : sec.type === 'true_false' ? ['正确', '错误'] : [];
          const h = computeStemHash(q.stem);
          insertQ.run(
            qId,
            courseId,
            sec.type,
            diff,
            q.stem,
            JSON.stringify(opts),
            String(q.answer),
            JSON.stringify(Array.isArray(q.rubric) ? q.rubric : []),
            q.explanation || '',
            JSON.stringify(Array.isArray(q.knowledgePoints) ? q.knowledgePoints : []),
            JSON.stringify(['AI模拟卷', sec.label]),
            q.sourceBasis || '依据考纲与课本AI补题',
            q.commonMistake || '',
            JSON.stringify(Array.isArray(q.subQuestions) ? q.subQuestions : []),
            q.referenceDiagramCode || '',
            codeVerStatus,
            h,
            ownerUserId,
            now
          );
          autoLinkQuestion(courseId, qId);
          pickedItems.push({ questionId: qId, maxScore: sec.scorePerQuestion });
          usedStems.push(q.stem.slice(0, 60));
          usedHashes.add(h);
        }
      }
    }

    if (pickedItems.length === 0) {
      res.status(400).json({ error: '当前考纲范围内没有可用题目，请先补充题库或选择「智能混合组卷」。' });
      return;
    }

    const totalScore = Math.round(pickedItems.reduce((sum, item) => sum + item.maxScore, 0) * 2) / 2;
    if (!allowIncomplete && Math.abs(totalScore - blueprintTotalScore) > 0.01) {
      res.status(422).json({
        error: `生成试卷总分（${totalScore} 分）与蓝图总分（${blueprintTotalScore} 分）不一致，已中止生成以防不完整试卷。请检查题库缺口或重试 AI 补齐。`,
      });
      return;
    }

    const examId = uid();
    const now = nowIso();
    const safeTimingMode: 'timed' | 'untimed' = timingMode === 'untimed' ? 'untimed' : 'timed';
    const durationMins = bp.durationMinutes || 120;
    const expiresAt =
      safeTimingMode === 'timed' ? new Date(Date.now() + durationMins * 60_000).toISOString() : null;
    const examTitle =
      title?.trim() || `《${ctx.courseName}》期末全真模拟卷 (${getShanghaiDate()})`;

    runInTransaction(() => {
      db.prepare(`
        INSERT INTO exams (
          id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score,
          status, ai_summary_markdown, started_at, submitted_at, timing_mode, paused_seconds, paused_at, expires_at, draft_version, draft_updated_at
        )
        VALUES (?, ?, ?, ?, 'mock_exam', ?, ?, ?, NULL, 'in_progress', '', ?, NULL, ?, 0, NULL, ?, 0, '')
      `).run(
        examId,
        userId,
        courseId,
        examTitle,
        JSON.stringify({ sourceMode, preferUnpracticed, timingMode: safeTimingMode, blueprint: bp }),
        durationMins,
        totalScore,
        now,
        safeTimingMode,
        expiresAt
      );

      const insertItem = db.prepare(`
        INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score, ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown, flagged, mastered_mistake, grading_status, grading_error)
        VALUES (?, ?, ?, ?, ?, '', NULL, NULL, '', '[]', '', 0, 0, 'not_graded', '')
      `);

      pickedItems.forEach((item, idx) => {
        insertItem.run(uid(), examId, item.questionId, idx, item.maxScore);
      });
    });

    res.status(201).json({ id: examId, title: examTitle, questionCount: pickedItems.length, totalScore, timingMode: safeTimingMode, expiresAt });
  } catch (err) {
    next(err);
  }
});

/**
 * Create a weakness / mistake retest exam directly from a list of question IDs.
 */
router.post('/course/:courseId/weakness-exam', (req, res) => {
  const courseId = req.params.courseId;
  const userId = getReqUserId(req);
  const { questionIds, title, mode = 'weakness_drill' } = req.body as {
    questionIds?: string[];
    title?: string;
    mode?: 'weakness_drill' | 'retest_drill';
  };
  if (!Array.isArray(questionIds) || questionIds.length === 0) {
    res.status(400).json({ error: '请选择至少一道错题' });
    return;
  }

  const examId = uid();
  const now = nowIso();
  const totalScore = questionIds.length * 10;
  const durationMins = Math.max(20, questionIds.length * 5);
  const examTitle = title?.trim() || `错题攻坚复测卷 (${getShanghaiDate()})`;

  runInTransaction(() => {
    db.prepare(`
      INSERT INTO exams (
        id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score,
        status, ai_summary_markdown, started_at, submitted_at, timing_mode, paused_seconds, paused_at, expires_at, draft_version, draft_updated_at
      )
      VALUES (?, ?, ?, ?, ?, '{}', ?, ?, NULL, 'in_progress', '', ?, NULL, 'untimed', 0, NULL, NULL, 0, '')
    `).run(examId, userId, courseId, examTitle, mode === 'retest_drill' ? 'retest_drill' : 'weakness_drill', durationMins, totalScore, now);

    const insertItem = db.prepare(`
      INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score, ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown, flagged, mastered_mistake, grading_status, grading_error)
      VALUES (?, ?, ?, ?, 10, '', NULL, NULL, '', '[]', '', 0, 0, 'not_graded', '')
    `);

    questionIds.forEach((qId, idx) => insertItem.run(uid(), examId, qId, idx));
  });
  res.status(201).json({ id: examId, title: examTitle, questionCount: questionIds.length });
});

async function generateSectionQuestions(params: {
  courseId: string;
  ctx: ReturnType<typeof buildCourseContext>;
  section: BlueprintSection;
  count: number;
  existingStems: string[];
  difficultyDist?: { easy: number; medium: number; hard: number };
  extraInstructions?: string;
}) {
  const { courseId, ctx, section, count, existingStems, difficultyDist, extraInstructions } = params;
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
    { maxTokens: 6000, temperature: 0.4, usageContext: { feature: 'mock_exam_generate', courseId } }
  );

  return (res.questions || []).filter((q) => q.stem && q.answer);
}

/**
 * Persist pause state on a timed exam so countdown never drifts across refreshes or re-opens.
 */
router.post('/:id/pause', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const exam = assertExamOwned(req.params.id, userId);
    if (exam.status !== 'in_progress') {
      throw new HttpError(409, '试卷已交卷，无法暂停计时', 'EXAM_LOCKED');
    }
    if (!exam.paused_at) {
      const now = nowIso();
      withDbRetry(() => {
        db.prepare('UPDATE exams SET paused_at = ? WHERE id = ? AND user_id = ?').run(now, req.params.id, userId);
      });
    }
    const updated = db.prepare('SELECT * FROM exams WHERE id = ?').get(req.params.id) as Record<string, unknown>;
    res.json({ ok: true, ...computeExamTimingState(updated) });
  } catch (err) {
    next(err);
  }
});

/**
 * Resume a paused timed exam, accumulating exact paused_seconds and updating expires_at.
 */
router.post('/:id/resume', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const exam = assertExamOwned(req.params.id, userId);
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
      withDbRetry(() => {
        db.prepare('UPDATE exams SET paused_seconds = ?, paused_at = NULL, expires_at = ? WHERE id = ? AND user_id = ?').run(
          nextPausedSec,
          nextExpiresAt,
          req.params.id,
          userId
        );
      });
    }
    const updated = db.prepare('SELECT * FROM exams WHERE id = ?').get(req.params.id) as Record<string, unknown>;
    res.json({ ok: true, ...computeExamTimingState(updated) });
  } catch (err) {
    next(err);
  }
});

router.put('/:id/progress', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const exam = assertExamOwned(req.params.id, userId);
    if (exam.status !== 'in_progress') {
      res.status(409).json({
        error: '试卷已提交或已批改，禁止覆盖已交卷答案',
        code: 'EXAM_ALREADY_SUBMITTED',
        status: exam.status,
      });
      return;
    }

    const { items, draftVersion, clientUpdatedAt } = req.body as {
      items?: Array<{ id: string; userAnswer?: string; flagged?: boolean; userImageData?: string; userDiagramCode?: string }>;
      draftVersion?: number;
      clientUpdatedAt?: string;
    };
    if (!Array.isArray(items)) {
      res.status(400).json({ error: '缺少答题数据' });
      return;
    }

    const currentVersion = Number(exam.draft_version || 0);
    const currentUpdatedAt = String(exam.draft_updated_at || '');

    // Reject stale drafts so an out-of-order delayed request never overwrites newer saved answers!
    if (typeof draftVersion === 'number' && draftVersion < currentVersion) {
      res.status(409).json({
        error: '检测到更新的草稿版本，已忽略过期保存请求',
        code: 'STALE_DRAFT',
        draftVersion: currentVersion,
        draftUpdatedAt: currentUpdatedAt,
      });
      return;
    }
    if (clientUpdatedAt && currentUpdatedAt && clientUpdatedAt < currentUpdatedAt) {
      res.status(409).json({
        error: '检测到更新的草稿时间戳，已忽略过期保存请求',
        code: 'STALE_DRAFT',
        draftVersion: currentVersion,
        draftUpdatedAt: currentUpdatedAt,
      });
      return;
    }

    const nextVersion = currentVersion + 1;
    const savedAt = nowIso();

    runInTransaction(() => {
      const updateStmt = db.prepare(
        'UPDATE exam_items SET user_answer = ?, flagged = ?, user_image_data = COALESCE(?, user_image_data), user_diagram_code = COALESCE(?, user_diagram_code) WHERE id = ? AND exam_id = ?'
      );
      for (const it of items) {
        if (!it || !it.id) continue;
        updateStmt.run(
          it.userAnswer ?? '',
          it.flagged ? 1 : 0,
          it.userImageData !== undefined ? it.userImageData : null,
          it.userDiagramCode !== undefined ? it.userDiagramCode : null,
          it.id,
          req.params.id
        );
      }
      db.prepare('UPDATE exams SET draft_version = ?, draft_updated_at = ? WHERE id = ? AND user_id = ?').run(
        nextVersion,
        savedAt,
        req.params.id,
        userId
      );
    });

    const refreshed = db.prepare('SELECT * FROM exams WHERE id = ?').get(req.params.id) as Record<string, unknown>;
    res.json({
      ok: true,
      draftVersion: nextVersion,
      draftUpdatedAt: savedAt,
      ...computeExamTimingState(refreshed),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Submit exam -> grade all items cleanly with strict idempotency.
 * CRITICAL GUARANTEES:
 * 1. Once status is `graded` or `partially_graded`, duplicate submit requests return the existing summary idempotently without re-grading or mutating historical scores!
 * 2. When AI grading fails or returns invalid JSON, item becomes `grading_status = 'pending_grade'` with `earned_score = NULL, is_correct = NULL` (NEVER 0!).
 * 3. Re-submitting / re-grading uses idempotent `exam_item_id` upserts in `question_attempts` so stats are NEVER double-counted!
 */
router.post('/:id/submit', async (req, res, next) => {
  const examId = req.params.id;
  let acquired = false;
  try {
    const userId = getReqUserId(req);
    const exam = assertExamOwned(examId, userId);

    // Idempotent fast-return for already graded / partially graded exams (protects historical scores!)
    if (exam.status === 'graded' || exam.status === 'partially_graded') {
      const pendingCount = (
        db
          .prepare("SELECT COUNT(*) AS c FROM exam_items WHERE exam_id = ? AND grading_status = 'pending_grade'")
          .get(examId) as { c: number }
      ).c;
      res.json({
        ok: true,
        idempotent: true,
        examId,
        earnedScore: Number(exam.earned_score ?? 0),
        totalScore: Number(exam.total_score || 100),
        pendingCount,
        status: String(exam.status),
      });
      return;
    }

    if (inFlightExamSubmits.has(examId)) {
      res.status(409).json({ error: '该试卷正在交卷阅卷中，请勿重复提交', code: 'SUBMIT_IN_PROGRESS' });
      return;
    }
    inFlightExamSubmits.add(examId);
    acquired = true;

    const { items: incomingItems } = (req.body || {}) as {
      items?: Array<{ id: string; userAnswer?: string; flagged?: boolean; userImageData?: string; userDiagramCode?: string }>;
    };

    const submittedAt = String(exam.submitted_at || nowIso());

    // Atomically lock exam as 'submitted' and persist final submitted answers so late draft requests are rejected
    runInTransaction(() => {
      if (exam.status === 'in_progress' && Array.isArray(incomingItems)) {
        const upd = db.prepare(
          'UPDATE exam_items SET user_answer = ?, flagged = ?, user_image_data = COALESCE(?, user_image_data), user_diagram_code = COALESCE(?, user_diagram_code) WHERE id = ? AND exam_id = ?'
        );
        for (const it of incomingItems) {
          if (!it || !it.id) continue;
          upd.run(
            it.userAnswer ?? '',
            it.flagged ? 1 : 0,
            it.userImageData !== undefined ? it.userImageData : null,
            it.userDiagramCode !== undefined ? it.userDiagramCode : null,
            it.id,
            examId
          );
        }
      }
      db.prepare("UPDATE exams SET status = 'submitted', paused_at = NULL, submitted_at = COALESCE(submitted_at, ?) WHERE id = ? AND user_id = ?").run(
        submittedAt,
        examId,
        userId
      );
    });

    const course = db.prepare('SELECT name FROM courses WHERE id = ?').get(String(exam.course_id)) as { name: string } | undefined;
    const courseName = course?.name || '期末课程';

    const rows = db
      .prepare(
        `SELECT ei.id AS item_id, ei.max_score, ei.user_answer, ei.user_image_data, ei.user_diagram_code, ei.grading_status, q.*
         FROM exam_items ei
         JOIN questions q ON ei.question_id = q.id
         WHERE ei.exam_id = ?
         ORDER BY ei.idx ASC`
      )
      .all(examId) as Array<Record<string, unknown>>;

    const summaryLines: string[] = [];

    const updateItem = db.prepare(`
      UPDATE exam_items
      SET is_correct = ?, earned_score = ?, grading_status = ?, grading_error = ?,
          ai_feedback_markdown = ?, rubric_breakdown_json = ?, sub_scores_json = ?, knowledge_review_markdown = ?
      WHERE id = ?
    `);

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      // Do not overwrite already graded or manually graded items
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
        updateItem.run(
          graded.isCorrect === null ? null : graded.isCorrect ? 1 : 0,
          graded.earnedScore,
          graded.gradingStatus,
          graded.gradingError || '',
          graded.aiFeedbackMarkdown,
          JSON.stringify(graded.rubricBreakdown),
          JSON.stringify(graded.subScores || []),
          graded.knowledgeReviewMarkdown,
          String(r.item_id)
        );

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
          { maxTokens: 1200, temperature: 0.4, usageContext: { feature: 'exam_grade', courseId: String(exam.course_id) } }
        );
      } catch {
        // Keep deterministic fallback
      }
    }

    withDbRetry(() => {
      db.prepare(`
        UPDATE exams
        SET earned_score = ?, status = ?, ai_summary_markdown = ?, submitted_at = COALESCE(submitted_at, ?)
        WHERE id = ?
      `).run(earnedScore, status, aiSummary, submittedAt, examId);
    });

    res.json({ ok: true, idempotent: false, examId, earnedScore, totalScore, pendingCount, status });
  } catch (err) {
    next(err);
  } finally {
    if (acquired) inFlightExamSubmits.delete(examId);
  }
});

/**
 * Retry AI grading for all `pending_grade` items (or a single specified `itemId`) without duplicate counting!
 */
router.post('/:id/regrade', async (req, res, next) => {
  try {
    const examId = req.params.id;
    const userId = getReqUserId(req);
    const { itemId } = (req.body || {}) as { itemId?: string };
    const exam = assertExamOwned(examId, userId);
    const course = db.prepare('SELECT name FROM courses WHERE id = ?').get(String(exam.course_id)) as { name: string } | undefined;
    const courseName = course?.name || '期末课程';

    const rows = db
      .prepare(
        `SELECT ei.id AS item_id, ei.max_score, ei.user_answer, ei.user_image_data, ei.user_diagram_code, q.*
         FROM exam_items ei
         JOIN questions q ON ei.question_id = q.id
         WHERE ei.exam_id = ? ${itemId ? 'AND ei.id = ?' : "AND ei.grading_status = 'pending_grade'"}
         ORDER BY ei.idx ASC`
      )
      .all(...(itemId ? [examId, itemId] : [examId])) as Array<Record<string, unknown>>;

    const updateItem = db.prepare(`
      UPDATE exam_items
      SET is_correct = ?, earned_score = ?, grading_status = ?, grading_error = ?,
          ai_feedback_markdown = ?, rubric_breakdown_json = ?, sub_scores_json = ?, knowledge_review_markdown = ?
      WHERE id = ?
    `);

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
          updateItem.run(
            graded.isCorrect === null ? null : graded.isCorrect ? 1 : 0,
            graded.earnedScore,
            graded.gradingStatus,
            graded.gradingError || '',
            graded.aiFeedbackMarkdown,
            JSON.stringify(graded.rubricBreakdown),
            JSON.stringify(graded.subScores || []),
            graded.knowledgeReviewMarkdown,
            String(r.item_id)
          );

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
        db.prepare('UPDATE exam_items SET grading_error = ? WHERE id = ?').run((err as Error).message, String(r.item_id));
      }
    }

    const summary = recomputeExamSummaryScore(examId);
    res.json({ ok: true, regraded, stillPending, ...summary });
  } catch (err) {
    next(err);
  }
});

/**
 * Manual self-grading for a specific exam item — delegates to unified transactional `applyManualGrade`.
 */
router.put('/:id/items/:itemId/manual-grade', (req, res, next) => {
  try {
    const { id: examId, itemId } = req.params;
    const userId = getReqUserId(req);
    const { earnedScore, comment = '' } = req.body as { earnedScore?: number; comment?: string };

    const itemRow = db
      .prepare('SELECT question_id, exam_id FROM exam_items WHERE id = ? AND exam_id = ?')
      .get(itemId, examId) as { question_id: string; exam_id: string } | undefined;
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

    res.json({
      ok: true,
      earnedScore: outcome.earnedScore,
      maxScore: outcome.maxScore,
      isCorrect: outcome.isCorrect,
      aiFeedbackMarkdown: outcome.aiFeedbackMarkdown,
      examSummary: outcome.examSummary,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/export', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const includeAnswers = req.query.answers === '1';
    const exam = assertExamOwned(req.params.id, userId);

  const items = db
    .prepare(
      `SELECT ei.idx, ei.max_score, q.type, q.stem, q.options_json, q.answer, q.explanation, q.rubric_json, q.sub_questions_json
       FROM exam_items ei
       JOIN questions q ON ei.question_id = q.id
       WHERE ei.exam_id = ?
       ORDER BY ei.idx ASC`
    )
    .all(req.params.id) as Array<Record<string, unknown>>;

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

  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.send(lines.join('\n'));
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    assertExamOwned(req.params.id, userId);
    const deleted = deleteUserExamAndSync(userId, req.params.id);
    if (!deleted) {
      res.status(404).json({ error: '试卷不存在或无权删除' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

export default router;
