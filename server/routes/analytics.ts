import { Router } from 'express';
import { db, uid, nowIso, safeJsonParse, runInTransaction } from '../db.ts';
import { getReqUser, getReqUserId, requireAdmin } from '../shared/authContext.ts';
import { computeCoursePersonalStats } from '../services/stats.ts';
import { assertExamItemOwned } from '../services/permissions.ts';
import { assertCourseAccess, materialVisibilitySql } from '../services/coursePermissions.ts';

const router = Router();

router.get('/course/:courseId/dashboard', (req, res) => {
  const courseId = req.params.courseId;
  const user = getReqUser(req);
  const userId = user.id;
  assertCourseAccess(user, courseId);
  const matVis = materialVisibilitySql('', userId);

  const materialBreakdown = db
    .prepare(`SELECT category, COUNT(*) AS count, SUM(char_count) AS chars FROM materials WHERE course_id = ? AND ${matVis.clause} GROUP BY category`)
    .all(courseId, ...matVis.params) as Array<{ category: string; count: number; chars: number }>;

  const chapterStats = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN length(guide_markdown) > 20 THEN 1 ELSE 0 END) AS explained
       FROM chapters WHERE course_id = ?`
    )
    .get(courseId) as { total: number; explained: number };

  const questionBreakdown = db
    .prepare('SELECT type, COUNT(*) AS count FROM questions WHERE course_id = ? AND (owner_user_id IS NULL OR owner_user_id = ?) GROUP BY type')
    .all(courseId, userId) as Array<{ type: string; count: number }>;

  const recentExams = db
    .prepare(
      `SELECT id, title, mode, total_score, earned_score, status, started_at, submitted_at
       FROM exams
       WHERE course_id = ? AND user_id = ? AND mode NOT IN ('type_drill', 'specialty_drill')
       ORDER BY started_at DESC
       LIMIT 6`
    )
    .all(courseId, userId);

  const personalStats = computeCoursePersonalStats(userId, courseId);

  res.json({
    materialBreakdown,
    chapterStats: {
      total: chapterStats?.total || 0,
      explained: chapterStats?.explained || 0,
    },
    questionBreakdown,
    recentExams,
    kpSummary: {
      total: personalStats.kpStats.total,
      highCount: personalStats.kpStats.highCount,
      avgMastery: personalStats.kpStats.avgMastery,
    },
    activeMistakeCount: personalStats.mistakeStats.unresolvedCount,
    personalStats,
  });
});

router.get('/course/:courseId/knowledge-points', (req, res) => {
  const user = getReqUser(req);
  const userId = user.id;
  assertCourseAccess(user, req.params.courseId);
  const rows = db
    .prepare(
      `SELECT kp.id, kp.course_id, kp.chapter_id, kp.name, kp.importance, kp.category, kp.summary, kp.formulas,
              COALESCE(ukm.mastery_level, 0) AS mastery_level,
              COALESCE(ukm.mastery_status, 'unlearned') AS mastery_status,
              COALESCE(ukm.coverage_rate, 0) AS coverage_rate,
              COALESCE(ukm.accuracy_rate, 0) AS accuracy_rate,
              COALESCE(ukm.practiced_count, 0) AS practiced_count,
              COALESCE(ukm.wrong_count, 0) AS wrong_count,
              c.title AS chapter_title
       FROM knowledge_points kp
       LEFT JOIN user_kp_mastery ukm ON kp.id = ukm.kp_id AND ukm.user_id = ?
       LEFT JOIN chapters c ON kp.chapter_id = c.id
       WHERE kp.course_id = ?
       ORDER BY CASE kp.importance WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, COALESCE(ukm.mastery_level, 0) ASC`
    )
    .all(userId, req.params.courseId);
  res.json(rows);
});

router.post('/course/:courseId/knowledge-points', requireAdmin, (req, res) => {
  const { name, chapterId = null, importance = 'high', category = 'concept', summary = '', formulas = '' } = req.body as {
    name?: string;
    chapterId?: string | null;
    importance?: string;
    category?: string;
    summary?: string;
    formulas?: string;
  };
  if (!name?.trim()) {
    res.status(400).json({ error: '请输入知识点名称' });
    return;
  }
  const id = uid();
  db.prepare(`
    INSERT INTO knowledge_points (id, course_id, chapter_id, name, importance, category, summary, formulas, mastery_level, practiced_count, wrong_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?)
  `).run(id, req.params.courseId, chapterId, name.trim(), importance, category, summary.trim(), formulas.trim(), nowIso());
  res.status(201).json(db.prepare('SELECT * FROM knowledge_points WHERE id = ?').get(id));
});

router.put('/knowledge-points/:id', requireAdmin, (req, res) => {
  const existing = db.prepare('SELECT * FROM knowledge_points WHERE id = ?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!existing) {
    res.status(404).json({ error: '知识点不存在' });
    return;
  }
  const { importance, summary, formulas } = req.body as Record<string, unknown>;
  db.prepare(`
    UPDATE knowledge_points
    SET importance = ?, summary = ?, formulas = ?
    WHERE id = ?
  `).run(
    typeof importance === 'string' ? importance : String(existing.importance),
    typeof summary === 'string' ? summary : String(existing.summary || ''),
    typeof formulas === 'string' ? formulas : String(existing.formulas || ''),
    req.params.id
  );
  res.json(db.prepare('SELECT * FROM knowledge_points WHERE id = ?').get(req.params.id));
});

router.delete('/knowledge-points/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM knowledge_points WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

router.get('/course/:courseId/mistakes', (req, res) => {
  const user = getReqUser(req);
  const userId = user.id;
  assertCourseAccess(user, req.params.courseId);
  const showMastered = req.query.includeMastered === '1';
  const rows = db
    .prepare(
      `SELECT ei.id AS exam_item_id, ei.exam_id, ei.question_id, ei.max_score, ei.user_answer,
              ei.earned_score, ei.ai_feedback_markdown, ei.rubric_breakdown_json, ei.knowledge_review_markdown,
              ei.mastered_mistake,
              e.title AS exam_title, e.submitted_at,
              q.type, q.difficulty, q.stem, q.options_json, q.answer, q.explanation, q.knowledge_points_json, q.chapter_id, q.verified_status, q.verify_note,
              c.title AS chapter_title
       FROM exam_items ei
       JOIN exams e ON ei.exam_id = e.id
       JOIN questions q ON ei.question_id = q.id
       LEFT JOIN chapters c ON q.chapter_id = c.id
       WHERE e.course_id = ? AND e.user_id = ? AND ei.is_correct = 0 ${showMastered ? '' : 'AND ei.mastered_mistake = 0'}
       ORDER BY e.submitted_at DESC`
    )
    .all(req.params.courseId, userId) as Array<Record<string, unknown>>;

  res.json(
    rows.map((r) => ({
      examItemId: r.exam_item_id,
      examId: r.exam_id,
      questionId: r.question_id,
      examTitle: r.exam_title,
      submittedAt: r.submitted_at,
      maxScore: r.max_score,
      earnedScore: r.earned_score,
      userAnswer: r.user_answer,
      aiFeedbackMarkdown: r.ai_feedback_markdown,
      rubricBreakdown: safeJsonParse(String(r.rubric_breakdown_json || '[]'), []),
      knowledgeReviewMarkdown: r.knowledge_review_markdown,
      mastered: Boolean(r.mastered_mistake),
      chapterId: r.chapter_id || null,
      chapterTitle: r.chapter_title || '',
      question: {
        id: r.question_id,
        type: r.type,
        difficulty: r.difficulty,
        stem: r.stem,
        options: safeJsonParse<string[]>(String(r.options_json || '[]'), []),
        answer: r.answer,
        explanation: r.explanation,
        knowledgePoints: safeJsonParse<string[]>(String(r.knowledge_points_json || '[]'), []),
        verifiedStatus: r.verified_status || 'unverified',
        verifyNote: r.verify_note || '',
      },
    }))
  );
});

router.patch('/mistakes/:examItemId/mastered', (req, res) => {
  const userId = getReqUserId(req);
  const { mastered } = req.body as { mastered?: boolean };
  const owned = assertExamItemOwned(req.params.examItemId, userId);
  runInTransaction(() => {
    db.prepare('UPDATE exam_items SET mastered_mistake = ? WHERE id = ?').run(mastered ? 1 : 0, req.params.examItemId);
    db.prepare(
      `UPDATE mistake_records SET status = ?, updated_at = ? WHERE user_id = ? AND question_id = ?`
    ).run(mastered ? 'graduated' : 'active', nowIso(), userId, String(owned.question_id));
  });
  res.json({ ok: true });
});

export default router;
