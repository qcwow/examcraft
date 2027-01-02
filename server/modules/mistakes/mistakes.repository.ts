import { db, withDbRetry } from '../../db.ts';

export function queryMistakeRowsForUser(params: {
  userId: string;
  courseId: string;
  status: string;
  category: string;
  dueBeforeIso?: string;
}): Array<Record<string, unknown>> {
  const conds = ['mr.user_id = ?', 'mr.course_id = ?'];
  const sqlParams: string[] = [params.userId, params.courseId];

  if (params.status === 'active_or_reviewing') {
    conds.push("mr.status != 'graduated'");
  } else if (params.status !== 'all') {
    conds.push('mr.status = ?');
    sqlParams.push(params.status);
  }
  if (params.category && params.category !== 'all') {
    conds.push('mr.error_category = ?');
    sqlParams.push(params.category);
  }
  if (params.dueBeforeIso) {
    conds.push('(mr.next_retest_at IS NULL OR mr.next_retest_at <= ?)');
    sqlParams.push(params.dueBeforeIso);
  }

  return db
    .prepare(`
      SELECT mr.*, q.type, q.difficulty, q.stem, q.options_json, q.answer, q.explanation,
             q.knowledge_points_json, q.chapter_id, q.verified_status, q.verify_note, q.textbook_ref AS q_textbook_ref,
             q.sub_questions_json, q.structured_tables_json, COALESCE(q.paper_section_label, '') AS paper_section_label, COALESCE(q.needs_image, 0) AS needs_image,
             c.title AS chapter_title,
             ei.user_answer, ei.earned_score, ei.max_score, ei.ai_feedback_markdown, ei.knowledge_review_markdown
      FROM mistake_records mr
      JOIN questions q ON mr.question_id = q.id
      LEFT JOIN chapters c ON q.chapter_id = c.id
      LEFT JOIN exam_items ei ON mr.last_exam_item_id = ei.id
      WHERE ${conds.join(' AND ')}
      ORDER BY CASE mr.status WHEN 'active' THEN 1 WHEN 'reviewing' THEN 2 ELSE 3 END,
               COALESCE(mr.next_retest_at, '9999') ASC, mr.wrong_count DESC
    `)
    .all(...sqlParams) as Array<Record<string, unknown>>;
}

export function updateMistakeRecordRow(params: {
  mistakeId: string;
  userId: string;
  errorCategory: string | null;
  errorReason: string | null;
  textbookRef: string | null;
  hasNextRetestAt: boolean;
  nextRetestAt: string | null;
  status: string | null;
  updatedAt: string;
}): void {
  withDbRetry(() => {
    db.prepare(`
      UPDATE mistake_records
      SET error_category = COALESCE(?, error_category),
          error_reason = COALESCE(?, error_reason),
          textbook_ref = COALESCE(?, textbook_ref),
          next_retest_at = CASE WHEN ? = 1 THEN ? ELSE next_retest_at END,
          status = COALESCE(?, status),
          updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(
      params.errorCategory,
      params.errorReason,
      params.textbookRef,
      params.hasNextRetestAt ? 1 : 0,
      params.nextRetestAt,
      params.status,
      params.updatedAt,
      params.mistakeId,
      params.userId
    );
  });
}
