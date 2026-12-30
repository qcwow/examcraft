import { api } from '../../shared/api/client';
import type { Course } from '../../shared/types';

export const courseApi = {
  list: () => api.get<Course[]>('/api/courses'),
  createDemo: () => api.post<Course>('/api/courses/demo'),
  delete: (courseId: string) => api.delete<{ ok: boolean }>(`/api/courses/${courseId}`),
};
