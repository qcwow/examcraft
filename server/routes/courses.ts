import { Router } from 'express';
import { db, uid, nowIso, type ExamBlueprint } from '../db.ts';
import { createDemoCourse } from '../services/demoCourse.ts';
import { buildCourseContext } from '../services/courseContext.ts';
import { chatJSON, STEM_SYSTEM_PROMPT } from '../services/llm.ts';
import { getReqUser, requireAdmin } from '../shared/authContext.ts';
import {
  assertCourseAccess,
  assertCourseManage,
  getCourseRowById,
} from '../services/coursePermissions.ts';
import {
  addCourseMemberByManager,
  createCourseForUser,
  forkCourseForUser,
  getAdminCoursesOverview,
  getCoursePreviewForUser,
  joinCourseByInviteCode,
  joinCourseToShelf,
  listCourseMembersForManager,
  listShelfCoursesForUser,
  removeCourseFromShelf,
  removeCourseMemberByManager,
  reorderUserShelf,
  requestPublishCourseToLibrary,
  reviewCoursePublishRequest,
  searchCourseLibrary,
  serializeCourseForUser,
  updateCourseForUser,
  updateShelfPreference,
  type CreateCourseInput,
} from '../services/courseLibrary.service.ts';

const router = Router();

/**
 * Current user's active study shelf courses ("我的复习科目").
 */
router.get('/', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const includeArchived = req.query.includeArchived === '1';
    const strictShelf = req.query.shelfOnly === '1';
    res.json(listShelfCoursesForUser(user, includeArchived, strictShelf));
  } catch (err) {
    next(err);
  }
});

/**
 * Full shelf listing including archived courses (strictly user's personal shelf).
 */
router.get('/shelf', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const includeArchived = req.query.includeArchived !== '0';
    res.json(listShelfCoursesForUser(user, includeArchived, true));
  } catch (err) {
    next(err);
  }
});

/**
 * Course Library search & filtering (public + same school + owned + invited).
 */
router.get('/library', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const q = req.query as Record<string, string | undefined>;
    res.json(
      searchCourseLibrary(user, {
        q: q.q,
        school: q.school,
        major: q.major,
        semester: q.semester,
        textbook: q.textbook,
        category: q.category,
        visibility: q.visibility,
        onlyMine: q.onlyMine === '1',
      })
    );
  } catch (err) {
    next(err);
  }
});

/**
 * Admin multi-school overview: all courses, publish queue, question share queue, resource & AI usage stats.
 */
router.get('/admin/overview', requireAdmin, (req, res, next) => {
  try {
    const admin = getReqUser(req);
    res.json(getAdminCoursesOverview(admin));
  } catch (err) {
    next(err);
  }
});

/**
 * Join an invite/school course by invite code and add to shelf.
 */
router.post('/join-by-invite', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const { inviteCode = '' } = (req.body || {}) as { inviteCode?: string };
    res.json(joinCourseByInviteCode(user, inviteCode));
  } catch (err) {
    next(err);
  }
});

/**
 * Persist drag-and-drop shelf ordering.
 */
router.put('/shelf/reorder', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const { courseIds } = (req.body || {}) as { courseIds?: string[] };
    if (!Array.isArray(courseIds)) {
      res.status(400).json({ error: 'courseIds 必须是数组' });
      return;
    }
    res.json(reorderUserShelf(user, courseIds.map(String)));
  } catch (err) {
    next(err);
  }
});

/**
 * Create a new course:
 * - Any student can create personal private/invite courses.
 * - Admin can create public/school/private/invite courses directly.
 */
router.post('/', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const created = createCourseForUser(user, (req.body || {}) as CreateCourseInput);
    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
});

router.post('/demo', requireAdmin, (req, res, next) => {
  try {
    const user = getReqUser(req);
    const id = createDemoCourse();
    joinCourseToShelf(user, id);
    const created = getCourseRowById(id)!;
    res.status(201).json(serializeCourseForUser(created, user));
  } catch (err) {
    next(err);
  }
});

router.get('/:id/preview', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(getCoursePreviewForUser(user, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.get('/:id', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const row = assertCourseAccess(user, req.params.id);
    res.json(serializeCourseForUser(row, user));
  } catch (err) {
    next(err);
  }
});

router.put('/:id', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const updated = updateCourseForUser(user, req.params.id, (req.body || {}) as Record<string, unknown>);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', (req, res, next) => {
  try {
    const user = getReqUser(req);
    assertCourseManage(user, req.params.id);
    db.prepare('DELETE FROM courses WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/**
 * Personal shelf actions for a specific course.
 */
router.post('/:id/shelf/join', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(joinCourseToShelf(user, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.delete('/:id/shelf', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(removeCourseFromShelf(user, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.patch('/:id/shelf', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(updateShelfPreference(user, req.params.id, (req.body || {}) as Record<string, unknown>));
  } catch (err) {
    next(err);
  }
});

/**
 * Fork/copy an accessible course into an independent personal private course.
 */
router.post('/:id/fork', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.status(201).json(forkCourseForUser(user, req.params.id, (req.body || {}) as Record<string, string>));
  } catch (err) {
    next(err);
  }
});

/**
 * Course publish-to-library workflow.
 */
router.post('/:id/publish-request', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(requestPublishCourseToLibrary(user, req.params.id, (req.body || {}) as Record<string, string>));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/publish-review', requireAdmin, (req, res, next) => {
  try {
    const admin = getReqUser(req);
    const { decision, targetVisibility, note } = (req.body || {}) as {
      decision?: 'approve' | 'reject';
      targetVisibility?: 'public' | 'school';
      note?: string;
    };
    if (decision !== 'approve' && decision !== 'reject') {
      res.status(400).json({ error: 'decision 必须为 approve 或 reject' });
      return;
    }
    res.json(reviewCoursePublishRequest(admin, req.params.id, decision, { targetVisibility, note }));
  } catch (err) {
    next(err);
  }
});

/**
 * Course member management (for course creator or admin).
 */
router.get('/:id/members', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(listCourseMembersForManager(user, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/members', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const { userId, memberRole = 'member' } = (req.body || {}) as { userId?: string; memberRole?: 'member' | 'editor' };
    if (!userId) {
      res.status(400).json({ error: '请提供 userId' });
      return;
    }
    res.json(addCourseMemberByManager(user, req.params.id, userId, memberRole));
  } catch (err) {
    next(err);
  }
});

router.delete('/:id/members/:memberUserId', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(removeCourseMemberByManager(user, req.params.id, req.params.memberUserId));
  } catch (err) {
    next(err);
  }
});

/**
 * Use AI to extract a structured knowledge point map from the course's textbook chapters & key points.
 * Allowed for course creator/manager OR admin.
 */
router.post('/:id/extract-knowledge', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    const courseId = req.params.id;
    assertCourseManage(user, courseId);
    const ctx = buildCourseContext(courseId, { user, maxTextbookChars: 11000, maxKeyPointsChars: 4000 });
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
    ], { usageContext: { userId: user.id, feature: 'kp_extract', courseId } });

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
    next(err);
  }
});

/**
 * Use AI to parse uploaded question_types / past_exam text into a structured ExamBlueprint.
 */
router.post('/:id/parse-blueprint', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    const courseId = req.params.id;
    assertCourseManage(user, courseId);
    const { rawText } = req.body as { rawText?: string };
    const ctx = buildCourseContext(courseId, { user });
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
    ], { usageContext: { userId: user.id, feature: 'material_analyze', courseId } });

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
    next(err);
  }
});

export default router;
