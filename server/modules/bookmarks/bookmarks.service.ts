import { db, nowIso, uid, withDbRetry } from '../../db.ts';
import { HttpError } from '../../services/permissions.ts';

export function listBookmarksForUser(userId: string, courseId: string, targetType?: string) {
  const conds = ['user_id = ?', 'course_id = ?'];
  const params: string[] = [userId, courseId];
  if (targetType) {
    conds.push('target_type = ?');
    params.push(targetType);
  }
  const rows = db
    .prepare(`SELECT * FROM user_notes_bookmarks WHERE ${conds.join(' AND ')} ORDER BY updated_at DESC`)
    .all(...params) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    courseId: String(r.course_id),
    targetType: String(r.target_type),
    targetId: String(r.target_id),
    isBookmarked: Boolean(r.is_bookmarked),
    noteMarkdown: String(r.note_markdown || ''),
    updatedAt: String(r.updated_at),
  }));
}

export function upsertBookmarkForUser(
  userId: string,
  params: {
    courseId?: string;
    targetType?: 'chapter' | 'question' | 'kp';
    targetId?: string;
    isBookmarked?: boolean;
    noteMarkdown?: string;
  }
) {
  const { courseId, targetType, targetId, isBookmarked, noteMarkdown } = params;
  if (!courseId || !targetType || !targetId) {
    throw new HttpError(400, '缺少 courseId / targetType / targetId', 'BAD_REQUEST');
  }

  const now = nowIso();
  const existing = db
    .prepare(
      'SELECT id, is_bookmarked, note_markdown FROM user_notes_bookmarks WHERE user_id = ? AND target_type = ? AND target_id = ?'
    )
    .get(userId, targetType, targetId) as { id: string; is_bookmarked: number; note_markdown: string } | undefined;

  const nextFav = isBookmarked !== undefined ? (isBookmarked ? 1 : 0) : existing?.is_bookmarked || 0;
  const nextNote = noteMarkdown !== undefined ? noteMarkdown : existing?.note_markdown || '';

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO user_notes_bookmarks (id, user_id, course_id, target_type, target_id, is_bookmarked, note_markdown, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, target_type, target_id) DO UPDATE SET
        is_bookmarked = excluded.is_bookmarked,
        note_markdown = excluded.note_markdown,
        updated_at = excluded.updated_at
    `).run(existing?.id || uid(), userId, courseId, targetType, targetId, nextFav, nextNote, now);
  });

  return { ok: true, isBookmarked: Boolean(nextFav), noteMarkdown: nextNote, updatedAt: now };
}
