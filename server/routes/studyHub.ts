import { Router } from 'express';
import { db, uid, nowIso, safeJsonParse, withDbRetry, DEFAULT_BLUEPRINT, type ExamBlueprint } from '../db.ts';
import { getCourseMatchReport } from '../services/kpMatcher.ts';
import { analyzeBankHealth } from '../services/bankHealth.ts';
import { getMasteryDetailFromRow } from '../services/mastery.ts';
import { detectCourseProfile } from '../services/courseProfiles.ts';
import { getSpecialtiesForProfile } from '../services/specialtyPacks.ts';
import { chatJSON, STEM_SYSTEM_PROMPT } from '../services/llm.ts';
import { getReqUserId } from './auth.ts';
import {
  computeDaysUntilShanghai,
  getShanghaiDate,
  shiftShanghaiDate,
} from '../services/time.ts';
import { computeCoursePersonalStats, computeGlobalPersonalStats } from '../services/stats.ts';
import { assertFlashcardOwned, assertMistakeOwned, assertPlanTaskOwned } from '../services/permissions.ts';

const router = Router();

function computeDaysUntil(dateStr: string): number | null {
  return computeDaysUntilShanghai(dateStr);
}

// =========================================================================
// 1. 期末作战中心 (COMMAND CENTER — STRICTLY PER-USER PERSONAL METRICS)
// =========================================================================

router.get('/command-center', (req, res) => {
  const userId = getReqUserId(req);
  const courses = db
    .prepare("SELECT * FROM courses ORDER BY CASE WHEN exam_date = '' THEN 1 ELSE 0 END, exam_date ASC, updated_at DESC")
    .all() as Array<Record<string, unknown>>;

  const todayStr = getShanghaiDate();

  const courseSummaries = courses.map((c) => {
    const courseId = String(c.id);
    const examDate = String(c.exam_date || '');
    const daysLeft = computeDaysUntil(examDate);
    const bp = safeJsonParse<ExamBlueprint>(String(c.exam_blueprint || ''), DEFAULT_BLUEPRINT);
    const profileKey = detectCourseProfile(String(c.name));
    const personal = computeCoursePersonalStats(userId, courseId);

    const goalRow = db
      .prepare('SELECT target_score FROM user_course_goals WHERE user_id = ? AND course_id = ?')
      .get(userId, courseId) as { target_score: number } | undefined;
    const targetScore = goalRow ? Number(goalRow.target_score) : Number(c.target_score || 88);

    const kps = db
      .prepare(`
        SELECT kp.id, kp.name, kp.importance, kp.scope_status,
               ukm.kp_id AS ukm_kp_id, ukm.user_id,
               COALESCE(ukm.mastery_level, 0) AS mastery_level,
               COALESCE(ukm.mastery_status, 'unlearned') AS mastery_status,
               COALESCE(ukm.distinct_questions_practiced, 0) AS distinct_questions_practiced
        FROM knowledge_points kp
        LEFT JOIN user_kp_mastery ukm ON kp.id = ukm.kp_id AND ukm.user_id = ?
        WHERE kp.course_id = ?
      `)
      .all(userId, courseId) as Array<Record<string, unknown>>;

    const totalKps = personal.kpStats.total;
    const mustExamKps = kps.filter((k) => k.scope_status === 'must_exam' || k.importance === 'high');
    const unpracticedMustExam = mustExamKps.filter((k) => Number(k.distinct_questions_practiced || 0) === 0);
    const weakKps = kps.filter((k) => String(k.mastery_status) === 'weak_focus');
    const needsReviewKps = kps.filter((k) => String(k.mastery_status) === 'needs_review');

    const avgMastery = personal.kpStats.avgMastery;
    const syllabusCoverageRate = personal.kpStats.coverageRate;
    const practicedQuestionCount = personal.distinctQuestionsPracticed;
    const activeMistakes = personal.mistakeStats.unresolvedCount;
    const dueRetestMistakes = personal.mistakeStats.dueRetestCount;
    const dueFlashcards = personal.memorizeStats.dueCards;
    const latestMock = personal.mockStats.latestMock;

    // Latest real activity for this user on this course (attempt / chapter / exam)
    const lastAttemptRow = db
      .prepare(`
        SELECT qa.attempted_at AS ts, qa.is_correct, q.stem, q.type
        FROM question_attempts qa
        JOIN questions q ON qa.question_id = q.id
        WHERE qa.user_id = ? AND qa.course_id = ?
        ORDER BY qa.attempted_at DESC LIMIT 1
      `)
      .get(userId, courseId) as { ts: string; is_correct: number; stem: string; type: string } | undefined;

    const lastChapterRow = db
      .prepare(`
        SELECT ucp.last_studied_at AS ts, c.id AS chapter_id, c.title
        FROM user_chapter_progress ucp
        JOIN chapters c ON ucp.chapter_id = c.id
        WHERE ucp.user_id = ? AND ucp.course_id = ? AND ucp.last_studied_at != ''
        ORDER BY ucp.last_studied_at DESC LIMIT 1
      `)
      .get(userId, courseId) as { ts: string; chapter_id: string; title: string } | undefined;

    let lastActivityText = '尚未开始本科目复习';
    let lastActivityAt = '';
    let lastActivityTab = 'drill';
    let lastActivityParams: Record<string, unknown> = {};

    const attTs = lastAttemptRow?.ts || '';
    const chTs = lastChapterRow?.ts || '';
    if (attTs && attTs >= chTs) {
      const cleanStem = String(lastAttemptRow!.stem || '').replace(/[#*`$\n]/g, ' ').trim().slice(0, 26);
      lastActivityText = `刷题「${cleanStem}${cleanStem.length >= 26 ? '…' : ''}」`;
      lastActivityAt = attTs;
      lastActivityTab = 'drill';
    } else if (chTs) {
      lastActivityText = `精讲《${String(lastChapterRow!.title).slice(0, 22)}》`;
      lastActivityAt = chTs;
      lastActivityTab = 'textbook';
      lastActivityParams = { chapterId: lastChapterRow!.chapter_id };
    } else if (latestMock) {
      lastActivityText = `模考《${String(latestMock.title).slice(0, 20)}》`;
      lastActivityAt = String(latestMock.submittedAt || '');
      lastActivityTab = 'mock';
      lastActivityParams = { examId: String(latestMock.id) };
    }

    // Deterministic next-step recommendation
    let nextAction: { label: string; tab: string; params?: Record<string, unknown> };
    if (dueRetestMistakes > 0) {
      nextAction = { label: `复测 ${dueRetestMistakes} 道到期错题`, tab: 'mistakes' };
    } else if (unpracticedMustExam.length > 0) {
      const firstMust = unpracticedMustExam[0];
      nextAction = {
        label: `首攻必考点「${String(firstMust.name).slice(0, 14)}」`,
        tab: 'drill',
        params: { kpId: String(firstMust.id) },
      };
    } else if (weakKps.length > 0) {
      const firstWeak = weakKps[0];
      nextAction = {
        label: `突破薄弱点「${String(firstWeak.name).slice(0, 14)}」`,
        tab: 'drill',
        params: { kpId: String(firstWeak.id) },
      };
    } else if (dueFlashcards > 0) {
      nextAction = { label: `背诵 ${dueFlashcards} 张到期记忆卡`, tab: 'memorize' };
    } else if (!latestMock) {
      nextAction = { label: '做首套全真模拟卷摸底', tab: 'mock' };
    } else {
      nextAction = { label: '进入考前冲刺清单巩固', tab: 'sprint' };
    }

    const matchReport = getCourseMatchReport(courseId);
    const health = analyzeBankHealth(courseId);

    const urgencyFactor = daysLeft === null ? 1 : daysLeft <= 5 ? 1.8 : daysLeft <= 10 ? 1.4 : 1.0;
    const gapFactor = Math.max(0.3, (100 - avgMastery) / 100);
    const suggestedMinutes = Math.round(Math.max(30, Math.min(120, 45 * urgencyFactor * gapFactor)) / 5) * 5;

    return {
      courseId,
      name: String(c.name),
      profileKey,
      examDate,
      daysLeft,
      targetScore,
      examScopeSummary: String(c.exam_scope_summary || ''),
      blueprintTotalScore: bp.sections.reduce((s, x) => s + x.count * x.scorePerQuestion, 0),
      totalKps,
      syllabusCoverageRate,
      avgMastery,
      practicedQuestionCount,
      totalAttempts: personal.totalAttempts,
      todayAttempts: personal.todayAttempts,
      correctAttempts: personal.correctAttempts,
      overallAccuracyRate: personal.overallAccuracyRate,
      bankCompletionRate: personal.bankCompletionRate,
      inScopeQuestionCount: personal.inScopeQuestionCount,
      outOfScopeQuestionCount: health.outOfScopeQuestions,
      unpracticedMustExamCount: unpracticedMustExam.length,
      unpracticedMustExamList: unpracticedMustExam.slice(0, 6).map((k) => ({ id: String(k.id), name: String(k.name) })),
      weakKpCount: weakKps.length,
      weakKpList: weakKps.slice(0, 5).map((k) => ({
        id: String(k.id),
        name: String(k.name),
        mastery: Number(k.mastery_level || 0),
      })),
      masteredKpCount: personal.kpStats.masteredCount,
      unlearnedKpCount: personal.kpStats.unlearnedCount,
      needsReviewKpCount: needsReviewKps.length,
      activeMistakes,
      graduatedMistakes: personal.mistakeStats.graduatedCount,
      dueRetestMistakes,
      dueFlashcards,
      memorizeStats: personal.memorizeStats,
      studyMinutes: personal.studyTime.totalMinutes,
      todayStudyMinutes: personal.studyTime.todayMinutes,
      streakDays: personal.studyTime.streakDays,
      lastActivityText,
      lastActivityAt,
      lastActivityTab,
      lastActivityParams,
      nextAction,
      mockStats: personal.mockStats,
      latestMock: latestMock
        ? {
            id: latestMock.id,
            title: latestMock.title,
            earnedScore: Number(latestMock.earnedScore ?? 0),
            totalScore: latestMock.totalScore,
            status: latestMock.status,
            submittedAt: latestMock.submittedAt,
          }
        : null,
      bankCompletenessScore: health.completenessScore,
      kpAssociationRate: matchReport.associationRate,
      suggestedMinutes,
    };
  });

  const omittedMustExam = courseSummaries
    .flatMap((cs) =>
      cs.unpracticedMustExamList.map((k) => ({
        courseId: cs.courseId,
        courseName: cs.name,
        daysLeft: cs.daysLeft,
        kpId: k.id,
        kpName: k.name,
      }))
    );

  // Global latest activity for "继续上次学习" button
  const latestCourseAct = [...courseSummaries]
    .filter((cs) => Boolean(cs.lastActivityAt))
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0];

  const lastActivity = latestCourseAct
    ? {
        courseId: latestCourseAct.courseId,
        courseName: latestCourseAct.name,
        tab: latestCourseAct.lastActivityTab,
        label: `${latestCourseAct.name} · ${latestCourseAct.lastActivityText}`,
        timestamp: latestCourseAct.lastActivityAt,
        params: latestCourseAct.lastActivityParams,
      }
    : courseSummaries[0]
    ? {
        courseId: courseSummaries[0].courseId,
        courseName: courseSummaries[0].name,
        tab: courseSummaries[0].nextAction.tab,
        label: `${courseSummaries[0].name} · ${courseSummaries[0].nextAction.label}`,
        timestamp: '',
        params: courseSummaries[0].nextAction.params || {},
      }
    : null;

  const shanghaiToday = todayStr;
  const globalStats = computeGlobalPersonalStats(userId);

  const todayAiRow = db
    .prepare("SELECT COALESCE(SUM(total_tokens), 0) AS tokens, COALESCE(SUM(estimated_cost), 0) AS cost FROM ai_usage_logs WHERE user_id = ? AND shanghai_date = ? AND usage_source = 'provider_usage'")
    .get(userId, shanghaiToday) as { tokens: number; cost: number };

  // 7-day learning & accuracy trend (strictly Asia/Shanghai dates)
  const last7Dates = Array.from({ length: 7 }, (_, i) => shiftShanghaiDate(i - 6));
  const sessionByDate = new Map<string, { minutes: number; qs: number }>();
  const sessionRows = db
    .prepare('SELECT study_date, COALESCE(SUM(duration_seconds), 0) AS sec, COALESCE(SUM(questions_practiced), 0) AS qs FROM user_study_sessions WHERE user_id = ? AND study_date >= ? GROUP BY study_date')
    .all(userId, last7Dates[0]) as Array<{ study_date: string; sec: number; qs: number }>;
  for (const r of sessionRows) {
    sessionByDate.set(r.study_date, { minutes: Math.round((r.sec || 0) / 60), qs: Number(r.qs || 0) });
  }

  const attemptByDate = new Map<string, { total: number; correct: number }>();
  const attemptRows = db
    .prepare(`
      SELECT COALESCE(NULLIF(shanghai_date, ''), substr(attempted_at, 1, 10)) AS d,
             COUNT(*) AS total,
             SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct
      FROM question_attempts
      WHERE user_id = ? AND grading_status IN ('graded', 'manual_graded') AND is_correct IS NOT NULL
        AND COALESCE(NULLIF(shanghai_date, ''), substr(attempted_at, 1, 10)) >= ?
      GROUP BY COALESCE(NULLIF(shanghai_date, ''), substr(attempted_at, 1, 10))
    `)
    .all(userId, last7Dates[0]) as Array<{ d: string; total: number; correct: number }>;
  for (const r of attemptRows) {
    attemptByDate.set(r.d, { total: Number(r.total || 0), correct: Number(r.correct || 0) });
  }

  const daily7d = last7Dates.map((d) => {
    const sess = sessionByDate.get(d);
    const att = attemptByDate.get(d);
    const totalAtt = att?.total || 0;
    return {
      date: d,
      studyMinutes: sess?.minutes || 0,
      questionsPracticed: totalAtt,
      accuracyRate: totalAtt > 0 ? Math.round(((att?.correct || 0) / totalAtt) * 100) : null,
    };
  });

  const totalAllCourseMins = courseSummaries.reduce((s, c) => s + c.studyMinutes, 0);
  const courseTimeDistribution = courseSummaries.map((c) => ({
    courseId: c.courseId,
    courseName: c.name,
    profileKey: c.profileKey,
    studyMinutes: c.studyMinutes,
    practicedQuestionCount: c.practicedQuestionCount,
    sharePercent: totalAllCourseMins > 0 ? Math.round((c.studyMinutes / totalAllCourseMins) * 100) : 0,
  }));

  const mockScoreTrend = (
    db
      .prepare(`
        SELECT e.id, e.course_id, c.name AS course_name, e.title, e.earned_score, e.total_score, e.submitted_at
        FROM exams e
        JOIN courses c ON e.course_id = c.id
        WHERE e.user_id = ? AND e.mode = 'mock_exam' AND e.status IN ('graded', 'partially_graded') AND e.submitted_at IS NOT NULL
        ORDER BY e.submitted_at ASC
        LIMIT 10
      `)
      .all(userId) as Array<Record<string, unknown>>
  ).map((r) => {
    const earned = Number(r.earned_score || 0);
    const total = Math.max(1, Number(r.total_score || 100));
    return {
      examId: String(r.id),
      courseId: String(r.course_id),
      courseName: String(r.course_name),
      title: String(r.title),
      date: getShanghaiDate(String(r.submitted_at || '')),
      earnedScore: earned,
      totalScore: total,
      scorePercent: Math.round((earned / total) * 100),
    };
  });

  const plan = loadPlanByDate(userId, todayStr);
  const planTotal = plan?.tasks.length || 0;
  const planCompleted = plan ? plan.tasks.filter((t) => t.status === 'completed').length : 0;

  res.json({
    generatedAt: nowIso(),
    shanghaiDate: todayStr,
    user: req.user,
    studySummary: {
      todayMinutes: globalStats.todayMinutes,
      todayQuestions: globalStats.todayAttempts,
      totalAttempts: globalStats.totalAttempts,
      correctAttempts: globalStats.correctAttempts,
      overallAccuracyRate: globalStats.overallAccuracyRate,
      streakDays: globalStats.streakDays,
      todayPlanCompletionRate: planTotal > 0 ? Math.round((planCompleted / planTotal) * 100) : 0,
      totalMinutes: globalStats.totalMinutes,
      todayTokens: Number(todayAiRow?.tokens || 0),
      todayCost: Number(todayAiRow?.cost || 0),
    },
    lastActivity,
    courses: courseSummaries,
    omittedMustExam,
    todayPlan: plan,
    trends7d: {
      daily: daily7d,
      courseTimeDistribution,
      mockScoreTrend,
    },
  });
});

// =========================================================================
// 2. 个人学习时长与个人收藏/笔记 (STUDY TIME + BOOKMARKS & NOTES)
// =========================================================================

router.post('/study-time/ping', (req, res) => {
  const userId = getReqUserId(req);
  const { courseId, seconds = 60 } = (req.body || {}) as { courseId?: string; seconds?: number };
  if (!courseId) {
    res.status(400).json({ error: '缺少 courseId' });
    return;
  }
  const safeSec = Math.max(5, Math.min(300, Math.round(Number(seconds) || 60)));
  const studyDate = getShanghaiDate();

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO user_study_sessions (id, user_id, course_id, study_date, duration_seconds, questions_practiced, updated_at)
      VALUES (?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(user_id, course_id, study_date) DO UPDATE SET
        duration_seconds = duration_seconds + excluded.duration_seconds,
        updated_at = excluded.updated_at
    `).run(uid(), userId, courseId, studyDate, safeSec, nowIso());
  });
  res.json({ ok: true });
});

router.get('/bookmarks/course/:courseId', (req, res) => {
  const userId = getReqUserId(req);
  const { targetType } = req.query as { targetType?: string };
  const conds = ['user_id = ?', 'course_id = ?'];
  const params: string[] = [userId, req.params.courseId];
  if (targetType) {
    conds.push('target_type = ?');
    params.push(targetType);
  }
  const rows = db
    .prepare(`SELECT * FROM user_notes_bookmarks WHERE ${conds.join(' AND ')} ORDER BY updated_at DESC`)
    .all(...params) as Array<Record<string, unknown>>;

  res.json(
    rows.map((r) => ({
      id: String(r.id),
      courseId: String(r.course_id),
      targetType: String(r.target_type),
      targetId: String(r.target_id),
      isBookmarked: Boolean(r.is_bookmarked),
      noteMarkdown: String(r.note_markdown || ''),
      updatedAt: String(r.updated_at),
    }))
  );
});

router.put('/bookmarks', (req, res) => {
  const userId = getReqUserId(req);
  const { courseId, targetType, targetId, isBookmarked, noteMarkdown } = (req.body || {}) as {
    courseId?: string;
    targetType?: 'chapter' | 'question' | 'kp';
    targetId?: string;
    isBookmarked?: boolean;
    noteMarkdown?: string;
  };
  if (!courseId || !targetType || !targetId) {
    res.status(400).json({ error: '缺少 courseId / targetType / targetId' });
    return;
  }

  const now = nowIso();
  const existing = db
    .prepare('SELECT id, is_bookmarked, note_markdown FROM user_notes_bookmarks WHERE user_id = ? AND target_type = ? AND target_id = ?')
    .get(userId, targetType, targetId) as { id: string; is_bookmarked: number; note_markdown: string } | undefined;

  const nextFav = isBookmarked !== undefined ? (isBookmarked ? 1 : 0) : existing?.is_bookmarked || 0;
  const nextNote = noteMarkdown !== undefined ? noteMarkdown : existing?.note_markdown || '';

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO user_notes_bookmarks (id, user_id, course_id, target_type, target_id, is_bookmarked, note_markdown, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, target_type, target_id) DO UPDATE SET
        is_bookmarked = excluded.is_bookmarked,
        note_markdown = excluded.note_markdown,
        updated_at = excluded.updated_at
    `).run(existing?.id || uid(), userId, courseId, targetType, targetId, nextFav, nextNote, now);
  });

  res.json({ ok: true, isBookmarked: Boolean(nextFav), noteMarkdown: nextNote, updatedAt: now });
});

// =========================================================================
// 3. 每日复习计划引擎 (PER-USER DAILY STUDY PLAN)
// =========================================================================

function loadPlanByDate(userId: string, planDate: string) {
  const plan = db
    .prepare('SELECT * FROM study_plans WHERE user_id = ? AND plan_date = ?')
    .get(userId, planDate) as Record<string, unknown> | undefined;
  if (!plan) return null;
  const tasks = db
    .prepare(
      `SELECT t.*, c.name AS course_name
       FROM study_plan_tasks t
       JOIN courses c ON t.course_id = c.id
       WHERE t.plan_id = ?
       ORDER BY t.sort_order ASC`
    )
    .all(String(plan.id)) as Array<Record<string, unknown>>;

  return {
    id: String(plan.id),
    planDate: String(plan.plan_date),
    availableHours: Number(plan.available_hours || 4),
    priorityCourseId: String(plan.priority_course_id || ''),
    targetScores: safeJsonParse<Record<string, number>>(String(plan.target_scores_json || '{}'), {}),
    notes: String(plan.notes || ''),
    tasks: tasks.map((t) => ({
      id: String(t.id),
      planId: String(t.plan_id),
      courseId: String(t.course_id),
      courseName: String(t.course_name),
      taskType: String(t.task_type),
      title: String(t.title),
      description: String(t.description || ''),
      estimatedMinutes: Number(t.estimated_minutes || 30),
      targetTab: String(t.target_tab || 'drill'),
      targetParams: safeJsonParse<Record<string, unknown>>(String(t.target_params_json || '{}'), {}),
      priorityScore: Number(t.priority_score || 0),
      status: String(t.status),
      completedAt: t.completed_at ? String(t.completed_at) : null,
    })),
  };
}

router.get('/daily-plan', (req, res) => {
  const userId = getReqUserId(req);
  const dateStr = String(req.query.date || getShanghaiDate());
  res.json(loadPlanByDate(userId, dateStr));
});

router.post('/daily-plan/generate', (req, res) => {
  const userId = getReqUserId(req);
  const {
    availableHours = 4,
    priorityCourseId = '',
    targetScores = {},
    planDate = getShanghaiDate(),
    replanRemainingOnly = false,
  } = req.body as {
    availableHours?: number;
    priorityCourseId?: string;
    targetScores?: Record<string, number>;
    planDate?: string;
    replanRemainingOnly?: boolean;
  };

  const totalBudgetMinutes = Math.max(30, Math.min(720, Math.round(Number(availableHours) * 60)));

  // Persist per-user course target scores (never mutates shared courses table!)
  const now = nowIso();
  withDbRetry(() => {
    const upsertGoal = db.prepare(`
      INSERT INTO user_course_goals (user_id, course_id, target_score, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, course_id) DO UPDATE SET target_score = excluded.target_score, updated_at = excluded.updated_at
    `);
    for (const [cId, sc] of Object.entries(targetScores)) {
      if (typeof sc === 'number' && sc >= 60 && sc <= 100) {
        upsertGoal.run(userId, cId, Math.round(sc), now);
      }
    }
  });

  const yesterday = shiftShanghaiDate(-1, planDate);
  const yesterdayPlan = loadPlanByDate(userId, yesterday);
  const yesterdayTitles = new Set((yesterdayPlan?.tasks || []).map((t) => t.title));

  const existingToday = loadPlanByDate(userId, planDate);
  const keepCompleted = replanRemainingOnly && existingToday
    ? existingToday.tasks.filter((t) => t.status === 'completed')
    : [];
  const usedMinutes = keepCompleted.reduce((s, t) => s + t.estimatedMinutes, 0);
  let remainingBudget = Math.max(20, totalBudgetMinutes - usedMinutes);

  const courses = db.prepare('SELECT * FROM courses').all() as Array<Record<string, unknown>>;
  if (courses.length === 0) {
    res.status(400).json({ error: '暂无课程，无法生成今日复习计划' });
    return;
  }

  interface CandidateTask {
    courseId: string;
    courseName: string;
    taskType: string;
    title: string;
    description: string;
    estimatedMinutes: number;
    targetTab: string;
    targetParams: Record<string, unknown>;
    priorityScore: number;
  }

  const candidates: CandidateTask[] = [];

  for (const c of courses) {
    const courseId = String(c.id);
    const courseName = String(c.name);
    const profileKey = detectCourseProfile(courseName);
    const daysLeft = computeDaysUntil(String(c.exam_date || ''));
    const goalRow = db
      .prepare('SELECT target_score FROM user_course_goals WHERE user_id = ? AND course_id = ?')
      .get(userId, courseId) as { target_score: number } | undefined;
    const targetScore = Number(targetScores[courseId] ?? goalRow?.target_score ?? c.target_score ?? 88);

    const urgencyWeight =
      daysLeft === null ? 1.0 : daysLeft <= 3 ? 2.6 : daysLeft <= 7 ? 2.0 : daysLeft <= 12 ? 1.5 : 1.1;
    const userBoost = priorityCourseId === courseId ? 1.45 : 1.0;
    const scoreGoalBoost = targetScore >= 90 ? 1.15 : 1.0;
    const baseWeight = urgencyWeight * userBoost * scoreGoalBoost;

    const dueMistakes = (
      db
        .prepare("SELECT COUNT(*) AS c FROM mistake_records WHERE user_id = ? AND course_id = ? AND status != 'graduated' AND (next_retest_at IS NULL OR next_retest_at <= ?)")
        .get(userId, courseId, nowIso()) as { c: number }
    ).c;

    if (dueMistakes > 0) {
      const cnt = Math.min(10, dueMistakes);
      candidates.push({
        courseId,
        courseName,
        taskType: 'mistake_retest',
        title: `${courseName}：间隔复测 ${cnt} 道待攻克错题`,
        description: `到期需复测错题共 ${dueMistakes} 道，及时复测可防止同类丢分。`,
        estimatedMinutes: Math.max(15, Math.min(35, cnt * 3)),
        targetTab: 'mistakes',
        targetParams: { courseId, filter: 'due_retest' },
        priorityScore: 95 * baseWeight,
      });
    }

    const weakOrReviewKps = db
      .prepare(`
        SELECT kp.id, kp.name, kp.scope_status,
               COALESCE(ukm.mastery_level, 0) AS mastery_level,
               COALESCE(ukm.mastery_status, 'unlearned') AS mastery_status
        FROM knowledge_points kp
        LEFT JOIN user_kp_mastery ukm ON kp.id = ukm.kp_id AND ukm.user_id = ?
        WHERE kp.course_id = ? AND kp.scope_status != 'excluded'
          AND COALESCE(ukm.mastery_status, 'unlearned') IN ('weak_focus', 'needs_review', 'unlearned', 'learned_unpracticed')
        ORDER BY CASE COALESCE(ukm.mastery_status, 'unlearned') WHEN 'weak_focus' THEN 1 WHEN 'needs_review' THEN 2 WHEN 'learned_unpracticed' THEN 3 ELSE 4 END,
                 CASE kp.scope_status WHEN 'must_exam' THEN 1 WHEN 'high_freq' THEN 2 ELSE 3 END
        LIMIT 6
      `)
      .all(userId, courseId) as Array<{ id: string; name: string; mastery_level: number; mastery_status: string; scope_status: string }>;

    for (const kp of weakOrReviewKps.slice(0, 2)) {
      const isReview = kp.mastery_status === 'needs_review';
      const isWeak = kp.mastery_status === 'weak_focus';
      const title = isWeak
        ? `${courseName}：攻坚薄弱考点「${kp.name}」（专项刷 8 题）`
        : isReview
          ? `${courseName}：复测即将遗忘考点「${kp.name}」`
          : `${courseName}：突破未练必考点「${kp.name}」`;

      candidates.push({
        courseId,
        courseName,
        taskType: 'kp_drill',
        title,
        description: `当前掌握率 ${kp.mastery_level}%，点击直接进入该考点专项刷题。`,
        estimatedMinutes: 30,
        targetTab: 'drill',
        targetParams: { courseId, kpId: kp.id },
        priorityScore: (isWeak ? 90 : isReview ? 84 : 78) * baseWeight * (yesterdayTitles.has(title) ? 0.65 : 1),
      });
    }

    if (profileKey === 'xisixiang') {
      const t1 = `${courseName}：背诵 8 道高频简答题关键词并默写检验`;
      candidates.push({
        courseId,
        courseName,
        taskType: 'memorize',
        title: t1,
        description: '利用记忆卡片关键词挖空 + 默写模式，冲刺简答 30 分。',
        estimatedMinutes: 35,
        targetTab: 'memorize',
        targetParams: { courseId, mode: 'cloze' },
        priorityScore: 92 * baseWeight * (yesterdayTitles.has(t1) ? 0.7 : 1),
      });
      const t2 = `${courseName}：精练 1 套材料分析题（含 2 问）`;
      candidates.push({
        courseId,
        courseName,
        taskType: 'specialty',
        title: t2,
        description: '训练“理论匹配 + 结合材料分析”四步答题模板，拿下 30 分大题。',
        estimatedMinutes: 30,
        targetTab: 'specialty',
        targetParams: { courseId, specialtyId: 'xi_material' },
        priorityScore: 86 * baseWeight * (yesterdayTitles.has(t2) ? 0.65 : 1),
      });
    } else if (profileKey === 'network') {
      const specs = getSpecialtiesForProfile('network').filter((s) => s.group === '七大计算专项');
      const dayIdx = Math.floor(new Date(planDate).getTime() / 86400000) % specs.length;
      const picked = specs[dayIdx];
      if (picked) {
        candidates.push({
          courseId,
          courseName,
          taskType: 'specialty',
          title: `${courseName}：完成「${picked.title.replace(/^\d+\.\s*/, '')}」专项训练`,
          description: '对照核心公式与单位换算提醒，独立推导并限时自测。',
          estimatedMinutes: 35,
          targetTab: 'specialty',
          targetParams: { courseId, specialtyId: picked.id },
          priorityScore: 88 * baseWeight,
        });
      }
    } else if (profileKey === 'stl') {
      const t1 = `${courseName}：完成 5 道程序阅读写结果题（追踪容器与模板状态）`;
      candidates.push({
        courseId,
        courseName,
        taskType: 'specialty',
        title: t1,
        description: '程序阅读占 40 分，重点练模板特化、traits、map/set 与算法输出。',
        estimatedMinutes: 35,
        targetTab: 'specialty',
        targetParams: { courseId, specialtyId: 'stl_read' },
        priorityScore: 88 * baseWeight * (yesterdayTitles.has(t1) ? 0.72 : 1),
      });
    } else if (profileKey === 'uml') {
      const t1 = `${courseName}：独立完成 2 道核心分析建模题（用例图/类图/状态图）`;
      candidates.push({
        courseId,
        courseName,
        taskType: 'specialty',
        title: t1,
        description: '分析建模占 40 分，重点核对箭头方向、多重性与采分点（不含组件/部署/包图）。',
        estimatedMinutes: 35,
        targetTab: 'specialty',
        targetParams: { courseId, specialtyId: 'uml_class' },
        priorityScore: 88 * baseWeight * (yesterdayTitles.has(t1) ? 0.72 : 1),
      });
    }

    if (daysLeft !== null && daysLeft <= 10) {
      candidates.push({
        courseId,
        courseName,
        taskType: 'mock_exam',
        title: `${courseName}：限时整套模拟卷实战检测`,
        description: `距考试仅 ${daysLeft} 天，检验做题速度与考纲盲区。`,
        estimatedMinutes: 60,
        targetTab: 'mock',
        targetParams: { courseId },
        priorityScore: 76 * baseWeight,
      });
    }
  }

  candidates.sort((a, b) => b.priorityScore - a.priorityScore);
  const chosen: CandidateTask[] = [];
  const usedTitles = new Set(keepCompleted.map((t) => t.title));
  const perCourseCount = new Map<string, number>();

  const seenCourse = new Set<string>();
  for (const cand of candidates) {
    if (seenCourse.has(cand.courseId) || usedTitles.has(cand.title)) continue;
    if (cand.estimatedMinutes <= remainingBudget) {
      chosen.push(cand);
      remainingBudget -= cand.estimatedMinutes;
      seenCourse.add(cand.courseId);
      usedTitles.add(cand.title);
      perCourseCount.set(cand.courseId, 1);
    }
  }

  for (const cand of candidates) {
    if (usedTitles.has(cand.title)) continue;
    if ((perCourseCount.get(cand.courseId) || 0) >= 3) continue;
    if (cand.estimatedMinutes <= remainingBudget) {
      chosen.push(cand);
      remainingBudget -= cand.estimatedMinutes;
      usedTitles.add(cand.title);
      perCourseCount.set(cand.courseId, (perCourseCount.get(cand.courseId) || 0) + 1);
    }
  }

  const planId = existingToday?.id || uid();

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO study_plans (id, user_id, plan_date, available_hours, priority_course_id, target_scores_json, notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)
      ON CONFLICT(user_id, plan_date) DO UPDATE SET
        available_hours = excluded.available_hours,
        priority_course_id = excluded.priority_course_id,
        target_scores_json = excluded.target_scores_json,
        updated_at = excluded.updated_at
    `).run(planId, userId, planDate, availableHours, priorityCourseId, JSON.stringify(targetScores), now, now);

    if (replanRemainingOnly && existingToday) {
      db.prepare("DELETE FROM study_plan_tasks WHERE plan_id = ? AND status != 'completed'").run(planId);
    } else {
      db.prepare('DELETE FROM study_plan_tasks WHERE plan_id = ?').run(planId);
    }

    const insertTask = db.prepare(`
      INSERT INTO study_plan_tasks (id, plan_id, course_id, task_type, title, description, estimated_minutes, target_tab, target_params_json, priority_score, status, completed_at, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)
    `);

    const baseOrder = keepCompleted.length;
    chosen.forEach((t, i) => {
      insertTask.run(
        uid(),
        planId,
        t.courseId,
        t.taskType,
        t.title,
        t.description,
        t.estimatedMinutes,
        t.targetTab,
        JSON.stringify(t.targetParams),
        Math.round(t.priorityScore),
        baseOrder + i
      );
    });
  });

  res.status(201).json(loadPlanByDate(userId, planDate));
});

router.patch('/daily-plan/tasks/:taskId', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    assertPlanTaskOwned(req.params.taskId, userId);
    const { status } = req.body as { status?: 'pending' | 'in_progress' | 'completed' | 'rescheduled' | 'skipped' };
    if (!status) {
      res.status(400).json({ error: '缺少任务状态' });
      return;
    }
    const completedAt = status === 'completed' ? nowIso() : null;
    withDbRetry(() => {
      db.prepare('UPDATE study_plan_tasks SET status = ?, completed_at = ? WHERE id = ?').run(status, completedAt, req.params.taskId);
    });
    res.json({ ok: true, status, completedAt });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// 4. 背诵与记忆中心 (STRICTLY PER-USER FLASHCARDS & SM-2 PROGRESS)
// =========================================================================

router.post('/memorize/course/:courseId/sync', (req, res) => {
  const userId = getReqUserId(req);
  const courseId = req.params.courseId;
  const now = nowIso();
  let inserted = 0;

  const qs = db
    .prepare(`
      SELECT id, chapter_id, stem, answer, concise_answer, keywords_json, rubric_json, memory_tip, common_mistake, textbook_ref
      FROM questions
      WHERE course_id = ? AND scope_status != 'out_of_scope' AND type IN ('short_answer', 'analysis', 'fill_blank')
        AND (owner_user_id IS NULL OR owner_user_id = ?)
      LIMIT 150
    `)
    .all(courseId, userId) as Array<Record<string, unknown>>;

  const existingQIds = new Set(
    (
      db
        .prepare('SELECT question_id FROM flashcards WHERE user_id = ? AND course_id = ? AND question_id IS NOT NULL')
        .all(userId, courseId) as Array<{ question_id: string }>
    ).map((r) => r.question_id)
  );

  const insertCard = db.prepare(`
    INSERT INTO flashcards
      (id, user_id, course_id, chapter_id, kp_id, question_id, card_type, front, back_full, back_concise, keywords_json, rubric_json, memory_tip, common_mistake, textbook_ref, is_favorite, ease_factor, interval_days, repetitions, mastery_state, last_reviewed_at, next_review_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 2.5, 0, 0, 'new', NULL, ?, ?, ?)
  `);

  withDbRetry(() => {
    for (const q of qs) {
      const qId = String(q.id);
      if (existingQIds.has(qId)) continue;
      const answer = String(q.answer || '').trim();
      if (!answer) continue;
      let keywords = safeJsonParse<string[]>(String(q.keywords_json || '[]'), []);
      if (keywords.length === 0) {
        const phrases = answer
          .split(/[，。；、：\n！？（）()]+/)
          .map((s) => s.trim())
          .filter((s) => s.length >= 3 && s.length <= 14)
          .slice(0, 6);
        keywords = Array.from(new Set(phrases));
      }

      insertCard.run(
        uid(),
        userId,
        courseId,
        q.chapter_id ? String(q.chapter_id) : null,
        null,
        qId,
        'short_answer',
        String(q.stem),
        answer,
        String(q.concise_answer || answer.slice(0, 140)),
        JSON.stringify(keywords),
        String(q.rubric_json || '[]'),
        String(q.memory_tip || ''),
        String(q.common_mistake || ''),
        String(q.textbook_ref || ''),
        now,
        now,
        now
      );
      inserted += 1;
    }

    const kps = db
      .prepare("SELECT * FROM knowledge_points WHERE course_id = ? AND scope_status != 'excluded'")
      .all(courseId) as Array<Record<string, unknown>>;

    const existingKpIds = new Set(
      (
        db
          .prepare('SELECT kp_id FROM flashcards WHERE user_id = ? AND course_id = ? AND kp_id IS NOT NULL')
          .all(userId, courseId) as Array<{ kp_id: string }>
      ).map((r) => r.kp_id)
    );

    for (const kp of kps) {
      const kpId = String(kp.id);
      if (existingKpIds.has(kpId)) continue;
      const summary = String(kp.summary || '').trim();
      const formulas = String(kp.formulas || '').trim();
      if (!summary && !formulas) continue;
      const aliases = safeJsonParse<string[]>(String(kp.aliases_json || '[]'), []).slice(0, 6);

      insertCard.run(
        uid(),
        userId,
        courseId,
        kp.chapter_id ? String(kp.chapter_id) : null,
        kpId,
        null,
        formulas ? 'formula' : 'concept',
        `核心考点背诵：${kp.name}`,
        [summary, formulas ? `\n**核心公式**：\n${formulas}` : ''].filter(Boolean).join('\n'),
        summary,
        JSON.stringify(aliases),
        '[]',
        '',
        '',
        String(kp.textbook_ref || ''),
        now,
        now,
        now
      );
      inserted += 1;
    }
  });

  const total = (
    db.prepare('SELECT COUNT(*) AS c FROM flashcards WHERE user_id = ? AND course_id = ?').get(userId, courseId) as {
      c: number;
    }
  ).c;
  res.json({ ok: true, inserted, total });
});

router.get('/memorize/course/:courseId/cards', (req, res) => {
  const userId = getReqUserId(req);
  const { filter = 'all', cardType = 'all' } = req.query as Record<string, string | undefined>;
  const conds = ['user_id = ?', 'course_id = ?'];
  const params: string[] = [userId, req.params.courseId];

  if (cardType && cardType !== 'all') {
    conds.push('card_type = ?');
    params.push(cardType);
  }
  if (filter === 'unmastered') {
    conds.push("mastery_state != 'mastered'");
  } else if (filter === 'due') {
    conds.push('(next_review_at IS NULL OR next_review_at <= ?)');
    params.push(nowIso());
  } else if (filter === 'favorite') {
    conds.push('is_favorite = 1');
  }

  const rows = db
    .prepare(
      `SELECT * FROM flashcards WHERE ${conds.join(' AND ')}
       ORDER BY CASE mastery_state WHEN 'new' THEN 1 WHEN 'learning' THEN 2 WHEN 'review' THEN 3 ELSE 4 END, next_review_at ASC`
    )
    .all(...params) as Array<Record<string, unknown>>;

  res.json(
    rows.map((r) => ({
      id: String(r.id),
      courseId: String(r.course_id),
      chapterId: r.chapter_id ? String(r.chapter_id) : null,
      kpId: r.kp_id ? String(r.kp_id) : null,
      questionId: r.question_id ? String(r.question_id) : null,
      cardType: String(r.card_type),
      front: String(r.front),
      backFull: String(r.back_full),
      backConcise: String(r.back_concise || ''),
      keywords: safeJsonParse<string[]>(String(r.keywords_json || '[]'), []),
      rubric: safeJsonParse<string[]>(String(r.rubric_json || '[]'), []),
      memoryTip: String(r.memory_tip || ''),
      commonMistake: String(r.common_mistake || ''),
      textbookRef: String(r.textbook_ref || ''),
      isFavorite: Boolean(r.is_favorite),
      easeFactor: Number(r.ease_factor || 2.5),
      intervalDays: Number(r.interval_days || 0),
      repetitions: Number(r.repetitions || 0),
      masteryState: String(r.mastery_state),
      lastReviewedAt: r.last_reviewed_at ? String(r.last_reviewed_at) : null,
      nextReviewAt: r.next_review_at ? String(r.next_review_at) : null,
    }))
  );
});

router.post('/memorize/course/:courseId/cards', (req, res) => {
  const userId = getReqUserId(req);
  const { front, backFull, backConcise = '', keywords = [], memoryTip = '', commonMistake = '', textbookRef = '', cardType = 'concept' } = req.body as {
    front?: string;
    backFull?: string;
    backConcise?: string;
    keywords?: string[];
    memoryTip?: string;
    commonMistake?: string;
    textbookRef?: string;
    cardType?: string;
  };
  if (!front?.trim() || !backFull?.trim()) {
    res.status(400).json({ error: '请填写卡片正面问题与背面答案' });
    return;
  }
  const id = uid();
  const now = nowIso();
  withDbRetry(() => {
    db.prepare(`
      INSERT INTO flashcards
        (id, user_id, course_id, chapter_id, kp_id, question_id, card_type, front, back_full, back_concise, keywords_json, rubric_json, memory_tip, common_mistake, textbook_ref, is_favorite, ease_factor, interval_days, repetitions, mastery_state, last_reviewed_at, next_review_at, created_at, updated_at)
      VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, '[]', ?, ?, ?, 0, 2.5, 0, 0, 'new', NULL, ?, ?, ?)
    `).run(id, userId, req.params.courseId, cardType, front.trim(), backFull.trim(), backConcise.trim(), JSON.stringify(keywords), memoryTip.trim(), commonMistake.trim(), textbookRef.trim(), now, now, now);
  });
  res.status(201).json({ ok: true, id });
});

router.patch('/memorize/cards/:cardId/favorite', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { isFavorite } = req.body as { isFavorite?: boolean };
    assertFlashcardOwned(req.params.cardId, userId);
    withDbRetry(() => {
      db.prepare('UPDATE flashcards SET is_favorite = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(
        isFavorite ? 1 : 0,
        nowIso(),
        req.params.cardId,
        userId
      );
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.post('/memorize/cards/:cardId/review', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const card = assertFlashcardOwned(req.params.cardId, userId);

  const { rating = 3, mode = 'flip', userInput = '', useAiCheck = false } = req.body as {
    rating?: number;
    mode?: string;
    userInput?: string;
    useAiCheck?: boolean;
  };
  const safeRating = Math.max(1, Math.min(4, Math.round(Number(rating) || 3)));
  const keywords = safeJsonParse<string[]>(String(card.keywords_json || '[]'), []);

  const normInput = (userInput || '').replace(/\s+/g, '').toLowerCase();
  const matchedKeywords: string[] = [];
  const missingKeywords: string[] = [];
  if (userInput.trim() && keywords.length > 0) {
    for (const kw of keywords) {
      const cleanKw = kw.replace(/\s+/g, '').toLowerCase();
      if (cleanKw && normInput.includes(cleanKw)) matchedKeywords.push(kw);
      else missingKeywords.push(kw);
    }
  }

  let ease = Number(card.ease_factor || 2.5);
  let reps = Number(card.repetitions || 0);
  let intervalDays = Number(card.interval_days || 0);

  if (safeRating === 1) {
    reps = 0;
    intervalDays = 0.25;
    ease = Math.max(1.3, ease - 0.25);
  } else if (safeRating === 2) {
    reps = Math.max(1, reps);
    intervalDays = 1;
    ease = Math.max(1.3, ease - 0.1);
  } else if (safeRating === 3) {
    reps += 1;
    intervalDays = reps === 1 ? 1 : reps === 2 ? 2.5 : Math.min(10, intervalDays * ease * 0.85);
  } else {
    reps += 1;
    intervalDays = reps === 1 ? 2 : reps === 2 ? 4 : Math.min(14, intervalDays * ease);
    ease = Math.min(3.0, ease + 0.1);
  }

  const course = db.prepare('SELECT exam_date FROM courses WHERE id = ?').get(String(card.course_id)) as
    | { exam_date?: string }
    | undefined;
  const nowMs = Date.now();
  let nextMs = nowMs + intervalDays * 86400000;
  if (course?.exam_date) {
    const examMs = new Date(`${course.exam_date.slice(0, 10)}T09:00:00+08:00`).getTime();
    if (!Number.isNaN(examMs) && examMs > nowMs + 24 * 3600 * 1000) {
      const latestAllowed = examMs - 18 * 3600 * 1000;
      if (nextMs > latestAllowed) {
        nextMs = Math.max(nowMs + 4 * 3600 * 1000, latestAllowed);
      }
    }
  }

  const masteryState =
    safeRating === 1
      ? 'learning'
      : safeRating === 4 && reps >= 2
        ? 'mastered'
        : reps >= 1
          ? 'review'
          : 'learning';

  const now = nowIso();
  const nextReviewAt = new Date(nextMs).toISOString();

  withDbRetry(() => {
    db.prepare(`
      UPDATE flashcards
      SET ease_factor = ?, interval_days = ?, repetitions = ?, mastery_state = ?, last_reviewed_at = ?, next_review_at = ?, updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(ease, Number(intervalDays.toFixed(2)), reps, masteryState, now, nextReviewAt, now, String(card.id), userId);

    db.prepare(`
      INSERT INTO flashcard_reviews (id, user_id, card_id, course_id, mode, rating, user_input, matched_keywords_json, missing_keywords_json, ai_feedback, reviewed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)
    `).run(
      uid(),
      userId,
      String(card.id),
      String(card.course_id),
      mode,
      safeRating,
      userInput,
      JSON.stringify(matchedKeywords),
      JSON.stringify(missingKeywords),
      now
    );
  });

  res.json({
    ok: true,
    masteryState,
    intervalDays: Number(intervalDays.toFixed(2)),
    nextReviewAt,
    matchedKeywords,
    missingKeywords,
    useAiCheck,
  });
  } catch (err) {
    next(err);
  }
});

router.post('/memorize/cards/:cardId/ai-check', async (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const card = assertFlashcardOwned(req.params.cardId, userId);
    const { userInput = '' } = req.body as { userInput?: string };
    if (!userInput.trim()) {
      res.status(400).json({ error: '请先输入默写内容' });
      return;
    }

    const keywords = safeJsonParse<string[]>(String(card.keywords_json || '[]'), []);
    const result = await chatJSON<{
      scorePercent: number;
      matchedKeywords: string[];
      missingKeywords: string[];
      feedback: string;
    }>([
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `请检查学生对下面背诵题目的默写内容，指出命中的核心关键词、遗漏的关键词及纠错建议。
【问题】${card.front}
【标准答案】${card.back_full}
【核心关键词】${keywords.join('、') || '按标准答案核心得分词'}
【学生默写】${userInput}

严格返回 JSON：
{
  "scorePercent": 80,
  "matchedKeywords": ["命中词1"],
  "missingKeywords": ["遗漏词1"],
  "feedback": "简明点评与考场提分提醒（60~150字）"
}`,
      },
    ], { usageContext: { feature: 'memorize_check', courseId: String(card.course_id) } });

    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// 5. 错题本升级接口 (STRICTLY PER-USER MISTAKE RECORDS & SPACED RETEST)
// =========================================================================

router.get('/mistakes/course/:courseId', (req, res) => {
  const userId = getReqUserId(req);
  const { status = 'active_or_reviewing', category = 'all', dueOnly = '0' } = req.query as Record<
    string,
    string | undefined
  >;
  const conds = ['mr.user_id = ?', 'mr.course_id = ?'];
  const params: string[] = [userId, req.params.courseId];

  if (status === 'active_or_reviewing') {
    conds.push("mr.status != 'graduated'");
  } else if (status !== 'all') {
    conds.push('mr.status = ?');
    params.push(status);
  }
  if (category && category !== 'all') {
    conds.push('mr.error_category = ?');
    params.push(category);
  }
  if (dueOnly === '1') {
    conds.push('(mr.next_retest_at IS NULL OR mr.next_retest_at <= ?)');
    params.push(nowIso());
  }

  const rows = db
    .prepare(`
      SELECT mr.*, q.type, q.difficulty, q.stem, q.options_json, q.answer, q.explanation,
             q.knowledge_points_json, q.chapter_id, q.verified_status, q.verify_note, q.textbook_ref AS q_textbook_ref,
             q.sub_questions_json,
             c.title AS chapter_title,
             ei.user_answer, ei.earned_score, ei.max_score, ei.ai_feedback_markdown, ei.knowledge_review_markdown
      FROM mistake_records mr
      JOIN questions q ON mr.question_id = q.id
      LEFT JOIN chapters c ON q.chapter_id = c.id
      LEFT JOIN exam_items ei ON mr.last_exam_item_id = ei.id
      WHERE ${conds.join(' AND ')}
      ORDER BY CASE mr.status WHEN 'active' THEN 1 WHEN 'reviewing' THEN 2 ELSE 3 END,
               COALESCE(mr.next_retest_at, '9999') ASC, mr.wrong_count DESC
    `)
    .all(...params) as Array<Record<string, unknown>>;

  res.json(
    rows.map((r) => ({
      id: String(r.id),
      courseId: String(r.course_id),
      questionId: String(r.question_id),
      firstWrongAt: String(r.first_wrong_at),
      lastWrongAt: String(r.last_wrong_at),
      lastAttemptAt: String(r.last_attempt_at),
      wrongCount: Number(r.wrong_count || 1),
      retestPassCount: Number(r.retest_pass_count || 0),
      consecutiveCorrect: Number(r.consecutive_correct || 0),
      errorCategory: String(r.error_category || 'unclassified'),
      errorReason: String(r.error_reason || ''),
      textbookRef: String(r.textbook_ref || r.q_textbook_ref || ''),
      nextRetestAt: r.next_retest_at ? String(r.next_retest_at) : null,
      status: String(r.status),
      history: safeJsonParse(String(r.history_json || '[]'), []),
      lastUserAnswer: String(r.user_answer || ''),
      lastEarnedScore: r.earned_score !== null && r.earned_score !== undefined ? Number(r.earned_score) : null,
      lastMaxScore: r.max_score !== null && r.max_score !== undefined ? Number(r.max_score) : null,
      aiFeedbackMarkdown: String(r.ai_feedback_markdown || ''),
      knowledgeReviewMarkdown: String(r.knowledge_review_markdown || ''),
      chapterTitle: String(r.chapter_title || ''),
      question: {
        id: String(r.question_id),
        type: String(r.type),
        difficulty: String(r.difficulty),
        stem: String(r.stem),
        options: safeJsonParse<string[]>(String(r.options_json || '[]'), []),
        answer: String(r.answer),
        explanation: String(r.explanation || ''),
        knowledgePoints: safeJsonParse<string[]>(String(r.knowledge_points_json || '[]'), []),
        subQuestions: safeJsonParse(String(r.sub_questions_json || '[]'), []),
        verifiedStatus: String(r.verified_status || 'unverified'),
        verifyNote: String(r.verify_note || ''),
      },
    }))
  );
});

router.patch('/mistakes/:mistakeId', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    assertMistakeOwned(req.params.mistakeId, userId);

    const { errorCategory, errorReason, textbookRef, nextRetestAt, status } = req.body as {
      errorCategory?: string;
      errorReason?: string;
      textbookRef?: string;
      nextRetestAt?: string | null;
      status?: 'active' | 'reviewing' | 'graduated';
    };

    withDbRetry(() => {
      db.prepare(`
        UPDATE mistake_records
        SET error_category = COALESCE(?, error_category),
            error_reason = COALESCE(?, error_reason),
            textbook_ref = COALESCE(?, textbook_ref),
            next_retest_at = CASE WHEN ? = 1 THEN ? ELSE next_retest_at END,
            status = COALESCE(?, status),
            updated_at = ?
        WHERE id = ? AND user_id = ?
      `).run(
        errorCategory ?? null,
        errorReason ?? null,
        textbookRef ?? null,
        nextRetestAt !== undefined ? 1 : 0,
        nextRetestAt ?? null,
        status ?? null,
        nowIso(),
        req.params.mistakeId,
        userId
      );
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// 6. 考前冲刺中心 (SHARED SYLLABUS + STRICTLY PER-USER MISTAKES & MASTERY)
// =========================================================================

router.get('/sprint/course/:courseId', (req, res) => {
  const userId = getReqUserId(req);
  const courseId = req.params.courseId;
  const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(courseId) as Record<string, unknown> | undefined;
  if (!course) {
    res.status(404).json({ error: '课程不存在' });
    return;
  }

  const daysLeft = computeDaysUntil(String(course.exam_date || ''));
  const requestedMode = String(req.query.mode || 'auto');
  const effectiveMode: '7d' | '3d' | '1d' | '2h' =
    requestedMode === '7d' || requestedMode === '3d' || requestedMode === '1d' || requestedMode === '2h'
      ? requestedMode
      : daysLeft !== null && daysLeft <= 1
        ? '1d'
        : daysLeft !== null && daysLeft <= 3
          ? '3d'
          : '7d';

  const profileKey = detectCourseProfile(String(course.name));
  const specialties = getSpecialtiesForProfile(profileKey);

  const allKps = db
    .prepare(`
      SELECT kp.id, kp.name, kp.summary, kp.formulas, kp.textbook_ref, kp.scope_status, kp.importance,
             c.title AS chapter_title,
             ukm.kp_id AS ukm_kp_id, ukm.user_id,
             COALESCE(ukm.mastery_level, 0) AS mastery_level,
             COALESCE(ukm.mastery_status, 'unlearned') AS mastery_status,
             COALESCE(ukm.mastery_detail_json, '{}') AS mastery_detail_json,
             COALESCE(ukm.coverage_rate, 0) AS coverage_rate,
             COALESCE(ukm.accuracy_rate, 0) AS accuracy_rate,
             COALESCE(ukm.practiced_count, 0) AS practiced_count,
             COALESCE(ukm.wrong_count, 0) AS wrong_count,
             COALESCE(ukm.consecutive_correct, 0) AS consecutive_correct,
             COALESCE(ukm.distinct_questions_practiced, 0) AS distinct_questions_practiced,
             COALESCE(ukm.total_effective_attempts, 0) AS total_effective_attempts
      FROM knowledge_points kp
      LEFT JOIN user_kp_mastery ukm ON kp.id = ukm.kp_id AND ukm.user_id = ?
      LEFT JOIN chapters c ON kp.chapter_id = c.id
      WHERE kp.course_id = ? AND kp.scope_status != 'excluded'
      ORDER BY CASE kp.scope_status WHEN 'must_exam' THEN 1 WHEN 'high_freq' THEN 2 ELSE 3 END,
               COALESCE(ukm.mastery_level, 0) ASC
    `)
    .all(userId, courseId) as Array<Record<string, unknown>>;

  const mustKps = allKps.filter((k) => k.scope_status === 'must_exam' || k.importance === 'high');
  const unmasteredImportant = mustKps.filter((k) => Number(k.mastery_level || 0) < 70);
  const formulaKps = allKps.filter((k) => String(k.formulas || '').trim().length > 0);

  const personalMistakes = db
    .prepare(`
      SELECT mr.wrong_count, mr.error_category, mr.error_reason, mr.status, q.id AS question_id, q.type, q.stem, q.answer, q.concise_answer, q.common_mistake
      FROM mistake_records mr
      JOIN questions q ON mr.question_id = q.id
      WHERE mr.user_id = ? AND mr.course_id = ? AND mr.status != 'graduated'
      ORDER BY mr.wrong_count DESC, mr.last_wrong_at DESC
      LIMIT ?
    `)
    .all(userId, courseId, effectiveMode === '2h' ? 8 : effectiveMode === '1d' ? 15 : 25) as Array<Record<string, unknown>>;

  const highFreqPastExams = db
    .prepare(`
      SELECT id, type, stem, answer, concise_answer, common_mistake, source_basis, is_ai_generated
      FROM questions
      WHERE course_id = ? AND scope_status != 'out_of_scope' AND source = 'extracted_past_exam'
        AND (owner_user_id IS NULL OR owner_user_id = ?)
      ORDER BY CASE WHEN type IN ('calculation','modeling','material_analysis','code_reading','short_answer') THEN 1 ELSE 2 END
      LIMIT ?
    `)
    .all(courseId, userId, effectiveMode === '2h' ? 6 : effectiveMode === '1d' ? 12 : 20) as Array<Record<string, unknown>>;

  const keyPointMaterials = db
    .prepare("SELECT title, substr(raw_text, 1, 1500) AS excerpt FROM materials WHERE course_id = ? AND category = 'key_points' ORDER BY created_at DESC LIMIT 3")
    .all(courseId) as Array<{ title: string; excerpt: string }>;

  const modeMeta: Record<string, { title: string; focus: string; maxItems: number }> = {
    '7d': { title: '考前 7 天全面攻坚模式', focus: '补齐未掌握必考点 + 专题计算/建模/代码刷透 + 整套模拟卷检验', maxItems: 25 },
    '3d': { title: '考前 3 天高频提分模式', focus: '锁定高频必考 + 强攻历史错题 + 简答/材料分析模板背诵', maxItems: 16 },
    '1d': { title: '考前最后 1 天保分聚焦模式', focus: '只看未掌握必考点、必背清单、核心公式、答题模板与个人错题', maxItems: 10 },
    '2h': { title: '考前 2 小时极速速览模式', focus: '一页纸核心公式、高频易错陷阱、考场答题模板与 Top 8 个人错题', maxItems: 6 },
  };

  const meta = modeMeta[effectiveMode];
  const kpSlice = mustKps.slice(0, meta.maxItems);

  const onePageLines: string[] = [
    `# 《${course.name}》${meta.title} · 一页纸速记版（${req.user?.displayName || ''} 专属）`,
    `> 考试日期：${course.exam_date || '未设置'}${daysLeft !== null ? `（距考试 ${daysLeft} 天）` : ''} ｜ 范围：${course.exam_scope_summary || '以已确认考纲为准'}`,
    `> 冲刺策略：${meta.focus}`,
    '',
    '## 一、必考核心清单与个人未掌握预警',
    ...kpSlice.map((k) => {
      const m = getMasteryDetailFromRow(k);
      const warn = m.masteryLevel < 65 ? ' ⚠️待补强' : ' ✅';
      return `- **${k.name}**（掌握度 ${m.masteryLevel}%${warn}）：${k.summary || '参见章节精讲'}`;
    }),
  ];

  if (formulaKps.length > 0 || specialties.some((s) => s.coreFormulas)) {
    onePageLines.push('', '## 二、必会公式与单位提醒');
    for (const fk of formulaKps) {
      onePageLines.push(`- **${fk.name}**：${fk.formulas}`);
    }
    for (const sp of specialties.filter((s) => s.coreFormulas)) {
      onePageLines.push(`### ${sp.title}`, sp.coreFormulas || '', ...(sp.unitReminders || []).map((u) => `  - ⚠️ ${u}`));
    }
  }

  if (specialties.length > 0) {
    onePageLines.push('', '## 三、高频解题步骤与易错避坑');
    for (const sp of specialties.slice(0, effectiveMode === '2h' ? 5 : 10)) {
      onePageLines.push(`- **${sp.title}**：${sp.solvingSteps.slice(0, 2).join('；')}｜*易错：${sp.commonMistakes[0] || ''}*`);
    }
  }

  if (personalMistakes.length > 0) {
    onePageLines.push('', `## 四、个人高频历史错题（共 ${personalMistakes.length} 题）`);
    personalMistakes.slice(0, 8).forEach((m, idx) => {
      onePageLines.push(
        `${idx + 1}. [错 ${m.wrong_count} 次] ${String(m.stem).replace(/\n+/g, ' ').slice(0, 90)} → **答案**：${String(m.concise_answer || m.answer).slice(0, 80)}`
      );
    });
  } else {
    onePageLines.push('', '## 四、个人历史错题', '- 暂无未攻克错题记录（请先完成模拟考或专项刷题以沉淀个性化错题）。');
  }

  res.json({
    courseId,
    courseName: String(course.name),
    examDate: String(course.exam_date || ''),
    daysLeft,
    mode: effectiveMode,
    modeTitle: meta.title,
    modeFocus: meta.focus,
    examScopeSummary: String(course.exam_scope_summary || ''),
    mustKnowList: kpSlice.map((k) => ({
      id: String(k.id),
      name: String(k.name),
      summary: String(k.summary || ''),
      formulas: String(k.formulas || ''),
      textbookRef: String(k.textbook_ref || ''),
      scopeStatus: String(k.scope_status || 'normal'),
      mastery: getMasteryDetailFromRow(k),
    })),
    unmasteredImportant: unmasteredImportant.slice(0, 12).map((k) => ({
      id: String(k.id),
      name: String(k.name),
      masteryLevel: Number(k.mastery_level || 0),
      masteryStatus: String(k.mastery_status || 'unlearned'),
      summary: String(k.summary || ''),
    })),
    formulas: formulaKps.map((k) => ({ name: String(k.name), formulas: String(k.formulas), ref: String(k.textbook_ref || '') })),
    templatesAndPitfalls: specialties.map((s) => ({
      id: s.id,
      title: s.title,
      badge: s.badge,
      coreFormulas: s.coreFormulas || '',
      solvingSteps: s.solvingSteps,
      workedExample: s.workedExample || null,
      unitReminders: s.unitReminders || [],
      commonMistakes: s.commonMistakes,
    })),
    highFreqPastExams: highFreqPastExams.map((q) => ({
      id: String(q.id),
      type: String(q.type),
      stem: String(q.stem),
      answer: String(q.concise_answer || q.answer),
      commonMistake: String(q.common_mistake || ''),
      sourceBasis: String(q.source_basis || '历年真题/考纲精选'),
      isAiGenerated: Boolean(q.is_ai_generated),
    })),
    personalMistakes: personalMistakes.map((m) => ({
      questionId: String(m.question_id),
      type: String(m.type),
      wrongCount: Number(m.wrong_count),
      errorCategory: String(m.error_category),
      errorReason: String(m.error_reason || ''),
      stem: String(m.stem),
      answer: String(m.concise_answer || m.answer),
    })),
    teacherKeyMaterials: keyPointMaterials,
    onePageMarkdown: onePageLines.join('\n'),
  });
});

export default router;
