import type {
  SkimFilterMode,
  SkimHintLevel,
  SkimHintPayload,
  SkimQuestionRecord,
  SkimRoundSummary,
} from '../../../shared/contracts/index.ts';
import { db, nowIso, runInTransaction, safeJsonParse, uid, withDbRetry } from '../../db.ts';

export interface ActiveSkimRoundRow {
  id: string;
  userId: string;
  courseId: string;
  roundNo: number;
  status: 'active' | 'archived';
  currentQuestionId: string | null;
  filterMode: SkimFilterMode;
  startedAt: string;
  updatedAt: string;
}

const VALID_FILTERS = new Set<SkimFilterMode>(['all', 'unviewed', 'hinted', 'revealed', 'important', 'weak']);

export function normalizeSkimFilterMode(value: unknown): SkimFilterMode {
  return typeof value === 'string' && VALID_FILTERS.has(value as SkimFilterMode)
    ? (value as SkimFilterMode)
    : 'all';
}

function mapRoundRow(row: Record<string, unknown>): ActiveSkimRoundRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    courseId: String(row.course_id),
    roundNo: Number(row.round_no || 1),
    status: row.status === 'archived' ? 'archived' : 'active',
    currentQuestionId: row.current_question_id ? String(row.current_question_id) : null,
    filterMode: normalizeSkimFilterMode(row.filter_mode),
    startedAt: String(row.started_at),
    updatedAt: String(row.updated_at),
  };
}

export function getOrCreateActiveSkimRound(userId: string, courseId: string): ActiveSkimRoundRow {
  const existing = db
    .prepare(
      `SELECT * FROM skim_rounds
       WHERE user_id = ? AND course_id = ? AND status = 'active'
       ORDER BY round_no DESC LIMIT 1`
    )
    .get(userId, courseId) as Record<string, unknown> | undefined;

  if (existing) return mapRoundRow(existing);

  const maxRow = db
    .prepare('SELECT COALESCE(MAX(round_no), 0) AS maxNo FROM skim_rounds WHERE user_id = ? AND course_id = ?')
    .get(userId, courseId) as { maxNo: number };
  const nextNo = Number(maxRow?.maxNo || 0) + 1;
  const id = uid();
  const now = nowIso();

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO skim_rounds (id, user_id, course_id, round_no, status, current_question_id, filter_mode, started_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', NULL, 'all', ?, ?)
    `).run(id, userId, courseId, nextNo, now, now);
  });

  return {
    id,
    userId,
    courseId,
    roundNo: nextNo,
    status: 'active',
    currentQuestionId: null,
    filterMode: 'all',
    startedAt: now,
    updatedAt: now,
  };
}

export function listSkimRecordsForRound(roundId: string, userId: string): Record<string, SkimQuestionRecord> {
  const rows = db
    .prepare(
      `SELECT * FROM skim_records
       WHERE round_id = ? AND user_id = ?
       ORDER BY last_viewed_at DESC`
    )
    .all(roundId, userId) as Array<Record<string, unknown>>;

  const map: Record<string, SkimQuestionRecord> = {};
  for (const r of rows) {
    const qid = String(r.question_id);
    const maxHint = Math.max(0, Math.min(2, Number(r.max_hint_level || 0))) as 0 | 1 | 2;
    map[qid] = {
      questionId: qid,
      viewed: Boolean(r.viewed),
      maxHintLevel: maxHint,
      answerRevealed: Boolean(r.answer_revealed),
      hasIdea: Boolean(r.has_idea),
      isImportant: Boolean(r.is_important),
      viewCount: Math.max(1, Number(r.view_count || 1)),
      lastViewedAt: String(r.last_viewed_at),
      thinkingSeconds: Math.max(0, Number(r.thinking_seconds || 0)),
    };
  }
  return map;
}

export function listArchivedSkimRounds(userId: string, courseId: string): SkimRoundSummary[] {
  const rows = db
    .prepare(`
      SELECT r.id, r.round_no, r.status, r.started_at, r.updated_at,
        COUNT(sr.id) AS viewed_count,
        SUM(CASE WHEN sr.has_idea = 1 AND sr.max_hint_level = 0 AND sr.answer_revealed = 0 THEN 1 ELSE 0 END) AS has_idea_count,
        SUM(CASE WHEN sr.max_hint_level > 0 AND sr.answer_revealed = 0 THEN 1 ELSE 0 END) AS hinted_count,
        SUM(CASE WHEN sr.answer_revealed = 1 THEN 1 ELSE 0 END) AS revealed_count,
        SUM(CASE WHEN sr.is_important = 1 THEN 1 ELSE 0 END) AS important_count,
        COALESCE(SUM(sr.thinking_seconds), 0) AS total_thinking_seconds
      FROM skim_rounds r
      LEFT JOIN skim_records sr ON sr.round_id = r.id
      WHERE r.user_id = ? AND r.course_id = ? AND r.status = 'archived'
      GROUP BY r.id
      ORDER BY r.round_no DESC
      LIMIT 20
    `)
    .all(userId, courseId) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    roundNo: Number(r.round_no || 1),
    status: 'archived',
    startedAt: String(r.started_at),
    updatedAt: String(r.updated_at),
    viewedCount: Number(r.viewed_count || 0),
    hasIdeaCount: Number(r.has_idea_count || 0),
    hintedCount: Number(r.hinted_count || 0),
    revealedCount: Number(r.revealed_count || 0),
    importantCount: Number(r.important_count || 0),
    totalThinkingSeconds: Number(r.total_thinking_seconds || 0),
  }));
}

export function upsertSkimQuestionRecordTransaction(params: {
  roundId: string;
  userId: string;
  courseId: string;
  questionId: string;
  viewed?: boolean;
  hintLevel?: 0 | 1 | 2;
  answerRevealed?: boolean;
  hasIdea?: boolean;
  isImportant?: boolean;
  incrementViewCount?: boolean;
  thinkingDeltaSeconds?: number;
  currentQuestionId?: string | null;
  filterMode?: SkimFilterMode;
}): SkimQuestionRecord {
  const now = nowIso();
  const safeDelta = Math.max(0, Math.min(300, Math.round(Number(params.thinkingDeltaSeconds) || 0)));

  return runInTransaction(() => {
    const existing = db
      .prepare('SELECT * FROM skim_records WHERE round_id = ? AND user_id = ? AND question_id = ?')
      .get(params.roundId, params.userId, params.questionId) as Record<string, unknown> | undefined;

    const prevHint = existing ? Number(existing.max_hint_level || 0) : 0;
    const nextHint = Math.max(prevHint, Number(params.hintLevel || 0)) as 0 | 1 | 2;
    const prevRevealed = existing ? Boolean(existing.answer_revealed) : false;
    const nextRevealed = prevRevealed || Boolean(params.answerRevealed);
    const prevIdea = existing ? Boolean(existing.has_idea) : false;
    // Viewing answer or using hints is NEVER erased by clicking "有思路，下一题"
    const nextIdea = params.hasIdea !== undefined ? prevIdea || Boolean(params.hasIdea) : prevIdea;
    const prevImportant = existing ? Boolean(existing.is_important) : false;
    const nextImportant = params.isImportant !== undefined ? Boolean(params.isImportant) : prevImportant;
    const prevViews = existing ? Number(existing.view_count || 1) : 0;
    const nextViews = existing
      ? prevViews + (params.incrementViewCount ? 1 : 0)
      : 1;
    const prevThinking = existing ? Number(existing.thinking_seconds || 0) : 0;
    const nextThinking = prevThinking + safeDelta;
    const nextViewed = existing ? true : params.viewed !== false;

    if (existing) {
      db.prepare(`
        UPDATE skim_records
        SET viewed = ?,
            max_hint_level = ?,
            answer_revealed = ?,
            has_idea = ?,
            is_important = ?,
            view_count = ?,
            thinking_seconds = ?,
            last_viewed_at = ?,
            updated_at = ?
        WHERE id = ?
      `).run(
        nextViewed ? 1 : 0,
        nextHint,
        nextRevealed ? 1 : 0,
        nextIdea ? 1 : 0,
        nextImportant ? 1 : 0,
        nextViews,
        nextThinking,
        now,
        now,
        String(existing.id)
      );
    } else {
      db.prepare(`
        INSERT INTO skim_records (
          id, round_id, user_id, course_id, question_id,
          viewed, max_hint_level, answer_revealed, has_idea, is_important,
          view_count, thinking_seconds, last_viewed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        uid(),
        params.roundId,
        params.userId,
        params.courseId,
        params.questionId,
        nextViewed ? 1 : 0,
        nextHint,
        nextRevealed ? 1 : 0,
        nextIdea ? 1 : 0,
        nextImportant ? 1 : 0,
        nextViews,
        nextThinking,
        now,
        now
      );
    }

    const roundUpdates: string[] = ['updated_at = ?'];
    const roundValues: Array<string | null> = [now];
    if (params.currentQuestionId !== undefined) {
      roundUpdates.push('current_question_id = ?');
      roundValues.push(params.currentQuestionId);
    }
    if (params.filterMode !== undefined) {
      roundUpdates.push('filter_mode = ?');
      roundValues.push(normalizeSkimFilterMode(params.filterMode));
    }
    roundValues.push(params.roundId, params.userId);
    db.prepare(`UPDATE skim_rounds SET ${roundUpdates.join(', ')} WHERE id = ? AND user_id = ?`).run(...roundValues);

    return {
      questionId: params.questionId,
      viewed: nextViewed,
      maxHintLevel: nextHint,
      answerRevealed: nextRevealed,
      hasIdea: nextIdea,
      isImportant: nextImportant,
      viewCount: nextViews,
      lastViewedAt: now,
      thinkingSeconds: nextThinking,
    };
  });
}

export function updateSkimRoundMeta(
  roundId: string,
  userId: string,
  patch: { currentQuestionId?: string | null; filterMode?: SkimFilterMode }
): string {
  const now = nowIso();
  const sets: string[] = ['updated_at = ?'];
  const vals: Array<string | null> = [now];
  if (patch.currentQuestionId !== undefined) {
    sets.push('current_question_id = ?');
    vals.push(patch.currentQuestionId);
  }
  if (patch.filterMode !== undefined) {
    sets.push('filter_mode = ?');
    vals.push(normalizeSkimFilterMode(patch.filterMode));
  }
  vals.push(roundId, userId);
  withDbRetry(() => {
    db.prepare(`UPDATE skim_rounds SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).run(...vals);
  });
  return now;
}

export function archiveAndStartNewSkimRound(
  userId: string,
  courseId: string,
  keepFilterMode: SkimFilterMode = 'all'
): ActiveSkimRoundRow {
  const now = nowIso();
  return runInTransaction(() => {
    db.prepare(
      `UPDATE skim_rounds SET status = 'archived', updated_at = ?
       WHERE user_id = ? AND course_id = ? AND status = 'active'`
    ).run(now, userId, courseId);

    const maxRow = db
      .prepare('SELECT COALESCE(MAX(round_no), 0) AS maxNo FROM skim_rounds WHERE user_id = ? AND course_id = ?')
      .get(userId, courseId) as { maxNo: number };
    const nextNo = Number(maxRow?.maxNo || 0) + 1;
    const id = uid();

    db.prepare(`
      INSERT INTO skim_rounds (id, user_id, course_id, round_no, status, current_question_id, filter_mode, started_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', NULL, ?, ?, ?)
    `).run(id, userId, courseId, nextNo, keepFilterMode, now, now);

    return {
      id,
      userId,
      courseId,
      roundNo: nextNo,
      status: 'active',
      currentQuestionId: null,
      filterMode: keepFilterMode,
      startedAt: now,
      updatedAt: now,
    };
  });
}

export function findCachedQuestionHint(params: {
  questionId: string;
  level: SkimHintLevel;
  questionVersion: string;
  contextHash: string;
  scopeOwnerKey: string;
}): { payload: SkimHintPayload; source: string; model: string } | null {
  const row = db
    .prepare(`
      SELECT payload_json, source, model
      FROM question_hint_cache
      WHERE question_id = ? AND hint_level = ? AND question_version = ? AND context_hash = ? AND scope_owner_key = ?
      LIMIT 1
    `)
    .get(
      params.questionId,
      params.level,
      params.questionVersion,
      params.contextHash,
      params.scopeOwnerKey
    ) as { payload_json: string; source: string; model: string } | undefined;

  if (!row) return null;
  const parsed = safeJsonParse<SkimHintPayload | null>(row.payload_json, null);
  if (!parsed) return null;
  return { payload: parsed, source: row.source || 'cache', model: row.model || '' };
}

export function saveCachedQuestionHint(params: {
  questionId: string;
  courseId: string;
  level: SkimHintLevel;
  questionVersion: string;
  contextHash: string;
  scopeOwnerKey: string;
  payload: SkimHintPayload;
  source: 'local' | 'ai';
  model?: string;
}): void {
  const now = nowIso();
  withDbRetry(() => {
    db.prepare(`
      INSERT INTO question_hint_cache (
        id, question_id, course_id, hint_level, question_version, context_hash, scope_owner_key,
        payload_json, source, model, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(question_id, hint_level, question_version, context_hash, scope_owner_key) DO UPDATE SET
        payload_json = excluded.payload_json,
        source = excluded.source,
        model = excluded.model,
        updated_at = excluded.updated_at
    `).run(
      uid(),
      params.questionId,
      params.courseId,
      params.level,
      params.questionVersion,
      params.contextHash,
      params.scopeOwnerKey,
      JSON.stringify(params.payload),
      params.source,
      params.model || '',
      now,
      now
    );
  });
}

export interface SkimQuestionContextData {
  courseName: string;
  chapterTitle: string;
  chapterSummary: string;
  kps: Array<{
    id: string;
    name: string;
    summary: string;
    formulas: string;
    textbookRef: string;
  }>;
}

export function getSkimQuestionContextData(
  courseId: string,
  chapterId: string | null,
  questionId: string
): SkimQuestionContextData {
  const course = db.prepare('SELECT name FROM courses WHERE id = ?').get(courseId) as { name?: string } | undefined;
  const chapter = chapterId
    ? (db.prepare('SELECT title, guide_markdown, content FROM chapters WHERE id = ?').get(chapterId) as
        | { title?: string; guide_markdown?: string; content?: string }
        | undefined)
    : undefined;

  const kpRows = db
    .prepare(`
      SELECT kp.id, kp.name, COALESCE(kp.summary, '') AS summary,
             COALESCE(kp.formulas, '') AS formulas, COALESCE(kp.textbook_ref, '') AS textbook_ref
      FROM question_knowledge_points qkp
      JOIN knowledge_points kp ON kp.id = qkp.kp_id
      WHERE qkp.question_id = ? AND qkp.status IN ('confirmed', 'pending_review')
      ORDER BY CASE qkp.status WHEN 'confirmed' THEN 0 ELSE 1 END, qkp.confidence DESC
      LIMIT 6
    `)
    .all(questionId) as Array<{ id: string; name: string; summary: string; formulas: string; textbook_ref: string }>;

  const guidePreview = (chapter?.guide_markdown || chapter?.content || '').replace(/\s+/g, ' ').slice(0, 600);

  return {
    courseName: String(course?.name || ''),
    chapterTitle: String(chapter?.title || ''),
    chapterSummary: guidePreview,
    kps: kpRows.map((k) => ({
      id: k.id,
      name: k.name,
      summary: k.summary,
      formulas: k.formulas,
      textbookRef: k.textbook_ref,
    })),
  };
}
