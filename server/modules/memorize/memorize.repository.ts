import { db, uid, withDbRetry } from '../../db.ts';
import { getEffectiveExamDateForUser } from '../../services/coursePermissions.ts';

export function listSyncableQuestionsForUser(courseId: string, userId: string): Array<Record<string, unknown>> {
  return db
    .prepare(`
      SELECT id, chapter_id, stem, answer, concise_answer, keywords_json, rubric_json, memory_tip, common_mistake, textbook_ref
      FROM questions
      WHERE course_id = ? AND scope_status != 'out_of_scope' AND type IN ('short_answer', 'analysis', 'fill_blank')
        AND (owner_user_id IS NULL OR owner_user_id = ?)
      LIMIT 150
    `)
    .all(courseId, userId) as Array<Record<string, unknown>>;
}

export function listExistingCardQuestionIds(userId: string, courseId: string): Set<string> {
  const rows = db
    .prepare('SELECT question_id FROM flashcards WHERE user_id = ? AND course_id = ? AND question_id IS NOT NULL')
    .all(userId, courseId) as Array<{ question_id: string }>;
  return new Set(rows.map((r) => r.question_id));
}

export function listSyncableKpsForCourse(courseId: string): Array<Record<string, unknown>> {
  return db
    .prepare("SELECT * FROM knowledge_points WHERE course_id = ? AND scope_status != 'excluded'")
    .all(courseId) as Array<Record<string, unknown>>;
}

export function listExistingCardKpIds(userId: string, courseId: string): Set<string> {
  const rows = db
    .prepare('SELECT kp_id FROM flashcards WHERE user_id = ? AND course_id = ? AND kp_id IS NOT NULL')
    .all(userId, courseId) as Array<{ kp_id: string }>;
  return new Set(rows.map((r) => r.kp_id));
}

export interface NewFlashcardRow {
  id: string;
  userId: string;
  courseId: string;
  chapterId: string | null;
  kpId: string | null;
  questionId: string | null;
  cardType: string;
  front: string;
  backFull: string;
  backConcise: string;
  keywordsJson: string;
  rubricJson: string;
  memoryTip: string;
  commonMistake: string;
  textbookRef: string;
  now: string;
}

export function insertFlashcardsBatch(cards: NewFlashcardRow[]): void {
  if (cards.length === 0) return;
  const insertCard = db.prepare(`
    INSERT INTO flashcards
      (id, user_id, course_id, chapter_id, kp_id, question_id, card_type, front, back_full, back_concise, keywords_json, rubric_json, memory_tip, common_mistake, textbook_ref, is_favorite, ease_factor, interval_days, repetitions, mastery_state, last_reviewed_at, next_review_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 2.5, 0, 0, 'new', NULL, ?, ?, ?)
  `);
  withDbRetry(() => {
    for (const c of cards) {
      insertCard.run(
        c.id,
        c.userId,
        c.courseId,
        c.chapterId,
        c.kpId,
        c.questionId,
        c.cardType,
        c.front,
        c.backFull,
        c.backConcise,
        c.keywordsJson,
        c.rubricJson,
        c.memoryTip,
        c.commonMistake,
        c.textbookRef,
        c.now,
        c.now,
        c.now
      );
    }
  });
}

export function countFlashcardsForUser(userId: string, courseId: string): number {
  return (
    db.prepare('SELECT COUNT(*) AS c FROM flashcards WHERE user_id = ? AND course_id = ?').get(userId, courseId) as {
      c: number;
    }
  ).c;
}

export function queryFlashcardRowsForUser(params: {
  userId: string;
  courseId: string;
  filter: string;
  cardType: string;
  nowIsoStr: string;
}): Array<Record<string, unknown>> {
  const conds = ['user_id = ?', 'course_id = ?'];
  const sqlParams: string[] = [params.userId, params.courseId];

  if (params.cardType && params.cardType !== 'all') {
    conds.push('card_type = ?');
    sqlParams.push(params.cardType);
  }
  if (params.filter === 'unmastered') {
    conds.push("mastery_state != 'mastered'");
  } else if (params.filter === 'due') {
    conds.push('(next_review_at IS NULL OR next_review_at <= ?)');
    sqlParams.push(params.nowIsoStr);
  } else if (params.filter === 'favorite') {
    conds.push('is_favorite = 1');
  }

  return db
    .prepare(
      `SELECT * FROM flashcards WHERE ${conds.join(' AND ')}
       ORDER BY CASE mastery_state WHEN 'new' THEN 1 WHEN 'learning' THEN 2 WHEN 'review' THEN 3 ELSE 4 END, next_review_at ASC`
    )
    .all(...sqlParams) as Array<Record<string, unknown>>;
}

export function updateFlashcardFavoriteRow(cardId: string, userId: string, isFavorite: boolean, updatedAt: string): void {
  withDbRetry(() => {
    db.prepare('UPDATE flashcards SET is_favorite = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(
      isFavorite ? 1 : 0,
      updatedAt,
      cardId,
      userId
    );
  });
}

export function findCourseExamDate(courseId: string, userId?: string): string {
  if (userId) {
    return getEffectiveExamDateForUser(userId, courseId);
  }
  const row = db.prepare('SELECT exam_date FROM courses WHERE id = ?').get(courseId) as { exam_date?: string } | undefined;
  return row?.exam_date || '';
}

export function updateFlashcardReviewAndLog(params: {
  cardId: string;
  userId: string;
  courseId: string;
  easeFactor: number;
  intervalDays: number;
  repetitions: number;
  masteryState: string;
  nextReviewAt: string;
  mode: string;
  rating: number;
  userInput: string;
  matchedKeywords: string[];
  missingKeywords: string[];
  now: string;
}): void {
  withDbRetry(() => {
    db.prepare(`
      UPDATE flashcards
      SET ease_factor = ?, interval_days = ?, repetitions = ?, mastery_state = ?, last_reviewed_at = ?, next_review_at = ?, updated_at = ?
      WHERE id = ? AND user_id = ?
    `).run(
      params.easeFactor,
      params.intervalDays,
      params.repetitions,
      params.masteryState,
      params.now,
      params.nextReviewAt,
      params.now,
      params.cardId,
      params.userId
    );

    db.prepare(`
      INSERT INTO flashcard_reviews (id, user_id, card_id, course_id, mode, rating, user_input, matched_keywords_json, missing_keywords_json, ai_feedback, reviewed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?)
    `).run(
      uid(),
      params.userId,
      params.cardId,
      params.courseId,
      params.mode,
      params.rating,
      params.userInput,
      JSON.stringify(params.matchedKeywords),
      JSON.stringify(params.missingKeywords),
      params.now
    );
  });
}
