import { db, runInTransaction, uid, withDbRetry } from '../../db.ts';
import { isChoiceQuestionStructurallyValid } from '../../services/choiceOptionQuality.ts';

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
              template_id, COALESCE(reused_question_count, 0) AS reused_question_count,
              COALESCE(generated_question_count, 0) AS generated_question_count,
              COALESCE(generation_tokens, 0) AS generation_tokens,
              generation_cost, COALESCE(generation_currency, 'CNY') AS generation_currency,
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
              q.knowledge_points_json, q.chapter_id, q.source, q.verified_status, COALESCE(q.quality_status, 'unverified') AS quality_status, q.verify_note,
              q.scope_status, q.is_ai_generated, q.sub_questions_json, q.structured_tables_json,
              COALESCE(q.paper_section_label, '') AS paper_section_label, q.reference_diagram_code,
              q.code_verification_status, q.common_mistake, q.source_basis, q.owner_user_id,
              COALESCE(q.visibility, 'public') AS visibility,
              COALESCE(q.share_status, 'none') AS share_status,
              q.shared_from_question_id,
              COALESCE(q.needs_image, 0) AS needs_image,
              COALESCE(q.missing_image_reason, '') AS missing_image_reason,
              COALESCE(q.image_review_status, 'none') AS image_review_status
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
      "SELECT id, chapter_id, type, scope_status, source, verified_status, COALESCE(quality_status, 'unverified') AS quality_status, stem FROM questions WHERE course_id = ? AND COALESCE(quality_status, 'unverified') != 'disabled' AND ((owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') OR owner_user_id = ?)"
    )
    .all(courseId, userId) as Array<{
    id: string;
    chapter_id: string | null;
    type: string;
    scope_status: string;
    source: string;
    verified_status: string;
    quality_status: string;
    stem: string;
  }>;
}

export function findVisibleCourseQuestionsByType(courseId: string, type: string, userId: string) {
  const rows = db
    .prepare(`
      SELECT id, chapter_id, type, difficulty, stem, options_json, answer, source, verified_status,
             COALESCE(quality_status, 'unverified') AS quality_status, scope_status,
             owner_user_id, COALESCE(visibility, 'public') AS visibility
      FROM questions
      WHERE course_id = ? AND type = ? AND scope_status != 'out_of_scope'
        AND COALESCE(quality_status, 'unverified') != 'disabled'
        AND COALESCE(needs_image, 0) = 0
        AND ((owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') OR owner_user_id = ?)
    `)
    .all(courseId, type, userId) as Array<{
    id: string;
    chapter_id: string | null;
    type: string;
    difficulty: string;
    stem: string;
    options_json: string;
    answer: string;
    source: string;
    verified_status: string;
    quality_status: string;
    scope_status: string;
    owner_user_id: string | null;
    visibility: string;
  }>;
  return rows.filter((r) =>
    isChoiceQuestionStructurallyValid({
      type: r.type,
      stem: r.stem,
      options: r.options_json,
      answer: r.answer,
    })
  );
}

export function findShareablePublicQuestionsByType(courseId: string, type: string): Array<{
  id: string;
  type: string;
  stem: string;
  scope_status: string;
  quality_status: string;
  verified_status: string;
  knowledge_points_json: string;
}> {
  const rows = db
    .prepare(`
      SELECT id, type, stem, options_json, answer, scope_status,
             COALESCE(quality_status, 'unverified') AS quality_status,
             verified_status, knowledge_points_json
      FROM questions
      WHERE course_id = ? AND type = ? AND scope_status != 'out_of_scope'
        AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public'
        AND COALESCE(quality_status, 'unverified') != 'disabled'
        AND COALESCE(needs_image, 0) = 0
      ORDER BY CASE COALESCE(quality_status, 'unverified')
                 WHEN 'human_verified' THEN 1
                 WHEN 'corrected' THEN 2
                 WHEN 'ai_reviewed' THEN 3
                 WHEN 'unverified' THEN 4
                 ELSE 5
               END,
               created_at ASC
    `)
    .all(courseId, type) as Array<{
    id: string;
    type: string;
    stem: string;
    options_json: string;
    answer: string;
    scope_status: string;
    quality_status: string;
    verified_status: string;
    knowledge_points_json: string;
  }>;
  return rows.filter((r) =>
    isChoiceQuestionStructurallyValid({
      type: r.type,
      stem: r.stem,
      options: r.options_json,
      answer: r.answer,
    })
  );
}

export function findApprovedPublicCopyForPrivateQuestion(privateQuestionId: string, courseId: string): string | null {
  const row = db
    .prepare(`
      SELECT id
      FROM questions
      WHERE course_id = ? AND shared_from_question_id = ?
        AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public'
        AND COALESCE(quality_status, 'unverified') != 'disabled'
      ORDER BY created_at DESC
      LIMIT 1
    `)
    .get(courseId, privateQuestionId) as { id: string } | undefined;
  return row?.id || null;
}

export function isQuestionPublicShareable(questionId: string, courseId: string): boolean {
  const row = db
    .prepare(`
      SELECT type, stem, options_json, answer
      FROM questions
      WHERE id = ? AND course_id = ?
        AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public'
        AND COALESCE(quality_status, 'unverified') != 'disabled'
        AND COALESCE(needs_image, 0) = 0
      LIMIT 1
    `)
    .get(questionId, courseId) as { type: string; stem: string; options_json: string; answer: string } | undefined;
  if (!row) return false;
  return isChoiceQuestionStructurallyValid({
    type: row.type,
    stem: row.stem,
    options: row.options_json,
    answer: row.answer,
  });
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
  normalizedFingerprint?: string;
  verifyNote?: string;
  scopeStatus?: 'in_scope' | 'out_of_scope';
  ownerUserId: string | null;
  creatorUserId?: string | null;
  visibility?: 'public' | 'private' | 'pending_review';
  generationScope?: 'course_shared' | 'private_custom';
  isSharedCandidate?: boolean;
  generationModel?: string;
  originExamId?: string | null;
  createdAt: string;
}) {
  const vis = params.visibility || (params.ownerUserId ? 'private' : 'public');
  const creator = params.creatorUserId !== undefined ? params.creatorUserId : params.ownerUserId;
  const genScope = params.generationScope || (params.ownerUserId ? 'private_custom' : 'course_shared');
  const isShared = params.isSharedCandidate !== undefined ? params.isSharedCandidate : !params.ownerUserId && vis === 'public';
  db.prepare(`
    INSERT INTO questions (
      id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
      explanation, knowledge_points_json, tags_json, verified_status, quality_status, verify_note,
      scope_status, is_ai_generated, source_basis, common_mistake, sub_questions_json,
      reference_diagram_code, code_verification_status, stem_hash, normalized_fingerprint, owner_user_id,
      visibility, creator_user_id, generation_model, origin_exam_id, generation_scope, is_shared_candidate,
      created_at
    )
    VALUES (?, ?, NULL, 'generated', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unverified', 'unverified', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    params.verifyNote || (isShared ? 'AI模拟卷共享候选补题，待核验' : 'AI模拟卷补题，待人工核验'),
    params.scopeStatus || 'in_scope',
    params.sourceBasis,
    params.commonMistake,
    JSON.stringify(params.subQuestions),
    params.referenceDiagramCode,
    params.codeVerificationStatus,
    params.stemHash,
    params.normalizedFingerprint || params.stemHash,
    params.ownerUserId,
    vis,
    creator,
    params.generationModel || '',
    params.originExamId || null,
    genScope,
    isShared ? 1 : 0,
    params.createdAt
  );
}

export function sumMockGenerationUsageSince(userId: string, courseId: string, sinceIso: string) {
  const row = db
    .prepare(`
      SELECT COALESCE(SUM(total_tokens), 0) AS total_tokens,
             SUM(estimated_cost) AS total_cost,
             MAX(currency) AS currency
      FROM ai_usage_logs
      WHERE user_id = ? AND course_id = ? AND feature = 'mock_exam_generate' AND created_at >= ?
    `)
    .get(userId, courseId, sinceIso) as { total_tokens?: number; total_cost?: number | null; currency?: string } | undefined;
  return {
    tokens: Number(row?.total_tokens || 0),
    cost: row?.total_cost !== null && row?.total_cost !== undefined ? Number(row.total_cost) : null,
    currency: String(row?.currency || 'CNY'),
  };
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
  templateId?: string | null;
  reusedQuestionCount?: number;
  generatedQuestionCount?: number;
  generationTokens?: number;
  generationCost?: number | null;
  generationCurrency?: string;
  items: Array<{ questionId: string; maxScore: number }>;
}) {
  runInTransaction(() => {
    db.prepare(`
      INSERT INTO exams (
        id, user_id, course_id, title, mode, config_json, duration_minutes, total_score, earned_score,
        status, ai_summary_markdown, started_at, submitted_at, timing_mode, paused_seconds, paused_at, expires_at,
        draft_version, draft_updated_at,
        template_id, reused_question_count, generated_question_count, generation_tokens, generation_cost, generation_currency
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'in_progress', '', ?, NULL, ?, 0, NULL, ?, 0, '', ?, ?, ?, ?, ?, ?)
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
      params.expiresAt,
      params.templateId || null,
      params.reusedQuestionCount ?? params.items.length,
      params.generatedQuestionCount ?? 0,
      params.generationTokens ?? 0,
      params.generationCost ?? null,
      params.generationCurrency || 'CNY'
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
  gradingTier?: string;
  gradingDurationMs?: number | null;
  gradingBasisJson?: string;
}) {
  db.prepare(`
    UPDATE exam_items
    SET is_correct = ?, earned_score = ?, grading_status = ?, grading_error = ?,
        ai_feedback_markdown = ?, rubric_breakdown_json = ?, sub_scores_json = ?, knowledge_review_markdown = ?,
        grading_tier = COALESCE(?, grading_tier),
        grading_duration_ms = COALESCE(?, grading_duration_ms),
        grading_basis_json = COALESCE(?, grading_basis_json),
        original_earned_score = COALESCE(original_earned_score, ?)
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
    params.gradingTier ?? null,
    params.gradingDurationMs ?? null,
    params.gradingBasisJson ?? null,
    params.earnedScore,
    params.itemId
  );
}

export function updateExamGradingProgressSnapshot(params: {
  examId: string;
  userId: string;
  progressJson: string;
  heartbeatAt: string;
}): void {
  withDbRetry(() => {
    db.prepare(
      'UPDATE exams SET grading_progress_json = ?, grading_heartbeat_at = ? WHERE id = ? AND user_id = ?'
    ).run(params.progressJson, params.heartbeatAt, params.examId, params.userId);
  });
}

export function updateExamSummaryStatus(params: {
  examId: string;
  userId: string;
  summaryStatus: 'idle' | 'generating' | 'completed' | 'failed';
  aiSummaryMarkdown?: string;
  summaryError?: string;
}): void {
  withDbRetry(() => {
    if (params.aiSummaryMarkdown !== undefined) {
      db.prepare(
        'UPDATE exams SET summary_status = ?, ai_summary_markdown = ?, summary_error = ? WHERE id = ? AND user_id = ?'
      ).run(params.summaryStatus, params.aiSummaryMarkdown, params.summaryError ?? '', params.examId, params.userId);
    } else {
      db.prepare('UPDATE exams SET summary_status = ?, summary_error = ? WHERE id = ? AND user_id = ?').run(
        params.summaryStatus,
        params.summaryError ?? '',
        params.examId,
        params.userId
      );
    }
  });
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
  summaryStatus?: 'idle' | 'generating' | 'completed' | 'failed';
  summaryError?: string;
  progressJson?: string;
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
          grading_last_error = ?,
          summary_status = COALESCE(?, summary_status),
          summary_error = COALESCE(?, summary_error),
          grading_progress_json = COALESCE(?, grading_progress_json)
      WHERE id = ?
    `).run(
      params.earnedScore,
      params.status,
      params.aiSummaryMarkdown,
      params.submittedAt,
      params.gradingJobStatus || (params.status === 'partially_graded' ? 'needs_manual_review' : 'completed'),
      params.heartbeatAt || params.submittedAt,
      params.gradingLastError ?? '',
      params.summaryStatus ?? null,
      params.summaryError ?? null,
      params.progressJson ?? null,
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
      `SELECT ei.question_id, ei.idx, ei.max_score, q.type, q.stem, q.options_json, q.answer, q.explanation, q.rubric_json, q.sub_questions_json, q.structured_tables_json, COALESCE(q.paper_section_label, '') AS paper_section_label
       FROM exam_items ei
       JOIN questions q ON ei.question_id = q.id
       WHERE ei.exam_id = ?
       ORDER BY ei.idx ASC`
    )
    .all(examId) as Array<Record<string, unknown>>;
}

// ===== SHARED MOCK EXAM PAPER LIBRARY (exam_templates) =====

export function listExamTemplateRows(courseId: string, userId: string): Array<Record<string, unknown>> {
  return db
    .prepare(`
      SELECT t.*,
             c.school AS course_school,
             COALESCE(u.display_name, u.username, '平台用户') AS creator_name,
             (SELECT COUNT(*) FROM exams e WHERE e.template_id = t.id AND e.user_id = ?) AS my_attempt_count,
             (SELECT MAX(e.earned_score) FROM exams e WHERE e.template_id = t.id AND e.user_id = ? AND e.status IN ('graded', 'partially_graded')) AS my_best_score
      FROM exam_templates t
      LEFT JOIN courses c ON t.course_id = c.id
      LEFT JOIN users u ON t.creator_user_id = u.id
      WHERE t.course_id = ? AND t.verified_status != 'disabled'
      ORDER BY CASE t.paper_kind WHEN 'past_exam' THEN 0 ELSE 1 END,
               t.exam_year DESC,
               CASE t.verified_status WHEN 'human_verified' THEN 1 WHEN 'ai_reviewed' THEN 2 WHEN 'unverified' THEN 3 ELSE 4 END,
               t.usage_count DESC, t.created_at DESC
    `)
    .all(userId, userId, courseId) as Array<Record<string, unknown>>;
}

export function findExamTemplateById(templateId: string): Record<string, unknown> | undefined {
  return db.prepare('SELECT * FROM exam_templates WHERE id = ?').get(templateId) as Record<string, unknown> | undefined;
}

export function insertExamTemplateRow(params: {
  id: string;
  courseId: string;
  title: string;
  description: string;
  questionItemsJson: string;
  blueprintJson: string;
  durationMinutes: number;
  totalScore: number;
  difficultyLabel: string;
  scopeCoverageJson: string;
  sourceMode: string;
  verifiedStatus: string;
  creatorUserId: string;
  originExamId: string | null;
  now: string;
}) {
  const paperKind =
    params.sourceMode === 'past_exam'
      ? 'past_exam'
      : params.sourceMode === 'ai_fresh'
        ? 'ai_fresh'
        : params.sourceMode === 'bank_only'
          ? 'bank_only'
          : params.sourceMode === 'hybrid'
            ? 'hybrid'
            : 'user_shared';
  db.prepare(`
    INSERT INTO exam_templates (
      id, course_id, title, description, question_items_json, blueprint_json,
      duration_minutes, total_score, difficulty_label, scope_coverage_json,
      source_mode, paper_kind, verified_status, creator_user_id, origin_exam_id, usage_count, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
  `).run(
    params.id,
    params.courseId,
    params.title,
    params.description,
    params.questionItemsJson,
    params.blueprintJson,
    params.durationMinutes,
    params.totalScore,
    params.difficultyLabel,
    params.scopeCoverageJson,
    params.sourceMode,
    paperKind,
    params.verifiedStatus,
    params.creatorUserId,
    params.originExamId,
    params.now,
    params.now
  );
}

export function incrementExamTemplateUsage(templateId: string) {
  db.prepare('UPDATE exam_templates SET usage_count = COALESCE(usage_count, 0) + 1 WHERE id = ?').run(templateId);
}

export function updateExamTemplateStatusRow(
  templateId: string,
  verifiedStatus: string,
  now: string,
  reviewMeta?: { reviewStatus: string; reviewedBy: string }
) {
  if (reviewMeta) {
    db.prepare(
      `UPDATE exam_templates
       SET verified_status = ?, review_status = ?, reviewed_by = ?, reviewed_at = ?,
           legacy_review_unconfirmed = 0, updated_at = ?
       WHERE id = ?`
    ).run(verifiedStatus, reviewMeta.reviewStatus, reviewMeta.reviewedBy, now, now, templateId);
  } else {
    db.prepare('UPDATE exam_templates SET verified_status = ?, updated_at = ? WHERE id = ?').run(
      verifiedStatus,
      now,
      templateId
    );
  }
}

export function findQuestionAvailabilityForTemplate(questionId: string) {
  return db
    .prepare('SELECT id, course_id, owner_user_id, visibility, quality_status FROM questions WHERE id = ?')
    .get(questionId) as
    | { id: string; course_id: string; owner_user_id: string | null; visibility: string | null; quality_status: string | null }
    | undefined;
}

// Removed unauthorized auto-promotion helper: private questions MUST NEVER be silently cloned
// into the public bank during template publishing without explicit owner authorization + super-admin review.
