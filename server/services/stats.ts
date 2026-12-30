import { db } from '../db.ts';
import { computeStreakDays, getShanghaiDate } from './time.ts';

export interface CoursePersonalStats {
  totalAttempts: number;
  todayAttempts: number;
  correctAttempts: number;
  overallAccuracyRate: number | null; // null when 0 attempts -> UI shows "暂无数据"
  distinctQuestionsPracticed: number;
  inScopeQuestionCount: number;
  bankCompletionRate: number;
  byTypeAccuracy: Array<{
    type: string;
    attempts: number;
    correct: number;
    accuracyRate: number | null;
  }>;
  byChapterAccuracy: Array<{
    chapterId: string | null;
    chapterTitle: string;
    attempts: number;
    correct: number;
    accuracyRate: number | null;
  }>;
  kpStats: {
    total: number;
    highCount: number;
    masteredCount: number;
    weakCount: number;
    unlearnedCount: number;
    needsReviewCount: number;
    practicedCount: number;
    coverageRate: number;
    avgMastery: number;
  };
  mistakeStats: {
    activeCount: number;
    reviewingCount: number;
    unresolvedCount: number;
    graduatedCount: number;
    dueRetestCount: number;
  };
  mockStats: {
    count: number;
    gradedCount: number;
    avgScore: number | null;
    bestScore: number | null;
    avgPercent: number | null;
    bestPercent: number | null;
    latestMock: {
      id: string;
      title: string;
      earnedScore: number | null;
      totalScore: number;
      status: string;
      submittedAt: string;
    } | null;
  };
  memorizeStats: {
    totalCards: number;
    masteredCards: number;
    dueCards: number;
    completionRate: number;
  };
  studyTime: {
    todayMinutes: number;
    totalMinutes: number;
    streakDays: number;
  };
}

/**
 * Single source of truth for per-user course learning statistics.
 * Guarantees 100% isolation by userId, excludes pending_grade attempts from accuracy/mastery,
 * and computes all daily boundaries in Asia/Shanghai timezone.
 */
export function computeCoursePersonalStats(
  userId: string,
  courseId: string,
  nowInput?: Date
): CoursePersonalStats {
  const now = nowInput || new Date();
  const todayStr = getShanghaiDate(now);
  const nowIsoStr = now.toISOString();

  // 1. Attempts (strictly graded/manual_graded, never pending_grade)
  const attemptAgg = db
    .prepare(`
      SELECT
        COUNT(*) AS total_attempts,
        SUM(CASE WHEN COALESCE(NULLIF(shanghai_date, ''), substr(attempted_at, 1, 10)) = ? THEN 1 ELSE 0 END) AS today_attempts,
        SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct_attempts,
        COUNT(DISTINCT question_id) AS distinct_questions
      FROM question_attempts
      WHERE user_id = ? AND course_id = ? AND grading_status IN ('graded', 'manual_graded') AND is_correct IS NOT NULL
    `)
    .get(todayStr, userId, courseId) as {
      total_attempts: number;
      today_attempts: number;
      correct_attempts: number;
      distinct_questions: number;
    };

  const totalAttempts = Number(attemptAgg?.total_attempts || 0);
  const todayAttempts = Number(attemptAgg?.today_attempts || 0);
  const correctAttempts = Number(attemptAgg?.correct_attempts || 0);
  const distinctQuestionsPracticed = Number(attemptAgg?.distinct_questions || 0);
  const overallAccuracyRate = totalAttempts > 0 ? Math.round((correctAttempts / totalAttempts) * 100) : null;

  // Visible in-scope valid question bank count (public + current user's private questions; excludes out_of_scope & disabled)
  const inScopeQuestionCount = (
    db
      .prepare(`
        SELECT COUNT(*) AS c
        FROM questions
        WHERE course_id = ?
          AND COALESCE(scope_status, 'in_scope') != 'out_of_scope'
          AND COALESCE(quality_status, 'unverified') != 'disabled'
          AND (owner_user_id IS NULL OR owner_user_id = ?)
      `)
      .get(courseId, userId) as { c: number }
  ).c;

  const distinctInScopePracticed = (
    db
      .prepare(`
        SELECT COUNT(DISTINCT qa.question_id) AS c
        FROM question_attempts qa
        JOIN questions q ON qa.question_id = q.id
        WHERE qa.user_id = ? AND qa.course_id = ?
          AND qa.grading_status IN ('graded', 'manual_graded') AND qa.is_correct IS NOT NULL
          AND COALESCE(q.scope_status, 'in_scope') != 'out_of_scope'
          AND COALESCE(q.quality_status, 'unverified') != 'disabled'
          AND (q.owner_user_id IS NULL OR q.owner_user_id = ?)
      `)
      .get(userId, courseId, userId) as { c: number }
  ).c;

  const bankCompletionRate =
    inScopeQuestionCount > 0 ? Math.min(100, Math.round((distinctInScopePracticed / inScopeQuestionCount) * 100)) : 0;

  // 2. Accuracy by question type
  const byTypeRows = db
    .prepare(`
      SELECT q.type,
             COUNT(*) AS attempts,
             SUM(CASE WHEN qa.is_correct = 1 THEN 1 ELSE 0 END) AS correct
      FROM question_attempts qa
      JOIN questions q ON qa.question_id = q.id
      WHERE qa.user_id = ? AND qa.course_id = ?
        AND qa.grading_status IN ('graded', 'manual_graded') AND qa.is_correct IS NOT NULL
      GROUP BY q.type
      ORDER BY attempts DESC
    `)
    .all(userId, courseId) as Array<{ type: string; attempts: number; correct: number }>;

  const byTypeAccuracy = byTypeRows.map((r) => {
    const att = Number(r.attempts || 0);
    const cor = Number(r.correct || 0);
    return {
      type: r.type,
      attempts: att,
      correct: cor,
      accuracyRate: att > 0 ? Math.round((cor / att) * 100) : null,
    };
  });

  // 3. Accuracy by chapter
  const byChapterRows = db
    .prepare(`
      SELECT q.chapter_id,
             COALESCE(c.title, '未归属章节') AS chapter_title,
             COUNT(*) AS attempts,
             SUM(CASE WHEN qa.is_correct = 1 THEN 1 ELSE 0 END) AS correct
      FROM question_attempts qa
      JOIN questions q ON qa.question_id = q.id
      LEFT JOIN chapters c ON q.chapter_id = c.id
      WHERE qa.user_id = ? AND qa.course_id = ?
        AND qa.grading_status IN ('graded', 'manual_graded') AND qa.is_correct IS NOT NULL
      GROUP BY q.chapter_id
      ORDER BY COALESCE(c.idx, 999) ASC
    `)
    .all(userId, courseId) as Array<{ chapter_id: string | null; chapter_title: string; attempts: number; correct: number }>;

  const byChapterAccuracy = byChapterRows.map((r) => {
    const att = Number(r.attempts || 0);
    const cor = Number(r.correct || 0);
    return {
      chapterId: r.chapter_id,
      chapterTitle: r.chapter_title,
      attempts: att,
      correct: cor,
      accuracyRate: att > 0 ? Math.round((cor / att) * 100) : null,
    };
  });

  // 4. Knowledge point stats (strictly LEFT JOIN on user_id)
  const kpRows = db
    .prepare(`
      SELECT kp.id, kp.importance,
             COALESCE(ukm.mastery_level, 0) AS mastery_level,
             COALESCE(ukm.mastery_status, 'unlearned') AS mastery_status,
             COALESCE(ukm.distinct_questions_practiced, 0) AS distinct_questions_practiced
      FROM knowledge_points kp
      LEFT JOIN user_kp_mastery ukm ON kp.id = ukm.kp_id AND ukm.user_id = ?
      WHERE kp.course_id = ?
    `)
    .all(userId, courseId) as Array<{
      id: string;
      importance: string;
      mastery_level: number;
      mastery_status: string;
      distinct_questions_practiced: number;
    }>;

  const totalKps = kpRows.length;
  const highCount = kpRows.filter((k) => k.importance === 'high').length;
  const masteredCount = kpRows.filter((k) => k.mastery_status === 'proficient' || k.mastery_status === 'basic_mastery').length;
  const weakCount = kpRows.filter((k) => k.mastery_status === 'weak_focus').length;
  const unlearnedCount = kpRows.filter((k) => k.mastery_status === 'unlearned' || k.mastery_status === 'learned_unpracticed').length;
  const needsReviewCount = kpRows.filter((k) => k.mastery_status === 'needs_review').length;
  const practicedKpsCount = kpRows.filter((k) => Number(k.distinct_questions_practiced || 0) > 0).length;
  const avgMastery =
    totalKps > 0 ? Math.round(kpRows.reduce((s, k) => s + Number(k.mastery_level || 0), 0) / totalKps) : 0;
  const coverageRate = totalKps > 0 ? Math.round((practicedKpsCount / totalKps) * 100) : 0;

  // 5. Mistake stats (strictly from mistake_records by user_id)
  const mistakeAgg = db
    .prepare(`
      SELECT
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_cnt,
        SUM(CASE WHEN status = 'reviewing' THEN 1 ELSE 0 END) AS reviewing_cnt,
        SUM(CASE WHEN status != 'graduated' THEN 1 ELSE 0 END) AS unresolved_cnt,
        SUM(CASE WHEN status = 'graduated' THEN 1 ELSE 0 END) AS graduated_cnt,
        SUM(CASE WHEN status != 'graduated' AND (next_retest_at IS NULL OR next_retest_at <= ?) THEN 1 ELSE 0 END) AS due_cnt
      FROM mistake_records
      WHERE user_id = ? AND course_id = ?
    `)
    .get(nowIsoStr, userId, courseId) as Record<string, number>;

  // 6. Mock exam stats (strictly mode = 'mock_exam' and user_id = ?)
  const mockRows = db
    .prepare(`
      SELECT id, title, earned_score, total_score, status, started_at, submitted_at
      FROM exams
      WHERE user_id = ? AND course_id = ? AND mode = 'mock_exam'
      ORDER BY COALESCE(submitted_at, started_at) DESC
    `)
    .all(userId, courseId) as Array<{
      id: string;
      title: string;
      earned_score: number | null;
      total_score: number;
      status: string;
      started_at: string;
      submitted_at: string | null;
    }>;

  const gradedMocks = mockRows.filter(
    (m) => (m.status === 'graded' || m.status === 'partially_graded') && m.earned_score !== null
  );
  const avgScore =
    gradedMocks.length > 0
      ? Math.round((gradedMocks.reduce((s, m) => s + Number(m.earned_score || 0), 0) / gradedMocks.length) * 10) / 10
      : null;
  const bestScore =
    gradedMocks.length > 0 ? Math.max(...gradedMocks.map((m) => Number(m.earned_score || 0))) : null;
  const avgPercent =
    gradedMocks.length > 0
      ? Math.round(
          gradedMocks.reduce((s, m) => s + (Number(m.earned_score || 0) / Math.max(1, Number(m.total_score || 100))) * 100, 0) /
            gradedMocks.length
        )
      : null;
  const bestPercent =
    gradedMocks.length > 0
      ? Math.round(
          Math.max(
            ...gradedMocks.map((m) => (Number(m.earned_score || 0) / Math.max(1, Number(m.total_score || 100))) * 100)
          )
        )
      : null;
  const latestGradedMock = gradedMocks[0] || null;

  // 7. Memorize / Flashcards progress (strictly per user)
  const memAgg = db
    .prepare(`
      SELECT
        COUNT(*) AS total_cards,
        SUM(CASE WHEN mastery_state = 'mastered' THEN 1 ELSE 0 END) AS mastered_cards,
        SUM(CASE WHEN mastery_state != 'mastered' AND (next_review_at IS NULL OR next_review_at <= ?) THEN 1 ELSE 0 END) AS due_cards
      FROM flashcards
      WHERE user_id = ? AND course_id = ?
    `)
    .get(nowIsoStr, userId, courseId) as { total_cards: number; mastered_cards: number; due_cards: number };

  const totalCards = Number(memAgg?.total_cards || 0);
  const masteredCards = Number(memAgg?.mastered_cards || 0);
  const dueCards = Number(memAgg?.due_cards || 0);

  // 8. Study time & streak days (strictly per user, Asia/Shanghai)
  const studyAgg = db
    .prepare(`
      SELECT
        COALESCE(SUM(duration_seconds), 0) AS total_sec,
        COALESCE(SUM(CASE WHEN study_date = ? THEN duration_seconds ELSE 0 END), 0) AS today_sec
      FROM user_study_sessions
      WHERE user_id = ? AND course_id = ?
    `)
    .get(todayStr, userId, courseId) as { total_sec: number; today_sec: number };

  const activeDates = getUserActiveShanghaiDates(userId, courseId);
  const streakDays = computeStreakDays(activeDates, now);

  return {
    totalAttempts,
    todayAttempts,
    correctAttempts,
    overallAccuracyRate,
    distinctQuestionsPracticed,
    inScopeQuestionCount,
    bankCompletionRate,
    byTypeAccuracy,
    byChapterAccuracy,
    kpStats: {
      total: totalKps,
      highCount,
      masteredCount,
      weakCount,
      unlearnedCount,
      needsReviewCount,
      practicedCount: practicedKpsCount,
      coverageRate,
      avgMastery,
    },
    mistakeStats: {
      activeCount: Number(mistakeAgg?.active_cnt || 0),
      reviewingCount: Number(mistakeAgg?.reviewing_cnt || 0),
      unresolvedCount: Number(mistakeAgg?.unresolved_cnt || 0),
      graduatedCount: Number(mistakeAgg?.graduated_cnt || 0),
      dueRetestCount: Number(mistakeAgg?.due_cnt || 0),
    },
    mockStats: {
      count: mockRows.length,
      gradedCount: gradedMocks.length,
      avgScore,
      bestScore,
      avgPercent,
      bestPercent,
      latestMock: latestGradedMock
        ? {
            id: latestGradedMock.id,
            title: latestGradedMock.title,
            earnedScore: latestGradedMock.earned_score,
            totalScore: Number(latestGradedMock.total_score || 100),
            status: latestGradedMock.status,
            submittedAt: latestGradedMock.submitted_at || latestGradedMock.started_at,
          }
        : null,
    },
    memorizeStats: {
      totalCards,
      masteredCards,
      dueCards,
      completionRate: totalCards > 0 ? Math.round((masteredCards / totalCards) * 100) : 0,
    },
    studyTime: {
      todayMinutes: Math.round(Number(studyAgg?.today_sec || 0) / 60),
      totalMinutes: Math.round(Number(studyAgg?.total_sec || 0) / 60),
      streakDays,
    },
  };
}

/**
 * Collects all Shanghai dates (YYYY-MM-DD) where the given user had real learning activity.
 */
export function getUserActiveShanghaiDates(userId: string, courseId?: string): Set<string> {
  const dates = new Set<string>();
  const courseClause = courseId ? ' AND course_id = ?' : '';
  const bind = courseId ? [userId, courseId] : [userId];

  const attemptDates = db
    .prepare(
      `SELECT DISTINCT COALESCE(NULLIF(shanghai_date, ''), substr(attempted_at, 1, 10)) AS d, attempted_at
       FROM question_attempts
       WHERE user_id = ?${courseClause} AND grading_status IN ('graded', 'manual_graded')`
    )
    .all(...bind) as Array<{ d: string; attempted_at: string }>;
  for (const r of attemptDates) {
    dates.add(r.d && /^\d{4}-\d{2}-\d{2}$/.test(r.d) ? r.d : getShanghaiDate(r.attempted_at));
  }

  const sessionDates = db
    .prepare(`SELECT DISTINCT study_date AS d FROM user_study_sessions WHERE user_id = ?${courseClause} AND (duration_seconds > 0 OR questions_practiced > 0)`)
    .all(...bind) as Array<{ d: string }>;
  for (const r of sessionDates) {
    if (r.d) dates.add(r.d);
  }

  const reviewDates = db
    .prepare(`SELECT reviewed_at FROM flashcard_reviews WHERE user_id = ?${courseClause}`)
    .all(...bind) as Array<{ reviewed_at: string }>;
  for (const r of reviewDates) {
    if (r.reviewed_at) dates.add(getShanghaiDate(r.reviewed_at));
  }

  return dates;
}

/**
 * Global per-user summary across all courses (used by Command Center).
 */
export function computeGlobalPersonalStats(userId: string, nowInput?: Date) {
  const now = nowInput || new Date();
  const todayStr = getShanghaiDate(now);

  const attAgg = db
    .prepare(`
      SELECT
        COUNT(*) AS total_attempts,
        SUM(CASE WHEN COALESCE(NULLIF(shanghai_date, ''), substr(attempted_at, 1, 10)) = ? THEN 1 ELSE 0 END) AS today_attempts,
        SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct_attempts
      FROM question_attempts
      WHERE user_id = ? AND grading_status IN ('graded', 'manual_graded') AND is_correct IS NOT NULL
    `)
    .get(todayStr, userId) as { total_attempts: number; today_attempts: number; correct_attempts: number };

  const totalAttempts = Number(attAgg?.total_attempts || 0);
  const todayAttempts = Number(attAgg?.today_attempts || 0);
  const correctAttempts = Number(attAgg?.correct_attempts || 0);
  const overallAccuracyRate = totalAttempts > 0 ? Math.round((correctAttempts / totalAttempts) * 100) : null;

  const studyRow = db
    .prepare(`
      SELECT
        COALESCE(SUM(duration_seconds), 0) AS total_sec,
        COALESCE(SUM(CASE WHEN study_date = ? THEN duration_seconds ELSE 0 END), 0) AS today_sec
      FROM user_study_sessions
      WHERE user_id = ?
    `)
    .get(todayStr, userId) as { total_sec: number; today_sec: number };

  const streakDays = computeStreakDays(getUserActiveShanghaiDates(userId), now);

  return {
    totalAttempts,
    todayAttempts,
    correctAttempts,
    overallAccuracyRate,
    todayMinutes: Math.round(Number(studyRow?.today_sec || 0) / 60),
    totalMinutes: Math.round(Number(studyRow?.total_sec || 0) / 60),
    streakDays,
  };
}
