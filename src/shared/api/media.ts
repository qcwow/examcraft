import type {
  BatchMediaImportResult,
  BatchMediaManifestEntry,
  QuestionLocatorMatch,
  QuestionLocatorQuery,
  QuestionMediaDisplayPosition,
  QuestionMediaItem,
  QuestionMediaRole,
  QuestionMediaVerifyResult,
} from '../../../shared/contracts/index';
import { api } from './client';

export const mediaApi = {
  listQuestionMedia: (questionId: string, includeAnswer = true) =>
    api.get<{ items: QuestionMediaItem[] }>(
      `/api/media/question/${questionId}/list?includeAnswer=${includeAnswer ? 'true' : 'false'}`
    ),

  uploadQuestionImage: async (
    questionId: string,
    file: File,
    opts?: { role?: QuestionMediaRole; optionKey?: string; subQuestionId?: string; caption?: string; sortOrder?: number }
  ): Promise<{ ok: boolean; item: QuestionMediaItem }> => {
    const fd = new FormData();
    fd.append('image', file);
    if (opts?.role) fd.append('role', opts.role);
    if (opts?.optionKey) fd.append('optionKey', opts.optionKey);
    if (opts?.subQuestionId) fd.append('subQuestionId', opts.subQuestionId);
    if (opts?.caption) fd.append('caption', opts.caption);
    if (opts?.sortOrder !== undefined) fd.append('sortOrder', String(opts.sortOrder));
    const resp = await fetch(`/api/media/questions/${questionId}`, {
      method: 'POST',
      credentials: 'include',
      body: fd,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `上传图片失败 (${resp.status})`);
    return data;
  },

  replaceQuestionImage: async (
    mediaId: string,
    file: File,
    caption?: string
  ): Promise<{ ok: boolean; item: QuestionMediaItem }> => {
    const fd = new FormData();
    fd.append('image', file);
    if (caption !== undefined) fd.append('caption', caption);
    const resp = await fetch(`/api/media/questions/${mediaId}`, {
      method: 'PUT',
      credentials: 'include',
      body: fd,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `替换图片失败 (${resp.status})`);
    return data;
  },

  updateQuestionMediaMeta: (
    mediaId: string,
    patch: {
      role?: QuestionMediaRole;
      optionKey?: string;
      subQuestionId?: string;
      sortOrder?: number;
      caption?: string;
      sourceMaterialId?: string | null;
      sourcePage?: number | null;
      bbox?: [number, number, number, number] | null;
    }
  ) => api.patch<{ ok: boolean; item: QuestionMediaItem }>(`/api/media/questions/${mediaId}`, patch),

  deleteQuestionMedia: (mediaId: string) => api.delete<{ ok: boolean; questionId: string }>(`/api/media/questions/${mediaId}`),

  attachMaterialMedia: (
    questionId: string,
    payload: { materialMediaId: string; role?: QuestionMediaRole; caption?: string }
  ) => api.post<{ ok: boolean; item: QuestionMediaItem }>(`/api/media/questions/${questionId}/attach-material`, payload),

  resolveMissingImage: (
    questionId: string,
    payload: {
      status: 'text_complete' | 'verified' | 'needs_image' | 'wrong_image' | 'cropped_incomplete';
      reason?: string;
    }
  ) => api.post<{ ok: boolean; needsImage: boolean; imageReviewStatus: string }>(`/api/media/questions/${questionId}/resolve-missing`, payload),

  runMissingImageGovernance: (payload: { courseId?: string; autoRecoverFromMaterials?: boolean; dryRun?: boolean }) =>
    api.post<{ ok: boolean; dryRun: boolean; markedNeedsImageCount: number; autoRecoveredCount: number; backupDbPath: string | null }>(
      '/api/media/missing-image-governance',
      payload
    ),

  locateQuestions: (query: QuestionLocatorQuery) =>
    api.post<{ count: number; items: QuestionLocatorMatch[] }>('/api/media/questions/locate', query),

  reorderQuestionMedia: (
    questionId: string,
    items: Array<{
      mediaId: string;
      sortOrder: number;
      role?: QuestionMediaRole;
      displayPosition?: QuestionMediaDisplayPosition;
      optionKey?: string;
      subQuestionId?: string;
    }>
  ) => api.put<{ ok: boolean; items: QuestionMediaItem[] }>(`/api/media/questions/${questionId}/reorder`, { items }),

  verifyQuestionMedia: (questionId: string) =>
    api.get<QuestionMediaVerifyResult>(`/api/media/question/${questionId}/verify`),

  batchImportManifest: (payload: {
    batchKey?: string;
    dryRun?: boolean;
    replaceExistingForRole?: boolean;
    entries: BatchMediaManifestEntry[];
  }) => api.post<BatchMediaImportResult>('/api/media/batch-import', payload),
};
