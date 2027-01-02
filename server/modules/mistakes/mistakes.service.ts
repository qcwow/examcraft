import { nowIso, safeJsonParse } from '../../db.ts';
import { assertMistakeOwned } from '../../services/permissions.ts';
import { getQuestionMediaMap } from '../../services/questionMedia.service.ts';
import { normalizeStructuredTables } from '../../services/questionTableQuality.ts';
import { queryMistakeRowsForUser, updateMistakeRecordRow } from './mistakes.repository.ts';

export interface ListMistakesFilter {
  status?: string;
  category?: string;
  dueOnly?: boolean;
}

export function listMistakesForUser(userId: string, courseId: string, filter?: ListMistakesFilter) {
  const rows = queryMistakeRowsForUser({
    userId,
    courseId,
    status: filter?.status || 'active_or_reviewing',
    category: filter?.category || 'all',
    dueBeforeIso: filter?.dueOnly ? nowIso() : undefined,
  });

  const mediaMap = getQuestionMediaMap(
    rows.map((r) => String(r.question_id)),
    true
  );

  return rows.map((r) => ({
    id: String(r.id),
    courseId: String(r.course_id),
    questionId: String(r.question_id),
    firstWrongAt: String(r.first_wrong_at),
    lastWrongAt: String(r.last_wrong_at),
    lastAttemptAt: String(r.last_attempt_at),
    wrongCount: Number(r.wrong_count || 1),
    retestPassCount: Number(r.retest_pass_count || 0),
    consecutiveCorrect: Number(r.consecutive_correct || 0),
    errorCategory: String(r.error_category || 'unclassified'),
    errorReason: String(r.error_reason || ''),
    textbookRef: String(r.textbook_ref || r.q_textbook_ref || ''),
    nextRetestAt: r.next_retest_at ? String(r.next_retest_at) : null,
    status: String(r.status),
    history: safeJsonParse(String(r.history_json || '[]'), []),
    lastUserAnswer: String(r.user_answer || ''),
    lastEarnedScore: r.earned_score !== null && r.earned_score !== undefined ? Number(r.earned_score) : null,
    lastMaxScore: r.max_score !== null && r.max_score !== undefined ? Number(r.max_score) : null,
    aiFeedbackMarkdown: String(r.ai_feedback_markdown || ''),
    knowledgeReviewMarkdown: String(r.knowledge_review_markdown || ''),
    chapterTitle: String(r.chapter_title || ''),
    question: {
      id: String(r.question_id),
      type: String(r.type),
      difficulty: String(r.difficulty),
      stem: String(r.stem),
      options: safeJsonParse<string[]>(String(r.options_json || '[]'), []),
      answer: String(r.answer),
      explanation: String(r.explanation || ''),
      knowledgePoints: safeJsonParse<string[]>(String(r.knowledge_points_json || '[]'), []),
      subQuestions: safeJsonParse(String(r.sub_questions_json || '[]'), []),
      structuredTables: normalizeStructuredTables(safeJsonParse(String(r.structured_tables_json || '[]'), [])),
      paperSectionLabel: String(r.paper_section_label || ''),
      verifiedStatus: String(r.verified_status || 'unverified'),
      verifyNote: String(r.verify_note || ''),
      media: mediaMap.get(String(r.question_id)) || [],
      needsImage: Boolean(r.needs_image),
    },
  }));
}

export function updateMistakeForUser(
  userId: string,
  mistakeId: string,
  patch: {
    errorCategory?: string;
    errorReason?: string;
    textbookRef?: string;
    nextRetestAt?: string | null;
    status?: 'active' | 'reviewing' | 'graduated';
  }
) {
  assertMistakeOwned(mistakeId, userId);

  updateMistakeRecordRow({
    mistakeId,
    userId,
    errorCategory: patch.errorCategory ?? null,
    errorReason: patch.errorReason ?? null,
    textbookRef: patch.textbookRef ?? null,
    hasNextRetestAt: patch.nextRetestAt !== undefined,
    nextRetestAt: patch.nextRetestAt ?? null,
    status: patch.status ?? null,
    updatedAt: nowIso(),
  });
  return { ok: true };
}
