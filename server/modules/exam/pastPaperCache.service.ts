import fs from 'node:fs';
import path from 'node:path';
import type {
  PastPaperAuditReport,
  PastPaperOriginalFileInfo,
} from '../../../shared/contracts/index.ts';
import { db, nowIso, safeJsonParse, UPLOADS_DIR } from '../../db.ts';
import {
  computePastPaperAuditFromData,
  parseTemplateQuestionEntries,
  type QuestionAuditRowInput,
} from './pastPaperCompleteness.ts';

export const PAST_PAPER_CACHE_VERSION = 2;

export interface CachedPublicTemplateMeta {
  templateId: string;
  courseId: string;
  audit: PastPaperAuditReport;
  originalFile: PastPaperOriginalFileInfo;
  questionCount: number;
  updatedAt: string;
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

/**
 * Resolves original PDF/Image file info using pre-fetched batch rows (0 N+1 SQL!).
 * Disk `fs.existsSync` only runs on cache MISS — never on warm cache hits!
 */
function buildOriginalFileInfoFromBatch(params: {
  row: Record<string, unknown>;
  importFilesByJob: Map<string, Array<Record<string, unknown>>>;
  materialsById: Map<string, { id: string; title: string; file_name: string; file_type: string; file_path: string }>;
  materialMediaIdsByMat: Map<string, string[]>;
}): PastPaperOriginalFileInfo {
  const { row, importFilesByJob, materialsById, materialMediaIdsByMat } = params;
  const templateId = String(row.id);
  const importJobId = row.import_job_id ? String(row.import_job_id) : null;
  const sourceMaterialId = row.source_material_id ? String(row.source_material_id) : null;
  const containsAnswersFlag = Number(row.original_file_contains_answers || 0) === 1;

  if (importJobId) {
    const files = importFilesByJob.get(importJobId) || [];
    const imageUrls: string[] = [];
    let primaryDiskPath: string | null = null;
    let primaryName = '';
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
        if (ext === '.pdf') primaryType = 'pdf';
        else if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) primaryType = 'image';
        else if (['.docx', '.doc'].includes(ext)) primaryType = 'docx';
        else primaryType = 'text';
      }
    }

    if (primaryDiskPath || imageUrls.length > 0) {
      const hasAnsHint = containsAnswersFlag || /答案|含解|解析|ans/i.test(primaryName);
      return {
        hasOriginalFile: true,
        fileType: primaryType === 'none' && imageUrls.length > 0 ? 'image' : primaryType,
        fileName: primaryName || '原卷扫描图',
        sourceType: 'import_file',
        containsAnswers: hasAnsHint,
        previewUrl: primaryDiskPath ? `/api/exams/templates/${templateId}/original-file` : imageUrls[0] || null,
        imageUrls,
        pageCount: Math.max(1, totalPages || imageUrls.length),
      };
    }
  }

  if (sourceMaterialId) {
    const mat = materialsById.get(sourceMaterialId);
    if (mat && mat.file_path) {
      const candidates = [
        mat.file_path,
        path.join(UPLOADS_DIR, mat.file_path),
        path.join(UPLOADS_DIR, path.basename(mat.file_path)),
      ];
      const existing = candidates.find((p) => p && fs.existsSync(p) && fs.statSync(p).isFile()) || null;
      const ext = path.extname(mat.file_name || mat.file_path).toLowerCase();
      const matImages = (materialMediaIdsByMat.get(sourceMaterialId) || []).map((id) => `/api/media/materials/${id}`);

      if (existing || matImages.length > 0) {
        const fileType: PastPaperOriginalFileInfo['fileType'] =
          ext === '.pdf'
            ? 'pdf'
            : ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)
              ? 'image'
              : ['.docx', '.doc'].includes(ext)
                ? 'docx'
                : 'text';
        const hasAnsHint =
          containsAnswersFlag || /答案|含解|解析|_ans\b|含标准答案/i.test(`${mat.title} ${mat.file_name}`);

        return {
          hasOriginalFile: true,
          fileType,
          fileName: mat.file_name || mat.title,
          sourceType: 'material_file',
          containsAnswers: hasAnsHint,
          previewUrl: existing ? `/api/exams/templates/${templateId}/original-file` : matImages[0] || null,
          imageUrls: matImages,
          pageCount: Math.max(1, matImages.length || 1),
        };
      }
    }
  }

  return {
    hasOriginalFile: false,
    fileType: 'none',
    fileName: '',
    sourceType: 'none',
    containsAnswers: containsAnswersFlag,
    previewUrl: null,
    imageUrls: [],
    pageCount: 0,
  };
}

/**
 * Fetches public-only cached audit & originalFile metadata for a batch of template rows.
 * - Warm cache: 1 single SQL query total, ZERO `fs` disk calls!
 * - Cold/missing entries: computed in bulk using chunked batch SQL (1 query per table, ZERO N+1!) and persisted into `past_paper_audit_cache`.
 * - STRICT ISOLATION: Contains ZERO personal user data!
 */
export function getOrComputeBatchPublicTemplateCache(
  courseId: string,
  templateRows: Array<Record<string, unknown>>
): {
  map: Map<string, CachedPublicTemplateMeta>;
  cacheHitCount: number;
} {
  const result = new Map<string, CachedPublicTemplateMeta>();
  if (templateRows.length === 0) return { map: result, cacheHitCount: 0 };

  // 1. Single SQL query to load all valid cache rows for this course
  const cachedRows = db
    .prepare(
      `SELECT template_id, course_id, audit_json, original_file_json, question_count, cache_version, updated_at
       FROM past_paper_audit_cache
       WHERE course_id = ? AND cache_version = ?`
    )
    .all(courseId, PAST_PAPER_CACHE_VERSION) as Array<{
    template_id: string;
    course_id: string;
    audit_json: string;
    original_file_json: string;
    question_count: number;
    cache_version: number;
    updated_at: string;
  }>;

  const cachedById = new Map(cachedRows.map((c) => [c.template_id, c]));
  const missingRows: Array<Record<string, unknown>> = [];
  let cacheHitCount = 0;

  for (const row of templateRows) {
    const tid = String(row.id);
    const cached = cachedById.get(tid);
    const tplUpdatedAt = String(row.updated_at || '');
    if (cached && cached.updated_at >= tplUpdatedAt) {
      const audit = safeJsonParse<PastPaperAuditReport | null>(cached.audit_json, null);
      const originalFile = safeJsonParse<PastPaperOriginalFileInfo | null>(cached.original_file_json, null);
      if (audit && originalFile) {
        result.set(tid, {
          templateId: tid,
          courseId,
          audit,
          originalFile,
          questionCount: Number(cached.question_count || 0),
          updatedAt: cached.updated_at,
        });
        cacheHitCount += 1;
        continue;
      }
    }
    missingRows.push(row);
  }

  if (missingRows.length === 0) {
    return { map: result, cacheHitCount };
  }

  // 2. Batch-load all referenced questions, question_media counts, materials, import files, material_media
  const allQuestionIds = new Set<string>();
  const allImportJobIds = new Set<string>();
  const allMaterialIds = new Set<string>();

  for (const row of missingRows) {
    for (const e of parseTemplateQuestionEntries(row.question_items_json)) {
      allQuestionIds.add(e.questionId);
    }
    if (row.import_job_id) allImportJobIds.add(String(row.import_job_id));
    if (row.source_material_id) allMaterialIds.add(String(row.source_material_id));
  }

  const questionMap = new Map<string, QuestionAuditRowInput>();
  const mediaCountMap = new Map<string, number>();

  for (const chunk of chunkArray(Array.from(allQuestionIds), 500)) {
    const ph = chunk.map(() => '?').join(',');
    const qRows = db
      .prepare(
        `SELECT id, type, answer, needs_image, scope_status, verified_status, quality_status, source_question_no
         FROM questions WHERE course_id = ? AND id IN (${ph})`
      )
      .all(courseId, ...chunk) as unknown as QuestionAuditRowInput[];
    for (const q of qRows) questionMap.set(q.id, q);

    const mRows = db
      .prepare(
        `SELECT question_id, COUNT(*) AS cnt
         FROM question_media
         WHERE question_id IN (${ph})
         GROUP BY question_id`
      )
      .all(...chunk) as Array<{ question_id: string; cnt: number }>;
    for (const m of mRows) mediaCountMap.set(m.question_id, Number(m.cnt || 0));
  }

  const importFilesByJob = new Map<string, Array<Record<string, unknown>>>();
  for (const chunk of chunkArray(Array.from(allImportJobIds), 300)) {
    const ph = chunk.map(() => '?').join(',');
    const fRows = db
      .prepare(
        `SELECT job_id, id, role, original_name, file_ext, mime_type, storage_path, page_count, pages_json
         FROM question_import_files
         WHERE job_id IN (${ph}) AND role IN ('paper', 'image')
         ORDER BY sort_order ASC, created_at ASC`
      )
      .all(...chunk) as Array<Record<string, unknown>>;
    for (const f of fRows) {
      const jid = String(f.job_id);
      const list = importFilesByJob.get(jid) || [];
      list.push(f);
      importFilesByJob.set(jid, list);
    }
  }

  const materialsById = new Map<string, { id: string; title: string; file_name: string; file_type: string; file_path: string }>();
  const materialMediaIdsByMat = new Map<string, string[]>();
  for (const chunk of chunkArray(Array.from(allMaterialIds), 300)) {
    const ph = chunk.map(() => '?').join(',');
    const mRows = db
      .prepare(`SELECT id, title, file_name, file_type, file_path FROM materials WHERE id IN (${ph})`)
      .all(...chunk) as Array<{ id: string; title: string; file_name: string; file_type: string; file_path: string }>;
    for (const m of mRows) materialsById.set(m.id, m);

    const mmRows = db
      .prepare(
        `SELECT id, material_id FROM material_media WHERE material_id IN (${ph}) ORDER BY COALESCE(page_number, 0) ASC, sort_order ASC`
      )
      .all(...chunk) as Array<{ id: string; material_id: string }>;
    for (const mm of mmRows) {
      const list = materialMediaIdsByMat.get(mm.material_id) || [];
      if (list.length < 60) list.push(mm.id);
      materialMediaIdsByMat.set(mm.material_id, list);
    }
  }

  // 3. Compute & persist cache entries in one batch
  const now = nowIso();
  const upsertStmt = db.prepare(`
    INSERT INTO past_paper_audit_cache (
      template_id, course_id, audit_json, original_file_json, question_count, cache_version, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(template_id) DO UPDATE SET
      course_id = excluded.course_id,
      audit_json = excluded.audit_json,
      original_file_json = excluded.original_file_json,
      question_count = excluded.question_count,
      cache_version = excluded.cache_version,
      updated_at = excluded.updated_at
  `);

  for (const row of missingRows) {
    const tid = String(row.id);
    const { audit, enrichedEntries } = computePastPaperAuditFromData({
      row,
      questionMap,
      mediaCountMap,
    });
    const originalFile = buildOriginalFileInfoFromBatch({
      row,
      importFilesByJob,
      materialsById,
      materialMediaIdsByMat,
    });
    const stamp = String(row.updated_at || '') > now ? String(row.updated_at) : now;
    upsertStmt.run(
      tid,
      courseId,
      JSON.stringify(audit),
      JSON.stringify(originalFile),
      enrichedEntries.length,
      PAST_PAPER_CACHE_VERSION,
      stamp
    );
    result.set(tid, {
      templateId: tid,
      courseId,
      audit,
      originalFile,
      questionCount: enrichedEntries.length,
      updatedAt: stamp,
    });
  }

  return { map: result, cacheHitCount };
}

/**
 * Precise cache invalidation helpers — called whenever templates, questions, answers, scores, or media change.
 */
export function invalidatePastPaperCacheByTemplate(templateId: string): void {
  try {
    db.prepare('DELETE FROM past_paper_audit_cache WHERE template_id = ?').run(templateId);
  } catch {
    // ignore if table not yet migrated in edge tests
  }
}

export function invalidatePastPaperCacheByCourse(courseId: string): void {
  try {
    db.prepare('DELETE FROM past_paper_audit_cache WHERE course_id = ?').run(courseId);
  } catch {
    // ignore
  }
}

export function invalidatePastPaperCacheByQuestion(questionId: string, courseId?: string): void {
  try {
    if (courseId) {
      db.prepare(
        `DELETE FROM past_paper_audit_cache
         WHERE course_id = ?
           AND template_id IN (
             SELECT id FROM exam_templates
             WHERE course_id = ? AND question_items_json LIKE ?
           )`
      ).run(courseId, courseId, `%${questionId}%`);
    } else {
      db.prepare(
        `DELETE FROM past_paper_audit_cache
         WHERE template_id IN (
           SELECT id FROM exam_templates WHERE question_items_json LIKE ?
         )`
      ).run(`%${questionId}%`);
    }
  } catch {
    // ignore
  }
}
