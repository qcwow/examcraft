import { Router } from 'express';
import multer from 'multer';
import type { QuestionMediaRole } from '../../shared/contracts/index.ts';
import { getReqUser, requireAdmin } from '../shared/authContext.ts';
import { assertQuestionManageable, assertQuestionVisible, HttpError } from '../services/permissions.ts';
import { assertCourseAccess } from '../services/coursePermissions.ts';
import {
  applyMissingImageGovernanceByAdmin,
  attachMaterialMediaToQuestion,
  deleteQuestionMedia,
  isQuestionAnswerMediaLockedForUser,
  listMaterialMediaForUser,
  listQuestionMedia,
  MAX_MEDIA_BYTES,
  replaceQuestionMediaBuffer,
  resolveMaterialMediaFileForUser,
  resolveQuestionMissingImageStatusByAdmin,
  resolveQuestionMediaFileForUser,
  saveQuestionMediaBuffer,
  scanMissingImageQuestions,
  updateQuestionMediaMeta,
} from '../services/questionMedia.service.ts';

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MEDIA_BYTES },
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
    const item = saveQuestionMediaBuffer({
      questionId,
      buffer: file.buffer,
      role,
      optionKey: typeof body.optionKey === 'string' ? body.optionKey : undefined,
      subQuestionId: typeof body.subQuestionId === 'string' ? body.subQuestionId : undefined,
      sortOrder: body.sortOrder !== undefined && body.sortOrder !== '' ? Number(body.sortOrder) : undefined,
      caption: typeof body.caption === 'string' ? body.caption : undefined,
      altText: typeof body.altText === 'string' ? body.altText : undefined,
      sourceMaterialId: typeof body.sourceMaterialId === 'string' && body.sourceMaterialId ? body.sourceMaterialId : null,
      sourcePage: body.sourcePage !== undefined && body.sourcePage !== '' ? Number(body.sourcePage) : null,
      sourceQuestionNo: typeof body.sourceQuestionNo === 'string' ? body.sourceQuestionNo : undefined,
      extractionMethod: 'manual_upload',
      uploadedByUserId: user.id,
    });
    res.status(201).json({ ok: true, item });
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
