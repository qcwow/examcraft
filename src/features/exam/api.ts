import { api } from '../../shared/api/client';
import type { ExamDetail, ExamListItem, ExamTemplateItemSummary } from '../../shared/types';
import type { SaveProgressPayload, SaveProgressResponse } from './utils/autoSaveCoordinator';

export interface MockPreflightResult {
  canBuildCompleteFromBank: boolean;
  blueprintTotalScore: number;
  totalGap: number;
  sections: Array<{ label: string; requiredCount: number; availableInScope: number; gap: number }>;
}

export interface ExamPublishPreflightResult {
  examId: string;
  courseId: string;
  totalQuestionCount: number;
  publicQuestionCount: number;
  privateQuestionCount: number;
  approvedSharedCopyCount: number;
  pendingReviewCount: number;
  unauthorizedPrivateCount: number;
  canPublishDirectly: boolean;
  canReplaceAllWithPublic: boolean;
  privateQuestions: Array<{
    examItemId: string;
    questionId: string;
    idx: number;
    type: string;
    typeLabel: string;
    stemPreview: string;
    shareStatus: string;
    approvedPublicQuestionId: string | null;
    canReplaceWithPublic: boolean;
  }>;
  impactSummary: string;
}

export const examApi = {
  listByCourse: (courseId: string) => api.get<ExamListItem[]>(`/api/exams/course/${courseId}`),
  getDetail: (examId: string) => api.get<ExamDetail>(`/api/exams/${examId}`),
  preflight: (courseId: string, customBlueprint?: unknown) =>
    api.post<MockPreflightResult>(`/api/exams/course/${courseId}/preflight`, customBlueprint ? { customBlueprint } : {}),
  generateMock: (courseId: string, payload: Record<string, unknown>) =>
    api.post<{
      id: string;
      title?: string;
      questionCount?: number;
      totalScore?: number;
      reusedQuestionCount?: number;
      generatedQuestionCount?: number;
      generationTokens?: number;
      generationCost?: number;
      generationCurrency?: string;
    }>(`/api/exams/course/${courseId}/generate-mock`, payload),
  listTemplates: (courseId: string) => api.get<ExamTemplateItemSummary[]>(`/api/exams/course/${courseId}/templates`),
  publishPreflight: (examId: string) =>
    api.get<ExamPublishPreflightResult>(`/api/exams/${examId}/publish-preflight`),
  publishTemplate: (
    examId: string,
    payload?: {
      title?: string;
      description?: string;
      difficultyLabel?: string;
      privateQuestionAction?: 'reject' | 'replace_with_public' | 'submit_for_review';
      authorizePrivateShare?: boolean;
    }
  ) =>
    api.post<{
      ok: boolean;
      published?: boolean;
      awaitingAdminReview?: boolean;
      templateId: string | null;
      questionCount: number;
      totalScore: number;
      replacedPrivateCount?: number;
      pendingQuestionCount?: number;
      message?: string;
    }>(`/api/exams/${examId}/publish-template`, payload || {}),
  startFromTemplate: (
    templateId: string,
    payload?: { timingMode?: 'timed' | 'untimed' }
  ) =>
    api.post<{
      id: string;
      templateId: string;
      title: string;
      questionCount: number;
      totalScore: number;
      reusedQuestionCount: number;
      generatedQuestionCount: number;
      generationTokens: number;
    }>(`/api/exams/templates/${templateId}/start`, payload || {}),
  updateTemplateStatus: (
    templateId: string,
    verifiedStatus: 'unverified' | 'ai_reviewed' | 'human_verified' | 'disputed' | 'disabled'
  ) => api.patch<{ ok: boolean; verifiedStatus: string }>(`/api/exams/templates/${templateId}`, { verifiedStatus }),
  createWeaknessExam: (courseId: string, payload: { questionIds: string[]; mode: 'weakness_drill' | 'retest_drill'; title: string }) =>
    api.post<{ id: string }>(`/api/exams/course/${courseId}/weakness-exam`, payload),
  pause: (examId: string) =>
    api.post<{ isPaused: boolean; remainingSeconds: number | null; expiresAt: string | null }>(`/api/exams/${examId}/pause`, {}),
  resume: (examId: string) =>
    api.post<{ isPaused: boolean; remainingSeconds: number | null; expiresAt: string | null }>(`/api/exams/${examId}/resume`, {}),
  saveProgress: (examId: string, payload: SaveProgressPayload) =>
    api.put<SaveProgressResponse>(`/api/exams/${examId}/progress`, payload),
  submit: (examId: string, items: Array<Record<string, unknown>>, draftVersion?: number) =>
    api.post<Record<string, unknown>>(
      `/api/exams/${examId}/submit`,
      draftVersion !== undefined ? { items, draftVersion } : { items }
    ),
  regrade: (examId: string, itemId?: string) =>
    api.post<Record<string, unknown>>(`/api/exams/${examId}/regrade`, itemId ? { itemId } : {}),
  manualGradeItem: (examId: string, itemId: string, earnedScore: number, comment?: string) =>
    api.put<Record<string, unknown>>(`/api/exams/${examId}/items/${itemId}/manual-grade`, { earnedScore, comment }),
  deleteExam: (examId: string) => api.delete<{ ok: boolean }>(`/api/exams/${examId}`),
};
