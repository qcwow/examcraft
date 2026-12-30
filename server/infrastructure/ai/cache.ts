import crypto from 'node:crypto';
import { db, nowIso, withDbRetry } from '../../db.ts';

/**
 * Shared content cache for deterministic, non-personal public AI calls (e.g. shared question cross-check).
 * Never pass user-private answers or chats into cache keys.
 */
export function makeAiCacheKey(purpose: string, payload: unknown): string {
  return crypto.createHash('sha256').update(`${purpose}:${JSON.stringify(payload)}`).digest('hex');
}

export function getCachedAiContent(cacheKey: string): string | null {
  try {
    const row = db.prepare('SELECT content FROM ai_response_cache WHERE cache_key = ?').get(cacheKey) as
      | { content: string }
      | undefined;
    if (!row) return null;
    withDbRetry(() => {
      db.prepare('UPDATE ai_response_cache SET hit_count = hit_count + 1, updated_at = ? WHERE cache_key = ?').run(
        nowIso(),
        cacheKey
      );
    });
    return row.content;
  } catch {
    return null;
  }
}

export function setCachedAiContent(cacheKey: string, purpose: string, content: string): void {
  if (!content || content.length < 10) return;
  try {
    const now = nowIso();
    withDbRetry(() => {
      db.prepare(`
        INSERT INTO ai_response_cache (cache_key, purpose, content, hit_count, created_at, updated_at)
        VALUES (?, ?, ?, 0, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
      `).run(cacheKey, purpose, content, now, now);
    });
  } catch {
    // non-fatal cache write error
  }
}
