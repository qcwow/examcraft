import { db, uid, nowIso, safeJsonParse, withDbRetry } from '../db.ts';
import { HttpError } from './permissions.ts';
import { buildCourseContext } from './courseContext.ts';
import { canAccessCourse, getEffectiveCourseConfigForUser, listUserActiveShelfCourses, type CourseRow } from './coursePermissions.ts';
import { getUserQuotaStatus } from './aiMetering.ts';
import { computeCoursePersonalStats, computeGlobalPersonalStats } from './stats.ts';
import { computeDaysUntilShanghai } from './time.ts';
import { formatStructuredTablesForAiPrompt, normalizeStructuredTables } from './questionTableQuality.ts';
import { upsertBookmarkForUser } from '../modules/bookmarks/index.ts';
import type { AiPageContext, AiProviderId, AuthUser, ControlledUiAction } from '../../shared/contracts/index.ts';

export interface GlobalConversationRecord {
  id: string;
  userId: string;
  courseId: string | null;
  questionId: string | null;
  chapterId: string | null;
  pageId: string;
  providerId: string;
  model: string;
  title: string;
  isPinned: boolean;
  contextLocked: boolean;
  lockedContext: AiPageContext | null;
  summaryText: string;
  totalTokens: number;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  legacySource?: 'question_ai';
}

export interface GlobalMessageRecord {
  id: string;
  conversationId: string;
  userId: string;
  role: 'user' | 'assistant';
  content: string;
  providerId: string;
  model: string;
  teachingMode: string;
  quotedText: string;
  contextSnapshot: AiPageContext | null;
  attachments: Array<{ type: 'image'; mimeType: string; preview?: string; label?: string }>;
  toolCalls: Array<{ name: string; status: string; summary?: string }>;
  uiActions: ControlledUiAction[];
  usageLogId: string | null;
  usageSummary: {
    provider?: string;
    model?: string;
    promptTokens?: number | null;
    completionTokens?: number | null;
    totalTokens?: number | null;
    cacheHitTokens?: number | null;
    cacheMissTokens?: number | null;
    reasoningTokens?: number | null;
    estimatedCost?: number | null;
    currency?: string;
    usageSource?: string;
    durationMs?: number;
  } | null;
  isBookmarked: boolean;
  addedToNote: boolean;
  status: string;
  createdAt: string;
}

export interface HydratedPageContextResult {
  examLockActive: boolean;
  examLockReason: string;
  contextLabel: string;
  structuredSummary: string;
  courseId: string | null;
  courseName: string | null;
  questionId: string | null;
  chapterId: string | null;
  answerRevealedServer: boolean;
  questionUserImageData: string | null;
  hasQuestionContext: boolean;
}

function mapConversationRow(row: Record<string, unknown>): GlobalConversationRecord {
  const snap = row.context_snapshot_json
    ? safeJsonParse<{ locked?: boolean; context?: AiPageContext | null }>(String(row.context_snapshot_json), {})
    : {};
  return {
    id: String(row.id),
    userId: String(row.user_id),
    courseId: row.course_id ? String(row.course_id) : null,
    questionId: row.question_id ? String(row.question_id) : null,
    chapterId: row.chapter_id ? String(row.chapter_id) : null,
    pageId: String(row.scope_type || 'command'),
    providerId: String(row.provider_id || 'deepseek'),
    model: String(row.model_name || ''),
    title: String(row.title || '新对话'),
    isPinned: Boolean(row.is_pinned),
    contextLocked: Boolean(snap.locked),
    lockedContext: snap.context || null,
    summaryText: String(row.summary_memory || ''),
    totalTokens: Number(row.total_tokens || 0),
    messageCount: Number(row.message_count || 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapMessageRow(row: Record<string, unknown>): GlobalMessageRecord {
  const hasUsage =
    row.total_tokens !== null && row.total_tokens !== undefined
      ? true
      : Boolean(row.usage_log_id) || row.usage_source === 'provider_usage';
  return {
    id: String(row.id),
    conversationId: String(row.conversation_id),
    userId: String(row.user_id),
    role: row.role === 'user' ? 'user' : 'assistant',
    content: String(row.content || ''),
    providerId: String(row.provider_id || ''),
    model: String(row.model_name || ''),
    teachingMode: 'auto',
    quotedText: String(row.quoted_text || ''),
    contextSnapshot: row.context_snapshot_json
      ? safeJsonParse<AiPageContext | null>(String(row.context_snapshot_json), null)
      : null,
    attachments: safeJsonParse<Array<{ type: 'image'; mimeType: string; preview?: string; label?: string }>>(
      String(row.attachments_json || '[]'),
      []
    ),
    toolCalls: safeJsonParse<Array<{ name: string; status: string; summary?: string }>>(
      String(row.tool_calls_json || '[]'),
      []
    ),
    uiActions: safeJsonParse<ControlledUiAction[]>(String(row.ui_actions_json || '[]'), []),
    usageLogId: row.usage_log_id ? String(row.usage_log_id) : null,
    usageSummary: hasUsage
      ? {
          provider: String(row.provider_id || ''),
          model: String(row.model_name || ''),
          promptTokens: row.prompt_tokens === null || row.prompt_tokens === undefined ? null : Number(row.prompt_tokens),
          completionTokens:
            row.completion_tokens === null || row.completion_tokens === undefined ? null : Number(row.completion_tokens),
          totalTokens: row.total_tokens === null || row.total_tokens === undefined ? null : Number(row.total_tokens),
          cacheHitTokens:
            row.cache_hit_tokens === null || row.cache_hit_tokens === undefined ? null : Number(row.cache_hit_tokens),
          cacheMissTokens:
            row.prompt_tokens !== null && row.cache_hit_tokens !== null
              ? Math.max(0, Number(row.prompt_tokens) - Number(row.cache_hit_tokens))
              : null,
          reasoningTokens:
            row.reasoning_tokens === null || row.reasoning_tokens === undefined ? null : Number(row.reasoning_tokens),
          estimatedCost:
            row.estimated_cost === null || row.estimated_cost === undefined ? null : Number(row.estimated_cost),
          currency: String(row.currency || 'CNY'),
          usageSource: String(row.usage_source || 'unknown'),
          durationMs: Number(row.duration_ms || 0),
        }
      : null,
    isBookmarked: Boolean(row.is_bookmarked),
    addedToNote: Boolean(row.added_to_note),
    status: String(row.status || 'completed'),
    createdAt: String(row.created_at),
  };
}

export function listGlobalConversations(
  userId: string,
  filters?: { courseId?: string; questionId?: string; search?: string; limit?: number }
): GlobalConversationRecord[] {
  const conds = ['user_id = ?'];
  const binds: (string | number)[] = [userId];
  if (filters?.courseId) {
    conds.push('course_id = ?');
    binds.push(filters.courseId);
  }
  if (filters?.questionId) {
    conds.push('question_id = ?');
    binds.push(filters.questionId);
  }
  if (filters?.search && filters.search.trim()) {
    conds.push('(title LIKE ? OR summary_memory LIKE ?)');
    const kw = `%${filters.search.trim()}%`;
    binds.push(kw, kw);
  }
  const limit = Math.min(Math.max(Number(filters?.limit || 50), 1), 100);
  const rows = db
    .prepare(`
      SELECT c.*,
             COALESCE((SELECT SUM(COALESCE(m.total_tokens, 0)) FROM ai_messages m WHERE m.conversation_id = c.id), 0) AS total_tokens
      FROM ai_conversations c
      WHERE ${conds.map((c) => `c.${c}`).join(' AND ')}
      ORDER BY c.is_pinned DESC, c.updated_at DESC
      LIMIT ?
    `)
    .all(...binds, limit) as Array<Record<string, unknown>>;

  const items = rows.map(mapConversationRow);

  // Also include legacy question_ai_conversations when browsing history or looking up a specific question
  if (items.length < limit) {
    const legConds = ['qc.user_id = ?'];
    const legBinds: (string | number)[] = [userId];
    if (filters?.courseId) {
      legConds.push('qc.course_id = ?');
      legBinds.push(filters.courseId);
    }
    if (filters?.questionId) {
      legConds.push('qc.question_id = ?');
      legBinds.push(filters.questionId);
    }
    if (filters?.search && filters.search.trim()) {
      legConds.push('(qc.title LIKE ? OR qc.summary_text LIKE ?)');
      const kw = `%${filters.search.trim()}%`;
      legBinds.push(kw, kw);
    }
    const legRows = db
      .prepare(`
        SELECT qc.*, (SELECT COUNT(*) FROM question_ai_messages qm WHERE qm.conversation_id = qc.id) AS msg_cnt
        FROM question_ai_conversations qc
        WHERE ${legConds.join(' AND ')}
        ORDER BY qc.updated_at DESC
        LIMIT ?
      `)
      .all(...legBinds, Math.max(10, limit - items.length)) as Array<Record<string, unknown>>;

    const existingIds = new Set(items.map((c) => c.id));
    for (const r of legRows) {
      const legacyId = `legacy_q:${String(r.id)}`;
      if (existingIds.has(legacyId)) continue;
      items.push({
        id: legacyId,
        userId: String(r.user_id),
        courseId: r.course_id ? String(r.course_id) : null,
        questionId: r.question_id ? String(r.question_id) : null,
        chapterId: null,
        pageId: 'drill',
        providerId: 'deepseek',
        model: '',
        title: `[题目历史] ${String(r.title || '题目追问')}`,
        isPinned: false,
        contextLocked: true,
        lockedContext: null,
        summaryText: String(r.summary_text || ''),
        totalTokens: 0,
        messageCount: Number(r.msg_cnt || 0),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
        legacySource: 'question_ai',
      });
    }
  }

  return items;
}

export function getGlobalConversationOwned(userId: string, conversationId: string): GlobalConversationRecord {
  if (conversationId.startsWith('legacy_q:')) {
    const realId = conversationId.slice('legacy_q:'.length);
    const row = db
      .prepare('SELECT * FROM question_ai_conversations WHERE id = ? AND user_id = ?')
      .get(realId, userId) as Record<string, unknown> | undefined;
    if (!row) throw new HttpError(404, '对话不存在或无权限访问', 'NOT_FOUND');
    const msgCnt = db
      .prepare('SELECT COUNT(*) AS c FROM question_ai_messages WHERE conversation_id = ?')
      .get(realId) as { c: number };
    const legCourseId = row.course_id ? String(row.course_id) : null;
    const legQuestionId = row.question_id ? String(row.question_id) : null;
    const legCourseName = legCourseId
      ? ((db.prepare('SELECT name FROM courses WHERE id = ?').get(legCourseId) as { name?: string } | undefined)?.name ?? null)
      : null;
    const legLockedContext: AiPageContext | null = legQuestionId
      ? {
          pageId: 'drill',
          pageTitle: '历史题目对话归档',
          courseId: legCourseId,
          courseName: legCourseName,
          questionId: legQuestionId,
          answerRevealed: true,
          currentAction: '查看历史题目AI对话归档（只读）',
        }
      : null;
    return {
      id: conversationId,
      userId: String(row.user_id),
      courseId: legCourseId,
      questionId: legQuestionId,
      chapterId: null,
      pageId: 'drill',
      providerId: 'deepseek',
      model: '',
      title: `[题目历史] ${String(row.title || '题目追问')}`,
      isPinned: false,
      contextLocked: Boolean(legLockedContext),
      lockedContext: legLockedContext,
      summaryText: String(row.summary_text || ''),
      totalTokens: 0,
      messageCount: Number(msgCnt?.c || 0),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      legacySource: 'question_ai',
    };
  }

  const row = db
    .prepare(`
      SELECT c.*,
             COALESCE((SELECT SUM(COALESCE(m.total_tokens, 0)) FROM ai_messages m WHERE m.conversation_id = c.id), 0) AS total_tokens
      FROM ai_conversations c
      WHERE c.id = ? AND c.user_id = ?
    `)
    .get(conversationId, userId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new HttpError(404, '对话不存在或无权限访问', 'NOT_FOUND');
  }
  return mapConversationRow(row);
}

export function createGlobalConversation(
  userId: string,
  params: {
    courseId?: string | null;
    questionId?: string | null;
    chapterId?: string | null;
    pageId?: string;
    providerId?: AiProviderId;
    model?: string;
    title?: string;
    contextLocked?: boolean;
    lockedContext?: AiPageContext | null;
  }
): GlobalConversationRecord {
  const id = uid();
  const now = nowIso();
  const title = (params.title || '新对话').trim().slice(0, 80) || '新对话';
  const ctxSnap = JSON.stringify({
    locked: Boolean(params.contextLocked),
    context: params.lockedContext || null,
  });
  withDbRetry(() => {
    db.prepare(`
      INSERT INTO ai_conversations (
        id, user_id, course_id, question_id, chapter_id, scope_type, provider_id, model_name,
        teaching_mode, title, is_pinned, summary_memory, compressed_until_seq, message_count,
        context_snapshot_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, 0, '', 0, 0, ?, ?, ?)
    `).run(
      id,
      userId,
      params.courseId || null,
      params.questionId || null,
      params.chapterId || null,
      params.pageId || 'command',
      params.providerId || 'deepseek',
      params.model || '',
      title,
      ctxSnap,
      now,
      now
    );
  });
  return getGlobalConversationOwned(userId, id);
}

export function updateGlobalConversation(
  userId: string,
  conversationId: string,
  patch: {
    title?: string;
    isPinned?: boolean;
    providerId?: string;
    model?: string;
    contextLocked?: boolean;
    lockedContext?: AiPageContext | null;
    summaryText?: string;
    courseId?: string | null;
    questionId?: string | null;
    chapterId?: string | null;
    pageId?: string;
  }
): GlobalConversationRecord {
  if (conversationId.startsWith('legacy_q:')) {
    throw new HttpError(400, '历史题目对话为只读归档，请开启新对话继续追问', 'LEGACY_READONLY');
  }
  const existing = getGlobalConversationOwned(userId, conversationId);
  const now = nowIso();
  const nextLocked = patch.contextLocked !== undefined ? patch.contextLocked : existing.contextLocked;
  const nextLockedCtx = patch.lockedContext !== undefined ? patch.lockedContext : existing.lockedContext;
  withDbRetry(() => {
    db.prepare(`
      UPDATE ai_conversations SET
        title = ?,
        is_pinned = ?,
        provider_id = ?,
        model_name = ?,
        context_snapshot_json = ?,
        summary_memory = ?,
        course_id = ?,
        question_id = ?,
        chapter_id = ?,
        scope_type = ?,
        updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(
      patch.title !== undefined ? String(patch.title).trim().slice(0, 80) || existing.title : existing.title,
      patch.isPinned !== undefined ? (patch.isPinned ? 1 : 0) : existing.isPinned ? 1 : 0,
      patch.providerId !== undefined ? patch.providerId : existing.providerId,
      patch.model !== undefined ? patch.model : existing.model,
      JSON.stringify({ locked: nextLocked, context: nextLockedCtx || null }),
      patch.summaryText !== undefined ? patch.summaryText : existing.summaryText,
      patch.courseId !== undefined ? patch.courseId : existing.courseId,
      patch.questionId !== undefined ? patch.questionId : existing.questionId,
      patch.chapterId !== undefined ? patch.chapterId : existing.chapterId,
      patch.pageId !== undefined ? patch.pageId : existing.pageId,
      now,
      conversationId,
      userId
    );
  });
  return getGlobalConversationOwned(userId, conversationId);
}

export function deleteGlobalConversation(userId: string, conversationId: string): void {
  if (conversationId.startsWith('legacy_q:')) {
    getGlobalConversationOwned(userId, conversationId);
    throw new HttpError(400, '历史题目对话为只读归档，禁止删除历史记录', 'LEGACY_READONLY');
  }
  getGlobalConversationOwned(userId, conversationId);
  withDbRetry(() => {
    db.prepare('DELETE FROM ai_conversations WHERE id = ? AND user_id = ?').run(conversationId, userId);
  });
}

export function listGlobalMessages(userId: string, conversationId: string, limit = 120): GlobalMessageRecord[] {
  // Enforce ownership first
  getGlobalConversationOwned(userId, conversationId);

  if (conversationId.startsWith('legacy_q:')) {
    const realId = conversationId.slice('legacy_q:'.length);
    const rows = db
      .prepare(`
        SELECT * FROM question_ai_messages
        WHERE conversation_id = ? AND user_id = ?
        ORDER BY created_at ASC
        LIMIT ?
      `)
      .all(realId, userId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: `legacy_m:${String(r.id)}`,
      conversationId,
      userId: String(r.user_id),
      role: r.role === 'user' ? 'user' : 'assistant',
      content: String(r.content || ''),
      providerId: 'deepseek',
      model: '',
      teachingMode: String(r.mode || 'detailed'),
      quotedText: String(r.quoted_text || ''),
      contextSnapshot: null,
      attachments: [],
      toolCalls: [],
      uiActions: [],
      usageLogId: r.usage_log_id ? String(r.usage_log_id) : null,
      usageSummary: r.usage_summary_json
        ? safeJsonParse<GlobalMessageRecord['usageSummary']>(String(r.usage_summary_json), null)
        : null,
      isBookmarked: Boolean(r.is_bookmarked),
      addedToNote: Boolean(r.added_to_note),
      status: 'completed',
      createdAt: String(r.created_at),
    }));
  }

  const rows = db
    .prepare(`
      SELECT * FROM ai_messages
      WHERE conversation_id = ? AND user_id = ?
      ORDER BY created_at ASC
      LIMIT ?
    `)
    .all(conversationId, userId, limit) as Array<Record<string, unknown>>;
  return rows.map(mapMessageRow);
}

export function getGlobalMessageOwned(userId: string, messageId: string): GlobalMessageRecord {
  if (messageId.startsWith('legacy_m:')) {
    const realId = messageId.slice('legacy_m:'.length);
    const row = db
      .prepare('SELECT * FROM question_ai_messages WHERE id = ? AND user_id = ?')
      .get(realId, userId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new HttpError(404, '历史消息不存在或无权限访问', 'NOT_FOUND');
    }
    return {
      id: messageId,
      conversationId: `legacy_q:${String(row.conversation_id)}`,
      userId: String(row.user_id),
      role: row.role === 'user' ? 'user' : 'assistant',
      content: String(row.content || ''),
      providerId: 'deepseek',
      model: '',
      teachingMode: String(row.mode || 'detailed'),
      quotedText: String(row.quoted_text || ''),
      contextSnapshot: null,
      attachments: [],
      toolCalls: [],
      uiActions: [],
      usageLogId: row.usage_log_id ? String(row.usage_log_id) : null,
      usageSummary: row.usage_summary_json
        ? safeJsonParse<GlobalMessageRecord['usageSummary']>(String(row.usage_summary_json), null)
        : null,
      isBookmarked: Boolean(row.is_bookmarked),
      addedToNote: Boolean(row.added_to_note),
      status: 'completed',
      createdAt: String(row.created_at),
    };
  }

  const row = db
    .prepare('SELECT * FROM ai_messages WHERE id = ? AND user_id = ?')
    .get(messageId, userId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new HttpError(404, '消息不存在或无权限访问', 'NOT_FOUND');
  }
  return mapMessageRow(row);
}

export function appendGlobalMessage(params: {
  conversationId: string;
  userId: string;
  role: 'user' | 'assistant';
  content: string;
  providerId?: string;
  model?: string;
  teachingMode?: string;
  quotedText?: string;
  contextSnapshot?: AiPageContext | null;
  attachments?: Array<{ type: 'image'; mimeType: string; preview?: string; label?: string }>;
  toolCalls?: Array<{ name: string; status: string; summary?: string }>;
  uiActions?: ControlledUiAction[];
  usageLogId?: string | null;
  usageSummary?: GlobalMessageRecord['usageSummary'];
  status?: string;
  addTokensToConversation?: number;
}): GlobalMessageRecord {
  const id = uid();
  const now = nowIso();
  const u = params.usageSummary;

  withDbRetry(() => {
    const seqRow = db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM ai_messages WHERE conversation_id = ?')
      .get(params.conversationId) as { s: number };
    const nextSeq = Number(seqRow?.s || 0) + 1;

    db.prepare(`
      INSERT INTO ai_messages (
        id, conversation_id, user_id, seq, role, content, provider_id, model_name,
        quoted_text, context_snapshot_json, attachments_json, tool_calls_json, ui_actions_json,
        is_bookmarked, added_to_note, usage_log_id,
        prompt_tokens, completion_tokens, total_tokens, cache_hit_tokens, reasoning_tokens,
        estimated_cost, currency, usage_source, duration_ms, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      params.conversationId,
      params.userId,
      nextSeq,
      params.role,
      params.content,
      params.providerId || '',
      params.model || '',
      params.quotedText || '',
      params.contextSnapshot ? JSON.stringify(params.contextSnapshot) : '{}',
      JSON.stringify(params.attachments || []),
      JSON.stringify(params.toolCalls || []),
      JSON.stringify(params.uiActions || []),
      params.usageLogId || null,
      u?.promptTokens ?? null,
      u?.completionTokens ?? null,
      u?.totalTokens ?? null,
      u?.cacheHitTokens ?? null,
      u?.reasoningTokens ?? null,
      u?.estimatedCost ?? null,
      u?.currency || 'CNY',
      u?.usageSource || 'unknown',
      u?.durationMs ?? 0,
      params.status || 'completed',
      now
    );

    db.prepare(`
      UPDATE ai_conversations
      SET message_count = message_count + 1,
          updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(now, params.conversationId, params.userId);
  });

  return getGlobalMessageOwned(params.userId, id);
}

export function toggleBookmarkGlobalMessage(userId: string, messageId: string): { isBookmarked: boolean } {
  if (messageId.startsWith('legacy_m:')) {
    const realId = messageId.slice('legacy_m:'.length);
    const msg = getGlobalMessageOwned(userId, messageId);
    const next = !msg.isBookmarked;
    withDbRetry(() => {
      db.prepare('UPDATE question_ai_messages SET is_bookmarked = ? WHERE id = ? AND user_id = ?').run(
        next ? 1 : 0,
        realId,
        userId
      );
    });
    return { isBookmarked: next };
  }

  const msg = getGlobalMessageOwned(userId, messageId);
  const next = !msg.isBookmarked;
  withDbRetry(() => {
    db.prepare('UPDATE ai_messages SET is_bookmarked = ? WHERE id = ? AND user_id = ?').run(next ? 1 : 0, messageId, userId);
  });
  return { isBookmarked: next };
}

export function addGlobalMessageToPersonalNote(userId: string, messageId: string): {
  ok: true;
  courseId: string;
  targetType: 'question' | 'chapter' | 'kp';
  targetId: string;
  isBookmarked: boolean;
  noteMarkdown: string;
  updatedAt: string;
} {
  const isLegacy = messageId.startsWith('legacy_m:');
  const msg = getGlobalMessageOwned(userId, messageId);
  const conv = getGlobalConversationOwned(userId, msg.conversationId);
  const courseId = msg.contextSnapshot?.courseId || conv.courseId;
  const targetType: 'question' | 'chapter' | 'kp' = msg.contextSnapshot?.questionId || conv.questionId
    ? 'question'
    : msg.contextSnapshot?.knowledgePointId
      ? 'kp'
      : 'chapter';
  const targetId =
    msg.contextSnapshot?.questionId ||
    conv.questionId ||
    msg.contextSnapshot?.knowledgePointId ||
    msg.contextSnapshot?.chapterId ||
    conv.chapterId ||
    `global_note_${courseId || 'general'}`;

  const effectiveCourseId =
    courseId ||
    ((
      db
        .prepare(`
          SELECT uc.course_id AS id
          FROM user_courses uc
          JOIN courses c ON uc.course_id = c.id
          WHERE uc.user_id = ? AND uc.shelf_status = 'active'
          ORDER BY uc.is_pinned DESC, uc.sort_order ASC,
                   CASE WHEN COALESCE(NULLIF(uc.custom_exam_date, ''), c.exam_date) = '' THEN 1 ELSE 0 END,
                   COALESCE(NULLIF(uc.custom_exam_date, ''), c.exam_date) ASC
          LIMIT 1
        `)
        .get(userId) as { id: string } | undefined
    )?.id ??
      (db.prepare('SELECT id FROM courses ORDER BY exam_date ASC LIMIT 1').get() as { id: string } | undefined)?.id ??
      'general');

  const snippet = msg.content.slice(0, 2500).trim();
  const header = isLegacy
    ? '**[历史题目 AI 助教笔记]**'
    : `**[AI 老师笔记 · ${msg.providerId || 'AI'} ${msg.model || ''}]**`;

  const saved = upsertBookmarkForUser(userId, {
    courseId: effectiveCourseId,
    targetType,
    targetId,
    noteMarkdown: snippet,
    mode: 'append',
    appendHeader: header,
  });

  withDbRetry(() => {
    if (isLegacy) {
      const realId = messageId.slice('legacy_m:'.length);
      db.prepare('UPDATE question_ai_messages SET added_to_note = 1 WHERE id = ? AND user_id = ?').run(realId, userId);
    } else {
      db.prepare('UPDATE ai_messages SET added_to_note = 1 WHERE id = ? AND user_id = ?').run(messageId, userId);
    }
  });

  return {
    ok: true,
    courseId: saved.courseId,
    targetType: saved.targetType,
    targetId: saved.targetId,
    isBookmarked: saved.isBookmarked,
    noteMarkdown: saved.noteMarkdown,
    updatedAt: saved.updatedAt,
  };
}

/**
 * Server-side formal mock exam enforcement:
 * Checks REAL DB state (never trusts client-only flags).
 */
export function checkActiveFormalMockExam(
  userId: string,
  pageContext?: AiPageContext | null
): { locked: boolean; examId: string | null; title: string; reason: string } {
  // 1. If pageContext explicitly mentions an examId, check that exam first
  if (pageContext?.examId) {
    const row = db
      .prepare("SELECT id, title, mode, status FROM exams WHERE id = ? AND user_id = ?")
      .get(pageContext.examId, userId) as { id: string; title: string; mode: string; status: string } | undefined;
    if (row && row.mode === 'mock_exam' && row.status === 'in_progress') {
      return {
        locked: true,
        examId: row.id,
        title: row.title,
        reason: `当前正在进行正式模拟考试「${row.title}」，交卷前禁止提供试题答案与解题提示，仅可回答系统使用帮助。`,
      };
    }
  }

  // 2. If user is on the mock exam page OR has an active in_progress formal mock exam for the current course
  if (pageContext?.pageId === 'mock') {
    const row = pageContext.courseId
      ? (db
          .prepare(
            "SELECT id, title FROM exams WHERE user_id = ? AND course_id = ? AND mode = 'mock_exam' AND status = 'in_progress' ORDER BY started_at DESC LIMIT 1"
          )
          .get(userId, pageContext.courseId) as { id: string; title: string } | undefined)
      : (db
          .prepare(
            "SELECT id, title FROM exams WHERE user_id = ? AND mode = 'mock_exam' AND status = 'in_progress' ORDER BY started_at DESC LIMIT 1"
          )
          .get(userId) as { id: string; title: string } | undefined);

    if (row) {
      return {
        locked: true,
        examId: row.id,
        title: row.title,
        reason: `当前正在进行正式模拟考试「${row.title}」，交卷前禁止提供试题答案与解题提示，仅可回答系统使用帮助。`,
      };
    }
  }

  // 3. Even if client navigated to another tab or omitted examId/pageId, block if questionId belongs to an active formal mock exam of this user
  if (pageContext?.questionId) {
    const activeByQuestion = db
      .prepare(
        `SELECT e.id, e.title
         FROM exams e
         JOIN exam_items ei ON ei.exam_id = e.id
         WHERE e.user_id = ? AND e.mode = 'mock_exam' AND e.status = 'in_progress' AND ei.question_id = ?
         ORDER BY e.started_at DESC LIMIT 1`
      )
      .get(userId, pageContext.questionId) as { id: string; title: string } | undefined;
    if (activeByQuestion) {
      return {
        locked: true,
        examId: activeByQuestion.id,
        title: activeByQuestion.title,
        reason: `当前正在进行正式模拟考试「${activeByQuestion.title}」，交卷前禁止提供试题答案与解题提示，仅可回答系统使用帮助。`,
      };
    }
  }

  return { locked: false, examId: null, title: '', reason: '' };
}

/**
 * Hydrates authorized, minimal, high-signal business context for the current page & user.
 * NEVER sends whole DB tables, API keys, passwords, or other users' private records.
 */
export function hydratePageContextForUser(
  user: AuthUser,
  pageContext: AiPageContext | null | undefined,
  userQuestionText: string
): HydratedPageContextResult {
  const ctx: AiPageContext = pageContext || { pageId: 'command', pageTitle: '期末作战中心' };
  const examCheck = checkActiveFormalMockExam(user.id, ctx);

  let courseId: string | null = ctx.courseId || null;
  let courseName: string | null = ctx.courseName || null;
  let effectiveCourseInfo: ReturnType<typeof getEffectiveCourseConfigForUser> | null = null;
  if (courseId) {
    const c = db.prepare('SELECT * FROM courses WHERE id = ?').get(courseId) as CourseRow | undefined;
    if (c && canAccessCourse(user, c)) {
      courseName = c.name;
      effectiveCourseInfo = getEffectiveCourseConfigForUser(user.id, c);
    } else {
      courseId = null;
      courseName = null;
    }
  }

  const parts: string[] = [];
  parts.push(`当前页面：${ctx.pageTitle || ctx.pageId} (pageId=${ctx.pageId})`);
  if (courseName) parts.push(`当前课程：${courseName} (courseId=${courseId})`);
  if (effectiveCourseInfo) {
    const daysLeft = computeDaysUntilShanghai(effectiveCourseInfo.examDate);
    parts.push(
      `个人学习计划参数：考试日期=${effectiveCourseInfo.examDate || '未设置'}${
        daysLeft !== null ? `（距考试 ${daysLeft} 天）` : ''
      } | 目标分=${effectiveCourseInfo.targetScore}分 | 优先级=P${effectiveCourseInfo.priority}${
        effectiveCourseInfo.isPinned ? '（已置顶）' : ''
      }`
    );
    if (effectiveCourseInfo.examScopeSummary) {
      parts.push(`个人/课程考试范围摘要：${effectiveCourseInfo.examScopeSummary.slice(0, 400)}`);
    }
  }
  if (ctx.currentAction) parts.push(`当前操作：${ctx.currentAction}`);

  let contextLabel = ctx.pageTitle || '期末作战中心';
  if (courseName) contextLabel = `${courseName} · ${contextLabel}`;

  let answerRevealedServer = Boolean(ctx.answerRevealed);
  let questionUserImageData: string | null = null;
  let hasQuestionContext = false;

  // During active formal mock exam, withhold ALL question answers/explanations/solutions
  if (examCheck.locked) {
    answerRevealedServer = false;
    parts.push(`[考试保护已开启] ${examCheck.reason}`);
    return {
      examLockActive: true,
      examLockReason: examCheck.reason,
      contextLabel: `${contextLabel}（正式模考中）`,
      structuredSummary: parts.join('\n'),
      courseId,
      courseName,
      questionId: null,
      chapterId: ctx.chapterId || null,
      answerRevealedServer: false,
      questionUserImageData: null,
      hasQuestionContext: false,
    };
  }

  // 1. Question context (drill / mistakes / specialty / post-exam review)
  if (ctx.questionId) {
    const q = db
      .prepare('SELECT * FROM questions WHERE id = ?')
      .get(ctx.questionId) as Record<string, unknown> | undefined;

    // Enforce visibility: public question (owner_user_id IS NULL) OR owned by current user
    const ownerId = q?.owner_user_id ? String(q.owner_user_id) : null;
    const qCourseAccessible = q?.course_id ? canAccessCourse(user, String(q.course_id)) : false;
    if (q && qCourseAccessible && (!ownerId || ownerId === user.id || user.role === 'admin')) {
      hasQuestionContext = true;
      if (!courseId && q.course_id) {
        courseId = String(q.course_id);
        const c = db.prepare('SELECT name FROM courses WHERE id = ?').get(courseId) as { name: string } | undefined;
        if (c) courseName = c.name;
      }

      // Check latest personal attempt on this question (joined with exam_items for user_answer/user_image/feedback)
      const latestAttempt = db
        .prepare(
          `SELECT qa.is_correct, qa.earned_score, qa.max_score, qa.attempted_at,
                  ei.user_answer, ei.user_image_data, ei.ai_feedback_markdown
           FROM question_attempts qa
           LEFT JOIN exam_items ei ON qa.exam_item_id = ei.id
           WHERE qa.user_id = ? AND qa.question_id = ?
           ORDER BY qa.attempted_at DESC LIMIT 1`
        )
        .get(user.id, ctx.questionId) as Record<string, unknown> | undefined;

      if (latestAttempt) {
        // Respect explicit false (e.g. Round 2 unanswered or Skim stage < 3) so older rounds NEVER spoil current unanswered questions.
        if (ctx.answerRevealed !== false) {
          answerRevealedServer = true;
        }
        if (answerRevealedServer && latestAttempt.user_image_data) {
          questionUserImageData = String(latestAttempt.user_image_data);
        }
      }

      const qIndexLabel = ctx.questionIndex ? `第 ${ctx.questionIndex} 题` : '当前题目';
      contextLabel = `${courseName || '当前课程'} · ${qIndexLabel}`;

      const options = safeJsonParse<string[]>(String(q.options_json || '[]'), []);
      const rawKps = safeJsonParse<string[]>(String(q.knowledge_points_json || '[]'), []);
      const linkedKpRows = db
        .prepare(
          `SELECT kp.name FROM question_knowledge_points qkp
           JOIN knowledge_points kp ON kp.id = qkp.kp_id
           WHERE qkp.question_id = ? AND COALESCE(qkp.status, 'confirmed') != 'rejected'`
        )
        .all(ctx.questionId) as Array<{ name: string }>;
      const kps = Array.from(new Set([...rawKps, ...linkedKpRows.map((r) => String(r.name || '')).filter(Boolean)]));
      const subQs = safeJsonParse<Array<Record<string, unknown>>>(String(q.sub_questions_json || '[]'), []);
      const structuredTables = normalizeStructuredTables(
        safeJsonParse(String(q.structured_tables_json || '[]'), [])
      );
      const paperSectionLabel = String(q.paper_section_label || '');

      parts.push(`\n--- 当前题目 (questionId=${q.id}) ---`);
      parts.push(
        `题型：${String(q.type || '')}${paperSectionLabel ? `（原卷大题：${paperSectionLabel}）` : ''} | 难度：${String(q.difficulty || '')}`
      );
      if (kps.length) parts.push(`关联知识点：${kps.join('、')}`);
      parts.push(`题干：\n${String(q.stem || '').slice(0, 2200)}`);
      if (structuredTables.length > 0) {
        parts.push(formatStructuredTablesForAiPrompt(structuredTables, { includeAnswers: answerRevealedServer }));
      }
      if (options.length) {
        parts.push(`选项：\n${options.map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`).join('\n')}`);
      }
      if (subQs.length) {
        parts.push(`子问题：\n${subQs.map((sq, i) => `(${i + 1}) ${String(sq.prompt || sq.stem || '')}`).join('\n')}`);
      }
      if (ctx.userAnswerDraft) {
        parts.push(`用户当前草稿作答：${ctx.userAnswerDraft.slice(0, 1200)}`);
      }
      if (latestAttempt && answerRevealedServer) {
        parts.push(
          `用户最近提交作答：${String(latestAttempt.user_answer || '(图片或空)').slice(0, 1200)} | 判定：${
            Number(latestAttempt.is_correct) === 1 ? '正确' : '错误/部分得分'
          }${latestAttempt.earned_score !== null ? ` (${latestAttempt.earned_score}/${latestAttempt.max_score}分)` : ''}`
        );
        if (latestAttempt.ai_feedback_markdown) {
          parts.push(`最近批改反馈：${String(latestAttempt.ai_feedback_markdown).slice(0, 800)}`);
        }
      }
      if (q.verify_note) {
        parts.push(`AI 独立复核记录：${String(q.verify_note).slice(0, 800)}`);
      }

      if (answerRevealedServer) {
        parts.push(`参考答案：${String(q.answer || '').slice(0, 1200)}`);
        if (q.explanation) parts.push(`原题解析：${String(q.explanation).slice(0, 1600)}`);
        if (q.rubric_json) parts.push(`评分标准：${String(q.rubric_json).slice(0, 800)}`);
      } else {
        parts.push(`【作答状态】：用户尚未提交本题答案，参考答案暂未公开。请采用「提示引导」模式，逐步启发思路，禁止直接说出最终选项或完整答案！`);
      }

      // Check mistake history for this question
      const mistake = db
        .prepare('SELECT wrong_count, error_category, error_reason, next_retest_at, status FROM mistake_records WHERE user_id = ? AND question_id = ?')
        .get(user.id, ctx.questionId) as Record<string, unknown> | undefined;
      if (mistake) {
        parts.push(
          `错题记录：历史错 ${mistake.wrong_count} 次，状态=${mistake.status}，错因分类=${mistake.error_category}${
            mistake.error_reason ? `，笔记=${mistake.error_reason}` : ''
          }`
        );
      }

      // Targeted course material snippet for this question
      if (courseId) {
        const searchTerms = `${kps.join(' ')} ${String(q.stem || '').slice(0, 120)} ${userQuestionText.slice(0, 80)}`.trim();
        const cc = buildCourseContext(courseId, { user, query: searchTerms, maxTextbookChars: 1800 });
        if (cc.keyPointsText) parts.push(`\n老师重点摘录：\n${cc.keyPointsText.slice(0, 900)}`);
        if (cc.textbookExcerpt) parts.push(`\n相关教材片段：\n${cc.textbookExcerpt.slice(0, 1400)}`);
      }
    }
  }

  // 2. Chapter / Textbook context
  if (ctx.chapterId) {
    const ch = db
      .prepare('SELECT id, course_id, idx, title, guide_markdown, summary FROM chapters WHERE id = ?')
      .get(ctx.chapterId) as Record<string, unknown> | undefined;
    if (ch) {
      contextLabel = `${courseName || '教材精讲'} · ${String(ch.title || '')}`;
      parts.push(`\n--- 当前阅读章节 (chapterId=${ch.id}) ---`);
      parts.push(`章节标题：第${Number(ch.idx || 0) + 1}章 ${String(ch.title || '')}`);
      if (ch.summary) parts.push(`章节摘要：${String(ch.summary).slice(0, 600)}`);
      const guide = String(ch.guide_markdown || '');
      if (guide) {
        // Pick matching section around selectedText or user query if possible
        const anchor = (ctx.selectedText || userQuestionText).slice(0, 30).trim();
        const idx = anchor ? guide.indexOf(anchor) : -1;
        const slice = idx >= 0 ? guide.slice(Math.max(0, idx - 600), idx + 1400) : guide.slice(0, 1800);
        parts.push(`精讲相关段落：\n${slice}`);
      }
    }
  }

  // 3. Knowledge Point context (考点地图)
  if (ctx.knowledgePointId) {
    const kp = db
      .prepare('SELECT id, name, summary, formulas, importance, scope_status FROM knowledge_points WHERE id = ?')
      .get(ctx.knowledgePointId) as Record<string, unknown> | undefined;
    const mastery = db
      .prepare(
        'SELECT mastery_level, mastery_status, practiced_count, wrong_count, distinct_questions_practiced, last_practiced_at, mastery_detail_json FROM user_kp_mastery WHERE user_id = ? AND kp_id = ?'
      )
      .get(user.id, ctx.knowledgePointId) as Record<string, unknown> | undefined;

    if (kp) {
      contextLabel = `考点地图 · ${String(kp.name)}`;
      parts.push(`\n--- 当前知识点 (knowledgePointId=${kp.id}) ---`);
      parts.push(`知识点：${String(kp.name)} | 重要度：${String(kp.importance || '')} | 考纲状态：${String(kp.scope_status || '')}`);
      if (kp.summary) parts.push(`说明：${String(kp.summary).slice(0, 500)}`);
      if (kp.formulas) parts.push(`公式/要点：${String(kp.formulas).slice(0, 500)}`);
      if (mastery) {
        const practiced = Number(mastery.practiced_count || 0);
        const wrong = Number(mastery.wrong_count || 0);
        const correct = Math.max(0, practiced - wrong);
        parts.push(
          `当前用户掌握情况：掌握率 ${mastery.mastery_level}% | 状态=${mastery.mastery_status} | 练习 ${practiced} 次（对 ${correct} 次，独立题 ${mastery.distinct_questions_practiced} 道）| 上次练习=${mastery.last_practiced_at || '无'}`
        );
        if (mastery.mastery_detail_json) {
          parts.push(`掌握率计算依据：${String(mastery.mastery_detail_json).slice(0, 600)}`);
        }
      } else {
        parts.push('当前用户掌握情况：尚未练习该知识点（0 次作答）。');
      }
    }
  }

  // 4. Graded Mock Exam context (post-submission review)
  if (ctx.examId) {
    const ex = db
      .prepare('SELECT id, title, mode, status, total_score, earned_score, ai_summary_markdown, started_at FROM exams WHERE id = ? AND user_id = ?')
      .get(ctx.examId, user.id) as Record<string, unknown> | undefined;
    if (ex && ex.status !== 'in_progress') {
      contextLabel = `试卷复盘 · ${String(ex.title)}`;
      parts.push(`\n--- 已交卷模拟考试 (examId=${ex.id}) ---`);
      parts.push(`试卷：${String(ex.title)} | 状态：${String(ex.status)} | 得分：${ex.earned_score ?? '-'}/${ex.total_score ?? '-'}`);
      if (ex.ai_summary_markdown) {
        parts.push(`整卷诊断摘要：${String(ex.ai_summary_markdown).slice(0, 900)}`);
      }
      const weakQs = db
        .prepare(`
          SELECT q.stem, q.type, ei.earned_score, ei.max_score, ei.is_correct
          FROM exam_items ei JOIN questions q ON ei.question_id = q.id
          WHERE ei.exam_id = ? AND (ei.is_correct = 0 OR ei.earned_score < ei.max_score)
          LIMIT 6
        `)
        .all(ctx.examId) as Array<Record<string, unknown>>;
      if (weakQs.length) {
        parts.push(
          `主要失分题：\n${weakQs
            .map((w, i) => `${i + 1}. [${w.type}] ${String(w.stem).slice(0, 80)} (${w.earned_score ?? 0}/${w.max_score ?? 0}分)`)
            .join('\n')}`
        );
      }
    }
  }

  // 5. Flashcard context (背诵中心)
  if (ctx.flashcardId) {
    const fc = db
      .prepare('SELECT id, front, back_full, back_concise, keywords_json FROM flashcards WHERE id = ? AND user_id = ?')
      .get(ctx.flashcardId, user.id) as Record<string, unknown> | undefined;
    if (fc) {
      contextLabel = `背诵中心 · 记忆卡片`;
      parts.push(`\n--- 当前背诵卡片 ---`);
      parts.push(`正面问题：${String(fc.front || '').slice(0, 500)}`);
      parts.push(`背面答案：${String(fc.back_full || fc.back_concise || '').slice(0, 900)}`);
      if (fc.keywords_json) parts.push(`核心关键词：${String(fc.keywords_json).slice(0, 400)}`);
    }
  }

  // 6. Command Center high-level personal stats (strictly scoped to current user's active shelf!)
  if (ctx.pageId === 'command') {
    const g = computeGlobalPersonalStats(user.id);
    const shelfCourses = listUserActiveShelfCourses(user);
    parts.push(`\n--- 个人复习书架全局概览（共 ${shelfCourses.length} 门在读课程） ---`);
    parts.push(
      `总做题数：${g.totalAttempts} | 今日做题：${g.todayAttempts} | 总体正确率：${
        g.overallAccuracyRate !== null ? `${g.overallAccuracyRate}%` : '暂无'
      } | 今日学习：${g.todayMinutes}分钟 | 连续学习：${g.streakDays}天`
    );
    for (const { course: c, effective } of shelfCourses) {
      const cs = computeCoursePersonalStats(user.id, c.id);
      parts.push(
        `- ${c.name}${c.school ? ` [${c.school}]` : ''} (courseId=${c.id}, 考试日期=${effective.examDate || '未设'}, 目标=${effective.targetScore}分): 掌握率 ${cs.kpStats.avgMastery}%, 考纲覆盖率 ${cs.kpStats.coverageRate}%, 待复测错题 ${cs.mistakeStats.dueRetestCount}/${cs.mistakeStats.unresolvedCount} 道`
      );
    }
  }

  if (ctx.selectedText) {
    parts.push(`\n用户当前划词引用内容：\n"""\n${ctx.selectedText.slice(0, 1200)}\n"""`);
  }

  return {
    examLockActive: false,
    examLockReason: '',
    contextLabel,
    structuredSummary: parts.join('\n'),
    courseId,
    courseName,
    questionId: ctx.questionId || null,
    chapterId: ctx.chapterId || null,
    answerRevealedServer,
    questionUserImageData,
    hasQuestionContext,
  };
}

export function getMyAiUsageSummaryForTool(userId: string) {
  const quota = getUserQuotaStatus(userId);
  return {
    todayTokens: quota.todayTokens,
    monthTokens: quota.monthTokens,
    todayCostByCurrency: quota.todayCostByCurrency,
    monthCostByCurrency: quota.monthCostByCurrency,
    byProvider: quota.byProvider,
    limits: {
      dailyTokenLimit: quota.quota.dailyTokenLimit,
      monthlyTokenLimit: quota.quota.monthlyTokenLimit,
      allowDeepSeek: quota.quota.allowDeepSeek,
      allowGemini: quota.quota.allowGemini,
    },
    warnings: quota.warnings,
    isBlocked: quota.isBlocked,
  };
}
