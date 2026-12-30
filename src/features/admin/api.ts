import { api } from '../../shared/api/client';
import type { AISettings } from '../../shared/types';

export const adminApi = {
  getSettings: () => api.get<AISettings>('/api/settings'),
  getOwnershipAudit: () => api.get<Record<string, unknown>>('/api/auth/admin/ownership-audit'),
};
