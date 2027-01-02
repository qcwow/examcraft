import { api } from '../../shared/api/client';
import type {
  ImportContributionSummary,
  ImportCostEstimate,
  ImportExcelColumnMapping,
  ImportPublishMode,
  QuestionImportConfig,
  QuestionImportDraftItem,
  QuestionImportJob,
  QuestionImportJobDetail,
} from '../../shared/types';

export interface CreateImportJobResponse {
  job: QuestionImportJob;
  duplicateFileWarnings: string[];
  tabularPreview?: {
    headers: string[];
    sampleRows: Array<Record<string, string>>;
    suggestedMapping: ImportExcelColumnMapping;
  };
}

export interface PublishImportResponse {
  jobId: string;
  publishedCount: number;
  reusedDuplicateCount: number;
  skippedAlreadyPublished: number;
  skippedDeferredCount: number;
  skippedDeferredItems: Array<{ itemId: string; rawNumber: string; reason: string }>;
  blockedItems: Array<{ itemId: string; rawNumber: string; reason: string }>;
  createdQuestionIds: string[];
  publishedTemplateId: string | null;
  paperAuditWarnings: string[];
  paperCompleteness: {
    publishedCount: number;
    expectedCount: number;
    missingCount: number;
    currentTotalScore: number;
    expectedTotalScore: number;
    scoreDiff: number;
  } | null;
}

export const questionImportApi = {
  getConfig: () => api.get<QuestionImportConfig>('/api/question-import/config'),
  updateConfig: (patch: Partial<QuestionImportConfig>) =>
    api.put<QuestionImportConfig>('/api/question-import/config', patch),
  estimateCost: (payload: {
    estimatedPages: number;
    estimatedQuestions: number;
    scannedPages?: number;
    aiCompleteExplanation?: boolean;
    enableDualVerify?: boolean;
  }) => api.post<ImportCostEstimate>('/api/question-import/estimate', payload),
  createJob: (payload: FormData | Record<string, unknown>) =>
    api.post<CreateImportJobResponse>('/api/question-import/jobs', payload),
  getJobDetail: (jobId: string) => api.get<QuestionImportJobDetail>(`/api/question-import/jobs/${jobId}`),
  pauseJob: (jobId: string) => api.post<{ job: QuestionImportJob }>(`/api/question-import/jobs/${jobId}/pause`),
  cancelJob: (jobId: string) => api.post<{ job: QuestionImportJob }>(`/api/question-import/jobs/${jobId}/cancel`),
  resumeJob: (
    jobId: string,
    payload?: { useAiExtraction?: boolean; excelMapping?: ImportExcelColumnMapping }
  ) => api.post<{ job: QuestionImportJob }>(`/api/question-import/jobs/${jobId}/resume`, payload || {}),
  reRecognizeJob: (
    jobId: string,
    payload?: { pageNo?: number; missingNumbers?: string[]; onlyAnomalous?: boolean; useAi?: boolean; previewOnly?: boolean }
  ) =>
    api.post<{
      previewOnly: boolean;
      addedCount: number;
      updatedCount: number;
      preservedHumanCount: number;
      diffs: Array<{ action: 'add' | 'update' | 'preserve_human'; sectionTitle: string; rawNumber: string; summary: string }>;
      job: QuestionImportJob;
    }>(`/api/question-import/jobs/${jobId}/re-recognize`, payload || {}),
  submitForReview: (jobId: string) =>
    api.post<{ job: QuestionImportJob }>(`/api/question-import/jobs/${jobId}/submit`),
  confirmHighConfidence: (jobId: string, minConfidence = 0.85) =>
    api.post<{
      confirmedCount: number;
      skippedCount: number;
      skippedReasons?: Array<{ itemId: string; rawNumber: string; reason: string }>;
    }>(`/api/question-import/jobs/${jobId}/confirm-high-confidence`, { minConfidence }),
  batchUpdateItems: (
    jobId: string,
    payload: { itemIds: string[]; chapterId?: string | null; difficulty?: 'easy' | 'medium' | 'hard'; addKpId?: string }
  ) => api.post<{ updatedCount: number }>(`/api/question-import/jobs/${jobId}/batch-update`, payload),
  publishJob: (
    jobId: string,
    payload?: {
      itemIds?: string[];
      publishMode?: ImportPublishMode;
      createSuggestedKps?: boolean;
      reviewNote?: string;
    }
  ) => api.post<PublishImportResponse>(`/api/question-import/jobs/${jobId}/publish`, payload || {}),
  reviewDecision: (
    jobId: string,
    payload: { action: 'needs_revision' | 'rejected'; reviewNote: string; itemIds?: string[] }
  ) => api.post<{ job: QuestionImportJob }>(`/api/question-import/jobs/${jobId}/review-decision`, payload),
  updateItem: (itemId: string, patch: Record<string, unknown>, options?: RequestInit) =>
    api.put<{ item: QuestionImportDraftItem }>(`/api/question-import/items/${itemId}`, patch, options),
  deleteItem: (itemId: string) => api.delete<{ ok: true }>(`/api/question-import/items/${itemId}`),
  splitItem: (itemId: string, marker?: string) =>
    api.post<{ items: QuestionImportDraftItem[] }>(`/api/question-import/items/${itemId}/split`, { marker }),
  mergeItems: (primaryId: string, secondaryId: string) =>
    api.post<{ item: QuestionImportDraftItem }>('/api/question-import/items/merge', { primaryId, secondaryId }),
  aiCompleteItem: (itemId: string) =>
    api.post<{ item: QuestionImportDraftItem }>(`/api/question-import/items/${itemId}/ai-complete`),
  dualVerifyItem: (itemId: string) =>
    api.post<{ item: QuestionImportDraftItem }>(`/api/question-import/items/${itemId}/dual-verify`),
  resplitOptions: (itemId: string) =>
    api.post<{ item: QuestionImportDraftItem; changed: boolean; notes: string[] }>(
      `/api/question-import/items/${itemId}/resplit-options`
    ),
  cropItemMedia: (
    itemId: string,
    payload: {
      sourceMaterialMediaId: string;
      bbox: [number, number, number, number];
      role?: string;
      optionKey?: string;
      subQuestionId?: string;
      displayPosition?: string;
      caption?: string;
      pageNumber?: number | null;
      replaceMediaRefId?: string;
    }
  ) =>
    api.post<{ item: QuestionImportDraftItem; mediaRef: Record<string, unknown> }>(
      `/api/question-import/items/${itemId}/crop-media`,
      payload
    ),
  getMyContributions: () => api.get<ImportContributionSummary>('/api/question-import/my-contributions'),
  getAdminQueue: (status = 'all', courseId = 'all') =>
    api.get<{ jobs: QuestionImportJob[] }>(
      `/api/question-import/admin/queue?status=${encodeURIComponent(status)}&courseId=${encodeURIComponent(courseId)}`
    ),
};
