import { db, nowIso, uid, withDbRetry } from '../../db.ts';
import { HttpError } from '../../services/permissions.ts';
import { getShanghaiDate } from '../../services/time.ts';

export function recordStudyTimePing(userId: string, courseId: string, seconds = 60): { ok: true } {
  if (!courseId) {
    throw new HttpError(400, '缺少 courseId', 'BAD_REQUEST');
  }
  const safeSec = Math.max(5, Math.min(300, Math.round(Number(seconds) || 60)));
  const studyDate = getShanghaiDate();

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO user_study_sessions (id, user_id, course_id, study_date, duration_seconds, questions_practiced, updated_at)
      VALUES (?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(user_id, course_id, study_date) DO UPDATE SET
        duration_seconds = duration_seconds + excluded.duration_seconds,
        updated_at = excluded.updated_at
    `).run(uid(), userId, courseId, studyDate, safeSec, nowIso());
  });
  return { ok: true };
}
