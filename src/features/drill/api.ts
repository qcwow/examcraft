import { api } from '../../shared/api/client';
import type {
  ChapterSummary,
  DrillFilterState,
  DrillHistoryResponse,
  DrillSessionStateResponse,
  GradeResult,
  Question,
  QuestionFeedbackIssueType,
  SkimFilterMode,
  SkimHintLevel,
  SkimHintPayload,
  SkimQuestionRecord,
  SkimStateResponse,
} from '../../shared/types';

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
  getDrillState: (courseId: string, options?: { signal?: AbortSignal }) =>
    api.get<DrillSessionStateResponse>(`/api/questions/course/${courseId}/drill-state`, options),
  saveDrillState: (
    courseId: string,
    payload: {
      sessionId: string;
      roundNo: number;
      version: number;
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
    },
    options?: { signal?: AbortSignal }
  ) =>
    api.put<{ ok: boolean; sessionId: string; roundNo: number; version: number; updatedAt: string; savedDraftIds: string[] }>(
      `/api/questions/course/${courseId}/drill-state`,
      payload,
      options
    ),
  resetDrillRound: (
    courseId: string,
    payload: { confirmReset: true; keepFilters?: Partial<DrillFilterState>; filterSummaryLabel?: string }
  ) => api.post<DrillSessionStateResponse>(`/api/questions/course/${courseId}/drill-state/reset`, payload),
  getDrillHistory: (courseId: string) =>
    api.get<DrillHistoryResponse>(`/api/questions/course/${courseId}/drill-history`),
  generateQuestions: (courseId: string, payload: Record<string, unknown>) =>
    api.post<{ questions: Question[] }>(`/api/questions/course/${courseId}/generate`, payload),
  gradeAnswer: (questionId: string, payload: Record<string, unknown>) =>
    api.post<GradeResult>(`/api/questions/${questionId}/grade`, payload),
  explainGrade: (
    questionId: string,
    payload: { examItemId?: string; userAnswer?: string; earnedScore?: number | null; maxScore?: number }
  ) =>
    api.post<{ explanationMarkdown: string; provider: string; model: string }>(
      `/api/questions/${questionId}/explain-grade`,
      payload
    ),
  appealGrade: (
    questionId: string,
    payload: {
      examId?: string | null;
      examItemId?: string | null;
      appealType: 'verify_reference_answer' | 'review_my_score';
      force?: boolean;
    }
  ) =>
    api.post<import('../../../shared/contracts/grading').GradeAppealRecord>(
      `/api/questions/${questionId}/grade-appeal`,
      payload
    ),
  listAppeals: (questionId: string, examItemId?: string) =>
    api.get<{ appeals: import('../../../shared/contracts/grading').GradeAppealRecord[] }>(
      `/api/questions/${questionId}/grade-appeals${examItemId ? `?examItemId=${encodeURIComponent(examItemId)}` : ''}`
    ),
  applyAppeal: (appealId: string) =>
    api.post<{
      appeal: import('../../../shared/contracts/grading').GradeAppealRecord;
      examSummary: { earnedScore: number; totalScore: number; pendingCount: number; status: string };
    }>(`/api/questions/grade-appeals/${appealId}/apply`, {}),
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
  queryBank: (params?: Record<string, string>) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v && v !== 'all') qs.set(k, v);
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return api.get<{
      questions: Question[];
      categoryCounts: Record<string, number>;
      models: string[];
    }>(`/api/questions/bank${suffix}`);
  },
  requestShareQuestion: (questionId: string) =>
    api.post<{ ok: boolean; shareStatus: string; message: string }>(`/api/questions/${questionId}/share-request`),
  submitFeedback: (
    questionId: string,
    payload: {
      issueType: QuestionFeedbackIssueType;
      description: string;
      suggestedAnswer?: string;
    }
  ) => api.post<{ id: string; status: string }>(`/api/questions/${questionId}/feedback`, payload),
  getSkimState: (courseId: string) =>
    api.get<SkimStateResponse>(`/api/questions/course/${courseId}/skim-state`),
  recordSkimInteraction: (
    courseId: string,
    payload: {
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
    }
  ) =>
    api.put<{ ok: true; roundId: string; roundNo: number; record: SkimQuestionRecord }>(
      `/api/questions/course/${courseId}/skim-state/record`,
      payload
    ),
  saveSkimMeta: (
    courseId: string,
    payload: { currentQuestionId?: string | null; filterMode?: SkimFilterMode }
  ) => api.put<{ ok: true; roundId: string; updatedAt: string }>(`/api/questions/course/${courseId}/skim-state/meta`, payload),
  resetSkimRound: (courseId: string, payload?: { filterMode?: SkimFilterMode }) =>
    api.post<SkimStateResponse>(`/api/questions/course/${courseId}/skim-state/reset`, payload || {}),
  getSkimHint: (questionId: string, level: SkimHintLevel) =>
    api.post<SkimHintPayload>(`/api/questions/${questionId}/skim-hint`, { level }),
};
