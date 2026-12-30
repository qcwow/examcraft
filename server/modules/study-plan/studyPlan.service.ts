import { nowIso, safeJsonParse, uid } from '../../db.ts';
import { getEffectiveExamDateForUser } from '../../services/coursePermissions.ts';
import { detectCourseProfile } from '../../services/courseProfiles.ts';
import { assertPlanTaskOwned, HttpError } from '../../services/permissions.ts';
import { getSpecialtiesForProfile } from '../../services/specialtyPacks.ts';
import { computeDaysUntilShanghai, getShanghaiDate, shiftShanghaiDate } from '../../services/time.ts';
import {
  countDueMistakesForCourse,
  findStudyPlanRow,
  findStudyPlanTaskRows,
  findUserCourseTargetScore,
  listActiveShelfCourseRowsForUser,
  listWeakOrReviewKpsForCourse,
  saveGeneratedStudyPlan,
  updateStudyPlanTaskStatusRow,
  upsertUserCourseGoals,
} from './studyPlan.repository.ts';

export interface DailyPlanTaskDto {
  id: string;
  planId: string;
  courseId: string;
  courseName: string;
  taskType: string;
  title: string;
  description: string;
  estimatedMinutes: number;
  targetTab: string;
  targetParams: Record<string, unknown>;
  priorityScore: number;
  status: string;
  completedAt: string | null;
}

export interface DailyPlanDto {
  id: string;
  planDate: string;
  availableHours: number;
  priorityCourseId: string;
  targetScores: Record<string, number>;
  notes: string;
  tasks: DailyPlanTaskDto[];
}

export function loadPlanByDate(userId: string, planDate: string): DailyPlanDto | null {
  const plan = findStudyPlanRow(userId, planDate);
  if (!plan) return null;
  const tasks = findStudyPlanTaskRows(String(plan.id));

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

export interface GenerateDailyPlanInput {
  availableHours?: number;
  priorityCourseId?: string;
  targetScores?: Record<string, number>;
  planDate?: string;
  replanRemainingOnly?: boolean;
}

export function generateDailyPlanForUser(userId: string, input: GenerateDailyPlanInput): DailyPlanDto | null {
  const {
    availableHours = 4,
    priorityCourseId = '',
    targetScores = {},
    planDate = getShanghaiDate(),
    replanRemainingOnly = false,
  } = input;

  const totalBudgetMinutes = Math.max(30, Math.min(720, Math.round(Number(availableHours) * 60)));
  const now = nowIso();

  upsertUserCourseGoals(userId, targetScores, now);

  const yesterday = shiftShanghaiDate(-1, planDate);
  const yesterdayPlan = loadPlanByDate(userId, yesterday);
  const yesterdayTitles = new Set((yesterdayPlan?.tasks || []).map((t) => t.title));

  const existingToday = loadPlanByDate(userId, planDate);
  const keepCompleted =
    replanRemainingOnly && existingToday ? existingToday.tasks.filter((t) => t.status === 'completed') : [];
  const usedMinutes = keepCompleted.reduce((s, t) => s + t.estimatedMinutes, 0);
  let remainingBudget = Math.max(20, totalBudgetMinutes - usedMinutes);

  const courses = listActiveShelfCourseRowsForUser(userId);
  if (courses.length === 0) {
    throw new HttpError(400, '你的个人复习书架中暂无课程，请先从课程图书馆加入课程后再生成每日计划', 'BAD_REQUEST');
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
    const effectiveExamDate = getEffectiveExamDateForUser(userId, courseId) || String(c.effective_exam_date || c.exam_date || '');
    const daysLeft = computeDaysUntilShanghai(effectiveExamDate);
    const goalScore = findUserCourseTargetScore(userId, courseId);
    const targetScore = Number(targetScores[courseId] ?? goalScore ?? c.effective_target_score ?? c.target_score ?? 88);
    const shelfPriority = Number(c.shelf_priority || 3);
    const shelfPriorityBoost = shelfPriority === 1 ? 1.3 : shelfPriority === 2 ? 1.15 : shelfPriority >= 4 ? 0.85 : 1.0;
    const pinnedBoost = Number(c.is_pinned || 0) ? 1.12 : 1.0;

    const urgencyWeight =
      daysLeft === null ? 1.0 : daysLeft <= 3 ? 2.6 : daysLeft <= 7 ? 2.0 : daysLeft <= 12 ? 1.5 : 1.1;
    const userBoost = priorityCourseId === courseId ? 1.45 : 1.0;
    const scoreGoalBoost = targetScore >= 90 ? 1.15 : 1.0;
    const baseWeight = urgencyWeight * userBoost * scoreGoalBoost * shelfPriorityBoost * pinnedBoost;

    const dueMistakes = countDueMistakesForCourse(userId, courseId, now);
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

    const weakOrReviewKps = listWeakOrReviewKpsForCourse(userId, courseId);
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
    } else if (profileKey === 'optimization') {
      const specs = getSpecialtiesForProfile('optimization');
      const dayIdx = Math.floor(new Date(planDate).getTime() / 86400000) % Math.max(1, specs.length);
      const picked = specs[dayIdx];
      if (picked) {
        candidates.push({
          courseId,
          courseName,
          taskType: 'specialty',
          title: `${courseName}：完成「${picked.title.replace(/^\d+\.\s*/, '')}」核心推导与计算训练`,
          description: '计算占 50 分、证明占 20 分、简答占 30 分，手写推导并核对前提假设与反例。',
          estimatedMinutes: 40,
          targetTab: 'specialty',
          targetParams: { courseId, specialtyId: picked.id },
          priorityScore: 88 * baseWeight,
        });
      }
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
  saveGeneratedStudyPlan({
    planId,
    userId,
    planDate,
    availableHours,
    priorityCourseId,
    targetScores,
    keepCompletedOnly: Boolean(replanRemainingOnly && existingToday),
    baseOrder: keepCompleted.length,
    now,
    tasks: chosen,
  });

  return loadPlanByDate(userId, planDate);
}

export function updatePlanTaskStatusForUser(
  userId: string,
  taskId: string,
  status: 'pending' | 'in_progress' | 'completed' | 'rescheduled' | 'skipped'
) {
  assertPlanTaskOwned(taskId, userId);
  const completedAt = status === 'completed' ? nowIso() : null;
  updateStudyPlanTaskStatusRow(taskId, status, completedAt);
  return { ok: true, status, completedAt };
}
