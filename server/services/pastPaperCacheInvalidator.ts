import { db } from '../db.ts';

/**
 * Low-level cache invalidation helpers shared across `server/services/` and `server/modules/*`
 * without introducing cross-module circular dependencies.
 */
export function invalidatePastPaperAuditCacheByTemplate(templateId: string): void {
  try {
    db.prepare('DELETE FROM past_paper_audit_cache WHERE template_id = ?').run(templateId);
  } catch {
    // ignore if table not present yet
  }
}

export function invalidatePastPaperAuditCacheByCourse(courseId: string): void {
  try {
    db.prepare('DELETE FROM past_paper_audit_cache WHERE course_id = ?').run(courseId);
  } catch {
    // ignore
  }
}

export function invalidatePastPaperAuditCacheByQuestion(questionId: string, courseId?: string): void {
  try {
    if (courseId) {
      db.prepare(
        `DELETE FROM past_paper_audit_cache
         WHERE course_id = ?
           AND template_id IN (
             SELECT id FROM exam_templates
             WHERE course_id = ? AND question_items_json LIKE ?
           )`
      ).run(courseId, courseId, `%${questionId}%`);
    } else {
      db.prepare(
        `DELETE FROM past_paper_audit_cache
         WHERE template_id IN (
           SELECT id FROM exam_templates WHERE question_items_json LIKE ?
         )`
      ).run(`%${questionId}%`);
    }
  } catch {
    // ignore
  }
}
