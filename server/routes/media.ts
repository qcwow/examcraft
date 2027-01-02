import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import type {
  BatchMediaManifestEntry,
  QuestionMediaDisplayPosition,
  QuestionMediaRole,
} from '../../shared/contracts/index.ts';
import { safeJsonParse } from '../db.ts';
import { getReqUser, requireAdmin } from '../shared/authContext.ts';
import { assertQuestionManageable, assertQuestionVisible, HttpError } from '../services/permissions.ts';
import { assertCourseAccess } from '../services/coursePermissions.ts';
import {
  applyMissingImageGovernanceByAdmin,
  attachMaterialMediaToQuestion,
  deleteQuestionMedia,
  importBatchQuestionMedia,
  isQuestionAnswerMediaLockedForUser,
  listMaterialMediaForUser,
  listQuestionMedia,
  locateQuestionsForMedia,
  MAX_MEDIA_BYTES,
  reorderQuestionMedia,
  replaceQuestionMediaBuffer,
  resolveMaterialMediaFileForUser,
  resolveQuestionMissingImageStatusByAdmin,
  resolveQuestionMediaFileForUser,
  saveQuestionMediaBuffer,
  scanMissingImageQuestions,
  updateQuestionMediaMeta,
  verifyQuestionMediaIntegrity,
} from '../services/questionMedia.service.ts';

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MEDIA_BYTES, files: 100 },
});

function decodeUploadFilename(raw: string): string {
  try {
    const decoded = Buffer.from(raw, 'latin1').toString('utf8');
    return decoded.includes('\uFFFD') ? raw : decoded;
  } catch {
    return raw;
  }
}

/**
 * Standardized Question Locator API (GET & POST):
 * Locate existing questions by courseId, questionId, templateId, rawNumber, sourceFile, pageNumber, or keyword.
 */
router.get('/questions/locate', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const items = locateQuestionsForMedia(user, {
      courseId: typeof req.query.courseId === 'string' && req.query.courseId ? req.query.courseId : undefined,
      questionId: typeof req.query.questionId === 'string' && req.query.questionId ? req.query.questionId : undefined,
      templateId: typeof req.query.templateId === 'string' && req.query.templateId ? req.query.templateId : undefined,
      rawNumber: typeof req.query.rawNumber === 'string' && req.query.rawNumber ? req.query.rawNumber : undefined,
      sourceFile: typeof req.query.sourceFile === 'string' && req.query.sourceFile ? req.query.sourceFile : undefined,
      pageNumber: req.query.pageNumber !== undefined && req.query.pageNumber !== '' ? Number(req.query.pageNumber) : undefined,
      keyword: typeof req.query.keyword === 'string' && req.query.keyword ? req.query.keyword : undefined,
      onlyNeedsImage: req.query.onlyNeedsImage === 'true' || req.query.onlyNeedsImage === '1',
      limit: req.query.limit !== undefined ? Number(req.query.limit) : undefined,
    });
    res.json({ count: items.length, items });
  } catch (err) {
    next(err);
  }
});

router.post('/questions/locate', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const b = (req.body || {}) as Record<string, unknown>;
    const items = locateQuestionsForMedia(user, {
      courseId: typeof b.courseId === 'string' && b.courseId ? b.courseId : undefined,
      questionId: typeof b.questionId === 'string' && b.questionId ? b.questionId : undefined,
      templateId: typeof b.templateId === 'string' && b.templateId ? b.templateId : undefined,
      rawNumber: typeof b.rawNumber === 'string' && b.rawNumber ? b.rawNumber : undefined,
      sourceFile: typeof b.sourceFile === 'string' && b.sourceFile ? b.sourceFile : undefined,
      pageNumber: typeof b.pageNumber === 'number' ? b.pageNumber : undefined,
      keyword: typeof b.keyword === 'string' && b.keyword ? b.keyword : undefined,
      onlyNeedsImage: b.onlyNeedsImage === true,
      limit: typeof b.limit === 'number' ? b.limit : undefined,
    });
    res.json({ count: items.length, items });
  } catch (err) {
    next(err);
  }
});

/**
 * Standardized Idempotent Batch Media Manifest Import:
 * Supports BOTH:
 * - application/json: { batchKey?, dryRun?, replaceExistingForRole?, entries: BatchMediaManifestEntry[] }
 * - multipart/form-data: `manifest` JSON string + `files` (multiple image files matched by entry.fileName)
 */
router.post(
  '/batch-import',
  (req, res, next) => {
    const ct = String(req.headers['content-type'] || '');
    if (ct.includes('multipart/form-data')) {
      upload.array('files', 100)(req, res, next);
      return;
    }
    next();
  },
  (req, res, next) => {
    try {
      const user = getReqUser(req);
      const body = (req.body || {}) as Record<string, unknown>;
      const parsedManifest =
        typeof body.manifest === 'string'
          ? safeJsonParse<Record<string, unknown>>(body.manifest, {})
          : body;

      const rawEntries = Array.isArray(parsedManifest.entries)
        ? (parsedManifest.entries as BatchMediaManifestEntry[])
        : Array.isArray(body.entries)
          ? (body.entries as BatchMediaManifestEntry[])
          : [];

      const uploadedFilesByName = new Map<string, Buffer>();
      const files = Array.isArray(req.files) ? (req.files as Express.Multer.File[]) : [];
      for (const f of files) {
        const name = decodeUploadFilename(f.originalname);
        uploadedFilesByName.set(name, f.buffer);
        uploadedFilesByName.set(path.basename(name), f.buffer);
      }

      const result = importBatchQuestionMedia(user, {
        batchKey:
          typeof parsedManifest.batchKey === 'string'
            ? parsedManifest.batchKey
            : typeof body.batchKey === 'string'
              ? body.batchKey
              : undefined,
        dryRun:
          parsedManifest.dryRun === true ||
          body.dryRun === true ||
          body.dryRun === 'true',
        replaceExistingForRole:
          parsedManifest.replaceExistingForRole === true ||
          body.replaceExistingForRole === true ||
          body.replaceExistingForRole === 'true',
        entries: rawEntries,
        uploadedFilesByName: uploadedFilesByName.size > 0 ? uploadedFilesByName : undefined,
      });

      res.status(result.ok ? 200 : 207).json(result);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * Verify media existence, image readability, hash integrity, and quality gates for a question or batch of questions.
 */
router.get('/question/:questionId/verify', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(verifyQuestionMediaIntegrity(user, String(req.params.questionId || '')));
  } catch (err) {
    next(err);
  }
});

router.post('/verify-batch', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const ids: string[] = Array.isArray(req.body?.questionIds)
      ? req.body.questionIds.map((v: unknown) => String(v || '')).filter(Boolean).slice(0, 200)
      : [];
    if (ids.length === 0) throw new HttpError(400, '请提供 questionIds 数组', 'VALIDATION_ERROR');
    const results = ids.map((qid) => verifyQuestionMediaIntegrity(user, qid));
    res.json({
      total: results.length,
      okCount: results.filter((r) => r.ok).length,
      issueCount: results.filter((r) => !r.ok).length,
      results,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Stream a question image file with strict course, ownership, and active-mock-exam anti-spoiler checks.
 */
router.get('/questions/:mediaId', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const resolved = resolveQuestionMediaFileForUser(user, req.params.mediaId);
    res.setHeader('Content-Type', resolved.mimeType);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(resolved.absPath);
  } catch (err) {
    next(err);
  }
});

/**
 * Stream a material image file with strict course & private-material permission checks.
 */
router.get('/materials/:mediaId', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const resolved = resolveMaterialMediaFileForUser(user, req.params.mediaId);
    res.setHeader('Content-Type', resolved.mimeType);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(resolved.absPath);
  } catch (err) {
    next(err);
  }
});

router.get('/material/:materialId/list', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json({ items: listMaterialMediaForUser(user, req.params.materialId) });
  } catch (err) {
    next(err);
  }
});

router.get('/question/:questionId/list', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const questionId = String(req.params.questionId || '');
    const qRow = assertQuestionVisible(questionId, user);
    assertCourseAccess(user, String(qRow.course_id));
    const locked = isQuestionAnswerMediaLockedForUser(user, questionId);
    const includeAnswer = !locked && req.query.includeAnswer !== 'false';
    res.json({ items: listQuestionMedia(questionId, includeAnswer) });
  } catch (err) {
    next(err);
  }
});

/**
 * Upload an image for a question (admin for public questions, owner for private questions).
 */
router.post('/questions/:questionId', upload.single('image'), (req, res, next) => {
  try {
    const user = getReqUser(req);
    const questionId = String(req.params.questionId || '');
    assertQuestionManageable(questionId, user);
    const file = req.file;
    if (!file || !file.buffer) {
      throw new HttpError(400, '请上传图片文件（字段名 image）', 'FILE_REQUIRED');
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const role = (typeof body.role === 'string' && body.role ? body.role : 'stem') as QuestionMediaRole;
    const rawBbox = typeof body.bbox === 'string' ? safeJsonParse<number[] | null>(body.bbox, null) : Array.isArray(body.bbox) ? body.bbox.map(Number) : null;
    const item = saveQuestionMediaBuffer({
      questionId,
      buffer: file.buffer,
      role,
      optionKey: typeof body.optionKey === 'string' ? body.optionKey : undefined,
      subQuestionId: typeof body.subQuestionId === 'string' ? body.subQuestionId : undefined,
      sortOrder: body.sortOrder !== undefined && body.sortOrder !== '' ? Number(body.sortOrder) : undefined,
      displayPosition: typeof body.displayPosition === 'string' && body.displayPosition ? (body.displayPosition as QuestionMediaDisplayPosition) : undefined,
      caption: typeof body.caption === 'string' ? body.caption : undefined,
      altText: typeof body.altText === 'string' ? body.altText : undefined,
      sourceMaterialId: typeof body.sourceMaterialId === 'string' && body.sourceMaterialId ? body.sourceMaterialId : null,
      sourcePage: body.sourcePage !== undefined && body.sourcePage !== '' ? Number(body.sourcePage) : null,
      sourceQuestionNo: typeof body.sourceQuestionNo === 'string' ? body.sourceQuestionNo : undefined,
      sourceFile: typeof body.sourceFile === 'string' ? body.sourceFile : decodeUploadFilename(file.originalname),
      batchKey: typeof body.batchKey === 'string' ? body.batchKey : undefined,
      bbox: rawBbox && rawBbox.length === 4 ? rawBbox : null,
      extractionMethod: 'manual_upload',
      uploadedByUserId: user.id,
      dedupeByHash: body.dedupeByHash === 'true' || body.dedupeByHash === true,
    });
    res.status(201).json({ ok: true, item });
  } catch (err) {
    next(err);
  }
});

/**
 * Upload multiple HD images to a single existing question in one idempotent request.
 */
router.post('/questions/:questionId/batch-upload', upload.array('images', 20), (req, res, next) => {
  try {
    const user = getReqUser(req);
    const questionId = String(req.params.questionId || '');
    assertQuestionManageable(questionId, user);
    const files = Array.isArray(req.files) ? (req.files as Express.Multer.File[]) : [];
    if (files.length === 0) {
      throw new HttpError(400, '请上传至少一张图片（字段名 images）', 'FILE_REQUIRED');
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const metaList =
      typeof body.metadata === 'string'
        ? safeJsonParse<Array<Record<string, unknown>>>(body.metadata, [])
        : Array.isArray(body.metadata)
          ? (body.metadata as Array<Record<string, unknown>>)
          : [];
    const defaultRole = (typeof body.role === 'string' && body.role ? body.role : 'stem') as QuestionMediaRole;
    const batchKey = typeof body.batchKey === 'string' ? body.batchKey : undefined;

    const items = files.map((file, idx) => {
      const m = metaList[idx] || {};
      const role = (typeof m.role === 'string' && m.role ? m.role : defaultRole) as QuestionMediaRole;
      const fileName = decodeUploadFilename(file.originalname);
      return saveQuestionMediaBuffer({
        questionId,
        buffer: file.buffer,
        role,
        optionKey: typeof m.optionKey === 'string' ? m.optionKey : undefined,
        subQuestionId: typeof m.subQuestionId === 'string' ? m.subQuestionId : undefined,
        sortOrder: typeof m.sortOrder === 'number' ? m.sortOrder : idx,
        displayPosition: typeof m.displayPosition === 'string' ? (m.displayPosition as QuestionMediaDisplayPosition) : undefined,
        caption: typeof m.caption === 'string' ? m.caption : undefined,
        altText: typeof m.altText === 'string' ? m.altText : undefined,
        sourceMaterialId: typeof m.sourceMaterialId === 'string' ? m.sourceMaterialId : null,
        sourcePage: typeof m.sourcePage === 'number' ? m.sourcePage : null,
        sourceQuestionNo: typeof m.sourceQuestionNo === 'string' ? m.sourceQuestionNo : undefined,
        sourceFile: typeof m.sourceFile === 'string' ? m.sourceFile : fileName,
        batchKey,
        bbox: Array.isArray(m.bbox) && m.bbox.length === 4 ? m.bbox.map(Number) : null,
        extractionMethod: 'batch_upload',
        uploadedByUserId: user.id,
        dedupeByHash: body.dedupeByHash !== 'false' && body.dedupeByHash !== false,
      });
    });

    res.status(201).json({ ok: true, count: items.length, items });
  } catch (err) {
    next(err);
  }
});

/**
 * Reorder images and adjust roles/display positions for a question.
 */
router.put('/questions/:questionId/reorder', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    const updated = reorderQuestionMedia(user, String(req.params.questionId || ''), items);
    res.json({ ok: true, items: updated });
  } catch (err) {
    next(err);
  }
});

/**
 * Attach an existing extracted material image directly to a question.
 */
router.post('/questions/:questionId/attach-material', (req, res, next) => {
  try {
    const user = getReqUser(req);
    assertQuestionManageable(req.params.questionId, user);
    const body = (req.body || {}) as Record<string, unknown>;
    const materialMediaId = typeof body.materialMediaId === 'string' ? body.materialMediaId.trim() : '';
    if (!materialMediaId) throw new HttpError(400, '缺少 materialMediaId', 'VALIDATION_ERROR');
    const item = attachMaterialMediaToQuestion({
      materialMediaId,
      questionId: req.params.questionId,
      role: (typeof body.role === 'string' && body.role ? body.role : 'stem') as QuestionMediaRole,
      optionKey: typeof body.optionKey === 'string' ? body.optionKey : undefined,
      subQuestionId: typeof body.subQuestionId === 'string' ? body.subQuestionId : undefined,
      sortOrder: typeof body.sortOrder === 'number' ? body.sortOrder : undefined,
      caption: typeof body.caption === 'string' ? body.caption : undefined,
      uploadedByUserId: user.id,
    });
    res.status(201).json({ ok: true, item });
  } catch (err) {
    next(err);
  }
});

/**
 * Replace an existing question image binary.
 */
router.put('/questions/:mediaId', upload.single('image'), (req, res, next) => {
  try {
    const user = getReqUser(req);
    const file = req.file;
    if (!file || !file.buffer) {
      throw new HttpError(400, '请上传替换图片文件（字段名 image）', 'FILE_REQUIRED');
    }
    const caption = typeof req.body?.caption === 'string' ? req.body.caption : undefined;
    const item = replaceQuestionMediaBuffer(user, String(req.params.mediaId || ''), file.buffer, caption);
    res.json({ ok: true, item });
  } catch (err) {
    next(err);
  }
});

/**
 * Update image metadata (role, optionKey, subQuestionId, sortOrder, caption, altText).
 */
router.patch('/questions/:mediaId', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const item = updateQuestionMediaMeta(user, req.params.mediaId, {
      role: typeof body.role === 'string' ? (body.role as QuestionMediaRole) : undefined,
      optionKey: typeof body.optionKey === 'string' ? body.optionKey : undefined,
      subQuestionId: typeof body.subQuestionId === 'string' ? body.subQuestionId : undefined,
      sortOrder: typeof body.sortOrder === 'number' ? body.sortOrder : undefined,
      displayPosition: typeof body.displayPosition === 'string' ? (body.displayPosition as QuestionMediaDisplayPosition) : undefined,
      caption: typeof body.caption === 'string' ? body.caption : undefined,
      altText: typeof body.altText === 'string' ? body.altText : undefined,
      sourceMaterialId:
        body.sourceMaterialId === null
          ? null
          : typeof body.sourceMaterialId === 'string'
            ? body.sourceMaterialId
            : undefined,
      sourcePage:
        body.sourcePage === null ? null : typeof body.sourcePage === 'number' ? body.sourcePage : undefined,
      sourceFile: typeof body.sourceFile === 'string' ? body.sourceFile : undefined,
      sourceQuestionNo: typeof body.sourceQuestionNo === 'string' ? body.sourceQuestionNo : undefined,
      bbox:
        Array.isArray(body.bbox) && body.bbox.length === 4 && body.bbox.every((n) => typeof n === 'number')
          ? (body.bbox as [number, number, number, number])
          : body.bbox === null
            ? null
            : undefined,
    });
    res.json({ ok: true, item });
  } catch (err) {
    next(err);
  }
});

router.delete('/questions/:mediaId', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(deleteQuestionMedia(user, req.params.mediaId));
  } catch (err) {
    next(err);
  }
});

router.post('/questions/:questionId/resolve-missing', requireAdmin, (req, res, next) => {
  try {
    const admin = getReqUser(req);
    const status = String(req.body?.status || '') as
      | 'text_complete'
      | 'verified'
      | 'needs_image'
      | 'wrong_image'
      | 'cropped_incomplete';
    if (!['text_complete', 'verified', 'needs_image', 'wrong_image', 'cropped_incomplete'].includes(status)) {
      throw new HttpError(
        400,
        'status 必须为 text_complete / verified / needs_image / wrong_image / cropped_incomplete',
        'VALIDATION_ERROR'
      );
    }
    res.json(
      resolveQuestionMissingImageStatusByAdmin(admin, req.params.questionId, {
        status,
        reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.get('/missing-image-audit', requireAdmin, (req, res, next) => {
  try {
    const courseId = typeof req.query.courseId === 'string' && req.query.courseId ? req.query.courseId : undefined;
    res.json(scanMissingImageQuestions({ courseId }));
  } catch (err) {
    next(err);
  }
});

router.post('/missing-image-governance', requireAdmin, (req, res, next) => {
  try {
    const admin = getReqUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    res.json({
      ok: true,
      ...applyMissingImageGovernanceByAdmin(admin, {
        courseId: typeof body.courseId === 'string' && body.courseId ? body.courseId : undefined,
        autoRecoverFromMaterials: body.autoRecoverFromMaterials === true,
        dryRun: body.dryRun === true,
      }),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
