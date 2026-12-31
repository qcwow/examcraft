import { Router } from 'express';
import { db, DEFAULT_BLUEPRINT, nowIso, safeJsonParse, uid, type ExamBlueprint } from '../db.ts';
import { detectCourseProfile } from '../services/courseProfiles.ts';
import { getSpecialtiesForProfile, importCuratedPackForCourse, type SpecialtyGuideModule } from '../services/specialtyPacks.ts';
import { serializeQuestion } from '../modules/question/index.ts';
import { syncCourseCanonicalKPs, batchMatchCourseQuestions } from '../services/kpMatcher.ts';
import { syncCourseDefaultScopeRules } from '../services/scopeEngine.ts';
import { supportsVisionModel } from '../services/llm.ts';
import { getQuestionMediaMap, isQuestionAnswerMediaLockedForUser } from '../services/questionMedia.service.ts';
import { getReqUser } from '../shared/authContext.ts';
import { assertCourseAccess, assertCourseManage, canManageCourse } from '../services/coursePermissions.ts';
import type { AuthUser } from '../../shared/contracts/index.ts';

const router = Router();

interface DynamicSpecialtyModule extends SpecialtyGuideModule {
  sourceKind: 'curated' | 'custom' | 'dynamic';
  kpIds?: string[];
  chapterId?: string;
  mistakesOnly?: boolean;
}

function loadCustomSpecialties(courseId: string): DynamicSpecialtyModule[] {
  const rows = db
    .prepare('SELECT * FROM course_specialty_modules WHERE course_id = ? ORDER BY sort_order ASC, created_at ASC')
    .all(courseId) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    courseProfile: 'generic',
    sourceKind: 'custom',
    group: String(r.group_name || '自定义专项'),
    title: String(r.title),
    badge: String(r.badge || '自定义专项'),
    scopeStatus: (String(r.scope_status || 'must_exam') as SpecialtyGuideModule['scopeStatus']),
    allowedTypes: safeJsonParse<string[]>(String(r.allowed_types_json || '[]'), []),
    kpIds: safeJsonParse<string[]>(String(r.kp_ids_json || '[]'), []),
    matchKeywords: safeJsonParse<string[]>(String(r.match_keywords_json || '[]'), []),
    coreFormulas: String(r.core_formulas || ''),
    solvingSteps: safeJsonParse<string[]>(String(r.solving_steps_json || '[]'), []),
    commonMistakes: safeJsonParse<string[]>(String(r.common_mistakes_json || '[]'), []),
  }));
}

/**
 * Build dynamic universal specialty training modules for ANY course (5th, 10th, or custom school course)
 * from its actual chapters, knowledge points, blueprint, and user's personal mistakes — never shows an empty page!
 */
function buildDynamicUniversalSpecialties(course: Record<string, unknown>, courseId: string): DynamicSpecialtyModule[] {
  const out: DynamicSpecialtyModule[] = [];
  const bp = safeJsonParse<ExamBlueprint>(String(course.exam_blueprint || ''), DEFAULT_BLUEPRINT);
  const kps = db
    .prepare("SELECT id, name, importance, scope_status, summary, formulas FROM knowledge_points WHERE course_id = ? ORDER BY CASE importance WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, name ASC")
    .all(courseId) as Array<Record<string, unknown>>;
  const chapters = db
    .prepare('SELECT id, idx, title FROM chapters WHERE course_id = ? ORDER BY idx ASC')
    .all(courseId) as Array<{ id: string; idx: number; title: string }>;

  // 1. High-frequency / must-exam knowledge points specialty
  const highKps = kps.filter((k) => k.importance === 'high' || k.scope_status === 'must_exam' || k.scope_status === 'high_freq');
  const kpPool = highKps.length > 0 ? highKps : kps;
  if (kpPool.length > 0) {
    out.push({
      id: `dyn_high_kp_${courseId.slice(0, 8)}`,
      courseProfile: 'generic',
      sourceKind: 'dynamic',
      group: '高频核心专项',
      title: '高频必考知识点突破',
      badge: `${kpPool.length} 个核心点`,
      scopeStatus: 'must_exam',
      allowedTypes: [],
      kpIds: kpPool.map((k) => String(k.id)),
      matchKeywords: kpPool.slice(0, 12).map((k) => String(k.name)),
      coreFormulas: kpPool
        .map((k) => String(k.formulas || '').trim())
        .filter(Boolean)
        .slice(0, 4)
        .join('\n'),
      solvingSteps: [
        '优先攻克标记为「必考 / 高频」的核心知识点，确保基础概念与公式零失误。',
        '每道题做完后核对所属知识点并及时查看解析中的易错提示。',
        '结合「考点地图」检查未练必考点，逐个清零。',
      ],
      commonMistakes: ['忽略核心定义的前提条件或边界约束', '只背结论不练题导致考场变形题失分'],
    });
  }

  // 2. Blueprint / Question-type driven specialties (Calculation / Short Answer / Analysis / Programming / Objective)
  const sectionTypes = new Set((Array.isArray(bp?.sections) ? bp.sections : []).map((s) => String(s.type)));
  const typeRows = db
    .prepare("SELECT DISTINCT type FROM questions WHERE course_id = ? AND scope_status != 'out_of_scope'")
    .all(courseId) as Array<{ type: string }>;
  for (const r of typeRows) sectionTypes.add(String(r.type));

  if (sectionTypes.has('calculation')) {
    out.push({
      id: `dyn_calc_${courseId.slice(0, 8)}`,
      courseProfile: 'generic',
      sourceKind: 'dynamic',
      group: '题型提分专项',
      title: '计算与公式推导专项',
      badge: '计算大题',
      scopeStatus: 'must_exam',
      allowedTypes: ['calculation', 'fill_blank'],
      matchKeywords: [],
      solvingSteps: [
        '先列出已知量、目标量与核心公式，统一物理/数学单位。',
        '按步骤写出中间推导式，确保即使最后数值算错也能拿到过程采分点。',
        '做完后用极端值或量纲反向检验结果合理性。',
      ],
      commonMistakes: ['单位未统一直接代入公式', '跳步书写导致阅卷扣过程分'],
    });
  }

  if (sectionTypes.has('short_answer') || sectionTypes.has('single_choice') || sectionTypes.size === 0) {
    out.push({
      id: `dyn_short_${courseId.slice(0, 8)}`,
      courseProfile: 'generic',
      sourceKind: 'dynamic',
      group: '题型提分专项',
      title: '核心概念与简答题专项',
      badge: '概念与简答',
      scopeStatus: 'must_exam',
      allowedTypes: ['short_answer', 'single_choice', 'multiple_choice', 'true_false'],
      matchKeywords: [],
      solvingSteps: [
        '简答题坚持「总括定义 + 分点编号（1. 2. 3.）+ 关键词精准命中」。',
        '客观题采用排除法，标记干扰项中的绝对化词或偷换概念表述。',
      ],
      commonMistakes: ['只答大意漏掉教材采分关键词', '混淆相似概念的适用场景'],
    });
  }

  if (sectionTypes.has('analysis') || sectionTypes.has('material_analysis') || sectionTypes.has('modeling')) {
    out.push({
      id: `dyn_analysis_${courseId.slice(0, 8)}`,
      courseProfile: 'generic',
      sourceKind: 'dynamic',
      group: '题型提分专项',
      title: '综合分析与案例建模专项',
      badge: '综合压轴',
      scopeStatus: 'high_freq',
      allowedTypes: ['analysis', 'material_analysis', 'modeling'],
      matchKeywords: [],
      solvingSteps: [
        '先读设问再读材料/场景，圈出关键主体、条件和约束关系。',
        '逐点将题干线索映射到课本理论或模型要素，做到理论与场景双结合。',
      ],
      commonMistakes: ['脱离材料泛泛而谈或只复述题干未结合理论'],
    });
  }

  if (sectionTypes.has('proof')) {
    out.push({
      id: `dyn_proof_${courseId.slice(0, 8)}`,
      courseProfile: 'generic',
      sourceKind: 'dynamic',
      group: '题型提分专项',
      title: '定理证明与严谨推导专项',
      badge: '证明大题',
      scopeStatus: 'must_exam',
      allowedTypes: ['proof'],
      matchKeywords: ['证明', '证', '推导', '不等式', '收敛'],
      solvingSteps: [
        '先写清已知前提假设与待证结论，明确记号（如凸性、光滑性、半正定、权重非负且和为 1）。',
        '识别经典证明工具：反证法、数学归纳法、一阶/二阶凸性判据、内积恒等式与配方法。',
        '收尾检查边界情形（如分母为零、步长边界、等号成立条件），保证逻辑闭环。',
      ],
      commonMistakes: ['直接套用仅对凸函数成立的结论而忽略假设条件', '归纳法遗漏奠基步或分母 $s=0$ 特殊情况'],
    });
  }

  if (sectionTypes.has('programming') || sectionTypes.has('code_reading') || sectionTypes.has('code_fill')) {
    out.push({
      id: `dyn_code_${courseId.slice(0, 8)}`,
      courseProfile: 'generic',
      sourceKind: 'dynamic',
      group: '题型提分专项',
      title: '代码阅读、填空与编程专项',
      badge: '代码实战',
      scopeStatus: 'must_exam',
      allowedTypes: ['code_reading', 'code_fill', 'programming'],
      matchKeywords: [],
      solvingSteps: [
        '手动画出关键变量、指针/迭代器与数据结构的状态变化表。',
        '重点核查边界条件（空输入、首尾元素、越界与返回值）。',
      ],
      commonMistakes: ['漏看循环终止边界或状态副作用'],
    });
  }

  // 3. Personal error-prone / active mistakes specialty (always available!)
  out.push({
    id: `dyn_mistakes_${courseId.slice(0, 8)}`,
    courseProfile: 'generic',
    sourceKind: 'dynamic',
    group: '个人精准提分',
    title: '个人高频易错题专项',
    badge: '错题攻坚',
    scopeStatus: 'must_exam',
    allowedTypes: [],
    matchKeywords: [],
    mistakesOnly: true,
    solvingSteps: [
      '集中回刷当前课程中答错过且尚未毕业的错题，针对性阻断重复丢分。',
      '做对后复盘错因分类（概念不清/公式遗忘/审题失误），巩固同类变式。',
    ],
    commonMistakes: ['看懂解析就跳过，未独立重做一遍'],
  });

  // 4. Chapter-level dynamic specialties (top 8 chapters)
  for (const ch of chapters.slice(0, 8)) {
    out.push({
      id: `dyn_ch_${ch.id}`,
      courseProfile: 'generic',
      sourceKind: 'dynamic',
      group: '章节专项训练',
      title: ch.title,
      badge: `第 ${ch.idx + 1} 节`,
      scopeStatus: 'normal',
      allowedTypes: [],
      chapterId: ch.id,
      matchKeywords: [ch.title],
      solvingSteps: [
        `先速览《${ch.title}》的章节精讲与核心公式，再集中完成本章配套习题。`,
        '若本章题库偏少，可前往「专项题型刷题」按本章定向 AI 补题。',
      ],
      commonMistakes: ['跨章节知识联动不足，忽略本章与前后章的概念衔接'],
    });
  }

  return out;
}

function getAllSpecialtiesForCourse(course: Record<string, unknown>): DynamicSpecialtyModule[] {
  const courseId = String(course.id);
  const profileKey = detectCourseProfile(String(course.name || ''));
  const curated: DynamicSpecialtyModule[] = getSpecialtiesForProfile(profileKey).map((m) => ({
    ...m,
    sourceKind: 'curated',
  }));
  const custom = loadCustomSpecialties(courseId);
  const dynamic = curated.length === 0 ? buildDynamicUniversalSpecialties(course, courseId) : [
    // Always also include personal mistakes specialty & custom modules even on the 4 classic courses
    ...buildDynamicUniversalSpecialties(course, courseId).filter((m) => m.mistakesOnly),
  ];
  return [...custom, ...curated, ...dynamic];
}

function matchSpecialtyQuestions(
  courseId: string,
  user: AuthUser,
  mod: DynamicSpecialtyModule,
  allInScope: Array<Record<string, unknown>>,
  kpQuestionMap: Map<string, Set<string>>,
  mistakeQuestionIds: Set<string>
): Array<Record<string, unknown>> {
  if (mod.mistakesOnly) {
    return allInScope.filter((q) => mistakeQuestionIds.has(String(q.id)));
  }

  return allInScope.filter((q) => {
    const qid = String(q.id);
    if (String(q.specialty_tag || '') === mod.id) return true;
    if (mod.chapterId && String(q.chapter_id || '') === mod.chapterId) return true;
    if (mod.allowedTypes.length > 0 && !mod.allowedTypes.includes(String(q.type))) return false;
    if (mod.kpIds && mod.kpIds.length > 0) {
      const qKps = kpQuestionMap.get(qid);
      if (qKps && mod.kpIds.some((id) => qKps.has(id))) return true;
    }
    if (mod.matchKeywords.length > 0) {
      const text = `${q.stem || ''} ${q.knowledge_points_json || ''} ${q.tags_json || ''}`.toLowerCase();
      if (mod.matchKeywords.some((kw) => kw && text.includes(kw.toLowerCase()))) return true;
    }
    // For dynamic question-type specialties with no keyword restriction, matching allowedTypes is sufficient
    if (mod.sourceKind === 'dynamic' && mod.allowedTypes.length > 0 && mod.matchKeywords.length === 0 && !mod.kpIds?.length) {
      return true;
    }
    return false;
  });
}

function buildCourseSpecialtyHelpers(courseId: string, userId: string) {
  const allInScope = db
    .prepare(
      "SELECT * FROM questions WHERE course_id = ? AND scope_status != 'out_of_scope' AND ((owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public') OR owner_user_id = ?) ORDER BY created_at DESC"
    )
    .all(courseId, userId) as Array<Record<string, unknown>>;

  const kpLinks = db
    .prepare(`
      SELECT qkp.question_id, qkp.kp_id
      FROM question_knowledge_points qkp
      JOIN knowledge_points kp ON qkp.kp_id = kp.id
      WHERE kp.course_id = ? AND qkp.status != 'rejected'
    `)
    .all(courseId) as Array<{ question_id: string; kp_id: string }>;
  const kpQuestionMap = new Map<string, Set<string>>();
  for (const l of kpLinks) {
    const s = kpQuestionMap.get(l.question_id) || new Set<string>();
    s.add(l.kp_id);
    kpQuestionMap.set(l.question_id, s);
  }

  const mistakes = db
    .prepare("SELECT question_id FROM mistake_records WHERE user_id = ? AND course_id = ? AND status != 'graduated'")
    .all(userId, courseId) as Array<{ question_id: string }>;
  const mistakeQuestionIds = new Set(mistakes.map((m) => m.question_id));

  return { allInScope, kpQuestionMap, mistakeQuestionIds };
}

/**
 * Return targeted specialty modules for ANY course (preserving 4 classic curated packs + universal dynamic packs + custom creator modules).
 */
router.get('/course/:courseId', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const courseId = req.params.courseId;
    const course = assertCourseAccess(user, courseId) as unknown as Record<string, unknown>;
    const profileKey = detectCourseProfile(String(course.name));
    const modules = getAllSpecialtiesForCourse(course);
    const { allInScope, kpQuestionMap, mistakeQuestionIds } = buildCourseSpecialtyHelpers(courseId, user.id);

    const enriched = modules.map((mod) => {
      const matched = matchSpecialtyQuestions(courseId, user, mod, allInScope, kpQuestionMap, mistakeQuestionIds);
      return {
        ...mod,
        availableCount: matched.length,
        targetCount: mod.group === '七大计算专项' ? 10 : mod.scopeStatus === 'must_exam' ? 15 : 8,
      };
    });

    res.json({
      courseId,
      courseName: String(course.name),
      profileKey,
      hasCuratedPack: profileKey !== 'generic',
      canManage: canManageCourse(user, courseId),
      visionSupported: supportsVisionModel(),
      modules: enriched,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Get practice questions for a specific specialty module.
 */
router.get('/course/:courseId/:specialtyId/questions', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const { courseId, specialtyId } = req.params;
    const course = assertCourseAccess(user, courseId) as unknown as Record<string, unknown>;
    const mod = getAllSpecialtiesForCourse(course).find((m) => m.id === specialtyId);
    if (!mod) {
      res.status(404).json({ error: '专项模块不存在' });
      return;
    }

    const { allInScope, kpQuestionMap, mistakeQuestionIds } = buildCourseSpecialtyHelpers(courseId, user.id);
    const matched = matchSpecialtyQuestions(courseId, user, mod, allInScope, kpQuestionMap, mistakeQuestionIds);
    const sliced = matched.slice(0, 80);
    const qIds = sliced.map((r) => String(r.id));
    const fullMediaMap = getQuestionMediaMap(qIds, true);

    res.json({
      module: mod,
      questions: sliced.map((r) => {
        const q = serializeQuestion(r, false);
        const rawMedia = fullMediaMap.get(q.id) || [];
        const locked = isQuestionAnswerMediaLockedForUser(user, q.id);
        q.media = locked
          ? rawMedia.filter((m) => m.role !== 'reference_answer' && m.role !== 'explanation')
          : rawMedia;
        return q;
      }),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Create a custom specialty module for a course (course creator or admin).
 */
router.post('/course/:courseId/custom', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const courseId = req.params.courseId;
    assertCourseManage(user, courseId);

    const {
      title = '',
      group = '自定义专项',
      badge = '自建专项',
      scopeStatus = 'must_exam',
      allowedTypes = [],
      kpIds = [],
      matchKeywords = [],
      coreFormulas = '',
      solvingSteps = [],
      commonMistakes = [],
    } = (req.body || {}) as Record<string, unknown>;

    const cleanTitle = String(title).trim();
    if (!cleanTitle) {
      res.status(400).json({ error: '请填写专项名称' });
      return;
    }

    const id = `custom_spec_${uid().slice(0, 12)}`;
    const now = nowIso();
    const maxOrder = (
      db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM course_specialty_modules WHERE course_id = ?').get(courseId) as {
        m: number;
      }
    ).m;

    db.prepare(`
      INSERT INTO course_specialty_modules
        (id, course_id, group_name, title, badge, scope_status, allowed_types_json, kp_ids_json, match_keywords_json, core_formulas, solving_steps_json, common_mistakes_json, sort_order, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      courseId,
      String(group || '自定义专项').trim() || '自定义专项',
      cleanTitle,
      String(badge || '自建专项').trim() || '自建专项',
      ['must_exam', 'high_freq', 'normal', 'objective_only'].includes(String(scopeStatus)) ? String(scopeStatus) : 'must_exam',
      JSON.stringify(Array.isArray(allowedTypes) ? allowedTypes.map(String) : []),
      JSON.stringify(Array.isArray(kpIds) ? kpIds.map(String) : []),
      JSON.stringify(Array.isArray(matchKeywords) ? matchKeywords.map(String).filter(Boolean) : []),
      String(coreFormulas || ''),
      JSON.stringify(Array.isArray(solvingSteps) ? solvingSteps.map(String).filter(Boolean) : []),
      JSON.stringify(Array.isArray(commonMistakes) ? commonMistakes.map(String).filter(Boolean) : []),
      maxOrder + 1,
      user.id,
      now,
      now
    );

    res.status(201).json({ ok: true, id });
  } catch (err) {
    next(err);
  }
});

router.delete('/course/:courseId/custom/:specialtyId', (req, res, next) => {
  try {
    const user = getReqUser(req);
    assertCourseManage(user, req.params.courseId);
    db.prepare('DELETE FROM course_specialty_modules WHERE id = ? AND course_id = ?').run(
      req.params.specialtyId,
      req.params.courseId
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/**
 * One-click idempotent import of curated teacher-material starter pack + KP taxonomy + scope rules (0 AI cost!).
 */
router.post('/course/:courseId/import-curated', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const courseId = req.params.courseId;
    assertCourseManage(user, courseId);
    const tax = syncCourseCanonicalKPs(courseId);
    const scope = syncCourseDefaultScopeRules(courseId);
    const imported = importCuratedPackForCourse(courseId);
    const matched = batchMatchCourseQuestions(courseId);
    res.json({ ok: true, tax, scope, imported, matched });
  } catch (err) {
    next(err);
  }
});

export default router;
