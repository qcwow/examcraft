import crypto from 'node:crypto';
import { db, safeJsonParse, DEFAULT_BLUEPRINT, type ExamBlueprint } from '../db.ts';
import {
  scanQuestionBankChoiceQuality,
  type ChoiceAnomalyCategory,
  type ChoiceQualityAuditItem,
} from './choiceOptionQuality.ts';
import { scanMissingImageQuestions, type MissingImageAuditItem } from './questionMedia.service.ts';
import { normalizeTerm } from './kpMatcher.ts';
import { detectCourseProfile } from './courseProfiles.ts';

export interface BankHealthReport {
  courseId: string;
  courseName: string;
  profileKey: string;
  totalQuestions: number;
  publicQuestionCount: number;
  privateQuestionCount: number;
  inScopeQuestions: number;
  outOfScopeQuestions: number;
  disabledQuestions: number;
  verifiedCount: number;
  pastExamCount: number;
  aiGeneratedCount: number;
  completenessScore: number | null; // 0-100, null when empty bank -> UI shows "暂无数据"
  completenessBreakdown: {
    mockReadinessPct: number;
    targetReadinessPct: number;
    kpCoveragePct: number;
    formula: string;
  };
  typeGaps: Array<{
    type: string;
    label: string;
    blueprintCount: number;
    recommendedBankTarget: number;
    availableInScope: number;
    gapForOneMock: number;
    gapForTarget: number;
  }>;
  underPopulatedChapters: Array<{
    chapterId: string;
    title: string;
    scopeStatus: string;
    questionCount: number;
  }>;
  emptyMustExamKPs: Array<{
    kpId: string;
    name: string;
    scopeStatus: string;
    importance: string;
  }>;
  overPopulatedKPs: Array<{
    kpId: string;
    name: string;
    questionCount: number;
  }>;
  duplicateGroups: Array<{
    stemHash: string;
    stemPreview: string;
    questionIds: string[];
    count: number;
  }>;
  missingAnswerOrExplanation: Array<{
    questionId: string;
    type: string;
    stemPreview: string;
    missingAnswer: boolean;
    missingExplanation: boolean;
  }>;
  misclassifiedQuestions: Array<{
    questionId: string;
    currentType: string;
    suggestedType: string;
    reason: string;
    stemPreview: string;
  }>;
  missingImageQuestions: Array<{
    questionId: string;
    type: string;
    stemPreview: string;
  }>;
  missingImageSummary: {
    hasMediaCount: number;
    needsImageCount: number;
    textCompleteWithDiagramTermsCount: number;
    reviewRecommendedCount: number;
    autoRecoverableCount: number;
    manualUploadNeededCount: number;
  };
  missingImageAuditItems: MissingImageAuditItem[];
  choiceQualitySummary: {
    totalChoiceQuestions: number;
    anomalyCount: number;
    autoRepairableCount: number;
    manualReviewCount: number;
    breakdownByCategory: Record<ChoiceAnomalyCategory, number>;
  };
  choiceQualityIssues: ChoiceQualityAuditItem[];
  estimatedFillCost: {
    totalRecommendedNew: number;
    estimatedTokens: number;
    estimatedCostCny: number;
  };
}

export function computeStemHash(stem: string): string {
  const norm = normalizeTerm(stem).slice(0, 180);
  return crypto.createHash('md5').update(norm).digest('hex').slice(0, 16);
}

const RECOMMENDED_TARGETS_BY_PROFILE: Record<string, Record<string, number>> = {
  network: { single_choice: 120, fill_blank: 60, true_false: 60, calculation: 70 },
  uml: { single_choice: 100, true_false: 80, short_answer: 40, modeling: 25 },
  stl: { single_choice: 80, code_reading: 50, code_fill: 30, programming: 20 },
  xisixiang: { single_choice: 150, multiple_choice: 60, short_answer: 45, material_analysis: 20 },
  optimization: { short_answer: 30, calculation: 30, proof: 20 },
};

export function analyzeBankHealth(courseId: string, userId?: string): BankHealthReport {
  const course = db
    .prepare('SELECT id, name, exam_blueprint FROM courses WHERE id = ?')
    .get(courseId) as { id: string; name: string; exam_blueprint: string } | undefined;
  if (!course) throw new Error('课程不存在');

  const profileKey = detectCourseProfile(course.name);
  const bp = safeJsonParse<ExamBlueprint>(course.exam_blueprint, DEFAULT_BLUEPRINT);

  // Strict multi-account isolation: visible public bank (+ current user's own private bank if userId given)
  const visSql = userId ? '(owner_user_id IS NULL OR owner_user_id = ?)' : 'owner_user_id IS NULL';
  const visParams = userId ? [courseId, userId] : [courseId];

  const questions = db
    .prepare(`SELECT * FROM questions WHERE course_id = ? AND ${visSql}`)
    .all(...visParams) as Array<Record<string, unknown>>;

  let publicQuestionCount = 0;
  let privateQuestionCount = 0;
  let inScopeQuestions = 0;
  let outOfScopeQuestions = 0;
  let disabledQuestions = 0;
  let verifiedCount = 0;
  let pastExamCount = 0;
  let aiGeneratedCount = 0;

  const typeCountsInScope = new Map<string, number>();
  const hashGroups = new Map<string, Array<{ id: string; stem: string }>>();
  const missingAnswerOrExplanation: BankHealthReport['missingAnswerOrExplanation'] = [];
  const misclassifiedQuestions: BankHealthReport['misclassifiedQuestions'] = [];
  const missingImageQuestions: BankHealthReport['missingImageQuestions'] = [];

  for (const q of questions) {
    const id = String(q.id);
    const type = String(q.type);
    const stem = String(q.stem || '');
    const answer = String(q.answer || '').trim();
    const explanation = String(q.explanation || '').trim();
    const options = safeJsonParse<string[]>(String(q.options_json || '[]'), []);
    const scopeStatus = String(q.scope_status || 'in_scope');
    const qualityStatus = String(q.quality_status || 'unverified');
    const isAi = Boolean(q.is_ai_generated) || q.source === 'generated' || q.source === 'variant';

    if (q.owner_user_id) privateQuestionCount++;
    else publicQuestionCount++;

    if (qualityStatus === 'disabled') {
      disabledQuestions++;
      continue;
    }

    if (scopeStatus === 'out_of_scope') outOfScopeQuestions++;
    else {
      inScopeQuestions++;
      typeCountsInScope.set(type, (typeCountsInScope.get(type) || 0) + 1);
    }

    if (q.verified_status === 'human_verified') verifiedCount++;
    if (q.source === 'extracted_past_exam') pastExamCount++;
    if (isAi) aiGeneratedCount++;

    // Duplicate detection via normalized stem hash
    const hash = computeStemHash(stem);
    const grp = hashGroups.get(hash) || [];
    grp.push({ id, stem });
    hashGroups.set(hash, grp);

    // Missing answer / explanation
    if (!answer || explanation.length < 8) {
      missingAnswerOrExplanation.push({
        questionId: id,
        type,
        stemPreview: stem.slice(0, 90),
        missingAnswer: !answer,
        missingExplanation: explanation.length < 8,
      });
    }

    // Misclassification heuristics
    if ((type === 'single_choice' || type === 'multiple_choice') && options.length < 2) {
      misclassifiedQuestions.push({
        questionId: id,
        currentType: type,
        suggestedType: 'short_answer',
        reason: '选择题缺少选项（不足2个）',
        stemPreview: stem.slice(0, 90),
      });
    } else if (type === 'short_answer') {
      if (/^[A-D]$/.test(answer) && (options.length >= 2 || /A[.、\s].+B[.、\s]/.test(stem))) {
        misclassifiedQuestions.push({
          questionId: id,
          currentType: type,
          suggestedType: 'single_choice',
          reason: '答案与题干结构为单选题，误分类为简答',
          stemPreview: stem.slice(0, 90),
        });
      } else if (/^(正确|错误|对|错|T|F|True|False)$/i.test(answer)) {
        misclassifiedQuestions.push({
          questionId: id,
          currentType: type,
          suggestedType: 'true_false',
          reason: '答案为正误判断，误分类为简答',
          stemPreview: stem.slice(0, 90),
        });
      } else if (profileKey === 'uml' && /(画出|绘制|建立).{0,10}(用例图|类图|状态图|活动图|顺序图|时序图)/.test(stem)) {
        misclassifiedQuestions.push({
          questionId: id,
          currentType: type,
          suggestedType: 'modeling',
          reason: 'UML 画图建模题建议归入独立「分析建模题」题型',
          stemPreview: stem.slice(0, 90),
        });
      } else if (profileKey === 'stl' && /(写出.{0,8}(运行结果|输出结果)|程序的输出)/.test(stem)) {
        misclassifiedQuestions.push({
          questionId: id,
          currentType: type,
          suggestedType: 'code_reading',
          reason: '程序阅读写结果题建议归入「程序阅读写结果」专项',
          stemPreview: stem.slice(0, 90),
        });
      } else if (profileKey === 'optimization' && /(证明[：:，,\s]|试证|求证)/.test(stem)) {
        misclassifiedQuestions.push({
          questionId: id,
          currentType: type,
          suggestedType: 'proof',
          reason: '数学证明题建议归入独立「证明题」题型',
          stemPreview: stem.slice(0, 90),
        });
      }
    }

    // Missing image / diagram reference check
    const refDiagram = String(q.reference_diagram_code || '').trim();
    if (
      /(如图|下图|见图|图\s*\d+[-–]\d+|根据图示|如下所示的拓扑)/.test(stem) &&
      !stem.includes('![') &&
      !stem.includes('```mermaid') &&
      !refDiagram
    ) {
      missingImageQuestions.push({
        questionId: id,
        type,
        stemPreview: stem.slice(0, 90),
      });
    }
  }

  // Type gaps vs blueprint & recommended targets
  const targetMap = RECOMMENDED_TARGETS_BY_PROFILE[profileKey] || {};
  const seenTypes = new Set<string>();
  const typeGaps: BankHealthReport['typeGaps'] = [];

  for (const sec of bp.sections) {
    seenTypes.add(sec.type);
    const available = typeCountsInScope.get(sec.type) || 0;
    const target = Math.max(sec.count * 3, targetMap[sec.type] || sec.count * 3);
    typeGaps.push({
      type: sec.type,
      label: sec.label,
      blueprintCount: sec.count,
      recommendedBankTarget: target,
      availableInScope: available,
      gapForOneMock: Math.max(0, sec.count - available),
      gapForTarget: Math.max(0, target - available),
    });
  }
  // Include extra recommended specialty types (e.g. STL code_fill) even if not a separate blueprint section
  for (const [t, target] of Object.entries(targetMap)) {
    if (!seenTypes.has(t)) {
      const available = typeCountsInScope.get(t) || 0;
      typeGaps.push({
        type: t,
        label: t === 'code_fill' ? '程序填空题' : t,
        blueprintCount: 0,
        recommendedBankTarget: target,
        availableInScope: available,
        gapForOneMock: 0,
        gapForTarget: Math.max(0, target - available),
      });
    }
  }

  // Chapters with few questions (isolated to visible valid questions)
  const chapterVisSql = userId ? '(q.owner_user_id IS NULL OR q.owner_user_id = ?)' : 'q.owner_user_id IS NULL';
  const chapterRows = db
    .prepare(`
      SELECT c.id, c.title, c.scope_status,
             (SELECT COUNT(*) FROM questions q
              WHERE q.chapter_id = c.id
                AND COALESCE(q.scope_status, 'in_scope') != 'out_of_scope'
                AND COALESCE(q.quality_status, 'unverified') != 'disabled'
                AND ${chapterVisSql}) AS q_cnt
      FROM chapters c
      WHERE c.course_id = ? AND c.scope_status != 'excluded'
      ORDER BY c.idx ASC
    `)
    .all(...(userId ? [userId, courseId] : [courseId])) as Array<{ id: string; title: string; scope_status: string; q_cnt: number }>;

  const underPopulatedChapters = chapterRows
    .filter((c) => c.q_cnt < 5)
    .map((c) => ({
      chapterId: c.id,
      title: c.title,
      scopeStatus: c.scope_status,
      questionCount: c.q_cnt,
    }));

  // KPs with 0 valid confirmed questions vs over-populated KPs (strictly isolated)
  const kpCounts = db
    .prepare(`
      SELECT kp.id, kp.name, kp.scope_status, kp.importance,
             COUNT(DISTINCT CASE
               WHEN qkp.status = 'confirmed'
                AND COALESCE(q.scope_status, 'in_scope') != 'out_of_scope'
                AND COALESCE(q.quality_status, 'unverified') != 'disabled'
                AND ${chapterVisSql}
               THEN qkp.question_id
             END) AS q_cnt
      FROM knowledge_points kp
      LEFT JOIN question_knowledge_points qkp ON kp.id = qkp.kp_id
      LEFT JOIN questions q ON qkp.question_id = q.id
      WHERE kp.course_id = ?
      GROUP BY kp.id
    `)
    .all(...(userId ? [userId, courseId] : [courseId])) as Array<{ id: string; name: string; scope_status: string; importance: string; q_cnt: number }>;

  const emptyMustExamKPs = kpCounts
    .filter((k) => k.q_cnt === 0 && (k.scope_status === 'must_exam' || k.importance === 'high'))
    .map((k) => ({ kpId: k.id, name: k.name, scopeStatus: k.scope_status, importance: k.importance }));

  const overPopulatedKPs = kpCounts
    .filter((k) => k.q_cnt >= 120)
    .sort((a, b) => b.q_cnt - a.q_cnt)
    .map((k) => ({ kpId: k.id, name: k.name, questionCount: k.q_cnt }));

  const duplicateGroups = Array.from(hashGroups.entries())
    .filter(([, arr]) => arr.length > 1)
    .map(([stemHash, arr]) => ({
      stemHash,
      stemPreview: arr[0].stem.slice(0, 90),
      questionIds: arr.map((a) => a.id),
      count: arr.length,
    }))
    .slice(0, 50);

  // Completeness score: weighted blend of mock-exam readiness (60%) + target coverage (25%) + KP coverage (15%)
  // Returns null when empty bank (0 valid in-scope questions) so UI renders "暂无数据"
  const bpTotal = typeGaps.reduce((s, g) => s + g.blueprintCount, 0);
  const bpReady = typeGaps.reduce((s, g) => s + Math.min(g.blueprintCount, g.availableInScope), 0);
  const mockReadiness = bpTotal > 0 ? bpReady / bpTotal : 0;

  const targetTotal = typeGaps.reduce((s, g) => s + g.recommendedBankTarget, 0);
  const targetReady = typeGaps.reduce((s, g) => s + Math.min(g.recommendedBankTarget, g.availableInScope), 0);
  const targetReadiness = targetTotal > 0 ? targetReady / targetTotal : 0;

  const highKps = kpCounts.filter((k) => k.scope_status === 'must_exam' || k.importance === 'high');
  const kpCoverage = highKps.length > 0 ? (highKps.length - emptyMustExamKPs.length) / highKps.length : 0;

  const completenessScore =
    inScopeQuestions === 0
      ? null
      : Math.round((mockReadiness * 0.6 + targetReadiness * 0.25 + kpCoverage * 0.15) * 100);
  const completenessBreakdown = {
    mockReadinessPct: Math.round(mockReadiness * 100),
    targetReadinessPct: Math.round(targetReadiness * 100),
    kpCoveragePct: Math.round(kpCoverage * 100),
    formula: '模考组卷能力 60% + 专项目标储备 25% + 重点知识点覆盖 15%',
  };

  const totalRecommendedNew = typeGaps.reduce((s, g) => s + g.gapForTarget, 0);
  // Rough token estimate (~650 tokens per generated question including prompt amortized)
  const estimatedTokens = totalRecommendedNew * 650;
  // ~0.002 CNY per 1k tokens average (e.g. deepseek-chat)
  const estimatedCostCny = Number(((estimatedTokens / 1000) * 0.003).toFixed(2));

  const choiceScan = scanQuestionBankChoiceQuality({ courseId });
  const missingImgScan = scanMissingImageQuestions({ courseId });

  return {
    courseId,
    courseName: course.name,
    profileKey,
    totalQuestions: questions.length,
    publicQuestionCount,
    privateQuestionCount,
    inScopeQuestions,
    outOfScopeQuestions,
    disabledQuestions,
    verifiedCount,
    pastExamCount,
    aiGeneratedCount,
    completenessScore,
    completenessBreakdown,
    typeGaps,
    underPopulatedChapters,
    emptyMustExamKPs,
    overPopulatedKPs,
    duplicateGroups,
    missingAnswerOrExplanation: missingAnswerOrExplanation.slice(0, 60),
    misclassifiedQuestions: misclassifiedQuestions.slice(0, 60),
    missingImageQuestions: missingImgScan.items.slice(0, 60).map((it) => ({
      questionId: it.questionId,
      type: it.type,
      stemPreview: it.stemPreview,
    })),
    missingImageSummary: {
      hasMediaCount: missingImgScan.hasMediaCount,
      needsImageCount: missingImgScan.needsImageCount,
      textCompleteWithDiagramTermsCount: missingImgScan.textCompleteWithDiagramTermsCount,
      reviewRecommendedCount: missingImgScan.reviewRecommendedCount,
      autoRecoverableCount: missingImgScan.autoRecoverableCount,
      manualUploadNeededCount: missingImgScan.manualUploadNeededCount,
    },
    missingImageAuditItems: missingImgScan.items.slice(0, 80),
    choiceQualitySummary: {
      totalChoiceQuestions: choiceScan.totalChoiceQuestionsScanned,
      anomalyCount: choiceScan.anomalyCount,
      autoRepairableCount: choiceScan.autoRepairableCount,
      manualReviewCount: choiceScan.manualReviewCount,
      breakdownByCategory: choiceScan.breakdownByCategory,
    },
    choiceQualityIssues: choiceScan.items.slice(0, 80),
    estimatedFillCost: {
      totalRecommendedNew,
      estimatedTokens,
      estimatedCostCny,
    },
  };
}

/**
 * Deduplicate exact/normalized-stem duplicate questions safely, keeping the best record
 * (preferring human_verified > extracted_past_exam > longer explanation > referenced in exam_items).
 */
export function deduplicateCourseQuestions(courseId: string): { removedCount: number; keptGroups: number } {
  const rows = db
    .prepare(`
      SELECT q.id, q.stem, q.source, q.verified_status, length(q.explanation) AS exp_len,
             (SELECT COUNT(*) FROM exam_items ei WHERE ei.question_id = q.id) AS used_cnt
      FROM questions q
      WHERE q.course_id = ?
    `)
    .all(courseId) as Array<{
      id: string;
      stem: string;
      source: string;
      verified_status: string;
      exp_len: number;
      used_cnt: number;
    }>;

  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const h = computeStemHash(r.stem);
    const arr = groups.get(h) || [];
    arr.push(r);
    groups.set(h, arr);
  }

  const scoreRow = (r: typeof rows[0]) =>
    (r.used_cnt > 0 ? 1000 : 0) +
    (r.verified_status === 'human_verified' ? 200 : 0) +
    (r.source === 'extracted_past_exam' ? 100 : r.source === 'textbook_bank' ? 60 : 0) +
    Math.min(50, Math.floor((r.exp_len || 0) / 20));

  let removedCount = 0;
  let keptGroups = 0;
  const delStmt = db.prepare('DELETE FROM questions WHERE id = ?');

  db.exec('BEGIN TRANSACTION');
  try {
    for (const arr of groups.values()) {
      if (arr.length <= 1) continue;
      arr.sort((a, b) => scoreRow(b) - scoreRow(a));
      keptGroups += 1;
      for (let i = 1; i < arr.length; i++) {
        // Never delete a question already referenced by a past exam record!
        if (arr[i].used_cnt > 0) continue;
        delStmt.run(arr[i].id);
        removedCount += 1;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { removedCount, keptGroups };
}
