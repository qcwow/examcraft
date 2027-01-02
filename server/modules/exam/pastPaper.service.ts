import fs from 'node:fs';
import path from 'node:path';
import type {
  AuthUser,
  ExamCompletenessStatus,
  ExamPaperKind,
  ExamTemplateItemSummary,
  ExamTemplateQuestionEntry,
  ExpectedCountSource,
  HistoricalPaperCandidate,
  HistoricalPaperMatchedQuestionPreview,
  PaperSourceCategory,
  PastPaperAuditReport,
  PastPaperEdition,
  PastPaperIntegrityCheck,
  PastPaperMissingSlotSummary,
  PastPaperOriginalFileInfo,
  PastPaperSlot,
  PastPaperViewPayload,
  Question,
  QuestionScoreSource,
  QuestionType,
} from '../../../shared/contracts/index.ts';
import { db, nowIso, safeJsonParse, UPLOADS_DIR, uid } from '../../db.ts';
import { assertCourseAccess, assertCourseManage } from '../../services/coursePermissions.ts';
import { invalidatePastPaperAuditCacheByTemplate } from '../../services/pastPaperCacheInvalidator.ts';
import { HttpError } from '../../services/permissions.ts';
import { getQuestionMediaMap } from '../../services/questionMedia.service.ts';
import { normalizeStructuredTables, sanitizeStructuredTablesForExam } from '../../services/questionTableQuality.ts';
import {
  analyzeNumberingContinuity,
  classifyTemplatePaperKind,
  computePastPaperAuditFromData,
  defaultScoreForQuestionType,
  normalizeExpectedCountSource,
  normalizePaperEdition,
  normalizePaperSourceCategory,
  normalizeQuestionScoreSource,
  normalizeReviewStatus,
  parseConfirmedNormalSkips,
  parseTemplateQuestionEntries,
  type QuestionAuditRowInput,
} from './pastPaperCompleteness.ts';

export {
  classifyTemplatePaperKind,
  normalizePaperSourceCategory,
  normalizeQuestionScoreSource,
  parseTemplateQuestionEntries,
};

const defaultScoreForType = defaultScoreForQuestionType;

function checkNumberContinuity(entries: ExamTemplateQuestionEntry[]): string[] {
  return analyzeNumberingContinuity(entries).suspectedMissingNumbers;
}

/**
 * Resolves original PDF/Image file for a template from either `question_import_files` OR `materials.file_path`.
 */
export function resolveOriginalFileInfoForTemplate(row: Record<string, unknown>): {
  info: PastPaperOriginalFileInfo;
  resolvedDiskPath: string | null;
  mimeType: string;
} {
  const templateId = String(row.id);
  const importJobId = row.import_job_id ? String(row.import_job_id) : null;
  const sourceMaterialId = row.source_material_id ? String(row.source_material_id) : null;
  const containsAnswersFlag = Number(row.original_file_contains_answers || 0) === 1;

  // 1. Check question_import_files (paper or image role, NEVER return separate answer file as main paper)
  if (importJobId) {
    const files = db
      .prepare(
        `SELECT id, role, original_name, file_ext, mime_type, storage_path, page_count, pages_json
         FROM question_import_files
         WHERE job_id = ? AND role IN ('paper', 'image')
         ORDER BY sort_order ASC, created_at ASC`
      )
      .all(importJobId) as Array<Record<string, unknown>>;

    const imageUrls: string[] = [];
    let primaryDiskPath: string | null = null;
    let primaryName = '';
    let primaryMime = 'application/pdf';
    let primaryType: PastPaperOriginalFileInfo['fileType'] = 'none';
    let totalPages = 0;

    for (const f of files) {
      const sp = String(f.storage_path || '');
      const ext = String(f.file_ext || '').toLowerCase();
      totalPages += Number(f.page_count || 1);
      const previews = safeJsonParse<Array<{ imageUrl?: string }>>(String(f.pages_json || '[]'), []);
      for (const p of previews) {
        if (p.imageUrl) imageUrls.push(p.imageUrl);
      }
      if (!primaryDiskPath && sp && fs.existsSync(sp)) {
        primaryDiskPath = sp;
        primaryName = String(f.original_name || path.basename(sp));
        primaryMime = String(f.mime_type || 'application/octet-stream');
        if (ext === '.pdf') primaryType = 'pdf';
        else if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) primaryType = 'image';
        else if (['.docx', '.doc'].includes(ext)) primaryType = 'docx';
        else primaryType = 'text';
      }
    }

    if (primaryDiskPath || imageUrls.length > 0) {
      const hasAnsHint = containsAnswersFlag || /答案|含解|解析|ans/i.test(primaryName);
      return {
        info: {
          hasOriginalFile: true,
          fileType: primaryType === 'none' && imageUrls.length > 0 ? 'image' : primaryType,
          fileName: primaryName || '原卷扫描图',
          sourceType: 'import_file',
          containsAnswers: hasAnsHint,
          previewUrl: primaryDiskPath ? `/api/exams/templates/${templateId}/original-file` : imageUrls[0] || null,
          imageUrls,
          pageCount: Math.max(1, totalPages || imageUrls.length),
        },
        resolvedDiskPath: primaryDiskPath,
        mimeType: primaryMime,
      };
    }
  }

  // 2. Check linked legacy material file on disk (`materials.file_path`)
  if (sourceMaterialId) {
    const mat = db
      .prepare('SELECT id, title, file_name, file_type, file_path FROM materials WHERE id = ?')
      .get(sourceMaterialId) as
      | { id: string; title: string; file_name: string; file_type: string; file_path: string }
      | undefined;

    if (mat && mat.file_path) {
      const candidates = [mat.file_path, path.join(UPLOADS_DIR, mat.file_path), path.join(UPLOADS_DIR, path.basename(mat.file_path))];
      const existing = candidates.find((p) => p && fs.existsSync(p) && fs.statSync(p).isFile()) || null;
      const ext = path.extname(mat.file_name || mat.file_path).toLowerCase();
      const matImages = (
        db
          .prepare('SELECT id FROM material_media WHERE material_id = ? ORDER BY page_number ASC, sort_order ASC LIMIT 60')
          .all(sourceMaterialId) as Array<{ id: string }>
      ).map((m) => `/api/media/materials/${m.id}`);

      if (existing || matImages.length > 0) {
        const fileType: PastPaperOriginalFileInfo['fileType'] =
          ext === '.pdf'
            ? 'pdf'
            : ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)
              ? 'image'
              : ['.docx', '.doc'].includes(ext)
                ? 'docx'
                : 'text';
        const mimeType =
          fileType === 'pdf'
            ? 'application/pdf'
            : ext === '.png'
              ? 'image/png'
              : ext === '.webp'
                ? 'image/webp'
                : fileType === 'image'
                  ? 'image/jpeg'
                  : 'application/octet-stream';
        const hasAnsHint =
          containsAnswersFlag || /答案|含解|解析|_ans\b|含标准答案/i.test(`${mat.title} ${mat.file_name}`);

        return {
          info: {
            hasOriginalFile: true,
            fileType,
            fileName: mat.file_name || mat.title,
            sourceType: 'material_file',
            containsAnswers: hasAnsHint,
            previewUrl: existing ? `/api/exams/templates/${templateId}/original-file` : matImages[0] || null,
            imageUrls: matImages,
            pageCount: Math.max(1, matImages.length || 1),
          },
          resolvedDiskPath: existing,
          mimeType,
        };
      }
    }
  }

  return {
    info: {
      hasOriginalFile: false,
      fileType: 'none',
      fileName: '',
      sourceType: 'none',
      containsAnswers: containsAnswersFlag,
      previewUrl: null,
      imageUrls: [],
      pageCount: 0,
    },
    resolvedDiskPath: null,
    mimeType: 'application/octet-stream',
  };
}

/**
 * Computes honest, evidence-based completeness audit for a paper template.
 * NEVER fabricates default 120 minutes or default 100 points as original exam metadata when unverified!
 */
export function computePastPaperAudit(courseId: string, row: Record<string, unknown>): {
  audit: PastPaperAuditReport;
  enrichedEntries: ExamTemplateQuestionEntry[];
} {
  const entries = parseTemplateQuestionEntries(row.question_items_json);
  const qIds = Array.from(new Set(entries.map((e) => e.questionId)));

  const questionMap = new Map<string, QuestionAuditRowInput>();
  if (qIds.length > 0) {
    const placeholders = qIds.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id, type, answer, needs_image, scope_status, verified_status, quality_status, source_question_no
         FROM questions WHERE course_id = ? AND id IN (${placeholders})`
      )
      .all(courseId, ...qIds) as unknown as QuestionAuditRowInput[];
    for (const r of rows) questionMap.set(String(r.id), r);
  }
  const mediaMap = getQuestionMediaMap(qIds, true);
  const mediaCountMap = new Map<string, number>();
  for (const [qid, items] of mediaMap.entries()) {
    mediaCountMap.set(qid, items.length);
  }

  return computePastPaperAuditFromData({ row, questionMap, mediaCountMap });
}

export function buildEnrichedTemplateSummary(row: Record<string, unknown>, userId: string): ExamTemplateItemSummary {
  const courseId = String(row.course_id);
  const templateId = String(row.id);
  const paperKind = classifyTemplatePaperKind(row);
  const cov = safeJsonParse<Record<string, unknown>>(String(row.scope_coverage_json || '{}'), {});
  const paperMeta = safeJsonParse<Record<string, unknown>>(String(row.paper_meta_json || '{}'), {});
  const paperSourceCategory = normalizePaperSourceCategory(row.paper_source_category, paperMeta);
  const { audit, enrichedEntries } = computePastPaperAudit(courseId, row);
  const { info: originalFile } = resolveOriginalFileInfoForTemplate(row);

  const lastRow = db
    .prepare('SELECT MAX(started_at) AS last_at FROM exams WHERE template_id = ? AND user_id = ?')
    .get(templateId, userId) as { last_at?: string | null } | undefined;

  let openFeedbackCount = 0;
  try {
    const fbRow = db
      .prepare("SELECT COUNT(*) AS c FROM past_paper_feedbacks WHERE template_id = ? AND status = 'open'")
      .get(templateId) as { c?: number } | undefined;
    openFeedbackCount = Number(fbRow?.c || 0);
  } catch {
    openFeedbackCount = 0;
  }

  const examYear = String(row.exam_year || cov.examYear || '').trim();
  const semester = String(row.semester || cov.semester || '').trim();
  const paperVariantRaw = String(row.paper_variant || cov.paperVariant || '').trim().toUpperCase();
  const paperVariant: '' | 'A' | 'B' = paperVariantRaw === 'A' || paperVariantRaw === 'B' ? paperVariantRaw : '';
  const schoolName = String(row.school_name || row.course_school || '').trim();
  const reviewStatus = normalizeReviewStatus(row.review_status);
  const paperEdition = normalizePaperEdition(row.paper_edition || paperMeta.paperEdition);
  const expectedCountSource = normalizeExpectedCountSource(row.expected_count_source || audit.expectedCountSource);

  return {
    id: templateId,
    courseId,
    title: String(row.title),
    description: String(row.description || ''),
    questionCount: enrichedEntries.length,
    durationMinutes: Number(row.original_duration_minutes ?? row.duration_minutes ?? 120),
    totalScore: Number(row.total_score || audit.actualTotalScore || 0),
    difficultyLabel: String(row.difficulty_label || 'medium'),
    scopeCoverage: {
      inScopeCount: Number(cov.inScopeCount ?? Math.max(0, enrichedEntries.length - audit.outOfScopeCount)),
      verifiedCount: Number(cov.verifiedCount ?? 0),
      kpCount: Number(cov.kpCount ?? 0),
      sectionSummary: Array.isArray(cov.sectionSummary)
        ? (cov.sectionSummary as Array<{ type: string; label: string; count: number; scorePerQuestion: number }>)
        : [],
    },
    sourceMode: String(row.source_mode || 'hybrid'),
    paperKind,
    paperSourceCategory,
    isPastExam: paperKind === 'past_exam',
    examYear,
    semester,
    schoolName,
    paperVariant,
    sourceMaterialId: row.source_material_id ? String(row.source_material_id) : null,
    importJobId: row.import_job_id ? String(row.import_job_id) : cov.importJobId ? String(cov.importJobId) : null,
    verifiedStatus: String(row.verified_status || 'unverified') as ExamTemplateItemSummary['verifiedStatus'],
    reviewStatus,
    paperEdition,
    expectedCountSource,
    reviewedBy: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewedAt: row.reviewed_at ? String(row.reviewed_at) : null,
    reviewNote: String(row.review_note || ''),
    legacyReviewUnconfirmed: Number(row.legacy_review_unconfirmed || 0) === 1,
    openFeedbackCount,
    creatorUserId: String(row.creator_user_id),
    creatorName: String(row.creator_name || '平台用户'),
    usageCount: Number(row.usage_count || 0),
    myAttemptCount: Number(row.my_attempt_count || 0),
    myBestScore: row.my_best_score !== null && row.my_best_score !== undefined ? Number(row.my_best_score) : null,
    myLastAttemptAt: lastRow?.last_at ? String(lastRow.last_at) : null,
    audit,
    originalFile,
    questionItems: enrichedEntries,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * Checks whether a user currently has an active (in_progress) exam for a template.
 * Used to lock answer-containing original PDFs & strip answers from the side-by-side paper view during formal exams!
 */
export function findActiveInProgressExamForTemplate(userId: string, templateId: string): string | null {
  const row = db
    .prepare("SELECT id FROM exams WHERE user_id = ? AND template_id = ? AND status = 'in_progress' ORDER BY started_at DESC LIMIT 1")
    .get(userId, templateId) as { id?: string } | undefined;
  return row?.id ? String(row.id) : null;
}

/**
 * Returns full side-by-side paper view payload (original file metadata + ordered structured questions).
 * Automatically protects against answer leakage if the user is currently taking this template as a formal exam.
 */
export function getPastPaperViewForUser(user: AuthUser, templateId: string): PastPaperViewPayload {
  const row = db
    .prepare(
      `SELECT t.*, c.school AS course_school, COALESCE(u.display_name, u.username, '平台用户') AS creator_name,
              (SELECT COUNT(*) FROM exams e WHERE e.template_id = t.id AND e.user_id = ?) AS my_attempt_count,
              (SELECT MAX(e.earned_score) FROM exams e WHERE e.template_id = t.id AND e.user_id = ? AND e.status IN ('graded', 'partially_graded')) AS my_best_score
       FROM exam_templates t
       LEFT JOIN courses c ON c.id = t.course_id
       LEFT JOIN users u ON u.id = t.creator_user_id
       WHERE t.id = ?`
    )
    .get(user.id, user.id, templateId) as Record<string, unknown> | undefined;

  if (!row || String(row.verified_status) === 'disabled') {
    throw new HttpError(404, '试卷模板不存在或已停用', 'NOT_FOUND');
  }
  const courseId = String(row.course_id);
  assertCourseAccess(user, courseId);

  const summary = buildEnrichedTemplateSummary(row, user.id);
  const activeExamId = findActiveInProgressExamForTemplate(user.id, templateId);
  const originalFileBlockedDuringExam = Boolean(activeExamId && summary.originalFile.containsAnswers);

  const qIds = summary.questionItems.map((it) => it.questionId);
  const qMap = new Map<string, Question>();
  if (qIds.length > 0) {
    const placeholders = qIds.map(() => '?').join(',');
    const qRows = db
      .prepare(`SELECT * FROM questions WHERE course_id = ? AND id IN (${placeholders})`)
      .all(courseId, ...qIds) as Array<Record<string, unknown>>;
    const mediaMap = getQuestionMediaMap(qIds, true);

    for (const qr of qRows) {
      const qid = String(qr.id);
      if (String(qr.quality_status || 'unverified') === 'disabled') continue;
      // Enforce multi-account privacy: past paper view only exposes public questions or current user's own questions
      const ownerId = qr.owner_user_id ? String(qr.owner_user_id) : null;
      if (ownerId && ownerId !== user.id && user.role !== 'admin') continue;
      const hideAnswers = Boolean(activeExamId);
      qMap.set(qid, {
        id: qid,
        courseId,
        chapterId: qr.chapter_id ? String(qr.chapter_id) : null,
        source: String(qr.source || 'extracted_past_exam') as Question['source'],
        type: String(qr.type || 'short_answer') as QuestionType,
        difficulty: String(qr.difficulty || 'medium') as Question['difficulty'],
        stem: String(qr.stem || ''),
        options: safeJsonParse<string[]>(String(qr.options_json || '[]'), []),
        answer: hideAnswers ? '' : String(qr.answer || ''),
        rubric: hideAnswers ? [] : safeJsonParse<string[]>(String(qr.rubric_json || '[]'), []),
        explanation: hideAnswers ? '' : String(qr.explanation || ''),
        knowledgePoints: safeJsonParse<string[]>(String(qr.knowledge_points_json || '[]'), []),
        tags: safeJsonParse<string[]>(String(qr.tags_json || '[]'), []),
        verifiedStatus: String(qr.verified_status || 'unverified') as Question['verifiedStatus'],
        verifyNote: String(qr.verify_note || ''),
        scopeStatus: String(qr.scope_status || 'in_scope') as Question['scopeStatus'],
        isAiGenerated: Number(qr.is_ai_generated || 0) === 1,
        sourceBasis: String(qr.source_basis || ''),
        commonMistake: hideAnswers ? '' : String(qr.common_mistake || ''),
        subQuestions: safeJsonParse(String(qr.sub_questions_json || '[]'), []),
        structuredTables: sanitizeStructuredTablesForExam(
          normalizeStructuredTables(safeJsonParse(String(qr.structured_tables_json || '[]'), [])),
          hideAnswers
        ),
        paperSectionLabel: String(qr.paper_section_label || ''),
        referenceDiagramCode: hideAnswers ? '' : String(qr.reference_diagram_code || ''),
        needsImage: Number(qr.needs_image || 0) === 1,
        media: (mediaMap.get(qid) || []).filter(
          (m) => !hideAnswers || (m.role !== 'reference_answer' && m.role !== 'explanation')
        ),
        createdAt: String(qr.created_at || ''),
      });
    }
  }

  // Build complete slot-by-slot manifest: NEVER silently drop or renumber missing questions!
  const missingItems: PastPaperMissingSlotSummary[] = [];
  const slots: PastPaperSlot[] = summary.questionItems.map((entry, idx) => {
    const rawNumber = entry.rawNumber || String(idx + 1);
    const sectionTitle = entry.sectionTitle || '';
    const scoreSource: QuestionScoreSource = entry.scoreSource || 'estimated_by_type';
    const originalScore = entry.originalScore ?? (entry.score && entry.score > 0 ? entry.score : null);
    const q = qMap.get(entry.questionId);
    if (!q) {
      const reason = '原卷该题已从题库中移除、停用或暂不可访问（保留原题号占位，不会自动以 AI 补题）';
      missingItems.push({
        order: idx + 1,
        rawNumber,
        sectionTitle,
        questionId: entry.questionId,
        reason,
      });
      return {
        status: 'missing',
        order: idx + 1,
        rawNumber,
        sectionTitle,
        maxScore: entry.maxScore,
        scoreSource,
        originalScore,
        questionId: entry.questionId,
        missingReason: reason,
      };
    }
    return {
      status: 'ok',
      order: idx + 1,
      rawNumber,
      sectionTitle,
      maxScore: entry.maxScore,
      scoreSource,
      originalScore,
      outOfScope: Boolean(entry.outOfScope || q.scopeStatus === 'out_of_scope'),
      question: q,
    };
  });

  const questions = slots
    .filter((s): s is Extract<PastPaperSlot, { status: 'ok' }> => s.status === 'ok')
    .map((s) => ({
      order: s.order,
      rawNumber: s.rawNumber,
      sectionTitle: s.sectionTitle,
      maxScore: s.maxScore,
      scoreSource: s.scoreSource,
      originalScore: s.originalScore,
      outOfScope: s.outOfScope,
      question: s.question,
    }));

  const integrityCheck: PastPaperIntegrityCheck = {
    readyForFormalExam:
      questions.length > 0 &&
      missingItems.length === 0 &&
      summary.audit.missingImageCount === 0 &&
      summary.audit.missingAnswerCount === 0 &&
      summary.audit.missingNumbers.length === 0,
    hasAnomalies:
      missingItems.length > 0 ||
      summary.audit.missingNumbers.length > 0 ||
      summary.audit.missingImageCount > 0 ||
      summary.audit.missingAnswerCount > 0 ||
      summary.audit.estimatedScoreItemCount > 0 ||
      summary.audit.noScoreItemCount > 0,
    totalDeclaredCount: summary.questionItems.length,
    availableCount: questions.length,
    missingSlotCount: missingItems.length,
    missingSlotNumbers: missingItems.map((m) => `第${m.rawNumber}题`),
    missingGapNumbers: summary.audit.missingNumbers,
    missingImageCount: summary.audit.missingImageCount,
    missingImageNumbers: summary.audit.missingImageNumbers,
    missingAnswerCount: summary.audit.missingAnswerCount,
    missingAnswerNumbers: summary.audit.missingAnswerNumbers,
    estimatedScoreCount: summary.audit.estimatedScoreItemCount,
    noScoreCount: summary.audit.noScoreItemCount,
    isPartialPaper: summary.audit.isPartialPaper || missingItems.length > 0,
    warnings: summary.audit.warnings,
  };

  return {
    template: {
      ...summary,
      originalFile: originalFileBlockedDuringExam
        ? { ...summary.originalFile, previewUrl: null, imageUrls: [] }
        : summary.originalFile,
    },
    activeInProgressExamId: activeExamId,
    originalFileBlockedDuringExam,
    questions,
    slots,
    missingItems,
    integrityCheck,
  };
}

/**
 * Streams the original PDF or image file for a template after checking course permission & exam anti-leakage guard.
 */
export function resolveOriginalFileDownloadForUser(user: AuthUser, templateId: string): {
  filePath: string;
  fileName: string;
  mimeType: string;
} {
  const row = db.prepare('SELECT * FROM exam_templates WHERE id = ?').get(templateId) as Record<string, unknown> | undefined;
  if (!row || String(row.verified_status) === 'disabled') {
    throw new HttpError(404, '试卷模板不存在', 'NOT_FOUND');
  }
  assertCourseAccess(user, String(row.course_id));

  const resolved = resolveOriginalFileInfoForTemplate(row);
  if (!resolved.resolvedDiskPath || !fs.existsSync(resolved.resolvedDiskPath)) {
    throw new HttpError(404, '该试卷未关联可预览的原始文件', 'FILE_NOT_FOUND');
  }

  const activeExamId = findActiveInProgressExamForTemplate(user.id, templateId);
  if (activeExamId && resolved.info.containsAnswers) {
    throw new HttpError(
      403,
      '该原卷文件包含参考答案，你当前正在进行本卷正式考试，作答期间已自动锁定防泄题，交卷后即可查看完整原卷。',
      'ORIGINAL_FILE_LOCKED_DURING_EXAM'
    );
  }

  return {
    filePath: resolved.resolvedDiskPath,
    fileName: resolved.info.fileName,
    mimeType: resolved.mimeType,
  };
}

// ===== SECTION IV: HISTORICAL PAST PAPER DISCOVERY & AUTO-RECOVERY =====

function parsePaperMetaFromTitle(title: string, fileName: string): {
  cleanTitle: string;
  examYear: string;
  semester: string;
  schoolName: string;
  paperVariant: '' | 'A' | 'B';
  gradeTag: string;
  containsAnswers: boolean;
} {
  const raw = `${title} ${fileName}`;
  const cleanTitle = title
    .replace(/^🔥\s*/g, '')
    .replace(/\.pdf$/i, '')
    .replace(/\.docx?$/i, '')
    .trim();

  const yearRange = raw.match(/(20\d{2}\s*[-–]\s*20\d{2})/);
  const singleYear = raw.match(/(20\d{2})/);
  const shortCode = raw.match(/\b(1[4-9]|2[0-6])[AB]\b/);
  const examYear = yearRange
    ? yearRange[1].replace(/\s+/g, '')
    : singleYear
      ? singleYear[1]
      : shortCode
        ? `20${shortCode[1]}`
        : '';

  const semM = raw.match(/(第[一二12]学期|秋季学期|春季学期)/);
  const semester = semM ? semM[1] : '';

  const schoolM = raw.match(/([\u4e00-\u9fa5]{2,10}(?:大学|学院))/);
  const schoolName = schoolM ? schoolM[1] : '';

  const varM = raw.match(/(?:^|[\s_（(·《》\-])([AB])\s*卷|\b\d{2}([AB])\b|[_\s-]([AB])\.pdf\b/i);
  const vRaw = (varM?.[1] || varM?.[2] || varM?.[3] || '').toUpperCase();
  const paperVariant: '' | 'A' | 'B' = vRaw === 'A' || vRaw === 'B' ? vRaw : '';

  const gradeM = raw.match(/(\d{2,4}级)/);
  const gradeTag = gradeM ? gradeM[1] : '';

  const containsAnswers = /答案|含解|解析|_ans\b|含标准答案/i.test(raw);
  return { cleanTitle, examYear, semester, schoolName, paperVariant, gradeTag, containsAnswers };
}

function parseBasisSectionAndOrder(basis: string): {
  sectionTitle: string;
  sectionRank: number;
  rawNumber: string;
  numVal: number;
  score: number | null;
} {
  const scoreM = basis.match(/[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[)）]/);
  const score = scoreM ? Number(scoreM[1]) : null;

  let sectionTitle = '';
  let sectionRank = 50;
  if (/单选|选择/.test(basis)) {
    sectionTitle = '选择题';
    sectionRank = 10;
  } else if (/多选/.test(basis)) {
    sectionTitle = '多选题';
    sectionRank = 15;
  } else if (/判断/.test(basis)) {
    sectionTitle = '判断题';
    sectionRank = 20;
  } else if (/填空/.test(basis)) {
    sectionTitle = '填空题';
    sectionRank = 30;
  } else if (/简答|简述|问答/.test(basis)) {
    sectionTitle = '简答题';
    sectionRank = 40;
  } else if (/计算|应用/.test(basis)) {
    sectionTitle = '计算与应用题';
    sectionRank = 55;
  } else if (/综合/.test(basis)) {
    sectionTitle = '综合题';
    sectionRank = 60;
  } else if (/编程|程序/.test(basis)) {
    sectionTitle = '编程题';
    sectionRank = 70;
  }

  const numM = basis.match(/第\s*(\d+)\s*题/) || basis.match(/#\s*(\d+)/);
  const numVal = numM ? Number(numM[1]) : 999;
  const rawNumber = numM ? numM[1] : '';
  return { sectionTitle, sectionRank, rawNumber, numVal, score };
}

/**
 * Strict, precision-first signature matching between a legacy past-exam material and a question's `source_basis`.
 * NEVER matches solely on course + year! Requires strong multi-token paper identity agreement (variant/grade/title/semester).
 */
function doesSourceBasisStrictlyMatchPaper(
  meta: ReturnType<typeof parsePaperMetaFromTitle>,
  matTitle: string,
  sourceBasis: string
): boolean {
  const basis = sourceBasis.trim();
  if (!basis) return false;

  // Reject clearly generic textbook/key-point notes
  if (/^(?:课本习题|计网第\d章|UML第\d章|综合复习总笔记)/.test(basis)) return false;

  const bMeta = parsePaperMetaFromTitle(basis, '');

  // If both specify variant (A vs B), they MUST match!
  if (meta.paperVariant && bMeta.paperVariant && meta.paperVariant !== bMeta.paperVariant) {
    return false;
  }
  // If paper specifies variant (A/B) and basis does NOT mention variant, require explicit unique title match
  if (meta.paperVariant && !bMeta.paperVariant && !basis.includes('期末试卷')) {
    return false;
  }

  // Match distinctive book/paper title in 《...》 if both have one
  const matBook = matTitle.match(/《([^》]+)》/)?.[1] || '';
  const basisBook = basis.match(/《([^》]+)》/)?.[1] || '';
  if (matBook && basisBook && matBook !== basisBook) {
    return false;
  }

  // Case 1: Both share exact academic year range (e.g. "2020-2021", "2023-2024", "2022-2023", "2019-2020")
  if (meta.examYear.includes('-') && bMeta.examYear === meta.examYear) {
    // Also verify variant / grade agreement when present
    if (meta.gradeTag && bMeta.gradeTag && meta.gradeTag !== bMeta.gradeTag) return false;
    if (meta.paperVariant && bMeta.paperVariant === meta.paperVariant) return true;
    if (!meta.paperVariant && !bMeta.paperVariant && (basis.includes('期末试卷') || (matBook && basisBook === matBook))) {
      return true;
    }
    return false;
  }

  // Case 2: Distinct grade + title + variant (e.g. "2023级《数字通讯与计算机网络》B卷")
  if (meta.gradeTag && bMeta.gradeTag === meta.gradeTag) {
    if (meta.paperVariant && bMeta.paperVariant === meta.paperVariant) {
      if (!matBook || !basisBook || matBook === basisBook) return true;
    }
  }

  // Case 3: Short exam code like "16B" or "15A"
  const shortCodeM = `${matTitle}`.match(/\b(1[4-9]|2[0-6])([AB])\b/);
  if (shortCodeM) {
    const code = `${shortCodeM[1]}${shortCodeM[2]}`;
    if (new RegExp(`\\b${code}\\b`).test(basis)) return true;
  }

  return false;
}

/**
 * Scans a course for ALL 4 historical paper categories (A: existing templates, B: bank_only import jobs,
 * C: legacy past_exam materials with matched questions, D: original PDF files needing full extraction).
 */
export function scanHistoricalPastPapersForCourse(courseId: string): HistoricalPaperCandidate[] {
  const courseRow = db.prepare('SELECT id, name, school FROM courses WHERE id = ?').get(courseId) as
    | { id: string; name: string; school?: string }
    | undefined;
  if (!courseRow) return [];

  const candidates: HistoricalPaperCandidate[] = [];
  const existingTemplates = db
    .prepare(
      `SELECT * FROM exam_templates
       WHERE course_id = ? AND verified_status != 'disabled'
       ORDER BY exam_year DESC, created_at DESC`
    )
    .all(courseId) as Array<Record<string, unknown>>;

  const templateByMaterialId = new Map<string, string>();
  const templateByJobId = new Map<string, string>();
  for (const t of existingTemplates) {
    const kind = classifyTemplatePaperKind(t);
    if (t.source_material_id) templateByMaterialId.set(String(t.source_material_id), String(t.id));
    if (t.import_job_id) templateByJobId.set(String(t.import_job_id), String(t.id));
    if (kind === 'past_exam') {
      const entries = parseTemplateQuestionEntries(t.question_items_json);
      const { info } = resolveOriginalFileInfoForTemplate(t);
      candidates.push({
        candidateKey: `tpl:${t.id}`,
        category: 'existing_template',
        courseId,
        courseName: courseRow.name,
        title: String(t.title),
        examYear: String(t.exam_year || ''),
        semester: String(t.semester || ''),
        schoolName: String(t.school_name || courseRow.school || ''),
        paperVariant: (t.paper_variant === 'A' || t.paper_variant === 'B' ? t.paper_variant : '') as '' | 'A' | 'B',
        sourceMaterialId: t.source_material_id ? String(t.source_material_id) : null,
        importJobId: t.import_job_id ? String(t.import_job_id) : null,
        existingTemplateId: String(t.id),
        matchedQuestionCount: entries.length,
        matchedQuestions: [],
        hasOriginalFile: info.hasOriginalFile,
        originalFileName: info.fileName,
        originalFileContainsAnswers: info.containsAnswers,
        needsManualConfirm: String(t.completeness_status || '') === 'needs_manual_confirm',
        canAutoRestore: false,
        legacyCapSuspected: false,
        reason: '已建立历年真题试卷模板，可直接开考、逐题练习、原卷看刷与查看原卷',
      });
    }
  }

  // Case B: Published Smart Import jobs that used `bank_only` and haven't created a template yet
  const importJobs = db
    .prepare(
      `SELECT j.* FROM question_import_jobs j
       WHERE j.course_id = ? AND j.status IN ('published', 'partially_published') AND j.published_template_id IS NULL
       ORDER BY j.created_at DESC`
    )
    .all(courseId) as Array<Record<string, unknown>>;

  for (const job of importJobs) {
    const jobId = String(job.id);
    if (templateByJobId.has(jobId)) continue;
    const items = db
      .prepare(
        `SELECT i.raw_number, i.section_title, i.type, i.paper_score, i.published_question_id,
                q.stem, q.answer, q.needs_image, q.source_basis
         FROM question_import_items i
         INNER JOIN questions q ON q.id = i.published_question_id
         WHERE i.job_id = ? AND i.status = 'published' AND i.published_question_id IS NOT NULL
         ORDER BY i.sort_order ASC`
      )
      .all(jobId) as Array<Record<string, unknown>>;
    if (items.length === 0) continue;

    const files = db
      .prepare("SELECT original_name, storage_path FROM question_import_files WHERE job_id = ? AND role IN ('paper','image') ORDER BY sort_order ASC LIMIT 1")
      .get(jobId) as { original_name?: string; storage_path?: string } | undefined;
    const hasFile = Boolean(files?.storage_path && fs.existsSync(files.storage_path));

    const previews: HistoricalPaperMatchedQuestionPreview[] = items.map((it, idx) => ({
      questionId: String(it.published_question_id),
      rawNumber: String(it.raw_number || idx + 1),
      sectionTitle: String(it.section_title || ''),
      type: String(it.type || 'short_answer'),
      stemPreview: String(it.stem || '').replace(/\s+/g, ' ').slice(0, 90),
      score: it.paper_score ? Number(it.paper_score) : null,
      hasAnswer: Boolean(String(it.answer || '').trim()),
      needsImage: Number(it.needs_image || 0) === 1,
      sourceBasis: String(it.source_basis || ''),
    }));

    const paperName =
      String(job.paper_name || '').trim() ||
      (files?.original_name ? `导入批次：${files.original_name}` : `录题批次 ${jobId.slice(0, 8)}`);
    const isSingleLooseSnippet = items.length < 3 && !String(job.paper_name || '').trim();

    candidates.push({
      candidateKey: `job:${jobId}`,
      category: 'import_job_bank_only',
      courseId,
      courseName: courseRow.name,
      title: paperName,
      examYear: String(job.exam_year || ''),
      semester: String(job.semester || ''),
      schoolName: String(courseRow.school || ''),
      paperVariant: (job.paper_variant === 'A' || job.paper_variant === 'B' ? job.paper_variant : '') as '' | 'A' | 'B',
      sourceMaterialId: job.source_material_id ? String(job.source_material_id) : null,
      importJobId: jobId,
      existingTemplateId: null,
      matchedQuestionCount: previews.length,
      matchedQuestions: previews,
      hasOriginalFile: hasFile,
      originalFileName: String(files?.original_name || ''),
      originalFileContainsAnswers: Number(job.has_answer || 0) === 1 && Number(job.has_separate_answer_file || 0) === 0,
      needsManualConfirm: isSingleLooseSnippet,
      canAutoRestore: !isSingleLooseSnippet,
      legacyCapSuspected: false,
      reason: isSingleLooseSnippet
        ? `录题中心已发布 ${previews.length} 题（未填试卷名，疑似零散截图录题），如需建卷请管理员手动确认`
        : `录题中心已入库 ${previews.length} 题（原仅入题库未建卷），可零 Token 一键建立历年真题模板`,
    });
  }

  // Case C & D: Legacy `materials` with past_exam files (excluding internal staging, trace PDFs, and aggregate collections)
  const pastMaterials = db
    .prepare(
      `SELECT id, title, category, file_name, file_type, file_path, char_count
       FROM materials
       WHERE course_id = ?
         AND COALESCE(file_type, '') != 'import_staging'
         AND (category = 'past_exam' OR title LIKE '%真题%' OR title LIKE '%试卷%')
       ORDER BY created_at ASC`
    )
    .all(courseId) as Array<{
    id: string;
    title: string;
    category: string;
    file_name: string;
    file_type: string;
    file_path: string;
    char_count: number;
  }>;

  const coursePublicQuestions = db
    .prepare(
      `SELECT id, type, stem, answer, needs_image, source, source_material_id, source_basis, source_question_no, source_page
       FROM questions
       WHERE course_id = ? AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public' AND COALESCE(quality_status, 'unverified') != 'disabled'`
    )
    .all(courseId) as Array<Record<string, unknown>>;

  for (const mat of pastMaterials) {
    if (templateByMaterialId.has(mat.id)) continue;
    // Skip internal trace PDFs (`【配图溯源原卷】`), aggregate markdown summaries, and pure question-bank compendiums
    if (mat.title.startsWith('【配图溯源原卷】')) continue;
    if (/历年真题与习题汇总|客观题\s*题集|作业/.test(mat.title)) continue;

    const meta = parsePaperMetaFromTitle(mat.title, mat.file_name || '');
    const fileCandidates = mat.file_path
      ? [mat.file_path, path.join(UPLOADS_DIR, mat.file_path), path.join(UPLOADS_DIR, path.basename(mat.file_path))]
      : [];
    const hasOriginalFile = fileCandidates.some((p) => p && fs.existsSync(p) && fs.statSync(p).isFile());

    // Match questions strictly by `source_material_id` OR strict paper-identity signature in `source_basis`
    const matchedRaw = coursePublicQuestions.filter((q) => {
      if (q.source_material_id && String(q.source_material_id) === mat.id) return true;
      return doesSourceBasisStrictlyMatchPaper(meta, mat.title, String(q.source_basis || ''));
    });

    // Sort deterministically by (sectionRank, parsedQuestionNumber, source_page)
    const sortedMatched = matchedRaw
      .map((q) => {
        const parsed = parseBasisSectionAndOrder(String(q.source_basis || ''));
        const qNoStr = String(q.source_question_no || '').trim() || parsed.rawNumber;
        const qNoVal = qNoStr && /\d+/.test(qNoStr) ? Number(qNoStr.match(/\d+/)![0]) : parsed.numVal;
        return {
          q,
          sectionTitle: parsed.sectionTitle,
          sectionRank: parsed.sectionRank,
          rawNumber: qNoStr,
          numVal: qNoVal,
          score: parsed.score,
        };
      })
      .sort((a, b) => a.sectionRank - b.sectionRank || a.numVal - b.numVal || String(a.q.id).localeCompare(String(b.q.id)));

    const previews: HistoricalPaperMatchedQuestionPreview[] = sortedMatched.map((m, idx) => ({
      questionId: String(m.q.id),
      rawNumber: m.rawNumber || String(idx + 1),
      sectionTitle: m.sectionTitle,
      type: String(m.q.type || 'short_answer'),
      stemPreview: String(m.q.stem || '').replace(/\s+/g, ' ').slice(0, 90),
      score: m.score,
      scoreSource: m.score && m.score > 0 ? 'original_paper' : 'estimated_by_type',
      hasAnswer: Boolean(String(m.q.answer || '').trim()),
      needsImage: Number(m.q.needs_image || 0) === 1,
      sourceBasis: String(m.q.source_basis || ''),
    }));

    const buildPreviewAudit = (itemsList: HistoricalPaperMatchedQuestionPreview[]) => {
      const asEntries: ExamTemplateQuestionEntry[] = itemsList.map((p, i) => ({
        questionId: p.questionId,
        rawNumber: p.rawNumber || String(i + 1),
        sectionTitle: p.sectionTitle || '',
        maxScore: p.score && p.score > 0 ? p.score : defaultScoreForType(p.type),
        score: p.score && p.score > 0 ? p.score : undefined,
        scoreSource: p.score && p.score > 0 ? 'original_paper' : 'estimated_by_type',
      }));
      let confirmedScoreSum = 0;
      let estimatedScoreSum = 0;
      let explicitScoreCount = 0;
      let estimatedScoreCount = 0;
      for (const e of asEntries) {
        if (e.scoreSource === 'original_paper') {
          explicitScoreCount += 1;
          confirmedScoreSum += e.maxScore;
        } else {
          estimatedScoreCount += 1;
          estimatedScoreSum += e.maxScore;
        }
      }
      return {
        missingNumbers: checkNumberContinuity(asEntries),
        missingImageCount: itemsList.filter((p) => p.needsImage).length,
        missingAnswerCount: itemsList.filter((p) => !p.hasAnswer).length,
        explicitScoreCount,
        estimatedScoreCount,
        confirmedScoreSum: Math.round(confirmedScoreSum * 10) / 10,
        estimatedScoreSum: Math.round(estimatedScoreSum * 10) / 10,
      };
    };

    const legacyCapSuspected = previews.length > 0 && previews.length <= 22;

    if (previews.length === 0) {
      candidates.push({
        candidateKey: `mat:${mat.id}`,
        category: 'file_only_needs_extract',
        courseId,
        courseName: courseRow.name,
        title: meta.cleanTitle,
        examYear: meta.examYear,
        semester: meta.semester,
        schoolName: meta.schoolName || String(courseRow.school || ''),
        paperVariant: meta.paperVariant,
        sourceMaterialId: mat.id,
        importJobId: null,
        existingTemplateId: null,
        matchedQuestionCount: 0,
        matchedQuestions: [],
        hasOriginalFile,
        originalFileName: mat.file_name || mat.title,
        originalFileContainsAnswers: meta.containsAnswers,
        needsManualConfirm: true,
        canAutoRestore: false,
        legacyCapSuspected: false,
        reason: hasOriginalFile
          ? '已保留原始试卷文件，但历史题库尚未提取该卷题目；可点击「从原始文件重新还原试卷」进入智能录题中心完整解析'
          : '仅存资料元记录且缺失原始文件与已提取题目，需重新上传原卷',
      });
    } else {
      const canAuto = previews.length >= 5;
      candidates.push({
        candidateKey: `mat:${mat.id}`,
        category: canAuto ? 'recoverable_from_bank' : 'legacy_material_partial',
        courseId,
        courseName: courseRow.name,
        title: meta.cleanTitle,
        examYear: meta.examYear,
        semester: meta.semester,
        schoolName: meta.schoolName || String(courseRow.school || ''),
        paperVariant: meta.paperVariant,
        sourceMaterialId: mat.id,
        importJobId: null,
        existingTemplateId: null,
        matchedQuestionCount: previews.length,
        matchedQuestions: previews,
        hasOriginalFile,
        originalFileName: mat.file_name || mat.title,
        originalFileContainsAnswers: meta.containsAnswers,
        needsManualConfirm: !canAuto,
        canAutoRestore: canAuto,
        legacyCapSuspected,
        previewAudit: buildPreviewAudit(previews),
        reason: canAuto
          ? `已从历史公共题库精准匹配 ${previews.length} 道原卷真题（0 Token 复用建卷，疑似受旧版抽取限制仅含部分题，可先建部分还原卷并随时从原 PDF 补全）`
          : `仅在历史题库匹配到 ${previews.length} 道题（明显少于完整原卷），建议管理员确认顺序建部分卷或从原 PDF 重新完整提取`,
      });
    }
  }

  // Case E: Public extracted_past_exam questions with clear (year, semester, school, A/B variant) provenance
  // that are not yet linked to any existing template or material candidate!
  // NEVER touches AI-generated questions or ordinary mock bank questions.
  const coveredQuestionIds = new Set<string>();
  const existingIdentityKeys = new Set<string>();
  for (const t of existingTemplates) {
    if (classifyTemplatePaperKind(t) !== 'past_exam') continue;
    for (const e of parseTemplateQuestionEntries(t.question_items_json)) coveredQuestionIds.add(e.questionId);
    const idKey = `${String(t.exam_year || '').trim()}|${String(t.semester || '').trim()}|${String(t.school_name || courseRow.school || '').trim()}|${String(t.paper_variant || '').trim().toUpperCase()}`;
    if (String(t.exam_year || '').trim()) existingIdentityKeys.add(idKey);
  }
  for (const c of candidates) {
    for (const mq of c.matchedQuestions) coveredQuestionIds.add(mq.questionId);
    if (c.examYear) {
      existingIdentityKeys.add(`${c.examYear}|${c.semester}|${c.schoolName}|${c.paperVariant}`);
    }
  }

  const bankPastGroups = new Map<
    string,
    {
      examYear: string;
      semester: string;
      schoolName: string;
      paperVariant: '' | 'A' | 'B';
      items: Array<{
        q: Record<string, unknown>;
        sectionTitle: string;
        sectionRank: number;
        rawNumber: string;
        numVal: number;
        score: number | null;
      }>;
    }
  >();

  for (const q of coursePublicQuestions) {
    const qid = String(q.id);
    if (coveredQuestionIds.has(qid)) continue;
    if (String(q.source || '') !== 'extracted_past_exam') continue;
    const basis = String(q.source_basis || '').trim();
    if (!basis) continue;
    const bMeta = parsePaperMetaFromTitle(basis, '');
    if (!bMeta.examYear) continue;
    const school = bMeta.schoolName || String(courseRow.school || '').trim();
    const gKey = `${bMeta.examYear}|${bMeta.semester}|${school}|${bMeta.paperVariant}`;
    if (existingIdentityKeys.has(gKey)) continue;

    const parsed = parseBasisSectionAndOrder(basis);
    const qNoStr = String(q.source_question_no || '').trim() || parsed.rawNumber;
    const qNoVal = qNoStr && /\d+/.test(qNoStr) ? Number(qNoStr.match(/\d+/)![0]) : parsed.numVal;
    const grp = bankPastGroups.get(gKey) || {
      examYear: bMeta.examYear,
      semester: bMeta.semester,
      schoolName: school,
      paperVariant: bMeta.paperVariant,
      items: [],
    };
    grp.items.push({
      q,
      sectionTitle: parsed.sectionTitle,
      sectionRank: parsed.sectionRank,
      rawNumber: qNoStr,
      numVal: qNoVal,
      score: parsed.score,
    });
    bankPastGroups.set(gKey, grp);
  }

  for (const [gKey, grp] of bankPastGroups.entries()) {
    if (grp.items.length < 2) continue;
    grp.items.sort((a, b) => a.sectionRank - b.sectionRank || a.numVal - b.numVal || String(a.q.id).localeCompare(String(b.q.id)));
    const previews: HistoricalPaperMatchedQuestionPreview[] = grp.items.map((m, idx) => ({
      questionId: String(m.q.id),
      rawNumber: m.rawNumber || String(idx + 1),
      sectionTitle: m.sectionTitle,
      type: String(m.q.type || 'short_answer'),
      stemPreview: String(m.q.stem || '').replace(/\s+/g, ' ').slice(0, 90),
      score: m.score,
      scoreSource: m.score && m.score > 0 ? 'original_paper' : 'estimated_by_type',
      hasAnswer: Boolean(String(m.q.answer || '').trim()),
      needsImage: Number(m.q.needs_image || 0) === 1,
      sourceBasis: String(m.q.source_basis || ''),
    }));
    const asEntries: ExamTemplateQuestionEntry[] = previews.map((p, i) => ({
      questionId: p.questionId,
      rawNumber: p.rawNumber || String(i + 1),
      sectionTitle: p.sectionTitle || '',
      maxScore: p.score && p.score > 0 ? p.score : defaultScoreForType(p.type),
      score: p.score && p.score > 0 ? p.score : undefined,
      scoreSource: p.score && p.score > 0 ? 'original_paper' : 'estimated_by_type',
    }));
    const confirmedScoreSum = Math.round(asEntries.filter((e) => e.scoreSource === 'original_paper').reduce((s, e) => s + e.maxScore, 0) * 10) / 10;
    const estimatedScoreSum = Math.round(asEntries.filter((e) => e.scoreSource !== 'original_paper').reduce((s, e) => s + e.maxScore, 0) * 10) / 10;
    const titleParts = [grp.schoolName, grp.examYear, grp.semester, `《${courseRow.name}》`, grp.paperVariant ? `${grp.paperVariant}卷` : '真题卷'].filter(Boolean);

    candidates.push({
      candidateKey: `bank:${gKey}`,
      category: previews.length >= 5 ? 'recoverable_from_bank' : 'legacy_material_partial',
      courseId,
      courseName: courseRow.name,
      title: titleParts.join(' '),
      examYear: grp.examYear,
      semester: grp.semester,
      schoolName: grp.schoolName,
      paperVariant: grp.paperVariant,
      sourceMaterialId: null,
      importJobId: null,
      existingTemplateId: null,
      matchedQuestionCount: previews.length,
      matchedQuestions: previews,
      hasOriginalFile: false,
      originalFileName: '',
      originalFileContainsAnswers: false,
      needsManualConfirm: true,
      canAutoRestore: previews.length >= 5,
      legacyCapSuspected: previews.length <= 22,
      previewAudit: {
        missingNumbers: checkNumberContinuity(asEntries),
        missingImageCount: previews.filter((p) => p.needsImage).length,
        missingAnswerCount: previews.filter((p) => !p.hasAnswer).length,
        explicitScoreCount: asEntries.filter((e) => e.scoreSource === 'original_paper').length,
        estimatedScoreCount: asEntries.filter((e) => e.scoreSource !== 'original_paper').length,
        confirmedScoreSum,
        estimatedScoreSum,
      },
      reason: `按年份/学期/学校/卷别从公共真题库聚合识别出 ${previews.length} 道原卷真题（可预览缺题、缺图、顺序与分值后一键建卷，0 Token）`,
    });
  }

  return candidates;
}

/**
 * Restores a historical past paper into `exam_templates` (strictly reusing existing public questions, 0 AI tokens, idempotent!).
 */
export function restoreHistoricalPaperTemplateByAdmin(
  admin: AuthUser,
  params: {
    existingTemplateId?: string | null;
    templateKey?: string | null;
    courseId: string;
    title: string;
    description?: string;
    paperSourceCategory?: PaperSourceCategory;
    examYear?: string;
    semester?: string;
    schoolName?: string;
    paperVariant?: '' | 'A' | 'B';
    sourceMaterialId?: string | null;
    importJobId?: string | null;
    originalTotalScore?: number | null;
    originalDurationMinutes?: number | null;
    expectedQuestionCount?: number | null;
    originalFileContainsAnswers?: boolean;
    completenessStatus?: ExamCompletenessStatus;
    items: Array<{
      questionId: string;
      rawNumber?: string;
      sectionTitle?: string;
      maxScore?: number | null;
      scoreSource?: QuestionScoreSource;
    }>;
  }
): ExamTemplateItemSummary {
  assertCourseManage(admin, params.courseId);
  if (!Array.isArray(params.items) || params.items.length === 0) {
    throw new HttpError(400, '至少需要包含 1 道已存在的公共题目才能建立原卷模板', 'BAD_REQUEST');
  }

  // Deduplicate & verify every question exists as a public question in this course (NEVER creates duplicate questions!)
  const seen = new Set<string>();
  const verifiedEntries: ExamTemplateQuestionEntry[] = [];
  let inScopeCount = 0;
  let verifiedCount = 0;
  const kpSet = new Set<string>();

  for (let i = 0; i < params.items.length; i++) {
    const it = params.items[i];
    const qid = String(it.questionId || '').trim();
    if (!qid || seen.has(qid)) continue;
    const qRow = db
      .prepare(
        `SELECT id, type, scope_status, verified_status, quality_status, knowledge_points_json
         FROM questions
         WHERE id = ? AND course_id = ? AND owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public'`
      )
      .get(qid, params.courseId) as Record<string, unknown> | undefined;
    if (!qRow) {
      throw new HttpError(400, `题目 ${qid} 不存在或不属于本课程公共题库，无法纳入共享历年真题卷`, 'INVALID_QUESTION');
    }
    seen.add(qid);
    const qType = String(qRow.type || 'short_answer');
    const explicitNum = typeof it.maxScore === 'number' && Number.isFinite(it.maxScore) && it.maxScore > 0 ? it.maxScore : null;
    const requestedSource = normalizeQuestionScoreSource(it.scoreSource);

    let scoreSource: QuestionScoreSource;
    let maxScore: number;
    let explicitScore: number | undefined;
    let originalScore: number | null;

    if (requestedSource === 'none') {
      scoreSource = 'none';
      maxScore = 0;
      explicitScore = undefined;
      originalScore = null;
    } else if (requestedSource === 'estimated_by_type') {
      scoreSource = 'estimated_by_type';
      maxScore = explicitNum ?? defaultScoreForType(qType);
      explicitScore = undefined;
      originalScore = null;
    } else if (requestedSource === 'manual_confirmed' && explicitNum !== null) {
      scoreSource = 'manual_confirmed';
      maxScore = explicitNum;
      explicitScore = explicitNum;
      originalScore = explicitNum;
    } else if (requestedSource === 'original_paper' && explicitNum !== null) {
      scoreSource = 'original_paper';
      maxScore = explicitNum;
      explicitScore = explicitNum;
      originalScore = explicitNum;
    } else if (explicitNum !== null) {
      scoreSource = 'original_paper';
      maxScore = explicitNum;
      explicitScore = explicitNum;
      originalScore = explicitNum;
    } else {
      // Missing original score -> explicitly tagged `estimated_by_type` (NEVER promoted to original_paper on re-read!)
      scoreSource = 'estimated_by_type';
      maxScore = defaultScoreForType(qType);
      explicitScore = undefined;
      originalScore = null;
    }

    if (String(qRow.scope_status || 'in_scope') !== 'out_of_scope') inScopeCount += 1;
    if (String(qRow.verified_status || '') === 'human_verified' || String(qRow.quality_status || '') === 'human_verified') {
      verifiedCount += 1;
    }
    for (const kp of safeJsonParse<string[]>(String(qRow.knowledge_points_json || '[]'), [])) {
      if (kp) kpSet.add(kp);
    }

    verifiedEntries.push({
      questionId: qid,
      order: verifiedEntries.length + 1,
      rawNumber: String(it.rawNumber || verifiedEntries.length + 1),
      sectionTitle: String(it.sectionTitle || ''),
      maxScore,
      score: explicitScore,
      scoreSource,
      originalScore,
      type: qType,
      outOfScope: String(qRow.scope_status || 'in_scope') === 'out_of_scope',
    });
  }

  if (verifiedEntries.length === 0) {
    throw new HttpError(400, '没有有效的公共题目可用于还原试卷', 'BAD_REQUEST');
  }

  const now = nowIso();
  const actualTotal = Math.round(verifiedEntries.reduce((s, e) => s + e.maxScore, 0) * 10) / 10;
  const origTotal =
    typeof params.originalTotalScore === 'number' && params.originalTotalScore > 0 ? params.originalTotalScore : null;
  const origDur =
    typeof params.originalDurationMinutes === 'number' && params.originalDurationMinutes > 0
      ? Math.round(params.originalDurationMinutes)
      : null;
  const expectedCnt =
    typeof params.expectedQuestionCount === 'number' && params.expectedQuestionCount > 0
      ? Math.round(params.expectedQuestionCount)
      : null;

  const missingNums = checkNumberContinuity(verifiedEntries);
  const autoCompleteness: ExamCompletenessStatus =
    params.completenessStatus ||
    (missingNums.length > 0 || (expectedCnt !== null && verifiedEntries.length < expectedCnt) ? 'partial' : 'complete');

  const sectionAcc = new Map<string, { type: string; label: string; count: number; totalScore: number }>();
  for (const e of verifiedEntries) {
    const label = e.sectionTitle || e.type || '综合题';
    const cur = sectionAcc.get(label) || { type: e.type || 'short_answer', label, count: 0, totalScore: 0 };
    cur.count += 1;
    cur.totalScore += e.maxScore;
    sectionAcc.set(label, cur);
  }
  const sectionSummary = Array.from(sectionAcc.values()).map((s) => ({
    type: s.type,
    label: s.label,
    count: s.count,
    scorePerQuestion: Math.round((s.totalScore / Math.max(1, s.count)) * 10) / 10,
  }));

  const scopeCoverageJson = JSON.stringify({
    inScopeCount,
    verifiedCount,
    kpCount: kpSet.size,
    sectionSummary,
    examYear: params.examYear || '',
    semester: params.semester || '',
    paperVariant: params.paperVariant || '',
    sourceMaterialId: params.sourceMaterialId || null,
    importJobId: params.importJobId || null,
    expectedCount: expectedCnt,
    missingCount: expectedCnt ? Math.max(0, expectedCnt - verifiedEntries.length) : missingNums.length,
  });

  // Strict idempotency: reuse existing template by explicit templateId, templateKey, sourceMaterialId, importJobId, or (course, year, semester, school, variant)!
  let existingId: string | null = params.existingTemplateId ? String(params.existingTemplateId) : null;
  const cleanTemplateKey = String(params.templateKey || '').trim();
  if (!existingId && cleanTemplateKey) {
    const found = db
      .prepare(
        `SELECT id FROM exam_templates
         WHERE course_id = ? AND json_extract(paper_meta_json, '$.templateKey') = ?
         LIMIT 1`
      )
      .get(params.courseId, cleanTemplateKey) as { id?: string } | undefined;
    if (found?.id) existingId = String(found.id);
  }
  if (!existingId && params.sourceMaterialId) {
    const found = db
      .prepare('SELECT id FROM exam_templates WHERE course_id = ? AND source_material_id = ? LIMIT 1')
      .get(params.courseId, params.sourceMaterialId) as { id?: string } | undefined;
    if (found?.id) existingId = String(found.id);
  }
  if (!existingId && params.importJobId) {
    const found = db
      .prepare('SELECT id FROM exam_templates WHERE course_id = ? AND import_job_id = ? LIMIT 1')
      .get(params.courseId, params.importJobId) as { id?: string } | undefined;
    if (found?.id) existingId = String(found.id);
  }
  if (!existingId && params.examYear && params.examYear.trim()) {
    const found = db
      .prepare(
        `SELECT id FROM exam_templates
         WHERE course_id = ? AND paper_kind = 'past_exam'
           AND exam_year = ? AND semester = ? AND school_name = ? AND paper_variant = ?
           AND verified_status != 'disabled'
         LIMIT 1`
      )
      .get(
        params.courseId,
        String(params.examYear || '').trim(),
        String(params.semester || '').trim(),
        String(params.schoolName || '').trim(),
        params.paperVariant || ''
      ) as { id?: string } | undefined;
    if (found?.id) existingId = String(found.id);
  }

  const paperSourceCategory = normalizePaperSourceCategory(params.paperSourceCategory);
  const title = params.title.trim() || '历年真题原卷';
  const desc =
    params.description?.trim() ||
    (autoCompleteness === 'partial'
      ? `历史原卷模板（已还原 ${verifiedEntries.length} 题，支持原卷考试、逐题练习与原卷看刷）`
      : `完整原卷模板（共 ${verifiedEntries.length} 题，严格保留原题顺序与分值）`);
  const existingTplRow = existingId
    ? (db
        .prepare(
          'SELECT paper_meta_json, expected_question_count, expected_count_source, paper_edition, confirmed_normal_skips_json FROM exam_templates WHERE id = ?'
        )
        .get(existingId) as Record<string, unknown> | undefined)
    : undefined;
  const existingMeta = safeJsonParse<Record<string, unknown>>(String(existingTplRow?.paper_meta_json || '{}'), {});
  const existingSkips = parseConfirmedNormalSkips(existingTplRow?.confirmed_normal_skips_json);
  const existingExpectedSrc = normalizeExpectedCountSource(existingTplRow?.expected_count_source);

  // Admin manual_confirmed expected count is NEVER overwritten by automatic inference!
  let finalExpectedCnt = expectedCnt;
  let finalExpectedSource: ExpectedCountSource = expectedCnt !== null ? (params.importJobId ? 'original_paper' : 'manual_confirmed') : 'unknown';
  if (existingId && existingExpectedSrc === 'manual_confirmed' && params.expectedQuestionCount === undefined) {
    finalExpectedCnt =
      existingTplRow?.expected_question_count !== null && existingTplRow?.expected_question_count !== undefined
        ? Number(existingTplRow.expected_question_count)
        : expectedCnt;
    finalExpectedSource = 'manual_confirmed';
  }
  const finalEdition: PastPaperEdition = existingTplRow?.paper_edition
    ? normalizePaperEdition(existingTplRow.paper_edition)
    : autoCompleteness === 'partial'
      ? 'partial_original'
      : 'full_original';

  const paperMetaJson = JSON.stringify({
    ...existingMeta,
    ...(cleanTemplateKey ? { templateKey: cleanTemplateKey } : {}),
    paperSourceCategory,
    paperEdition: finalEdition,
    expectedCountSource: finalExpectedSource,
    durationSource: origDur !== null ? 'manual_confirmed' : 'unverified',
    restoredAt: now,
    restoredBy: admin.id,
  });

  const templateId = existingId || uid();
  if (existingId) {
    db.prepare(`
      UPDATE exam_templates
      SET title = ?, description = ?, question_items_json = ?, blueprint_json = ?,
          duration_minutes = ?, total_score = ?, scope_coverage_json = ?,
          source_mode = 'past_exam', paper_kind = 'past_exam', paper_source_category = ?,
          exam_year = ?, semester = ?, school_name = ?, paper_variant = ?,
          original_total_score = ?, original_duration_minutes = ?,
          expected_question_count = ?, expected_count_source = ?, paper_edition = ?,
          source_material_id = COALESCE(source_material_id, ?),
          import_job_id = COALESCE(import_job_id, ?),
          original_file_contains_answers = ?, completeness_status = ?, paper_meta_json = ?,
          confirmed_normal_skips_json = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      title,
      desc,
      JSON.stringify(verifiedEntries),
      JSON.stringify({ sections: sectionSummary }),
      origDur ?? 120,
      actualTotal,
      scopeCoverageJson,
      paperSourceCategory,
      String(params.examYear || '').trim(),
      String(params.semester || '').trim(),
      String(params.schoolName || '').trim(),
      params.paperVariant || '',
      origTotal,
      origDur,
      finalExpectedCnt,
      finalExpectedSource,
      finalEdition,
      params.sourceMaterialId || null,
      params.importJobId || null,
      params.originalFileContainsAnswers ? 1 : 0,
      autoCompleteness,
      paperMetaJson,
      JSON.stringify(existingSkips),
      now,
      templateId
    );
  } else {
    // CRITICAL P0 FIX: Newly restored papers default to `unverified` / `pending_review` — NEVER auto-claimed `human_verified`!
    db.prepare(`
      INSERT INTO exam_templates (
        id, course_id, title, description, question_items_json, blueprint_json,
        duration_minutes, total_score, difficulty_label, scope_coverage_json,
        source_mode, paper_kind, paper_source_category, exam_year, semester, school_name, paper_variant,
        original_total_score, original_duration_minutes, expected_question_count, expected_count_source, paper_edition,
        source_material_id, import_job_id, original_file_contains_answers,
        completeness_status, paper_meta_json, verified_status, review_status,
        creator_user_id, usage_count, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, 'mixed', ?,
        'past_exam', 'past_exam', ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, 'unverified', 'pending_review',
        ?, 0, ?, ?
      )
    `).run(
      templateId,
      params.courseId,
      title,
      desc,
      JSON.stringify(verifiedEntries),
      JSON.stringify({ sections: sectionSummary }),
      origDur ?? 120,
      actualTotal,
      scopeCoverageJson,
      paperSourceCategory,
      String(params.examYear || '').trim(),
      String(params.semester || '').trim(),
      String(params.schoolName || '').trim(),
      params.paperVariant || '',
      origTotal,
      origDur,
      finalExpectedCnt,
      finalExpectedSource,
      finalEdition,
      params.sourceMaterialId || null,
      params.importJobId || null,
      params.originalFileContainsAnswers ? 1 : 0,
      autoCompleteness,
      paperMetaJson,
      admin.id,
      now,
      now
    );
  }

  invalidatePastPaperAuditCacheByTemplate(templateId);

  // Link import job if restored from a bank_only import job
  if (params.importJobId) {
    db.prepare('UPDATE question_import_jobs SET published_template_id = ?, updated_at = ? WHERE id = ?').run(
      templateId,
      now,
      params.importJobId
    );
  }

  const saved = db
    .prepare(
      `SELECT t.*, c.school AS course_school, COALESCE(u.display_name, u.username, '平台用户') AS creator_name,
              0 AS my_attempt_count, NULL AS my_best_score
       FROM exam_templates t
       LEFT JOIN courses c ON c.id = t.course_id
       LEFT JOIN users u ON u.id = t.creator_user_id
       WHERE t.id = ?`
    )
    .get(templateId) as Record<string, unknown>;

  return buildEnrichedTemplateSummary(saved, admin.id);
}

/**
 * Allows admin to edit metadata, reorder questions, or adjust scores/numbers of an existing past-paper template.
 */
export function updatePastPaperTemplateByAdmin(
  admin: AuthUser,
  templateId: string,
  patch: {
    title?: string;
    paperSourceCategory?: PaperSourceCategory;
    examYear?: string;
    semester?: string;
    schoolName?: string;
    paperVariant?: '' | 'A' | 'B';
    originalTotalScore?: number | null;
    originalDurationMinutes?: number | null;
    expectedQuestionCount?: number | null;
    originalFileContainsAnswers?: boolean;
    completenessStatus?: ExamCompletenessStatus;
    items?: Array<{
      questionId: string;
      rawNumber?: string;
      sectionTitle?: string;
      maxScore?: number | null;
      scoreSource?: QuestionScoreSource;
    }>;
  }
): ExamTemplateItemSummary {
  const row = db.prepare('SELECT * FROM exam_templates WHERE id = ?').get(templateId) as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, '试卷模板不存在', 'NOT_FOUND');
  const courseId = String(row.course_id);
  assertCourseManage(admin, courseId);

  const existingEntries = parseTemplateQuestionEntries(row.question_items_json);
  const existingByQid = new Map(existingEntries.map((e) => [e.questionId, e]));

  const nextItems = patch.items
    ? patch.items.map((it) => {
        const prev = existingByQid.get(it.questionId);
        const explicitSource = normalizeQuestionScoreSource(it.scoreSource);
        const nextNum = typeof it.maxScore === 'number' && Number.isFinite(it.maxScore) && it.maxScore > 0 ? it.maxScore : null;
        let resolvedSource: QuestionScoreSource | undefined = explicitSource || undefined;
        if (!resolvedSource && prev) {
          // Preserve existing scoreSource when admin didn't change the numeric score (never auto-promote estimated -> original!)
          if (nextNum === null) {
            resolvedSource = prev.scoreSource === 'none' ? 'none' : 'estimated_by_type';
          } else if (
            (prev.scoreSource === 'estimated_by_type' || prev.scoreSource === 'none') &&
            Math.abs(nextNum - prev.maxScore) < 0.001
          ) {
            resolvedSource = prev.scoreSource;
          } else if (Math.abs(nextNum - prev.maxScore) >= 0.001) {
            resolvedSource = 'manual_confirmed';
          } else {
            resolvedSource = prev.scoreSource;
          }
        } else if (!resolvedSource && nextNum !== null) {
          resolvedSource = 'manual_confirmed';
        }
        return {
          questionId: it.questionId,
          rawNumber: it.rawNumber,
          sectionTitle: it.sectionTitle,
          maxScore: resolvedSource === 'none' ? null : nextNum,
          scoreSource: resolvedSource,
        };
      })
    : existingEntries.map((e) => ({
        questionId: e.questionId,
        rawNumber: e.rawNumber,
        sectionTitle: e.sectionTitle,
        maxScore: e.scoreSource === 'none' ? null : e.originalScore ?? e.score ?? e.maxScore,
        scoreSource: e.scoreSource,
      }));

  return restoreHistoricalPaperTemplateByAdmin(admin, {
    existingTemplateId: templateId,
    courseId,
    title: patch.title !== undefined ? patch.title : String(row.title),
    paperSourceCategory:
      patch.paperSourceCategory !== undefined
        ? normalizePaperSourceCategory(patch.paperSourceCategory)
        : normalizePaperSourceCategory(
            row.paper_source_category,
            safeJsonParse<Record<string, unknown>>(String(row.paper_meta_json || '{}'), {})
          ),
    examYear: patch.examYear !== undefined ? patch.examYear : String(row.exam_year || ''),
    semester: patch.semester !== undefined ? patch.semester : String(row.semester || ''),
    schoolName: patch.schoolName !== undefined ? patch.schoolName : String(row.school_name || ''),
    paperVariant:
      patch.paperVariant !== undefined
        ? patch.paperVariant
        : ((row.paper_variant === 'A' || row.paper_variant === 'B' ? row.paper_variant : '') as '' | 'A' | 'B'),
    sourceMaterialId: row.source_material_id ? String(row.source_material_id) : null,
    importJobId: row.import_job_id ? String(row.import_job_id) : null,
    originalTotalScore:
      patch.originalTotalScore !== undefined
        ? patch.originalTotalScore
        : row.original_total_score !== null && row.original_total_score !== undefined
          ? Number(row.original_total_score)
          : null,
    originalDurationMinutes:
      patch.originalDurationMinutes !== undefined
        ? patch.originalDurationMinutes
        : row.original_duration_minutes !== null && row.original_duration_minutes !== undefined
          ? Number(row.original_duration_minutes)
          : null,
    expectedQuestionCount:
      patch.expectedQuestionCount !== undefined
        ? patch.expectedQuestionCount
        : row.expected_question_count !== null && row.expected_question_count !== undefined
          ? Number(row.expected_question_count)
          : null,
    originalFileContainsAnswers:
      patch.originalFileContainsAnswers !== undefined
        ? patch.originalFileContainsAnswers
        : Number(row.original_file_contains_answers || 0) === 1,
    completenessStatus: patch.completenessStatus,
    items: nextItems,
  });
}

/**
 * Convenience: build a past-paper template from a previously published `bank_only` Smart Question Import job.
 */
export function buildTemplateFromPublishedImportJobByAdmin(admin: AuthUser, jobId: string): ExamTemplateItemSummary {
  const job = db.prepare('SELECT * FROM question_import_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
  if (!job) throw new HttpError(404, '录题批次不存在', 'NOT_FOUND');
  const courseId = String(job.course_id);
  assertCourseManage(admin, courseId);

  const items = db
    .prepare(
      `SELECT raw_number, section_title, paper_score, published_question_id
       FROM question_import_items
       WHERE job_id = ? AND status = 'published' AND published_question_id IS NOT NULL
       ORDER BY sort_order ASC, created_at ASC`
    )
    .all(jobId) as Array<Record<string, unknown>>;

  if (items.length === 0) {
    throw new HttpError(400, '该录题批次暂无已发布入库的题目，无法建立原卷模板', 'BAD_REQUEST');
  }

  const courseRow = db.prepare('SELECT school FROM courses WHERE id = ?').get(courseId) as { school?: string } | undefined;
  const totalValid = (
    db
      .prepare("SELECT COUNT(*) AS c FROM question_import_items WHERE job_id = ? AND status NOT IN ('rejected', 'disabled')")
      .get(jobId) as { c: number }
  ).c;

  const title =
    String(job.paper_name || '').trim() ||
    `${job.exam_year ? `${job.exam_year} ` : ''}历年真题原卷${job.paper_variant ? `（${job.paper_variant}卷）` : ''}`;

  return restoreHistoricalPaperTemplateByAdmin(admin, {
    courseId,
    title,
    examYear: String(job.exam_year || ''),
    semester: String(job.semester || ''),
    schoolName: String(courseRow?.school || ''),
    paperVariant: (job.paper_variant === 'A' || job.paper_variant === 'B' ? job.paper_variant : '') as '' | 'A' | 'B',
    sourceMaterialId: job.source_material_id ? String(job.source_material_id) : null,
    importJobId: jobId,
    expectedQuestionCount: totalValid > 0 ? totalValid : items.length,
    originalFileContainsAnswers: Number(job.has_answer || 0) === 1 && Number(job.has_separate_answer_file || 0) === 0,
    completenessStatus: totalValid > items.length ? 'partial' : 'complete',
    items: items.map((r, idx) => ({
      questionId: String(r.published_question_id),
      rawNumber: String(r.raw_number || idx + 1),
      sectionTitle: String(r.section_title || ''),
      maxScore: r.paper_score ? Number(r.paper_score) : null,
    })),
  });
}
