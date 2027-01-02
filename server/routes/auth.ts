import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { Router } from 'express';
import multer from 'multer';
import { db, MEDIA_DIR, uid, nowIso, withDbRetry } from '../db.ts';
import { COMMENT_LIMITS } from '../../shared/contracts/index.ts';
import { decodeImageDataUrl, validateAndSanitizeImageBuffer } from '../services/imageSanitizer.ts';
import { hashPassword, verifyPassword } from '../services/password.ts';
import {
  extractSessionToken as extractToken,
  resolveSessionUser,
  getReqUserId,
  authMiddleware,
  requireAdmin,
  requireAdminStepUp,
  verifyAdminStepUp,
  hashSessionToken,
  getRoleSessionPolicy,
  getReauthWindowMs,
  isSecureRequest,
  buildSessionCookieHeader,
  buildClearSessionCookieHeader,
  type AuthUser,
} from '../shared/authContext.ts';
import {
  getClientIp,
  getClientUserAgent,
  listSecurityAuditLogs,
  logSecurityAudit,
} from '../services/securityAudit.ts';
import {
  buildOtpAuthUri,
  consumeRecoveryCode,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  verifyTotpCode,
} from '../services/totp.ts';
import {
  checkLoginRateLimit,
  clearLoginFailures,
  recordLoginFailure,
} from '../services/loginRateLimiter.ts';

export { resolveSessionUser, getReqUserId, authMiddleware, requireAdmin, type AuthUser };

const router = Router();

const AVATARS_DIR = path.join(MEDIA_DIR, 'avatars');
fs.mkdirSync(AVATARS_DIR, { recursive: true });

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: COMMENT_LIMITS.maxAvatarBytes },
});

const RESERVED_ADMIN_NICKNAME_RE =
  /^(超级管理员|系统管理员|官方管理员|管理员|系统官方|官方客服|admin|administrator|superadmin|system|root|official)$/i;

function validateNickname(raw: string, role: 'admin' | 'student'): string {
  const cleaned = String(raw || '').trim();
  if (!cleaned) {
    throw new Error('昵称不能为空');
  }
  if (/[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e]/.test(cleaned)) {
    throw new Error('昵称包含非法控制字符');
  }
  const len = Array.from(cleaned).length;
  if (len < 2 || len > 24) {
    throw new Error('昵称长度需在 2 至 24 个字符之间');
  }
  if (role !== 'admin' && (RESERVED_ADMIN_NICKNAME_RE.test(cleaned) || /官方管理员|超级管理员|系统管理员/.test(cleaned))) {
    throw new Error('普通用户昵称不可使用官方管理员标识');
  }
  return cleaned;
}

function removeAvatarFileSafe(avatarUrl: string | null | undefined): void {
  if (!avatarUrl || !avatarUrl.startsWith('/api/auth/avatars/')) return;
  const fileName = path.basename(avatarUrl.split('?')[0]);
  if (!/^[a-zA-Z0-9_-]+\.(jpg|png|webp)$/.test(fileName)) return;
  const fullPath = path.join(AVATARS_DIR, fileName);
  try {
    if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
  } catch {
    // non-fatal cleanup
  }
}

// Temporary in-memory pending TOTP setup secrets (userId -> { secret, expiresAt })
const pendingTotpSetups = new Map<string, { secret: string; expiresAt: number }>();

function issueNewSession(
  req: Request,
  res: Response,
  user: { id: string; role: 'admin' | 'student' }
): { rawToken: string; sessionId: string; expiresAt: string; idleExpiresAt: string } {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(rawToken);
  const sessionId = crypto.randomBytes(10).toString('hex');
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const policy = getRoleSessionPolicy(user.role);
  const expiresAt = new Date(nowMs + policy.absoluteMs).toISOString();
  const idleExpiresAt = new Date(nowMs + Math.min(policy.idleMs, policy.absoluteMs)).toISOString();
  const deviceInfo = getClientUserAgent(req);
  const ipAddress = getClientIp(req);

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO user_sessions
        (token, session_id, token_hash, user_id, device_info, ip_address, created_at, expires_at, last_seen_at, idle_expires_at, reauthenticated_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(`h:${tokenHash}`, sessionId, tokenHash, user.id, deviceInfo, ipAddress, now, expiresAt, now, idleExpiresAt, now);
  });

  res.setHeader(
    'Set-Cookie',
    buildSessionCookieHeader(rawToken, Math.ceil(policy.absoluteMs / 1000), isSecureRequest(req))
  );

  return { rawToken, sessionId, expiresAt, idleExpiresAt };
}

router.get('/status', (req, res) => {
  const resolved = resolveSessionUser(req);
  if (!resolved) {
    res.json({
      authEnabled: true,
      multiUser: true,
      authenticated: false,
      user: null,
    });
    return;
  }

  const reauthMs = resolved.reauthenticatedAt ? new Date(resolved.reauthenticatedAt).getTime() : 0;
  const reauthRequired =
    resolved.user.role === 'admin' && (!Number.isFinite(reauthMs) || Date.now() - reauthMs > getReauthWindowMs());

  res.json({
    authEnabled: true,
    multiUser: true,
    authenticated: true,
    user: resolved.user,
    session: {
      sessionId: resolved.sessionId,
      expiresAt: resolved.expiresAt,
      idleExpiresAt: resolved.idleExpiresAt,
      reauthRequired,
    },
  });
});

router.post('/login', (req, res) => {
  const { username = '', password = '', totpCode = '', recoveryCode = '' } = (req.body || {}) as {
    username?: string;
    password?: string;
    totpCode?: string;
    recoveryCode?: string;
  };
  const cleanUser = username.trim();
  const cleanPwd = password.trim();
  const ipAddress = getClientIp(req);
  const userAgent = getClientUserAgent(req);

  if (!cleanUser || !cleanPwd) {
    res.status(400).json({ error: '请输入用户名和密码' });
    return;
  }

  const limitCheck = checkLoginRateLimit(ipAddress, cleanUser);
  if (!limitCheck.allowed) {
    logSecurityAudit({
      eventType: 'auth.login.rate_limited',
      actorUsername: cleanUser,
      ipAddress,
      userAgent,
      status: 'denied',
      detail: { reason: limitCheck.reason, retryAfterSeconds: limitCheck.retryAfterSeconds },
    });
    res.setHeader('Retry-After', String(limitCheck.retryAfterSeconds));
    res.status(429).json({
      error: `登录尝试过于频繁，请 ${limitCheck.retryAfterSeconds} 秒后再试`,
      code: 'RATE_LIMITED',
      retryAfterSeconds: limitCheck.retryAfterSeconds,
    });
    return;
  }

  const row = db
    .prepare(`
      SELECT id, username, display_name, password_hash, role, is_active,
             COALESCE(school, '') AS school, COALESCE(major, '') AS major,
             avatar_url, avatar_updated_at, comment_muted_until,
             COALESCE(totp_enabled, 0) AS totp_enabled,
             COALESCE(totp_secret_enc, '') AS totp_secret_enc,
             COALESCE(totp_recovery_hashes_json, '[]') AS totp_recovery_hashes_json
      FROM users
      WHERE lower(username) = lower(?)
    `)
    .get(cleanUser) as
    | {
        id: string;
        username: string;
        display_name: string;
        password_hash: string;
        role: 'admin' | 'student';
        is_active: number;
        school: string;
        major: string;
        totp_enabled: number;
        totp_secret_enc: string;
        totp_recovery_hashes_json: string;
      }
    | undefined;

  if (!row || !verifyPassword(cleanPwd, row.password_hash)) {
    const fail = recordLoginFailure(ipAddress, cleanUser);
    logSecurityAudit({
      eventType: 'auth.login.failed',
      actorUserId: row?.id || null,
      actorUsername: cleanUser,
      ipAddress,
      userAgent,
      status: 'failure',
      detail: { reason: 'invalid_credentials', consecutiveFailures: fail.failures },
    });
    res.status(401).json({ error: '用户名或密码错误' });
    return;
  }

  if (!row.is_active) {
    logSecurityAudit({
      eventType: 'auth.login.failed',
      actorUserId: row.id,
      actorUsername: row.username,
      ipAddress,
      userAgent,
      status: 'denied',
      detail: { reason: 'account_inactive' },
    });
    res.status(403).json({ error: '该账号已被管理员停用，请联系管理员' });
    return;
  }

  // Admin 2FA (TOTP or single-use recovery code) enforcement when enabled
  let usedRecoveryCode = false;
  let remainingRecoveryCodes: number | undefined;
  if (row.role === 'admin' && row.totp_enabled) {
    const cleanTotp = String(totpCode || '').trim();
    const cleanRecovery = String(recoveryCode || '').trim();
    if (!cleanTotp && !cleanRecovery) {
      res.status(401).json({
        error: '管理员账号已启用双因素认证，请输入 6 位动态验证码或一次性恢复码',
        code: 'TOTP_REQUIRED',
        totpRequired: true,
      });
      return;
    }

    let verified2fa = false;
    if (cleanTotp) {
      const secret = decryptTotpSecret(row.totp_secret_enc);
      verified2fa = verifyTotpCode(secret, cleanTotp);
    }
    if (!verified2fa && cleanRecovery) {
      const consumed = consumeRecoveryCode(cleanRecovery, row.totp_recovery_hashes_json);
      if (consumed.valid) {
        verified2fa = true;
        usedRecoveryCode = true;
        remainingRecoveryCodes = consumed.remainingCount;
        withDbRetry(() => {
          db.prepare('UPDATE users SET totp_recovery_hashes_json = ?, updated_at = ? WHERE id = ?').run(
            consumed.remainingHashesJson,
            nowIso(),
            row.id
          );
        });
      }
    }

    if (!verified2fa) {
      const fail = recordLoginFailure(ipAddress, cleanUser);
      logSecurityAudit({
        eventType: 'auth.login.failed',
        actorUserId: row.id,
        actorUsername: row.username,
        ipAddress,
        userAgent,
        status: 'failure',
        detail: { reason: 'invalid_totp', consecutiveFailures: fail.failures },
      });
      res.status(401).json({
        error: '动态验证码或恢复码不正确，请检查设备时间后重试',
        code: 'INVALID_TOTP',
        totpRequired: true,
      });
      return;
    }
  }

  // Detect whether this is a new device/IP login for notification & audit
  const seenDevice = db
    .prepare(`
      SELECT 1 FROM security_audit_logs
      WHERE event_type = 'auth.login.success' AND actor_user_id = ? AND user_agent = ? AND ip_address = ?
      LIMIT 1
    `)
    .get(row.id, userAgent, ipAddress);
  const hadPriorLogins = db
    .prepare(`
      SELECT 1 FROM security_audit_logs
      WHERE event_type = 'auth.login.success' AND actor_user_id = ?
      LIMIT 1
    `)
    .get(row.id);
  const newDeviceLogin = Boolean(hadPriorLogins && !seenDevice);

  clearLoginFailures(ipAddress, cleanUser);
  const issued = issueNewSession(req, res, { id: row.id, role: row.role });
  const now = nowIso();
  withDbRetry(() => {
    db.prepare('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?').run(now, now, row.id);
  });

  if (usedRecoveryCode) {
    logSecurityAudit({
      eventType: 'auth.totp.recovery_used',
      actorUserId: row.id,
      actorUsername: row.username,
      ipAddress,
      userAgent,
      status: 'success',
      detail: { remainingRecoveryCodes },
    });
  }

  logSecurityAudit({
    eventType: 'auth.login.success',
    actorUserId: row.id,
    actorUsername: row.username,
    ipAddress,
    userAgent,
    status: 'success',
    detail: {
      role: row.role,
      sessionId: issued.sessionId,
      newDeviceLogin,
      used2fa: Boolean(row.role === 'admin' && row.totp_enabled),
    },
  });

  const payload: Record<string, unknown> = {
    ok: true,
    authEnabled: true,
    newDeviceLogin,
    session: {
      sessionId: issued.sessionId,
      expiresAt: issued.expiresAt,
      idleExpiresAt: issued.idleExpiresAt,
    },
    user: {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      school: row.school || '',
      major: row.major || '',
      avatarUrl: (row as any).avatar_url || null,
      avatarUpdatedAt: (row as any).avatar_updated_at || null,
      commentMutedUntil: (row as any).comment_muted_until || null,
      totpEnabled: Boolean(row.totp_enabled),
    },
  };

  // Production browser sessions are strictly HttpOnly Cookie-only; never expose raw token in production JSON body.
  if (process.env.NODE_ENV !== 'production' || process.env.ALLOW_BEARER_TOKEN_RESPONSE === '1') {
    payload.token = issued.rawToken;
  }

  res.json(payload);
});

router.post('/logout', (req, res) => {
  const rawToken = extractToken(req);
  const ipAddress = getClientIp(req);
  const userAgent = getClientUserAgent(req);

  if (rawToken) {
    const tokenHash = hashSessionToken(rawToken);
    const existing = db
      .prepare('SELECT s.session_id, s.user_id, u.username FROM user_sessions s LEFT JOIN users u ON s.user_id = u.id WHERE s.token_hash = ? OR s.token = ?')
      .get(tokenHash, rawToken) as { session_id: string; user_id: string; username: string | null } | undefined;

    withDbRetry(() => {
      db.prepare('DELETE FROM user_sessions WHERE token_hash = ? OR token = ?').run(tokenHash, rawToken);
    });

    if (existing) {
      logSecurityAudit({
        eventType: 'auth.logout',
        actorUserId: existing.user_id,
        actorUsername: existing.username || '',
        ipAddress,
        userAgent,
        status: 'success',
        detail: { sessionId: existing.session_id },
      });
    }
  }
  res.setHeader('Set-Cookie', buildClearSessionCookieHeader(isSecureRequest(req)));
  res.json({ ok: true });
});

router.post('/logout-all', authMiddleware, (req, res) => {
  const user = req.user!;
  const result = withDbRetry(() => db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(user.id));
  logSecurityAudit({
    eventType: 'auth.session.revoked',
    actorUserId: user.id,
    actorUsername: user.username,
    targetUserId: user.id,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { scope: 'logout_all_devices', revokedCount: Number(result.changes || 0) },
  });
  res.setHeader('Set-Cookie', buildClearSessionCookieHeader(isSecureRequest(req)));
  res.json({ ok: true, revokedCount: Number(result.changes || 0) });
});

router.get('/sessions', authMiddleware, (req, res) => {
  const user = req.user!;
  const now = nowIso();
  const rows = db
    .prepare(`
      SELECT session_id, user_id, device_info, ip_address, created_at, last_seen_at, expires_at, idle_expires_at, token_hash
      FROM user_sessions
      WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
      ORDER BY last_seen_at DESC
    `)
    .all(user.id, now) as Array<Record<string, unknown>>;

  res.json(
    rows.map((r) => ({
      sessionId: String(r.session_id || ''),
      userId: String(r.user_id),
      deviceInfo: String(r.device_info || '未知设备'),
      ipAddress: String(r.ip_address || ''),
      createdAt: String(r.created_at),
      lastSeenAt: String(r.last_seen_at),
      expiresAt: String(r.expires_at),
      idleExpiresAt: String(r.idle_expires_at || ''),
      isCurrent: Boolean(req.sessionTokenHash && String(r.token_hash) === req.sessionTokenHash),
    }))
  );
});

router.delete('/sessions/:sessionId', authMiddleware, (req, res) => {
  const user = req.user!;
  const sessionId = String(req.params.sessionId || '').trim();
  const target = db
    .prepare('SELECT session_id, token_hash FROM user_sessions WHERE session_id = ? AND user_id = ?')
    .get(sessionId, user.id) as { session_id: string; token_hash: string } | undefined;
  if (!target) {
    res.status(404).json({ error: '会话不存在或已失效' });
    return;
  }

  withDbRetry(() => {
    db.prepare('DELETE FROM user_sessions WHERE session_id = ? AND user_id = ?').run(sessionId, user.id);
  });

  const revokedCurrent = Boolean(req.sessionTokenHash && target.token_hash === req.sessionTokenHash);
  if (revokedCurrent) {
    res.setHeader('Set-Cookie', buildClearSessionCookieHeader(isSecureRequest(req)));
  }

  logSecurityAudit({
    eventType: 'auth.session.revoked',
    actorUserId: user.id,
    actorUsername: user.username,
    targetUserId: user.id,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { scope: 'single_session', sessionId, revokedCurrent },
  });

  res.json({ ok: true, revokedCurrent });
});

router.post('/reauth', authMiddleware, (req, res) => {
  const user = req.user!;
  const { password = '', totpCode = '' } = (req.body || {}) as { password?: string; totpCode?: string };
  const row = db
    .prepare('SELECT password_hash, totp_enabled, totp_secret_enc FROM users WHERE id = ?')
    .get(user.id) as { password_hash: string; totp_enabled: number; totp_secret_enc: string } | undefined;

  if (!row || !verifyPassword(password.trim(), row.password_hash)) {
    logSecurityAudit({
      eventType: 'auth.reauth.failed',
      actorUserId: user.id,
      actorUsername: user.username,
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'failure',
      detail: { reason: 'invalid_password' },
    });
    res.status(401).json({ error: '当前密码不正确' });
    return;
  }

  if (row.totp_enabled) {
    const ok = verifyTotpCode(decryptTotpSecret(row.totp_secret_enc), String(totpCode || '').trim());
    if (!ok) {
      logSecurityAudit({
        eventType: 'auth.reauth.failed',
        actorUserId: user.id,
        actorUsername: user.username,
        ipAddress: getClientIp(req),
        userAgent: getClientUserAgent(req),
        status: 'failure',
        detail: { reason: 'invalid_totp' },
      });
      res.status(401).json({ error: '动态验证码不正确', code: 'INVALID_TOTP', totpRequired: true });
      return;
    }
  }

  const now = nowIso();
  if (req.sessionTokenHash) {
    withDbRetry(() => {
      db.prepare('UPDATE user_sessions SET reauthenticated_at = ? WHERE token_hash = ?').run(now, req.sessionTokenHash!);
    });
  }

  logSecurityAudit({
    eventType: 'auth.reauth.success',
    actorUserId: user.id,
    actorUsername: user.username,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { sessionId: req.sessionId },
  });

  res.json({ ok: true, reauthenticatedAt: now });
});

// ===== ADMIN 2FA (TOTP + RECOVERY CODES) =====

router.post('/totp/setup', authMiddleware, requireAdmin, requireAdminStepUp, (req, res) => {
  const user = req.user!;
  const secret = generateTotpSecret();
  pendingTotpSetups.set(user.id, { secret, expiresAt: Date.now() + 10 * 60 * 1000 });
  const otpauthUri = buildOtpAuthUri(user.username, secret);
  res.json({ ok: true, secret, otpauthUri });
});

router.post('/totp/enable', authMiddleware, requireAdmin, requireAdminStepUp, (req, res) => {
  const user = req.user!;
  const { code = '', secret: explicitSecret = '' } = (req.body || {}) as { code?: string; secret?: string };
  const pending = pendingTotpSetups.get(user.id);
  const candidateSecret =
    explicitSecret.trim() || (pending && pending.expiresAt > Date.now() ? pending.secret : '');

  if (!candidateSecret) {
    res.status(400).json({ error: 'TOTP 配置已过期，请重新生成密钥' });
    return;
  }
  if (!verifyTotpCode(candidateSecret, String(code || '').trim())) {
    res.status(400).json({ error: '动态验证码校验失败，请确认验证器时间与输入无误' });
    return;
  }

  const recovery = generateRecoveryCodes(8);
  const encrypted = encryptTotpSecret(candidateSecret);
  withDbRetry(() => {
    db.prepare(`
      UPDATE users
      SET totp_secret_enc = ?, totp_enabled = 1, totp_recovery_hashes_json = ?, updated_at = ?
      WHERE id = ?
    `).run(encrypted, JSON.stringify(recovery.hashes), nowIso(), user.id);
  });
  pendingTotpSetups.delete(user.id);

  logSecurityAudit({
    eventType: 'auth.totp.enabled',
    actorUserId: user.id,
    actorUsername: user.username,
    targetUserId: user.id,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { recoveryCodesIssued: recovery.plainCodes.length },
  });

  res.json({
    ok: true,
    totpEnabled: true,
    recoveryCodes: recovery.plainCodes,
  });
});

router.post('/totp/disable', authMiddleware, requireAdmin, requireAdminStepUp, (req, res) => {
  const user = req.user!;
  withDbRetry(() => {
    db.prepare(`
      UPDATE users
      SET totp_secret_enc = '', totp_enabled = 0, totp_recovery_hashes_json = '[]', updated_at = ?
      WHERE id = ?
    `).run(nowIso(), user.id);
  });
  pendingTotpSetups.delete(user.id);

  logSecurityAudit({
    eventType: 'auth.totp.disabled',
    actorUserId: user.id,
    actorUsername: user.username,
    targetUserId: user.id,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: {},
  });

  res.json({ ok: true, totpEnabled: false });
});

router.post('/change-password', authMiddleware, (req, res) => {
  const user = req.user!;
  const userId = user.id;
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

  const now = nowIso();
  const revoked = withDbRetry(() => {
    db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ?, updated_at = ? WHERE id = ?').run(
      hashPassword(newPassword.trim()),
      now,
      now,
      userId
    );
    // Invalidate ALL previous sessions (including the current token) so leaked sessions stop working immediately!
    return db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(userId);
  });

  // Issue a brand-new session for this active request so the user's current browser stays logged in safely
  const issued = issueNewSession(req, res, { id: user.id, role: user.role });

  logSecurityAudit({
    eventType: 'auth.password.changed',
    actorUserId: user.id,
    actorUsername: user.username,
    targetUserId: user.id,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { revokedOldSessions: Number(revoked.changes || 0), newSessionId: issued.sessionId },
  });

  const payload: Record<string, unknown> = {
    ok: true,
    revokedSessions: Number(revoked.changes || 0),
    session: {
      sessionId: issued.sessionId,
      expiresAt: issued.expiresAt,
      idleExpiresAt: issued.idleExpiresAt,
    },
  };
  if (process.env.NODE_ENV !== 'production' || process.env.ALLOW_BEARER_TOKEN_RESPONSE === '1') {
    payload.token = issued.rawToken;
  }
  res.json(payload);
});

// ===== ADMIN-ONLY USER MANAGEMENT =====

router.get('/users', authMiddleware, requireAdmin, (_req, res) => {
  const rows = db
    .prepare(`
      SELECT u.id, u.username, u.display_name, u.role, u.is_active, u.created_at, u.last_login_at,
             COALESCE(u.school, '') AS school, COALESCE(u.major, '') AS major,
             u.avatar_url, u.avatar_updated_at, u.comment_muted_until,
             COALESCE(u.totp_enabled, 0) AS totp_enabled,
             (SELECT COUNT(*) FROM question_attempts qa WHERE qa.user_id = u.id AND qa.grading_status != 'pending_grade') AS attempt_count,
             (SELECT COUNT(*) FROM exams e WHERE e.user_id = u.id AND e.mode = 'mock_exam') AS mock_exam_count,
             (SELECT COUNT(*) FROM mistake_records mr WHERE mr.user_id = u.id AND mr.status != 'graduated') AS active_mistake_count,
             (SELECT COALESCE(SUM(duration_seconds), 0) FROM user_study_sessions uss WHERE uss.user_id = u.id) AS total_study_seconds,
             (SELECT COUNT(*) FROM user_sessions us WHERE us.user_id = u.id AND us.revoked_at IS NULL AND us.expires_at > ?) AS active_sessions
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
      school: String(r.school || ''),
      major: String(r.major || ''),
      avatarUrl: r.avatar_url ? String(r.avatar_url) : null,
      avatarUpdatedAt: r.avatar_updated_at ? String(r.avatar_updated_at) : null,
      commentMutedUntil: r.comment_muted_until ? String(r.comment_muted_until) : null,
      isActive: Boolean(r.is_active),
      totpEnabled: Boolean(r.totp_enabled),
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

router.patch('/profile', authMiddleware, (req, res) => {
  const user = req.user!;
  const userId = user.id;
  const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;

  // Strictly block privilege-escalation and immutable identity tampering via profile update
  const forbiddenKeys = [
    'id',
    'userId',
    'user_id',
    'username',
    'role',
    'isActive',
    'is_active',
    'isAdmin',
    'is_admin',
    'totpEnabled',
    'totp_enabled',
    'passwordHash',
    'password_hash',
    'commentMutedUntil',
    'comment_muted_until',
  ];
  const attemptedForbidden = forbiddenKeys.filter((k) => k in rawBody);
  if (attemptedForbidden.length > 0) {
    logSecurityAudit({
      eventType: 'permission.denied',
      actorUserId: user.id,
      actorUsername: user.username,
      targetUserId: user.id,
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'denied',
      detail: { reason: 'profile_privilege_tamper', attemptedFields: attemptedForbidden },
    });
    res.status(403).json({ error: '禁止通过个人资料接口修改登录账号、用户ID、角色或权限属性', code: 'ROLE_TAMPER_BLOCKED' });
    return;
  }

  const { displayName, school, major } = rawBody as {
    displayName?: string;
    school?: string;
    major?: string;
  };
  const existing = db
    .prepare(
      `SELECT id, username, display_name, role, school, major, avatar_url, avatar_updated_at, comment_muted_until,
              COALESCE(totp_enabled, 0) AS totp_enabled
       FROM users WHERE id = ?`
    )
    .get(userId) as
    | {
        id: string;
        username: string;
        display_name: string;
        role: 'admin' | 'student';
        school: string;
        major: string;
        avatar_url: string | null;
        avatar_updated_at: string | null;
        comment_muted_until: string | null;
        totp_enabled: number;
      }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: '账号不存在' });
    return;
  }

  let nextName = existing.display_name;
  if (displayName !== undefined) {
    try {
      nextName = validateNickname(String(displayName), existing.role);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message, code: 'INVALID_NICKNAME' });
      return;
    }
  }
  const nextSchool = school !== undefined ? String(school).trim().slice(0, 60) : String(existing.school || '');
  const nextMajor = major !== undefined ? String(major).trim().slice(0, 60) : String(existing.major || '');

  withDbRetry(() => {
    db.prepare('UPDATE users SET display_name = ?, school = ?, major = ?, updated_at = ? WHERE id = ?').run(
      nextName,
      nextSchool,
      nextMajor,
      nowIso(),
      userId
    );
  });

  if (nextName !== existing.display_name) {
    logSecurityAudit({
      eventType: 'auth.profile.updated',
      actorUserId: user.id,
      actorUsername: user.username,
      targetUserId: user.id,
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'success',
      detail: { previousDisplayName: existing.display_name, newDisplayName: nextName },
    });
  }

  res.json({
    ok: true,
    user: {
      id: existing.id,
      username: existing.username,
      displayName: nextName,
      role: existing.role,
      school: nextSchool,
      major: nextMajor,
      avatarUrl: existing.avatar_url || null,
      avatarUpdatedAt: existing.avatar_updated_at || null,
      commentMutedUntil: existing.comment_muted_until || null,
      totpEnabled: Boolean(existing.totp_enabled),
    },
  });
});

// Upload / replace user avatar (validates magic bytes, strips EXIF, stores on disk, cleans up old avatar)
router.post('/profile/avatar', authMiddleware, avatarUpload.single('file'), (req, res, next) => {
  try {
    const user = req.user!;
    let rawBuf: Buffer;
    if (req.file?.buffer) {
      rawBuf = req.file.buffer;
    } else if (typeof (req.body as { imageDataUrl?: unknown })?.imageDataUrl === 'string') {
      rawBuf = decodeImageDataUrl((req.body as { imageDataUrl: string }).imageDataUrl);
    } else {
      res.status(400).json({ error: '请选择要上传的头像图片' });
      return;
    }

    const sanitized = validateAndSanitizeImageBuffer(rawBuf, COMMENT_LIMITS.maxAvatarBytes);
    const prevRow = db
      .prepare('SELECT id, username, display_name, role, school, major, avatar_url, comment_muted_until, COALESCE(totp_enabled, 0) AS totp_enabled FROM users WHERE id = ?')
      .get(user.id) as
      | {
          id: string;
          username: string;
          display_name: string;
          role: 'admin' | 'student';
          school: string;
          major: string;
          avatar_url: string | null;
          comment_muted_until: string | null;
          totp_enabled: number;
        }
      | undefined;
    if (!prevRow) {
      res.status(404).json({ error: '账号不存在' });
      return;
    }

    const fileName = `av_${user.id.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)}_${crypto.randomBytes(6).toString('hex')}.${sanitized.ext}`;
    fs.mkdirSync(AVATARS_DIR, { recursive: true });
    fs.writeFileSync(path.join(AVATARS_DIR, fileName), sanitized.buffer);

    const now = nowIso();
    const avatarUrl = `/api/auth/avatars/${fileName}`;
    withDbRetry(() => {
      db.prepare('UPDATE users SET avatar_url = ?, avatar_updated_at = ?, updated_at = ? WHERE id = ?').run(
        avatarUrl,
        now,
        now,
        user.id
      );
    });

    // Clean up orphaned previous avatar file safely
    if (prevRow.avatar_url && prevRow.avatar_url !== avatarUrl) {
      removeAvatarFileSafe(prevRow.avatar_url);
    }

    res.json({
      ok: true,
      user: {
        id: prevRow.id,
        username: prevRow.username,
        displayName: prevRow.display_name,
        role: prevRow.role,
        school: prevRow.school || '',
        major: prevRow.major || '',
        avatarUrl,
        avatarUpdatedAt: now,
        commentMutedUntil: prevRow.comment_muted_until || null,
        totpEnabled: Boolean(prevRow.totp_enabled),
      },
    });
  } catch (err) {
    next(err);
  }
});

// Restore default avatar (clears avatar_url & deletes old stored file)
router.delete('/profile/avatar', authMiddleware, (req, res) => {
  const user = req.user!;
  const prevRow = db
    .prepare('SELECT id, username, display_name, role, school, major, avatar_url, comment_muted_until, COALESCE(totp_enabled, 0) AS totp_enabled FROM users WHERE id = ?')
    .get(user.id) as
    | {
        id: string;
        username: string;
        display_name: string;
        role: 'admin' | 'student';
        school: string;
        major: string;
        avatar_url: string | null;
        comment_muted_until: string | null;
        totp_enabled: number;
      }
    | undefined;
  if (!prevRow) {
    res.status(404).json({ error: '账号不存在' });
    return;
  }

  const now = nowIso();
  withDbRetry(() => {
    db.prepare('UPDATE users SET avatar_url = NULL, avatar_updated_at = ?, updated_at = ? WHERE id = ?').run(
      now,
      now,
      user.id
    );
  });
  removeAvatarFileSafe(prevRow.avatar_url);

  res.json({
    ok: true,
    user: {
      id: prevRow.id,
      username: prevRow.username,
      displayName: prevRow.display_name,
      role: prevRow.role,
      school: prevRow.school || '',
      major: prevRow.major || '',
      avatarUrl: null,
      avatarUpdatedAt: now,
      commentMutedUntil: prevRow.comment_muted_until || null,
      totpEnabled: Boolean(prevRow.totp_enabled),
    },
  });
});

// Serve uploaded user avatars (authenticated users only; immutable unique filename -> safe browser caching)
router.get('/avatars/:fileName', authMiddleware, (req, res) => {
  const fileName = path.basename(String(req.params.fileName || ''));
  if (!/^[a-zA-Z0-9_-]+\.(jpg|png|webp)$/.test(fileName)) {
    res.status(400).json({ error: '无效的头像文件名' });
    return;
  }
  const fullPath = path.join(AVATARS_DIR, fileName);
  if (!fs.existsSync(fullPath)) {
    res.status(404).json({ error: '头像资源不存在' });
    return;
  }
  const ext = path.extname(fileName).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(fullPath);
});

router.post('/users', authMiddleware, requireAdmin, (req, res) => {
  const admin = req.user!;
  const { username = '', displayName = '', password = '', role = 'student', school = '', major = '' } = (req.body || {}) as {
    username?: string;
    displayName?: string;
    password?: string;
    role?: 'admin' | 'student';
    school?: string;
    major?: string;
  };
  const cleanUser = username.trim();
  const cleanName = displayName.trim() || cleanUser;
  const cleanPwd = password.trim();
  const cleanSchool = school.trim();
  const cleanMajor = major.trim();
  const safeRole: 'admin' | 'student' = role === 'admin' ? 'admin' : 'student';

  if (safeRole === 'admin' && !verifyAdminStepUp(req, res)) {
    return;
  }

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
      INSERT INTO users (id, username, display_name, password_hash, role, school, major, is_active, created_at, updated_at, last_login_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, '')
    `).run(id, cleanUser, cleanName, hashPassword(cleanPwd), safeRole, cleanSchool, cleanMajor, now, now);
  });

  logSecurityAudit({
    eventType: 'auth.user.created',
    actorUserId: admin.id,
    actorUsername: admin.username,
    targetUserId: id,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { username: cleanUser, role: safeRole },
  });

  res.status(201).json({
    id,
    username: cleanUser,
    displayName: cleanName,
    role: safeRole,
    school: cleanSchool,
    major: cleanMajor,
    isActive: true,
    createdAt: now,
  });
});

router.put('/users/:id/reset-password', authMiddleware, requireAdmin, requireAdminStepUp, (req, res) => {
  const admin = req.user!;
  const { newPassword = '' } = (req.body || {}) as {
    newPassword?: string;
    revokeSessions?: boolean;
  };
  if (newPassword.trim().length < 6) {
    res.status(400).json({ error: '新密码长度至少 6 位' });
    return;
  }
  const existing = db.prepare('SELECT id, username FROM users WHERE id = ?').get(req.params.id) as
    | { id: string; username: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: '账号不存在' });
    return;
  }

  const now = nowIso();
  const revoked = withDbRetry(() => {
    db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ?, updated_at = ? WHERE id = ?').run(
      hashPassword(newPassword.trim()),
      now,
      now,
      req.params.id
    );
    // Always revoke all existing sessions on admin password reset!
    return db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(req.params.id);
  });

  logSecurityAudit({
    eventType: 'auth.password.reset',
    actorUserId: admin.id,
    actorUsername: admin.username,
    targetUserId: existing.id,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { targetUsername: existing.username, revokedSessions: Number(revoked.changes || 0) },
  });

  res.json({ ok: true, revokedSessions: Number(revoked.changes || 0) });
});

router.patch('/users/:id', authMiddleware, requireAdmin, (req, res) => {
  const admin = req.user!;
  const existing = db
    .prepare('SELECT id, username, role, is_active, display_name, school, major FROM users WHERE id = ?')
    .get(req.params.id) as
    | { id: string; username: string; role: string; is_active: number; display_name: string; school: string; major: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: '账号不存在' });
    return;
  }

  const { displayName, role, isActive, school, major } = (req.body || {}) as {
    displayName?: string;
    role?: 'admin' | 'student';
    isActive?: boolean;
    school?: string;
    major?: string;
  };

  const nextRole = role === 'admin' || role === 'student' ? role : existing.role;
  const nextActive = typeof isActive === 'boolean' ? (isActive ? 1 : 0) : existing.is_active;
  const roleChanged = nextRole !== existing.role;
  const activeChanged = nextActive !== existing.is_active;

  if ((roleChanged || activeChanged) && !verifyAdminStepUp(req, res)) {
    return;
  }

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

  let revokedCount = 0;
  withDbRetry(() => {
    db.prepare('UPDATE users SET display_name = ?, role = ?, is_active = ?, school = ?, major = ?, updated_at = ? WHERE id = ?').run(
      displayName?.trim() || existing.display_name,
      nextRole,
      nextActive,
      school !== undefined ? school.trim() : String(existing.school || ''),
      major !== undefined ? major.trim() : String(existing.major || ''),
      nowIso(),
      existing.id
    );
    // Immediately revoke all sessions on deactivation OR role change (e.g. admin demotion/promotion)
    if (nextActive === 0 || roleChanged) {
      const r = db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(existing.id);
      revokedCount = Number(r.changes || 0);
    }
  });

  if (roleChanged) {
    logSecurityAudit({
      eventType: 'auth.role.changed',
      actorUserId: admin.id,
      actorUsername: admin.username,
      targetUserId: existing.id,
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'success',
      detail: { targetUsername: existing.username, fromRole: existing.role, toRole: nextRole, revokedSessions: revokedCount },
    });
  } else if (activeChanged) {
    logSecurityAudit({
      eventType: 'auth.user.updated',
      actorUserId: admin.id,
      actorUsername: admin.username,
      targetUserId: existing.id,
      ipAddress: getClientIp(req),
      userAgent: getClientUserAgent(req),
      status: 'success',
      detail: { targetUsername: existing.username, isActive: Boolean(nextActive), revokedSessions: revokedCount },
    });
  }

  res.json({ ok: true, revokedSessions: revokedCount });
});

router.delete('/users/:id', authMiddleware, requireAdmin, requireAdminStepUp, (req, res) => {
  const admin = req.user!;
  if (req.params.id === admin.id) {
    res.status(400).json({ error: '不能删除当前正在登录的管理员账号' });
    return;
  }
  const existing = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(req.params.id) as
    | { id: string; username: string; role: string }
    | undefined;
  withDbRetry(() => {
    db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  });
  logSecurityAudit({
    eventType: 'auth.user.deleted',
    actorUserId: admin.id,
    actorUsername: admin.username,
    targetUserId: existing?.id || req.params.id,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { targetUsername: existing?.username || '', targetRole: existing?.role || '' },
  });
  res.json({ ok: true });
});

// ===== ADMIN SESSION MONITORING & SECURITY AUDIT LOGS =====

router.get('/admin/sessions', authMiddleware, requireAdmin, (req, res) => {
  const now = nowIso();
  const rows = db
    .prepare(`
      SELECT s.session_id, s.user_id, s.device_info, s.ip_address, s.created_at, s.last_seen_at,
             s.expires_at, s.idle_expires_at, s.token_hash,
             u.username, u.display_name, u.role
      FROM user_sessions s
      JOIN users u ON s.user_id = u.id
      WHERE s.revoked_at IS NULL AND s.expires_at > ?
      ORDER BY CASE u.role WHEN 'admin' THEN 1 ELSE 2 END, s.last_seen_at DESC
    `)
    .all(now) as Array<Record<string, unknown>>;

  res.json(
    rows.map((r) => ({
      sessionId: String(r.session_id || ''),
      userId: String(r.user_id),
      username: String(r.username),
      displayName: String(r.display_name),
      role: String(r.role) as 'admin' | 'student',
      deviceInfo: String(r.device_info || '未知设备'),
      ipAddress: String(r.ip_address || ''),
      createdAt: String(r.created_at),
      lastSeenAt: String(r.last_seen_at),
      expiresAt: String(r.expires_at),
      idleExpiresAt: String(r.idle_expires_at || ''),
      isCurrent: Boolean(req.sessionTokenHash && String(r.token_hash) === req.sessionTokenHash),
    }))
  );
});

router.delete('/admin/sessions/:sessionId', authMiddleware, requireAdmin, requireAdminStepUp, (req, res) => {
  const admin = req.user!;
  const sessionId = String(req.params.sessionId || '').trim();
  const target = db
    .prepare('SELECT session_id, user_id, token_hash FROM user_sessions WHERE session_id = ?')
    .get(sessionId) as { session_id: string; user_id: string; token_hash: string } | undefined;
  if (!target) {
    res.status(404).json({ error: '会话不存在或已过期' });
    return;
  }

  withDbRetry(() => {
    db.prepare('DELETE FROM user_sessions WHERE session_id = ?').run(sessionId);
  });

  logSecurityAudit({
    eventType: 'auth.session.revoked',
    actorUserId: admin.id,
    actorUsername: admin.username,
    targetUserId: target.user_id,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { scope: 'admin_single_revoke', sessionId },
  });

  res.json({ ok: true });
});

router.post('/admin/users/:id/revoke-sessions', authMiddleware, requireAdmin, requireAdminStepUp, (req, res) => {
  const admin = req.user!;
  const targetId = String(req.params.id);
  const existing = db.prepare('SELECT id, username FROM users WHERE id = ?').get(targetId) as
    | { id: string; username: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: '账号不存在' });
    return;
  }
  const result = withDbRetry(() => db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(targetId));

  logSecurityAudit({
    eventType: 'auth.session.revoked',
    actorUserId: admin.id,
    actorUsername: admin.username,
    targetUserId: existing.id,
    ipAddress: getClientIp(req),
    userAgent: getClientUserAgent(req),
    status: 'success',
    detail: { scope: 'admin_user_revoke_all', targetUsername: existing.username, revokedCount: Number(result.changes || 0) },
  });

  res.json({ ok: true, revokedCount: Number(result.changes || 0) });
});

router.get('/admin/audit-logs', authMiddleware, requireAdmin, (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const logs = listSecurityAuditLogs({
    eventType: q.eventType,
    actorUserId: q.actorUserId,
    status: q.status,
    limit: q.limit ? Number(q.limit) : 80,
    offset: q.offset ? Number(q.offset) : 0,
  });
  res.json({ items: logs });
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
