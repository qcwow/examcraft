import crypto from 'node:crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { AuthUser, UserContext, UserRole } from '../../shared/contracts/index.ts';
import { db, nowIso, withDbRetry } from '../db.ts';
import { runWithAiContext } from '../services/aiMetering.ts';
import { HttpError } from '../services/permissions.ts';
import { getClientIp, getClientUserAgent, logSecurityAudit } from '../services/securityAudit.ts';
import { verifyPassword } from '../services/password.ts';
import { decryptTotpSecret, verifyTotpCode } from '../services/totp.ts';

export type { AuthUser, UserContext };

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      sessionToken?: string;
      sessionId?: string;
      sessionTokenHash?: string;
      sessionReauthenticatedAt?: string;
      authTransport?: 'cookie' | 'bearer';
    }
  }
}

export const SESSION_COOKIE_NAME = 'examcraft_session';
// Legacy export preserved for backwards compatibility; effective TTLs are role-specific below.
export const SESSION_TTL_DAYS = 7;

export function getAdminIdleTimeoutMs(): number {
  const envVal = Number(process.env.ADMIN_IDLE_TIMEOUT_MS);
  if (Number.isFinite(envVal) && envVal >= 200) return envVal;
  return 15 * 60 * 1000; // 15 minutes strict admin idle timeout
}

export function getAdminAbsoluteTtlMs(): number {
  const envVal = Number(process.env.ADMIN_ABSOLUTE_TTL_MS);
  if (Number.isFinite(envVal) && envVal >= 500) return envVal;
  return 8 * 60 * 60 * 1000; // 8 hours strict admin absolute lifetime
}

export function getStudentIdleTimeoutMs(): number {
  const envVal = Number(process.env.STUDENT_IDLE_TIMEOUT_MS);
  if (Number.isFinite(envVal) && envVal >= 200) return envVal;
  return 24 * 60 * 60 * 1000; // 24 hours student idle window
}

export function getStudentAbsoluteTtlMs(): number {
  const envVal = Number(process.env.STUDENT_ABSOLUTE_TTL_MS);
  if (Number.isFinite(envVal) && envVal >= 500) return envVal;
  return 7 * 24 * 60 * 60 * 1000; // 7 days student absolute lifetime
}

export function getReauthWindowMs(): number {
  const envVal = Number(process.env.ADMIN_REAUTH_WINDOW_MS);
  if (Number.isFinite(envVal) && envVal >= 200) return envVal;
  return 10 * 60 * 1000; // 10 minutes step-up window
}

export function getRoleSessionPolicy(role: UserRole): { idleMs: number; absoluteMs: number } {
  return role === 'admin'
    ? { idleMs: getAdminIdleTimeoutMs(), absoluteMs: getAdminAbsoluteTtlMs() }
    : { idleMs: getStudentIdleTimeoutMs(), absoluteMs: getStudentAbsoluteTtlMs() };
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function isSecureRequest(req: Request): boolean {
  if (process.env.COOKIE_SECURE === '1' || process.env.COOKIE_SECURE === 'true') return true;
  if (req.secure) return true;
  const trustProxy = Boolean(req.app?.get?.('trust proxy'));
  if (trustProxy) {
    const proto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (proto === 'https') return true;
  }
  return false;
}

export function buildSessionCookieHeader(rawToken: string, maxAgeSeconds: number, secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function buildClearSessionCookieHeader(secure: boolean): string {
  const attrs = [`${SESSION_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function extractSessionTokenWithTransport(req: Request): { token: string; transport: 'cookie' | 'bearer' | null } {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE_NAME]) {
    return { token: cookies[SESSION_COOKIE_NAME], transport: 'cookie' };
  }
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return { token: bearer, transport: 'bearer' };
  }
  const headerTok = String(req.headers['x-session-token'] || '').trim();
  if (headerTok) return { token: headerTok, transport: 'bearer' };
  return { token: '', transport: null };
}

export function extractSessionToken(req: Request): string {
  return extractSessionTokenWithTransport(req).token;
}

export interface ResolvedSession {
  user: AuthUser;
  token: string;
  tokenHash: string;
  sessionId: string;
  expiresAt: string;
  idleExpiresAt: string;
  reauthenticatedAt: string;
  transport: 'cookie' | 'bearer';
}

export function resolveSessionUser(req: Request): ResolvedSession | null {
  const { token, transport } = extractSessionTokenWithTransport(req);
  if (!token || token.length < 16 || !transport) return null;

  const tokenHash = hashSessionToken(token);
  const row = db
    .prepare(`
      SELECT s.token, s.session_id, s.token_hash, s.expires_at, s.last_seen_at, s.idle_expires_at,
             s.reauthenticated_at, s.revoked_at,
             u.id, u.username, u.display_name, u.role, u.is_active,
             COALESCE(u.school, '') AS school, COALESCE(u.major, '') AS major,
             u.avatar_url, u.avatar_updated_at, u.comment_muted_until,
             COALESCE(u.totp_enabled, 0) AS totp_enabled
      FROM user_sessions s
      JOIN users u ON s.user_id = u.id
      WHERE (s.token_hash = ? OR s.token = ?) AND s.revoked_at IS NULL
      LIMIT 1
    `)
    .get(tokenHash, token) as
    | {
        token: string;
        session_id: string;
        token_hash: string;
        expires_at: string;
        last_seen_at: string;
        idle_expires_at: string;
        reauthenticated_at: string;
        revoked_at: string | null;
        id: string;
        username: string;
        display_name: string;
        role: UserRole;
        is_active: number;
        school: string;
        major: string;
        avatar_url: string | null;
        avatar_updated_at: string | null;
        comment_muted_until: string | null;
        totp_enabled: number;
      }
    | undefined;

  if (!row) return null;

  const nowMs = Date.now();
  const policy = getRoleSessionPolicy(row.role);

  if (!row.is_active) {
    withDbRetry(() => {
      db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(row.id);
    });
    logSecurityAudit({
      eventType: 'auth.session.revoked',
      actorUserId: row.id,
      actorUsername: row.username,
      targetUserId: row.id,
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'denied',
      detail: { reason: 'account_inactive', sessionId: row.session_id },
    });
    return null;
  }

  // Absolute expiration check
  const absExpMs = new Date(row.expires_at).getTime();
  if (!Number.isFinite(absExpMs) || absExpMs <= nowMs) {
    withDbRetry(() => {
      db.prepare('DELETE FROM user_sessions WHERE token = ?').run(row.token);
    });
    logSecurityAudit({
      eventType: 'auth.session.expired',
      actorUserId: row.id,
      actorUsername: row.username,
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'denied',
      detail: { reason: 'absolute_ttl_expired', role: row.role, sessionId: row.session_id },
    });
    return null;
  }

  // Idle timeout check (strictly 15 min for admin, 24h for student)
  const lastSeenMs = new Date(row.last_seen_at || 0).getTime();
  const computedIdleExpMs = row.idle_expires_at
    ? new Date(row.idle_expires_at).getTime()
    : Number.isFinite(lastSeenMs) && lastSeenMs > 0
      ? lastSeenMs + policy.idleMs
      : absExpMs;

  if (!Number.isFinite(computedIdleExpMs) || computedIdleExpMs <= nowMs) {
    withDbRetry(() => {
      db.prepare('DELETE FROM user_sessions WHERE token = ?').run(row.token);
    });
    logSecurityAudit({
      eventType: 'auth.session.expired',
      actorUserId: row.id,
      actorUsername: row.username,
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'denied',
      detail: { reason: 'idle_timeout', role: row.role, sessionId: row.session_id },
    });
    return null;
  }

  // Sliding idle refresh (throttle writes slightly unless close to expiry or in short-TTL test mode)
  const refreshThresholdMs = Math.min(15_000, Math.floor(policy.idleMs / 4));
  let nextIdleIso = row.idle_expires_at || new Date(Math.min(absExpMs, nowMs + policy.idleMs)).toISOString();
  if (!row.idle_expires_at || !Number.isFinite(lastSeenMs) || nowMs - lastSeenMs >= refreshThresholdMs) {
    const now = nowIso();
    const nextIdleMs = Math.min(absExpMs, nowMs + policy.idleMs);
    nextIdleIso = new Date(nextIdleMs).toISOString();
    withDbRetry(() => {
      db.prepare('UPDATE user_sessions SET last_seen_at = ?, idle_expires_at = ? WHERE token = ?').run(
        now,
        nextIdleIso,
        row.token
      );
    });
  }

  return {
    token,
    tokenHash: row.token_hash || tokenHash,
    sessionId: row.session_id || row.token_hash.slice(0, 16),
    expiresAt: row.expires_at,
    idleExpiresAt: nextIdleIso,
    reauthenticatedAt: row.reauthenticated_at || '',
    transport,
    user: {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      school: row.school || '',
      major: row.major || '',
      avatarUrl: row.avatar_url || null,
      avatarUpdatedAt: row.avatar_updated_at || null,
      commentMutedUntil: row.comment_muted_until || null,
      totpEnabled: Boolean(row.totp_enabled),
    },
  };
}

export function getReqUser(req: Request): AuthUser {
  if (!req.user?.id) {
    throw new HttpError(401, '未登录或会话已失效', 'AUTH_REQUIRED');
  }
  return req.user;
}

export function getReqUserId(req: Request): string {
  return getReqUser(req).id;
}

export function getUserContext(req: Request): UserContext {
  const user = getReqUser(req);
  return { userId: user.id, role: user.role, user };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const authMiddleware: RequestHandler<any> = (req: Request, res: Response, next: NextFunction): void => {
  if (req.path === '/health' || req.path === '/auth/status' || req.path === '/auth/login' || req.path === '/auth/logout') {
    next();
    return;
  }

  const resolved = resolveSessionUser(req);
  if (!resolved) {
    res.status(401).json({ error: '请先使用个人账号登录', authRequired: true, code: 'AUTH_REQUIRED' });
    return;
  }
  req.user = resolved.user;
  req.sessionToken = resolved.token;
  req.sessionId = resolved.sessionId;
  req.sessionTokenHash = resolved.tokenHash;
  req.sessionReauthenticatedAt = resolved.reauthenticatedAt;
  req.authTransport = resolved.transport;
  runWithAiContext({ userId: resolved.user.id, role: resolved.user.role }, () => {
    next();
  });
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const requireAdmin: RequestHandler<any> = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    res.status(401).json({ error: '请先登录', authRequired: true, code: 'AUTH_REQUIRED' });
    return;
  }
  if (req.user.role !== 'admin') {
    logSecurityAudit({
      eventType: 'permission.denied',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'denied',
      detail: { method: req.method, path: req.originalUrl || req.path, requiredRole: 'admin' },
    });
    res.status(403).json({ error: '仅管理员可执行此操作（普通用户不可修改公共资料或系统配置）', code: 'ADMIN_REQUIRED' });
    return;
  }
  next();
};

/**
 * Step-up re-authentication check for high-risk admin operations (role changes, admin creation,
 * password resets, AI provider key changes, TOTP disable, cross-user session revocation).
 * Passes if either:
 * 1. Current session was authenticated / re-authenticated within ADMIN_REAUTH_WINDOW_MS (default 10 min), OR
 * 2. Request supplies valid inline `reauthPassword` (and `reauthTotpCode` if TOTP is enabled).
 */
export function verifyAdminStepUp(req: Request, res: Response): boolean {
  const user = req.user;
  if (!user || user.role !== 'admin') {
    res.status(403).json({ error: '仅管理员可执行此操作', code: 'ADMIN_REQUIRED' });
    return false;
  }

  const reauthMs = req.sessionReauthenticatedAt ? new Date(req.sessionReauthenticatedAt).getTime() : 0;
  if (Number.isFinite(reauthMs) && reauthMs > 0 && Date.now() - reauthMs <= getReauthWindowMs()) {
    return true;
  }

  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const inlinePwd = typeof body.reauthPassword === 'string' ? body.reauthPassword.trim() : '';
  const inlineTotp = typeof body.reauthTotpCode === 'string' ? body.reauthTotpCode.trim() : '';

  if (inlinePwd) {
    const row = db
      .prepare('SELECT password_hash, totp_enabled, totp_secret_enc FROM users WHERE id = ?')
      .get(user.id) as { password_hash: string; totp_enabled: number; totp_secret_enc: string } | undefined;
    if (row && verifyPassword(inlinePwd, row.password_hash)) {
      const totpOk =
        !row.totp_enabled || verifyTotpCode(decryptTotpSecret(row.totp_secret_enc), inlineTotp);
      if (totpOk) {
        const now = nowIso();
        if (req.sessionTokenHash) {
          withDbRetry(() => {
            db.prepare('UPDATE user_sessions SET reauthenticated_at = ? WHERE token_hash = ?').run(
              now,
              req.sessionTokenHash!
            );
          });
        }
        req.sessionReauthenticatedAt = now;
        logSecurityAudit({
          eventType: 'auth.reauth.success',
          actorUserId: user.id,
          actorUsername: user.username,
          ipAddress: getClientIp(req),
          userAgent: getClientUserAgent(req),
          status: 'success',
          detail: { method: 'inline_step_up', path: req.originalUrl || req.path },
        });
        return true;
      }
    }
    logSecurityAudit({
      eventType: 'auth.reauth.failed',
      actorUserId: user.id,
      actorUsername: user.username,
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'failure',
      detail: { method: 'inline_step_up', path: req.originalUrl || req.path },
    });
  }

  logSecurityAudit({
    eventType: 'permission.denied',
    actorUserId: user.id,
    actorUsername: user.username,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'denied',
    detail: { reason: 'reauth_required', method: req.method, path: req.originalUrl || req.path },
  });
  res.status(403).json({
    error: '该敏感管理操作需要重新验证管理员身份，请先输入密码完成二次验证',
    code: 'REAUTH_REQUIRED',
    reauthRequired: true,
    totpRequired: Boolean(user.totpEnabled),
  });
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const requireAdminStepUp: RequestHandler<any> = (req: Request, res: Response, next: NextFunction): void => {
  if (!verifyAdminStepUp(req, res)) return;
  next();
};
