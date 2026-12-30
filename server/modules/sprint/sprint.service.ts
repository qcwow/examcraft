import type { AuthUser } from '../../../shared/contracts/index.ts';
import { db } from '../../db.ts';
import {
  assertCourseAccess,
  getEffectiveCourseConfigForUser,
  getEffectiveExamDateForUser,
  materialVisibilitySql,
} from '../../services/coursePermissions.ts';
import { detectCourseProfile } from '../../services/courseProfiles.ts';
import { getMasteryDetailFromRow } from '../../services/mastery.ts';
import { getSpecialtiesForProfile } from '../../services/specialtyPacks.ts';
import { computeDaysUntilShanghai } from '../../services/time.ts';

export function getSprintPackageForUser(user: AuthUser, courseId: string, requestedMode = 'auto') {
  const userId = user.id;
  const courseRow = assertCourseAccess(user, courseId);
  const course = courseRow as unknown as Record<string, unknown>;
  const effectiveConfig = getEffectiveCourseConfigForUser(userId, courseRow);
  const effectiveExamDate = getEffectiveExamDateForUser(userId, courseId) || effectiveConfig.examDate;
  const effectiveScopeSummary = effectiveConfig.examScopeSummary;
  const effectiveTargetScore = effectiveConfig.targetScore;

  const daysLeft = computeDaysUntilShanghai(effectiveExamDate);
  const effectiveMode: '7d' | '3d' | '1d' | '2h' =
    requestedMode === '7d' || requestedMode === '3d' || requestedMode === '1d' || requestedMode === '2h'
      ? requestedMode
      : daysLeft !== null && daysLeft <= 1
        ? '1d'
        : daysLeft !== null && daysLeft <= 3
          ? '3d'
          : '7d';

  const profileKey = detectCourseProfile(String(course.name));
  const specialties = getSpecialtiesForProfile(profileKey);

  const allKps = db
    .prepare(`
      SELECT kp.id, kp.name, kp.summary, kp.formulas, kp.textbook_ref, kp.scope_status, kp.importance,
             c.title AS chapter_title,
             ukm.kp_id AS ukm_kp_id, ukm.user_id,
             COALESCE(ukm.mastery_level, 0) AS mastery_level,
             COALESCE(ukm.mastery_status, 'unlearned') AS mastery_status,
             COALESCE(ukm.mastery_detail_json, '{}') AS mastery_detail_json,
             COALESCE(ukm.coverage_rate, 0) AS coverage_rate,
             COALESCE(ukm.accuracy_rate, 0) AS accuracy_rate,
             COALESCE(ukm.practiced_count, 0) AS practiced_count,
             COALESCE(ukm.wrong_count, 0) AS wrong_count,
             COALESCE(ukm.consecutive_correct, 0) AS consecutive_correct,
             COALESCE(ukm.distinct_questions_practiced, 0) AS distinct_questions_practiced,
             COALESCE(ukm.total_effective_attempts, 0) AS total_effective_attempts
      FROM knowledge_points kp
      LEFT JOIN user_kp_mastery ukm ON kp.id = ukm.kp_id AND ukm.user_id = ?
      LEFT JOIN chapters c ON kp.chapter_id = c.id
      WHERE kp.course_id = ? AND kp.scope_status != 'excluded'
      ORDER BY CASE kp.scope_status WHEN 'must_exam' THEN 1 WHEN 'high_freq' THEN 2 ELSE 3 END,
               COALESCE(ukm.mastery_level, 0) ASC
    `)
    .all(userId, courseId) as Array<Record<string, unknown>>;

  const mustKps = allKps.filter((k) => k.scope_status === 'must_exam' || k.importance === 'high');
  const unmasteredImportant = mustKps.filter((k) => Number(k.mastery_level || 0) < 70);
  const formulaKps = allKps.filter((k) => String(k.formulas || '').trim().length > 0);

  const personalMistakes = db
    .prepare(`
      SELECT mr.wrong_count, mr.error_category, mr.error_reason, mr.status, q.id AS question_id, q.type, q.stem, q.answer, q.concise_answer, q.common_mistake
      FROM mistake_records mr
      JOIN questions q ON mr.question_id = q.id
      WHERE mr.user_id = ? AND mr.course_id = ? AND mr.status != 'graduated'
      ORDER BY mr.wrong_count DESC, mr.last_wrong_at DESC
      LIMIT ?
    `)
    .all(userId, courseId, effectiveMode === '2h' ? 8 : effectiveMode === '1d' ? 15 : 25) as Array<
    Record<string, unknown>
  >;

  const highFreqPastExams = db
    .prepare(`
      SELECT id, type, stem, answer, concise_answer, common_mistake, source_basis, is_ai_generated
      FROM questions
      WHERE course_id = ? AND scope_status != 'out_of_scope' AND source = 'extracted_past_exam'
        AND (owner_user_id IS NULL OR owner_user_id = ?)
      ORDER BY CASE WHEN type IN ('calculation','proof','modeling','material_analysis','code_reading','short_answer') THEN 1 ELSE 2 END
      LIMIT ?
    `)
    .all(courseId, userId, effectiveMode === '2h' ? 6 : effectiveMode === '1d' ? 12 : 20) as Array<
    Record<string, unknown>
  >;

  const matVis = materialVisibilitySql('', userId);
  const keyPointMaterials = db
    .prepare(
      `SELECT title, substr(raw_text, 1, 1500) AS excerpt FROM materials WHERE course_id = ? AND category = 'key_points' AND ${matVis.clause} ORDER BY created_at DESC LIMIT 3`
    )
    .all(courseId, ...matVis.params) as Array<{ title: string; excerpt: string }>;

  const modeMeta: Record<string, { title: string; focus: string; maxItems: number }> = {
    '7d': { title: '考前 7 天全面攻坚模式', focus: '补齐未掌握必考点 + 专题计算/建模/代码刷透 + 整套模拟卷检验', maxItems: 25 },
    '3d': { title: '考前 3 天高频提分模式', focus: '锁定高频必考 + 强攻历史错题 + 简答/材料分析模板背诵', maxItems: 16 },
    '1d': { title: '考前最后 1 天保分聚焦模式', focus: '只看未掌握必考点、必背清单、核心公式、答题模板与个人错题', maxItems: 10 },
    '2h': { title: '考前 2 小时极速速览模式', focus: '一页纸核心公式、高频易错陷阱、考场答题模板与 Top 8 个人错题', maxItems: 6 },
  };

  const meta = modeMeta[effectiveMode];
  const kpSlice = mustKps.slice(0, meta.maxItems);

  const onePageLines: string[] = [
    `# 《${course.name}》${meta.title} · 一页纸速记版（${user.displayName || ''} 专属）`,
    `> 考试日期：${effectiveExamDate || '未设置'}${daysLeft !== null ? `（距考试 ${daysLeft} 天）` : ''} ｜ 目标分：${effectiveTargetScore} 分 ｜ 范围：${effectiveScopeSummary || '以已确认考纲为准'}`,
    `> 冲刺策略：${meta.focus}`,
    '',
    '## 一、必考核心清单与个人未掌握预警',
    ...kpSlice.map((k) => {
      const m = getMasteryDetailFromRow(k);
      const warn = m.masteryLevel < 65 ? ' ⚠️待补强' : ' ✅';
      return `- **${k.name}**（掌握度 ${m.masteryLevel}%${warn}）：${k.summary || '参见章节精讲'}`;
    }),
  ];

  if (formulaKps.length > 0 || specialties.some((s) => s.coreFormulas)) {
    onePageLines.push('', '## 二、必会公式与单位提醒');
    for (const fk of formulaKps) {
      onePageLines.push(`- **${fk.name}**：${fk.formulas}`);
    }
    for (const sp of specialties.filter((s) => s.coreFormulas)) {
      onePageLines.push(`### ${sp.title}`, sp.coreFormulas || '', ...(sp.unitReminders || []).map((u) => `  - ⚠️ ${u}`));
    }
  }

  if (specialties.length > 0) {
    onePageLines.push('', '## 三、高频解题步骤与易错避坑');
    for (const sp of specialties.slice(0, effectiveMode === '2h' ? 5 : 10)) {
      onePageLines.push(`- **${sp.title}**：${sp.solvingSteps.slice(0, 2).join('；')}｜*易错：${sp.commonMistakes[0] || ''}*`);
    }
  }

  if (personalMistakes.length > 0) {
    onePageLines.push('', `## 四、个人高频历史错题（共 ${personalMistakes.length} 题）`);
    personalMistakes.slice(0, 8).forEach((m, idx) => {
      onePageLines.push(
        `${idx + 1}. [错 ${m.wrong_count} 次] ${String(m.stem).replace(/\n+/g, ' ').slice(0, 90)} → **答案**：${String(m.concise_answer || m.answer).slice(0, 80)}`
      );
    });
  } else {
    onePageLines.push('', '## 四、个人历史错题', '- 暂无未攻克错题记录（请先完成模拟考或专项刷题以沉淀个性化错题）。');
  }

  return {
    courseId,
    courseName: String(course.name),
    examDate: effectiveExamDate,
    courseDefaultExamDate: String(course.exam_date || ''),
    targetScore: effectiveTargetScore,
    priority: effectiveConfig.priority,
    isPinned: effectiveConfig.isPinned,
    daysLeft,
    mode: effectiveMode,
    modeTitle: meta.title,
    modeFocus: meta.focus,
    examScopeSummary: effectiveScopeSummary,
    mustKnowList: kpSlice.map((k) => ({
      id: String(k.id),
      name: String(k.name),
      summary: String(k.summary || ''),
      formulas: String(k.formulas || ''),
      textbookRef: String(k.textbook_ref || ''),
      scopeStatus: String(k.scope_status || 'normal'),
      mastery: getMasteryDetailFromRow(k),
    })),
    unmasteredImportant: unmasteredImportant.slice(0, 12).map((k) => ({
      id: String(k.id),
      name: String(k.name),
      masteryLevel: Number(k.mastery_level || 0),
      masteryStatus: String(k.mastery_status || 'unlearned'),
      summary: String(k.summary || ''),
    })),
    formulas: formulaKps.map((k) => ({
      name: String(k.name),
      formulas: String(k.formulas),
      ref: String(k.textbook_ref || ''),
    })),
    templatesAndPitfalls: specialties.map((s) => ({
      id: s.id,
      title: s.title,
      badge: s.badge,
      coreFormulas: s.coreFormulas || '',
      solvingSteps: s.solvingSteps,
      workedExample: s.workedExample || null,
      unitReminders: s.unitReminders || [],
      commonMistakes: s.commonMistakes,
    })),
    highFreqPastExams: highFreqPastExams.map((q) => ({
      id: String(q.id),
      type: String(q.type),
      stem: String(q.stem),
      answer: String(q.concise_answer || q.answer),
      commonMistake: String(q.common_mistake || ''),
      sourceBasis: String(q.source_basis || '历年真题/考纲精选'),
      isAiGenerated: Boolean(q.is_ai_generated),
    })),
    personalMistakes: personalMistakes.map((m) => ({
      questionId: String(m.question_id),
      type: String(m.type),
      wrongCount: Number(m.wrong_count),
      errorCategory: String(m.error_category),
      errorReason: String(m.error_reason || ''),
      stem: String(m.stem),
      answer: String(m.concise_answer || m.answer),
    })),
    teacherKeyMaterials: keyPointMaterials,
    onePageMarkdown: onePageLines.join('\n'),
  };
}
