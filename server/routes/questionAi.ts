import { Router } from 'express';
import { db, nowIso, withDbRetry } from '../db.ts';
import { getReqUserId } from '../shared/authContext.ts';
import { assertQuestionVisible, requireAuthUser } from '../services/permissions.ts';
import { assertCourseAccess } from '../services/coursePermissions.ts';
import { getShanghaiDate } from '../services/time.ts';
import { upsertBookmarkForUser } from '../modules/bookmarks/index.ts';

/**
 * Legacy Question-Specific AI Tutor Router (RETIRED FOR WRITES — READ-ONLY COMPATIBILITY).
 *
 * Product decision:
 * - Question-side AI drawer has been retired in favor of the unified Global AI Private Teacher
 *   (`/api/ai-agent/*` + `GlobalAiTeacher` floating assistant).
 * - Historical `question_ai_conversations` and `question_ai_messages` tables and rows are
 *   strictly preserved (NEVER dropped or cleared) and remain readable both here (read-only)
 *   and inside Global AI Teacher's unified history (`globalTutorStore.ts`).
 * - Bookmarking and appending historical messages to personal notes remain supported with
 *   strict per-user ownership checks.
 * - All write/create endpoints that would create new orphan legacy conversations/messages
 *   return HTTP 410 Gone with a clear deprecation notice pointing to `/api/ai-agent/chat/stream`.
 */
const router = Router();

export type TutorMode = 'hint' | 'detailed' | 'exam_fast';

const DEPRECATED_WRITE_PAYLOAD = {
  error: '题目侧边 AI 助教已下线，请使用右下角全局悬浮 AI 私人老师进行提问（新接口：/api/ai-agent/chat/stream）',
  code: 'QUESTION_AI_DEPRECATED',
  deprecated: true,
  readOnly: true,
  replacement: '/api/ai-agent/chat/stream',
};

function serializeMessage(m: Record<string, unknown>) {
  return {
    id: String(m.id),
    conversationId: String(m.conversation_id),
    seq: Number(m.seq || 0),
    role: String(m.role) as 'user' | 'assistant',
    content: String(m.content || ''),
    quotedText: String(m.quoted_text || ''),
    mode: String(m.mode || 'detailed') as TutorMode,
    isBookmarked: Boolean(m.is_bookmarked),
    addedToNote: Boolean(m.added_to_note),
    usageLogId: m.usage_log_id ? String(m.usage_log_id) : null,
    promptTokens: m.prompt_tokens === null || m.prompt_tokens === undefined ? null : Number(m.prompt_tokens),
    completionTokens: m.completion_tokens === null || m.completion_tokens === undefined ? null : Number(m.completion_tokens),
    totalTokens: m.total_tokens === null || m.total_tokens === undefined ? null : Number(m.total_tokens),
    estimatedCost: m.estimated_cost === null || m.estimated_cost === undefined ? null : Number(m.estimated_cost),
    createdAt: String(m.created_at),
  };
}

// =========================================================================
// 1. READ-ONLY HISTORICAL CONVERSATION STATE (STRICTLY PER-USER & VISIBILITY-SCOPED)
// =========================================================================

router.get('/question/:questionId/state', (req, res) => {
  const user = requireAuthUser(req);
  const userId = user.id;
  const questionId = req.params.questionId;
  const requestedConvId = typeof req.query.conversationId === 'string' ? req.query.conversationId : '';

  const qRow = assertQuestionVisible(questionId, user);
  assertCourseAccess(user, String(qRow.course_id));

  const conversations = (
    db
      .prepare(`
        SELECT * FROM question_ai_conversations
        WHERE user_id = ? AND question_id = ?
        ORDER BY updated_at DESC
        LIMIT 20
      `)
      .all(userId, questionId) as Array<Record<string, unknown>>
  ).map((c) => ({
    id: String(c.id),
    courseId: String(c.course_id),
    questionId: String(c.question_id),
    title: String(c.title || '新对话'),
    mode: String(c.mode || 'detailed') as TutorMode,
    messageCount: Number(c.message_count || 0),
    hasMemorySummary: Boolean(String(c.summary_memory || '').trim()),
    createdAt: String(c.created_at),
    updatedAt: String(c.updated_at),
  }));

  const activeConv =
    (requestedConvId ? conversations.find((c) => c.id === requestedConvId) : null) || conversations[0] || null;

  const messages = activeConv
    ? (
        db
          .prepare('SELECT * FROM question_ai_messages WHERE conversation_id = ? AND user_id = ? ORDER BY seq ASC')
          .all(activeConv.id, userId) as Array<Record<string, unknown>>
      ).map(serializeMessage)
    : [];

  res.json({
    deprecated: true,
    readOnly: true,
    replacement: '/api/ai-agent/chat/stream',
    questionId,
    courseId: String(qRow.course_id),
    quickPrompts: [],
    conversations,
    activeConversationId: activeConv?.id || null,
    messages,
  });
});

// =========================================================================
// 2. DEPRECATED WRITE / CREATE ENDPOINTS (HTTP 410 GONE — ZERO NEW LEGACY ROWS)
// =========================================================================

router.post('/question/:questionId/conversations', (req, res) => {
  requireAuthUser(req);
  res.status(410).json(DEPRECATED_WRITE_PAYLOAD);
});

router.post('/question/:questionId/ask', (req, res) => {
  requireAuthUser(req);
  res.status(410).json(DEPRECATED_WRITE_PAYLOAD);
});

router.delete('/question/:questionId/conversations', (req, res) => {
  requireAuthUser(req);
  res.status(410).json(DEPRECATED_WRITE_PAYLOAD);
});

router.delete('/conversations/:convId', (req, res) => {
  requireAuthUser(req);
  res.status(410).json(DEPRECATED_WRITE_PAYLOAD);
});

// =========================================================================
// 3. HISTORICAL MESSAGE BOOKMARK & APPEND TO PERSONAL QUESTION REVIEW NOTES
// =========================================================================

router.patch('/messages/:msgId/bookmark', (req, res) => {
  const userId = getReqUserId(req);
  const existing = db
    .prepare('SELECT id, is_bookmarked FROM question_ai_messages WHERE id = ? AND user_id = ?')
    .get(req.params.msgId, userId) as { id: string; is_bookmarked: number } | undefined;

  if (!existing) {
    res.status(404).json({ error: '消息不存在或无权操作' });
    return;
  }

  const nextVal = existing.is_bookmarked ? 0 : 1;
  withDbRetry(() => {
    db.prepare('UPDATE question_ai_messages SET is_bookmarked = ? WHERE id = ? AND user_id = ?').run(
      nextVal,
      req.params.msgId,
      userId
    );
  });
  res.json({ ok: true, isBookmarked: Boolean(nextVal) });
});

router.post('/messages/:msgId/add-to-note', (req, res) => {
  const userId = getReqUserId(req);
  const msg = db
    .prepare(`
      SELECT m.*, q.course_id
      FROM question_ai_messages m
      JOIN questions q ON m.question_id = q.id
      WHERE m.id = ? AND m.user_id = ?
    `)
    .get(req.params.msgId, userId) as Record<string, unknown> | undefined;

  if (!msg) {
    res.status(404).json({ error: '消息不存在或无权操作' });
    return;
  }

  const courseId = String(msg.course_id);
  const questionId = String(msg.question_id);
  const now = nowIso();
  const excerpt = String(msg.content || '').trim();
  const header = `【AI 助教要点摘录 · ${getShanghaiDate(now)}】`;

  const existingRow = db
    .prepare("SELECT is_bookmarked FROM user_notes_bookmarks WHERE user_id = ? AND target_type = 'question' AND target_id = ?")
    .get(userId, questionId) as { is_bookmarked: number } | undefined;

  const saved = upsertBookmarkForUser(userId, {
    courseId,
    targetType: 'question',
    targetId: questionId,
    isBookmarked: existingRow ? Boolean(existingRow.is_bookmarked) : true,
    noteMarkdown: excerpt,
    mode: 'append',
    appendHeader: header,
  });

  withDbRetry(() => {
    db.prepare('UPDATE question_ai_messages SET added_to_note = 1 WHERE id = ? AND user_id = ?').run(
      req.params.msgId,
      userId
    );
  });

  res.json({
    ok: true,
    addedToNote: true,
    courseId: saved.courseId,
    targetType: saved.targetType,
    targetId: saved.targetId,
    isBookmarked: saved.isBookmarked,
    noteMarkdown: saved.noteMarkdown,
    updatedAt: saved.updatedAt,
  });
});

export default router;
