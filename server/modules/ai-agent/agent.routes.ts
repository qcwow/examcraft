import { Router } from 'express';
import { requireAuthUser } from '../../services/permissions.ts';
import { executeAgentTool, listAgentTools } from './agent.service.ts';
import {
  createUserConversation,
  getAuthorizedTeachersView,
  getConversationMessages,
  listUserConversations,
  patchUserConversation,
  removeUserConversation,
  saveMessageToPersonalNote,
  streamGlobalTeacherReply,
  toggleMessageBookmark,
  updateUserTeacherChoice,
} from './teacher.service.ts';
import type { AiPageContext, AiProviderId, TeachingMode } from '../../../shared/contracts/index.ts';

const router = Router();

// =========================================================================
// 1. AGENT TOOLS (EXISTING + NEW CONTROLLED TOOLS)
// =========================================================================

router.get('/tools', (_req, res) => {
  res.json({ tools: listAgentTools() });
});

router.post('/tools/:toolName/execute', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });
    // Pass raw `confirmed`, `args`, `timeoutMs` directly without loose coercion!
    const result = await executeAgentTool({
      user,
      toolName: req.params.toolName,
      args: body.args,
      confirmed: body.confirmed,
      timeoutMs: body.timeoutMs,
      signal: ac.signal,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// 2. AUTHORIZED AI TEACHERS & PER-USER PREFERENCES (NO API KEYS EXPOSED)
// =========================================================================

router.get('/teachers', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(getAuthorizedTeachersView(user));
  } catch (err) {
    next(err);
  }
});

router.put('/preferences', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body || {}) as { providerId?: AiProviderId; model?: string };
    if (!body.providerId) {
      res.status(400).json({ error: '缺少 providerId' });
      return;
    }
    const updated = updateUserTeacherChoice(user, body.providerId, body.model);
    res.json({ ok: true, ...updated });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// 3. GLOBAL AI PRIVATE TEACHER CONVERSATIONS (STRICT USER ISOLATION)
// =========================================================================

router.get('/conversations', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const { courseId, questionId, search, limit } = req.query as Record<string, string | undefined>;
    const items = listUserConversations(user.id, {
      courseId,
      questionId,
      search,
      limit: limit ? Number(limit) : undefined,
    });
    res.json({ items });
  } catch (err) {
    next(err);
  }
});

router.post('/conversations', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const conv = createUserConversation(user, {
      courseId: typeof body.courseId === 'string' ? body.courseId : null,
      questionId: typeof body.questionId === 'string' ? body.questionId : null,
      chapterId: typeof body.chapterId === 'string' ? body.chapterId : null,
      pageId: typeof body.pageId === 'string' ? body.pageId : 'command',
      providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
      model: typeof body.model === 'string' ? body.model : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      contextLocked: Boolean(body.contextLocked),
      lockedContext: (body.lockedContext as AiPageContext | null | undefined) || null,
    });
    res.json({ conversation: conv });
  } catch (err) {
    next(err);
  }
});

router.get('/conversations/:id/messages', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(getConversationMessages(user.id, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.patch('/conversations/:id', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const updated = patchUserConversation(user.id, req.params.id, {
      title: typeof body.title === 'string' ? body.title : undefined,
      isPinned: typeof body.isPinned === 'boolean' ? body.isPinned : undefined,
      providerId: typeof body.providerId === 'string' ? body.providerId : undefined,
      model: typeof body.model === 'string' ? body.model : undefined,
      contextLocked: typeof body.contextLocked === 'boolean' ? body.contextLocked : undefined,
      lockedContext: body.lockedContext !== undefined ? (body.lockedContext as AiPageContext | null) : undefined,
    });
    res.json({ conversation: updated });
  } catch (err) {
    next(err);
  }
});

router.delete('/conversations/:id', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    removeUserConversation(user.id, req.params.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.patch('/messages/:id/bookmark', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(toggleMessageBookmark(user.id, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.post('/messages/:id/add-to-note', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(saveMessageToPersonalNote(user.id, req.params.id));
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// 4. GLOBAL AI PRIVATE TEACHER SSE STREAMING CHAT
// =========================================================================

router.post('/chat/stream', async (req, res) => {
  const user = requireAuthUser(req);
  const body = (req.body || {}) as Record<string, unknown>;

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const sendEvent = (payload: Record<string, unknown>) => {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
  };

  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) ac.abort();
  });

  try {
    const result = await streamGlobalTeacherReply({
      user,
      conversationId: typeof body.conversationId === 'string' ? body.conversationId : null,
      message: typeof body.message === 'string' ? body.message : '',
      providerId: typeof body.providerId === 'string' ? (body.providerId as AiProviderId) : undefined,
      model: typeof body.model === 'string' ? body.model : undefined,
      teachingMode: (typeof body.teachingMode === 'string' ? body.teachingMode : 'auto') as TeachingMode,
      quotedText: typeof body.quotedText === 'string' ? body.quotedText : '',
      pageContext: (body.pageContext as AiPageContext | null | undefined) || null,
      contextLocked: typeof body.contextLocked === 'boolean' ? body.contextLocked : undefined,
      images: Array.isArray(body.images)
        ? (body.images as Array<{ mimeType: string; data: string; label?: string }>)
        : undefined,
      includeQuestionImage: Boolean(body.includeQuestionImage),
      compareMessageId: typeof body.compareMessageId === 'string' ? body.compareMessageId : undefined,
      signal: ac.signal,
      callbacks: {
        onMeta: (meta) => sendEvent({ type: 'meta', meta }),
        onToolStart: (info) => sendEvent({ type: 'tool_start', meta: info }),
        onToolResult: (info) => sendEvent({ type: 'tool_result', meta: info }),
        onConfirmRequired: (confirmation) => sendEvent({ type: 'confirm_required', meta: confirmation as unknown as Record<string, unknown> }),
        onUiActions: (actions) => sendEvent({ type: 'ui_actions', meta: { actions } }),
        onReasoning: (content) => sendEvent({ type: 'reasoning', content }),
        onDelta: (content) => sendEvent({ type: 'delta', content }),
      },
    });

    sendEvent({
      type: ac.signal.aborted ? 'aborted' : 'done',
      meta: {
        conversation: result.conversation,
        userMessage: result.userMessage,
        assistantMessage: result.assistantMessage,
        uiActions: result.uiActions,
        pendingConfirmations: result.pendingConfirmations,
      },
    });
  } catch (err) {
    const e = err as Error & { code?: string; statusCode?: number };
    sendEvent({
      type: 'error',
      error: e.message || 'AI 老师请求失败，请重试或切换另一位老师',
      meta: { code: e.code || 'TEACHER_ERROR', statusCode: e.statusCode || 500 },
    });
  } finally {
    if (!res.writableEnded) res.end();
  }
});

export default router;
