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

export type LockExamSubmitResult =
  | { outcome: 'not_found' }
  | { outcome: 'already_finished'; row: Record<string, unknown> }
  | { outcome: 'already_submitted'; row: Record<string, unknown> }
  | { outcome: 'version_required'; currentVersion: number; currentUpdatedAt: string }
  | { outcome: 'stale_draft'; currentVersion: number; currentUpdatedAt: string }
  | { outcome: 'locked'; row: Record<string, unknown> };

/**
 * Atomically validates exam ownership, status, and optimistic `draftVersion` inside a single SQLite transaction
 * before persisting final submitted answers and transitioning status to `submitted`.
 * Guarantees:
 * 1. Any submit carrying answers (`incomingItems.length > 0`) MUST include a valid integer `draftVersion`.
 * 2. An older device with missing or stale `draftVersion` can NEVER overwrite newer answers saved on another device.
 * 3. Persists durable grading job metadata (`grading_job_status='running'`, heartbeat, retry_count=0) for restart recovery.
 */
export function lockExamSubmittedTransaction(params: {
  examId: string;
  userId: string;
  submittedAt: string;
  expectedDraftVersion?: number;
  incomingItems?: Array<{ id: string; userAnswer?: string; flagged?: boolean; userImageData?: string; userDiagramCode?: string }>;
}): LockExamSubmitResult {
  return runInTransaction(() => {
    const row = db
      .prepare('SELECT * FROM exams WHERE id = ? AND user_id = ?')
      .get(params.examId, params.userId) as Record<string, unknown> | undefined;

    if (!row) {
      return { outcome: 'not_found' as const };
    }

    const status = String(row.status || 'in_progress');
    if (status === 'graded' || status === 'partially_graded') {
      return { outcome: 'already_finished' as const, row };
    }
    if (status === 'submitted') {
      return { outcome: 'already_submitted' as const, row };
    }

    const currentVersion = Number(row.draft_version || 0);
    const currentUpdatedAt = String(row.draft_updated_at || '');
    const carriesAnswers = Array.isArray(params.incomingItems) && params.incomingItems.length > 0;

    if (carriesAnswers) {
      if (params.expectedDraftVersion === undefined || !Number.isInteger(params.expectedDraftVersion)) {
        return {
          outcome: 'version_required' as const,
          currentVersion,
          currentUpdatedAt,
        };
      }
      if (params.expectedDraftVersion !== currentVersion) {
        return {
          outcome: 'stale_draft' as const,
          currentVersion,
          currentUpdatedAt,
        };
      }
    } else if (
      params.expectedDraftVersion !== undefined &&
      Number.isInteger(params.expectedDraftVersion) &&
      params.expectedDraftVersion !== currentVersion
    ) {
      return {
        outcome: 'stale_draft' as const,
        currentVersion,
        currentUpdatedAt,
      };
    }

    if (carriesAnswers) {
      const upd = db.prepare(
        'UPDATE exam_items SET user_answer = ?, flagged = ?, user_image_data = COALESCE(?, user_image_data), user_diagram_code = COALESCE(?, user_diagram_code) WHERE id = ? AND exam_id = ?'
      );
      for (const it of params.incomingItems!) {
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
      `UPDATE exams
       SET status = 'submitted',
           paused_at = NULL,
           draft_version = draft_version + 1,
           draft_updated_at = ?,
           submitted_at = COALESCE(submitted_at, ?),
           grading_job_status = 'running',
           grading_started_at = COALESCE(grading_started_at, ?),
           grading_heartbeat_at = ?,
           grading_retry_count = 0,
           grading_last_error = ''
       WHERE id = ? AND user_id = ? AND status = 'in_progress'`
    ).run(params.submittedAt, params.submittedAt, params.submittedAt, params.submittedAt, params.examId, params.userId);

    const lockedRow = db
      .prepare('SELECT * FROM exams WHERE id = ? AND user_id = ?')
      .get(params.examId, params.userId) as Record<string, unknown>;
    return { outcome: 'locked' as const, row: lockedRow };
  });
}

export function touchExamGradingHeartbeat(
  examId: string,
  userId: string,
  heartbeatAt: string,
  jobStatus?: string
): void {
  withDbRetry(() => {
    if (jobStatus) {
      db.prepare(
        'UPDATE exams SET grading_heartbeat_at = ?, grading_job_status = ? WHERE id = ? AND user_id = ?'
      ).run(heartbeatAt, jobStatus, examId, userId);
    } else {
      db.prepare('UPDATE exams SET grading_heartbeat_at = ? WHERE id = ? AND user_id = ?').run(
        heartbeatAt,
        examId,
        userId
      );
    }
  });
}

export function recordExamGradingFailure(
  examId: string,
  userId: string,
  errorMessage: string
): void {
  withDbRetry(() => {
    db.prepare(
      "UPDATE exams SET grading_last_error = ?, grading_heartbeat_at = NULL WHERE id = ? AND user_id = ? AND status = 'submitted'"
    ).run(errorMessage.slice(0, 500), examId, userId);
  });
}

export function findInterruptedSubmittedExams(params: {
  forceOnStartup?: boolean;
  staleBeforeIso: string;
}): Array<{ id: string; user_id: string; course_id: string; submitted_at: string | null; grading_retry_count: number }> {
  if (params.forceOnStartup) {
    return db
      .prepare(
        `SELECT id, user_id, course_id, submitted_at, grading_retry_count
         FROM exams
         WHERE status = 'submitted'
         ORDER BY COALESCE(submitted_at, started_at) ASC`
      )
      .all() as Array<{ id: string; user_id: string; course_id: string; submitted_at: string | null; grading_retry_count: number }>;
  }
  return db
    .prepare(
      `SELECT id, user_id, course_id, submitted_at, grading_retry_count
       FROM exams
       WHERE status = 'submitted'
         AND (grading_heartbeat_at IS NULL OR grading_heartbeat_at = '' OR grading_heartbeat_at < ?)
       ORDER BY COALESCE(submitted_at, started_at) ASC`
    )
    .all(params.staleBeforeIso) as Array<{
    id: string;
    user_id: string;
    course_id: string;
    submitted_at: string | null;
    grading_retry_count: number;
  }>;
}

export type ClaimExamRecoveryResult =
  | { action: 'skip' }
  | { action: 'escalate_manual'; retryCount: number; markedPendingCount: number }
  | { action: 'recover'; retryCount: number };

/**
 * Atomically claims an interrupted `submitted` exam for recovery or escalates it to `pending_grade`
 * once `maxRetries` has been exhausted.
 */
export function claimExamGradingRecoveryTransaction(params: {
  examId: string;
  userId: string;
  maxRetries: number;
  now: string;
}): ClaimExamRecoveryResult {
  return runInTransaction(() => {
    const row = db
      .prepare('SELECT status, grading_retry_count FROM exams WHERE id = ? AND user_id = ?')
      .get(params.examId, params.userId) as { status: string; grading_retry_count: number } | undefined;

    if (!row || row.status !== 'submitted') {
      return { action: 'skip' as const };
    }

    const retryCount = Number(row.grading_retry_count || 0);
    if (retryCount >= params.maxRetries) {
      const upd = db
        .prepare(
          `UPDATE exam_items
           SET grading_status = 'pending_grade',
               grading_error = CASE
                 WHEN COALESCE(grading_error, '') = '' THEN '服务端多次恢复阅卷未完成，已转为待批改（未计 0 分），支持重试 AI 批改或人工自评'
                 ELSE grading_error
               END
           WHERE exam_id = ? AND grading_status = 'not_graded'`
        )
        .run(params.examId);
      return {
        action: 'escalate_manual' as const,
        retryCount,
        markedPendingCount: Number(upd.changes || 0),
      };
    }

    const nextRetry = retryCount + 1;
    db.prepare(
      `UPDATE exams
       SET grading_job_status = 'recovering',
           grading_started_at = COALESCE(grading_started_at, ?),
           grading_heartbeat_at = ?,
           grading_retry_count = ?,
           grading_last_error = ?
       WHERE id = ? AND user_id = ? AND status = 'submitted'`
    ).run(
      params.now,
      params.now,
      nextRetry,
      `检测到服务中断，正在自动恢复第 ${nextRetry} 次阅卷...`,
      params.examId,
      params.userId
    );
    return { action: 'recover' as const, retryCount: nextRetry };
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
  gradingJobStatus?: string;
  gradingLastError?: string;
  heartbeatAt?: string;
}) {
  withDbRetry(() => {
    db.prepare(`
      UPDATE exams
      SET earned_score = ?,
          status = ?,
          ai_summary_markdown = ?,
          submitted_at = COALESCE(submitted_at, ?),
          grading_job_status = ?,
          grading_heartbeat_at = ?,
          grading_last_error = ?
      WHERE id = ?
    `).run(
      params.earnedScore,
      params.status,
      params.aiSummaryMarkdown,
      params.submittedAt,
      params.gradingJobStatus || (params.status === 'partially_graded' ? 'needs_manual_review' : 'completed'),
      params.heartbeatAt || params.submittedAt,
      params.gradingLastError ?? '',
      params.examId
    );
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
