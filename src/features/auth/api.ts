import { api } from '../../shared/api/client';
import type { AuthUser } from '../../shared/types';

export const authApi = {
  getStatus: () =>
    api.get<{ authEnabled: boolean; authenticated: boolean; user: AuthUser | null }>('/api/auth/status'),
  login: (username: string, password: string) =>
    api.post<{ ok: boolean; user: AuthUser; token?: string }>('/api/auth/login', {
      username: username.trim(),
      password,
    }),
  logout: () => api.post<{ ok: boolean }>('/api/auth/logout'),
  changePassword: (oldPassword: string, newPassword: string) =>
    api.post<{ ok: boolean }>('/api/auth/change-password', { oldPassword, newPassword }),
};
