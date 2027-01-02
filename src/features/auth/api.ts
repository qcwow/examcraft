import { api } from '../../shared/api/client';
import type { ActiveSessionInfo, AuthUser } from '../../shared/types';

export const authApi = {
  getStatus: () =>
    api.get<{
      authEnabled: boolean;
      authenticated: boolean;
      user: AuthUser | null;
      session?: { sessionId: string; expiresAt: string; idleExpiresAt: string; reauthRequired?: boolean };
    }>('/api/auth/status'),
  login: (username: string, password: string, options?: { totpCode?: string; recoveryCode?: string }) =>
    api.post<{
      ok: boolean;
      user: AuthUser;
      newDeviceLogin?: boolean;
      session?: { sessionId: string; expiresAt: string; idleExpiresAt: string };
    }>('/api/auth/login', {
      username: username.trim(),
      password,
      ...(options?.totpCode ? { totpCode: options.totpCode.trim() } : {}),
      ...(options?.recoveryCode ? { recoveryCode: options.recoveryCode.trim() } : {}),
    }),
  logout: () => api.post<{ ok: boolean }>('/api/auth/logout'),
  logoutAll: () => api.post<{ ok: boolean; revokedCount: number }>('/api/auth/logout-all'),
  changePassword: (oldPassword: string, newPassword: string) =>
    api.post<{ ok: boolean; revokedSessions?: number }>('/api/auth/change-password', { oldPassword, newPassword }),
  reauth: (password: string, totpCode?: string) =>
    api.post<{ ok: boolean; reauthenticatedAt: string }>('/api/auth/reauth', {
      password,
      ...(totpCode ? { totpCode: totpCode.trim() } : {}),
    }),
  listSessions: () => api.get<ActiveSessionInfo[]>('/api/auth/sessions'),
  revokeSession: (sessionId: string) =>
    api.delete<{ ok: boolean; revokedCurrent: boolean }>(`/api/auth/sessions/${encodeURIComponent(sessionId)}`),
  setupTotp: () => api.post<{ ok: boolean; secret: string; otpauthUri: string }>('/api/auth/totp/setup'),
  enableTotp: (code: string, secret?: string) =>
    api.post<{ ok: boolean; totpEnabled: boolean; recoveryCodes: string[] }>('/api/auth/totp/enable', {
      code: code.trim(),
      ...(secret ? { secret } : {}),
    }),
  disableTotp: (reauthPassword?: string, reauthTotpCode?: string) =>
    api.post<{ ok: boolean; totpEnabled: boolean }>('/api/auth/totp/disable', {
      ...(reauthPassword ? { reauthPassword } : {}),
      ...(reauthTotpCode ? { reauthTotpCode } : {}),
    }),
  updateProfile: (payload: { displayName?: string; school?: string; major?: string }) =>
    api.patch<{ ok: boolean; user: AuthUser }>('/api/auth/profile', payload),
  uploadAvatar: (imageDataUrl: string) =>
    api.post<{ ok: boolean; user: AuthUser }>('/api/auth/profile/avatar', { imageDataUrl }),
  resetAvatar: () => api.delete<{ ok: boolean; user: AuthUser }>('/api/auth/profile/avatar'),
};
