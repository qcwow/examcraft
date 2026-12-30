import { db, runInTransaction, uid, withDbRetry } from '../../db.ts';

export function findExamRowById(examId: string): Record<string, unknown> | undefined {
  return db.prepare('SELECT * FROM exams WHERE id = ?').get(examId) as Record<string, unknown> | undefined;
}

export function findCourseName(courseId: string): string {
  const row = db.prepare('SELECT name FROM courses WHERE id = ?').get(courseId) as { name: string } | undefined;
  return row?.name || '期末课程';
}

export function listCourseExamRows(userId: string, courseId: string) {
  return db
    .prepare(
      `SELECT id, course_id, title, mode, duration_minutes, total_score, earned_score, status, started_at, submitted_at,
              (SELECT COUNT(*) FROM exam_items WHERE exam_id = exams.id) AS question_count,
              (SELECT COUNT(*) FROM exam_items WHERE exam_id = exams.id AND grading_status = 'pending_grade') AS pending_grade_count
       FROM exams
       WHERE course_id = ? AND user_id = ? AND mode NOT IN ('type_drill', 'specialty_drill')
       ORDER BY started_at DESC`
    )
    .all(courseId, userId);
}

export function findExamItemsWithQuestions(examId: string): Array<Record<string, unknown>> {
  return db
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
    .all(examId) as Array<Record<string, unknown>>;
}

export function findVisibleCourseQuestionsForPreflight(courseId: string, userId: string) {
  return db
    .prepare(
      'SELECT id, chapter_id, type, scope_status, source, verified_status, stem FROM questions WHERE course_id = ? AND (owner_user_id IS NULL OR owner_user_id = ?)'
    )
    .all(courseId, userId) as Array<{
    id: string;
    chapter_id: string | null;
    type: string;
    scope_status: string;
    source: string;
    verified_status: string;
    stem: string;
  }>;
}

export function findVisibleCourseQuestionsByType(courseId: string, type: string, userId: string) {
  return db
    .prepare(`
      SELECT id, chapter_id, type, difficulty, stem, source, verified_status, scope_status
      FROM questions
      WHERE course_id = ? AND type = ? AND scope_status != 'out_of_scope' AND (owner_user_id IS NULL OR owner_user_id = ?)
    `)
    .all(courseId, type, userId) as Array<{
    id: string;
    chapter_id: string | null;
    type: string;
    difficulty: string;
    stem: string;
    source: string;
    verified_status: string;
    scope_status: string;
  }>;
}

export function findUserPracticedQuestionIds(userId: string, courseId: string): Set<string> {
  const rows = db
    .prepare(
      "SELECT DISTINCT question_id FROM question_attempts WHERE user_id = ? AND course_id = ? AND grading_status != 'pending_grade'"
    )
    .all(userId, courseId) as Array<{ question_id: string }>;
  return new Set(rows.map((r) => r.question_id));
}

export function findConfirmedCourseKpLinks(courseId: string) {
  return db
    .prepare(`
      SELECT qkp.question_id, qkp.kp_id, kp.importance
      FROM question_knowledge_points qkp
      JOIN knowledge_points kp ON qkp.kp_id = kp.id
      WHERE kp.course_id = ? AND qkp.status = 'confirmed'
    `)
    .all(courseId) as Array<{ question_id: string; kp_id: string; importance: string }>;
}

export function insertGeneratedMockQuestion(params: {
  id: string;
  courseId: string;
  type: string;
  difficulty: string;
  stem: string;
  options: string[];
  answer: string;
  rubric: string[];
  explanation: string;
  knowledgePoints: string[];
  tags: string[];
  sourceBasis: string;
  commonMistake: string;
  subQuestions: unknown[];
  referenceDiagramCode: string;
  codeVerificationStatus: string;
  stemHash: string;
  ownerUserId: string | null;
  createdAt: string;
}) {
  db.prepare(`
    INSERT INTO questions (
      id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
      explanation, knowledge_points_json, tags_json, verified_status, verify_note,
      scope_status, is_ai_generated, source_basis, common_mistake, sub_questions_json,
      reference_diagram_code, code_verification_status, stem_hash, owner_user_id, created_at
    )
    VALUES (?, ?, NULL, 'generated', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unverified', 'AI模拟卷补题，待人工核验', 'in_scope', 1, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.id,
    params.courseId,
    params.type,
    params.difficulty,
    params.stem,
    JSON.stringify(params.options),
    params.answer,
    JSON.stringify(params.rubric),
    params.explanation,
    JSON.stringify(params.knowledgePoints),
    JSON.stringify(params.tags),
    params.sourceBasis,
    params.commonMistake,
    JSON.stringify(params.subQuestions),
    params.referenceDiagramCode,
    params.codeVerificationStatus,
    params.stemHash,
    params.ownerUserId,
    params.createdAt
  );
}

export function insertExamWithItems(params: {
  examId: string;
  userId: string;
  courseId: string;
  title: string;
  mode: string;
  configJson: string;
  durationMinutes: number;
  totalScore: number;
  startedAt: string;
  timingMode: 'timed' | 'untimed';
  expiresAt: string | null;
  items: Array<{ questionId: string; maxScore: number }>;
}) {
  runInTransaction(() => {
    db.prepare(`
      INSERT INTO exams (
        id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score,
        status, ai_summary_markdown, started_at, submitted_at, timing_mode, paused_seconds, paused_at, expires_at, draft_version, draft_updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'in_progress', '', ?, NULL, ?, 0, NULL, ?, 0, '')
    `).run(
      params.examId,
      params.userId,
      params.courseId,
      params.title,
      params.mode,
      params.configJson,
      params.durationMinutes,
      params.totalScore,
      params.startedAt,
      params.timingMode,
      params.expiresAt
    );

    const insertItem = db.prepare(`
      INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, user_answer, is_correct, earned_score, ai_feedback_markdown, rubric_breakdown_json, knowledge_review_markdown, flagged, mastered_mistake, grading_status, grading_error)
      VALUES (?, ?, ?, ?, ?, '', NULL, NULL, '', '[]', '', 0, 0, 'not_graded', '')
    `);

    params.items.forEach((item, idx) => {
      insertItem.run(uid(), params.examId, item.questionId, idx, item.maxScore);
    });
  });
}

export function updateExamPausedAt(examId: string, userId: string, pausedAt: string): void {
  withDbRetry(() => {
    db.prepare('UPDATE exams SET paused_at = ? WHERE id = ? AND user_id = ?').run(pausedAt, examId, userId);
  });
}

export function updateExamResumed(
  examId: string,
  userId: string,
  pausedSeconds: number,
  expiresAt: string | null
): void {
  withDbRetry(() => {
    db.prepare('UPDATE exams SET paused_seconds = ?, paused_at = NULL, expires_at = ? WHERE id = ? AND user_id = ?').run(
      pausedSeconds,
      expiresAt,
      examId,
      userId
    );
  });
}

export function persistExamDraftTransaction(params: {
  examId: string;
  userId: string;
  nextVersion: number;
  savedAt: string;
  items: Array<{ id: string; userAnswer?: string; flagged?: boolean; userImageData?: string; userDiagramCode?: string }>;
}) {
  runInTransaction(() => {
    const updateStmt = db.prepare(
      'UPDATE exam_items SET user_answer = ?, flagged = ?, user_image_data = COALESCE(?, user_image_data), user_diagram_code = COALESCE(?, user_diagram_code) WHERE id = ? AND exam_id = ?'
    );
    for (const it of params.items) {
      if (!it || !it.id) continue;
      updateStmt.run(
        it.userAnswer ?? '',
        it.flagged ? 1 : 0,
        it.userImageData !== undefined ? it.userImageData : null,
        it.userDiagramCode !== undefined ? it.userDiagramCode : null,
        it.id,
        params.examId
      );
    }
    db.prepare('UPDATE exams SET draft_version = ?, draft_updated_at = ? WHERE id = ? AND user_id = ?').run(
      params.nextVersion,
      params.savedAt,
      params.examId,
      params.userId
    );
  });
}

export function countPendingExamItems(examId: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) AS c FROM exam_items WHERE exam_id = ? AND grading_status = 'pending_grade'")
      .get(examId) as { c: number }
  ).c;
}

export function lockExamSubmittedTransaction(params: {
  examId: string;
  userId: string;
  isInProgress: boolean;
  submittedAt: string;
  incomingItems?: Array<{ id: string; userAnswer?: string; flagged?: boolean; userImageData?: string; userDiagramCode?: string }>;
}) {
  runInTransaction(() => {
    if (params.isInProgress && Array.isArray(params.incomingItems)) {
      const upd = db.prepare(
        'UPDATE exam_items SET user_answer = ?, flagged = ?, user_image_data = COALESCE(?, user_image_data), user_diagram_code = COALESCE(?, user_diagram_code) WHERE id = ? AND exam_id = ?'
      );
      for (const it of params.incomingItems) {
        if (!it || !it.id) continue;
        upd.run(
          it.userAnswer ?? '',
          it.flagged ? 1 : 0,
          it.userImageData !== undefined ? it.userImageData : null,
          it.userDiagramCode !== undefined ? it.userDiagramCode : null,
          it.id,
          params.examId
        );
      }
    }
    db.prepare(
      "UPDATE exams SET status = 'submitted', paused_at = NULL, submitted_at = COALESCE(submitted_at, ?) WHERE id = ? AND user_id = ?"
    ).run(params.submittedAt, params.examId, params.userId);
  });
}

export function findExamItemsForGrading(examId: string, filter?: { onlyPending?: boolean; itemId?: string }) {
  const cond = filter?.itemId
    ? 'AND ei.id = ?'
    : filter?.onlyPending
      ? "AND ei.grading_status = 'pending_grade'"
      : '';
  const sql = `SELECT ei.id AS item_id, ei.max_score, ei.user_answer, ei.user_image_data, ei.user_diagram_code, ei.grading_status, q.*
               FROM exam_items ei
               JOIN questions q ON ei.question_id = q.id
               WHERE ei.exam_id = ? ${cond}
               ORDER BY ei.idx ASC`;
  return (filter?.itemId ? db.prepare(sql).all(examId, filter.itemId) : db.prepare(sql).all(examId)) as Array<
    Record<string, unknown>
  >;
}

export function updateExamItemGradeRow(params: {
  itemId: string;
  isCorrect: boolean | null;
  earnedScore: number | null;
  gradingStatus: string;
  gradingError: string;
  aiFeedbackMarkdown: string;
  rubricBreakdownJson: string;
  subScoresJson: string;
  knowledgeReviewMarkdown: string;
}) {
  db.prepare(`
    UPDATE exam_items
    SET is_correct = ?, earned_score = ?, grading_status = ?, grading_error = ?,
        ai_feedback_markdown = ?, rubric_breakdown_json = ?, sub_scores_json = ?, knowledge_review_markdown = ?
    WHERE id = ?
  `).run(
    params.isCorrect === null ? null : params.isCorrect ? 1 : 0,
    params.earnedScore,
    params.gradingStatus,
    params.gradingError,
    params.aiFeedbackMarkdown,
    params.rubricBreakdownJson,
    params.subScoresJson,
    params.knowledgeReviewMarkdown,
    params.itemId
  );
}

export function updateExamItemGradingError(itemId: string, errorMessage: string): void {
  db.prepare('UPDATE exam_items SET grading_error = ? WHERE id = ?').run(errorMessage, itemId);
}

export function updateExamFinalSummary(params: {
  examId: string;
  earnedScore: number;
  status: string;
  aiSummaryMarkdown: string;
  submittedAt: string;
}) {
  withDbRetry(() => {
    db.prepare(`
      UPDATE exams
      SET earned_score = ?, status = ?, ai_summary_markdown = ?, submitted_at = COALESCE(submitted_at, ?)
      WHERE id = ?
    `).run(params.earnedScore, params.status, params.aiSummaryMarkdown, params.submittedAt, params.examId);
  });
}

export function findExamItemQuestionRef(examId: string, itemId: string) {
  return db
    .prepare('SELECT question_id, exam_id FROM exam_items WHERE id = ? AND exam_id = ?')
    .get(itemId, examId) as { question_id: string; exam_id: string } | undefined;
}

export function findExamExportItems(examId: string): Array<Record<string, unknown>> {
  return db
    .prepare(
      `SELECT ei.idx, ei.max_score, q.type, q.stem, q.options_json, q.answer, q.explanation, q.rubric_json, q.sub_questions_json
       FROM exam_items ei
       JOIN questions q ON ei.question_id = q.id
       WHERE ei.exam_id = ?
       ORDER BY ei.idx ASC`
    )
    .all(examId) as Array<Record<string, unknown>>;
}
