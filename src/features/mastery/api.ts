import { api } from '../../shared/api/client';

export const masteryApi = {
  getMatrix: <T = Record<string, unknown>>(courseId: string) => api.get<T>(`/api/kp-engine/course/${courseId}/matrix`),
  getScopeRules: <T = unknown>(courseId: string) => api.get<T[]>(`/api/kp-engine/course/${courseId}/scope-rules`),
  getBankHealth: <T = Record<string, unknown>>(courseId: string) =>
    api.get<T>(`/api/kp-engine/course/${courseId}/bank-health`),
  getBatchJobs: <T = unknown>(courseId: string) => api.get<T[]>(`/api/kp-engine/course/${courseId}/batch-jobs`),
  repairAll: <T = Record<string, unknown>>(courseId: string) =>
    api.post<T>(`/api/kp-engine/course/${courseId}/repair-all`),
  importCurated: <T = Record<string, unknown>>(courseId: string) =>
    api.post<T>(`/api/specialties/course/${courseId}/import-curated`),
  updateLinkStatus: (payload: { questionId: string; kpId: string; status: 'confirmed' | 'rejected'; courseId: string }) =>
    api.patch<{ ok: boolean }>('/api/kp-engine/links', payload),
  aiMatchUnlinked: (courseId: string, limit = 15) =>
    api.post<{ processed: number; matched: number }>(`/api/kp-engine/course/${courseId}/ai-match-unlinked`, { limit }),
  updateScopeRule: (ruleId: string, payload: Record<string, unknown>) =>
    api.put<{ ok: boolean }>(`/api/kp-engine/scope-rules/${ruleId}`, payload),
  createScopeRule: (courseId: string, payload: Record<string, unknown>) =>
    api.post<{ ok: boolean }>(`/api/kp-engine/course/${courseId}/scope-rules`, payload),
  deleteScopeRule: (ruleId: string) => api.delete<{ ok: boolean }>(`/api/kp-engine/scope-rules/${ruleId}`),
  syncDefaultScopeRules: (courseId: string) =>
    api.post<{ ok: boolean }>(`/api/kp-engine/course/${courseId}/scope-rules/sync-defaults`),
  dedupeQuestions: (courseId: string) =>
    api.post<{ removedCount: number }>(`/api/kp-engine/course/${courseId}/dedupe`),
  fixMisclassified: (courseId: string) =>
    api.post<{ fixed: number }>(`/api/kp-engine/course/${courseId}/fix-misclassified`),
  getChoiceImpactPreview: <T = Record<string, unknown>>(courseId: string) =>
    api.get<T>(`/api/kp-engine/course/${courseId}/choice-quality/impact-preview`),
  repairChoiceQuestions: <T = Record<string, unknown>>(courseId: string, payload: Record<string, unknown>) =>
    api.post<T>(`/api/kp-engine/course/${courseId}/choice-quality/repair`, payload),
  rollbackChoiceRepair: (rollbackFileName: string) =>
    api.post<{ ok: boolean; restoredCount: number; rollbackFileName: string }>(
      '/api/kp-engine/system/choice-quality/rollback',
      { rollbackFileName }
    ),
  startBatchJob: (courseId: string, payload: Record<string, unknown>) =>
    api.post<{ ok: boolean }>(`/api/kp-engine/course/${courseId}/batch-jobs/start`, payload),
  pauseBatchJob: (jobId: string) => api.post<{ ok: boolean }>(`/api/kp-engine/batch-jobs/${jobId}/pause`),
  resumeBatchJob: (jobId: string) => api.post<{ ok: boolean }>(`/api/kp-engine/batch-jobs/${jobId}/resume`),
  createSystemBackup: () => api.post<{ backupPath: string }>('/api/kp-engine/system/backup'),
};
