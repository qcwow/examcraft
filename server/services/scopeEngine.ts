import { db, uid, nowIso, safeJsonParse } from '../db.ts';
import { COURSE_PROFILES, detectCourseProfile } from './courseProfiles.ts';

export type ScopeStatus =
  | 'must_exam'
  | 'high_freq'
  | 'normal'
  | 'objective_only'
  | 'subjective_only'
  | 'know_only'
  | 'excluded'
  | 'pending_confirm';

export const OBJECTIVE_TYPES = new Set(['single_choice', 'multiple_choice', 'true_false']);
export const SUBJECTIVE_TYPES = new Set([
  'fill_blank',
  'short_answer',
  'analysis',
  'calculation',
  'programming',
  'modeling',
  'material_analysis',
  'code_reading',
  'code_fill',
  'proof',
]);

export const SOURCE_PRIORITY_LABELS: Record<number, string> = {
  1: '老师最新明确考纲',
  2: '老师提供的重点资料',
  3: '最新考试题型与分值',
  4: '历年考试资料',
  5: '课本及普通讲义',
  6: 'AI推断',
};

export interface ScopeRuleRow {
  id: string;
  courseId: string;
  targetType: 'chapter' | 'kp' | 'question_type' | 'question';
  targetId: string;
  targetLabel: string;
  scopeStatus: ScopeStatus;
  allowedTypes: string[];
  excludedTypes: string[];
  sourcePriority: number;
  sourceLabel: string;
  conflictInfo: Array<{ sourceLabel: string; sourcePriority: number; scopeStatus: string; note?: string }>;
  confirmedByUser: boolean;
  notes: string;
  updatedAt: string;
}

export function serializeScopeRule(r: Record<string, unknown>): ScopeRuleRow {
  return {
    id: String(r.id),
    courseId: String(r.course_id),
    targetType: String(r.target_type) as ScopeRuleRow['targetType'],
    targetId: String(r.target_id || ''),
    targetLabel: String(r.target_label || ''),
    scopeStatus: String(r.scope_status || 'normal') as ScopeStatus,
    allowedTypes: safeJsonParse<string[]>(String(r.allowed_types_json || '[]'), []),
    excludedTypes: safeJsonParse<string[]>(String(r.excluded_types_json || '[]'), []),
    sourcePriority: Number(r.source_priority || 5),
    sourceLabel: String(r.source_label || SOURCE_PRIORITY_LABELS[Number(r.source_priority || 5)] || ''),
    conflictInfo: safeJsonParse(String(r.conflict_info_json || '[]'), []),
    confirmedByUser: Boolean(r.confirmed_by_user),
    notes: String(r.notes || ''),
    updatedAt: String(r.updated_at || ''),
  };
}

/**
 * Idempotently sync default exam scope rules for recognized courses (network, uml, stl, xisixiang),
 * linking to existing chapters by regex pattern and never overwriting user-confirmed rules.
 */
export function syncCourseDefaultScopeRules(courseId: string): {
  inserted: number;
  updated: number;
  chaptersUpdated: number;
  questionsTaggedOutOfScope: number;
} {
  const course = db.prepare('SELECT id, name FROM courses WHERE id = ?').get(courseId) as
    | { id: string; name: string }
    | undefined;
  if (!course) throw new Error('课程不存在');

  const profileKey = detectCourseProfile(course.name);
  if (profileKey === 'generic') {
    return { inserted: 0, updated: 0, chaptersUpdated: 0, questionsTaggedOutOfScope: 0 };
  }

  const profile = COURSE_PROFILES[profileKey];
  const chapters = db
    .prepare('SELECT id, idx, title FROM chapters WHERE course_id = ? ORDER BY idx ASC')
    .all(courseId) as Array<{ id: string; idx: number; title: string }>;

  const existingRules = db
    .prepare('SELECT * FROM exam_scope_rules WHERE course_id = ?')
    .all(courseId) as Array<Record<string, unknown>>;

  const existingByKey = new Map<string, Record<string, unknown>>();
  for (const r of existingRules) {
    existingByKey.set(`${r.target_type}:${r.target_id || r.target_label}`, r);
  }

  const now = nowIso();
  let inserted = 0;
  let updated = 0;
  let chaptersUpdated = 0;

  const insertRule = db.prepare(`
    INSERT INTO exam_scope_rules
      (id, course_id, target_type, target_id, target_label, scope_status, allowed_types_json, excluded_types_json, source_priority, source_label, conflict_info_json, confirmed_by_user, notes, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, ?)
  `);

  const updateChapterScope = db.prepare('UPDATE chapters SET scope_status = ?, allowed_types_json = ? WHERE id = ?');

  for (const def of profile.defaultScopeRules) {
    const regex = new RegExp(def.matchPattern, 'i');
    const matchedChapters = def.targetType === 'chapter' ? chapters.filter((c) => regex.test(c.title)) : [];

    if (matchedChapters.length > 0) {
      for (const ch of matchedChapters) {
        const key = `chapter:${ch.id}`;
        const existing = existingByKey.get(key);
        if (!existing) {
          insertRule.run(
            uid(),
            courseId,
            'chapter',
            ch.id,
            ch.title,
            def.scopeStatus,
            JSON.stringify(def.allowedTypes || []),
            JSON.stringify(def.excludedTypes || []),
            def.sourcePriority,
            def.sourceLabel,
            def.notes,
            now
          );
          inserted += 1;
        } else if (!existing.confirmed_by_user && Number(existing.source_priority) >= def.sourcePriority) {
          // Record conflict if different scope status existed from lower priority
          const conflicts = safeJsonParse<Array<Record<string, unknown>>>(String(existing.conflict_info_json || '[]'), []);
          if (existing.scope_status !== def.scopeStatus) {
            conflicts.push({
              sourceLabel: existing.source_label,
              sourcePriority: existing.source_priority,
              scopeStatus: existing.scope_status,
              note: existing.notes,
            });
          }
          db.prepare(`
            UPDATE exam_scope_rules
            SET scope_status = ?, allowed_types_json = ?, excluded_types_json = ?, source_priority = ?, source_label = ?, conflict_info_json = ?, notes = ?, updated_at = ?
            WHERE id = ?
          `).run(
            def.scopeStatus,
            JSON.stringify(def.allowedTypes || []),
            JSON.stringify(def.excludedTypes || []),
            def.sourcePriority,
            def.sourceLabel,
            JSON.stringify(conflicts),
            def.notes,
            now,
            String(existing.id)
          );
          updated += 1;
        }
        updateChapterScope.run(def.scopeStatus, JSON.stringify(def.allowedTypes || []), ch.id);
        chaptersUpdated += 1;
      }
    } else {
      // Save label-based rule even if textbook chapters haven't been uploaded yet
      const key = `${def.targetType}:${def.targetLabel}`;
      if (!existingByKey.has(key)) {
        insertRule.run(
          uid(),
          courseId,
          def.targetType,
          '',
          def.targetLabel,
          def.scopeStatus,
          JSON.stringify(def.allowedTypes || []),
          JSON.stringify(def.excludedTypes || []),
          def.sourcePriority,
          def.sourceLabel,
          def.notes,
          now
        );
        inserted += 1;
      }
    }
  }

  // Also apply scope filtering to questions in this course
  const questionsTaggedOutOfScope = applyScopeRulesToCourseQuestions(courseId);
  return { inserted, updated, chaptersUpdated, questionsTaggedOutOfScope };
}

/**
 * Re-evaluate all questions' `scope_status` in a course against chapter rules, KP rules, and course profile rules.
 * Never deletes out-of-scope questions — marks them `out_of_scope` so default drills/mock exams exclude them cleanly!
 */
export function applyScopeRulesToCourseQuestions(courseId: string): number {
  const course = db.prepare('SELECT name FROM courses WHERE id = ?').get(courseId) as { name: string } | undefined;
  const profileKey = detectCourseProfile(course?.name || '');

  const chapterMap = new Map<string, { scopeStatus: ScopeStatus; allowedTypes: string[] }>();
  const chRows = db
    .prepare('SELECT id, scope_status, allowed_types_json FROM chapters WHERE course_id = ?')
    .all(courseId) as Array<{ id: string; scope_status: string; allowed_types_json: string }>;
  for (const ch of chRows) {
    chapterMap.set(ch.id, {
      scopeStatus: (ch.scope_status || 'normal') as ScopeStatus,
      allowedTypes: safeJsonParse<string[]>(ch.allowed_types_json, []),
    });
  }

  const kpMap = new Map<string, { scopeStatus: ScopeStatus; allowedTypes: string[] }>();
  const kpRows = db
    .prepare('SELECT id, scope_status, allowed_types_json FROM knowledge_points WHERE course_id = ?')
    .all(courseId) as Array<{ id: string; scope_status: string; allowed_types_json: string }>;
  for (const kp of kpRows) {
    kpMap.set(kp.id, {
      scopeStatus: (kp.scope_status || 'normal') as ScopeStatus,
      allowedTypes: safeJsonParse<string[]>(kp.allowed_types_json, []),
    });
  }

  // Map question_id -> confirmed kp_ids
  const qKpLinks = new Map<string, string[]>();
  const linkRows = db
    .prepare(`
      SELECT qkp.question_id, qkp.kp_id
      FROM question_knowledge_points qkp
      JOIN questions q ON qkp.question_id = q.id
      WHERE q.course_id = ? AND qkp.status = 'confirmed'
    `)
    .all(courseId) as Array<{ question_id: string; kp_id: string }>;
  for (const l of linkRows) {
    const arr = qKpLinks.get(l.question_id) || [];
    arr.push(l.kp_id);
    qKpLinks.set(l.question_id, arr);
  }

  const questions = db
    .prepare('SELECT id, chapter_id, type, stem, tags_json, scope_status FROM questions WHERE course_id = ?')
    .all(courseId) as Array<{
      id: string;
      chapter_id: string | null;
      type: string;
      stem: string;
      tags_json: string;
      scope_status: string;
    }>;

  const updateQ = db.prepare('UPDATE questions SET scope_status = ? WHERE id = ?');
  let outOfScopeCount = 0;

  db.exec('BEGIN TRANSACTION');
  try {
    for (const q of questions) {
      let nextScope = 'in_scope';

      // 1. Check chapter scope rule
      if (q.chapter_id && chapterMap.has(q.chapter_id)) {
        const ch = chapterMap.get(q.chapter_id)!;
        if (ch.scopeStatus === 'excluded') {
          nextScope = 'out_of_scope';
        } else if (ch.scopeStatus === 'objective_only' && !OBJECTIVE_TYPES.has(q.type)) {
          nextScope = 'out_of_scope';
        } else if (ch.scopeStatus === 'subjective_only' && !SUBJECTIVE_TYPES.has(q.type)) {
          nextScope = 'out_of_scope';
        } else if (ch.allowedTypes.length > 0 && !ch.allowedTypes.includes(q.type)) {
          nextScope = 'out_of_scope';
        }
      }

      // 2. Check linked KP scope rules (if ALL confirmed KPs forbid this question/type)
      if (nextScope === 'in_scope') {
        const kpIds = qKpLinks.get(q.id) || [];
        if (kpIds.length > 0) {
          const allExcluded = kpIds.every((id) => kpMap.get(id)?.scopeStatus === 'excluded');
          const allObjectiveOnly = kpIds.every((id) => kpMap.get(id)?.scopeStatus === 'objective_only');
          const allSubjectiveOnly = kpIds.every((id) => kpMap.get(id)?.scopeStatus === 'subjective_only');

          if (allExcluded) nextScope = 'out_of_scope';
          else if (allObjectiveOnly && !OBJECTIVE_TYPES.has(q.type)) nextScope = 'out_of_scope';
          else if (allSubjectiveOnly && !SUBJECTIVE_TYPES.has(q.type)) nextScope = 'out_of_scope';
        }
      }

      // 3. Course-specific strict content guardrails (even when chapter_id is null on historical questions!)
      if (nextScope === 'in_scope') {
        const text = `${q.stem} ${q.tags_json}`;
        if (profileKey === 'network') {
          if (/第\s*[789七八九十]\s*章|网络安全|数字签名|对称密钥|公钥密码|RSA|AES|DES|防火墙|入侵检测|流媒体|RTP|RTCP|RTSP|Wi-?Fi\s*6|蜂窝移动|4G|5G/.test(text)) {
            nextScope = 'out_of_scope';
          }
        } else if (profileKey === 'uml') {
          if (!OBJECTIVE_TYPES.has(q.type) && /组件图|构件图|部署图|配置图|包图/.test(q.stem) && !/用例图|类图|顺序图|状态图|活动图/.test(q.stem)) {
            nextScope = 'out_of_scope';
          }
        } else if (profileKey === 'xisixiang') {
          if (!OBJECTIVE_TYPES.has(q.type) && /第\s*(?:1[3-7]|十[三四五六七])\s*[章讲]/.test(text)) {
            nextScope = 'out_of_scope';
          }
        }
      }

      if (nextScope === 'out_of_scope') outOfScopeCount += 1;
      if (q.scope_status !== nextScope) {
        updateQ.run(nextScope, q.id);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return outOfScopeCount;
}

/**
 * Check whether a specific question is allowed in a given question-type slot under exam scope rules.
 */
export function isQuestionAllowedInExamSlot(
  courseId: string,
  question: { id: string; chapterId?: string | null; type: string; scopeStatus?: string },
  slotType: string
): boolean {
  if (question.scopeStatus === 'out_of_scope') return false;
  if (question.type !== slotType) return false;

  if (question.chapterId) {
    const ch = db
      .prepare('SELECT scope_status, allowed_types_json FROM chapters WHERE id = ? AND course_id = ?')
      .get(question.chapterId, courseId) as { scope_status: string; allowed_types_json: string } | undefined;
    if (ch) {
      if (ch.scope_status === 'excluded') return false;
      if (ch.scope_status === 'objective_only' && !OBJECTIVE_TYPES.has(slotType)) return false;
      if (ch.scope_status === 'subjective_only' && !SUBJECTIVE_TYPES.has(slotType)) return false;
      const allowed = safeJsonParse<string[]>(ch.allowed_types_json, []);
      if (allowed.length > 0 && !allowed.includes(slotType)) return false;
    }
  }

  const kpScopes = db
    .prepare(`
      SELECT kp.scope_status, kp.allowed_types_json
      FROM question_knowledge_points qkp
      JOIN knowledge_points kp ON qkp.kp_id = kp.id
      WHERE qkp.question_id = ? AND qkp.status = 'confirmed'
    `)
    .all(question.id) as Array<{ scope_status: string; allowed_types_json: string }>;

  if (kpScopes.length > 0) {
    if (kpScopes.every((k) => k.scope_status === 'excluded')) return false;
    if (kpScopes.every((k) => k.scope_status === 'objective_only') && !OBJECTIVE_TYPES.has(slotType)) return false;
    if (kpScopes.every((k) => k.scope_status === 'subjective_only') && !SUBJECTIVE_TYPES.has(slotType)) return false;
  }

  return true;
}

/**
 * Return concise exam scope rules text to inject into AI generation prompts so AI never generates out-of-scope items!
 */
export function buildScopePromptInstruction(courseId: string, requestedType?: string): string {
  const course = db.prepare('SELECT name, exam_scope_summary FROM courses WHERE id = ?').get(courseId) as
    | { name: string; exam_scope_summary?: string }
    | undefined;
  const rules = db
    .prepare('SELECT target_label, scope_status, notes FROM exam_scope_rules WHERE course_id = ? ORDER BY source_priority ASC')
    .all(courseId) as Array<{ target_label: string; scope_status: string; notes: string }>;

  const lines: string[] = [];
  if (course?.exam_scope_summary) {
    lines.push(`课程总考纲范围：${course.exam_scope_summary}`);
  }
  const excluded = rules.filter((r) => r.scope_status === 'excluded').map((r) => r.target_label);
  const objOnly = rules.filter((r) => r.scope_status === 'objective_only').map((r) => r.target_label);
  const mustExam = rules.filter((r) => r.scope_status === 'must_exam').map((r) => r.target_label);

  if (mustExam.length > 0) lines.push(`必考重点：${mustExam.slice(0, 10).join('、')}`);
  if (excluded.length > 0) lines.push(`【严格禁止出题的超纲范围】：${excluded.join('、')}`);
  if (objOnly.length > 0 && requestedType && !OBJECTIVE_TYPES.has(requestedType)) {
    lines.push(`【仅考客观题、禁止出当前主观/建模/分析题型的章节】：${objOnly.join('、')}`);
  }
  return lines.join('\n');
}

/**
 * Public domain query returning serialized exam scope rules for a course.
 */
export function listCourseScopeRules(courseId: string): ScopeRuleRow[] {
  const rows = db
    .prepare('SELECT * FROM exam_scope_rules WHERE course_id = ? ORDER BY source_priority ASC, updated_at DESC')
    .all(courseId) as Array<Record<string, unknown>>;
  return rows.map(serializeScopeRule);
}
