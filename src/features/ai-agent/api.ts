import { api } from '../../shared/api/client';

export const aiAgentApi = {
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
    api.post<{ addedToNote: boolean; noteMarkdown: string }>(`/api/question-ai/messages/${msgId}/add-to-note`),
  listAvailableTools: () =>
    api.get<{ tools: Array<{ name: string; description: string; permission: string; requiresConfirmation: boolean }> }>(
      '/api/ai-agent/tools'
    ),
};
