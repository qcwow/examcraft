import { Router } from 'express';
import { db } from '../db.ts';
import { detectCourseProfile } from '../services/courseProfiles.ts';
import { getSpecialtiesForProfile, importCuratedPackForCourse } from '../services/specialtyPacks.ts';
import { serializeQuestion } from '../modules/question/index.ts';
import { syncCourseCanonicalKPs, batchMatchCourseQuestions } from '../services/kpMatcher.ts';
import { syncCourseDefaultScopeRules } from '../services/scopeEngine.ts';
import { supportsVisionModel } from '../services/llm.ts';
import { getReqUserId, requireAdmin } from '../shared/authContext.ts';

const router = Router();

/**
 * Return targeted specialty modules for a course, along with live counts of matching in-scope questions
 * (reusing existing question bank by specialty_tag OR keyword match!).
 */
router.get('/course/:courseId', (req, res) => {
  const courseId = req.params.courseId;
  const course = db.prepare('SELECT id, name FROM courses WHERE id = ?').get(courseId) as
    | { id: string; name: string }
    | undefined;
  if (!course) {
    res.status(404).json({ error: '课程不存在' });
    return;
  }

  const userId = getReqUserId(req);
  const profileKey = detectCourseProfile(course.name);
  const modules = getSpecialtiesForProfile(profileKey);
  const allInScope = db
    .prepare("SELECT * FROM questions WHERE course_id = ? AND scope_status != 'out_of_scope' AND (owner_user_id IS NULL OR owner_user_id = ?)")
    .all(courseId, userId) as Array<Record<string, unknown>>;

  const enriched = modules.map((mod) => {
    const matched = allInScope.filter((q) => {
      if (String(q.specialty_tag || '') === mod.id) return true;
      if (mod.allowedTypes.length > 0 && !mod.allowedTypes.includes(String(q.type))) return false;
      const text = `${q.stem || ''} ${q.knowledge_points_json || ''} ${q.tags_json || ''}`.toLowerCase();
      return mod.matchKeywords.some((kw) => text.includes(kw.toLowerCase()));
    });

    return {
      ...mod,
      availableCount: matched.length,
      targetCount: mod.group === '七大计算专项' ? 10 : mod.scopeStatus === 'must_exam' ? 15 : 8,
    };
  });

  res.json({
    courseId,
    courseName: course.name,
    profileKey,
    visionSupported: supportsVisionModel(),
    modules: enriched,
  });
});

/**
 * Get practice questions for a specific specialty module (reusing existing bank first!).
 */
router.get('/course/:courseId/:specialtyId/questions', (req, res) => {
  const { courseId, specialtyId } = req.params;
  const course = db.prepare('SELECT id, name FROM courses WHERE id = ?').get(courseId) as
    | { id: string; name: string }
    | undefined;
  if (!course) {
    res.status(404).json({ error: '课程不存在' });
    return;
  }

  const profileKey = detectCourseProfile(course.name);
  const mod = getSpecialtiesForProfile(profileKey).find((m) => m.id === specialtyId);
  if (!mod) {
    res.status(404).json({ error: '专项模块不存在' });
    return;
  }

  const userId = getReqUserId(req);
  const allInScope = db
    .prepare("SELECT * FROM questions WHERE course_id = ? AND scope_status != 'out_of_scope' AND (owner_user_id IS NULL OR owner_user_id = ?) ORDER BY created_at DESC")
    .all(courseId, userId) as Array<Record<string, unknown>>;

  const matched = allInScope.filter((q) => {
    if (String(q.specialty_tag || '') === mod.id) return true;
    if (mod.allowedTypes.length > 0 && !mod.allowedTypes.includes(String(q.type))) return false;
    const text = `${q.stem || ''} ${q.knowledge_points_json || ''} ${q.tags_json || ''}`.toLowerCase();
    return mod.matchKeywords.some((kw) => text.includes(kw.toLowerCase()));
  });

  res.json({
    module: mod,
    questions: matched.slice(0, 80).map((r) => serializeQuestion(r, true)),
  });
});

/**
 * One-click idempotent import of curated teacher-material starter pack + KP taxonomy + scope rules (0 AI cost!).
 */
router.post('/course/:courseId/import-curated', requireAdmin, (req, res) => {
  try {
    const courseId = req.params.courseId;
    const tax = syncCourseCanonicalKPs(courseId);
    const scope = syncCourseDefaultScopeRules(courseId);
    const imported = importCuratedPackForCourse(courseId);
    const matched = batchMatchCourseQuestions(courseId);
    res.json({ ok: true, tax, scope, imported, matched });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

export default router;
