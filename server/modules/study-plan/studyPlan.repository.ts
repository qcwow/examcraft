import { db, uid, withDbRetry } from '../../db.ts';

export function findStudyPlanRow(userId: string, planDate: string): Record<string, unknown> | undefined {
  return db
    .prepare('SELECT * FROM study_plans WHERE user_id = ? AND plan_date = ?')
    .get(userId, planDate) as Record<string, unknown> | undefined;
}

export function findStudyPlanTaskRows(planId: string): Array<Record<string, unknown>> {
  return db
    .prepare(
      `SELECT t.*, c.name AS course_name
       FROM study_plan_tasks t
       JOIN courses c ON t.course_id = c.id
       WHERE t.plan_id = ?
       ORDER BY t.sort_order ASC`
    )
    .all(planId) as Array<Record<string, unknown>>;
}

export function upsertUserCourseGoals(userId: string, targetScores: Record<string, number>, now: string): void {
  withDbRetry(() => {
    const upsertGoal = db.prepare(`
      INSERT INTO user_course_goals (user_id, course_id, target_score, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, course_id) DO UPDATE SET target_score = excluded.target_score, updated_at = excluded.updated_at
    `);
    const updateShelfGoal = db.prepare(`
      UPDATE user_courses SET target_score = ?, updated_at = ? WHERE user_id = ? AND course_id = ?
    `);
    for (const [cId, sc] of Object.entries(targetScores)) {
      if (typeof sc === 'number' && sc >= 60 && sc <= 100) {
        const rounded = Math.round(sc);
        upsertGoal.run(userId, cId, rounded, now);
        updateShelfGoal.run(rounded, now, userId, cId);
      }
    }
  });
}

export function listActiveShelfCourseRowsForUser(userId: string): Array<Record<string, unknown>> {
  return db
    .prepare(`
      SELECT c.*,
             COALESCE(NULLIF(uc.custom_exam_date, ''), c.exam_date) AS effective_exam_date,
             COALESCE(uc.target_score, c.target_score) AS effective_target_score,
             COALESCE(uc.priority, 3) AS shelf_priority,
             COALESCE(uc.is_pinned, 0) AS is_pinned
      FROM user_courses uc
      JOIN courses c ON uc.course_id = c.id
      WHERE uc.user_id = ? AND uc.shelf_status = 'active'
      ORDER BY uc.is_pinned DESC, uc.sort_order ASC,
               CASE WHEN COALESCE(NULLIF(uc.custom_exam_date, ''), c.exam_date) = '' THEN 1 ELSE 0 END,
               COALESCE(NULLIF(uc.custom_exam_date, ''), c.exam_date) ASC
    `)
    .all(userId) as Array<Record<string, unknown>>;
}

export function findUserCourseTargetScore(userId: string, courseId: string): number | null {
  const shelf = db
    .prepare('SELECT target_score FROM user_courses WHERE user_id = ? AND course_id = ?')
    .get(userId, courseId) as { target_score: number | null } | undefined;
  if (shelf && shelf.target_score !== null && shelf.target_score !== undefined) {
    return Number(shelf.target_score);
  }
  const row = db
    .prepare('SELECT target_score FROM user_course_goals WHERE user_id = ? AND course_id = ?')
    .get(userId, courseId) as { target_score: number } | undefined;
  return row ? Number(row.target_score) : null;
}

export function countDueMistakesForCourse(userId: string, courseId: string, nowIsoStr: string): number {
  return (
    db
      .prepare(
        "SELECT COUNT(*) AS c FROM mistake_records WHERE user_id = ? AND course_id = ? AND status != 'graduated' AND (next_retest_at IS NULL OR next_retest_at <= ?)"
      )
      .get(userId, courseId, nowIsoStr) as { c: number }
  ).c;
}

export function listWeakOrReviewKpsForCourse(userId: string, courseId: string) {
  return db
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
    .all(userId, courseId) as Array<{
    id: string;
    name: string;
    mastery_level: number;
    mastery_status: string;
    scope_status: string;
  }>;
}

export function saveGeneratedStudyPlan(params: {
  planId: string;
  userId: string;
  planDate: string;
  availableHours: number;
  priorityCourseId: string;
  targetScores: Record<string, number>;
  keepCompletedOnly: boolean;
  baseOrder: number;
  now: string;
  tasks: Array<{
    courseId: string;
    taskType: string;
    title: string;
    description: string;
    estimatedMinutes: number;
    targetTab: string;
    targetParams: Record<string, unknown>;
    priorityScore: number;
  }>;
}): void {
  withDbRetry(() => {
    db.prepare(`
      INSERT INTO study_plans (id, user_id, plan_date, available_hours, priority_course_id, target_scores_json, notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)
      ON CONFLICT(user_id, plan_date) DO UPDATE SET
        available_hours = excluded.available_hours,
        priority_course_id = excluded.priority_course_id,
        target_scores_json = excluded.target_scores_json,
        updated_at = excluded.updated_at
    `).run(
      params.planId,
      params.userId,
      params.planDate,
      params.availableHours,
      params.priorityCourseId,
      JSON.stringify(params.targetScores),
      params.now,
      params.now
    );

    if (params.keepCompletedOnly) {
      db.prepare("DELETE FROM study_plan_tasks WHERE plan_id = ? AND status != 'completed'").run(params.planId);
    } else {
      db.prepare('DELETE FROM study_plan_tasks WHERE plan_id = ?').run(params.planId);
    }

    const insertTask = db.prepare(`
      INSERT INTO study_plan_tasks (id, plan_id, course_id, task_type, title, description, estimated_minutes, target_tab, target_params_json, priority_score, status, completed_at, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)
    `);

    params.tasks.forEach((t, i) => {
      insertTask.run(
        uid(),
        params.planId,
        t.courseId,
        t.taskType,
        t.title,
        t.description,
        t.estimatedMinutes,
        t.targetTab,
        JSON.stringify(t.targetParams),
        Math.round(t.priorityScore),
        params.baseOrder + i
      );
    });
  });
}

export function updateStudyPlanTaskStatusRow(taskId: string, status: string, completedAt: string | null): void {
  withDbRetry(() => {
    db.prepare('UPDATE study_plan_tasks SET status = ?, completed_at = ? WHERE id = ?').run(status, completedAt, taskId);
  });
}
