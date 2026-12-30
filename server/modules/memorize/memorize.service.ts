import { nowIso, safeJsonParse, uid } from '../../db.ts';
import { chatJSON, STEM_SYSTEM_PROMPT } from '../../services/llm.ts';
import { assertFlashcardOwned, HttpError } from '../../services/permissions.ts';
import {
  countFlashcardsForUser,
  findCourseExamDate,
  insertFlashcardsBatch,
  listExistingCardKpIds,
  listExistingCardQuestionIds,
  listSyncableKpsForCourse,
  listSyncableQuestionsForUser,
  queryFlashcardRowsForUser,
  updateFlashcardFavoriteRow,
  updateFlashcardReviewAndLog,
  type NewFlashcardRow,
} from './memorize.repository.ts';

export function syncFlashcardsForUser(userId: string, courseId: string) {
  const now = nowIso();
  const qs = listSyncableQuestionsForUser(courseId, userId);
  const existingQIds = listExistingCardQuestionIds(userId, courseId);
  const batch: NewFlashcardRow[] = [];

  for (const q of qs) {
    const qId = String(q.id);
    if (existingQIds.has(qId)) continue;
    const answer = String(q.answer || '').trim();
    if (!answer) continue;
    let keywords = safeJsonParse<string[]>(String(q.keywords_json || '[]'), []);
    if (keywords.length === 0) {
      const phrases = answer
        .split(/[，。；、：\n！？（）()]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 3 && s.length <= 14)
        .slice(0, 6);
      keywords = Array.from(new Set(phrases));
    }

    batch.push({
      id: uid(),
      userId,
      courseId,
      chapterId: q.chapter_id ? String(q.chapter_id) : null,
      kpId: null,
      questionId: qId,
      cardType: 'short_answer',
      front: String(q.stem),
      backFull: answer,
      backConcise: String(q.concise_answer || answer.slice(0, 140)),
      keywordsJson: JSON.stringify(keywords),
      rubricJson: String(q.rubric_json || '[]'),
      memoryTip: String(q.memory_tip || ''),
      commonMistake: String(q.common_mistake || ''),
      textbookRef: String(q.textbook_ref || ''),
      now,
    });
  }

  const kps = listSyncableKpsForCourse(courseId);
  const existingKpIds = listExistingCardKpIds(userId, courseId);

  for (const kp of kps) {
    const kpId = String(kp.id);
    if (existingKpIds.has(kpId)) continue;
    const summary = String(kp.summary || '').trim();
    const formulas = String(kp.formulas || '').trim();
    if (!summary && !formulas) continue;
    const aliases = safeJsonParse<string[]>(String(kp.aliases_json || '[]'), []).slice(0, 6);

    batch.push({
      id: uid(),
      userId,
      courseId,
      chapterId: kp.chapter_id ? String(kp.chapter_id) : null,
      kpId,
      questionId: null,
      cardType: formulas ? 'formula' : 'concept',
      front: `核心考点背诵：${kp.name}`,
      backFull: [summary, formulas ? `\n**核心公式**：\n${formulas}` : ''].filter(Boolean).join('\n'),
      backConcise: summary,
      keywordsJson: JSON.stringify(aliases),
      rubricJson: '[]',
      memoryTip: '',
      commonMistake: '',
      textbookRef: String(kp.textbook_ref || ''),
      now,
    });
  }

  insertFlashcardsBatch(batch);
  const total = countFlashcardsForUser(userId, courseId);
  return { ok: true, inserted: batch.length, total };
}

export function listFlashcardsForUser(
  userId: string,
  courseId: string,
  options?: { filter?: string; cardType?: string }
) {
  const rows = queryFlashcardRowsForUser({
    userId,
    courseId,
    filter: options?.filter || 'all',
    cardType: options?.cardType || 'all',
    nowIsoStr: nowIso(),
  });

  return rows.map((r) => ({
    id: String(r.id),
    courseId: String(r.course_id),
    chapterId: r.chapter_id ? String(r.chapter_id) : null,
    kpId: r.kp_id ? String(r.kp_id) : null,
    questionId: r.question_id ? String(r.question_id) : null,
    cardType: String(r.card_type),
    front: String(r.front),
    backFull: String(r.back_full),
    backConcise: String(r.back_concise || ''),
    keywords: safeJsonParse<string[]>(String(r.keywords_json || '[]'), []),
    rubric: safeJsonParse<string[]>(String(r.rubric_json || '[]'), []),
    memoryTip: String(r.memory_tip || ''),
    commonMistake: String(r.common_mistake || ''),
    textbookRef: String(r.textbook_ref || ''),
    isFavorite: Boolean(r.is_favorite),
    easeFactor: Number(r.ease_factor || 2.5),
    intervalDays: Number(r.interval_days || 0),
    repetitions: Number(r.repetitions || 0),
    masteryState: String(r.mastery_state),
    lastReviewedAt: r.last_reviewed_at ? String(r.last_reviewed_at) : null,
    nextReviewAt: r.next_review_at ? String(r.next_review_at) : null,
  }));
}

export function createFlashcardForUser(
  userId: string,
  courseId: string,
  params: {
    front?: string;
    backFull?: string;
    backConcise?: string;
    keywords?: string[];
    memoryTip?: string;
    commonMistake?: string;
    textbookRef?: string;
    cardType?: string;
  }
) {
  const {
    front,
    backFull,
    backConcise = '',
    keywords = [],
    memoryTip = '',
    commonMistake = '',
    textbookRef = '',
    cardType = 'concept',
  } = params;
  if (!front?.trim() || !backFull?.trim()) {
    throw new HttpError(400, '请填写卡片正面问题与背面答案', 'BAD_REQUEST');
  }
  const id = uid();
  insertFlashcardsBatch([
    {
      id,
      userId,
      courseId,
      chapterId: null,
      kpId: null,
      questionId: null,
      cardType,
      front: front.trim(),
      backFull: backFull.trim(),
      backConcise: backConcise.trim(),
      keywordsJson: JSON.stringify(keywords),
      rubricJson: '[]',
      memoryTip: memoryTip.trim(),
      commonMistake: commonMistake.trim(),
      textbookRef: textbookRef.trim(),
      now: nowIso(),
    },
  ]);
  return { ok: true, id };
}

export function toggleFlashcardFavoriteForUser(userId: string, cardId: string, isFavorite: boolean) {
  assertFlashcardOwned(cardId, userId);
  updateFlashcardFavoriteRow(cardId, userId, isFavorite, nowIso());
  return { ok: true };
}

export function reviewFlashcardForUser(
  userId: string,
  cardId: string,
  params: { rating?: number; mode?: string; userInput?: string; useAiCheck?: boolean }
) {
  const card = assertFlashcardOwned(cardId, userId);
  const { rating = 3, mode = 'flip', userInput = '', useAiCheck = false } = params;
  const safeRating = Math.max(1, Math.min(4, Math.round(Number(rating) || 3)));
  const keywords = safeJsonParse<string[]>(String(card.keywords_json || '[]'), []);

  const normInput = (userInput || '').replace(/\s+/g, '').toLowerCase();
  const matchedKeywords: string[] = [];
  const missingKeywords: string[] = [];
  if (userInput.trim() && keywords.length > 0) {
    for (const kw of keywords) {
      const cleanKw = kw.replace(/\s+/g, '').toLowerCase();
      if (cleanKw && normInput.includes(cleanKw)) matchedKeywords.push(kw);
      else missingKeywords.push(kw);
    }
  }

  let ease = Number(card.ease_factor || 2.5);
  let reps = Number(card.repetitions || 0);
  let intervalDays = Number(card.interval_days || 0);

  if (safeRating === 1) {
    reps = 0;
    intervalDays = 0.25;
    ease = Math.max(1.3, ease - 0.25);
  } else if (safeRating === 2) {
    reps = Math.max(1, reps);
    intervalDays = 1;
    ease = Math.max(1.3, ease - 0.1);
  } else if (safeRating === 3) {
    reps += 1;
    intervalDays = reps === 1 ? 1 : reps === 2 ? 2.5 : Math.min(10, intervalDays * ease * 0.85);
  } else {
    reps += 1;
    intervalDays = reps === 1 ? 2 : reps === 2 ? 4 : Math.min(14, intervalDays * ease);
    ease = Math.min(3.0, ease + 0.1);
  }

  const examDate = findCourseExamDate(String(card.course_id), userId);
  const nowMs = Date.now();
  let nextMs = nowMs + intervalDays * 86400000;
  if (examDate) {
    const examMs = new Date(`${examDate.slice(0, 10)}T09:00:00+08:00`).getTime();
    if (!Number.isNaN(examMs) && examMs > nowMs + 24 * 3600 * 1000) {
      const latestAllowed = examMs - 18 * 3600 * 1000;
      if (nextMs > latestAllowed) {
        nextMs = Math.max(nowMs + 4 * 3600 * 1000, latestAllowed);
      }
    }
  }

  const masteryState =
    safeRating === 1
      ? 'learning'
      : safeRating === 4 && reps >= 2
        ? 'mastered'
        : reps >= 1
          ? 'review'
          : 'learning';

  const now = nowIso();
  const nextReviewAt = new Date(nextMs).toISOString();
  const roundedInterval = Number(intervalDays.toFixed(2));

  updateFlashcardReviewAndLog({
    cardId: String(card.id),
    userId,
    courseId: String(card.course_id),
    easeFactor: ease,
    intervalDays: roundedInterval,
    repetitions: reps,
    masteryState,
    nextReviewAt,
    mode,
    rating: safeRating,
    userInput,
    matchedKeywords,
    missingKeywords,
    now,
  });

  return {
    ok: true,
    masteryState,
    intervalDays: roundedInterval,
    nextReviewAt,
    matchedKeywords,
    missingKeywords,
    useAiCheck,
  };
}

export async function aiCheckFlashcardForUser(userId: string, cardId: string, userInput: string) {
  const card = assertFlashcardOwned(cardId, userId);
  if (!userInput.trim()) {
    throw new HttpError(400, '请先输入默写内容', 'BAD_REQUEST');
  }

  const keywords = safeJsonParse<string[]>(String(card.keywords_json || '[]'), []);
  const result = await chatJSON<{
    scorePercent: number;
    matchedKeywords: string[];
    missingKeywords: string[];
    feedback: string;
  }>(
    [
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `请检查学生对下面背诵题目的默写内容，指出命中的核心关键词、遗漏的关键词及纠错建议。
【问题】${card.front}
【标准答案】${card.back_full}
【核心关键词】${keywords.join('、') || '按标准答案核心得分词'}
【学生默写】${userInput}

严格返回 JSON：
{
  "scorePercent": 80,
  "matchedKeywords": ["命中词1"],
  "missingKeywords": ["遗漏词1"],
  "feedback": "简明点评与考场提分提醒（60~150字）"
}`,
      },
    ],
    { usageContext: { userId, feature: 'memorize_check', courseId: String(card.course_id) } }
  );

  return { ok: true, ...result };
}
