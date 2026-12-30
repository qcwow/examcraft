import type { Request } from 'express';
import { db, uid, nowIso, withDbRetry } from '../db.ts';

export type SecurityAuditStatus = 'success' | 'failure' | 'denied';

export interface SecurityAuditEntry {
  eventType: string;
  actorUserId?: string | null;
  actorUsername?: string;
  targetUserId?: string | null;
  ipAddress?: string;
  userAgent?: string;
  status?: SecurityAuditStatus;
  detail?: Record<string, unknown>;
}

const SENSITIVE_KEY_RE =
  /password|passwd|pwd|token|cookie|secret|apikey|api_key|authorization|bearer|totp|recovery|answer|image_data|user_image|gateway/i;

export function redactSensitiveValue(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (/^(sk-|Bearer\s+|eyJ[A-Za-z0-9_-]+\.)/i.test(value.trim())) {
      return '[REDACTED]';
    }
    return value.length > 300 ? `${value.slice(0, 300)}...` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => redactSensitiveValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function getClientIp(req: Request): string {
  const ip = String(req.ip || req.socket?.remoteAddress || '').trim();
  return ip.replace(/^::ffff:/, '').slice(0, 64) || 'unknown';
}

export function getClientUserAgent(req: Request): string {
  return String(req.headers['user-agent'] || '').slice(0, 180);
}

export function logSecurityAudit(entry: SecurityAuditEntry): void {
  try {
    const safeDetail = entry.detail ? redactSensitiveValue(entry.detail) : {};
    withDbRetry(() => {
      db.prepare(`
        INSERT INTO security_audit_logs
          (id, event_type, actor_user_id, actor_username, target_user_id, ip_address, user_agent, status, detail_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        uid(),
        String(entry.eventType).slice(0, 80),
        entry.actorUserId ?? null,
        String(entry.actorUsername || '').slice(0, 80),
        entry.targetUserId ?? null,
        String(entry.ipAddress || '').slice(0, 64),
        String(entry.userAgent || '').slice(0, 180),
        entry.status || 'success',
        JSON.stringify(safeDetail),
        nowIso()
      );
    });
  } catch (err) {
    console.error('[SecurityAudit] Failed to record audit log:', (err as Error).message);
  }
}

export function listSecurityAuditLogs(params?: {
  eventType?: string;
  actorUserId?: string;
  status?: string;
  limit?: number;
  offset?: number;
}) {
  const limit = Math.max(1, Math.min(200, Number(params?.limit) || 80));
  const offset = Math.max(0, Number(params?.offset) || 0);
  const conds: string[] = ['1=1'];
  const binds: Array<string | number> = [];

  if (params?.eventType && params.eventType !== 'all') {
    conds.push('l.event_type = ?');
    binds.push(params.eventType);
  }
  if (params?.actorUserId && params.actorUserId !== 'all') {
    conds.push('l.actor_user_id = ?');
    binds.push(params.actorUserId);
  }
  if (params?.status && params.status !== 'all') {
    conds.push('l.status = ?');
    binds.push(params.status);
  }

  const rows = db
    .prepare(`
      SELECT l.id, l.event_type, l.actor_user_id, l.actor_username, l.target_user_id,
             l.ip_address, l.user_agent, l.status, l.detail_json, l.created_at,
             tu.username AS target_username
      FROM security_audit_logs l
      LEFT JOIN users tu ON l.target_user_id = tu.id
      WHERE ${conds.join(' AND ')}
      ORDER BY l.created_at DESC
      LIMIT ? OFFSET ?
    `)
    .all(...binds, limit, offset) as Array<Record<string, unknown>>;

  return rows.map((r) => {
    let detail: Record<string, unknown> = {};
    try {
      detail = JSON.parse(String(r.detail_json || '{}')) as Record<string, unknown>;
    } catch {
      detail = {};
    }
    return {
      id: String(r.id),
      eventType: String(r.event_type),
      actorUserId: r.actor_user_id ? String(r.actor_user_id) : null,
      actorUsername: String(r.actor_username || ''),
      targetUserId: r.target_user_id ? String(r.target_user_id) : null,
      targetUsername: r.target_username ? String(r.target_username) : '',
      ipAddress: String(r.ip_address || ''),
      userAgent: String(r.user_agent || ''),
      status: String(r.status) as SecurityAuditStatus,
      detail,
      createdAt: String(r.created_at),
    };
  });
}
