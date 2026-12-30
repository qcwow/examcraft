import { db, uid, nowIso, safeJsonParse, runInTransaction } from '../db.ts';
import { getEffectiveExamDateForUser } from './coursePermissions.ts';
import { getConfirmedKpIdsForQuestion } from './kpMatcher.ts';
import { getShanghaiDate } from './time.ts';

export type MasteryStatus =
  | 'unlearned'
  | 'learned_unpracticed'
  | 'initial_understanding'
  | 'weak_focus'
  | 'basic_mastery'
  | 'proficient'
  | 'needs_review';

export const MASTERY_STATUS_META: Record<MasteryStatus, { label: string; color: string; description: string }> = {
  unlearned: { label: '未学习', color: 'slate', description: '尚未学习精讲也未做题练习' },
  learned_unpracticed: { label: '已学习未练习', color: 'sky', description: '已查看章节精讲，但尚无做题检验' },
  initial_understanding: { label: '初步理解', color: 'amber', description: '已做少量练习，需更多不同题目巩固' },
  weak_focus: { label: '重点薄弱', color: 'rose', description: '正确率偏低或多次出错，需优先攻坚' },
  basic_mastery: { label: '基本掌握', color: 'indigo', description: '已完成多题练习且正确率良好，冲刺前再巩固' },
  proficient: { label: '熟练掌握', color: 'emerald', description: '多道不同题目稳定高分且近期已复测' },
  needs_review: { label: '待复测', color: 'orange', description: '距上次练习已较久，建议安排一次间隔复测' },
};

export interface AttemptInput {
  userId: string;
  courseId: string;
  questionId: string;
  examId?: string | null;
  examItemId?: string | null;
  sourceMode?: string;
  earnedScore: number | null;
  maxScore: number;
  isCorrect: boolean | null;
  difficulty?: string;
  gradingStatus: 'graded' | 'pending_grade' | 'manual_graded';
  attemptedAt?: string;
}

export interface MasteryDetail {
  masteryLevel: number;
  masteryStatus: MasteryStatus;
  coverageRate: number;
  accuracyRate: number;
  rawAccuracyRate: number;
  distinctQuestionsPracticed: number;
  totalLinkedQuestions: number;
  effectiveAttempts: number;
  rawAttempts: number;
  wrongCount: number;
  consecutiveCorrect: number;
  daysSinceLastPractice: number | null;
  spacedRetestPassed: boolean;
  explanation: string;
  nextReviewAt: string | null;
}

const DIFFICULTY_WEIGHT: Record<string, number> = {
  easy: 0.85,
  medium: 1.0,
  hard: 1.25,
};

/**
 * Idempotently record (or update on regrade/manual grade) a question attempt for a specific user.
 * pending_grade items are stored with grading_status='pending_grade' and NEVER counted as 0.
 * Never falls back to an admin user; requires an explicit authenticated userId.
 */
export function recordQuestionAttempt(input: AttemptInput): void {
  const userId = (input.userId || '').trim();
  if (!userId) {
    throw new Error('recordQuestionAttempt 必须提供有效的 userId');
  }
  const ts = input.attemptedAt || nowIso();
  const shanghaiDate = getShanghaiDate(ts);
  const maxS = Math.max(0.5, Number(input.maxScore) || 1);
  const scoreRatio =
    input.gradingStatus === 'pending_grade' || input.earnedScore === null
      ? 0
      : Math.max(0, Math.min(1, Number(input.earnedScore) / maxS));
  const isCorrectInt =
    input.gradingStatus === 'pending_grade' || input.isCorrect === null ? null : input.isCorrect ? 1 : 0;

  runInTransaction(() => {
    let existedPreviously = false;
    let wasPreviouslyGraded = false;

    if (input.examItemId) {
      const existing = db
        .prepare('SELECT id, user_id, grading_status FROM question_attempts WHERE exam_item_id = ?')
        .get(input.examItemId) as { id: string; user_id: string; grading_status: string } | undefined;
      if (existing) {
        if (existing.user_id !== userId) {
          throw new Error('无权修改其他用户的作答记录');
        }
        existedPreviously = true;
        wasPreviouslyGraded = existing.grading_status !== 'pending_grade';
      }

      db.prepare(`
        INSERT INTO question_attempts
          (id, user_id, course_id, question_id, exam_id, exam_item_id, source_mode, score_ratio, earned_score, max_score, is_correct, difficulty, grading_status, attempted_at, shanghai_date)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(exam_item_id) DO UPDATE SET
          score_ratio = excluded.score_ratio,
          earned_score = excluded.earned_score,
          max_score = excluded.max_score,
          is_correct = excluded.is_correct,
          grading_status = excluded.grading_status,
          attempted_at = COALESCE(question_attempts.attempted_at, excluded.attempted_at),
          shanghai_date = COALESCE(NULLIF(question_attempts.shanghai_date, ''), excluded.shanghai_date)
      `).run(
        `att-${input.examItemId}`,
        userId,
        input.courseId,
        input.questionId,
        input.examId || null,
        input.examItemId,
        input.sourceMode || 'drill',
        scoreRatio,
        input.earnedScore,
        maxS,
        isCorrectInt,
        input.difficulty || 'medium',
        input.gradingStatus,
        ts,
        shanghaiDate
      );
    } else {
      db.prepare(`
        INSERT INTO question_attempts
          (id, user_id, course_id, question_id, exam_id, exam_item_id, source_mode, score_ratio, earned_score, max_score, is_correct, difficulty, grading_status, attempted_at, shanghai_date)
        VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        uid(),
        userId,
        input.courseId,
        input.questionId,
        input.examId || null,
        input.sourceMode || 'drill',
        scoreRatio,
        input.earnedScore,
        maxS,
        isCorrectInt,
        input.difficulty || 'medium',
        input.gradingStatus,
        ts,
        shanghaiDate
      );
    }

    // Track daily practiced question count per user ONLY on newly graded attempts (never double-count on regrade!)
    if (input.gradingStatus !== 'pending_grade' && !(existedPreviously && wasPreviouslyGraded)) {
      db.prepare(`
        INSERT INTO user_study_sessions (id, user_id, course_id, study_date, duration_seconds, questions_practiced, updated_at)
        VALUES (?, ?, ?, ?, 0, 1, ?)
        ON CONFLICT(user_id, course_id, study_date) DO UPDATE SET
          questions_practiced = questions_practiced + 1,
          updated_at = excluded.updated_at
      `).run(uid(), userId, input.courseId, shanghaiDate, nowIso());
    }

    if (input.gradingStatus !== 'pending_grade' && isCorrectInt !== null) {
      syncMistakeRecordForQuestion(userId, input.courseId, input.questionId, input.examItemId || null);
      const kpIds = getConfirmedKpIdsForQuestion(input.questionId);
      for (const kpId of kpIds) {
        recomputeSingleKnowledgePointMastery(kpId, userId);
      }
    }
  });
}

/**
 * Recompute a single user's mistake_records cleanly from their own graded attempts.
 */
export function syncMistakeRecordForQuestion(
  userId: string,
  courseId: string,
  questionId: string,
  lastExamItemId?: string | null
): void {
  if (!userId) {
    throw new Error('syncMistakeRecordForQuestion 必须提供有效的 userId');
  }
  const attempts = db
    .prepare(`
      SELECT id, exam_item_id, score_ratio, is_correct, attempted_at
      FROM question_attempts
      WHERE user_id = ? AND question_id = ? AND grading_status IN ('graded', 'manual_graded') AND is_correct IS NOT NULL
      ORDER BY attempted_at ASC, id ASC
    `)
    .all(userId, questionId) as Array<{
      id: string;
      exam_item_id: string | null;
      score_ratio: number;
      is_correct: number;
      attempted_at: string;
    }>;

  const wrongIndices: number[] = [];
  for (let i = 0; i < attempts.length; i++) {
    if (attempts[i].is_correct === 0) wrongIndices.push(i);
  }
  if (wrongIndices.length === 0) {
    // No wrong attempts remain (e.g. re-graded to correct or exam deleted) -> remove obsolete mistake record
    runInTransaction(() => {
      db.prepare('DELETE FROM mistake_records WHERE user_id = ? AND question_id = ?').run(userId, questionId);
    });
    return;
  }

  const firstWrong = attempts[wrongIndices[0]];
  const lastWrongIdx = wrongIndices[wrongIndices.length - 1];
  const lastWrong = attempts[lastWrongIdx];
  const lastAttempt = attempts[attempts.length - 1];

  const afterLastWrong = attempts.slice(lastWrongIdx + 1).filter((a) => a.is_correct === 1);
  const consecutiveCorrect = lastAttempt.is_correct === 1 ? afterLastWrong.length : 0;

  let spacedPassCount = 0;
  let prevTs = new Date(lastWrong.attempted_at).getTime();
  for (const pass of afterLastWrong) {
    const t = new Date(pass.attempted_at).getTime();
    if (t - prevTs >= 12 * 3600 * 1000 || spacedPassCount === 0) {
      spacedPassCount += 1;
      prevTs = t;
    }
  }

  const effectiveExamDate = getEffectiveExamDateForUser(userId, courseId);
  const examTs = effectiveExamDate ? new Date(`${effectiveExamDate.slice(0, 10)}T09:00:00+08:00`).getTime() : null;

  const status: 'active' | 'reviewing' | 'graduated' =
    consecutiveCorrect >= 2 && (spacedPassCount >= 2 || consecutiveCorrect >= 3)
      ? 'graduated'
      : consecutiveCorrect >= 1
        ? 'reviewing'
        : 'active';

  const baseIntervalDays = consecutiveCorrect === 0 ? 1 : consecutiveCorrect === 1 ? 2 : 5;
  let nextRetestTs = new Date(lastAttempt.attempted_at).getTime() + baseIntervalDays * 86400000;
  if (examTs && !Number.isNaN(examTs) && examTs > Date.now() + 86400000 && nextRetestTs > examTs - 86400000) {
    nextRetestTs = Math.max(Date.now() + 4 * 3600 * 1000, examTs - 86400000);
  }
  const nextRetestAt = status === 'graduated' ? null : new Date(nextRetestTs).toISOString();

  const history = attempts.slice(-20).map((a) => ({
    at: a.attempted_at,
    isCorrect: a.is_correct === 1,
    scoreRatio: a.score_ratio,
    examItemId: a.exam_item_id,
  }));

  const qRow = db.prepare('SELECT textbook_ref FROM questions WHERE id = ?').get(questionId) as { textbook_ref?: string } | undefined;

  runInTransaction(() => {
    db.prepare(`
      INSERT INTO mistake_records
        (id, user_id, course_id, question_id, first_wrong_at, last_wrong_at, last_attempt_at, wrong_count, retest_pass_count, consecutive_correct, error_category, error_reason, textbook_ref, next_retest_at, status, last_exam_item_id, history_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unclassified', '', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, question_id) DO UPDATE SET
        last_wrong_at = excluded.last_wrong_at,
        last_attempt_at = excluded.last_attempt_at,
        wrong_count = excluded.wrong_count,
        retest_pass_count = excluded.retest_pass_count,
        consecutive_correct = excluded.consecutive_correct,
        next_retest_at = excluded.next_retest_at,
        status = excluded.status,
        last_exam_item_id = COALESCE(excluded.last_exam_item_id, mistake_records.last_exam_item_id),
        history_json = excluded.history_json,
        updated_at = excluded.updated_at
    `).run(
      `mst-${userId.slice(0, 8)}-${questionId}`,
      userId,
      courseId,
      questionId,
      firstWrong.attempted_at,
      lastWrong.attempted_at,
      lastAttempt.attempted_at,
      wrongIndices.length,
      afterLastWrong.length,
      consecutiveCorrect,
      qRow?.textbook_ref || '',
      nextRetestAt,
      status,
      lastExamItemId || lastWrong.exam_item_id || null,
      JSON.stringify(history),
      nowIso()
    );
  });
}

/**
 * Multi-factor mastery calculation for a single Knowledge Point scoped strictly to `userId`.
 */
export function recomputeSingleKnowledgePointMastery(kpId: string, userId: string): MasteryDetail | null {
  if (!userId) {
    throw new Error('recomputeSingleKnowledgePointMastery 必须提供有效的 userId');
  }
  const kp = db
    .prepare(`
      SELECT kp.id, kp.course_id, kp.chapter_id, kp.name,
             ucp.last_studied_at AS user_studied_at, ucp.mastery_score AS user_ch_mastery
      FROM knowledge_points kp
      LEFT JOIN user_chapter_progress ucp ON kp.chapter_id = ucp.chapter_id AND ucp.user_id = ?
      WHERE kp.id = ?
    `)
    .get(userId, kpId) as
    | {
        id: string;
        course_id: string;
        chapter_id: string | null;
        name: string;
        user_studied_at: string | null;
        user_ch_mastery: number | null;
      }
    | undefined;

  if (!kp) return null;

  const linkedQs = db
    .prepare(`
      SELECT qkp.question_id
      FROM question_knowledge_points qkp
      JOIN questions q ON qkp.question_id = q.id
      WHERE qkp.kp_id = ?
        AND qkp.status = 'confirmed'
        AND COALESCE(q.scope_status, 'in_scope') != 'out_of_scope'
        AND COALESCE(q.quality_status, 'unverified') != 'disabled'
        AND (q.owner_user_id IS NULL OR q.owner_user_id = ?)
    `)
    .all(kpId, userId) as Array<{ question_id: string }>;

  const totalLinkedQuestions = linkedQs.length;
  const linkedQIds = linkedQs.map((r) => r.question_id);

  let attempts: Array<{
    question_id: string;
    score_ratio: number;
    is_correct: number;
    difficulty: string;
    attempted_at: string;
  }> = [];

  if (linkedQIds.length > 0) {
    const placeholders = linkedQIds.map(() => '?').join(',');
    attempts = db
      .prepare(`
        SELECT question_id, score_ratio, is_correct, difficulty, attempted_at
        FROM question_attempts
        WHERE user_id = ? AND question_id IN (${placeholders})
          AND grading_status IN ('graded', 'manual_graded')
          AND is_correct IS NOT NULL
        ORDER BY attempted_at ASC
      `)
      .all(userId, ...linkedQIds) as typeof attempts;
  }

  const chapterStudied = Boolean((kp.user_studied_at && kp.user_studied_at.length > 0) || (kp.user_ch_mastery && kp.user_ch_mastery > 0));

  if (attempts.length === 0) {
    const status: MasteryStatus = chapterStudied ? 'learned_unpracticed' : 'unlearned';
    const detail: MasteryDetail = {
      masteryLevel: 0,
      masteryStatus: status,
      coverageRate: 0,
      accuracyRate: 0,
      rawAccuracyRate: 0,
      distinctQuestionsPracticed: 0,
      totalLinkedQuestions,
      effectiveAttempts: 0,
      rawAttempts: 0,
      wrongCount: 0,
      consecutiveCorrect: 0,
      daysSinceLastPractice: null,
      spacedRetestPassed: false,
      explanation:
        status === 'learned_unpracticed'
          ? '已学习对应章节，但暂无做题记录，掌握度暂为 0%（需做题检验）。'
          : '暂无学习与做题记录。',
      nextReviewAt: null,
    };
    persistUserKpMastery(userId, kp.course_id, kpId, detail, null);
    return detail;
  }

  const nowMs = Date.now();
  const seenPerQuestion = new Map<string, { count: number; lastTs: number }>();
  const distinctQs = new Set<string>();

  let weightedScoreSum = 0;
  let totalWeight = 0;
  let effectiveAttempts = 0;
  let wrongCount = 0;
  let rawScoreSum = 0;
  let firstCorrectTs: number | null = null;
  let spacedRetestPassed = false;

  for (let i = 0; i < attempts.length; i++) {
    const a = attempts[i];
    const ts = new Date(a.attempted_at).getTime() || nowMs;
    distinctQs.add(a.question_id);
    rawScoreSum += a.score_ratio;
    if (a.is_correct === 0) wrongCount += 1;
    else {
      if (firstCorrectTs === null) firstCorrectTs = ts;
      else if (ts - firstCorrectTs >= 20 * 3600 * 1000) spacedRetestPassed = true;
    }

    const prev = seenPerQuestion.get(a.question_id);
    let repeatFactor = 1.0;
    if (prev) {
      const hoursApart = (ts - prev.lastTs) / 3600000;
      if (hoursApart < 12) {
        const rep = prev.count;
        repeatFactor = rep === 1 ? 0.35 : rep === 2 ? 0.15 : 0.05;
      } else {
        repeatFactor = 0.85;
      }
      prev.count += 1;
      prev.lastTs = ts;
    } else {
      seenPerQuestion.set(a.question_id, { count: 1, lastTs: ts });
    }

    const diffWeight = DIFFICULTY_WEIGHT[a.difficulty] ?? 1.0;
    const recencyWeight = 0.55 + 0.9 * ((i + 1) / attempts.length);
    const w = repeatFactor * diffWeight * recencyWeight;

    weightedScoreSum += a.score_ratio * w;
    totalWeight += w;
    effectiveAttempts += repeatFactor;
  }

  let consecutiveCorrect = 0;
  for (let i = attempts.length - 1; i >= 0; i--) {
    if (attempts[i].is_correct === 1) consecutiveCorrect += 1;
    else break;
  }

  const lastAttempt = attempts[attempts.length - 1];
  const lastTs = new Date(lastAttempt.attempted_at).getTime() || nowMs;
  const daysSinceLastPractice = Math.max(0, (nowMs - lastTs) / 86400000);

  const weightedAccuracy = totalWeight > 0 ? weightedScoreSum / totalWeight : 0;
  const rawAccuracy = rawScoreSum / attempts.length;
  const distinctCount = distinctQs.size;

  const coverageRate =
    totalLinkedQuestions > 0 ? Math.min(100, Math.round((distinctCount / totalLinkedQuestions) * 100)) : 0;

  const distinctFactor = Math.min(1, 1 - Math.exp(-0.55 * distinctCount));
  const volumeFactor = Math.min(1, effectiveAttempts / 4.5);
  const evidenceFactor = Math.min(1, distinctFactor * 0.7 + volumeFactor * 0.3);

  const streakBonus = Math.min(6, consecutiveCorrect * 1.5);
  const errorRatio = wrongCount / attempts.length;
  const errorPenalty = consecutiveCorrect >= 3 ? errorRatio * 5 : errorRatio * 14;

  let decayFactor = 1.0;
  const decayHalfLife = spacedRetestPassed ? 14 : 7;
  if (daysSinceLastPractice > 3) {
    decayFactor = Math.max(0.68, Math.exp(-((daysSinceLastPractice - 3) / decayHalfLife) * 0.35));
  }

  let rawMastery = (weightedAccuracy * 100 * evidenceFactor + streakBonus - errorPenalty) * decayFactor;

  if (distinctCount === 1) rawMastery = Math.min(rawMastery, 45);
  else if (distinctCount === 2) rawMastery = Math.min(rawMastery, 68);
  else if (distinctCount === 3 && !spacedRetestPassed) rawMastery = Math.min(rawMastery, 82);

  const masteryLevel = Math.max(0, Math.min(100, Math.round(rawMastery)));

  let masteryStatus: MasteryStatus;
  if (daysSinceLastPractice >= 5 && weightedAccuracy >= 0.7 && distinctCount >= 2) {
    masteryStatus = 'needs_review';
  } else if (weightedAccuracy < 0.6 || (wrongCount >= 2 && consecutiveCorrect === 0)) {
    masteryStatus = 'weak_focus';
  } else if (masteryLevel >= 82 && distinctCount >= 4 && consecutiveCorrect >= 3) {
    masteryStatus = 'proficient';
  } else if (masteryLevel >= 65 && distinctCount >= 3) {
    masteryStatus = 'basic_mastery';
  } else {
    masteryStatus = 'initial_understanding';
  }

  const reviewDays =
    masteryStatus === 'weak_focus'
      ? 1
      : masteryStatus === 'initial_understanding'
        ? 2
        : masteryStatus === 'basic_mastery'
          ? 4
          : masteryStatus === 'proficient'
            ? 7
            : 1;
  const nextReviewAt = new Date(lastTs + reviewDays * 86400000).toISOString();

  const parts: string[] = [
    `已练 ${distinctCount} 道不同题（有效练习 ${effectiveAttempts.toFixed(1)} 次）`,
    `近期加权得分率 ${Math.round(weightedAccuracy * 100)}%`,
  ];
  if (distinctCount === 1) parts.push('仅练1题，上限45%');
  if (consecutiveCorrect >= 2) parts.push(`连续答对 ${consecutiveCorrect} 次`);
  if (daysSinceLastPractice >= 5) parts.push(`已 ${Math.floor(daysSinceLastPractice)} 天未复习，建议复测`);
  if (spacedRetestPassed) parts.push('已通过间隔复测');

  const detail: MasteryDetail = {
    masteryLevel,
    masteryStatus,
    coverageRate,
    accuracyRate: Math.round(weightedAccuracy * 100),
    rawAccuracyRate: Math.round(rawAccuracy * 100),
    distinctQuestionsPracticed: distinctCount,
    totalLinkedQuestions,
    effectiveAttempts: Number(effectiveAttempts.toFixed(2)),
    rawAttempts: attempts.length,
    wrongCount,
    consecutiveCorrect,
    daysSinceLastPractice: Number(daysSinceLastPractice.toFixed(1)),
    spacedRetestPassed,
    explanation: parts.join(' · '),
    nextReviewAt,
  };

  persistUserKpMastery(userId, kp.course_id, kpId, detail, lastAttempt.attempted_at);
  return detail;
}

function persistUserKpMastery(
  userId: string,
  courseId: string,
  kpId: string,
  d: MasteryDetail,
  lastPracticedAt: string | null
): void {
  const now = nowIso();
  runInTransaction(() => {
    db.prepare(`
      INSERT INTO user_kp_mastery
        (user_id, kp_id, course_id, mastery_level, mastery_status, mastery_detail_json, coverage_rate, accuracy_rate, practiced_count, wrong_count, consecutive_correct, distinct_questions_practiced, total_effective_attempts, last_practiced_at, next_review_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, kp_id) DO UPDATE SET
        mastery_level = excluded.mastery_level,
        mastery_status = excluded.mastery_status,
        mastery_detail_json = excluded.mastery_detail_json,
        coverage_rate = excluded.coverage_rate,
        accuracy_rate = excluded.accuracy_rate,
        practiced_count = excluded.practiced_count,
        wrong_count = excluded.wrong_count,
        consecutive_correct = excluded.consecutive_correct,
        distinct_questions_practiced = excluded.distinct_questions_practiced,
        total_effective_attempts = excluded.total_effective_attempts,
        last_practiced_at = CASE WHEN excluded.practiced_count = 0 THEN '' ELSE COALESCE(NULLIF(excluded.last_practiced_at, ''), user_kp_mastery.last_practiced_at) END,
        next_review_at = CASE WHEN excluded.practiced_count = 0 THEN '' ELSE COALESCE(NULLIF(excluded.next_review_at, ''), user_kp_mastery.next_review_at) END,
        updated_at = excluded.updated_at
    `).run(
      userId,
      kpId,
      courseId,
      d.masteryLevel,
      d.masteryStatus,
      JSON.stringify(d),
      d.coverageRate,
      d.accuracyRate,
      d.rawAttempts,
      d.wrongCount,
      d.consecutiveCorrect,
      d.distinctQuestionsPracticed,
      d.effectiveAttempts,
      lastPracticedAt || '',
      d.nextReviewAt || '',
      now
    );
  });
}

export function recomputeCourseMastery(courseId: string, userId: string): { updatedKPs: number; avgMastery: number } {
  if (!userId) {
    throw new Error('recomputeCourseMastery 必须提供有效的 userId');
  }
  const kps = db
    .prepare('SELECT id FROM knowledge_points WHERE course_id = ?')
    .all(courseId) as Array<{ id: string }>;

  let sum = 0;
  for (const kp of kps) {
    const d = recomputeSingleKnowledgePointMastery(kp.id, userId);
    sum += d?.masteryLevel || 0;
  }

  return {
    updatedKPs: kps.length,
    avgMastery: kps.length > 0 ? Math.round(sum / kps.length) : 0,
  };
}

/**
 * Recompute KP mastery for every user who has attempts or mastery records in this course (admin repair helper).
 */
export function recomputeCourseMasteryForAllUsers(courseId: string): { usersUpdated: number; updatedKPs: number } {
  const userRows = db
    .prepare(`
      SELECT DISTINCT user_id FROM question_attempts WHERE course_id = ?
      UNION
      SELECT DISTINCT user_id FROM user_kp_mastery WHERE course_id = ?
    `)
    .all(courseId, courseId) as Array<{ user_id: string }>;

  let updatedKPs = 0;
  for (const r of userRows) {
    if (!r.user_id) continue;
    const res = recomputeCourseMastery(courseId, r.user_id);
    updatedKPs = res.updatedKPs;
  }
  return { usersUpdated: userRows.length, updatedKPs };
}

/**
 * After KP link changes (confirm, reject, manual edit, revoke, batch match),
 * recalculate personal KP mastery ONLY for affected users from their own valid historical attempts.
 * Never mixes accounts and never duplicates attempt counts.
 */
export function syncLearningDataAfterKpLinkChange(
  courseId: string,
  options?: { questionIds?: string[]; userId?: string; isPrivateOnly?: boolean }
): { usersUpdated: number; updatedKPs: number } {
  if (options?.isPrivateOnly && options.userId) {
    const res = recomputeCourseMastery(courseId, options.userId);
    return { usersUpdated: 1, updatedKPs: res.updatedKPs };
  }

  const qIds = Array.from(new Set((options?.questionIds || []).filter(Boolean)));
  let userIds: string[];

  if (qIds.length > 0 && qIds.length <= 200) {
    const placeholders = qIds.map(() => '?').join(',');
    const rows = db
      .prepare(`
        SELECT DISTINCT user_id FROM question_attempts
        WHERE course_id = ? AND question_id IN (${placeholders})
        UNION
        SELECT DISTINCT user_id FROM user_kp_mastery
        WHERE course_id = ?
      `)
      .all(courseId, ...qIds, courseId) as Array<{ user_id: string }>;
    userIds = rows.map((r) => r.user_id).filter(Boolean);
  } else {
    const rows = db
      .prepare(`
        SELECT DISTINCT user_id FROM question_attempts WHERE course_id = ?
        UNION
        SELECT DISTINCT user_id FROM user_kp_mastery WHERE course_id = ?
      `)
      .all(courseId, courseId) as Array<{ user_id: string }>;
    userIds = rows.map((r) => r.user_id).filter(Boolean);
  }

  if (options?.userId && !userIds.includes(options.userId)) {
    // Only add if user has any attempts or mastery rows in this course
    const hasHistory = db
      .prepare('SELECT 1 FROM question_attempts WHERE user_id = ? AND course_id = ? LIMIT 1')
      .get(options.userId, courseId);
    if (hasHistory) userIds.push(options.userId);
  }

  let updatedKPs = 0;
  for (const uidVal of userIds) {
    const res = recomputeCourseMastery(courseId, uidVal);
    updatedKPs = res.updatedKPs;
  }
  return { usersUpdated: userIds.length, updatedKPs };
}

/**
 * Cleanly delete an exam owned by `userId` and remove its orphaned question_attempts,
 * then resync that user's mistake_records and user_kp_mastery without touching any other user.
 */
export function deleteUserExamAndSync(userId: string, examId: string): boolean {
  if (!userId) {
    throw new Error('deleteUserExamAndSync 必须提供有效的 userId');
  }
  return runInTransaction(() => {
    const exam = db.prepare('SELECT id, course_id FROM exams WHERE id = ? AND user_id = ?').get(examId, userId) as
      | { id: string; course_id: string }
      | undefined;
    if (!exam) return false;

    const affectedQs = db
      .prepare(`
        SELECT DISTINCT question_id FROM exam_items WHERE exam_id = ?
        UNION
        SELECT DISTINCT question_id FROM question_attempts WHERE exam_id = ? AND user_id = ?
      `)
      .all(examId, examId, userId) as Array<{ question_id: string }>;

    db.prepare('DELETE FROM question_attempts WHERE exam_id = ? AND user_id = ?').run(examId, userId);
    db.prepare('DELETE FROM exams WHERE id = ? AND user_id = ?').run(examId, userId);

    const affectedKpIds = new Set<string>();
    for (const q of affectedQs) {
      syncMistakeRecordForQuestion(userId, exam.course_id, q.question_id, null);
      for (const kpId of getConfirmedKpIdsForQuestion(q.question_id)) {
        affectedKpIds.add(kpId);
      }
    }
    for (const kpId of affectedKpIds) {
      recomputeSingleKnowledgePointMastery(kpId, userId);
    }
    return true;
  });
}

export function defaultEmptyMastery(totalLinkedQuestions = 0): MasteryDetail {
  return {
    masteryLevel: 0,
    masteryStatus: 'unlearned',
    coverageRate: 0,
    accuracyRate: 0,
    rawAccuracyRate: 0,
    distinctQuestionsPracticed: 0,
    totalLinkedQuestions,
    effectiveAttempts: 0,
    rawAttempts: 0,
    wrongCount: 0,
    consecutiveCorrect: 0,
    daysSinceLastPractice: null,
    spacedRetestPassed: false,
    explanation: '暂无学习与做题记录。',
    nextReviewAt: null,
  };
}

export function getMasteryDetailFromRow(row: Record<string, unknown> | undefined | null): MasteryDetail {
  if (!row || (row.ukm_kp_id === null && row.kp_id === undefined && row.user_id === undefined)) {
    return defaultEmptyMastery();
  }
  const parsed = safeJsonParse<Partial<MasteryDetail>>(String(row.mastery_detail_json || '{}'), {});
  return {
    masteryLevel: Number(row.mastery_level || 0),
    masteryStatus: (String(row.mastery_status || 'unlearned') as MasteryStatus),
    coverageRate: Number(row.coverage_rate || 0),
    accuracyRate: Number(row.accuracy_rate || 0),
    rawAccuracyRate: parsed.rawAccuracyRate ?? Number(row.accuracy_rate || 0),
    distinctQuestionsPracticed: Number(row.distinct_questions_practiced || 0),
    totalLinkedQuestions: parsed.totalLinkedQuestions ?? 0,
    effectiveAttempts: Number(row.total_effective_attempts || 0),
    rawAttempts: Number(row.practiced_count || 0),
    wrongCount: Number(row.wrong_count || 0),
    consecutiveCorrect: Number(row.consecutive_correct || 0),
    daysSinceLastPractice: parsed.daysSinceLastPractice ?? null,
    spacedRetestPassed: Boolean(parsed.spacedRetestPassed),
    explanation: parsed.explanation || '暂无学习与做题记录。',
    nextReviewAt: row.next_review_at ? String(row.next_review_at) : null,
  };
}

/**
 * Public domain query returning a user's per-knowledge-point mastery list for a course.
 */
export function listPersonalMasteryForCourse(userId: string, courseId: string, limit = 50) {
  if (!userId) {
    throw new Error('listPersonalMasteryForCourse 必须提供有效的 userId');
  }
  const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
  return db
    .prepare(`
      SELECT kp.id, kp.name, kp.importance, kp.scope_status,
             COALESCE(ukm.mastery_level, 0) AS mastery_level,
             COALESCE(ukm.mastery_status, 'unlearned') AS mastery_status,
             COALESCE(ukm.coverage_rate, 0) AS coverage_rate,
             COALESCE(ukm.accuracy_rate, 0) AS accuracy_rate,
             COALESCE(ukm.practiced_count, 0) AS practiced_count
      FROM knowledge_points kp
      LEFT JOIN user_kp_mastery ukm ON kp.id = ukm.kp_id AND ukm.user_id = ?
      WHERE kp.course_id = ? AND kp.scope_status != 'excluded'
      ORDER BY COALESCE(ukm.mastery_level, 0) ASC
      LIMIT ?
    `)
    .all(userId, courseId, safeLimit);
}
