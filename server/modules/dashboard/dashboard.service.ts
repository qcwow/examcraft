import type { AuthUser } from '../../../shared/contracts/index.ts';
import { db, nowIso } from '../../db.ts';
import { analyzeBankHealth } from '../../services/bankHealth.ts';
import { listUserActiveShelfCourses } from '../../services/coursePermissions.ts';
import { detectCourseProfile } from '../../services/courseProfiles.ts';
import { getCourseMatchReport } from '../../services/kpMatcher.ts';
import { getCourseKpLightingSummaryForUser } from '../../services/knowledgeGraph.service.ts';
import { computeCoursePersonalStats, computeGlobalPersonalStats } from '../../services/stats.ts';
import { computeDaysUntilShanghai, getShanghaiDate, shiftShanghaiDate } from '../../services/time.ts';
import { loadPlanByDate } from '../study-plan/index.ts';

export function getCommandCenterForUser(user: AuthUser) {
  const userId = user.id;
  const shelfEntries = listUserActiveShelfCourses(user);

  const todayStr = getShanghaiDate();

  const courseSummaries = shelfEntries.map(({ course: c, effective }) => {
    const courseId = String(c.id);
    const examDate = effective.examDate;
    const daysLeft = computeDaysUntilShanghai(examDate);
    const bp = effective.examBlueprint;
    const profileKey = detectCourseProfile(String(c.name));
    const personal = computeCoursePersonalStats(userId, courseId);
    const targetScore = effective.targetScore;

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
    const lighting = getCourseKpLightingSummaryForUser(userId, courseId);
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

    const matchReport = getCourseMatchReport(courseId, { userId });
    const health = analyzeBankHealth(courseId, userId);

    const urgencyFactor = daysLeft === null ? 1 : daysLeft <= 5 ? 1.8 : daysLeft <= 10 ? 1.4 : 1.0;
    const priorityFactor =
      effective.priority === 1 ? 1.25 : effective.priority === 2 ? 1.12 : effective.priority >= 4 ? 0.85 : 1.0;
    const pinnedFactor = effective.isPinned ? 1.1 : 1.0;
    const targetGapBase = Math.max(80, Math.min(100, targetScore));
    const gapFactor = Math.max(0.3, (targetGapBase - Math.min(targetGapBase, avgMastery)) / 100 + 0.15);
    const suggestedMinutes =
      Math.round(Math.max(30, Math.min(150, 45 * urgencyFactor * gapFactor * priorityFactor * pinnedFactor)) / 5) * 5;

    return {
      courseId,
      name: String(c.name),
      school: String(c.school || ''),
      major: String(c.major || ''),
      semester: String(c.semester || ''),
      textbookName: String(c.textbook_name || ''),
      visibility: String(c.visibility || 'public'),
      isPinned: effective.isPinned,
      priority: effective.priority,
      customExamDate: effective.customExamDate,
      courseDefaultExamDate: String(c.exam_date || ''),
      profileKey,
      examDate,
      daysLeft,
      targetScore,
      examScopeSummary: effective.examScopeSummary,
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
      bankCompletenessBreakdown: health.completenessBreakdown,
      kpAssociationRate: matchReport.associationRate,
      kpConfirmedQuestionCount: matchReport.linkedConfirmedQuestions,
      kpValidQuestionCount: matchReport.inScopeQuestions,
      kpPendingReviewCount: matchReport.pendingReviewQuestions,
      kpUnlinkedCount: matchReport.unlinkedQuestions,
      kpNoMatchCount: matchReport.noMatchQuestions,
      kpCoverageRate: matchReport.kpCoverage.coverageRate,
      kpEmptyCount: matchReport.kpCoverage.emptyKps,
      kpLitCount: lighting.litKps,
      kpTotalCount: lighting.totalKps,
      kpLearningCoverageRate: lighting.learningCoverageRate,
      publicBankStats: matchReport.publicStats,
      privateBankStats: matchReport.privateStats,
      suggestedMinutes,
    };
  });

  const omittedMustExam = courseSummaries.flatMap((cs) =>
    cs.unpracticedMustExamList.map((k) => ({
      courseId: cs.courseId,
      courseName: cs.name,
      daysLeft: cs.daysLeft,
      kpId: k.id,
      kpName: k.name,
    }))
  );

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

  const globalStats = computeGlobalPersonalStats(userId);
  const todayAiRows = db
    .prepare(
      `SELECT LOWER(COALESCE(NULLIF(provider, ''), 'deepseek')) AS prov,
              UPPER(COALESCE(NULLIF(currency, ''), 'CNY')) AS cur,
              SUM(CASE WHEN usage_source = 'unknown' THEN 1 ELSE 0 END) AS unknown_calls,
              COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' THEN total_tokens ELSE 0 END), 0) AS tokens,
              COALESCE(SUM(CASE WHEN usage_source = 'provider_usage' AND estimated_cost IS NOT NULL THEN estimated_cost ELSE 0 END), 0) AS cost
       FROM ai_usage_logs
       WHERE user_id = ? AND shanghai_date = ?
       GROUP BY LOWER(COALESCE(NULLIF(provider, ''), 'deepseek')), UPPER(COALESCE(NULLIF(currency, ''), 'CNY'))`
    )
    .all(userId, todayStr) as Array<{ prov: string; cur: string; unknown_calls: number; tokens: number; cost: number }>;

  let todayTokensTotal = 0;
  let todayUnknownCalls = 0;
  const todayCostByCurrency: Record<string, number> = {};
  for (const r of todayAiRows) {
    todayTokensTotal += Number(r.tokens || 0);
    todayUnknownCalls += Number(r.unknown_calls || 0);
    const cur = String(r.cur || 'CNY').toUpperCase();
    const costVal = Number(r.cost || 0);
    if (costVal > 0 || !(cur in todayCostByCurrency)) {
      todayCostByCurrency[cur] = (todayCostByCurrency[cur] || 0) + costVal;
    }
  }

  const last7Dates = Array.from({ length: 7 }, (_, i) => shiftShanghaiDate(i - 6));
  const sessionByDate = new Map<string, { minutes: number; qs: number }>();
  const sessionRows = db
    .prepare(
      'SELECT study_date, COALESCE(SUM(duration_seconds), 0) AS sec, COALESCE(SUM(questions_practiced), 0) AS qs FROM user_study_sessions WHERE user_id = ? AND study_date >= ? GROUP BY study_date'
    )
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

  return {
    generatedAt: nowIso(),
    shanghaiDate: todayStr,
    user,
    studySummary: {
      todayMinutes: globalStats.todayMinutes,
      todayQuestions: globalStats.todayAttempts,
      totalAttempts: globalStats.totalAttempts,
      correctAttempts: globalStats.correctAttempts,
      overallAccuracyRate: globalStats.overallAccuracyRate,
      streakDays: globalStats.streakDays,
      todayPlanCompletionRate: planTotal > 0 ? Math.round((planCompleted / planTotal) * 100) : 0,
      totalMinutes: globalStats.totalMinutes,
      todayTokens: todayTokensTotal,
      // Strict per-currency map (NEVER sums CNY + USD together!)
      todayCost: Number(todayCostByCurrency.CNY || 0),
      todayCostByCurrency,
      todayUnknownCalls,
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
  };
}
