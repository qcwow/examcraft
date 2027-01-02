import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import type {
  ImportEntryMode,
  ImportExcelColumnMapping,
  ImportPublishMode,
  ImportSourceType,
} from '../../../shared/contracts/index.ts';
import { safeJsonParse, UPLOADS_DIR, uid } from '../../db.ts';
import { getReqUser, requireAdmin } from '../../shared/authContext.ts';
import {
  ImportItemVersionConflictError,
  batchConfirmHighConfidenceItemsForUser,
  batchUpdateImportItemsForUser,
  cancelImportJob,
  createImportJobForUser,
  cropAndAttachImportItemMediaForUser,
  deleteImportItemForUser,
  estimateImportCost,
  getImportConfig,
  getImportJobDetailForUser,
  listAdminReviewQueue,
  listMyContributionsForUser,
  mergeImportItemsForUser,
  pauseImportJob,
  reRecognizeJobRegionForUser,
  requestRevisionOrRejectJobByAdmin,
  resplitChoiceOptionsForItemForUser,
  resumeOrRetryImportJob,
  runAiCompleteOnItemForUser,
  runDualVerifyOnItemForUser,
  saveBase64ScreenshotToImportFile,
  splitImportItemForUser,
  submitImportJobForAdminReview,
  updateImportConfigByAdmin,
  updateImportItemForUser,
} from './importJob.service.ts';
import { IMPORT_SUPPORTED_EXTENSIONS } from './importParser.service.ts';
import { publishImportJobItemsByAdmin } from './importPublish.service.ts';

const router = Router();

const importUploadDir = path.join(UPLOADS_DIR, 'question-import');
fs.mkdirSync(importUploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, importUploadDir),
  filename: (_req, file, cb) => {
    const original = Buffer.from(file.originalname, 'latin1').toString('utf8');
    const ext = path.extname(original).toLowerCase() || '.bin';
    cb(null, `${Date.now()}_${uid().slice(0, 8)}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024, files: 24 },
  fileFilter: (_req, file, cb) => {
    const original = Buffer.from(file.originalname, 'latin1').toString('utf8');
    const ext = path.extname(original).toLowerCase();
    if (!IMPORT_SUPPORTED_EXTENSIONS.has(ext)) {
      cb(new Error(`不支持的文件格式：${ext || '未知'}`));
      return;
    }
    cb(null, true);
  },
});

function decodeFilename(raw: string): string {
  try {
    const decoded = Buffer.from(raw, 'latin1').toString('utf8');
    return decoded.includes('\uFFFD') ? raw : decoded;
  } catch {
    return raw;
  }
}

router.get('/config', (_req, res) => {
  res.json(getImportConfig());
});

router.put('/config', requireAdmin, (req, res, next) => {
  try {
    const admin = getReqUser(req);
    res.json(updateImportConfigByAdmin(admin, req.body || {}));
  } catch (err) {
    next(err);
  }
});

router.post('/estimate', (req, res) => {
  const b = (req.body || {}) as Record<string, unknown>;
  res.json(
    estimateImportCost({
      estimatedPages: Number(b.estimatedPages || 1),
      estimatedQuestions: Number(b.estimatedQuestions || 10),
      scannedPages: Number(b.scannedPages || 0),
      aiCompleteExplanation: Boolean(b.aiCompleteExplanation),
      enableDualVerify: Boolean(b.enableDualVerify),
    })
  );
});

router.get('/my-contributions', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(listMyContributionsForUser(user));
  } catch (err) {
    next(err);
  }
});

router.get('/admin/queue', requireAdmin, (req, res, next) => {
  try {
    const admin = getReqUser(req);
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const courseId = typeof req.query.courseId === 'string' ? req.query.courseId : 'all';
    res.json({ jobs: listAdminReviewQueue(admin, status, courseId) });
  } catch (err) {
    next(err);
  }
});

/**
 * Create an import job via multipart file upload (paperFiles + answerFiles) OR JSON (text/manual/material/pasted images).
 */
router.post(
  '/jobs',
  (req, res, next) => {
    const ct = String(req.headers['content-type'] || '');
    if (ct.includes('multipart/form-data')) {
      upload.fields([
        { name: 'paperFiles', maxCount: 20 },
        { name: 'answerFiles', maxCount: 4 },
      ])(req, res, next);
      return;
    }
    next();
  },
  async (req, res, next) => {
    try {
      const user = getReqUser(req);
      const body = (req.body || {}) as Record<string, unknown>;
      const courseId = String(body.courseId || '').trim();
      if (!courseId) {
        res.status(400).json({ error: '请选择所属课程' });
        return;
      }

      const entryMode = (String(body.entryMode || 'file') as ImportEntryMode);
      const uploadedFiles: Array<{
        role: 'paper' | 'answer' | 'image';
        originalName: string;
        mimeType: string;
        fileSize: number;
        storagePath: string;
        sortOrder: number;
      }> = [];

      const fileMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
      const paperFiles = fileMap.paperFiles || [];
      const answerFiles = fileMap.answerFiles || [];

      paperFiles.forEach((f, idx) => {
        uploadedFiles.push({
          role: entryMode === 'image' ? 'image' : 'paper',
          originalName: decodeFilename(f.originalname),
          mimeType: f.mimetype || 'application/octet-stream',
          fileSize: f.size,
          storagePath: f.path,
          sortOrder: idx,
        });
      });
      answerFiles.forEach((f, idx) => {
        uploadedFiles.push({
          role: 'answer',
          originalName: decodeFilename(f.originalname),
          mimeType: f.mimetype || 'application/octet-stream',
          fileSize: f.size,
          storagePath: f.path,
          sortOrder: paperFiles.length + idx,
        });
      });

      // Handle pasted base64 screenshots (Ctrl+V / Cmd+V / mobile camera capture)
      const pastedImages = Array.isArray(body.pastedImages)
        ? (body.pastedImages as Array<{ name?: string; dataUrl: string }>)
        : typeof body.pastedImages === 'string'
          ? safeJsonParse<Array<{ name?: string; dataUrl: string }>>(body.pastedImages, [])
          : [];

      for (let i = 0; i < pastedImages.length; i++) {
        const pi = pastedImages[i];
        if (!pi?.dataUrl) continue;
        const saved = await saveBase64ScreenshotToImportFile(pi.dataUrl, pi.name || `截图_${i + 1}.png`);
        uploadedFiles.push({
          role: 'image',
          originalName: saved.originalName,
          mimeType: saved.mimeType,
          fileSize: saved.fileSize,
          storagePath: saved.storagePath,
          sortOrder: uploadedFiles.length,
        });
      }

      const manualQuestion =
        typeof body.manualQuestion === 'string'
          ? safeJsonParse(body.manualQuestion, undefined)
          : (body.manualQuestion as Parameters<typeof createImportJobForUser>[0]['manualQuestion']);

      const result = await createImportJobForUser({
        user,
        courseId,
        entryMode,
        sourceType: (String(body.sourceType || 'past_exam') as ImportSourceType),
        examYear: String(body.examYear || ''),
        semester: String(body.semester || ''),
        paperName: String(body.paperName || ''),
        paperVariant: (body.paperVariant === 'A' || body.paperVariant === 'B' ? body.paperVariant : ''),
        hasAnswer: body.hasAnswer !== 'false' && body.hasAnswer !== false,
        hasSeparateAnswerFile: body.hasSeparateAnswerFile === 'true' || body.hasSeparateAnswerFile === true || answerFiles.length > 0,
        aiCompleteExplanation: body.aiCompleteExplanation !== 'false' && body.aiCompleteExplanation !== false,
        enableDualVerify: body.enableDualVerify === 'true' || body.enableDualVerify === true,
        pageRange: String(body.pageRange || ''),
        publishMode: (String(body.publishMode || 'bank_only') as ImportPublishMode),
        rawPastedText: String(body.rawPastedText || ''),
        rawAnswerText: String(body.rawAnswerText || ''),
        sourceMaterialId: String(body.sourceMaterialId || ''),
        manualQuestion,
        uploadedFiles,
        autoStart: body.autoStart !== 'false' && body.autoStart !== false,
      });

      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  }
);

router.get('/jobs/:jobId', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(getImportJobDetailForUser(user, req.params.jobId));
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:jobId/pause', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json({ job: pauseImportJob(user, req.params.jobId) });
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:jobId/cancel', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json({ job: cancelImportJob(user, req.params.jobId) });
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:jobId/resume', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const job = await resumeOrRetryImportJob(user, req.params.jobId, {
      useAiExtraction: Boolean(body.useAiExtraction),
      excelMapping: body.excelMapping as ImportExcelColumnMapping | undefined,
    });
    res.json({ job });
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:jobId/re-recognize', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const result = await reRecognizeJobRegionForUser(user, req.params.jobId, {
      pageNo: typeof body.pageNo === 'number' && Number.isFinite(body.pageNo) ? Math.floor(body.pageNo) : undefined,
      missingNumbers: Array.isArray(body.missingNumbers) ? body.missingNumbers.map(String).filter(Boolean) : undefined,
      onlyAnomalous: body.onlyAnomalous !== false,
      useAi: Boolean(body.useAi),
      previewOnly: Boolean(body.previewOnly),
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:jobId/submit', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json({ job: submitImportJobForAdminReview(user, req.params.jobId) });
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:jobId/confirm-high-confidence', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const minConfidence = Number(req.body?.minConfidence);
    res.json(
      batchConfirmHighConfidenceItemsForUser(
        user,
        req.params.jobId,
        Number.isFinite(minConfidence) && minConfidence >= 0.5 && minConfidence <= 1 ? minConfidence : 0.85
      )
    );
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:jobId/batch-update', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const itemIds = Array.isArray(body.itemIds) ? body.itemIds.map(String) : [];
    res.json(
      batchUpdateImportItemsForUser(user, req.params.jobId, itemIds, {
        chapterId: body.chapterId !== undefined ? (body.chapterId ? String(body.chapterId) : null) : undefined,
        difficulty: body.difficulty as 'easy' | 'medium' | 'hard' | undefined,
        type: body.type as any,
        addKpId: body.addKpId ? String(body.addKpId) : undefined,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:jobId/publish', requireAdmin, (req, res, next) => {
  try {
    const admin = getReqUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const result = publishImportJobItemsByAdmin({
      admin,
      jobId: req.params.jobId,
      itemIds: Array.isArray(body.itemIds) ? body.itemIds.map(String) : undefined,
      publishMode: body.publishMode as ImportPublishMode | undefined,
      createSuggestedKps: Boolean(body.createSuggestedKps),
      reviewNote: typeof body.reviewNote === 'string' ? body.reviewNote : '',
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/jobs/:jobId/review-decision', requireAdmin, (req, res, next) => {
  try {
    const admin = getReqUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const action = body.action === 'rejected' ? 'rejected' : 'needs_revision';
    const job = requestRevisionOrRejectJobByAdmin(
      admin,
      req.params.jobId,
      action,
      String(body.reviewNote || ''),
      Array.isArray(body.itemIds) ? body.itemIds.map(String) : undefined
    );
    res.json({ job });
  } catch (err) {
    next(err);
  }
});

router.put('/items/:itemId', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json({ item: updateImportItemForUser(user, req.params.itemId, req.body || {}) });
  } catch (err) {
    if (err instanceof ImportItemVersionConflictError) {
      res.status(409).json({
        error: err.message,
        code: err.code,
        latestItem: err.latestItem,
      });
      return;
    }
    next(err);
  }
});

router.delete('/items/:itemId', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(deleteImportItemForUser(user, req.params.itemId));
  } catch (err) {
    next(err);
  }
});

router.post('/items/:itemId/split', (req, res, next) => {
  try {
    const user = getReqUser(req);
    const marker = typeof req.body?.marker === 'string' ? req.body.marker : undefined;
    res.json({ items: splitImportItemForUser(user, req.params.itemId, marker) });
  } catch (err) {
    next(err);
  }
});

router.post('/items/merge', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json({ item: mergeImportItemsForUser(user, String(req.body?.primaryId || ''), String(req.body?.secondaryId || '')) });
  } catch (err) {
    next(err);
  }
});

router.post('/items/:itemId/ai-complete', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json({ item: await runAiCompleteOnItemForUser(user, req.params.itemId) });
  } catch (err) {
    next(err);
  }
});

router.post('/items/:itemId/dual-verify', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json({ item: await runDualVerifyOnItemForUser(user, req.params.itemId) });
  } catch (err) {
    next(err);
  }
});

router.post('/items/:itemId/resplit-options', (req, res, next) => {
  try {
    const user = getReqUser(req);
    res.json(resplitChoiceOptionsForItemForUser(user, req.params.itemId));
  } catch (err) {
    next(err);
  }
});

router.post('/items/:itemId/crop-media', async (req, res, next) => {
  try {
    const user = getReqUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const sourceMaterialMediaId = String(body.sourceMaterialMediaId || '').trim();
    const bbox = body.bbox;
    if (
      !sourceMaterialMediaId ||
      !Array.isArray(bbox) ||
      bbox.length !== 4 ||
      !bbox.every((n) => typeof n === 'number' && Number.isFinite(n))
    ) {
      res.status(400).json({ error: '请提供有效的 sourceMaterialMediaId 与四元归一化裁剪坐标 bbox [x,y,w,h]' });
      return;
    }
    const result = await cropAndAttachImportItemMediaForUser(user, req.params.itemId, {
      sourceMaterialMediaId,
      bbox: bbox as [number, number, number, number],
      role: typeof body.role === 'string' ? (body.role as any) : undefined,
      optionKey: typeof body.optionKey === 'string' ? body.optionKey : undefined,
      subQuestionId: typeof body.subQuestionId === 'string' ? body.subQuestionId : undefined,
      displayPosition: typeof body.displayPosition === 'string' ? (body.displayPosition as any) : undefined,
      caption: typeof body.caption === 'string' ? body.caption : undefined,
      pageNumber: typeof body.pageNumber === 'number' ? body.pageNumber : undefined,
      replaceMediaRefId: typeof body.replaceMediaRefId === 'string' ? body.replaceMediaRefId : undefined,
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
