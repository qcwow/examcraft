import { api } from '../../shared/api/client';
import type { HandwritingDocument, HandwritingSubmissionSnapshot } from '../../shared/types';

export const handwritingApi = {
  getDoc: (scopeKey: string) =>
    api.get<{ doc: HandwritingDocument | null }>(`/api/handwriting/doc?scopeKey=${encodeURIComponent(scopeKey)}`),

  listExamDocs: (examId: string) =>
    api.get<{ docs: HandwritingDocument[] }>(`/api/handwriting/exam/${encodeURIComponent(examId)}/docs`),

  saveDoc: (
    doc: HandwritingDocument,
    expectedVersion?: number,
    force?: boolean,
    options?: { createConflictCopy?: boolean }
  ) =>
    api.put<{ ok: boolean; doc: HandwritingDocument; conflictCopy?: HandwritingDocument }>('/api/handwriting/doc', {
      doc,
      expectedVersion,
      force,
      createConflictCopy: options?.createConflictCopy,
    }),

  listConflictCopies: (scopeKey: string) =>
    api.get<{ copies: HandwritingDocument[] }>(
      `/api/handwriting/doc/conflicts?scopeKey=${encodeURIComponent(scopeKey)}`
    ),

  deleteDoc: (scopeKey: string) =>
    api.delete<{ ok: boolean }>(`/api/handwriting/doc?scopeKey=${encodeURIComponent(scopeKey)}`),

  createSnapshot: (payload: {
    courseId: string;
    questionId: string;
    examId?: string | null;
    examItemId?: string | null;
    answerDoc?: HandwritingDocument | null;
    scratchpadDoc?: HandwritingDocument | null;
    exportedImages?: string[];
  }) => api.post<{ snapshot: HandwritingSubmissionSnapshot }>('/api/handwriting/snapshots', payload),

  listSnapshots: (params: { questionId?: string; examId?: string; examItemId?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params.questionId) qs.set('questionId', params.questionId);
    if (params.examId) qs.set('examId', params.examId);
    if (params.examItemId) qs.set('examItemId', params.examItemId);
    if (params.limit) qs.set('limit', String(params.limit));
    return api.get<{ snapshots: HandwritingSubmissionSnapshot[] }>(`/api/handwriting/snapshots?${qs.toString()}`);
  },
};
