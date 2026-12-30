import { api } from '../../shared/api/client';
import type { ChapterSummary, GradeResult, Question } from '../../shared/types';

export interface QuestionBookmarkItem {
  targetId: string;
  isBookmarked: boolean;
  noteMarkdown: string;
}

export const drillApi = {
  listChapters: (courseId: string) => api.get<ChapterSummary[]>(`/api/chapters/course/${courseId}`),
  listQuestionBookmarks: (courseId: string) =>
    api.get<QuestionBookmarkItem[]>(`/api/hub/bookmarks/course/${courseId}?targetType=question`),
  upsertQuestionBookmark: (payload: {
    courseId: string;
    targetType: 'question';
    targetId: string;
    isBookmarked?: boolean;
    noteMarkdown?: string;
  }) => api.put<{ ok: boolean; isBookmarked: boolean; noteMarkdown: string }>('/api/hub/bookmarks', payload),
  listQuestions: (courseId: string, query?: URLSearchParams) => {
    const qs = query?.toString();
    return api.get<Question[]>(`/api/questions/course/${courseId}${qs ? `?${qs}` : ''}`);
  },
  generateQuestions: (courseId: string, payload: Record<string, unknown>) =>
    api.post<{ questions: Question[] }>(`/api/questions/course/${courseId}/generate`, payload),
  gradeAnswer: (questionId: string, payload: Record<string, unknown>) =>
    api.post<GradeResult>(`/api/questions/${questionId}/grade`, payload),
  manualGrade: (
    questionId: string,
    payload: { examItemId?: string; earnedScore: number; maxScore: number; comment?: string }
  ) =>
    api.post<{ earnedScore: number; maxScore: number; isCorrect: boolean; aiFeedbackMarkdown: string }>(
      `/api/questions/${questionId}/manual-grade`,
      payload
    ),
  generateVariant: (questionId: string) => api.post<Question>(`/api/questions/${questionId}/variant`),
  deleteQuestion: (questionId: string) => api.delete<{ ok: boolean }>(`/api/questions/${questionId}`),
};
