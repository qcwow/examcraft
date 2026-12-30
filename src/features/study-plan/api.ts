import { api } from '../../shared/api/client';

export const studyPlanApi = {
  getCommandCenter: <T = Record<string, unknown>>() => api.get<T>('/api/hub/command-center'),
  generateDailyPlan: <T = Record<string, unknown>>(payload: Record<string, unknown>) =>
    api.post<T>('/api/hub/daily-plan/generate', payload),
  updateTaskStatus: (taskId: string, status: string) =>
    api.patch<{ ok: boolean }>(`/api/hub/daily-plan/tasks/${taskId}`, { status }),
  getSprint: <T = Record<string, unknown>>(courseId: string, mode = 'auto') =>
    api.get<T>(`/api/hub/sprint/course/${courseId}?mode=${encodeURIComponent(mode)}`),
};
