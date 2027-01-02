import { api } from './client';

export type BookmarkTargetType = 'chapter' | 'question' | 'kp';
export type NoteWriteMode = 'replace' | 'append';

export interface BookmarkRecord {
  id?: string;
  userId?: string;
  courseId: string;
  targetType: BookmarkTargetType;
  targetId: string;
  isBookmarked: boolean;
  noteMarkdown: string;
  /** True iff there is non-whitespace text, media/formula/code blocks, or non-blank handwriting ink */
  hasNote?: boolean;
  noteKind?: 'text' | 'handwriting' | 'hybrid' | null;
  personalNoteId?: string | null;
  personalNoteRevision?: number;
  nonBlankPageCount?: number;
  updatedAt: string;
}

export interface UpsertBookmarkResponse extends BookmarkRecord {
  ok: boolean;
  modeApplied?: NoteWriteMode | 'unchanged';
}

export interface PersonalNoteHubItem {
  id: string;
  courseId: string;
  courseName: string;
  targetType: BookmarkTargetType;
  targetId: string;
  isBookmarked: boolean;
  noteMarkdown: string;
  updatedAt: string;
  title: string;
  subtitle: string;
  questionType: string | null;
  chapterId: string | null;
  chapterTitle: string;
  kpIds: string[];
  kpNames: string[];
}

export interface PersonalNotesHubResponse {
  summary: {
    totalItems: number;
    totalNotes: number;
    totalBookmarked: number;
  };
  filters: {
    courses: Array<{ id: string; name: string }>;
    chapters: Array<{ id: string; courseId: string; title: string }>;
    kps: Array<{ id: string; courseId: string; name: string }>;
  };
  items: PersonalNoteHubItem[];
}

export const notesApi = {
  listCourseBookmarks: (courseId: string, targetType?: BookmarkTargetType) => {
    const qs = targetType ? `?targetType=${encodeURIComponent(targetType)}` : '';
    return api.get<BookmarkRecord[]>(`/api/hub/bookmarks/course/${courseId}${qs}`);
  },
  getBookmarkItem: (targetType: BookmarkTargetType, targetId: string) =>
    api.get<{ item: BookmarkRecord | null }>(
      `/api/hub/bookmarks/item?targetType=${encodeURIComponent(targetType)}&targetId=${encodeURIComponent(targetId)}`
    ),
  upsertBookmark: (payload: {
    courseId: string;
    targetType: BookmarkTargetType;
    targetId: string;
    isBookmarked?: boolean;
    noteMarkdown?: string;
    mode?: NoteWriteMode;
    confirmClear?: boolean;
  }) => api.put<UpsertBookmarkResponse>('/api/hub/bookmarks', payload),
  queryMyNotesHub: (filters: {
    courseId?: string;
    chapterId?: string;
    kpId?: string;
    targetType?: 'all' | BookmarkTargetType;
    bookmarkedOnly?: boolean;
    hasNoteOnly?: boolean;
    keyword?: string;
  } = {}) => {
    const sp = new URLSearchParams();
    if (filters.courseId && filters.courseId !== 'all') sp.set('courseId', filters.courseId);
    if (filters.chapterId && filters.chapterId !== 'all') sp.set('chapterId', filters.chapterId);
    if (filters.kpId && filters.kpId !== 'all') sp.set('kpId', filters.kpId);
    if (filters.targetType && filters.targetType !== 'all') sp.set('targetType', filters.targetType);
    if (filters.bookmarkedOnly) sp.set('bookmarkedOnly', '1');
    if (filters.hasNoteOnly) sp.set('hasNoteOnly', '1');
    if (filters.keyword?.trim()) sp.set('keyword', filters.keyword.trim());
    const qs = sp.toString();
    return api.get<PersonalNotesHubResponse>(`/api/hub/notes${qs ? `?${qs}` : ''}`);
  },
};
