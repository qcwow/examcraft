import { api } from '../../shared/api/client';
import type {
  ExamCompletenessStatus,
  ExamDetail,
  ExamListItem,
  ExamTemplateItemSummary,
  ExpectedCountSource,
  HistoricalPaperCandidate,
  LegacyReviewStatusMigrationPreview,
  PaperSourceCategory,
  PastPaperAiReviewEstimate,
  PastPaperAiReviewJob,
  PastPaperEdition,
  PastPaperFeedbackItem,
  PastPaperFeedbackType,
  PastPaperPaginatedResponse,
  PastPaperReviewStatus,
  PastPaperReviewWorkbenchPayload,
  PastPaperViewPayload,
  QuestionDifficulty,
  QuestionScoreSource,
  QuestionType,
} from '../../shared/types';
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
  listTemplates: (courseId: string, options?: { lite?: boolean; kind?: 'all' | 'mock_only' | 'past_only' }) => {
    const qs = new URLSearchParams();
    if (options?.lite) qs.set('lite', '1');
    if (options?.kind && options.kind !== 'all') qs.set('kind', options.kind);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return api.get<ExamTemplateItemSummary[]>(`/api/exams/course/${courseId}/templates${suffix}`);
  },
  listPastPapersPaginated: (
    courseId: string,
    params?: {
      page?: number;
      pageSize?: number;
      sourceCategory?: string;
      year?: string;
      semester?: string;
      variant?: string;
      status?: string;
      reviewStatus?: string;
      edition?: string;
      keyword?: string;
    }
  ) => {
    const qs = new URLSearchParams();
    if (params?.page) qs.set('page', String(params.page));
    if (params?.pageSize) qs.set('pageSize', String(params.pageSize));
    if (params?.sourceCategory && params.sourceCategory !== 'all') qs.set('sourceCategory', params.sourceCategory);
    if (params?.year && params.year !== 'all') qs.set('year', params.year);
    if (params?.semester && params.semester !== 'all') qs.set('semester', params.semester);
    if (params?.variant && params.variant !== 'all') qs.set('variant', params.variant);
    if (params?.status && params.status !== 'all') qs.set('status', params.status);
    if (params?.reviewStatus && params.reviewStatus !== 'all') qs.set('reviewStatus', params.reviewStatus);
    if (params?.edition && params.edition !== 'all') qs.set('edition', params.edition);
    if (params?.keyword?.trim()) qs.set('keyword', params.keyword.trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return api.get<PastPaperPaginatedResponse>(`/api/exams/course/${courseId}/past-papers${suffix}`);
  },
  getPastPaperReviewWorkbench: (templateId: string) =>
    api.get<PastPaperReviewWorkbenchPayload>(`/api/exams/templates/${templateId}/review`),
  searchPastPaperBank: (templateId: string, params: { q?: string; type?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.type && params.type !== 'all') qs.set('type', params.type);
    if (params.limit) qs.set('limit', String(params.limit));
    return api.get<{
      items: Array<{
        id: string;
        type: string;
        stem: string;
        answer: string;
        sourceBasis: string;
        sourceQuestionNo: string;
        needsImage: boolean;
        alreadyInPaper: boolean;
      }>;
    }>(`/api/exams/templates/${templateId}/review/search-bank?${qs.toString()}`);
  },
  linkPastPaperSlotQuestion: (
    templateId: string,
    body: {
      questionId: string;
      insertAtOrder?: number;
      replaceOrder?: number;
      rawNumber?: string;
      sectionTitle?: string;
      score?: number | null;
      scoreSource?: QuestionScoreSource;
      sourcePage?: number | null;
      bbox?: [number, number, number, number] | null;
      note?: string;
    }
  ) => api.post<PastPaperReviewWorkbenchPayload>(`/api/exams/templates/${templateId}/review/slots/link`, body),
  createPastPaperSlotQuestion: (
    templateId: string,
    body: {
      insertAtOrder?: number;
      replaceOrder?: number;
      rawNumber?: string;
      sectionTitle?: string;
      score?: number | null;
      scoreSource?: QuestionScoreSource;
      type: QuestionType;
      difficulty?: QuestionDifficulty;
      stem: string;
      options?: string[];
      answer?: string;
      explanation?: string;
      sourcePage?: number | null;
      bbox?: [number, number, number, number] | null;
      note?: string;
    }
  ) => api.post<PastPaperReviewWorkbenchPayload>(`/api/exams/templates/${templateId}/review/slots/create`, body),
  patchPastPaperSlot: (
    templateId: string,
    body: {
      order: number;
      rawNumber?: string;
      sectionTitle?: string;
      maxScore?: number | null;
      scoreSource?: QuestionScoreSource;
      sourcePage?: number | null;
      bbox?: [number, number, number, number] | null;
      itemReviewStatus?: 'pending' | 'ai_checked' | 'verified' | 'flagged';
      reviewNote?: string;
      newOrder?: number;
      remove?: boolean;
    }
  ) => api.patch<PastPaperReviewWorkbenchPayload>(`/api/exams/templates/${templateId}/review/slots`, body),
  confirmPastPaperSkip: (
    templateId: string,
    body: {
      rawNumber: string;
      sectionTitle?: string;
      reason?: string;
      status?: 'normal_skip' | 'unconfirmed';
      remove?: boolean;
    }
  ) => api.post<PastPaperReviewWorkbenchPayload>(`/api/exams/templates/${templateId}/review/skips`, body),
  updatePastPaperEdition: (
    templateId: string,
    body: {
      paperEdition?: PastPaperEdition;
      expectedQuestionCount?: number | null;
      expectedCountSource?: ExpectedCountSource;
      originalTotalScore?: number | null;
      originalDurationMinutes?: number | null;
      note?: string;
    }
  ) => api.patch<PastPaperReviewWorkbenchPayload>(`/api/exams/templates/${templateId}/review/edition`, body),
  updatePastPaperReviewStatus: (
    templateId: string,
    body: { reviewStatus: PastPaperReviewStatus; note?: string }
  ) => api.patch<PastPaperReviewWorkbenchPayload>(`/api/exams/templates/${templateId}/review/status`, body),
  extractPastPaperRegion: (
    templateId: string,
    body: {
      imageBase64: string;
      mimeType?: string;
      rawNumber?: string;
      sectionTitle?: string;
      sourcePage?: number | null;
      bbox?: [number, number, number, number] | null;
    }
  ) =>
    api.post<{
      type: QuestionType;
      stem: string;
      options: string[];
      answer: string;
      explanation: string;
      score: number | null;
      rawNumber: string;
      sectionTitle: string;
      modelUsed: string;
    }>(`/api/exams/templates/${templateId}/review/extract-region`, body),
  estimatePastPaperAiReview: (templateId: string) =>
    api.get<PastPaperAiReviewEstimate>(`/api/exams/templates/${templateId}/ai-review/estimate`),
  startPastPaperAiReview: (templateId: string, resumeJobId?: string) =>
    api.post<PastPaperAiReviewJob>(
      `/api/exams/templates/${templateId}/ai-review/start`,
      resumeJobId ? { resumeJobId } : {}
    ),
  pausePastPaperAiReview: (jobId: string) =>
    api.post<PastPaperAiReviewJob>(`/api/exams/ai-review/${jobId}/pause`, {}),
  getPastPaperAiReviewJob: (jobId: string) =>
    api.get<PastPaperAiReviewJob>(`/api/exams/ai-review/${jobId}`),
  applyPastPaperAiReviewFindings: (
    jobId: string,
    body: { findingIds?: string[]; minConfidence?: number }
  ) => api.post<{ appliedCount: number; job: PastPaperAiReviewJob }>(`/api/exams/ai-review/${jobId}/apply`, body),
  previewLegacyReviewMigration: (courseId: string) =>
    api.get<LegacyReviewStatusMigrationPreview>(
      `/api/exams/course/${courseId}/past-papers/legacy-review-migration`
    ),
  applyLegacyReviewMigration: (courseId: string) =>
    api.post<{ batchId: string; migratedCount: number; templateIds: string[] }>(
      `/api/exams/course/${courseId}/past-papers/legacy-review-migration/apply`,
      {}
    ),
  rollbackLegacyReviewMigration: (courseId: string, batchId: string) =>
    api.post<{ restoredCount: number }>(
      `/api/exams/course/${courseId}/past-papers/legacy-review-migration/rollback`,
      { batchId }
    ),
  submitPastPaperFeedback: (
    templateId: string,
    body: {
      feedbackType: PastPaperFeedbackType;
      detail: string;
      questionId?: string | null;
      rawNumber?: string;
    }
  ) => api.post<PastPaperFeedbackItem>(`/api/exams/templates/${templateId}/feedback`, body),
  resolvePastPaperFeedback: (
    feedbackId: string,
    body: { status: 'resolved' | 'dismissed'; resolvedNote?: string }
  ) => api.patch<{ ok: boolean }>(`/api/exams/feedback/${feedbackId}`, body),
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
    payload?: { timingMode?: 'timed' | 'untimed'; allowPartial?: boolean }
  ) =>
    api.post<{
      id: string;
      templateId: string;
      title: string;
      isPastExam?: boolean;
      paperKind?: string;
      isPartialPaper?: boolean;
      originalTotalScore?: number | null;
      missingQuestionCount?: number;
      missingQuestionNumbers?: string[];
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
  getPastPaperCandidates: (courseId: string) =>
    api.get<{ candidates: HistoricalPaperCandidate[] }>(`/api/exams/course/${courseId}/past-papers/candidates`),
  restorePastPaper: (
    courseId: string,
    payload: {
      title: string;
      paperSourceCategory?: PaperSourceCategory;
      examYear?: string;
      semester?: string;
      schoolName?: string;
      paperVariant?: '' | 'A' | 'B';
      sourceMaterialId?: string | null;
      importJobId?: string | null;
      originalTotalScore?: number | null;
      originalDurationMinutes?: number | null;
      expectedQuestionCount?: number | null;
      originalFileContainsAnswers?: boolean;
      completenessStatus?: ExamCompletenessStatus;
      items: Array<{
        questionId: string;
        rawNumber?: string;
        sectionTitle?: string;
        maxScore?: number | null;
        scoreSource?: 'original_paper' | 'manual_confirmed' | 'estimated_by_type' | 'none';
      }>;
    }
  ) => api.post<ExamTemplateItemSummary>(`/api/exams/course/${courseId}/past-papers/restore`, payload),
  buildPastPaperFromImportJob: (jobId: string) =>
    api.post<ExamTemplateItemSummary>(`/api/exams/past-papers/from-import-job/${jobId}`, {}),
  getPastPaperView: (templateId: string) =>
    api.get<PastPaperViewPayload>(`/api/exams/templates/${templateId}/paper-view`),
  updatePastPaperTemplate: (
    templateId: string,
    payload: {
      title?: string;
      paperSourceCategory?: PaperSourceCategory;
      examYear?: string;
      semester?: string;
      schoolName?: string;
      paperVariant?: '' | 'A' | 'B';
      originalTotalScore?: number | null;
      originalDurationMinutes?: number | null;
      expectedQuestionCount?: number | null;
      originalFileContainsAnswers?: boolean;
      completenessStatus?: ExamCompletenessStatus;
      items?: Array<{
        questionId: string;
        rawNumber?: string;
        sectionTitle?: string;
        maxScore?: number | null;
        scoreSource?: 'original_paper' | 'manual_confirmed' | 'estimated_by_type' | 'none';
      }>;
    }
  ) => api.put<ExamTemplateItemSummary>(`/api/exams/templates/${templateId}/past-paper`, payload),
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
      draftVersion !== undefined ? { items, draftVersion, async: true } : { items, async: true }
    ),
  getGradingStatus: (examId: string) =>
    api.get<{
      examId: string;
      status: ExamDetail['status'];
      earnedScore: number | null;
      totalScore: number;
      confirmedScore: number;
      pendingMaxScore: number;
      pendingGradeCount: number;
      summaryStatus: NonNullable<ExamDetail['summaryStatus']>;
      summaryError: string;
      aiSummaryMarkdown?: string;
      gradingProgress: NonNullable<ExamDetail['gradingProgress']>;
      updatedAt: string;
    }>(`/api/exams/${examId}/grading-status`),
  retrySummary: (examId: string) =>
    api.post<{
      examId: string;
      summaryStatus: NonNullable<ExamDetail['summaryStatus']>;
      summaryError: string;
      aiSummaryMarkdown?: string;
    }>(`/api/exams/${examId}/retry-summary`, {}),
  appealItem: (
    examId: string,
    itemId: string,
    appealType: 'verify_reference_answer' | 'review_my_score',
    force = false
  ) =>
    api.post<import('../../../shared/contracts/grading').GradeAppealRecord>(
      `/api/exams/${examId}/items/${itemId}/appeal`,
      { appealType, force }
    ),
  listItemAppeals: (examId: string, itemId: string) =>
    api.get<{ appeals: import('../../../shared/contracts/grading').GradeAppealRecord[] }>(
      `/api/exams/${examId}/items/${itemId}/appeals`
    ),
  applyItemAppeal: (examId: string, itemId: string, appealId: string) =>
    api.post<{
      appeal: import('../../../shared/contracts/grading').GradeAppealRecord;
      examSummary: { earnedScore: number; totalScore: number; pendingCount: number; status: string };
    }>(`/api/exams/${examId}/items/${itemId}/appeal/apply`, { appealId }),
  regrade: (examId: string, itemId?: string) =>
    api.post<Record<string, unknown>>(`/api/exams/${examId}/regrade`, itemId ? { itemId } : {}),
  manualGradeItem: (examId: string, itemId: string, earnedScore: number, comment?: string) =>
    api.put<Record<string, unknown>>(`/api/exams/${examId}/items/${itemId}/manual-grade`, { earnedScore, comment }),
  deleteExam: (examId: string) => api.delete<{ ok: boolean }>(`/api/exams/${examId}`),
};
