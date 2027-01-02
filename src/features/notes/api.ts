import { api } from '../../shared/api/client';
import type {
  HandwritingDocument,
  HandwritingPage,
  PersonalNoteAiAssistRequest,
  PersonalNoteAiAssistResponse,
  PersonalNoteBlock,
  PersonalNoteDetail,
  PersonalNoteKind,
  PersonalNotesListResponse,
  PersonalNoteTargetLookupResponse,
  PersonalNoteTargetType,
  TransferToNotePayload,
} from '../../../shared/contracts/index.ts';

export const personalNotesApi = {
  list: (filters: {
    courseId?: string;
    chapterId?: string;
    kpId?: string;
    targetType?: 'all' | PersonalNoteTargetType;
    noteKind?: 'all' | PersonalNoteKind;
    starredOnly?: boolean;
    examFocusOnly?: boolean;
    keyword?: string;
  } = {}) => {
    const sp = new URLSearchParams();
    if (filters.courseId && filters.courseId !== 'all') sp.set('courseId', filters.courseId);
    if (filters.chapterId && filters.chapterId !== 'all') sp.set('chapterId', filters.chapterId);
    if (filters.kpId && filters.kpId !== 'all') sp.set('kpId', filters.kpId);
    if (filters.targetType && filters.targetType !== 'all') sp.set('targetType', filters.targetType);
    if (filters.noteKind && filters.noteKind !== 'all') sp.set('noteKind', filters.noteKind);
    if (filters.starredOnly) sp.set('starredOnly', '1');
    if (filters.examFocusOnly) sp.set('examFocusOnly', '1');
    if (filters.keyword?.trim()) sp.set('keyword', filters.keyword.trim());
    const qs = sp.toString();
    return api.get<PersonalNotesListResponse>(`/api/personal-notes${qs ? `?${qs}` : ''}`);
  },

  getByTarget: (params: {
    targetType: 'question' | 'chapter' | 'kp';
    targetId: string;
    courseId?: string | null;
    title?: string;
    ensureHandwritingPage?: boolean;
    /** When false, performs a read-only lookup without inserting an empty row into personal_notes */
    createIfMissing?: boolean;
  }) => {
    const sp = new URLSearchParams({
      targetType: params.targetType,
      targetId: params.targetId,
    });
    if (params.courseId) sp.set('courseId', params.courseId);
    if (params.title) sp.set('title', params.title);
    if (params.ensureHandwritingPage) sp.set('ensureHandwritingPage', '1');
    if (params.createIfMissing === false) sp.set('createIfMissing', '0');
    return api.get<PersonalNoteTargetLookupResponse>(`/api/personal-notes/by-target?${sp.toString()}`);
  },

  get: (noteId: string) => api.get<{ note: PersonalNoteDetail }>(`/api/personal-notes/${encodeURIComponent(noteId)}`),

  create: (payload: {
    title?: string;
    courseId?: string | null;
    chapterId?: string | null;
    kpIds?: string[];
    initialMode?: PersonalNoteKind;
    paperTemplate?: HandwritingPage['template'];
    orientation?: HandwritingPage['orientation'];
    initialMarkdown?: string;
    isStarred?: boolean;
    isExamFocus?: boolean;
  }) => api.post<{ note: PersonalNoteDetail }>('/api/personal-notes', payload),

  save: (
    noteId: string,
    payload: {
      title?: string;
      courseId?: string | null;
      chapterId?: string | null;
      kpIds?: string[];
      contentBlocks?: PersonalNoteBlock[];
      handwritingDoc?: HandwritingDocument | null;
      thumbnailDataUrl?: string | null;
      lastPageIndex?: number;
      isStarred?: boolean;
      isExamFocus?: boolean;
      expectedRevision?: number;
      force?: boolean;
      createConflictCopy?: boolean;
    }
  ) =>
    api.put<{ ok: true; note: PersonalNoteDetail; conflictCopy?: PersonalNoteDetail }>(
      `/api/personal-notes/${encodeURIComponent(noteId)}`,
      payload
    ),

  remove: (noteId: string) => api.delete<{ ok: true }>(`/api/personal-notes/${encodeURIComponent(noteId)}`),

  transfer: (payload: TransferToNotePayload) =>
    api.post<{ ok: true; deduplicated: boolean; note: PersonalNoteDetail; addedPageCount: number }>(
      '/api/personal-notes/transfer',
      payload
    ),

  aiAssist: (noteId: string, payload: PersonalNoteAiAssistRequest) =>
    api.post<PersonalNoteAiAssistResponse>(`/api/personal-notes/${encodeURIComponent(noteId)}/ai-assist`, payload),
};
