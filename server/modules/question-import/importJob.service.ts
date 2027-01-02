import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AuthUser,
  ImportBatchStats,
  ImportContributionSummary,
  ImportCostEstimate,
  ImportDuplicateInfo,
  ImportDualVerifyInfo,
  ImportEntryMode,
  ImportExcelColumnMapping,
  ImportExtractionMeta,
  ImportItemStatus,
  ImportJobProgress,
  ImportJobStatus,
  ImportMediaRef,
  ImportPublishMode,
  ImportRecognitionSummary,
  ImportRecommendedKp,
  ImportSourceType,
  ImportSubQuestionItem,
  QuestionDifficulty,
  QuestionImportConfig,
  QuestionImportDraftItem,
  QuestionImportFileItem,
  QuestionImportJob,
  QuestionImportJobDetail,
  QuestionMediaDisplayPosition,
  QuestionMediaRole,
  QuestionType,
  StructuredTableSpec,
} from '../../../shared/contracts/index.ts';
import { db, getSetting, nowIso, safeJsonParse, setSetting, UPLOADS_DIR, uid, withDbRetry } from '../../db.ts';
import { assertCourseAccess, assertMaterialAccessible } from '../../services/coursePermissions.ts';
import { HttpError } from '../../services/permissions.ts';
import { assessQuestionImageDependency, resolveMaterialMediaFileForUser } from '../../services/questionMedia.service.ts';
import { detectFlattenedTableAnomaly, normalizeStructuredTables } from '../../services/questionTableQuality.ts';
import { getShanghaiDate } from '../../services/time.ts';
import { analyzeQuestionDuplicate, checkFileHashDuplicate, matchDraftItemKps } from './importDedupe.service.ts';
import {
  buildDraftItemIssues,
  sanitizeFieldsForQuestionType,
  validateImportItemForPublish,
} from './importValidation.service.ts';
import {
  buildParsedPagesTextPreview,
  checkQuestionNumberContinuity,
  completeItemAnswerWithAi,
  convertDirectSeedsToExtracted,
  crossValidateExtractedQuestion,
  crossVerifyItemWithAi,
  extractQuestionsChunkWithAi,
  refineAmbiguousItemsStage2,
  resolveReadyVisionProvider,
  segmentExamTextDeterministically,
  type ExtractedRawQuestion,
} from './importExtractor.service.ts';
import {
  buildTabularQuestions,
  cropFigureRegionFromMaterialMedia,
  parseImportFile,
  type ParsedImportFileResult,
  type ParsedPageUnit,
} from './importParser.service.ts';

const CONFIG_SETTING_KEY = 'question_import_config';

export const DEFAULT_IMPORT_CONFIG: QuestionImportConfig = {
  dailyImportsPerStudent: 15,
  maxFileSizeMb: 30,
  maxPagesPerJob: 120,
  maxQuestionsPerJob: 200,
  enableDualVerifyByDefault: false,
  textExtractProvider: '',
  textExtractModel: '',
  visionProvider: '',
  visionModel: '',
  answerCompleteProvider: '',
  answerCompleteModel: '',
  crossVerifyProvider: '',
  crossVerifyModel: '',
};

export function getImportConfig(): QuestionImportConfig {
  const raw = getSetting(CONFIG_SETTING_KEY);
  if (!raw) return { ...DEFAULT_IMPORT_CONFIG };
  const parsed = safeJsonParse<Partial<QuestionImportConfig>>(raw, {});
  return { ...DEFAULT_IMPORT_CONFIG, ...parsed };
}

export function updateImportConfigByAdmin(
  admin: AuthUser,
  patch: Partial<QuestionImportConfig>
): QuestionImportConfig {
  if (admin.role !== 'admin') throw new HttpError(403, '仅管理员可修改智能录题中心配置', 'FORBIDDEN');
  const cur = getImportConfig();
  const next: QuestionImportConfig = {
    dailyImportsPerStudent: Math.max(1, Math.min(200, Number(patch.dailyImportsPerStudent ?? cur.dailyImportsPerStudent))),
    maxFileSizeMb: Math.max(5, Math.min(100, Number(patch.maxFileSizeMb ?? cur.maxFileSizeMb))),
    maxPagesPerJob: Math.max(5, Math.min(300, Number(patch.maxPagesPerJob ?? cur.maxPagesPerJob))),
    maxQuestionsPerJob: Math.max(10, Math.min(500, Number(patch.maxQuestionsPerJob ?? cur.maxQuestionsPerJob))),
    enableDualVerifyByDefault:
      patch.enableDualVerifyByDefault !== undefined ? Boolean(patch.enableDualVerifyByDefault) : cur.enableDualVerifyByDefault,
    textExtractProvider: patch.textExtractProvider !== undefined ? String(patch.textExtractProvider).trim() : cur.textExtractProvider,
    textExtractModel: patch.textExtractModel !== undefined ? String(patch.textExtractModel).trim() : cur.textExtractModel,
    visionProvider: patch.visionProvider !== undefined ? String(patch.visionProvider).trim() : cur.visionProvider,
    visionModel: patch.visionModel !== undefined ? String(patch.visionModel).trim() : cur.visionModel,
    answerCompleteProvider:
      patch.answerCompleteProvider !== undefined ? String(patch.answerCompleteProvider).trim() : cur.answerCompleteProvider,
    answerCompleteModel: patch.answerCompleteModel !== undefined ? String(patch.answerCompleteModel).trim() : cur.answerCompleteModel,
    crossVerifyProvider: patch.crossVerifyProvider !== undefined ? String(patch.crossVerifyProvider).trim() : cur.crossVerifyProvider,
    crossVerifyModel: patch.crossVerifyModel !== undefined ? String(patch.crossVerifyModel).trim() : cur.crossVerifyModel,
  };
  setSetting(CONFIG_SETTING_KEY, JSON.stringify(next));
  return next;
}

export function estimateImportCost(params: {
  estimatedPages: number;
  estimatedQuestions: number;
  scannedPages?: number;
  aiCompleteExplanation?: boolean;
  enableDualVerify?: boolean;
}): ImportCostEstimate {
  const pages = Math.max(1, params.estimatedPages || 1);
  const scanned = Math.max(0, Math.min(pages, params.scannedPages || 0));
  const localFreePages = Math.max(0, pages - scanned);
  const estQ = Math.max(1, params.estimatedQuestions || pages * 5);

  const visionTokens = scanned * 1400;
  const extractTokens = scanned > 0 ? scanned * 600 : 0; // Text PDFs use zero-token local segmentation first!
  const answerTokens = params.aiCompleteExplanation ? estQ * 420 : 0;
  const verifyTokens = params.enableDualVerify ? estQ * 380 : 0;
  const totalTokens = visionTokens + extractTokens + answerTokens + verifyTokens;
  const estimatedCostCny = Math.round(((totalTokens / 1_000_000) * 3.0) * 10000) / 10000;

  const warnings: string[] = [];
  if (localFreePages > 0) {
    warnings.push(`其中 ${localFreePages} 页文字版内容优先采用本地零成本解析，不消耗 AI 额度。`);
  }
  if (params.enableDualVerify) {
    warnings.push('已开启双模型交叉复核，将额外触发一次独立解题复核调用。');
  }

  return {
    estimatedPages: pages,
    estimatedQuestions: estQ,
    localFreePages,
    aiRequiredPages: scanned,
    estimatedTokens: totalTokens,
    estimatedCostCny,
    currency: 'CNY',
    warnings,
  };
}

function assertDailyQuotaForUser(user: AuthUser): void {
  if (user.role === 'admin') return;
  const cfg = getImportConfig();
  const todayPrefix = `${getShanghaiDate()}%`;
  const row = db
    .prepare(`
      SELECT COUNT(*) AS cnt FROM question_import_jobs
      WHERE contributor_user_id = ? AND created_at LIKE ? AND status != 'cancelled'
    `)
    .get(user.id, todayPrefix) as { cnt: number };
  if (Number(row.cnt || 0) >= cfg.dailyImportsPerStudent) {
    throw new HttpError(
      429,
      `今日录题提交次数已达上限（${cfg.dailyImportsPerStudent} 次/天），请明天再试或联系管理员调整限额。`,
      'IMPORT_QUOTA_EXCEEDED'
    );
  }
}

export function assertImportJobAccess(user: AuthUser, jobId: string): Record<string, unknown> {
  const row = db.prepare('SELECT * FROM question_import_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, '录题任务不存在', 'NOT_FOUND');
  assertCourseAccess(user, String(row.course_id));
  if (user.role !== 'admin' && String(row.contributor_user_id) !== user.id) {
    throw new HttpError(403, '无权查看或编辑他人的待审核录题草稿', 'FORBIDDEN');
  }
  return row;
}

function serializeImportFile(row: Record<string, unknown>): QuestionImportFileItem {
  const pagesPreview = safeJsonParse<QuestionImportFileItem['pagesPreview']>(String(row.pages_json || '[]'), []);
  const mediaIds = safeJsonParse<string[]>(String(row.media_ids_json || '[]'), []);
  const firstImg = pagesPreview.find((p) => p.imageUrl)?.imageUrl || (mediaIds[0] ? `/api/media/materials/${mediaIds[0]}` : undefined);
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    role: String(row.role || 'paper') as QuestionImportFileItem['role'],
    originalName: String(row.original_name || ''),
    fileExt: String(row.file_ext || ''),
    mimeType: String(row.mime_type || ''),
    fileSize: Number(row.file_size || 0),
    fileHash: String(row.file_hash || ''),
    pageCount: Number(row.page_count || 1),
    sortOrder: Number(row.sort_order || 0),
    parseStatus: String(row.parse_status || 'pending') as QuestionImportFileItem['parseStatus'],
    parseEngine: String(row.parse_engine || ''),
    previewUrl: firstImg,
    pagesPreview,
    mediaIds,
    errorMessage: String(row.error_message || ''),
    createdAt: String(row.created_at || ''),
  };
}

function serializeImportItem(row: Record<string, unknown>): QuestionImportDraftItem {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    courseId: String(row.course_id),
    contributorUserId: String(row.contributor_user_id),
    status: String(row.status || 'pending_contributor') as ImportItemStatus,
    sectionTitle: String(row.section_title || ''),
    rawNumber: String(row.raw_number || ''),
    sortOrder: Number(row.sort_order || 0),
    type: String(row.type || 'single_choice') as QuestionType,
    paperSectionLabel: String(row.paper_section_label || row.section_title || ''),
    customTypeLabel: String(row.custom_type_label || ''),
    stem: String(row.stem || ''),
    options: safeJsonParse<string[]>(String(row.options_json || '[]'), []),
    answer: String(row.answer || ''),
    answerSource: String(row.answer_source || 'missing') as QuestionImportDraftItem['answerSource'],
    originalAnswer: String(row.original_answer || ''),
    explanation: String(row.explanation || ''),
    scoringRubric: safeJsonParse<string[]>(String(row.scoring_rubric_json || '[]'), []),
    subQuestions: safeJsonParse<ImportSubQuestionItem[]>(String(row.sub_questions_json || '[]'), []),
    structuredTables: normalizeStructuredTables(safeJsonParse<StructuredTableSpec[]>(String(row.structured_tables_json || '[]'), [])),
    sharedMaterial: String(row.shared_material || ''),
    difficulty: String(row.difficulty || 'medium') as QuestionDifficulty,
    chapterId: row.chapter_id ? String(row.chapter_id) : null,
    recommendedKps: safeJsonParse<ImportRecommendedKp[]>(String(row.recommended_kps_json || '[]'), []),
    suggestedNewKps: safeJsonParse<string[]>(String(row.suggested_new_kps_json || '[]'), []),
    mediaItems: safeJsonParse<ImportMediaRef[]>(String(row.media_items_json || '[]'), []),
    answerMediaItems: safeJsonParse<ImportMediaRef[]>(String(row.answer_media_items_json || '[]'), []),
    sourceFileId: row.source_file_id ? String(row.source_file_id) : null,
    sourcePage: row.source_page !== null && row.source_page !== undefined ? Number(row.source_page) : null,
    examYear: String(row.exam_year || ''),
    paperName: String(row.paper_name || ''),
    paperScore: row.paper_score !== null && row.paper_score !== undefined ? Number(row.paper_score) : null,
    needsImage: Number(row.needs_image || 0) === 1,
    imageIssueNote: String(row.image_issue_note || ''),
    aiModel: String(row.ai_model || ''),
    aiVerify: safeJsonParse<ImportDualVerifyInfo>(String(row.ai_verify_json || '{}'), { status: 'not_run' }),
    extractionMeta: safeJsonParse<ImportExtractionMeta>(String(row.extraction_meta_json || '{}'), {}),
    duplicate: safeJsonParse<ImportDuplicateInfo>(String(row.duplicate_json || '{}'), {
      kind: 'none',
      similarityScore: 0,
      reason: '',
    }),
    issues: safeJsonParse<string[]>(String(row.issues_json || '[]'), []),
    reviewNote: String(row.review_note || ''),
    reviewerUserId: row.reviewer_user_id ? String(row.reviewer_user_id) : null,
    publishedQuestionId: row.published_question_id ? String(row.published_question_id) : null,
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
  };
}

export function recomputeJobStats(jobId: string): ImportBatchStats {
  const rows = db
    .prepare('SELECT * FROM question_import_items WHERE job_id = ? ORDER BY sort_order ASC')
    .all(jobId) as Array<Record<string, unknown>>;
  const items = rows.map(serializeImportItem);
  const cont = checkQuestionNumberContinuity(items);

  let skippedDeferredCount = 0;
  let blockedCount = 0;
  let needsConfirmCount = 0;
  let suspectedErrorCount = 0;
  let completedCount = 0;
  for (const it of items) {
    if (it.status === 'published' || it.status === 'approved') {
      completedCount += 1;
      continue;
    }
    if (it.status === 'rejected' || it.status === 'disabled') continue;
    if (it.duplicate.actionOnPublish === 'skip') {
      skippedDeferredCount += 1;
      continue;
    }
    const meta = it.extractionMeta || {};
    const isSuspectedErr =
      Boolean(meta.suspectedRecognitionError) ||
      Boolean(meta.typeUncertain) ||
      (typeof meta.confidence === 'number' && meta.confidence < 0.72) ||
      (typeof meta.typeConfidence === 'number' && meta.typeConfidence < 0.72);
    if (isSuspectedErr) suspectedErrorCount += 1;

    const v = validateImportItemForPublish({
      courseId: it.courseId,
      type: it.type,
      stem: it.stem,
      options: it.options,
      answer: it.answer,
      answerSource: it.answerSource,
      explanation: it.explanation,
      sharedMaterial: it.sharedMaterial,
      subQuestions: it.subQuestions,
      structuredTables: it.structuredTables,
      scoringRubric: it.scoringRubric,
      needsImage: it.needsImage,
      mediaItems: it.mediaItems,
      answerMediaItems: it.answerMediaItems,
      duplicate: it.duplicate,
      aiVerify: it.aiVerify,
      extractionMeta: it.extractionMeta,
      status: it.status,
    });
    if (!v.valid) blockedCount += 1;
    if (!v.valid || isSuspectedErr || Boolean(meta.candidateAnswerEvidence) || it.status === 'disputed' || it.status === 'needs_revision') {
      needsConfirmCount += 1;
    }
  }

  const stats: ImportBatchStats = {
    totalExtracted: items.length,
    pendingConfirm: items.filter((i) => i.status === 'pending_contributor' || i.status === 'pending_admin' || i.status === 'needs_revision').length,
    missingAnswer: items.filter((i) => !i.answer.trim()).length,
    missingImage: items.filter((i) => i.needsImage && i.mediaItems.length === 0).length,
    suspectedDuplicate: items.filter((i) => i.duplicate.kind !== 'none').length,
    unlinkedKp: items.filter((i) => !i.recommendedKps.some((k) => k.confirmed)).length,
    disputedCount: items.filter((i) => i.status === 'disputed' || i.aiVerify.status === 'conflict' || i.duplicate.kind === 'answer_conflict').length,
    approvedCount: items.filter((i) => i.status === 'approved').length,
    publishedCount: items.filter((i) => i.status === 'published').length,
    skippedDeferredCount,
    blockedCount,
    needsConfirmCount,
    suspectedErrorCount,
    completedCount,
    rejectedCount: items.filter((i) => i.status === 'rejected' || i.status === 'disabled').length,
    missingNumbers: cont.missingNumbers,
  };

  db.prepare('UPDATE question_import_jobs SET stats_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(stats),
    nowIso(),
    jobId
  );
  return stats;
}

function serializeImportJob(row: Record<string, unknown>): QuestionImportJob {
  const defaultProgress: ImportJobProgress = {
    phase: 'idle',
    totalChunks: 0,
    completedChunks: 0,
    currentPage: 0,
    totalPages: 0,
    extractedCount: 0,
    failedChunks: [],
    logs: [],
  };
  const defaultStats: ImportBatchStats = {
    totalExtracted: 0,
    pendingConfirm: 0,
    missingAnswer: 0,
    missingImage: 0,
    suspectedDuplicate: 0,
    unlinkedKp: 0,
    disputedCount: 0,
    approvedCount: 0,
    publishedCount: 0,
    skippedDeferredCount: 0,
    blockedCount: 0,
    rejectedCount: 0,
    missingNumbers: [],
  };

  return {
    id: String(row.id),
    courseId: String(row.course_id),
    courseName: row.course_name ? String(row.course_name) : undefined,
    courseSchool: row.course_school ? String(row.course_school) : undefined,
    contributorUserId: String(row.contributor_user_id),
    contributorName: row.contributor_name ? String(row.contributor_name) : undefined,
    entryMode: String(row.entry_mode || 'file') as ImportEntryMode,
    sourceType: String(row.source_type || 'past_exam') as ImportSourceType,
    examYear: String(row.exam_year || ''),
    semester: String(row.semester || ''),
    paperName: String(row.paper_name || ''),
    paperVariant: (row.paper_variant === 'A' || row.paper_variant === 'B' ? row.paper_variant : '') as '' | 'A' | 'B',
    hasAnswer: Number(row.has_answer ?? 1) === 1,
    hasSeparateAnswerFile: Number(row.has_separate_answer_file ?? 0) === 1,
    aiCompleteExplanation: Number(row.ai_complete_explanation ?? 1) === 1,
    enableDualVerify: Number(row.enable_dual_verify ?? 0) === 1,
    pageRange: String(row.page_range || ''),
    publishMode: String(row.publish_mode || 'bank_only') as ImportPublishMode,
    status: String(row.status || 'draft') as ImportJobStatus,
    progress: { ...defaultProgress, ...safeJsonParse<Partial<ImportJobProgress>>(String(row.progress_json || '{}'), {}) },
    stats: { ...defaultStats, ...safeJsonParse<Partial<ImportBatchStats>>(String(row.stats_json || '{}'), {}) },
    costEstimate: safeJsonParse<ImportCostEstimate | null>(String(row.cost_estimate_json || 'null'), null),
    errorMessage: String(row.error_message || ''),
    reviewerUserId: row.reviewer_user_id ? String(row.reviewer_user_id) : null,
    reviewNote: String(row.review_note || ''),
    publishedTemplateId: row.published_template_id ? String(row.published_template_id) : null,
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
  };
}

// Active abort controllers for graceful pause/cancel of running background jobs
const activeJobControllers = new Map<string, AbortController>();

function updateJobProgress(jobId: string, patch: Partial<ImportJobProgress>, nextStatus?: ImportJobStatus): void {
  const row = db.prepare('SELECT progress_json, status FROM question_import_jobs WHERE id = ?').get(jobId) as
    | { progress_json: string; status: string }
    | undefined;
  if (!row) return;
  const cur = safeJsonParse<ImportJobProgress>(row.progress_json || '{}', {
    phase: 'idle',
    totalChunks: 0,
    completedChunks: 0,
    currentPage: 0,
    totalPages: 0,
    extractedCount: 0,
    failedChunks: [],
    logs: [],
  });
  const merged: ImportJobProgress = {
    ...cur,
    ...patch,
    logs: patch.logs ? patch.logs.slice(-40) : cur.logs,
  };
  const now = nowIso();
  withDbRetry(() => {
    db.prepare(`
      UPDATE question_import_jobs
      SET progress_json = ?, status = COALESCE(?, status), heartbeat_at = ?, updated_at = ?
      WHERE id = ?
    `).run(JSON.stringify(merged), nextStatus ?? null, now, now, jobId);
  });
}

async function insertExtractedDraftItems(params: {
  jobId: string;
  courseId: string;
  contributorUserId: string;
  examYear: string;
  paperName: string;
  sourceFileId: string | null;
  availableMedia: Array<{ id: string; url: string; caption: string; pageNumber: number | null; contextText?: string }>;
  rawItems: ExtractedRawQuestion[];
  startSortOrder?: number;
  fromVisionScreenshot?: boolean;
}): Promise<number> {
  const now = nowIso();
  const cfg = getImportConfig();
  const maxQ = cfg.maxQuestionsPerJob;
  let sortOrder = params.startSortOrder ?? 0;
  let inserted = 0;

  for (const raw of params.rawItems) {
    if (sortOrder >= maxQ) break;

    // 1. Smart multi-region media binding:
    //    - Supports MULTIPLE visualRegions (figures, complex tables, option images, shared_material, cross-page diagrams, answer diagrams)!
    //    - Separates non-answer media (`matchedMedia`) from answer/explanation media (`matchedAnswerMedia`).
    //    - NEVER blindly attaches an entire answer-bearing lecture screenshot as a clean stem image!
    const matchedMedia: ImportMediaRef[] = [];
    const matchedAnswerMedia: ImportMediaRef[] = [];
    const pageCandidates = params.availableMedia.filter(
      (m) => raw.sourcePage && m.pageNumber === raw.sourcePage
    );
    const meta = raw.extractionMeta || {};
    const normalizedTables = normalizeStructuredTables(raw.structuredTables || []);
    const figHint = /(如图所示|如下图|见下图|见图\s*\d|如图\s*\d|拓扑|UML|用例图|类图|顺序图|状态图|活动图|电路图|运行截图|下表|填写下[面列]?的?表格|完成下表)/i.test(raw.stem);
    let imageIssueNote = '';

    const regionsToCrop =
      Array.isArray(meta.visualRegions) && meta.visualRegions.length > 0
        ? meta.visualRegions
        : meta.figureBbox
          ? [
              {
                role: 'stem' as QuestionMediaRole,
                bbox: meta.figureBbox,
                caption: `第${raw.rawNumber || sortOrder + 1}题配图`,
                pageNumber: raw.sourcePage,
              },
            ]
          : [];

    if (params.fromVisionScreenshot) {
      if (regionsToCrop.length > 0 && !meta.figureHasUnremovableAnnotations) {
        for (let ri = 0; ri < regionsToCrop.length; ri++) {
          const region = regionsToCrop[ri];
          const targetPage = region.pageNumber ?? raw.sourcePage;
          const srcMedia =
            params.availableMedia.find((m) => targetPage && m.pageNumber === targetPage) ||
            pageCandidates[0] ||
            params.availableMedia[0];
          if (!srcMedia) continue;

          const cropped = await cropFigureRegionFromMaterialMedia({
            sourceMaterialMediaId: srcMedia.id,
            bbox: region.bbox,
            courseId: params.courseId,
            jobId: params.jobId,
            ownerUserId: params.contributorUserId,
            caption: region.caption || `第${raw.rawNumber || sortOrder + 1}题${region.isTable ? '原卷表格' : '配图'}${regionsToCrop.length > 1 ? ` ${ri + 1}` : ''}`,
            pageNumber: targetPage,
          });
          if (cropped) {
            params.availableMedia.push({
              id: cropped.id,
              url: cropped.url,
              caption: cropped.caption,
              pageNumber: cropped.pageNumber,
              contextText: cropped.contextText,
            });
            const mediaRef: ImportMediaRef = {
              id: uid(),
              url: cropped.url,
              role: region.role || 'stem',
              optionKey: region.optionKey,
              subQuestionId: region.subQuestionId,
              sortOrder: ri,
              caption: cropped.caption,
              pageNumber: cropped.pageNumber,
              bbox: region.bbox,
              materialMediaId: cropped.id,
              sourceKind: 'original',
            };
            if (region.role === 'reference_answer' || region.role === 'explanation') {
              matchedAnswerMedia.push(mediaRef);
            } else {
              matchedMedia.push(mediaRef);
              if (region.isTable && normalizedTables.length > 0 && !normalizedTables[0].fallbackMediaId) {
                normalizedTables[0] = {
                  ...normalizedTables[0],
                  fallbackMediaId: cropped.id,
                  fallbackImageUrl: cropped.url,
                };
              }
            }
          } else {
            imageIssueNote = '配图自动裁剪未成功，已保留原图供人工裁剪核对（避免将含答案的整张截图直接作为配图）';
          }
        }
      } else if (meta.figureHasUnremovableAnnotations) {
        imageIssueNote = '题目必要配图存在难以可靠清除的教师批注，已保留原始截图供人工核对或替换配图';
      }
    } else if (pageCandidates.length > 0 && (figHint || params.availableMedia.length === 1)) {
      const m = pageCandidates[0];
      matchedMedia.push({
        id: uid(),
        url: m.url,
        role: 'stem',
        sortOrder: 0,
        caption: m.caption || '题目原图',
        pageNumber: m.pageNumber,
        materialMediaId: m.id,
        sourceKind: 'original',
      });
    }

    const flatCheck = detectFlattenedTableAnomaly({
      stem: raw.stem,
      type: raw.type,
      subQuestions: raw.subQuestions,
      structuredTables: normalizedTables,
      mediaItems: matchedMedia,
    });
    const imgAssess = assessQuestionImageDependency({
      stem: raw.stem,
      mediaCount: matchedMedia.length,
    });
    const needsImage =
      matchedMedia.length === 0 &&
      normalizedTables.length === 0 &&
      (imgAssess.needsImage ||
        flatCheck.missingTableAsset ||
        Boolean(meta.figureBbox) ||
        regionsToCrop.length > 0 ||
        Boolean(meta.figureHasUnremovableAnnotations));

    // 2. Multi-layer dedupe (against public course bank AND earlier items in this SAME batch!)
    const dup = analyzeQuestionDuplicate(params.courseId, {
      stem: raw.stem,
      options: raw.options,
      answer: raw.answer,
      jobId: params.jobId,
      maxSortOrder: sortOrder,
    });

    // 3. Deterministic KP matching
    const recKps = matchDraftItemKps(params.courseId, {
      stem: raw.stem,
      options: raw.options,
      answer: raw.answer,
      explanation: raw.explanation,
      hintNames: raw.kpHints,
    });

    const aiVerify: ImportDualVerifyInfo = { status: 'not_run' };
    const initialStatus: ImportItemStatus =
      dup.kind === 'answer_conflict' ? 'disputed' : 'pending_contributor';
    const baseIssues = buildDraftItemIssues({
      courseId: params.courseId,
      stem: raw.stem,
      type: raw.type,
      options: raw.options,
      answer: raw.answer,
      answerSource: raw.answerSource,
      explanation: raw.explanation,
      sharedMaterial: raw.sharedMaterial,
      subQuestions: raw.subQuestions,
      structuredTables: normalizedTables,
      scoringRubric: raw.scoringRubric,
      needsImage,
      mediaItems: matchedMedia,
      answerMediaItems: matchedAnswerMedia,
      dup,
      kps: recKps,
      aiVerify,
      extractionMeta: meta,
      status: initialStatus,
    });
    const mergedIssues = Array.from(new Set([...baseIssues, ...(raw.issues || [])]));

    db.prepare(`
      INSERT INTO question_import_items (
        id, job_id, course_id, contributor_user_id, status, section_title, paper_section_label, raw_number, sort_order,
        type, stem, options_json, answer, answer_source, original_answer, explanation,
        scoring_rubric_json, sub_questions_json, structured_tables_json, shared_material, difficulty, chapter_id,
        recommended_kps_json, suggested_new_kps_json, media_items_json, answer_media_items_json,
        source_file_id, source_page, exam_year, paper_name, paper_score,
        needs_image, image_issue_note, ai_model, ai_verify_json, extraction_meta_json, duplicate_json, issues_json,
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, '[]', ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?
      )
    `).run(
      uid(),
      params.jobId,
      params.courseId,
      params.contributorUserId,
      initialStatus,
      raw.sectionTitle,
      raw.paperSectionLabel || raw.sectionTitle || '',
      raw.rawNumber,
      sortOrder++,
      raw.type,
      raw.stem,
      JSON.stringify(raw.options),
      raw.answer,
      raw.answerSource,
      raw.originalAnswer,
      raw.explanation,
      JSON.stringify(raw.scoringRubric),
      JSON.stringify(raw.subQuestions),
      JSON.stringify(normalizedTables),
      raw.sharedMaterial,
      raw.difficulty,
      null,
      JSON.stringify(recKps),
      JSON.stringify(matchedMedia),
      JSON.stringify(matchedAnswerMedia),
      params.sourceFileId,
      raw.sourcePage,
      params.examYear,
      params.paperName,
      raw.paperScore,
      needsImage ? 1 : 0,
      needsImage ? imageIssueNote || flatCheck.reasons[0] || imgAssess.reason || '题干引用图表但尚未关联原图' : '',
      raw.aiModel,
      JSON.stringify(aiVerify),
      JSON.stringify(meta),
      JSON.stringify(dup),
      JSON.stringify(mergedIssues),
      now,
      now
    );
    inserted += 1;
  }

  return inserted;
}

/**
 * Create a new Smart Question Import job (all 5 entry modes: file, image, text, manual, material).
 */
export async function createImportJobForUser(params: {
  user: AuthUser;
  courseId: string;
  entryMode: ImportEntryMode;
  sourceType?: ImportSourceType;
  examYear?: string;
  semester?: string;
  paperName?: string;
  paperVariant?: '' | 'A' | 'B';
  hasAnswer?: boolean;
  hasSeparateAnswerFile?: boolean;
  aiCompleteExplanation?: boolean;
  enableDualVerify?: boolean;
  pageRange?: string;
  publishMode?: ImportPublishMode;
  rawPastedText?: string;
  rawAnswerText?: string;
  sourceMaterialId?: string;
  manualQuestion?: {
    type?: QuestionType;
    paperSectionLabel?: string;
    stem: string;
    options?: string[];
    answer?: string;
    explanation?: string;
    difficulty?: QuestionDifficulty;
    paperScore?: number | null;
    sharedMaterial?: string;
    subQuestions?: ImportSubQuestionItem[];
    structuredTables?: StructuredTableSpec[];
    chapterId?: string | null;
    kpIds?: string[];
  };
  uploadedFiles?: Array<{
    role: 'paper' | 'answer' | 'image';
    originalName: string;
    mimeType: string;
    fileSize: number;
    storagePath: string;
    sortOrder: number;
  }>;
  autoStart?: boolean;
}): Promise<{ job: QuestionImportJob; duplicateFileWarnings: string[]; tabularPreview?: { headers: string[]; sampleRows: Array<Record<string, string>>; suggestedMapping: ImportExcelColumnMapping } }> {
  const { user, courseId } = params;
  assertCourseAccess(user, courseId);
  assertDailyQuotaForUser(user);

  // Enforce private material isolation upfront when creating a material-based import job
  if (params.entryMode === 'material' && String(params.sourceMaterialId || '').trim()) {
    const matRow = assertMaterialAccessible(String(params.sourceMaterialId).trim(), user);
    if (String(matRow.course_id) !== courseId) {
      throw new HttpError(403, '所选资料不属于当前课程，禁止跨课程导入', 'FORBIDDEN');
    }
  }

  const cfg = getImportConfig();
  const jobId = uid();
  const now = nowIso();
  const files = params.uploadedFiles || [];

  // Validate file sizes
  for (const f of files) {
    if (f.fileSize > cfg.maxFileSizeMb * 1024 * 1024) {
      throw new HttpError(413, `文件「${f.originalName}」超过单文件大小上限 (${cfg.maxFileSizeMb} MB)`, 'FILE_TOO_LARGE');
    }
  }

  db.prepare(`
    INSERT INTO question_import_jobs (
      id, course_id, contributor_user_id, entry_mode, source_type, exam_year, semester,
      paper_name, paper_variant, has_answer, has_separate_answer_file,
      ai_complete_explanation, enable_dual_verify, page_range, publish_mode,
      status, progress_json, stats_json, source_material_id, raw_pasted_text, raw_answer_text,
      created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      'draft', '{}', '{}', ?, ?, ?,
      ?, ?
    )
  `).run(
    jobId,
    courseId,
    user.id,
    params.entryMode,
    params.sourceType || 'past_exam',
    String(params.examYear || '').trim(),
    String(params.semester || '').trim(),
    String(params.paperName || '').trim(),
    params.paperVariant || '',
    params.hasAnswer === false ? 0 : 1,
    params.hasSeparateAnswerFile ? 1 : 0,
    params.aiCompleteExplanation === false ? 0 : 1,
    params.enableDualVerify ? 1 : 0,
    String(params.pageRange || '').trim(),
    params.publishMode || 'bank_only',
    String(params.sourceMaterialId || '').trim(),
    String(params.rawPastedText || ''),
    String(params.rawAnswerText || ''),
    now,
    now
  );

  // Register uploaded files
  for (const f of files) {
    db.prepare(`
      INSERT INTO question_import_files (
        id, job_id, course_id, role, original_name, file_ext, mime_type, file_size,
        storage_path, sort_order, parse_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      uid(),
      jobId,
      courseId,
      f.role,
      f.originalName,
      path.extname(f.originalName).toLowerCase(),
      f.mimeType,
      f.fileSize,
      f.storagePath,
      f.sortOrder,
      now
    );
  }

  const duplicateFileWarnings: string[] = [];
  let tabularPreview: { headers: string[]; sampleRows: Array<Record<string, string>>; suggestedMapping: ImportExcelColumnMapping } | undefined;

  // Fast-path for manual single-question entry (instant, no heavy background wizard!)
  if (params.entryMode === 'manual' && params.manualQuestion) {
    const mq = params.manualQuestion;
    const raw: ExtractedRawQuestion = {
      rawNumber: '1',
      sectionTitle: mq.paperSectionLabel || '',
      paperSectionLabel: mq.paperSectionLabel || '',
      type: mq.type || 'single_choice',
      stem: String(mq.stem || '').trim(),
      options: Array.isArray(mq.options) ? mq.options.map(String).filter(Boolean) : [],
      answer: String(mq.answer || '').trim(),
      answerSource: mq.answer?.trim() ? 'manual_entry' : 'missing',
      originalAnswer: String(mq.answer || '').trim(),
      explanation: String(mq.explanation || '').trim(),
      scoringRubric: [],
      subQuestions: Array.isArray(mq.subQuestions) ? mq.subQuestions : [],
      structuredTables: normalizeStructuredTables(mq.structuredTables || []),
      sharedMaterial: String(mq.sharedMaterial || '').trim(),
      difficulty: mq.difficulty || 'medium',
      paperScore: mq.paperScore ?? null,
      sourcePage: 1,
      kpHints: [],
      aiModel: 'manual',
      issues: [],
    };
    await insertExtractedDraftItems({
      jobId,
      courseId,
      contributorUserId: user.id,
      examYear: String(params.examYear || ''),
      paperName: String(params.paperName || ''),
      sourceFileId: null,
      availableMedia: [],
      rawItems: [raw],
    });
    recomputeJobStats(jobId);
    updateJobProgress(jobId, { phase: 'done', totalChunks: 1, completedChunks: 1, extractedCount: 1, logs: ['手动录入 1 道题目，已自动完成查重与知识点推荐。'] }, 'review_ready');
  } else if (params.autoStart !== false) {
    // Run extraction (synchronous for small text/Excel/manual inputs, durable background for large files!)
    const isSmallSync =
      params.entryMode === 'text' ||
      (files.length === 1 && ['.csv', '.xlsx', '.json', '.txt', '.md'].includes(path.extname(files[0].originalName).toLowerCase()));
    if (isSmallSync) {
      const runInfo = await runImportJobPipeline(jobId, user);
      duplicateFileWarnings.push(...runInfo.duplicateFileWarnings);
      tabularPreview = runInfo.tabularPreview;
    } else {
      updateJobProgress(jobId, { phase: 'parsing_files', logs: ['任务已进入后台解析队列...'] }, 'queued');
      void runImportJobPipeline(jobId, user).catch((err) => {
        db.prepare(`UPDATE question_import_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?`).run(
          (err as Error).message,
          nowIso(),
          jobId
        );
      });
    }
  }

  const saved = db.prepare('SELECT * FROM question_import_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return { job: serializeImportJob(saved), duplicateFileWarnings, tabularPreview };
}

/**
 * Durable pipeline: parses files -> segments/extracts ALL questions (NO 15-question cap!) ->
 * binds separate answer sheets & media -> runs dedupe & KP matching -> optional AI completion/verify.
 * Supports pause / cancel / resume checkpoints!
 */
export async function runImportJobPipeline(
  jobId: string,
  user: AuthUser,
  options?: { useAiExtraction?: boolean; excelMapping?: ImportExcelColumnMapping; onlyFailedChunks?: boolean }
): Promise<{
  extractedCount: number;
  duplicateFileWarnings: string[];
  tabularPreview?: { headers: string[]; sampleRows: Array<Record<string, string>>; suggestedMapping: ImportExcelColumnMapping };
}> {
  const jobRow = db.prepare('SELECT * FROM question_import_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
  if (!jobRow) throw new HttpError(404, '录题任务不存在', 'NOT_FOUND');

  const courseId = String(jobRow.course_id);
  const courseRow = db.prepare('SELECT name FROM courses WHERE id = ?').get(courseId) as { name?: string } | undefined;
  const courseName = String(courseRow?.name || '当前课程');
  const cfg = getImportConfig();

  const controller = new AbortController();
  activeJobControllers.set(jobId, controller);
  const logs: string[] = [];
  const log = (msg: string) => {
    logs.push(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
    updateJobProgress(jobId, { logs });
  };

  const duplicateFileWarnings: string[] = [];
  let tabularPreview: { headers: string[]; sampleRows: Array<Record<string, string>>; suggestedMapping: ImportExcelColumnMapping } | undefined;

  try {
    updateJobProgress(jobId, { phase: 'parsing_files', logs: ['开始解析上传资料与文档结构...'] }, 'parsing');

    const fileRows = db
      .prepare('SELECT * FROM question_import_files WHERE job_id = ? ORDER BY sort_order ASC, created_at ASC')
      .all(jobId) as Array<Record<string, unknown>>;

    const paperTexts: Array<{ fileId: string | null; text: string; pages: ParsedPageUnit[] }> = [];
    const answerTexts: string[] = [];
    const allDirectSeeds: Array<{ fileId: string | null; seeds: NonNullable<ParsedImportFileResult['directQuestions']> }> = [];
    const allMedia: Array<{ id: string; url: string; caption: string; pageNumber: number | null; contextText?: string }> = [];
    let totalPages = 0;

    // 1. Parse all uploaded files (paper, image, separate answer)
    for (const fRow of fileRows) {
      if (isJobPausedOrCancelled(jobId, controller.signal)) {
        return { extractedCount: 0, duplicateFileWarnings, tabularPreview };
      }

      const fileId = String(fRow.id);
      const role = String(fRow.role || 'paper');
      const storagePath = String(fRow.storage_path || '');
      const origName = String(fRow.original_name || 'file');

      const parsed = await parseImportFile({
        filePath: storagePath,
        originalName: origName,
        courseId,
        jobId,
        ownerUserId: String(jobRow.contributor_user_id),
        pageRange: role === 'paper' ? String(jobRow.page_range || '') : undefined,
        maxPages: cfg.maxPagesPerJob,
      });

      // File SHA-256 duplicate warning (privacy-scoped: students only see their own jobs or published jobs)
      const hashDup = checkFileHashDuplicate(courseId, parsed.fileHash, jobId, user);
      if (hashDup.duplicated) {
        const warn = `文件「${origName}」与历史批次（${hashDup.previousPaperName}）内容哈希完全一致，已启用防重复入库保护。`;
        duplicateFileWarnings.push(warn);
        log(warn);
      }

      db.prepare(`
        UPDATE question_import_files
        SET file_hash = ?, page_count = ?, parse_status = ?, parse_engine = ?,
            extracted_text = ?, pages_json = ?, media_ids_json = ?, error_message = ?
        WHERE id = ?
      `).run(
        parsed.fileHash,
        parsed.pageCount,
        parsed.parseStatus,
        parsed.parseEngine,
        parsed.extractedText,
        JSON.stringify(buildParsedPagesTextPreview(parsed.pages)),
        JSON.stringify(parsed.media.map((m) => m.id)),
        parsed.errorMessage || '',
        fileId
      );

      for (const w of parsed.warnings) log(w);
      if (parsed.parseStatus === 'failed') {
        log(`文件「${origName}」解析失败：${parsed.errorMessage || '格式不支持'}`);
        continue;
      }

      for (const m of parsed.media) {
        allMedia.push({ id: m.id, url: m.url, caption: m.caption, pageNumber: m.pageNumber, contextText: m.contextText });
      }
      totalPages += parsed.pageCount;

      if (role === 'answer') {
        answerTexts.push(parsed.extractedText);
        log(`已解析独立答案文件「${origName}」（${parsed.extractedText.length} 字）`);
      } else {
        if (parsed.tabular) {
          tabularPreview = {
            headers: parsed.tabular.headers,
            sampleRows: parsed.tabular.rows.slice(0, 5),
            suggestedMapping: parsed.tabular.suggestedMapping,
          };
          const seeds = options?.excelMapping
            ? buildTabularQuestions(parsed.tabular, options.excelMapping)
            : parsed.directQuestions || [];
          allDirectSeeds.push({ fileId, seeds });
          log(`已解析结构化表格「${origName}」，识别 ${seeds.length} 道题目`);
        } else if (parsed.directQuestions && parsed.directQuestions.length > 0) {
          allDirectSeeds.push({ fileId, seeds: parsed.directQuestions });
          log(`已解析结构化 JSON「${origName}」，共 ${parsed.directQuestions.length} 道题目`);
        } else {
          paperTexts.push({ fileId, text: parsed.extractedText, pages: parsed.pages });
          log(`已解析「${origName}」（${parsed.parseEngine}，${parsed.pageCount} 页，${parsed.extractedText.length} 字）`);
        }
      }
    }

    // 2. Also handle pasted text OR existing course material source
    if (String(jobRow.raw_answer_text || '').trim()) {
      answerTexts.push(String(jobRow.raw_answer_text));
    }
    if (String(jobRow.entry_mode) === 'text' && String(jobRow.raw_pasted_text || '').trim()) {
      const txt = String(jobRow.raw_pasted_text);
      paperTexts.push({
        fileId: null,
        text: txt,
        pages: [{ pageNo: 1, text: txt, charCount: txt.length, mode: 'text', needsVision: false, mediaIds: [] }],
      });
      totalPages = Math.max(1, totalPages);
    }
    if (String(jobRow.entry_mode) === 'material' && String(jobRow.source_material_id || '').trim()) {
      const matRow = assertMaterialAccessible(String(jobRow.source_material_id), user);
      const mat =
        String(matRow.course_id) === courseId
          ? {
              id: String(matRow.id),
              title: String(matRow.title || ''),
              raw_text: String(matRow.raw_text || ''),
            }
          : undefined;
      if (mat && mat.raw_text) {
        paperTexts.push({
          fileId: null,
          text: mat.raw_text,
          pages: [{ pageNo: 1, text: mat.raw_text, charCount: mat.raw_text.length, mode: 'text', needsVision: false, mediaIds: [] }],
        });
        const matMedia = db
          .prepare('SELECT id, page_number, caption, context_text FROM material_media WHERE material_id = ?')
          .all(mat.id) as Array<{ id: string; page_number: number | null; caption: string; context_text: string }>;
        for (const mm of matMedia) {
          allMedia.push({
            id: mm.id,
            url: `/api/media/materials/${mm.id}`,
            caption: mm.caption,
            pageNumber: mm.page_number,
            contextText: mm.context_text,
          });
        }
        totalPages = Math.max(1, totalPages);
        log(`已载入课程资料「${mat.title}」（${mat.raw_text.length} 字，关联原图 ${matMedia.length} 张）`);
      }
    }

    const combinedAnswerText = answerTexts.join('\n\n');
    const existingCount = (
      db.prepare('SELECT COUNT(*) AS c FROM question_import_items WHERE job_id = ?').get(jobId) as { c: number }
    ).c;

    // Clear old draft items ONLY if starting a clean parse (never delete published items!)
    if (!options?.onlyFailedChunks && existingCount > 0) {
      db.prepare("DELETE FROM question_import_items WHERE job_id = ? AND published_question_id IS NULL").run(jobId);
    }

    updateJobProgress(jobId, { phase: 'extracting', totalPages: Math.max(1, totalPages), totalChunks: Math.max(1, paperTexts.length + allDirectSeeds.length) });

    let totalExtracted = 0;
    let sortCursor = 0;

    // 3A. Direct structured seeds (Excel/CSV/JSON)
    for (const group of allDirectSeeds) {
      const extracted = convertDirectSeedsToExtracted(group.seeds, combinedAnswerText);
      const count = await insertExtractedDraftItems({
        jobId,
        courseId,
        contributorUserId: String(jobRow.contributor_user_id),
        examYear: String(jobRow.exam_year || ''),
        paperName: String(jobRow.paper_name || ''),
        sourceFileId: group.fileId,
        availableMedia: allMedia,
        rawItems: extracted,
        startSortOrder: sortCursor,
      });
      sortCursor += count;
      totalExtracted += count;
    }

    // 3B. Multimodal Vision FIRST (for ALL images/screenshots/scanned pages) + deterministic text extraction
    const visionReady = resolveReadyVisionProvider(cfg.visionProvider || undefined, cfg.visionModel || undefined);
    let completedChunks = allDirectSeeds.length;
    const failedChunks: number[] = [];

    let recognitionSummary: ImportRecognitionSummary | undefined =
      allDirectSeeds.length > 0 ? { engine: 'local_structured' } : undefined;
    let totalVisionMs = 0;
    let totalVisionPromptTok = 0;
    let totalVisionCompletionTok = 0;
    let totalVisionTokens = 0;
    let totalVisionCost = 0;
    let hasVisionCost = false;
    let visionCurrency = 'USD';
    let visionPagesCount = 0;
    let stage2RefinedCount = 0;

    for (let idx = 0; idx < paperTexts.length; idx++) {
      if (isJobPausedOrCancelled(jobId, controller.signal)) {
        return { extractedCount: totalExtracted, duplicateFileWarnings, tabularPreview };
      }
      const entry = paperTexts[idx];
      const visionSucceededPages = new Set<number>();

      // Handle ALL pages marked needsVision (ALL uploaded images/screenshots + scanned/hybrid PDF pages!)
      const visionPages = entry.pages.filter((p) => p.needsVision && p.imageBase64);
      for (const vp of visionPages) {
        if (isJobPausedOrCancelled(jobId, controller.signal)) {
          return { extractedCount: totalExtracted, duplicateFileWarnings, tabularPreview };
        }
        updateJobProgress(jobId, { currentPage: vp.pageNo });

        let fallbackReason = '';
        if (visionReady) {
          try {
            const aiRes = await extractQuestionsChunkWithAi({
              chunkText: vp.text || '',
              courseName,
              pageNo: vp.pageNo,
              imageBase64: vp.imageBase64,
              providerId: visionReady.providerId,
              modelName: cfg.visionModel || visionReady.model,
              userId: user.id,
              courseId,
              jobId,
              signal: controller.signal,
            });

            totalVisionMs += aiRes.durationMs;
            visionPagesCount += 1;
            if (aiRes.usage) {
              if (aiRes.usage.promptTokens) totalVisionPromptTok += aiRes.usage.promptTokens;
              if (aiRes.usage.completionTokens) totalVisionCompletionTok += aiRes.usage.completionTokens;
              if (aiRes.usage.totalTokens) totalVisionTokens += aiRes.usage.totalTokens;
              if (aiRes.usage.estimatedCost !== null && aiRes.usage.estimatedCost !== undefined) {
                totalVisionCost += aiRes.usage.estimatedCost;
                hasVisionCost = true;
              }
              if (aiRes.usage.currency) visionCurrency = aiRes.usage.currency;
            }

            if (aiRes.items.length > 0) {
              // Stage 2: Targeted refinement ONLY for ambiguous / contradictory / low-confidence items!
              const refinedRes = await refineAmbiguousItemsStage2({
                items: aiRes.items,
                courseName,
                imageBase64: vp.imageBase64,
                providerId: visionReady.providerId,
                modelName: cfg.visionModel || visionReady.model,
                userId: user.id,
                courseId,
                jobId,
                signal: controller.signal,
              });
              stage2RefinedCount += refinedRes.refinedCount;

              const cnt = await insertExtractedDraftItems({
                jobId,
                courseId,
                contributorUserId: String(jobRow.contributor_user_id),
                examYear: String(jobRow.exam_year || ''),
                paperName: String(jobRow.paper_name || ''),
                sourceFileId: entry.fileId,
                availableMedia: allMedia,
                rawItems: refinedRes.items,
                startSortOrder: sortCursor,
                fromVisionScreenshot: true,
              });
              sortCursor += cnt;
              totalExtracted += cnt;
              visionSucceededPages.add(vp.pageNo);

              const engineName = aiRes.providerId === 'gemini' ? 'gemini_vision' : 'openai_vision';
              recognitionSummary = {
                engine: engineName,
                providerId: aiRes.providerId,
                model: aiRes.modelUsed,
                thinkingMode: aiRes.thinkingMode,
                durationMs: totalVisionMs,
                promptTokens: totalVisionPromptTok || null,
                completionTokens: totalVisionCompletionTok || null,
                totalTokens: totalVisionTokens || null,
                estimatedCost: hasVisionCost ? Math.round(totalVisionCost * 100000) / 100000 : null,
                currency: visionCurrency,
                visionPagesCount,
                stage2RefinedCount,
              };

              if (entry.fileId) {
                db.prepare(`UPDATE question_import_files SET parse_status = 'parsed', parse_engine = ? WHERE id = ?`).run(
                  `${engineName}:${aiRes.modelUsed}`,
                  entry.fileId
                );
              }
              log(
                `第 ${vp.pageNo} 页已通过多模态视觉模型（${aiRes.providerId}/${aiRes.modelUsed}，thinking=${aiRes.thinkingMode}，耗时 ${aiRes.durationMs}ms）清洗并提取 ${cnt} 题${
                  refinedRes.refinedCount > 0 ? `，其中 ${refinedRes.refinedCount} 题触发二阶段精校` : ''
                }`
              );
              continue;
            }
            fallbackReason = '多模态视觉模型未返回有效题目，已降级为本地 OCR/原图人工核对';
          } catch (err) {
            failedChunks.push(vp.pageNo);
            fallbackReason = `视觉模型（${visionReady.providerId}/${cfg.visionModel || visionReady.model}）调用失败：${(err as Error).message}，已降级为本地 OCR/原图核对`;
            log(`第 ${vp.pageNo} 页${fallbackReason}`);
          }
        } else {
          fallbackReason = '系统尚未配置支持视觉的多模态模型（如 Gemini），已降级为本地 OCR/原图人工核对';
          log(`第 ${vp.pageNo} 页${fallbackReason}`);
        }

        // Vision unavailable or failed -> record explicit fallback telemetry & degrade gracefully
        recognitionSummary = {
          engine: 'ocr_fallback',
          fallbackReason,
          visionPagesCount,
          stage2RefinedCount,
        };
        if (entry.fileId) {
          db.prepare(`UPDATE question_import_files SET parse_status = 'parsed', parse_engine = 'ocr_fallback' WHERE id = ?`).run(
            entry.fileId
          );
        }

        if (vp.text.trim().length >= 12) {
          const ocrExtracted = segmentExamTextDeterministically({
            rawText: vp.text,
            separateAnswerText: combinedAnswerText,
            defaultSourcePage: vp.pageNo,
          }).map((it) => ({
            ...it,
            aiModel: 'ocr_fallback',
            extractionMeta: {
              engine: 'ocr_fallback',
              fallbackReason,
              confidence: 0.55,
              typeConfidence: 0.6,
              suspectedRecognitionError: true,
            },
            issues: Array.from(new Set([...it.issues, '视觉模型未启用或失败，本结果来自 OCR 降级提取，请仔细核对'])),
          }));
          if (ocrExtracted.length > 0) {
            const cnt = await insertExtractedDraftItems({
              jobId,
              courseId,
              contributorUserId: String(jobRow.contributor_user_id),
              examYear: String(jobRow.exam_year || ''),
              paperName: String(jobRow.paper_name || ''),
              sourceFileId: entry.fileId,
              availableMedia: allMedia,
              rawItems: ocrExtracted,
              startSortOrder: sortCursor,
              fromVisionScreenshot: true,
            });
            sortCursor += cnt;
            totalExtracted += cnt;
            visionSucceededPages.add(vp.pageNo);
            continue;
          }
        }

        // Never silently ignore an unparsed scanned/image page -> create a reviewable draft with original image
        const placeholder: ExtractedRawQuestion = {
          rawNumber: String(sortCursor + 1),
          sectionTitle: '',
          type: 'short_answer',
          stem: vp.text.trim() || `【第 ${vp.pageNo} 页原图待人工补充题干】请在左侧对照原图完善题干与答案，或配置视觉模型后点击「AI 增强重新识别」。`,
          options: [],
          answer: '',
          answerSource: 'missing',
          originalAnswer: '',
          explanation: '',
          scoringRubric: [],
          subQuestions: [],
          sharedMaterial: '',
          difficulty: 'medium',
          paperScore: null,
          sourcePage: vp.pageNo,
          kpHints: [],
          aiModel: 'image_manual_review',
          issues: ['图片待人工核对或视觉模型识别'],
          extractionMeta: {
            engine: 'ocr_fallback',
            fallbackReason,
            confidence: 0.3,
            typeUncertain: true,
            suspectedRecognitionError: true,
          },
        };
        const cnt = await insertExtractedDraftItems({
          jobId,
          courseId,
          contributorUserId: String(jobRow.contributor_user_id),
          examYear: String(jobRow.exam_year || ''),
          paperName: String(jobRow.paper_name || ''),
          sourceFileId: entry.fileId,
          availableMedia: allMedia,
          rawItems: [placeholder],
          startSortOrder: sortCursor,
        });
        sortCursor += cnt;
        totalExtracted += cnt;
        visionSucceededPages.add(vp.pageNo);
      }

      // Text-rich content: ONLY process non-vision pages so vision screenshots are NEVER duplicated by raw OCR text!
      const nonVisionPages = entry.pages.filter((p) => !visionSucceededPages.has(p.pageNo) && p.text.trim().length > 0);
      const textContent =
        visionPages.length === 0
          ? entry.text.trim()
          : nonVisionPages.map((p) => `<!-- PAGE ${p.pageNo} -->\n${p.text.trim()}`).join('\n\n').trim();

      if (textContent.length > 0) {
        let extracted = segmentExamTextDeterministically({
          rawText: textContent,
          separateAnswerText: combinedAnswerText,
          defaultSourcePage: nonVisionPages[0]?.pageNo || entry.pages[0]?.pageNo || 1,
        });

        if (options?.useAiExtraction && textContent.length >= 20) {
          const chunks = splitTextIntoSafeChunks(textContent, 3600);
          const aiCollected: ExtractedRawQuestion[] = [];
          for (let ci = 0; ci < chunks.length; ci++) {
            if (isJobPausedOrCancelled(jobId, controller.signal)) break;
            try {
              const aiRes = await extractQuestionsChunkWithAi({
                chunkText: chunks[ci],
                courseName,
                pageNo: ci + 1,
                providerId: cfg.textExtractProvider || undefined,
                modelName: cfg.textExtractModel || undefined,
                userId: user.id,
                courseId,
                jobId,
                signal: controller.signal,
              });
              aiCollected.push(...aiRes.items);
            } catch (err) {
              failedChunks.push(ci + 1);
              log(`第 ${ci + 1} 分段 AI 提取失败（已回退本地切分）：${(err as Error).message}`);
            }
          }
          if (aiCollected.length > extracted.length) {
            extracted = aiCollected;
          }
        }

        const cnt = await insertExtractedDraftItems({
          jobId,
          courseId,
          contributorUserId: String(jobRow.contributor_user_id),
          examYear: String(jobRow.exam_year || ''),
          paperName: String(jobRow.paper_name || ''),
          sourceFileId: entry.fileId,
          availableMedia: allMedia,
          rawItems: extracted,
          startSortOrder: sortCursor,
        });
        sortCursor += cnt;
        totalExtracted += cnt;
        if (!recognitionSummary) {
          recognitionSummary = { engine: 'local_deterministic' };
        }
        log(`成功结构化提取 ${cnt} 道题目（已自动执行多维查重与知识点推荐）`);
      }

      completedChunks += 1;
      updateJobProgress(jobId, { completedChunks, extractedCount: totalExtracted, failedChunks, recognition: recognitionSummary });
    }

    const stats = recomputeJobStats(jobId);
    if (stats.missingNumbers.length > 0) {
      log(`题号连续性检查提示：检测到可能遗漏题号 ${stats.missingNumbers.slice(0, 12).join(', ')}，请在审核工作台核对。`);
    }

    const costEst = estimateImportCost({
      estimatedPages: Math.max(1, totalPages),
      estimatedQuestions: Math.max(1, totalExtracted),
      scannedPages: fileRows.filter((f) => String(f.parse_status) === 'needs_vision').length,
      aiCompleteExplanation: Number(jobRow.ai_complete_explanation ?? 1) === 1,
      enableDualVerify: Number(jobRow.enable_dual_verify ?? 0) === 1,
    });
    db.prepare('UPDATE question_import_jobs SET cost_estimate_json = ? WHERE id = ?').run(JSON.stringify(costEst), jobId);

    updateJobProgress(
      jobId,
      { phase: 'done', completedChunks, extractedCount: totalExtracted, failedChunks, logs, recognition: recognitionSummary },
      totalExtracted > 0 ? 'review_ready' : 'failed'
    );
    if (totalExtracted === 0) {
      db.prepare(`UPDATE question_import_jobs SET error_message = ? WHERE id = ?`).run(
        '未能从输入资料中识别到有效题目，请检查文件格式或手动录入。',
        jobId
      );
    }

    return { extractedCount: totalExtracted, duplicateFileWarnings, tabularPreview };
  } catch (err) {
    const msg = (err as Error).message || '解析任务失败';
    updateJobProgress(jobId, { phase: 'failed', logs: [...logs, `错误：${msg}`] }, 'failed');
    db.prepare('UPDATE question_import_jobs SET error_message = ?, updated_at = ? WHERE id = ?').run(msg, nowIso(), jobId);
    throw err;
  } finally {
    activeJobControllers.delete(jobId);
  }
}

function splitTextIntoSafeChunks(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let end = Math.min(text.length, cursor + maxChars);
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end);
      if (nl > cursor + maxChars * 0.6) end = nl;
    }
    chunks.push(text.slice(cursor, end).trim());
    cursor = end;
  }
  return chunks.filter(Boolean);
}

function isJobPausedOrCancelled(jobId: string, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  const row = db.prepare('SELECT status FROM question_import_jobs WHERE id = ?').get(jobId) as { status?: string } | undefined;
  const st = String(row?.status || '');
  if (st === 'pausing' || st === 'paused') {
    if (st === 'pausing') {
      db.prepare(`UPDATE question_import_jobs SET status = 'paused', updated_at = ? WHERE id = ?`).run(nowIso(), jobId);
    }
    return true;
  }
  return st === 'cancelled';
}

export function pauseImportJob(user: AuthUser, jobId: string): QuestionImportJob {
  assertImportJobAccess(user, jobId);
  const ctrl = activeJobControllers.get(jobId);
  if (ctrl) ctrl.abort();
  db.prepare(`UPDATE question_import_jobs SET status = 'paused', updated_at = ? WHERE id = ? AND status IN ('queued', 'parsing', 'pausing')`).run(
    nowIso(),
    jobId
  );
  const row = db.prepare('SELECT * FROM question_import_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return serializeImportJob(row);
}

export function cancelImportJob(user: AuthUser, jobId: string): QuestionImportJob {
  assertImportJobAccess(user, jobId);
  const ctrl = activeJobControllers.get(jobId);
  if (ctrl) ctrl.abort();
  db.prepare(`UPDATE question_import_jobs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status NOT IN ('published')`).run(
    nowIso(),
    jobId
  );
  const row = db.prepare('SELECT * FROM question_import_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return serializeImportJob(row);
}

export async function resumeOrRetryImportJob(
  user: AuthUser,
  jobId: string,
  options?: { useAiExtraction?: boolean; excelMapping?: ImportExcelColumnMapping }
): Promise<QuestionImportJob> {
  assertImportJobAccess(user, jobId);
  await runImportJobPipeline(jobId, user, options);
  const row = db.prepare('SELECT * FROM question_import_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return serializeImportJob(row);
}

/**
 * Crash / server-restart recovery: marks interrupted `parsing` / `queued` jobs cleanly as `paused`
 * with a clear recovery note so users can resume without losing uploaded files!
 */
export function recoverInterruptedImportJobs(): number {
  try {
    const res = db
      .prepare(`
        UPDATE question_import_jobs
        SET status = 'paused',
            error_message = CASE WHEN error_message = '' THEN '服务重启时解析中断，点击「继续解析」即可断点恢复' ELSE error_message END,
            updated_at = ?
        WHERE status IN ('queued', 'parsing', 'pausing')
      `)
      .run(nowIso());
    const changes = Number(res.changes || 0);
    if (changes > 0) {
      console.log(`[QuestionImport] Recovered ${changes} interrupted import job(s) to paused state.`);
    }
    return changes;
  } catch {
    return 0;
  }
}

export function getImportJobDetailForUser(user: AuthUser, jobId: string): QuestionImportJobDetail {
  const jobRow = assertImportJobAccess(user, jobId);
  const courseId = String(jobRow.course_id);

  const enrichedJobRow = db
    .prepare(`
      SELECT j.*, c.name AS course_name, c.school AS course_school, u.display_name AS contributor_name
      FROM question_import_jobs j
      LEFT JOIN courses c ON j.course_id = c.id
      LEFT JOIN users u ON j.contributor_user_id = u.id
      WHERE j.id = ?
    `)
    .get(jobId) as Record<string, unknown>;

  const files = (
    db.prepare('SELECT * FROM question_import_files WHERE job_id = ? ORDER BY sort_order ASC, created_at ASC').all(jobId) as Array<
      Record<string, unknown>
    >
  ).map(serializeImportFile);

  const items = (
    db.prepare('SELECT * FROM question_import_items WHERE job_id = ? ORDER BY sort_order ASC, created_at ASC').all(jobId) as Array<
      Record<string, unknown>
    >
  ).map(serializeImportItem);

  const availableMedia = (
    db
      .prepare('SELECT id, caption, page_number FROM material_media WHERE material_id = ? ORDER BY COALESCE(page_number, 0) ASC, sort_order ASC')
      .all(`import:${jobId}`) as Array<{ id: string; caption: string; page_number: number | null }>
  ).map((m) => ({
    id: m.id,
    url: `/api/media/materials/${m.id}`,
    caption: m.caption,
    pageNumber: m.page_number,
  }));

  const courseKps = (
    db
      .prepare(`
        SELECT kp.id, kp.name, kp.chapter_id, COALESCE(c.title, '未归类章节') AS chapter_title
        FROM knowledge_points kp
        LEFT JOIN chapters c ON kp.chapter_id = c.id
        WHERE kp.course_id = ?
        ORDER BY COALESCE(c.idx, 999) ASC, kp.kp_code ASC
      `)
      .all(courseId) as Array<{ id: string; name: string; chapter_id: string | null; chapter_title: string }>
  ).map((k) => ({ id: k.id, name: k.name, chapterId: k.chapter_id, chapterTitle: k.chapter_title }));

  const courseChapters = (
    db.prepare('SELECT id, title FROM chapters WHERE course_id = ? ORDER BY idx ASC').all(courseId) as Array<{
      id: string;
      title: string;
    }>
  ).map((c) => ({ id: c.id, title: c.title }));

  return {
    job: serializeImportJob(enrichedJobRow || jobRow),
    files,
    items,
    availableMedia,
    courseKps,
    courseChapters,
  };
}

export class ImportItemVersionConflictError extends HttpError {
  public readonly latestItem: QuestionImportDraftItem;
  constructor(latestItem: QuestionImportDraftItem) {
    super(
      409,
      `第 ${latestItem.rawNumber || '#'} 题在服务端已有较新修改（版本 ${latestItem.updatedAt}），已保护本地编辑，请对比合并或确认覆盖`,
      'VERSION_CONFLICT'
    );
    this.name = 'ImportItemVersionConflictError';
    this.latestItem = latestItem;
  }
}

/**
 * Guarantee a strictly monotonically advancing ISO timestamp so SQLite optimistic locking
 * detects rapid sequential updates even within the same millisecond.
 */
function nextMonotonicIso(prevIso?: string): string {
  const nowMs = Date.now();
  const prevMs = prevIso ? Date.parse(prevIso) : NaN;
  if (Number.isFinite(prevMs) && nowMs <= prevMs) {
    return new Date(prevMs + 1).toISOString();
  }
  return new Date(nowMs).toISOString();
}

export function updateImportItemForUser(
  user: AuthUser,
  itemId: string,
  patch: Partial<{
    sectionTitle: string;
    paperSectionLabel: string;
    rawNumber: string;
    type: QuestionType;
    customTypeLabel: string;
    stem: string;
    options: string[];
    answer: string;
    answerSource: QuestionImportDraftItem['answerSource'];
    explanation: string;
    scoringRubric: string[];
    subQuestions: ImportSubQuestionItem[];
    structuredTables: StructuredTableSpec[];
    sharedMaterial: string;
    difficulty: QuestionDifficulty;
    chapterId: string | null;
    recommendedKps: ImportRecommendedKp[];
    suggestedNewKps: string[];
    mediaItems: ImportMediaRef[];
    answerMediaItems: ImportMediaRef[];
    paperScore: number | null;
    needsImage: boolean;
    imageIssueNote: string;
    duplicateAction: 'reuse_existing' | 'create_new' | 'skip';
    decisionConfirmed: boolean;
    status: ImportItemStatus;
    reviewNote: string;
    /** Optimistic locking base version from client */
    expectedUpdatedAt: string;
    /** Explicit user override when resolving a 409 conflict */
    forceOverwrite: boolean;
    /** Explicit human review confirmation flags (autosave NEVER sets these) */
    confirmType: boolean;
    confirmRecognition: boolean;
    saveMode: 'autosave' | 'manual';
  }>
): QuestionImportDraftItem {
  const row = db.prepare('SELECT * FROM question_import_items WHERE id = ?').get(itemId) as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, '待审题目不存在', 'NOT_FOUND');
  assertImportJobAccess(user, String(row.job_id));

  const cur = serializeImportItem(row);
  if (cur.status === 'published' && user.role !== 'admin') {
    throw new HttpError(400, '已发布入库的题目不能由普通学生直接修改', 'ALREADY_PUBLISHED');
  }

  // Optimistic lock pre-check: reject stale edits with HTTP 409 + latest server item unless user explicitly overwrote
  const expectedVer =
    typeof patch.expectedUpdatedAt === 'string' && patch.expectedUpdatedAt.trim()
      ? patch.expectedUpdatedAt.trim()
      : null;
  if (expectedVer && !patch.forceOverwrite && cur.updatedAt !== expectedVer) {
    throw new ImportItemVersionConflictError(cur);
  }

  // Validate chapter belongs to same course if specified
  let nextChapterId = patch.chapterId !== undefined ? patch.chapterId : cur.chapterId;
  if (nextChapterId) {
    const chOk = db
      .prepare('SELECT id FROM chapters WHERE id = ? AND course_id = ? LIMIT 1')
      .get(nextChapterId, cur.courseId) as { id: string } | undefined;
    if (!chOk) throw new HttpError(400, '所选章节不属于当前课程', 'INVALID_CHAPTER');
  } else {
    nextChapterId = null;
  }

  // Validate referenced media assets belong to this course & are accessible to current user (prevents cross-user media theft!)
  const nextMedia = patch.mediaItems !== undefined ? patch.mediaItems : cur.mediaItems;
  const nextAnswerMedia = patch.answerMediaItems !== undefined ? patch.answerMediaItems : cur.answerMediaItems;
  if (patch.mediaItems !== undefined || patch.answerMediaItems !== undefined) {
    for (const ref of [...nextMedia, ...nextAnswerMedia]) {
      if (ref?.materialMediaId) {
        const resolved = resolveMaterialMediaFileForUser(user, ref.materialMediaId);
        if (resolved.item.courseId !== cur.courseId) {
          throw new HttpError(403, '无权引用其他课程的图片资源', 'FORBIDDEN');
        }
      }
    }
  }

  const nextStem = patch.stem !== undefined ? patch.stem : cur.stem;
  const nextType = patch.type !== undefined ? patch.type : cur.type;
  const rawNextOpts = patch.options !== undefined ? patch.options : cur.options;
  const rawNextAnswer = patch.answer !== undefined ? patch.answer : cur.answer;
  const rawNextSubQs = patch.subQuestions !== undefined ? patch.subQuestions : cur.subQuestions;
  const rawNextSharedMat = patch.sharedMaterial !== undefined ? patch.sharedMaterial : cur.sharedMaterial;
  const rawNextRubric = patch.scoringRubric !== undefined ? patch.scoringRubric : cur.scoringRubric;

  // Clean up incompatible fields when question type changes (e.g. choice -> short_answer clears options)
  const sanitized = sanitizeFieldsForQuestionType({
    prevType: cur.type,
    nextType,
    options: rawNextOpts,
    answer: rawNextAnswer,
    subQuestions: rawNextSubQs,
    sharedMaterial: rawNextSharedMat,
    scoringRubric: rawNextRubric,
  });

  const nextOpts = sanitized.options;
  const nextAnswer = sanitized.answer;
  const nextSubQs = sanitized.subQuestions;
  const nextTables =
    patch.structuredTables !== undefined
      ? normalizeStructuredTables(patch.structuredTables)
      : cur.structuredTables || [];
  const nextPaperSectionLabel =
    patch.paperSectionLabel !== undefined
      ? String(patch.paperSectionLabel).trim()
      : patch.sectionTitle !== undefined && !cur.paperSectionLabel
        ? String(patch.sectionTitle).trim()
        : cur.paperSectionLabel || '';
  const nextSharedMat = sanitized.sharedMaterial;
  const nextRubric = sanitized.scoringRubric;
  const nextExplanation = patch.explanation !== undefined ? patch.explanation : cur.explanation;
  const nextKps = patch.recommendedKps !== undefined ? patch.recommendedKps : cur.recommendedKps;
  const nextNeedsImg = patch.needsImage !== undefined ? patch.needsImage : nextMedia.length > 0 ? false : cur.needsImage;

  // Compute ACTUAL field diffs (frontend autosave sends full serialized payload, so key presence !== change!)
  const typeActuallyChanged = nextType !== cur.type;
  const stemActuallyChanged = nextStem.trim() !== cur.stem.trim();
  const optionsActuallyChanged = JSON.stringify(nextOpts) !== JSON.stringify(cur.options);
  const answerActuallyChanged = nextAnswer.trim() !== cur.answer.trim();
  const contentChanged =
    typeActuallyChanged || stemActuallyChanged || optionsActuallyChanged || answerActuallyChanged;

  const nextDup: ImportDuplicateInfo = contentChanged
    ? analyzeQuestionDuplicate(cur.courseId, {
        stem: nextStem,
        options: nextOpts,
        answer: nextAnswer,
        jobId: cur.jobId,
        excludeItemId: cur.id,
        maxSortOrder: cur.sortOrder,
      })
    : { ...cur.duplicate };

  if (patch.duplicateAction) {
    nextDup.actionOnPublish = patch.duplicateAction;
    nextDup.decisionConfirmed = patch.decisionConfirmed !== undefined ? Boolean(patch.decisionConfirmed) : true;
  } else if (patch.decisionConfirmed !== undefined) {
    nextDup.decisionConfirmed = Boolean(patch.decisionConfirmed);
  }

  const answerEditedByHuman = answerActuallyChanged && nextAnswer.trim() !== '';
  let nextAnswerSource = patch.answerSource ?? cur.answerSource;
  if (!patch.answerSource) {
    if (patch.answer !== undefined && !nextAnswer.trim()) {
      nextAnswerSource = 'missing';
    } else if (answerEditedByHuman) {
      nextAnswerSource = user.role === 'admin' ? 'human_verified' : 'manual_entry';
    } else if (nextAnswer.trim() && cur.answerSource === 'missing') {
      nextAnswerSource = user.role === 'admin' ? 'human_verified' : 'manual_entry';
    }
  }

  // If human edits answer after a dual-model conflict, preserve history while updating status cleanly
  const nextAiVerify: ImportDualVerifyInfo =
    answerEditedByHuman && cur.aiVerify.status === 'conflict'
      ? {
          ...cur.aiVerify,
          conflictSummary: `${cur.aiVerify.conflictSummary || '双模型存在分歧'}（已由人工修改并确认答案）`,
        }
      : cur.aiVerify;

  // Students (and plain autosave!) cannot automatically stamp 'approved' or 'published'
  const isAutosave = patch.saveMode === 'autosave';
  let nextStatus = cur.status;
  if (patch.status && !isAutosave) {
    if (user.role === 'admin' || ['draft', 'pending_contributor', 'pending_admin'].includes(patch.status)) {
      nextStatus = patch.status;
    }
  } else if (nextDup.kind === 'answer_conflict' && !nextDup.decisionConfirmed) {
    nextStatus = 'disputed';
  } else if (cur.status === 'disputed' && (nextDup.kind !== 'answer_conflict' || nextDup.decisionConfirmed)) {
    if (nextAiVerify.status !== 'conflict' || nextAnswerSource === 'human_verified' || nextAnswerSource === 'manual_entry') {
      nextStatus = user.role === 'admin' ? 'pending_admin' : 'pending_contributor';
    }
  }

  // Preserve ALL original AI evidence, confidence, stage2 review logs & anomaly flags.
  // Modifying explanation / score / chapter / autosaving full unchanged fields MUST NEVER clear typeUncertain or suspectedRecognitionError!
  const prevMeta: ImportExtractionMeta = { ...(cur.extractionMeta || {}) };
  const now = nextMonotonicIso(cur.updatedAt);

  // Re-run deterministic type cross-validation when core question fields actually changed
  const cvAfterEdit = contentChanged
    ? crossValidateExtractedQuestion({
        rawNumber: patch.rawNumber ?? cur.rawNumber,
        sectionTitle: patch.sectionTitle ?? cur.sectionTitle,
        type: nextType,
        stem: nextStem,
        options: nextOpts,
        answer: nextAnswer,
        answerSource: nextAnswerSource,
        originalAnswer: cur.originalAnswer,
        explanation: nextExplanation,
        scoringRubric: nextRubric,
        subQuestions: nextSubQs,
        sharedMaterial: nextSharedMat,
        difficulty: patch.difficulty ?? cur.difficulty,
        paperScore: patch.paperScore !== undefined ? patch.paperScore : cur.paperScore,
        sourcePage: cur.sourcePage,
        kpHints: [],
        aiModel: cur.aiModel,
        issues: [],
        extractionMeta: prevMeta,
      })
    : null;

  let nextTypeUncertain = Boolean(prevMeta.typeUncertain);
  let nextSuspectedError = Boolean(prevMeta.suspectedRecognitionError);
  let nextHumanConfirmedType = prevMeta.humanConfirmedType;
  let nextHumanConfirmedRecognition = prevMeta.humanConfirmedRecognition;
  let nextHumanConfirmedAt = prevMeta.humanConfirmedAt;
  let nextHumanConfirmedBy = prevMeta.humanConfirmedByUserId;

  // Explicit human confirmation (never sent by plain autosave!)
  if (patch.confirmType === true && !isAutosave) {
    nextTypeUncertain = false;
    nextHumanConfirmedType = true;
    nextHumanConfirmedAt = now;
    nextHumanConfirmedBy = user.id;
  } else if (typeActuallyChanged) {
    // Human genuinely switched the question type: resolve uncertainty ONLY if the new type is structurally consistent!
    nextTypeUncertain = cvAfterEdit ? !cvAfterEdit.consistent : false;
    if (!nextTypeUncertain) {
      nextHumanConfirmedType = true;
      nextHumanConfirmedAt = now;
      nextHumanConfirmedBy = user.id;
    }
  } else if (cvAfterEdit && !cvAfterEdit.consistent) {
    // Edited stem/options/answer introduced a new type contradiction -> flag typeUncertain!
    nextTypeUncertain = true;
  }

  if (patch.confirmRecognition === true && !isAutosave) {
    nextSuspectedError = false;
    nextHumanConfirmedRecognition = true;
    nextHumanConfirmedAt = now;
    nextHumanConfirmedBy = user.id;
  } else if (cvAfterEdit && !cvAfterEdit.consistent) {
    nextSuspectedError = true;
  }

  const nextExtractionMeta: ImportExtractionMeta = {
    ...prevMeta,
    originalAiType: prevMeta.originalAiType || (typeActuallyChanged ? cur.type : prevMeta.originalAiType),
    typeUncertain: nextTypeUncertain,
    suspectedRecognitionError: nextSuspectedError,
    humanConfirmedType: nextHumanConfirmedType,
    humanConfirmedRecognition: nextHumanConfirmedRecognition,
    humanConfirmedAt: nextHumanConfirmedAt,
    humanConfirmedByUserId: nextHumanConfirmedBy,
  };

  const nextIssues = buildDraftItemIssues({
    courseId: cur.courseId,
    stem: nextStem,
    type: nextType,
    options: nextOpts,
    answer: nextAnswer,
    answerSource: nextAnswerSource,
    explanation: nextExplanation,
    sharedMaterial: nextSharedMat,
    subQuestions: nextSubQs,
    structuredTables: nextTables,
    scoringRubric: nextRubric,
    needsImage: nextNeedsImg,
    mediaItems: nextMedia,
    answerMediaItems: nextAnswerMedia,
    dup: nextDup,
    kps: nextKps,
    aiVerify: nextAiVerify,
    extractionMeta: nextExtractionMeta,
    status: nextStatus,
  });
  if (nextExtractionMeta.typeUncertain && !nextIssues.includes('题型待人工确认')) {
    nextIssues.push('题型待人工确认');
  }
  if (nextExtractionMeta.suspectedRecognitionError && !nextIssues.includes('疑似识别异常（需人工复核确认）')) {
    nextIssues.push('疑似识别异常（需人工复核确认）');
  }
  if (
    nextExtractionMeta.candidateAnswerEvidence &&
    !nextExtractionMeta.humanConfirmedRecognition &&
    !answerEditedByHuman &&
    !nextIssues.some((s) => s.includes('候选答案线索'))
  ) {
    nextIssues.push('含教师手写/勾画候选答案线索（需人工确认为标准答案）');
  }

  // Atomic conditional UPDATE for optimistic locking:
  // If expectedUpdatedAt is supplied (and not forceOverwrite), WHERE id = ? AND updated_at = ? guarantees zero lost updates!
  const updateParams = [
    patch.sectionTitle ?? cur.sectionTitle,
    nextPaperSectionLabel,
    patch.rawNumber ?? cur.rawNumber,
    nextType,
    patch.customTypeLabel ?? cur.customTypeLabel ?? '',
    nextStem,
    JSON.stringify(nextOpts),
    nextAnswer,
    nextAnswerSource,
    nextExplanation,
    JSON.stringify(nextRubric),
    JSON.stringify(nextSubQs),
    JSON.stringify(nextTables),
    nextSharedMat,
    patch.difficulty ?? cur.difficulty,
    nextChapterId,
    JSON.stringify(nextKps),
    JSON.stringify(patch.suggestedNewKps ?? cur.suggestedNewKps),
    JSON.stringify(nextMedia),
    JSON.stringify(nextAnswerMedia),
    patch.paperScore !== undefined ? patch.paperScore : cur.paperScore,
    nextNeedsImg ? 1 : 0,
    patch.imageIssueNote ?? (nextNeedsImg ? cur.imageIssueNote : ''),
    JSON.stringify(nextAiVerify),
    JSON.stringify(nextExtractionMeta),
    JSON.stringify(nextDup),
    JSON.stringify(nextIssues),
    nextStatus,
    patch.reviewNote ?? cur.reviewNote,
    now,
    itemId,
  ];

  const whereClause = expectedVer && !patch.forceOverwrite ? 'WHERE id = ? AND updated_at = ?' : 'WHERE id = ?';
  if (expectedVer && !patch.forceOverwrite) {
    updateParams.push(expectedVer);
  }

  const updateRes = db.prepare(`
    UPDATE question_import_items
    SET section_title = ?, paper_section_label = ?, raw_number = ?, type = ?, custom_type_label = ?,
        stem = ?, options_json = ?, answer = ?, answer_source = ?, explanation = ?,
        scoring_rubric_json = ?, sub_questions_json = ?, structured_tables_json = ?, shared_material = ?,
        difficulty = ?, chapter_id = ?, recommended_kps_json = ?, suggested_new_kps_json = ?,
        media_items_json = ?, answer_media_items_json = ?, paper_score = ?,
        needs_image = ?, image_issue_note = ?, ai_verify_json = ?, extraction_meta_json = ?, duplicate_json = ?, issues_json = ?,
        status = ?, review_note = ?, updated_at = ?
    ${whereClause}
  `).run(...updateParams);

  if (expectedVer && !patch.forceOverwrite && Number(updateRes.changes || 0) === 0) {
    const latestRow = db.prepare('SELECT * FROM question_import_items WHERE id = ?').get(itemId) as Record<string, unknown> | undefined;
    if (!latestRow) throw new HttpError(404, '待审题目不存在', 'NOT_FOUND');
    throw new ImportItemVersionConflictError(serializeImportItem(latestRow));
  }

  recomputeJobStats(cur.jobId);
  const updated = db.prepare('SELECT * FROM question_import_items WHERE id = ?').get(itemId) as Record<string, unknown>;
  return serializeImportItem(updated);
}

export function deleteImportItemForUser(user: AuthUser, itemId: string): { ok: true } {
  const row = db.prepare('SELECT job_id, status FROM question_import_items WHERE id = ?').get(itemId) as
    | { job_id: string; status: string }
    | undefined;
  if (!row) throw new HttpError(404, '待审题目不存在', 'NOT_FOUND');
  assertImportJobAccess(user, row.job_id);
  if (row.status === 'published') throw new HttpError(400, '已发布题目不能从草稿箱删除', 'ALREADY_PUBLISHED');
  db.prepare('DELETE FROM question_import_items WHERE id = ?').run(itemId);
  recomputeJobStats(row.job_id);
  return { ok: true };
}

/** Split an accidentally merged staging item into two separate items at a character index or double-newline */
export function splitImportItemForUser(user: AuthUser, itemId: string, splitTextMarker?: string): QuestionImportDraftItem[] {
  const row = db.prepare('SELECT * FROM question_import_items WHERE id = ?').get(itemId) as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, '题目不存在', 'NOT_FOUND');
  assertImportJobAccess(user, String(row.job_id));
  const cur = serializeImportItem(row);
  if (cur.status === 'published') throw new HttpError(400, '已发布题目不能直接拆分', 'ALREADY_PUBLISHED');

  let partA = cur.stem;
  let partB = '';
  if (splitTextMarker && cur.stem.includes(splitTextMarker)) {
    const idx = cur.stem.indexOf(splitTextMarker);
    partA = cur.stem.slice(0, idx).trim();
    partB = cur.stem.slice(idx).trim();
  } else {
    const nlIdx = cur.stem.indexOf('\n\n', Math.floor(cur.stem.length * 0.25));
    const cut = nlIdx > 0 ? nlIdx : Math.floor(cur.stem.length / 2);
    partA = cur.stem.slice(0, cut).trim();
    partB = cur.stem.slice(cut).trim();
  }
  if (!partA || !partB) throw new HttpError(400, '题干过短无法拆分', 'CANNOT_SPLIT');

  const first = updateImportItemForUser(user, itemId, { stem: partA });
  const now = nowIso();
  const secondId = uid();
  const dupB = analyzeQuestionDuplicate(cur.courseId, { stem: partB, options: [], answer: '' });
  const kpsB = matchDraftItemKps(cur.courseId, { stem: partB });

  db.prepare(`
    INSERT INTO question_import_items (
      id, job_id, course_id, contributor_user_id, status, section_title, raw_number, sort_order,
      type, stem, options_json, answer, answer_source, explanation, difficulty, chapter_id,
      recommended_kps_json, media_items_json, source_file_id, source_page, exam_year, paper_name,
      duplicate_json, issues_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'pending_contributor', ?, ?, ?, ?, ?, '[]', '', 'missing', '', ?, ?, ?, '[]', ?, ?, ?, ?, ?, '["缺少标准答案"]', ?, ?)
  `).run(
    secondId,
    cur.jobId,
    cur.courseId,
    cur.contributorUserId,
    cur.sectionTitle,
    `${cur.rawNumber}-2`,
    cur.sortOrder + 0.5,
    cur.type,
    partB,
    cur.difficulty,
    cur.chapterId,
    JSON.stringify(kpsB),
    cur.sourceFileId,
    cur.sourcePage,
    cur.examYear,
    cur.paperName,
    JSON.stringify(dupB),
    now,
    now
  );
  recomputeJobStats(cur.jobId);
  const secondRow = db.prepare('SELECT * FROM question_import_items WHERE id = ?').get(secondId) as Record<string, unknown>;
  return [first, serializeImportItem(secondRow)];
}

/** Merge two cross-page staging items into one combined item */
export function mergeImportItemsForUser(user: AuthUser, primaryId: string, secondaryId: string): QuestionImportDraftItem {
  const rowA = db.prepare('SELECT * FROM question_import_items WHERE id = ?').get(primaryId) as Record<string, unknown> | undefined;
  const rowB = db.prepare('SELECT * FROM question_import_items WHERE id = ?').get(secondaryId) as Record<string, unknown> | undefined;
  if (!rowA || !rowB || String(rowA.job_id) !== String(rowB.job_id)) {
    throw new HttpError(400, '请选择同一批次中的两道相邻题目进行合并', 'INVALID_MERGE');
  }
  assertImportJobAccess(user, String(rowA.job_id));
  const a = serializeImportItem(rowA);
  const b = serializeImportItem(rowB);
  if (a.status === 'published' || b.status === 'published') {
    throw new HttpError(400, '已发布题目不能再与草稿合并', 'ALREADY_PUBLISHED');
  }

  const merged = updateImportItemForUser(user, primaryId, {
    stem: `${a.stem}\n${b.stem}`.trim(),
    options: a.options.length > 0 ? [...a.options, ...b.options] : b.options,
    answer: a.answer || b.answer,
    explanation: [a.explanation, b.explanation].filter(Boolean).join('\n'),
    mediaItems: [...a.mediaItems, ...b.mediaItems],
  });
  db.prepare('DELETE FROM question_import_items WHERE id = ?').run(secondaryId);
  recomputeJobStats(a.jobId);
  return merged;
}

export function batchUpdateImportItemsForUser(
  user: AuthUser,
  jobId: string,
  itemIds: string[],
  patch: {
    chapterId?: string | null;
    difficulty?: QuestionDifficulty;
    type?: QuestionType;
    addKpId?: string;
  }
): { updatedCount: number } {
  const jobRow = assertImportJobAccess(user, jobId);
  const courseId = String(jobRow.course_id);
  let kpRow: { id: string; name: string; chapter_title: string } | undefined;
  if (patch.addKpId) {
    kpRow = db
      .prepare(`
        SELECT kp.id, kp.name, COALESCE(c.title, '未归类章节') AS chapter_title
        FROM knowledge_points kp LEFT JOIN chapters c ON kp.chapter_id = c.id
        WHERE kp.id = ? AND kp.course_id = ?
      `)
      .get(patch.addKpId, courseId) as { id: string; name: string; chapter_title: string } | undefined;
    if (!kpRow) throw new HttpError(400, '批量关联的知识点不属于当前课程', 'INVALID_KP');
  }

  let updatedCount = 0;
  for (const id of itemIds) {
    const row = db.prepare('SELECT * FROM question_import_items WHERE id = ? AND job_id = ?').get(id, jobId) as
      | Record<string, unknown>
      | undefined;
    if (!row) continue;
    const cur = serializeImportItem(row);
    const nextKps = [...cur.recommendedKps];
    if (kpRow && !nextKps.some((k) => k.kpId === kpRow!.id)) {
      nextKps.push({
        kpId: kpRow.id,
        kpName: kpRow.name,
        chapterTitle: kpRow.chapter_title,
        confidence: 1,
        role: nextKps.length === 0 ? 'core' : 'auxiliary',
        reason: '批量手动关联',
        confirmed: true,
      });
    }
    updateImportItemForUser(user, id, {
      chapterId: patch.chapterId !== undefined ? patch.chapterId : undefined,
      difficulty: patch.difficulty,
      type: patch.type,
      recommendedKps: kpRow ? nextKps : undefined,
    });
    updatedCount += 1;
  }
  return { updatedCount };
}

export async function runAiCompleteOnItemForUser(user: AuthUser, itemId: string): Promise<QuestionImportDraftItem> {
  const row = db.prepare('SELECT * FROM question_import_items WHERE id = ?').get(itemId) as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, '题目不存在', 'NOT_FOUND');
  assertImportJobAccess(user, String(row.job_id));
  const cur = serializeImportItem(row);
  if (cur.status === 'published') throw new HttpError(400, '已发布题目不能直接拆分', 'ALREADY_PUBLISHED');
  const courseRow = db.prepare('SELECT name FROM courses WHERE id = ?').get(cur.courseId) as { name?: string } | undefined;
  const cfg = getImportConfig();

  const completed = await completeItemAnswerWithAi({
    courseName: String(courseRow?.name || '当前课程'),
    item: {
      type: cur.type,
      stem: cur.stem,
      options: cur.options,
      answer: cur.answer,
      sharedMaterial: cur.sharedMaterial,
      subQuestions: cur.subQuestions,
    },
    userId: user.id,
    courseId: cur.courseId,
    jobId: cur.jobId,
    providerId: cfg.answerCompleteProvider || undefined,
    modelName: cfg.answerCompleteModel || undefined,
  });

  const keepOriginal = Boolean(cur.originalAnswer.trim());
  const nextAns = keepOriginal ? cur.answer : completed.answer;
  const nextSource = keepOriginal ? cur.answerSource : completed.answer ? 'ai_completed' : cur.answerSource;
  const nextKps =
    cur.recommendedKps.length > 0
      ? cur.recommendedKps
      : matchDraftItemKps(cur.courseId, {
          stem: cur.stem,
          options: cur.options,
          answer: nextAns,
          explanation: completed.explanation,
          hintNames: completed.kpHints,
        });

  return updateImportItemForUser(user, itemId, {
    answer: nextAns,
    answerSource: nextSource,
    explanation: completed.explanation || cur.explanation,
    scoringRubric: completed.scoringRubric.length > 0 ? completed.scoringRubric : cur.scoringRubric,
    recommendedKps: nextKps,
  });
}

export async function runDualVerifyOnItemForUser(user: AuthUser, itemId: string): Promise<QuestionImportDraftItem> {
  const row = db.prepare('SELECT * FROM question_import_items WHERE id = ?').get(itemId) as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, '题目不存在', 'NOT_FOUND');
  assertImportJobAccess(user, String(row.job_id));
  const cur = serializeImportItem(row);
  if (cur.status === 'published') throw new HttpError(400, '已发布题目不能直接拆分', 'ALREADY_PUBLISHED');
  const courseRow = db.prepare('SELECT name FROM courses WHERE id = ?').get(cur.courseId) as { name?: string } | undefined;
  const cfg = getImportConfig();

  const verify = await crossVerifyItemWithAi({
    courseName: String(courseRow?.name || '当前课程'),
    item: {
      type: cur.type,
      stem: cur.stem,
      options: cur.options,
      answer: cur.answer,
      sharedMaterial: cur.sharedMaterial,
    },
    primaryModel: cur.aiModel || 'original',
    userId: user.id,
    courseId: cur.courseId,
    jobId: cur.jobId,
    preferredVerifyProvider: cfg.crossVerifyProvider || undefined,
    preferredVerifyModel: cfg.crossVerifyModel || undefined,
  });

  const nextStatus: ImportItemStatus = verify.status === 'conflict' ? 'disputed' : cur.status;
  const nextAnsSource = verify.status === 'consistent' && cur.answerSource === 'ai_completed' ? 'ai_verified' : cur.answerSource;
  const nextIssues = buildDraftItemIssues({
    courseId: cur.courseId,
    stem: cur.stem,
    type: cur.type,
    options: cur.options,
    answer: cur.answer,
    answerSource: nextAnsSource,
    explanation: cur.explanation,
    sharedMaterial: cur.sharedMaterial,
    subQuestions: cur.subQuestions,
    scoringRubric: cur.scoringRubric,
    needsImage: cur.needsImage,
    mediaItems: cur.mediaItems,
    answerMediaItems: cur.answerMediaItems,
    dup: cur.duplicate,
    kps: cur.recommendedKps,
    aiVerify: verify,
    status: nextStatus,
  });

  db.prepare(`
    UPDATE question_import_items
    SET ai_verify_json = ?, status = ?, answer_source = ?, issues_json = ?, updated_at = ?
    WHERE id = ?
  `).run(JSON.stringify(verify), nextStatus, nextAnsSource, JSON.stringify(nextIssues), nowIso(), itemId);
  recomputeJobStats(cur.jobId);

  const updated = db.prepare('SELECT * FROM question_import_items WHERE id = ?').get(itemId) as Record<string, unknown>;
  return serializeImportItem(updated);
}

export function batchConfirmHighConfidenceItemsForUser(
  user: AuthUser,
  jobId: string,
  minConfidence = 0.85
): { confirmedCount: number; skippedCount: number; skippedReasons: Array<{ itemId: string; rawNumber: string; reason: string }> } {
  assertImportJobAccess(user, jobId);
  const rows = db
    .prepare("SELECT * FROM question_import_items WHERE job_id = ? AND status NOT IN ('published', 'rejected', 'disabled')")
    .all(jobId) as Array<Record<string, unknown>>;

  const targetStatus: ImportItemStatus = user.role === 'admin' ? 'approved' : 'pending_admin';
  let confirmedCount = 0;
  let skippedCount = 0;
  const skippedReasons: Array<{ itemId: string; rawNumber: string; reason: string }> = [];

  for (const r of rows) {
    const it = serializeImportItem(r);
    const meta = it.extractionMeta || {};
    const conf = typeof meta.confidence === 'number' ? meta.confidence : 0.9;
    const typeConf = typeof meta.typeConfidence === 'number' ? meta.typeConfidence : 0.9;

    // 1. Re-run deterministic type & structure cross-validation BEFORE high-confidence batch confirm!
    const cv = crossValidateExtractedQuestion({
      rawNumber: it.rawNumber,
      sectionTitle: it.sectionTitle,
      type: it.type,
      stem: it.stem,
      options: it.options,
      answer: it.answer,
      answerSource: it.answerSource,
      originalAnswer: it.originalAnswer,
      explanation: it.explanation,
      scoringRubric: it.scoringRubric,
      subQuestions: it.subQuestions,
      sharedMaterial: it.sharedMaterial,
      difficulty: it.difficulty,
      paperScore: it.paperScore,
      sourcePage: it.sourcePage,
      kpHints: [],
      aiModel: it.aiModel,
      issues: it.issues,
      extractionMeta: meta,
    });

    const reasons: string[] = [];
    if (conf < minConfidence || typeConf < minConfidence) reasons.push(`置信度偏低 (${Math.round(Math.min(conf, typeConf) * 100)}%)`);
    if (meta.typeUncertain) reasons.push('题型待人工确认');
    if (meta.suspectedRecognitionError) reasons.push('存在未确认的识别异常');
    if (meta.figureHasUnremovableAnnotations) reasons.push('配图含难以清除的教师批注');
    if (meta.candidateAnswerEvidence && !meta.humanConfirmedRecognition) reasons.push('含未确认的教师手写/勾画候选答案线索');
    if (!cv.consistent) reasons.push(cv.reasons[0] || '题型与题干/选项结构存在矛盾');
    if (it.duplicate.actionOnPublish === 'skip') reasons.push('已标记暂不发布');
    if (it.duplicate.kind === 'answer_conflict' && !it.duplicate.decisionConfirmed) reasons.push('存在答案冲突待人工决策');
    if (it.aiVerify.status === 'conflict') reasons.push('双模型复核存在分歧');

    // 2. Full publish quality validation (choice options integrity, answer validity, table/media existence, missing image)
    const v = validateImportItemForPublish({
      courseId: it.courseId,
      type: it.type,
      stem: it.stem,
      options: it.options,
      answer: it.answer,
      answerSource: it.answerSource,
      explanation: it.explanation,
      sharedMaterial: it.sharedMaterial,
      subQuestions: it.subQuestions,
      structuredTables: it.structuredTables,
      scoringRubric: it.scoringRubric,
      needsImage: it.needsImage,
      mediaItems: it.mediaItems,
      answerMediaItems: it.answerMediaItems,
      duplicate: it.duplicate,
      aiVerify: it.aiVerify,
      extractionMeta: it.extractionMeta,
      status: it.status,
    });
    if (!v.valid) {
      reasons.push(...v.blockingReasons);
    }

    if (reasons.length > 0) {
      skippedCount += 1;
      skippedReasons.push({
        itemId: it.id,
        rawNumber: it.rawNumber || '#',
        reason: reasons[0],
      });
      continue;
    }

    const nextTs = nextMonotonicIso(it.updatedAt);
    db.prepare('UPDATE question_import_items SET status = ?, updated_at = ? WHERE id = ?').run(targetStatus, nextTs, it.id);
    confirmedCount += 1;
  }

  recomputeJobStats(jobId);
  return { confirmedCount, skippedCount, skippedReasons };
}

export function submitImportJobForAdminReview(user: AuthUser, jobId: string): QuestionImportJob {
  assertImportJobAccess(user, jobId);
  const now = nowIso();
  db.prepare(`
    UPDATE question_import_items
    SET status = CASE WHEN status IN ('draft', 'pending_contributor', 'needs_revision') THEN 'pending_admin' ELSE status END,
        updated_at = ?
    WHERE job_id = ?
  `).run(now, jobId);
  db.prepare(`
    UPDATE question_import_jobs
    SET status = 'submitted', updated_at = ?
    WHERE id = ? AND status NOT IN ('published')
  `).run(now, jobId);
  recomputeJobStats(jobId);
  const row = db.prepare('SELECT * FROM question_import_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return serializeImportJob(row);
}

export function requestRevisionOrRejectJobByAdmin(
  admin: AuthUser,
  jobId: string,
  action: 'needs_revision' | 'rejected',
  reviewNote: string,
  itemIds?: string[]
): QuestionImportJob {
  if (admin.role !== 'admin') throw new HttpError(403, '仅管理员可执行审核退回或拒绝操作', 'FORBIDDEN');
  const now = nowIso();
  if (itemIds && itemIds.length > 0) {
    for (const id of itemIds) {
      db.prepare(`
        UPDATE question_import_items
        SET status = ?, review_note = ?, reviewer_user_id = ?, updated_at = ?
        WHERE id = ? AND job_id = ? AND status != 'published'
      `).run(action, reviewNote, admin.id, now, id, jobId);
    }
  } else {
    db.prepare(`
      UPDATE question_import_items
      SET status = ?, review_note = ?, reviewer_user_id = ?, updated_at = ?
      WHERE job_id = ? AND status != 'published'
    `).run(action, reviewNote, admin.id, now, jobId);
    db.prepare(`
      UPDATE question_import_jobs
      SET status = ?, review_note = ?, reviewer_user_id = ?, updated_at = ?
      WHERE id = ? AND status != 'published'
    `).run(action === 'rejected' ? 'rejected' : 'review_ready', reviewNote, admin.id, now, jobId);
  }
  recomputeJobStats(jobId);
  const row = db.prepare('SELECT * FROM question_import_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
  return serializeImportJob(row);
}

export function listMyContributionsForUser(user: AuthUser): ImportContributionSummary {
  const rows = db
    .prepare(`
      SELECT j.*, c.name AS course_name, c.school AS course_school, u.display_name AS contributor_name
      FROM question_import_jobs j
      LEFT JOIN courses c ON j.course_id = c.id
      LEFT JOIN users u ON j.contributor_user_id = u.id
      WHERE j.contributor_user_id = ?
      ORDER BY j.created_at DESC
      LIMIT 60
    `)
    .all(user.id) as Array<Record<string, unknown>>;

  const jobs = rows.map(serializeImportJob);
  const counts = db
    .prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) AS published,
        SUM(CASE WHEN status = 'pending_admin' THEN 1 ELSE 0 END) AS pending_admin,
        SUM(CASE WHEN status = 'needs_revision' THEN 1 ELSE 0 END) AS needs_revision,
        SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected
      FROM question_import_items
      WHERE contributor_user_id = ?
    `)
    .get(user.id) as Record<string, number>;

  return {
    totalJobs: jobs.length,
    totalSubmittedItems: Number(counts.total || 0),
    publishedItems: Number(counts.published || 0),
    pendingAdminItems: Number(counts.pending_admin || 0),
    needsRevisionItems: Number(counts.needs_revision || 0),
    rejectedItems: Number(counts.rejected || 0),
    jobs,
  };
}

export function listAdminReviewQueue(admin: AuthUser, filterStatus?: string, courseId?: string): QuestionImportJob[] {
  if (admin.role !== 'admin') throw new HttpError(403, '仅管理员可查看全平台录题审核队列', 'FORBIDDEN');
  const clauses: string[] = [];
  const params: string[] = [];
  if (filterStatus && filterStatus !== 'all') {
    clauses.push('j.status = ?');
    params.push(filterStatus);
  }
  if (courseId && courseId !== 'all') {
    clauses.push('j.course_id = ?');
    params.push(courseId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(`
      SELECT j.*, c.name AS course_name, c.school AS course_school, u.display_name AS contributor_name
      FROM question_import_jobs j
      LEFT JOIN courses c ON j.course_id = c.id
      LEFT JOIN users u ON j.contributor_user_id = u.id
      ${where}
      ORDER BY CASE j.status WHEN 'submitted' THEN 0 WHEN 'review_ready' THEN 1 WHEN 'partially_published' THEN 2 ELSE 3 END, j.updated_at DESC
      LIMIT 100
    `)
    .all(...params) as Array<Record<string, unknown>>;

  return rows.map(serializeImportJob);
}

export async function saveBase64ScreenshotToImportFile(base64DataUrl: string, nameHint = 'screenshot.png'): Promise<{
  storagePath: string;
  originalName: string;
  mimeType: string;
  fileSize: number;
}> {
  const m = base64DataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,(.+)$/i);
  if (!m) throw new HttpError(400, '无效的粘贴截图数据格式（请粘贴 PNG/JPG/WebP 图片）', 'INVALID_SCREENSHOT');
  const mimeType = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
  const ext = mimeType === 'image/png' ? '.png' : mimeType === 'image/webp' ? '.webp' : mimeType === 'image/gif' ? '.gif' : '.jpg';
  const buf = Buffer.from(m[2], 'base64');
  const dir = path.join(UPLOADS_DIR, 'question-import');
  await fs.mkdir(dir, { recursive: true });
  const fileName = `${Date.now()}_${uid().slice(0, 8)}${ext}`;
  const storagePath = path.join(dir, fileName);
  await fs.writeFile(storagePath, buf);
  return {
    storagePath,
    originalName: nameHint.endsWith(ext) ? nameHint : `${nameHint.replace(/\.[^.]+$/, '')}${ext}`,
    mimeType,
    fileSize: buf.length,
  };
}

/**
 * Interactive Admin/Contributor region crop on any source page image in an import job.
 * Crops `[x, y, w, h]` (normalized 0..1000), persists clean `material_media`, and attaches it
 * directly onto the draft item with exact role, optionKey, subQuestionId, sortOrder, and bbox!
 */
export async function cropAndAttachImportItemMediaForUser(
  user: AuthUser,
  itemId: string,
  payload: {
    sourceMaterialMediaId: string;
    bbox: [number, number, number, number];
    role?: QuestionMediaRole;
    optionKey?: string;
    subQuestionId?: string;
    displayPosition?: QuestionMediaDisplayPosition;
    caption?: string;
    pageNumber?: number | null;
    replaceMediaRefId?: string;
  }
): Promise<{ item: QuestionImportDraftItem; mediaRef: ImportMediaRef }> {
  const row = db.prepare('SELECT * FROM question_import_items WHERE id = ?').get(itemId) as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, '待审题目不存在', 'NOT_FOUND');
  assertImportJobAccess(user, String(row.job_id));
  const cur = serializeImportItem(row);
  if (cur.status === 'published' && user.role !== 'admin') {
    throw new HttpError(400, '已发布题目不能由普通学生直接修改', 'ALREADY_PUBLISHED');
  }

  const resolvedSource = resolveMaterialMediaFileForUser(user, payload.sourceMaterialMediaId);
  if (resolvedSource.item.courseId !== cur.courseId) {
    throw new HttpError(403, '无权裁剪其他课程的原图资源', 'FORBIDDEN');
  }

  const cropped = await cropFigureRegionFromMaterialMedia({
    sourceMaterialMediaId: payload.sourceMaterialMediaId,
    bbox: payload.bbox,
    courseId: cur.courseId,
    jobId: cur.jobId,
    ownerUserId: user.id,
    caption: payload.caption || `第${cur.rawNumber || '#'}题裁剪图`,
    pageNumber: payload.pageNumber ?? resolvedSource.item.pageNumber ?? cur.sourcePage,
  });
  if (!cropped) {
    throw new HttpError(400, '图片裁剪失败，请确认裁剪区域有效且尺寸不小于 30×30', 'CROP_FAILED');
  }

  const role: QuestionMediaRole = payload.role || 'stem';
  const isAnswerRole = role === 'reference_answer' || role === 'explanation';
  const newRef: ImportMediaRef = {
    id: uid(),
    url: cropped.url,
    role,
    optionKey: payload.optionKey ? payload.optionKey.trim().toUpperCase() : undefined,
    subQuestionId: payload.subQuestionId ? payload.subQuestionId.trim() : undefined,
    sortOrder: isAnswerRole ? cur.answerMediaItems.length : cur.mediaItems.length,
    displayPosition: payload.displayPosition,
    caption: cropped.caption,
    pageNumber: cropped.pageNumber,
    bbox: payload.bbox,
    materialMediaId: cropped.id,
    sourceKind: 'original',
  };

  let nextMedia = [...cur.mediaItems];
  let nextAnswerMedia = [...cur.answerMediaItems];
  if (payload.replaceMediaRefId) {
    nextMedia = nextMedia.filter((m) => m.id !== payload.replaceMediaRefId);
    nextAnswerMedia = nextAnswerMedia.filter((m) => m.id !== payload.replaceMediaRefId);
  }
  if (isAnswerRole) {
    nextAnswerMedia.push(newRef);
  } else {
    nextMedia.push(newRef);
  }

  const updated = updateImportItemForUser(user, itemId, {
    mediaItems: nextMedia,
    answerMediaItems: nextAnswerMedia,
    needsImage: isAnswerRole ? cur.needsImage : false,
    saveMode: 'manual',
  });

  return { item: updated, mediaRef: newRef };
}
