import { api, streamSSE, type StreamSSEHandlers } from '../../shared/api/client';
import type {
  AiPageContext,
  AiProviderId,
  ControlledUiAction,
  PublicAiTeacherInfo,
  TeachingMode,
} from '../../shared/types';

export interface TeachersStateResponse {
  teachers: PublicAiTeacherInfo[];
  defaultProvider: AiProviderId;
  preferredProvider: AiProviderId;
  preferredModel: string;
  allowAutoFallback: boolean;
}

export interface GlobalConversationItem {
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

export interface GlobalMessageItem {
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

export const aiAgentApi = {
  // Legacy question-specific tutor endpoints (still used by QuestionAiDrawer)
  getQuestionTutorState: <T = Record<string, unknown>>(
    questionId: string,
    params: { answerRevealed: boolean; conversationId?: string }
  ) => {
    const qs = new URLSearchParams({ answerRevealed: String(params.answerRevealed) });
    if (params.conversationId) qs.set('conversationId', params.conversationId);
    return api.get<T>(`/api/question-ai/question/${encodeURIComponent(questionId)}/state?${qs.toString()}`);
  },
  createQuestionConversation: <T = Record<string, unknown>>(
    questionId: string,
    payload: { title: string; mode: string }
  ) => api.post<T>(`/api/question-ai/question/${encodeURIComponent(questionId)}/conversations`, payload),
  clearQuestionConversations: (questionId: string) =>
    api.delete<{ ok: boolean }>(`/api/question-ai/question/${encodeURIComponent(questionId)}/conversations`),
  toggleMessageBookmark: (msgId: string) =>
    api.patch<{ isBookmarked: boolean }>(`/api/question-ai/messages/${msgId}/bookmark`),
  addMessageToNote: (msgId: string) =>
    api.post<{
      addedToNote: boolean;
      courseId?: string;
      targetType?: 'question' | 'chapter' | 'kp';
      targetId?: string;
      isBookmarked?: boolean;
      noteMarkdown: string;
      updatedAt?: string;
    }>(`/api/question-ai/messages/${msgId}/add-to-note`),

  // Global AI Private Teacher & Multi-Provider endpoints
  getTeachers: () => api.get<TeachersStateResponse>('/api/ai-agent/teachers'),
  saveTeacherPreference: (providerId: AiProviderId, model?: string) =>
    api.put<TeachersStateResponse & { ok: boolean }>('/api/ai-agent/preferences', { providerId, model }),

  listConversations: (
    params?: { courseId?: string; questionId?: string; search?: string; limit?: number },
    options?: { signal?: AbortSignal }
  ) => {
    const qs = new URLSearchParams();
    if (params?.courseId) qs.set('courseId', params.courseId);
    if (params?.questionId) qs.set('questionId', params.questionId);
    if (params?.search) qs.set('search', params.search);
    if (params?.limit) qs.set('limit', String(params.limit));
    const q = qs.toString();
    return api.get<{ items: GlobalConversationItem[] }>(`/api/ai-agent/conversations${q ? `?${q}` : ''}`, options);
  },
  createConversation: (payload: {
    courseId?: string | null;
    questionId?: string | null;
    chapterId?: string | null;
    pageId?: string;
    providerId?: AiProviderId;
    model?: string;
    title?: string;
    contextLocked?: boolean;
    lockedContext?: AiPageContext | null;
  }) => api.post<{ conversation: GlobalConversationItem }>('/api/ai-agent/conversations', payload),

  getConversationMessages: (conversationId: string, options?: { signal?: AbortSignal }) =>
    api.get<{ conversation: GlobalConversationItem; messages: GlobalMessageItem[] }>(
      `/api/ai-agent/conversations/${encodeURIComponent(conversationId)}/messages`,
      options
    ),
  patchConversation: (
    conversationId: string,
    patch: {
      title?: string;
      isPinned?: boolean;
      providerId?: string;
      model?: string;
      contextLocked?: boolean;
      lockedContext?: AiPageContext | null;
    }
  ) =>
    api.patch<{ conversation: GlobalConversationItem }>(
      `/api/ai-agent/conversations/${encodeURIComponent(conversationId)}`,
      patch
    ),
  deleteConversation: (conversationId: string) =>
    api.delete<{ ok: boolean }>(`/api/ai-agent/conversations/${encodeURIComponent(conversationId)}`),

  toggleGlobalMessageBookmark: (messageId: string) =>
    api.patch<{ isBookmarked: boolean }>(`/api/ai-agent/messages/${encodeURIComponent(messageId)}/bookmark`),
  addGlobalMessageToNote: (messageId: string) =>
    api.post<{
      ok: boolean;
      courseId?: string;
      targetType: 'question' | 'chapter' | 'kp';
      targetId: string;
      isBookmarked?: boolean;
      noteMarkdown?: string;
      updatedAt?: string;
    }>(`/api/ai-agent/messages/${encodeURIComponent(messageId)}/add-to-note`),

  listAvailableTools: () =>
    api.get<{ tools: Array<{ name: string; description: string; permission: string; requiresConfirmation: boolean }> }>(
      '/api/ai-agent/tools'
    ),
  executeAgentTool: (toolName: string, args: Record<string, unknown>, confirmed: boolean) =>
    api.post<{ ok: boolean; tool: string; durationMs: number; data: unknown }>(
      `/api/ai-agent/tools/${encodeURIComponent(toolName)}/execute`,
      { args, confirmed }
    ),

  streamGlobalChat: (
    payload: {
      conversationId?: string | null;
      message: string;
      providerId?: AiProviderId;
      model?: string;
      teachingMode?: TeachingMode;
      quotedText?: string;
      pageContext?: AiPageContext | null;
      contextLocked?: boolean;
      images?: Array<{ mimeType: string; data: string; label?: string }>;
      includeQuestionImage?: boolean;
      compareMessageId?: string;
    },
    handlers: StreamSSEHandlers
  ) => streamSSE('/api/ai-agent/chat/stream', payload as unknown as Record<string, unknown>, handlers),
};
