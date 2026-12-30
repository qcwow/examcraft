import { api } from '../../shared/api/client';
import type { EnhancedMistakeRecord } from '../../shared/types';

export const mistakesApi = {
  listByCourse: (courseId: string, params?: { status?: string; category?: string; dueOnly?: boolean }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.category) qs.set('category', params.category);
    qs.set('dueOnly', params?.dueOnly ? '1' : '0');
    return api.get<EnhancedMistakeRecord[]>(`/api/hub/mistakes/course/${courseId}?${qs.toString()}`);
  },
  update: (mistakeId: string, patch: Record<string, unknown>) =>
    api.patch<{ ok: boolean }>(`/api/hub/mistakes/${mistakeId}`, patch),
};
