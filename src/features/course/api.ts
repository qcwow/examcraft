import { api } from '../../shared/api/client';
import type { Course, CourseVisibility, ExamBlueprint, ShelfStatus } from '../../shared/types';

export interface CourseLibraryResponse {
  courses: Course[];
  facets: {
    schools: string[];
    majors: string[];
    semesters: string[];
    categories: string[];
    textbooks: string[];
  };
  totalAccessible: number;
}

export interface CoursePreviewResponse {
  course: Course;
  chapters: Array<{ id: string; idx: number; title: string; startPage: number; hasGuide: boolean }>;
  knowledgePoints: Array<{ id: string; name: string; importance: string; scopeStatus: string; category: string }>;
  materials: Array<{
    id: string;
    title: string;
    category: string;
    fileType: string;
    charCount: number;
    visibility: string;
    createdAt: string;
  }>;
}

export const courseApi = {
  list: () => api.get<Course[]>('/api/courses?shelfOnly=1'),
  listShelfAll: () => api.get<Course[]>('/api/courses/shelf?includeArchived=1'),
  searchLibrary: (params?: Record<string, string>) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v && v !== 'all') qs.set(k, v);
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return api.get<CourseLibraryResponse>(`/api/courses/library${suffix}`);
  },
  getPreview: (courseId: string) => api.get<CoursePreviewResponse>(`/api/courses/${courseId}/preview`),
  create: (payload: {
    name: string;
    description?: string;
    examDate?: string;
    school?: string;
    major?: string;
    semester?: string;
    textbookName?: string;
    textbookEdition?: string;
    instructor?: string;
    category?: string;
    visibility?: CourseVisibility;
  }) => api.post<Course>('/api/courses', payload),
  createDemo: () => api.post<Course>('/api/courses/demo'),
  delete: (courseId: string) => api.delete<{ ok: boolean }>(`/api/courses/${courseId}`),
  joinShelf: (courseId: string) => api.post<Course>(`/api/courses/${courseId}/shelf/join`),
  joinByInvite: (inviteCode: string) => api.post<Course>('/api/courses/join-by-invite', { inviteCode }),
  removeFromShelf: (courseId: string) => api.delete<{ ok: boolean }>(`/api/courses/${courseId}/shelf`),
  updateShelf: (
    courseId: string,
    patch: {
      shelfStatus?: ShelfStatus;
      isPinned?: boolean;
      sortOrder?: number;
      customExamDate?: string;
      targetScore?: number | null;
      priority?: number;
      customScopeSummary?: string;
      customBlueprint?: ExamBlueprint | null;
    }
  ) => api.patch<Course>(`/api/courses/${courseId}/shelf`, patch),
  reorderShelf: (courseIds: string[]) => api.put<{ ok: boolean }>('/api/courses/shelf/reorder', { courseIds }),
  forkCourse: (
    courseId: string,
    overrides?: { name?: string; school?: string; major?: string; semester?: string; examDate?: string }
  ) => api.post<Course>(`/api/courses/${courseId}/fork`, overrides || {}),
  requestPublish: (
    courseId: string,
    payload?: { school?: string; major?: string; semester?: string; textbookName?: string; textbookEdition?: string; note?: string }
  ) => api.post<{ ok: boolean; publishStatus: string; message: string }>(`/api/courses/${courseId}/publish-request`, payload || {}),
};
