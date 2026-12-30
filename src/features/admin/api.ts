import { api } from '../../shared/api/client';
import type { AdminAiProviderConfig, AISettings, AiRoutingConfig, QuestionFeedbackItem } from '../../shared/types';

export const adminApi = {
  getSettings: () => api.get<AISettings>('/api/settings'),
  getOwnershipAudit: () => api.get<Record<string, unknown>>('/api/auth/admin/ownership-audit'),
  saveProvider: (
    providerId: string,
    payload: {
      name?: string;
      enabled?: boolean;
      apiBaseUrl?: string;
      apiKey?: string;
      clearApiKey?: boolean;
      gatewayToken?: string;
      clearGatewayToken?: boolean;
      defaultModel?: string;
      availableModels?: string[];
      studentAllowedModels?: string[];
      supportsVision?: boolean;
      supportsTools?: boolean;
      notes?: string;
    }
  ) =>
    api.put<{ ok: boolean; provider: AdminAiProviderConfig; providers: AdminAiProviderConfig[] }>(
      `/api/settings/providers/${encodeURIComponent(providerId)}`,
      payload
    ),
  saveRouting: (routing: Partial<AiRoutingConfig>) =>
    api.put<{ ok: boolean; routing: AiRoutingConfig }>('/api/settings/routing', routing),
  fetchProviderModels: (
    providerId: string,
    payload?: { apiBaseUrl?: string; apiKey?: string; gatewayToken?: string }
  ) =>
    api.post<{ ok: boolean; models: string[]; count?: number }>(
      `/api/settings/providers/${encodeURIComponent(providerId)}/models`,
      payload || {}
    ),
  testProvider: (
    providerId: string,
    payload: {
      mode: 'connection' | 'vision' | 'tools';
      apiBaseUrl?: string;
      apiKey?: string;
      gatewayToken?: string;
      modelName?: string;
    }
  ) =>
    api.post<{
      ok: boolean;
      mode: string;
      providerId: string;
      model: string;
      reply: string;
      toolCallsCount?: number;
      usage: unknown;
      latencyMs?: number;
      durationMs?: number;
    }>(`/api/settings/providers/${encodeURIComponent(providerId)}/test`, payload),
  getCoursesOverview: () =>
    api.get<{
      courses: Array<
        Record<string, unknown> & {
          id: string;
          name: string;
          school?: string;
          major?: string;
          semester?: string;
          category?: string;
          visibility?: string;
          publishStatus?: string;
          creatorName?: string;
          stats: { chapterCount: number; questionCount: number; kpCount: number; materialCount: number; memberCount?: number };
          aiUsage: { calls: number; totalTokens: number; costCny: number; costUsd: number };
        }
      >;
      pendingPublishCourses: Array<{
        id: string;
        name: string;
        school?: string;
        major?: string;
        semester?: string;
        textbookName?: string;
        creatorName?: string;
        publishReviewNote?: string;
        stats: { chapterCount: number; questionCount: number; kpCount: number; materialCount: number };
      }>;
      pendingShareQuestions: Array<{
        id: string;
        courseId: string;
        courseName: string;
        type: string;
        difficulty: string;
        stem: string;
        options: string[];
        answer: string;
        explanation: string;
        source: string;
        sourceBasis: string;
        generationModel: string;
        isAiGenerated: boolean;
        creatorName: string;
        shareSubmittedAt: string;
        hasDuplicateInPublic: boolean;
      }>;
      schoolsSummary: Array<{ school: string; count: number }>;
      categoriesSummary: Array<{ category: string; count: number }>;
      userAiSummary: Array<{
        userId: string;
        username: string;
        displayName: string;
        school: string;
        role: string;
        activeCourseCount: number;
        calls: number;
        totalTokens: number;
        costCny: number;
        costUsd: number;
      }>;
    }>('/api/courses/admin/overview'),
  reviewCoursePublish: (
    courseId: string,
    payload: { decision: 'approve' | 'reject'; targetVisibility?: 'public' | 'school'; note?: string }
  ) => api.post<{ ok: boolean; publishStatus: string }>(`/api/courses/${courseId}/publish-review`, payload),
  reviewQuestionShare: (questionId: string, payload: { decision: 'approve' | 'reject'; note?: string }) =>
    api.post<{ ok: boolean; shareStatus: string; publicQuestionId: string | null }>(
      `/api/questions/${questionId}/share-review`,
      payload
    ),
  listCourseMembers: (courseId: string) =>
    api.get<
      Array<{
        userId: string;
        username: string;
        displayName: string;
        school: string;
        memberRole: string;
        joinedVia: string;
        shelfStatus: string | null;
      }>
    >(`/api/courses/${courseId}/members`),
  addCourseMember: (courseId: string, userId: string, memberRole: 'member' | 'editor' = 'member') =>
    api.post<{ ok: boolean }>(`/api/courses/${courseId}/members`, { userId, memberRole }),
  removeCourseMember: (courseId: string, memberUserId: string) =>
    api.delete<{ ok: boolean }>(`/api/courses/${courseId}/members/${memberUserId}`),
  listQuestionFeedbacks: (params?: { status?: 'open' | 'resolved' | 'dismissed' | 'all'; courseId?: string }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.courseId) qs.set('courseId', params.courseId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return api.get<QuestionFeedbackItem[]>(`/api/questions/admin/feedbacks${suffix}`);
  },
  resolveQuestionFeedback: (
    feedbackId: string,
    payload: {
      action: 'correct' | 'verify' | 'disable' | 'dismiss';
      answer?: string;
      explanation?: string;
      adminNote?: string;
    }
  ) =>
    api.post<{ ok: boolean; questionId?: string; qualityStatus?: string }>(
      `/api/questions/admin/feedbacks/${feedbackId}/resolve`,
      payload
    ),
};
