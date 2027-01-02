export type UserRole = 'admin' | 'student';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  school?: string;
  major?: string;
  avatarUrl?: string | null;
  avatarUpdatedAt?: string | null;
  commentMutedUntil?: string | null;
  totpEnabled?: boolean;
}

export interface UserContext {
  userId: string;
  role: UserRole;
  user?: AuthUser;
}

export interface ActiveSessionInfo {
  sessionId: string;
  userId: string;
  username?: string;
  displayName?: string;
  role?: UserRole;
  deviceInfo: string;
  ipAddress: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  idleExpiresAt: string;
  isCurrent: boolean;
}

export interface SecurityAuditLogItem {
  id: string;
  eventType: string;
  actorUserId: string | null;
  actorUsername: string;
  targetUserId: string | null;
  targetUsername?: string;
  ipAddress: string;
  userAgent: string;
  status: 'success' | 'failure' | 'denied';
  detail: Record<string, unknown>;
  createdAt: string;
}
