import { db, nowIso, runInTransaction, safeJsonParse, uid, withDbRetry } from '../../db.ts';
import type {
  DrillDraftItem,
  DrillFilterState,
  DrillHistoryAttemptItem,
  DrillRecoveredSubmission,
  DrillRoundSummary,
  RubricPointResult,
  SubScoreResult,
} from '../../../shared/contracts/index.ts';

export const DEFAULT_DRILL_FILTERS: DrillFilterState = {
  type: 'all',
  chapterId: 'all',
  kpId: 'all',
  source: 'all',
  difficulty: 'all',
  keyword: '',
  includeOutOfScope: false,
  scopeFilter: 'all',
  instantJudge: true,
  autoNextOnCorrect: false,
};

export interface DrillSessionRow {
  id: string;
  userId: string;
  courseId: string;
  roundNo: number;
  status: 'active' | 'archived';
  filters: DrillFilterState;
  questionIds: string[];
  currentQuestionId: string | null;
  navPage: number;
  version: number;
  archivedSummary: Record<string, unknown>;
  startedAt: string;
  updatedAt: string;
}

export function normalizeDrillFilters(raw: unknown): DrillFilterState {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const scopeRaw = String(obj.scopeFilter || 'all');
  const scopeFilter: DrillFilterState['scopeFilter'] =
    scopeRaw === 'unanswered' || scopeRaw === 'wrong' ? scopeRaw : 'all';
  const diffRaw = String(obj.difficulty || 'all');
  const difficulty: DrillFilterState['difficulty'] =
    diffRaw === 'easy' || diffRaw === 'medium' || diffRaw === 'hard' ? diffRaw : 'all';

  return {
    type: (typeof obj.type === 'string' && obj.type.trim() ? obj.type.trim() : 'all') as DrillFilterState['type'],
    chapterId: typeof obj.chapterId === 'string' && obj.chapterId.trim() ? obj.chapterId.trim() : 'all',
    kpId: typeof obj.kpId === 'string' && obj.kpId.trim() ? obj.kpId.trim() : 'all',
    source: typeof obj.source === 'string' && obj.source.trim() ? obj.source.trim() : 'all',
    difficulty,
    keyword: typeof obj.keyword === 'string' ? obj.keyword.slice(0, 120) : '',
    includeOutOfScope: Boolean(obj.includeOutOfScope),
    scopeFilter,
    instantJudge: obj.instantJudge === undefined ? true : Boolean(obj.instantJudge),
    autoNextOnCorrect: Boolean(obj.autoNextOnCorrect),
  };
}

function mapSessionRow(r: Record<string, unknown>): DrillSessionRow {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    courseId: String(r.course_id),
    roundNo: Number(r.round_no || 1),
    status: r.status === 'archived' ? 'archived' : 'active',
    filters: normalizeDrillFilters(safeJsonParse<Record<string, unknown>>(String(r.filters_json || '{}'), {})),
    questionIds: safeJsonParse<string[]>(String(r.question_ids_json || '[]'), []),
    currentQuestionId: r.current_question_id ? String(r.current_question_id) : null,
    navPage: Math.max(0, Number(r.nav_page || 0)),
    version: Math.max(1, Number(r.version || 1)),
    archivedSummary: safeJsonParse<Record<string, unknown>>(String(r.archived_summary_json || '{}'), {}),
    startedAt: String(r.started_at),
    updatedAt: String(r.updated_at),
  };
}

export function findActiveDrillSession(userId: string, courseId: string): DrillSessionRow | null {
  const row = db
    .prepare(
      `SELECT * FROM drill_sessions
       WHERE user_id = ? AND course_id = ? AND status = 'active'
       ORDER BY round_no DESC, updated_at DESC
       LIMIT 1`
    )
    .get(userId, courseId) as Record<string, unknown> | undefined;
  return row ? mapSessionRow(row) : null;
}

export function findDrillSessionById(
  sessionId: string,
  userId: string,
  courseId: string
): DrillSessionRow | null {
  const row = db
    .prepare(
      `SELECT * FROM drill_sessions
       WHERE id = ? AND user_id = ? AND course_id = ?
       LIMIT 1`
    )
    .get(sessionId, userId, courseId) as Record<string, unknown> | undefined;
  return row ? mapSessionRow(row) : null;
}

export function getOrCreateActiveDrillSession(userId: string, courseId: string): DrillSessionRow {
  const existing = findActiveDrillSession(userId, courseId);
  if (existing) return existing;

  // Check if there were prior archived rounds so round_no continues monotonically
  const maxRoundRow = db
    .prepare('SELECT COALESCE(MAX(round_no), 0) AS m FROM drill_sessions WHERE user_id = ? AND course_id = ?')
    .get(userId, courseId) as { m: number };
  const nextRound = Number(maxRoundRow?.m || 0) + 1;

  // Round 1 uses epoch started_at so ALL historical type_drill records for this user+course are seamlessly recovered!
  const now = nowIso();
  const startedAt = nextRound === 1 ? '1970-01-01T00:00:00.000Z' : now;
  const id = uid();

  // If Round 1 and user already has historical type_drill submissions, seed initial filterType/currentQuestionId from the latest submission!
  let initialFilters: DrillFilterState = { ...DEFAULT_DRILL_FILTERS };
  let initialCurrentQId: string | null = null;
  if (nextRound === 1) {
    const latest = db
      .prepare(`
        SELECT ei.question_id, q.type
        FROM exams e
        JOIN exam_items ei ON ei.exam_id = e.id
        JOIN questions q ON q.id = ei.question_id
        WHERE e.user_id = ? AND e.course_id = ? AND e.mode = 'type_drill'
        ORDER BY COALESCE(e.submitted_at, e.started_at) DESC, ei.rowid DESC
        LIMIT 1
      `)
      .get(userId, courseId) as { question_id: string; type: string } | undefined;
    if (latest) {
      initialCurrentQId = latest.question_id;
      // Only auto-select type filter if user hasn't mixed multiple types in recent type_drill history
      const distinctTypes = db
        .prepare(`
          SELECT DISTINCT q.type
          FROM exams e
          JOIN exam_items ei ON ei.exam_id = e.id
          JOIN questions q ON q.id = ei.question_id
          WHERE e.user_id = ? AND e.course_id = ? AND e.mode = 'type_drill'
          LIMIT 3
        `)
        .all(userId, courseId) as Array<{ type: string }>;
      if (distinctTypes.length === 1 && distinctTypes[0].type) {
        initialFilters = { ...initialFilters, type: distinctTypes[0].type as DrillFilterState['type'] };
      }
    }
  }

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO drill_sessions (
        id, user_id, course_id, round_no, status, filters_json, question_ids_json,
        current_question_id, nav_page, version, archived_summary_json, started_at, updated_at
      ) VALUES (?, ?, ?, ?, 'active', ?, '[]', ?, 0, 1, '{}', ?, ?)
    `).run(
      id,
      userId,
      courseId,
      nextRound,
      JSON.stringify(initialFilters),
      initialCurrentQId,
      startedAt,
      now
    );
  });

  return findActiveDrillSession(userId, courseId)!;
}

export function listDrillDrafts(sessionId: string, userId: string): Record<string, DrillDraftItem> {
  const rows = db
    .prepare(
      `SELECT question_id, user_answer, user_image_data, user_diagram_code, updated_at
       FROM drill_drafts
       WHERE session_id = ? AND user_id = ?`
    )
    .all(sessionId, userId) as Array<Record<string, unknown>>;

  const out: Record<string, DrillDraftItem> = {};
  for (const r of rows) {
    const qid = String(r.question_id);
    out[qid] = {
      questionId: qid,
      userAnswer: String(r.user_answer || ''),
      userImageData: String(r.user_image_data || ''),
      userDiagramCode: String(r.user_diagram_code || ''),
      updatedAt: String(r.updated_at),
    };
  }
  return out;
}

export function upsertDrillDraft(params: {
  sessionId: string;
  userId: string;
  courseId: string;
  questionId: string;
  userAnswer: string;
  userImageData: string;
  userDiagramCode: string;
  updatedAt: string;
}): void {
  const isEmpty = !params.userAnswer.trim() && !params.userImageData.trim() && !params.userDiagramCode.trim();
  withDbRetry(() => {
    if (isEmpty) {
      db.prepare('DELETE FROM drill_drafts WHERE session_id = ? AND user_id = ? AND question_id = ?').run(
        params.sessionId,
        params.userId,
        params.questionId
      );
      return;
    }
    db.prepare(`
      INSERT INTO drill_drafts (session_id, user_id, course_id, question_id, user_answer, user_image_data, user_diagram_code, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, question_id) DO UPDATE SET
        user_answer = excluded.user_answer,
        user_image_data = excluded.user_image_data,
        user_diagram_code = excluded.user_diagram_code,
        updated_at = excluded.updated_at
    `).run(
      params.sessionId,
      params.userId,
      params.courseId,
      params.questionId,
      params.userAnswer,
      params.userImageData,
      params.userDiagramCode,
      params.updatedAt
    );
  });
}

export function clearDrillDraftForQuestion(userId: string, courseId: string, questionId: string): void {
  runInTransaction(() => {
    const active = findActiveDrillSession(userId, courseId);
    if (!active) return;
    db.prepare('DELETE FROM drill_drafts WHERE session_id = ? AND user_id = ? AND question_id = ?').run(
      active.id,
      userId,
      questionId
    );
    db.prepare(
      'UPDATE drill_sessions SET current_question_id = ?, version = version + 1, updated_at = ? WHERE id = ? AND user_id = ? AND status = \'active\''
    ).run(questionId, nowIso(), active.id, userId);
  });
}

export const MAX_DRILL_DRAFTS_PER_REQUEST = 100;

export type SaveDrillAtomicResult =
  | {
      status: 'ok';
      session: DrillSessionRow;
      savedDraftIds: string[];
    }
  | {
      status: 'resync_required';
      activeSession: DrillSessionRow;
    }
  | {
      status: 'batch_too_large';
      maxBatchSize: number;
      receivedCount: number;
    }
  | {
      status: 'not_found';
    }
  | {
      status: 'round_archived';
      activeSession: DrillSessionRow;
    }
  | {
      status: 'stale_version';
      activeSession: DrillSessionRow;
    };

/**
 * Atomically validates (userId, courseId, sessionId, active roundNo, optimistic version) and persists
 * both session metadata and per-question drafts inside a single SQLite transaction.
 * Guarantees:
 * 1. Missing sessionId/roundNo/version is strictly rejected (`resync_required`) — unidentified legacy writes can NEVER mutate the active round.
 * 2. Oversized draft batches (> MAX_DRILL_DRAFTS_PER_REQUEST) are explicitly rejected (`batch_too_large`) — NEVER silently truncated.
 * 3. Returns exact `savedDraftIds` persisted/deleted in this transaction.
 */
export function saveDrillSessionAtomicTransaction(params: {
  userId: string;
  courseId: string;
  sessionId?: string;
  roundNo?: number;
  version?: number;
  filters?: Partial<DrillFilterState>;
  questionIds?: string[];
  currentQuestionId?: string | null;
  navPage?: number;
  drafts?: Record<
    string,
    {
      userAnswer?: string;
      userImageData?: string;
      userDiagramCode?: string;
      updatedAt?: string;
    }
  >;
}): SaveDrillAtomicResult {
  const draftEntries =
    params.drafts && typeof params.drafts === 'object'
      ? Object.entries(params.drafts).filter(([qid, d]) => Boolean(qid) && Boolean(d) && typeof d === 'object')
      : [];

  if (draftEntries.length > MAX_DRILL_DRAFTS_PER_REQUEST) {
    return {
      status: 'batch_too_large' as const,
      maxBatchSize: MAX_DRILL_DRAFTS_PER_REQUEST,
      receivedCount: draftEntries.length,
    };
  }

  return runInTransaction(() => {
    const active = getOrCreateActiveDrillSession(params.userId, params.courseId);

    // 1. Strictly require complete session/round/version binding on every write!
    const hasSessionId = typeof params.sessionId === 'string' && params.sessionId.trim().length > 0;
    const hasRoundNo = typeof params.roundNo === 'number' && Number.isInteger(params.roundNo) && params.roundNo >= 1;
    const hasVersion = typeof params.version === 'number' && Number.isInteger(params.version) && params.version >= 1;
    if (!hasSessionId || !hasRoundNo || !hasVersion) {
      return { status: 'resync_required' as const, activeSession: active };
    }

    // 2. Validate explicit sessionId ownership & active status
    const target = findDrillSessionById(params.sessionId!.trim(), params.userId, params.courseId);
    if (!target) {
      return { status: 'not_found' as const };
    }
    if (target.status === 'archived' || target.id !== active.id) {
      return { status: 'round_archived' as const, activeSession: active };
    }

    // 3. Validate explicit roundNo matches active round
    if (params.roundNo !== active.roundNo) {
      return { status: 'round_archived' as const, activeSession: active };
    }

    // 4. Validate explicit optimistic version matches active session version
    if (params.version !== active.version) {
      return { status: 'stale_version' as const, activeSession: active };
    }

    const nextFilters = params.filters
      ? normalizeDrillFilters({ ...active.filters, ...params.filters })
      : active.filters;
    const nextQIds =
      params.questionIds !== undefined ? params.questionIds.slice(0, 2000) : active.questionIds;
    const nextCurrentQ =
      params.currentQuestionId !== undefined ? params.currentQuestionId : active.currentQuestionId;
    const nextNavPage =
      params.navPage !== undefined ? Math.max(0, Math.floor(params.navPage)) : active.navPage;
    const now = nowIso();

    const upd = db
      .prepare(`
        UPDATE drill_sessions
        SET filters_json = ?,
            question_ids_json = ?,
            current_question_id = ?,
            nav_page = ?,
            version = version + 1,
            updated_at = ?
        WHERE id = ? AND user_id = ? AND course_id = ? AND status = 'active' AND version = ?
      `)
      .run(
        JSON.stringify(nextFilters),
        JSON.stringify(nextQIds),
        nextCurrentQ,
        nextNavPage,
        now,
        active.id,
        params.userId,
        params.courseId,
        active.version
      );

    if (Number(upd.changes || 0) === 0) {
      const latest = getOrCreateActiveDrillSession(params.userId, params.courseId);
      if (latest.id !== active.id || latest.roundNo !== active.roundNo) {
        return { status: 'round_archived' as const, activeSession: latest };
      }
      return { status: 'stale_version' as const, activeSession: latest };
    }

    const savedDraftIds: string[] = [];
    if (draftEntries.length > 0) {
      const delStmt = db.prepare('DELETE FROM drill_drafts WHERE session_id = ? AND user_id = ? AND question_id = ?');
      const upsertStmt = db.prepare(`
        INSERT INTO drill_drafts (session_id, user_id, course_id, question_id, user_answer, user_image_data, user_diagram_code, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, question_id) DO UPDATE SET
          user_answer = excluded.user_answer,
          user_image_data = excluded.user_image_data,
          user_diagram_code = excluded.user_diagram_code,
          updated_at = excluded.updated_at
      `);
      for (const [qid, d] of draftEntries) {
        const userAnswer = typeof d.userAnswer === 'string' ? d.userAnswer : '';
        const userImageData = typeof d.userImageData === 'string' ? d.userImageData : '';
        const userDiagramCode = typeof d.userDiagramCode === 'string' ? d.userDiagramCode : '';
        const updatedAt = typeof d.updatedAt === 'string' && d.updatedAt ? d.updatedAt : now;
        const isEmpty = !userAnswer.trim() && !userImageData.trim() && !userDiagramCode.trim();
        if (isEmpty) {
          delStmt.run(active.id, params.userId, qid);
        } else {
          upsertStmt.run(
            active.id,
            params.userId,
            params.courseId,
            qid,
            userAnswer,
            userImageData,
            userDiagramCode,
            updatedAt
          );
        }
        savedDraftIds.push(qid);
      }
    }

    const updated = findDrillSessionById(active.id, params.userId, params.courseId)!;
    return { status: 'ok' as const, session: updated, savedDraftIds };
  });
}

export function updateActiveDrillSession(params: {
  sessionId: string;
  userId: string;
  filters?: DrillFilterState;
  questionIds?: string[];
  currentQuestionId?: string | null;
  navPage?: number;
}): DrillSessionRow {
  const existing = db
    .prepare('SELECT * FROM drill_sessions WHERE id = ? AND user_id = ?')
    .get(params.sessionId, params.userId) as Record<string, unknown> | undefined;
  if (!existing) throw new Error('Drill session not found');

  const cur = mapSessionRow(existing);
  const nextFilters = params.filters ? normalizeDrillFilters(params.filters) : cur.filters;
  const nextQIds = params.questionIds !== undefined ? params.questionIds.slice(0, 2000) : cur.questionIds;
  const nextCurrentQ = params.currentQuestionId !== undefined ? params.currentQuestionId : cur.currentQuestionId;
  const nextNavPage = params.navPage !== undefined ? Math.max(0, Math.floor(params.navPage)) : cur.navPage;
  const now = nowIso();

  withDbRetry(() => {
    db.prepare(`
      UPDATE drill_sessions
      SET filters_json = ?,
          question_ids_json = ?,
          current_question_id = ?,
          nav_page = ?,
          version = version + 1,
          updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(
      JSON.stringify(nextFilters),
      JSON.stringify(nextQIds),
      nextCurrentQ,
      nextNavPage,
      now,
      params.sessionId,
      params.userId
    );
  });

  const updated = db
    .prepare('SELECT * FROM drill_sessions WHERE id = ? AND user_id = ?')
    .get(params.sessionId, params.userId) as Record<string, unknown>;
  return mapSessionRow(updated);
}

/**
 * Recovers the latest valid `type_drill` submission per question for (userId, courseId),
 * strictly filtered to `exams.mode = 'type_drill'` (NEVER mixing mock_exam / retest_drill / weakness_drill!)
 * and >= sinceIso (Round 1 uses 1970 epoch so ALL historical type_drill submissions are restored!).
 * Zero AI calls, zero token consumption, zero mutation to mastery/mistakes.
 */
export function queryRecoveredTypeDrillSubmissions(
  userId: string,
  courseId: string,
  sinceIso?: string
): Record<string, DrillRecoveredSubmission> {
  const sinceClause = sinceIso && sinceIso !== '1970-01-01T00:00:00.000Z' ? 'AND COALESCE(e.submitted_at, e.started_at) >= ?' : '';
  const binds = sinceClause ? [userId, courseId, sinceIso!] : [userId, courseId];

  const rows = db
    .prepare(`
      SELECT
        ei.id AS exam_item_id,
        ei.exam_id,
        ei.question_id,
        ei.max_score,
        ei.user_answer,
        ei.is_correct,
        ei.earned_score,
        ei.ai_feedback_markdown,
        ei.rubric_breakdown_json,
        ei.knowledge_review_markdown,
        ei.grading_status,
        ei.grading_error,
        ei.sub_scores_json,
        ei.user_image_data,
        ei.user_diagram_code,
        COALESCE(e.submitted_at, e.started_at) AS attempted_at,
        q.answer AS std_answer,
        q.explanation AS std_explanation,
        q.knowledge_points_json
      FROM exams e
      JOIN exam_items ei ON ei.exam_id = e.id
      JOIN questions q ON q.id = ei.question_id
      WHERE e.user_id = ? AND e.course_id = ? AND e.mode = 'type_drill' ${sinceClause}
      ORDER BY COALESCE(e.submitted_at, e.started_at) DESC, ei.rowid DESC
    `)
    .all(...binds) as Array<Record<string, unknown>>;

  const map: Record<string, DrillRecoveredSubmission> = {};
  for (const r of rows) {
    const qid = String(r.question_id);
    if (map[qid]) continue; // Already took the most recent valid type_drill submission for this question
    const gsRaw = String(r.grading_status || 'graded');
    const gradingStatus: DrillRecoveredSubmission['gradingStatus'] =
      gsRaw === 'pending_grade' || gsRaw === 'manual_graded' ? gsRaw : 'graded';
    map[qid] = {
      questionId: qid,
      examId: String(r.exam_id),
      examItemId: String(r.exam_item_id),
      userAnswer: String(r.user_answer || ''),
      userImageData: String(r.user_image_data || ''),
      userDiagramCode: String(r.user_diagram_code || ''),
      gradingStatus,
      gradingError: String(r.grading_error || ''),
      isCorrect: r.is_correct === null || r.is_correct === undefined ? null : Boolean(r.is_correct),
      earnedScore: r.earned_score === null || r.earned_score === undefined ? null : Number(r.earned_score),
      maxScore: Math.max(0.5, Number(r.max_score) || 2),
      aiFeedbackMarkdown: String(r.ai_feedback_markdown || ''),
      rubricBreakdown: safeJsonParse<RubricPointResult[]>(String(r.rubric_breakdown_json || '[]'), []),
      subScores: safeJsonParse<SubScoreResult[]>(String(r.sub_scores_json || '[]'), []),
      knowledgeReviewMarkdown: String(r.knowledge_review_markdown || ''),
      standardAnswer: String(r.std_answer || ''),
      explanation: String(r.std_explanation || ''),
      knowledgePoints: safeJsonParse<string[]>(String(r.knowledge_points_json || '[]'), []),
      attemptedAt: String(r.attempted_at || ''),
    };
  }
  return map;
}

export function listArchivedDrillRounds(userId: string, courseId: string): DrillRoundSummary[] {
  const rows = db
    .prepare(
      `SELECT * FROM drill_sessions
       WHERE user_id = ? AND course_id = ? AND status = 'archived'
       ORDER BY round_no DESC
       LIMIT 30`
    )
    .all(userId, courseId) as Array<Record<string, unknown>>;

  return rows.map((r) => {
    const s = mapSessionRow(r);
    const sum = s.archivedSummary;
    return {
      id: s.id,
      roundNo: s.roundNo,
      status: 'archived',
      startedAt: s.startedAt,
      updatedAt: s.updatedAt,
      answeredCount: Number(sum.answeredCount || 0),
      correctCount: Number(sum.correctCount || 0),
      wrongCount: Number(sum.wrongCount || 0),
      pendingCount: Number(sum.pendingCount || 0),
      filterSummary: String(sum.filterSummary || '全部题型'),
    };
  });
}

export function archiveAndStartNewDrillRound(params: {
  userId: string;
  courseId: string;
  keepFilters?: DrillFilterState;
  filterSummaryLabel?: string;
}): DrillSessionRow {
  return runInTransaction(() => {
    const current = getOrCreateActiveDrillSession(params.userId, params.courseId);
    const subs = Object.values(queryRecoveredTypeDrillSubmissions(params.userId, params.courseId, current.startedAt));
    const summary = {
      answeredCount: subs.length,
      correctCount: subs.filter((s) => s.gradingStatus !== 'pending_grade' && s.isCorrect === true).length,
      wrongCount: subs.filter((s) => s.gradingStatus !== 'pending_grade' && s.isCorrect === false).length,
      pendingCount: subs.filter((s) => s.gradingStatus === 'pending_grade').length,
      filterSummary: params.filterSummaryLabel || current.filters.type || 'all',
    };

    const now = nowIso();
    const nextId = uid();
    const nextFilters = params.keepFilters ? normalizeDrillFilters(params.keepFilters) : { ...current.filters };
    // Reset scopeFilter to 'all' on a fresh round so the user doesn't get stuck on empty "only wrong"
    nextFilters.scopeFilter = 'all';

    db.prepare(`
      UPDATE drill_sessions
      SET status = 'archived',
          archived_summary_json = ?,
          version = version + 1,
          updated_at = ?
      WHERE id = ? AND user_id = ? AND course_id = ? AND status = 'active'
    `).run(JSON.stringify(summary), now, current.id, params.userId, params.courseId);

    // Only delete unsubmitted drafts of the archived round — NEVER delete historical exams / attempts / mistakes / mastery!
    db.prepare('DELETE FROM drill_drafts WHERE session_id = ? AND user_id = ?').run(current.id, params.userId);

    db.prepare(`
      INSERT INTO drill_sessions (
        id, user_id, course_id, round_no, status, filters_json, question_ids_json,
        current_question_id, nav_page, version, archived_summary_json, started_at, updated_at
      ) VALUES (?, ?, ?, ?, 'active', ?, '[]', NULL, 0, 1, '{}', ?, ?)
    `).run(nextId, params.userId, params.courseId, current.roundNo + 1, JSON.stringify(nextFilters), now, now);

    return findActiveDrillSession(params.userId, params.courseId)!;
  });
}

export function listHistoricalTypeDrillAttempts(userId: string, courseId: string, limit = 100): DrillHistoryAttemptItem[] {
  const rows = db
    .prepare(`
      SELECT
        ei.exam_id,
        ei.id AS exam_item_id,
        ei.question_id,
        q.type AS question_type,
        q.stem,
        q.answer AS std_answer,
        ei.user_answer,
        ei.is_correct,
        ei.earned_score,
        ei.max_score,
        ei.grading_status,
        COALESCE(e.submitted_at, e.started_at) AS attempted_at
      FROM exams e
      JOIN exam_items ei ON ei.exam_id = e.id
      JOIN questions q ON q.id = ei.question_id
      WHERE e.user_id = ? AND e.course_id = ? AND e.mode = 'type_drill'
      ORDER BY COALESCE(e.submitted_at, e.started_at) DESC, ei.rowid DESC
      LIMIT ?
    `)
    .all(userId, courseId, Math.min(Math.max(limit, 1), 300)) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    examId: String(r.exam_id),
    examItemId: String(r.exam_item_id),
    questionId: String(r.question_id),
    questionType: String(r.question_type || ''),
    stemPreview: String(r.stem || '').replace(/\s+/g, ' ').slice(0, 100),
    userAnswer: String(r.user_answer || ''),
    standardAnswer: String(r.std_answer || ''),
    isCorrect: r.is_correct === null || r.is_correct === undefined ? null : Boolean(r.is_correct),
    earnedScore: r.earned_score === null || r.earned_score === undefined ? null : Number(r.earned_score),
    maxScore: Math.max(0.5, Number(r.max_score) || 2),
    gradingStatus:
      r.grading_status === 'pending_grade' || r.grading_status === 'manual_graded'
        ? (r.grading_status as 'pending_grade' | 'manual_graded')
        : 'graded',
    attemptedAt: String(r.attempted_at || ''),
  }));
}
