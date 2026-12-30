import crypto from 'node:crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { Router } from 'express';
import { db, uid, nowIso, withDbRetry } from '../db.ts';
import { hashPassword, verifyPassword } from '../services/password.ts';
import { runWithAiContext } from '../services/aiMetering.ts';
import { HttpError } from '../services/permissions.ts';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: 'admin' | 'student';
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      sessionToken?: string;
    }
  }
}

const COOKIE_NAME = 'examcraft_session';
const SESSION_TTL_DAYS = 30;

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

function extractToken(req: Request): string {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[COOKIE_NAME]) return cookies[COOKIE_NAME];
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return String(req.headers['x-session-token'] || '').trim();
}

export function resolveSessionUser(req: Request): { user: AuthUser; token: string } | null {
  const token = extractToken(req);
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

export function getReqUserId(req: Request): string {
  if (!req.user?.id) {
    throw new HttpError(401, '未登录或会话已失效', 'AUTH_REQUIRED');
  }
  return req.user.id;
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

const router = Router();

router.get('/status', (req, res) => {
  const resolved = resolveSessionUser(req);
  res.json({
    authEnabled: true,
    multiUser: true,
    authenticated: Boolean(resolved),
    user: resolved?.user || null,
  });
});

router.post('/login', (req, res) => {
  const { username = '', password = '' } = (req.body || {}) as { username?: string; password?: string };
  const cleanUser = username.trim();
  const cleanPwd = password.trim();

  if (!cleanUser || !cleanPwd) {
    res.status(400).json({ error: '请输入用户名和密码' });
    return;
  }

  const row = db
    .prepare('SELECT id, username, display_name, password_hash, role, is_active FROM users WHERE lower(username) = lower(?)')
    .get(cleanUser) as
    | {
        id: string;
        username: string;
        display_name: string;
        password_hash: string;
        role: 'admin' | 'student';
        is_active: number;
      }
    | undefined;

  if (!row || !verifyPassword(cleanPwd, row.password_hash)) {
    res.status(401).json({ error: '用户名或密码错误' });
    return;
  }

  if (!row.is_active) {
    res.status(403).json({ error: '该账号已被管理员停用，请联系管理员' });
    return;
  }

  const token = crypto.randomBytes(32).toString('hex');
  const now = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 86400000).toISOString();
  const deviceInfo = String(req.headers['user-agent'] || '').slice(0, 180);

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO user_sessions (token, user_id, device_info, created_at, expires_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(token, row.id, deviceInfo, now, expiresAt, now);

    db.prepare('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?').run(now, now, row.id);
  });

  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_DAYS * 86400}`
  );

  res.json({
    ok: true,
    authEnabled: true,
    token,
    user: {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
    },
  });
});

router.post('/logout', (req, res) => {
  const token = extractToken(req);
  if (token) {
    withDbRetry(() => {
      db.prepare('DELETE FROM user_sessions WHERE token = ?').run(token);
    });
  }
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
});

router.post('/change-password', authMiddleware, (req, res) => {
  const userId = getReqUserId(req);
  const { oldPassword = '', newPassword = '' } = (req.body || {}) as { oldPassword?: string; newPassword?: string };
  if (newPassword.trim().length < 6) {
    res.status(400).json({ error: '新密码长度至少 6 位' });
    return;
  }
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId) as { password_hash: string } | undefined;
  if (!row || !verifyPassword(oldPassword.trim(), row.password_hash)) {
    res.status(400).json({ error: '原密码不正确' });
    return;
  }
  withDbRetry(() => {
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
      hashPassword(newPassword.trim()),
      nowIso(),
      userId
    );
  });
  res.json({ ok: true });
});

// ===== ADMIN-ONLY USER MANAGEMENT =====

router.get('/users', authMiddleware, requireAdmin, (_req, res) => {
  const rows = db
    .prepare(`
      SELECT u.id, u.username, u.display_name, u.role, u.is_active, u.created_at, u.last_login_at,
             (SELECT COUNT(*) FROM question_attempts qa WHERE qa.user_id = u.id AND qa.grading_status != 'pending_grade') AS attempt_count,
             (SELECT COUNT(*) FROM exams e WHERE e.user_id = u.id AND e.mode = 'mock_exam') AS mock_exam_count,
             (SELECT COUNT(*) FROM mistake_records mr WHERE mr.user_id = u.id AND mr.status != 'graduated') AS active_mistake_count,
             (SELECT COALESCE(SUM(duration_seconds), 0) FROM user_study_sessions uss WHERE uss.user_id = u.id) AS total_study_seconds,
             (SELECT COUNT(*) FROM user_sessions us WHERE us.user_id = u.id AND us.expires_at > ?) AS active_sessions
      FROM users u
      ORDER BY CASE u.role WHEN 'admin' THEN 1 ELSE 2 END, u.created_at ASC
    `)
    .all(nowIso()) as Array<Record<string, unknown>>;

  res.json(
    rows.map((r) => ({
      id: String(r.id),
      username: String(r.username),
      displayName: String(r.display_name),
      role: String(r.role) as 'admin' | 'student',
      isActive: Boolean(r.is_active),
      createdAt: String(r.created_at),
      lastLoginAt: String(r.last_login_at || ''),
      stats: {
        attemptCount: Number(r.attempt_count || 0),
        mockExamCount: Number(r.mock_exam_count || 0),
        activeMistakeCount: Number(r.active_mistake_count || 0),
        totalStudyMinutes: Math.round(Number(r.total_study_seconds || 0) / 60),
        activeSessions: Number(r.active_sessions || 0),
      },
    }))
  );
});

router.post('/users', authMiddleware, requireAdmin, (req, res) => {
  const { username = '', displayName = '', password = '', role = 'student' } = (req.body || {}) as {
    username?: string;
    displayName?: string;
    password?: string;
    role?: 'admin' | 'student';
  };
  const cleanUser = username.trim();
  const cleanName = displayName.trim() || cleanUser;
  const cleanPwd = password.trim();
  const safeRole: 'admin' | 'student' = role === 'admin' ? 'admin' : 'student';

  if (!/^[a-zA-Z0-9_\-\u4e00-\u9fa5]{2,32}$/.test(cleanUser)) {
    res.status(400).json({ error: '用户名需为 2～32 位字母、数字、下划线或中文' });
    return;
  }
  if (cleanPwd.length < 6) {
    res.status(400).json({ error: '初始密码长度至少 6 位' });
    return;
  }

  const exists = db.prepare('SELECT id FROM users WHERE lower(username) = lower(?)').get(cleanUser);
  if (exists) {
    res.status(409).json({ error: `用户名 "${cleanUser}" 已存在` });
    return;
  }

  const id = uid();
  const now = nowIso();
  withDbRetry(() => {
    db.prepare(`
      INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at, last_login_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, '')
    `).run(id, cleanUser, cleanName, hashPassword(cleanPwd), safeRole, now, now);
  });

  res.status(201).json({
    id,
    username: cleanUser,
    displayName: cleanName,
    role: safeRole,
    isActive: true,
    createdAt: now,
  });
});

router.put('/users/:id/reset-password', authMiddleware, requireAdmin, (req, res) => {
  const { newPassword = '', revokeSessions = false } = (req.body || {}) as {
    newPassword?: string;
    revokeSessions?: boolean;
  };
  if (newPassword.trim().length < 6) {
    res.status(400).json({ error: '新密码长度至少 6 位' });
    return;
  }
  const existing = db.prepare('SELECT id FROM users WHERE id = ?').get(req.params.id);
  if (!existing) {
    res.status(404).json({ error: '账号不存在' });
    return;
  }

  withDbRetry(() => {
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
      hashPassword(newPassword.trim()),
      nowIso(),
      req.params.id
    );
    if (revokeSessions) {
      db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(req.params.id);
    }
  });
  res.json({ ok: true });
});

router.patch('/users/:id', authMiddleware, requireAdmin, (req, res) => {
  const existing = db
    .prepare('SELECT id, role, is_active, display_name FROM users WHERE id = ?')
    .get(req.params.id) as { id: string; role: string; is_active: number; display_name: string } | undefined;
  if (!existing) {
    res.status(404).json({ error: '账号不存在' });
    return;
  }

  const { displayName, role, isActive } = (req.body || {}) as {
    displayName?: string;
    role?: 'admin' | 'student';
    isActive?: boolean;
  };

  const nextRole = role === 'admin' || role === 'student' ? role : existing.role;
  const nextActive = typeof isActive === 'boolean' ? (isActive ? 1 : 0) : existing.is_active;

  // Prevent locking out the last active admin
  if (existing.role === 'admin' && (nextRole !== 'admin' || nextActive === 0)) {
    const activeAdmins = (
      db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND is_active = 1 AND id != ?").get(existing.id) as {
        c: number;
      }
    ).c;
    if (activeAdmins === 0) {
      res.status(400).json({ error: '不能降级或停用最后一个活跃管理员账号' });
      return;
    }
  }

  withDbRetry(() => {
    db.prepare('UPDATE users SET display_name = ?, role = ?, is_active = ?, updated_at = ? WHERE id = ?').run(
      displayName?.trim() || existing.display_name,
      nextRole,
      nextActive,
      nowIso(),
      existing.id
    );
    if (nextActive === 0) {
      db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(existing.id);
    }
  });
  res.json({ ok: true });
});

router.delete('/users/:id', authMiddleware, requireAdmin, (req, res) => {
  if (req.params.id === req.user?.id) {
    res.status(400).json({ error: '不能删除当前正在登录的管理员账号' });
    return;
  }
  withDbRetry(() => {
    db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  });
  res.json({ ok: true });
});

router.get('/admin/ownership-audit', authMiddleware, requireAdmin, (_req, res) => {
  const tables = ['exams', 'question_attempts', 'mistake_records', 'flashcards', 'study_plans'];
  const summary: Record<string, { total: number; verified: number; pendingConfirm: number }> = {};
  for (const tbl of tables) {
    const row = db
      .prepare(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN ownership_status = 'verified' THEN 1 ELSE 0 END) AS verified,
               SUM(CASE WHEN ownership_status != 'verified' THEN 1 ELSE 0 END) AS pending_confirm
        FROM ${tbl}
      `)
      .get() as { total: number; verified: number; pending_confirm: number };
    summary[tbl] = {
      total: Number(row?.total || 0),
      verified: Number(row?.verified || 0),
      pendingConfirm: Number(row?.pending_confirm || 0),
    };
  }
  const unassignedAiLogs = (
    db.prepare('SELECT COUNT(*) AS c FROM ai_usage_logs WHERE user_id IS NULL').get() as { c: number }
  ).c;
  res.json({ tables: summary, unassignedAiLogs });
});

export default router;
