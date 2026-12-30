import { Router } from 'express';
import { db, uid, nowIso, safeJsonParse, DEFAULT_BLUEPRINT, type ExamBlueprint } from '../db.ts';
import { createDemoCourse } from '../services/demoCourse.ts';
import { buildCourseContext } from '../services/courseContext.ts';
import { chatJSON, STEM_SYSTEM_PROMPT } from '../services/llm.ts';
import { getReqUserId, requireAdmin } from '../shared/authContext.ts';

const router = Router();

function serializeCourse(row: Record<string, unknown>, userId: string) {
  const courseId = String(row.id);
  const counts = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM materials WHERE course_id = ?) AS materialCount,
      (SELECT COUNT(*) FROM chapters WHERE course_id = ?) AS chapterCount,
      (SELECT COUNT(*) FROM questions WHERE course_id = ? AND (owner_user_id IS NULL OR owner_user_id = ?)) AS questionCount,
      (SELECT COUNT(*) FROM exams WHERE course_id = ? AND user_id = ? AND mode NOT IN ('type_drill', 'specialty_drill')) AS examCount,
      (SELECT COUNT(*) FROM knowledge_points WHERE course_id = ?) AS kpCount
  `).get(courseId, courseId, courseId, userId, courseId, userId, courseId) as Record<string, number>;

  const goalRow = db
    .prepare('SELECT target_score FROM user_course_goals WHERE user_id = ? AND course_id = ?')
    .get(userId, courseId) as { target_score: number } | undefined;

  return {
    id: row.id,
    name: row.name,
    description: row.description,
    examDate: row.exam_date,
    targetScore: goalRow ? Number(goalRow.target_score) : Number(row.target_score || 88),
    examScopeSummary: String(row.exam_scope_summary || ''),
    examBlueprint: safeJsonParse<ExamBlueprint>(String(row.exam_blueprint || ''), DEFAULT_BLUEPRINT),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    stats: counts,
  };
}

router.get('/', (req, res) => {
  const userId = getReqUserId(req);
  const rows = db.prepare('SELECT * FROM courses ORDER BY updated_at DESC').all() as Array<Record<string, unknown>>;
  res.json(rows.map((r) => serializeCourse(r, userId)));
});

router.post('/', requireAdmin, (req, res) => {
  const userId = getReqUserId(req);
  const { name, description = '', examDate = '', examBlueprint } = req.body as {
    name?: string;
    description?: string;
    examDate?: string;
    examBlueprint?: ExamBlueprint;
  };
  if (!name || !name.trim()) {
    res.status(400).json({ error: '请填写课程名称' });
    return;
  }

  const id = uid();
  const now = nowIso();
  const bp = examBlueprint || DEFAULT_BLUEPRINT;
  db.prepare(`
    INSERT INTO courses (id, name, description, exam_date, exam_blueprint, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, name.trim(), description.trim(), examDate.trim(), JSON.stringify(bp), now, now);

  const created = db.prepare('SELECT * FROM courses WHERE id = ?').get(id) as Record<string, unknown>;
  res.status(201).json(serializeCourse(created, userId));
});

router.post('/demo', requireAdmin, (req, res) => {
  const userId = getReqUserId(req);
  const id = createDemoCourse();
  const created = db.prepare('SELECT * FROM courses WHERE id = ?').get(id) as Record<string, unknown>;
  res.status(201).json(serializeCourse(created, userId));
});

router.get('/:id', (req, res) => {
  const userId = getReqUserId(req);
  const row = db.prepare('SELECT * FROM courses WHERE id = ?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: '课程不存在' });
    return;
  }
  res.json(serializeCourse(row, userId));
});

router.put('/:id', requireAdmin, (req, res) => {
  const userId = getReqUserId(req);
  const existing = db.prepare('SELECT * FROM courses WHERE id = ?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!existing) {
    res.status(404).json({ error: '课程不存在' });
    return;
  }

  const { name, description, examDate, examBlueprint, targetScore, examScopeSummary } = req.body as {
    name?: string;
    description?: string;
    examDate?: string;
    examBlueprint?: ExamBlueprint;
    targetScore?: number;
    examScopeSummary?: string;
  };

  db.prepare(`
    UPDATE courses
    SET name = ?, description = ?, exam_date = ?, exam_blueprint = ?, target_score = ?, exam_scope_summary = ?, updated_at = ?
    WHERE id = ?
  `).run(
    name !== undefined ? name.trim() : String(existing.name),
    description !== undefined ? description.trim() : String(existing.description || ''),
    examDate !== undefined ? examDate.trim() : String(existing.exam_date || ''),
    examBlueprint !== undefined ? JSON.stringify(examBlueprint) : String(existing.exam_blueprint),
    typeof targetScore === 'number' ? Math.max(60, Math.min(100, Math.round(targetScore))) : Number(existing.target_score || 88),
    examScopeSummary !== undefined ? examScopeSummary.trim() : String(existing.exam_scope_summary || ''),
    nowIso(),
    req.params.id
  );

  const updated = db.prepare('SELECT * FROM courses WHERE id = ?').get(req.params.id) as Record<string, unknown>;
  res.json(serializeCourse(updated, userId));
});

router.delete('/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM courses WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

/**
 * Use AI to extract a structured knowledge point map from the course's textbook chapters & key points.
 */
router.post('/:id/extract-knowledge', requireAdmin, async (req, res) => {
  try {
    const courseId = req.params.id;
    const ctx = buildCourseContext(courseId, { maxTextbookChars: 11000, maxKeyPointsChars: 4000 });
    const chapters = db
      .prepare('SELECT id, title FROM chapters WHERE course_id = ? ORDER BY idx ASC')
      .all(courseId) as Array<{ id: string; title: string }>;

    const chapterListText = chapters.map((c, i) => `[${i}] ${c.title}`).join('\n') || '（无章节）';

    const result = await chatJSON<{
      knowledgePoints: Array<{
        chapterIndex?: number;
        name: string;
        importance: 'high' | 'medium' | 'low';
        category: string;
        summary: string;
        formulas?: string;
      }>;
    }>([
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `请根据以下课程《${ctx.courseName}》的资料，系统提炼出 10~20 个核心期末考点（知识点图谱）。
如果有“老师划的重点”，请务必将重点内容标注为 importance: "high"。

【章节列表】
${chapterListText}

【老师划的重点/考纲】
${ctx.keyPointsText || '（暂未单独提供）'}

【课本/讲义核心内容】
${ctx.textbookExcerpt}

请严格返回以下 JSON 格式：
{
  "knowledgePoints": [
    {
      "chapterIndex": 0,
      "name": "知识点名称（简明精准）",
      "importance": "high | medium | low",
      "category": "concept | formula | algorithm | proof | pitfall",
      "summary": "一句话核心理解与考法提示",
      "formulas": "关键公式或复杂度（用 $...$ 包裹，无则空字符串）"
    }
  ]
}`,
      },
    ], { usageContext: { feature: 'kp_extract', courseId } });

    const items = Array.isArray(result.knowledgePoints) ? result.knowledgePoints : [];
    const existingNames = new Set(
      (db.prepare('SELECT name FROM knowledge_points WHERE course_id = ?').all(courseId) as Array<{ name: string }>).map(
        (r) => r.name.trim().toLowerCase()
      )
    );

    const insert = db.prepare(`
      INSERT INTO knowledge_points (id, course_id, chapter_id, name, importance, category, summary, formulas, mastery_level, practiced_count, wrong_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?)
    `);

    const now = nowIso();
    let inserted = 0;
    for (const kp of items) {
      const name = (kp.name || '').trim();
      if (!name || existingNames.has(name.toLowerCase())) continue;
      const ch = typeof kp.chapterIndex === 'number' && chapters[kp.chapterIndex] ? chapters[kp.chapterIndex].id : null;
      const imp = kp.importance === 'high' || kp.importance === 'low' ? kp.importance : 'medium';
      insert.run(uid(), courseId, ch, name, imp, kp.category || 'concept', kp.summary || '', kp.formulas || '', now);
      existingNames.add(name.toLowerCase());
      inserted += 1;
    }

    res.json({ ok: true, inserted, totalExtracted: items.length });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * Use AI to parse uploaded question_types / past_exam text into a structured ExamBlueprint.
 */
router.post('/:id/parse-blueprint', requireAdmin, async (req, res) => {
  try {
    const courseId = req.params.id;
    const { rawText } = req.body as { rawText?: string };
    const ctx = buildCourseContext(courseId);
    const sourceText = rawText?.trim() || ctx.questionTypeNotesText || ctx.pastExamStyleText;

    if (!sourceText) {
      res.status(400).json({ error: '请先上传「题型结构」或「往年试题」资料，或直接粘贴题型说明文本。' });
      return;
    }

    const parsed = await chatJSON<ExamBlueprint>([
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `请将下面关于《${ctx.courseName}》期末试卷题型、题量、分值、考试时长的说明，解析为标准 JSON 蓝图。
允许的 section.type 枚举值只能是：
"single_choice"（单选）, "multiple_choice"（多选）, "true_false"（判断）, "fill_blank"（填空）, "short_answer"（简答）, "analysis"（分析题/材料分析/案例分析）, "calculation"（计算/推导/综合）, "programming"（编程/算法设计）。

【原始说明】
${sourceText.slice(0, 4000)}

严格返回 JSON：
{
  "durationMinutes": 120,
  "sections": [
    { "type": "single_choice", "label": "单选题", "count": 10, "scorePerQuestion": 2, "notes": "考察要点" }
  ],
  "difficultyDistribution": { "easy": 30, "medium": 50, "hard": 20 },
  "extraInstructions": "总体命题要求"
}`,
      },
    ], { usageContext: { feature: 'material_analyze', courseId } });

    if (!parsed.sections || !Array.isArray(parsed.sections) || parsed.sections.length === 0) {
      throw new Error('未能从文本中识别出有效题型结构');
    }

    db.prepare('UPDATE courses SET exam_blueprint = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(parsed),
      nowIso(),
      courseId
    );

    res.json({ ok: true, examBlueprint: parsed });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

export default router;
