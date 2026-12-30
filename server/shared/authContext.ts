import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { AuthUser, UserContext } from '../../shared/contracts/index.ts';
import { db } from '../db.ts';
import { runWithAiContext } from '../services/aiMetering.ts';
import { HttpError } from '../services/permissions.ts';

export type { AuthUser, UserContext };

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      sessionToken?: string;
    }
  }
}

export const SESSION_COOKIE_NAME = 'examcraft_session';
export const SESSION_TTL_DAYS = 30;

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

export function extractSessionToken(req: Request): string {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE_NAME]) return cookies[SESSION_COOKIE_NAME];
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return String(req.headers['x-session-token'] || '').trim();
}

export function resolveSessionUser(req: Request): { user: AuthUser; token: string } | null {
  const token = extractSessionToken(req);
  if (!token || token.length < 16) return null;

  const row = db
    .prepare(`
      SELECT s.token, s.expires_at, u.id, u.username, u.display_name, u.role, u.is_active
      FROM user_sessions s
      JOIN users u ON s.user_id = u.id
      WHERE s.token = ?
    `)
    .get(token) as
    | {
        token: string;
        expires_at: string;
        id: string;
        username: string;
        display_name: string;
        role: 'admin' | 'student';
        is_active: number;
      }
    | undefined;

  if (!row || !row.is_active) return null;
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare('DELETE FROM user_sessions WHERE token = ?').run(token);
    return null;
  }

  return {
    token: row.token,
    user: {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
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
    res.status(401).json({ error: '请先使用个人账号登录', authRequired: true });
    return;
  }
  req.user = resolved.user;
  req.sessionToken = resolved.token;
  runWithAiContext({ userId: resolved.user.id, role: resolved.user.role }, () => {
    next();
  });
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const requireAdmin: RequestHandler<any> = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    res.status(401).json({ error: '请先登录', authRequired: true });
    return;
  }
  if (req.user.role !== 'admin') {
    res.status(403).json({ error: '仅管理员可执行此操作（普通用户不可修改公共资料或系统配置）' });
    return;
  }
  next();
};
