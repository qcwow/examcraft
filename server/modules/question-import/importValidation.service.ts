import fs from 'node:fs';
import type {
  ImportAnswerSource,
  ImportDualVerifyInfo,
  ImportDuplicateInfo,
  ImportExtractionMeta,
  ImportMediaRef,
  ImportRecommendedKp,
  ImportSubQuestionItem,
  QuestionType,
  StructuredTableSpec,
} from '../../../shared/contracts/index.ts';
import { db } from '../../db.ts';
import { inspectChoiceQuestion } from '../../services/choiceOptionQuality.ts';
import {
  assessQuestionImageDependency,
  inspectImageBuffer,
  resolveSafeMediaAbsolutePath,
} from '../../services/questionMedia.service.ts';
import {
  detectFlattenedTableAnomaly,
  inspectQuestionMediaQuality,
  normalizeStructuredTables,
} from '../../services/questionTableQuality.ts';

export const CHOICE_QUESTION_TYPES = new Set<QuestionType>(['single_choice', 'multiple_choice']);
export const SUBJECTIVE_QUESTION_TYPES = new Set<QuestionType>([
  'short_answer',
  'analysis',
  'calculation',
  'modeling',
  'code_reading',
  'code_fill',
  'programming',
  'proof',
]);

const TRUE_VALUES = new Set(['正确', '对', 'T', 'TRUE', '√', '是', 'YES', '1']);
const FALSE_VALUES = new Set(['错误', '错', 'F', 'FALSE', '×', '否', 'NO', '0']);

export function normalizeTrueFalseAnswer(raw: string): '正确' | '错误' | null {
  const clean = String(raw || '')
    .trim()
    .replace(/^(?:答案|参考答案|标准答案)[:：\s]*/, '')
    .replace(/[。.;；\s]+$/g, '')
    .toUpperCase();
  if (!clean) return null;
  if (TRUE_VALUES.has(clean)) return '正确';
  if (FALSE_VALUES.has(clean)) return '错误';
  return null;
}

/**
 * Clean up incompatible fields when a draft item's question type is changed.
 */
export function sanitizeFieldsForQuestionType(params: {
  prevType: QuestionType;
  nextType: QuestionType;
  options: string[];
  answer: string;
  subQuestions: ImportSubQuestionItem[];
  sharedMaterial: string;
  scoringRubric: string[];
}): {
  options: string[];
  answer: string;
  subQuestions: ImportSubQuestionItem[];
  sharedMaterial: string;
  scoringRubric: string[];
} {
  let options = Array.isArray(params.options) ? params.options.map((o) => String(o || '').trim()).filter(Boolean) : [];
  let answer = String(params.answer || '').trim();
  let subQuestions = Array.isArray(params.subQuestions) ? params.subQuestions : [];
  let sharedMaterial = String(params.sharedMaterial || '');
  const scoringRubric = Array.isArray(params.scoringRubric)
    ? params.scoringRubric.map((r) => String(r || '').trim()).filter(Boolean)
    : [];

  const typeChanged = params.prevType !== params.nextType;
  const isNextChoice = CHOICE_QUESTION_TYPES.has(params.nextType);
  const isNextObjective = isNextChoice || params.nextType === 'true_false';

  if (typeChanged) {
    // Switching away from choice clears incompatible option lists
    if (!isNextChoice) {
      options = [];
    }
    // Switching to objective clears sub-questions (and sharedMaterial only if leaving material_analysis)
    if (isNextObjective) {
      subQuestions = [];
      if (params.prevType === 'material_analysis') {
        sharedMaterial = '';
      }
    }
  }

  // Always normalize true/false answer when recognizable
  if (params.nextType === 'true_false' && answer) {
    const normTf = normalizeTrueFalseAnswer(answer);
    if (normTf) answer = normTf;
  }

  return { options, answer, subQuestions, sharedMaterial, scoringRubric };
}

export interface ImportItemValidationResult {
  valid: boolean;
  blockingReasons: string[];
  warnings: string[];
}

/**
 * Verifies that every referenced media item exists in `material_media` for this course
 * and that its backing file is actually present on disk.
 */
export function validateReferencedMediaAssets(
  courseId: string,
  mediaRefs: ImportMediaRef[]
): { valid: boolean; missingReasons: string[] } {
  const missingReasons: string[] = [];
  for (const ref of mediaRefs) {
    if (!ref || (!ref.materialMediaId && !ref.url)) {
      missingReasons.push('包含无效的图片引用记录');
      continue;
    }
    if (ref.materialMediaId) {
      const row = db
        .prepare('SELECT id, course_id, storage_path FROM material_media WHERE id = ?')
        .get(ref.materialMediaId) as { id: string; course_id: string; storage_path: string } | undefined;
      if (!row) {
        missingReasons.push(`引用的图片资源不存在（${ref.caption || ref.materialMediaId}）`);
        continue;
      }
      if (String(row.course_id) !== courseId) {
        missingReasons.push(`引用的图片不属于当前课程（${ref.caption || ref.materialMediaId}）`);
        continue;
      }
      try {
        const abs = resolveSafeMediaAbsolutePath(String(row.storage_path || ''));
        if (!fs.existsSync(abs)) {
          missingReasons.push(`关联的图片文件已丢失，无法访问（${ref.caption || ref.materialMediaId}）`);
        } else {
          const buf = fs.readFileSync(abs);
          try {
            inspectImageBuffer(buf);
          } catch {
            missingReasons.push(`关联的图片文件已损坏或无法正常解码（${ref.caption || ref.materialMediaId}）`);
          }
        }
      } catch {
        missingReasons.push(`关联的图片存储路径非法（${ref.caption || ref.materialMediaId}）`);
      }
    } else if (ref.url) {
      // Allow only valid internal API media URLs with an existing record
      const matMatch = String(ref.url).match(/^\/api\/media\/materials\/([^/?#]+)$/);
      if (matMatch) {
        const row = db
          .prepare('SELECT id, course_id, storage_path FROM material_media WHERE id = ?')
          .get(matMatch[1]) as { id: string; course_id: string; storage_path: string } | undefined;
        if (!row || String(row.course_id) !== courseId) {
          missingReasons.push(`引用的图片地址无效或跨课程（${ref.caption || ref.url}）`);
        } else {
          try {
            const abs = resolveSafeMediaAbsolutePath(String(row.storage_path || ''));
            if (!fs.existsSync(abs)) {
              missingReasons.push(`引用的图片文件缺失（${ref.caption || ref.url}）`);
            }
          } catch {
            missingReasons.push(`引用的图片路径非法（${ref.caption || ref.url}）`);
          }
        }
      } else if (/^\/api\/media\/questions\/([^/?#]+)$/.test(String(ref.url))) {
        const qmMatch = String(ref.url).match(/^\/api\/media\/questions\/([^/?#]+)$/);
        if (qmMatch) {
          const qmRow = db
            .prepare('SELECT id, course_id, storage_path FROM question_media WHERE id = ?')
            .get(qmMatch[1]) as { id: string; course_id: string; storage_path: string } | undefined;
          if (!qmRow || String(qmRow.course_id) !== courseId) {
            missingReasons.push(`引用的题目图片不存在或跨课程（${ref.caption || ref.url}）`);
          } else {
            try {
              const abs = resolveSafeMediaAbsolutePath(String(qmRow.storage_path || ''));
              if (!fs.existsSync(abs)) {
                missingReasons.push(`引用的题目图片文件缺失（${ref.caption || ref.url}）`);
              } else {
                inspectImageBuffer(fs.readFileSync(abs));
              }
            } catch {
              missingReasons.push(`引用的题目图片已损坏或路径非法（${ref.caption || ref.url}）`);
            }
          }
        }
      } else {
        missingReasons.push(`不支持的外部或无效图片地址（${ref.caption || ref.url}）`);
      }
    }
  }
  return { valid: missingReasons.length === 0, missingReasons };
}

/**
 * Unified, strict pre-publish quality gate for all question types, media references,
 * AI verification consistency, and duplicate conflict decisions.
 */
export function validateImportItemForPublish(params: {
  courseId: string;
  type: QuestionType;
  stem: string;
  options: string[];
  answer: string;
  answerSource: ImportAnswerSource;
  explanation: string;
  sharedMaterial: string;
  subQuestions: ImportSubQuestionItem[];
  structuredTables?: StructuredTableSpec[];
  scoringRubric: string[];
  needsImage: boolean;
  mediaItems: ImportMediaRef[];
  answerMediaItems: ImportMediaRef[];
  duplicate: ImportDuplicateInfo;
  aiVerify: ImportDualVerifyInfo;
  extractionMeta?: ImportExtractionMeta;
  status: string;
  isBatchPublish?: boolean;
}): ImportItemValidationResult {
  const blockingReasons: string[] = [];
  const warnings: string[] = [];

  const stem = String(params.stem || '').trim();
  const answer = String(params.answer || '').trim();
  const sharedMaterial = String(params.sharedMaterial || '').trim();
  const options = Array.isArray(params.options) ? params.options.map((o) => String(o || '').trim()).filter(Boolean) : [];
  const subQuestions = Array.isArray(params.subQuestions) ? params.subQuestions : [];
  const rubric = Array.isArray(params.scoringRubric) ? params.scoringRubric : [];

  // 1. Stem completeness
  if (params.type === 'material_analysis') {
    if ((sharedMaterial + stem).trim().length < 10) {
      blockingReasons.push('材料分析题的材料与题干内容不完整');
    }
  } else if (stem.length < 4) {
    blockingReasons.push('题干内容为空或过短');
  }

  // 2. Answer completeness & per-type structural checks
  if (params.type === 'single_choice' || params.type === 'multiple_choice') {
    if (!answer) {
      blockingReasons.push('缺少标准答案，请先人工补充或 AI 补全');
    } else {
      const check = inspectChoiceQuestion({
        type: params.type,
        stem,
        options,
        answer,
      });
      if (!check.valid) {
        const msg = check.anomalies.map((a) => a.message).join('；');
        blockingReasons.push(`选择题校验未通过：${msg}`);
      }
    }
  } else if (params.type === 'true_false') {
    if (!answer) {
      blockingReasons.push('判断题缺少标准答案');
    } else if (!normalizeTrueFalseAnswer(answer)) {
      blockingReasons.push(`判断题答案「${answer}」不规范，请填写「正确」或「错误」`);
    }
  } else if (params.type === 'material_analysis') {
    const hasTopAnswer = answer.length > 0;
    if (subQuestions.length > 0) {
      let missingSubAnswer = false;
      subQuestions.forEach((sq, idx) => {
        if (!sq || typeof sq !== 'object') {
          blockingReasons.push(`第 ${idx + 1} 个子问题结构无效`);
          return;
        }
        if (!String(sq.prompt || '').trim()) {
          blockingReasons.push(`第 ${idx + 1} 个子问题缺少题干内容`);
        }
        if (sq.score !== undefined && sq.score !== null && (!Number.isFinite(Number(sq.score)) || Number(sq.score) < 0)) {
          blockingReasons.push(`第 ${idx + 1} 个子问题分值无效`);
        }
        if (sq.rubric !== undefined && (!Array.isArray(sq.rubric) || sq.rubric.some((r) => typeof r !== 'string' || !r.trim()))) {
          blockingReasons.push(`第 ${idx + 1} 个子问题评分标准格式异常`);
        }
        if (!String(sq.answer || '').trim()) {
          missingSubAnswer = true;
        }
      });
      if (!hasTopAnswer && missingSubAnswer) {
        blockingReasons.push('材料分析题缺少参考答案（请填写总参考答案或为每个子问题填写答案）');
      }
    } else if (!hasTopAnswer) {
      blockingReasons.push('材料分析题缺少参考答案');
    }
  } else {
    // fill_blank, calculation, short_answer, analysis, proof, modeling, code_*, programming
    if (!answer) {
      blockingReasons.push('缺少标准答案，请先人工补充或 AI 补全');
    }
    if (SUBJECTIVE_QUESTION_TYPES.has(params.type) && stem.length < 6) {
      blockingReasons.push('主观/计算/简答题题干过短，请补充完整题意');
    }
  }

  // 3. Scoring rubric structure check
  if (rubric.some((r) => typeof r !== 'string' || !r.trim())) {
    blockingReasons.push('评分标准包含空白或非法条目');
  }

  // 4. Required image, table structure, flattened-OCR interception & media asset integrity check
  const normalizedTables = normalizeStructuredTables(params.structuredTables || []);
  const flatTableCheck = detectFlattenedTableAnomaly({
    stem,
    type: params.type,
    subQuestions,
    structuredTables: normalizedTables,
    mediaItems: params.mediaItems,
  });
  if (flatTableCheck.isFlattened) {
    blockingReasons.push(...flatTableCheck.reasons);
  } else if (flatTableCheck.reasons.length > 0) {
    warnings.push(...flatTableCheck.reasons);
  }

  // Stem references figure/diagram without attached media
  const stemImgDep = assessQuestionImageDependency({
    stem,
    options,
    mediaCount: params.mediaItems.filter((m) =>
      ['stem', 'option', 'sub_question', 'shared_material'].includes(String(m.role || 'stem'))
    ).length,
    existingImageReviewStatus: params.needsImage ? 'needs_image' : 'none',
  });
  if (params.needsImage && params.mediaItems.length === 0) {
    blockingReasons.push('缺失关键题目配图，禁止直接发布（请先关联原图或取消缺图标记）');
  } else if (stemImgDep.needsImage && normalizedTables.length === 0 && params.mediaItems.length === 0) {
    blockingReasons.push(stemImgDep.reason || '题干引用图表但缺少对应图片资源');
  }

  const allMedia = [...params.mediaItems, ...params.answerMediaItems];
  if (allMedia.length > 0) {
    const mediaCheck = validateReferencedMediaAssets(params.courseId, allMedia);
    if (!mediaCheck.valid) {
      blockingReasons.push(...mediaCheck.missingReasons);
    }
    const qualityCheck = inspectQuestionMediaQuality({
      mediaItems: params.mediaItems,
      answerMediaItems: params.answerMediaItems,
      extractionMeta: params.extractionMeta,
    });
    if (!qualityCheck.valid) {
      blockingReasons.push(...qualityCheck.blockingReasons);
    }
    if (qualityCheck.warnings.length > 0) {
      warnings.push(...qualityCheck.warnings);
    }
  }
  if (params.extractionMeta?.figureHasUnremovableAnnotations && !params.extractionMeta?.humanConfirmedRecognition) {
    blockingReasons.push('配图包含难以清除的教师批注，请重新裁剪或替换为清晰原图后人工确认');
  }
  if (params.extractionMeta?.answerImageLeakSuspected && !params.extractionMeta?.humanConfirmedRecognition) {
    blockingReasons.push('检测到题干配图疑似混入参考答案图片，请移除或移至答案配图区');
  }

  // 5. Dual-model conflict & disputed status consistency check
  const isHumanResolved =
    params.answerSource === 'human_verified' ||
    params.answerSource === 'manual_entry' ||
    params.answerSource === 'teacher_provided';
  if (params.aiVerify?.status === 'conflict' && !isHumanResolved) {
    blockingReasons.push('双模型交叉复核存在答案冲突，请人工核对确认答案后再发布');
  }
  if (params.status === 'disputed' && params.duplicate.kind !== 'answer_conflict' && !isHumanResolved) {
    blockingReasons.push('题目当前处于争议状态，请先人工核对并保存确认后再发布');
  }

  // 6. Answer conflict duplicate decision check
  if (params.duplicate.kind === 'answer_conflict') {
    const act = params.duplicate.actionOnPublish;
    const confirmed = params.duplicate.decisionConfirmed === true;
    if (act !== 'reuse_existing' && act !== 'create_new') {
      blockingReasons.push('与已有题目存在答案冲突，请先人工确认处理方式（复用已有题 / 作为新题 / 暂不发布）');
    } else if (act === 'create_new' && !confirmed) {
      blockingReasons.push('答案冲突题选择新建入库前必须经过明确人工确认决策');
    }
  }

  // Warnings (non-blocking)
  if (params.answerSource === 'ai_completed' && params.isBatchPublish) {
    warnings.push('AI 补全答案未经逐题人工核验，入库后将保留为待人工核验状态');
  }

  return {
    valid: blockingReasons.length === 0,
    blockingReasons,
    warnings,
  };
}

/**
 * Computes human-readable issue badges for the workbench list (aligned with publish gate!).
 */
export function buildDraftItemIssues(params: {
  courseId: string;
  stem: string;
  type: QuestionType;
  options: string[];
  answer: string;
  answerSource: ImportAnswerSource;
  explanation: string;
  sharedMaterial: string;
  subQuestions: ImportSubQuestionItem[];
  structuredTables?: StructuredTableSpec[];
  scoringRubric: string[];
  needsImage: boolean;
  mediaItems: ImportMediaRef[];
  answerMediaItems: ImportMediaRef[];
  dup: ImportDuplicateInfo;
  kps: ImportRecommendedKp[];
  aiVerify: ImportDualVerifyInfo;
  extractionMeta?: ImportExtractionMeta;
  status: string;
}): string[] {
  const issues: string[] = [];
  const check = validateImportItemForPublish({
    courseId: params.courseId,
    type: params.type,
    stem: params.stem,
    options: params.options,
    answer: params.answer,
    answerSource: params.answerSource,
    explanation: params.explanation,
    sharedMaterial: params.sharedMaterial,
    subQuestions: params.subQuestions,
    structuredTables: params.structuredTables,
    scoringRubric: params.scoringRubric,
    needsImage: params.needsImage,
    mediaItems: params.mediaItems,
    answerMediaItems: params.answerMediaItems,
    duplicate: params.dup,
    aiVerify: params.aiVerify,
    extractionMeta: params.extractionMeta,
    status: params.status,
  });

  issues.push(...check.blockingReasons);

  if (params.dup.actionOnPublish === 'skip') {
    issues.push('已标记暂不发布');
  } else if (
    params.dup.kind === 'exact_duplicate' ||
    params.dup.kind === 'layout_variant' ||
    params.dup.kind === 'option_order_variant'
  ) {
    issues.push('疑似重复题（可复用原题）');
  }
  if (!params.kps.some((k) => k.confirmed)) {
    issues.push('待关联知识点');
  }

  return Array.from(new Set(issues));
}
