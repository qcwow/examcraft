import type { AuthUser } from '../../shared/contracts/index.ts';
import { db, safeJsonParse, DEFAULT_BLUEPRINT, type ExamBlueprint } from '../db.ts';
import { assertCourseAccess, getEffectiveCourseConfigForUser, materialVisibilitySql, type CourseRow } from './coursePermissions.ts';
import { retrieveTopChunks, splitTextIntoChunks, truncateText, type TextChunk } from './retrieval.ts';

export interface CourseContextBundle {
  courseName: string;
  blueprint: ExamBlueprint;
  keyPointsText: string;
  pastExamStyleText: string;
  questionTypeNotesText: string;
  textbookExcerpt: string;
  knowledgePointNames: string[];
}

export function buildCourseContext(
  courseId: string,
  options?: {
    user?: AuthUser;
    userId?: string;
    chapterIds?: string[];
    query?: string;
    maxTextbookChars?: number;
    maxKeyPointsChars?: number;
    maxPastExamChars?: number;
  }
): CourseContextBundle {
  const course = options?.user
    ? assertCourseAccess(options.user, courseId)
    : (db.prepare('SELECT * FROM courses WHERE id = ?').get(courseId) as CourseRow | undefined);

  if (!course) {
    throw new Error('课程不存在');
  }

  const effectiveUserId = options?.user?.id || options?.userId || '';
  const blueprint = effectiveUserId
    ? getEffectiveCourseConfigForUser(effectiveUserId, course).examBlueprint
    : safeJsonParse<ExamBlueprint>(course.exam_blueprint, DEFAULT_BLUEPRINT);

  let materials: Array<{ category: string; title: string; raw_text: string }>;
  if (effectiveUserId) {
    const vis = materialVisibilitySql('', effectiveUserId);
    materials = db
      .prepare(`SELECT category, title, raw_text FROM materials WHERE course_id = ? AND ${vis.clause} ORDER BY created_at DESC`)
      .all(courseId, ...vis.params) as Array<{ category: string; title: string; raw_text: string }>;
  } else {
    materials = db
      .prepare("SELECT category, title, raw_text FROM materials WHERE course_id = ? AND (owner_user_id IS NULL OR visibility = 'course_shared') ORDER BY created_at DESC")
      .all(courseId) as Array<{ category: string; title: string; raw_text: string }>;
  }

  const keyPointsRaw = materials
    .filter((m) => m.category === 'key_points')
    .map((m) => `【${m.title}】\n${m.raw_text}`)
    .join('\n\n');

  const pastExamRaw = materials
    .filter((m) => m.category === 'past_exam')
    .map((m) => `【${m.title}】\n${m.raw_text}`)
    .join('\n\n');

  const questionTypesRaw = materials
    .filter((m) => m.category === 'question_types')
    .map((m) => `【${m.title}】\n${m.raw_text}`)
    .join('\n\n');

  // Chapters
  let chapters: Array<{ id: string; title: string; content: string }>;
  if (options?.chapterIds && options.chapterIds.length > 0) {
    const placeholders = options.chapterIds.map(() => '?').join(',');
    chapters = db
      .prepare(`SELECT id, title, content FROM chapters WHERE course_id = ? AND id IN (${placeholders}) ORDER BY idx ASC`)
      .all(courseId, ...options.chapterIds) as Array<{ id: string; title: string; content: string }>;
  } else {
    chapters = db
      .prepare('SELECT id, title, content FROM chapters WHERE course_id = ? ORDER BY idx ASC')
      .all(courseId) as Array<{ id: string; title: string; content: string }>;
  }

  const maxTextbookChars = options?.maxTextbookChars ?? 9000;
  let textbookExcerpt = '';

  const totalChapterChars = chapters.reduce((s, c) => s + c.content.length, 0);
  if (totalChapterChars <= maxTextbookChars) {
    textbookExcerpt = chapters.map((c) => `### ${c.title}\n${c.content}`).join('\n\n');
  } else {
    const allChunks: TextChunk[] = [];
    for (const ch of chapters) {
      allChunks.push(...splitTextIntoChunks(ch.title, ch.content, 1300));
    }
    const query = [options?.query || '', keyPointsRaw.slice(0, 800)].filter(Boolean).join('\n');
    const topChunks = retrieveTopChunks(allChunks, query, 8, maxTextbookChars);
    textbookExcerpt = topChunks.map((c) => `### ${c.sourceTitle}\n${c.text}`).join('\n\n');
  }

  const kpRows = db
    .prepare('SELECT name FROM knowledge_points WHERE course_id = ? ORDER BY CASE importance WHEN \'high\' THEN 1 WHEN \'medium\' THEN 2 ELSE 3 END')
    .all(courseId) as Array<{ name: string }>;

  return {
    courseName: course.name,
    blueprint,
    keyPointsText: truncateText(keyPointsRaw, options?.maxKeyPointsChars ?? 3500),
    pastExamStyleText: truncateText(pastExamRaw, options?.maxPastExamChars ?? 3000),
    questionTypeNotesText: truncateText(questionTypesRaw, 2000),
    textbookExcerpt: textbookExcerpt || '（暂未上传课本章节，请结合课程名称与重点出题）',
    knowledgePointNames: kpRows.map((r) => r.name),
  };
}
