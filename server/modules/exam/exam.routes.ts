import { Router } from 'express';
import { DEFAULT_BLUEPRINT, type ExamBlueprint } from '../../db.ts';
import { buildCourseContext } from '../../services/courseContext.ts';
import { HttpError, requireAuthUser } from '../../services/permissions.ts';
import { getReqUserId, requireAdmin } from '../../shared/authContext.ts';
import {
  applyGradeAppealRevisionForUser,
  listGradeAppealsForUser,
  runBlindGradeAppealForUser,
} from '../question/index.ts';
import {
  buildTemplateFromPublishedImportJobByAdmin,
  getPastPaperViewForUser,
  resolveOriginalFileDownloadForUser,
  restoreHistoricalPaperTemplateByAdmin,
  scanHistoricalPastPapersForCourse,
  updatePastPaperTemplateByAdmin,
} from './pastPaper.service.ts';
import { listPastPapersPaginatedForUser } from './pastPaperList.service.ts';
import {
  applyLegacyReviewStatusMigrationForAdmin,
  confirmNormalSkipByAdmin,
  createAndInsertMissingPaperQuestionByAdmin,
  getPastPaperReviewWorkbenchForAdmin,
  insertOrReplacePaperSlotQuestionByAdmin,
  patchPaperSlotByAdmin,
  previewLegacyReviewStatusMigrationForAdmin,
  resolvePastPaperFeedbackByAdmin,
  rollbackLegacyReviewStatusMigrationForAdmin,
  searchPublicQuestionsForPaper,
  submitPastPaperFeedbackForUser,
  updatePaperEditionAndMetaByAdmin,
  updatePastPaperReviewStatusByAdmin,
} from './pastPaperReview.service.ts';
import {
  applyAiReviewFindingsByAdmin,
  estimatePastPaperAiReviewForAdmin,
  extractMissingQuestionFromRegionByAdmin,
  getPastPaperAiReviewJobByAdmin,
  pausePastPaperAiReviewJobByAdmin,
  startOrResumePastPaperAiReviewByAdmin,
} from './pastPaperAiReview.service.ts';
import {
  createMockExamForUser,
  createWeaknessExamForUser,
  deleteExamForUser,
  exportExamMarkdownForUser,
  getExamDetailForUser,
  getExamGradingStatusForUser,
  getExamPublishPreflightForUser,
  listCourseExamsForUser,
  listCourseExamTemplatesForUser,
  manualGradeExamItemForUser,
  pauseExamForUser,
  publishExamAsTemplateForUser,
  regradeExamPendingItemsForUser,
  resumeExamForUser,
  retryExamSummaryForUser,
  runMockPreflightForUser,
  saveExamDraftForUser,
  startExamFromTemplateForUser,
  submitExamForUser,
  subscribeExamGradingStreamForUser,
  updateExamTemplateStatusByManager,
} from './exam.service.ts';

const router = Router();

router.get('/course/:courseId', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    res.json(listCourseExamsForUser(userId, req.params.courseId));
  } catch (err) {
    next(err);
  }
});

router.post('/course/:courseId/preflight', (req, res, next) => {
  try {
    const courseId = req.params.courseId;
    const user = requireAuthUser(req);
    const { customBlueprint } = (req.body || {}) as { customBlueprint?: ExamBlueprint };
    const ctx = buildCourseContext(courseId, { user, maxTextbookChars: 1000 });
    const bp: ExamBlueprint = customBlueprint?.sections?.length ? customBlueprint : ctx.blueprint || DEFAULT_BLUEPRINT;
    res.json(runMockPreflightForUser(courseId, user.id, bp));
  } catch (err) {
    next(err);
  }
});

router.get('/course/:courseId/templates', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const includeItems = req.query.lite !== '1';
    const kindParam = String(req.query.kind || 'all');
    const kind = kindParam === 'mock_only' || kindParam === 'past_only' ? kindParam : 'all';
    res.json(listCourseExamTemplatesForUser(user, req.params.courseId, { includeQuestionItems: includeItems, kind }));
  } catch (err) {
    next(err);
  }
});

router.get('/course/:courseId/past-papers', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const q = req.query || {};
    res.json(
      listPastPapersPaginatedForUser(user, req.params.courseId, {
        page: q.page ? Number(q.page) : 1,
        pageSize: q.pageSize ? Number(q.pageSize) : 16,
        sourceCategory: typeof q.sourceCategory === 'string' ? q.sourceCategory : undefined,
        year: typeof q.year === 'string' ? q.year : undefined,
        semester: typeof q.semester === 'string' ? q.semester : undefined,
        variant: typeof q.variant === 'string' ? q.variant : undefined,
        status: typeof q.status === 'string' ? q.status : undefined,
        reviewStatus: typeof q.reviewStatus === 'string' ? q.reviewStatus : undefined,
        edition: typeof q.edition === 'string' ? q.edition : undefined,
        keyword: typeof q.keyword === 'string' ? q.keyword : undefined,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.get('/course/:courseId/past-papers/legacy-review-migration', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(previewLegacyReviewStatusMigrationForAdmin(admin, req.params.courseId));
  } catch (err) {
    next(err);
  }
});

router.post('/course/:courseId/past-papers/legacy-review-migration/apply', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(applyLegacyReviewStatusMigrationForAdmin(admin, req.params.courseId));
  } catch (err) {
    next(err);
  }
});

router.post('/course/:courseId/past-papers/legacy-review-migration/rollback', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    const batchId = String((req.body as Record<string, unknown>)?.batchId || '').trim();
    if (!batchId) {
      res.status(400).json({ error: '缺少回滚批次号 batchId' });
      return;
    }
    res.json(rollbackLegacyReviewStatusMigrationForAdmin(admin, req.params.courseId, batchId));
  } catch (err) {
    next(err);
  }
});

// ===== SUPER-ADMIN PAST PAPER REVIEW WORKBENCH & MISSING QUESTION LOOP =====

router.get('/templates/:templateId/review', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(getPastPaperReviewWorkbenchForAdmin(admin, req.params.templateId));
  } catch (err) {
    next(err);
  }
});

router.get('/templates/:templateId/review/search-bank', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json({
      items: searchPublicQuestionsForPaper(admin, req.params.templateId, {
        query: typeof req.query.q === 'string' ? req.query.q : '',
        type: typeof req.query.type === 'string' ? req.query.type : 'all',
        limit: req.query.limit ? Number(req.query.limit) : 20,
      }),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/templates/:templateId/review/slots/link', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(insertOrReplacePaperSlotQuestionByAdmin(admin, req.params.templateId, (req.body || {}) as any));
  } catch (err) {
    next(err);
  }
});

router.post('/templates/:templateId/review/slots/create', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.status(201).json(createAndInsertMissingPaperQuestionByAdmin(admin, req.params.templateId, (req.body || {}) as any));
  } catch (err) {
    next(err);
  }
});

router.patch('/templates/:templateId/review/slots', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(patchPaperSlotByAdmin(admin, req.params.templateId, (req.body || {}) as any));
  } catch (err) {
    next(err);
  }
});

router.post('/templates/:templateId/review/skips', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(confirmNormalSkipByAdmin(admin, req.params.templateId, (req.body || {}) as any));
  } catch (err) {
    next(err);
  }
});

router.patch('/templates/:templateId/review/edition', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(updatePaperEditionAndMetaByAdmin(admin, req.params.templateId, (req.body || {}) as any));
  } catch (err) {
    next(err);
  }
});

router.patch('/templates/:templateId/review/status', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(updatePastPaperReviewStatusByAdmin(admin, req.params.templateId, (req.body || {}) as any));
  } catch (err) {
    next(err);
  }
});

router.post('/templates/:templateId/review/extract-region', requireAdmin, async (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(await extractMissingQuestionFromRegionByAdmin(admin, req.params.templateId, (req.body || {}) as any));
  } catch (err) {
    next(err);
  }
});

router.get('/templates/:templateId/ai-review/estimate', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(estimatePastPaperAiReviewForAdmin(admin, req.params.templateId));
  } catch (err) {
    next(err);
  }
});

router.post('/templates/:templateId/ai-review/start', requireAdmin, async (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    const body = (req.body || {}) as { resumeJobId?: string };
    res.json(await startOrResumePastPaperAiReviewByAdmin(admin, req.params.templateId, { resumeJobId: body.resumeJobId }));
  } catch (err) {
    next(err);
  }
});

router.post('/ai-review/:jobId/pause', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(pausePastPaperAiReviewJobByAdmin(admin, req.params.jobId));
  } catch (err) {
    next(err);
  }
});

router.get('/ai-review/:jobId', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(getPastPaperAiReviewJobByAdmin(admin, req.params.jobId));
  } catch (err) {
    next(err);
  }
});

router.post('/ai-review/:jobId/apply', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    const body = (req.body || {}) as { findingIds?: string[]; minConfidence?: number };
    res.json(applyAiReviewFindingsByAdmin(admin, req.params.jobId, body));
  } catch (err) {
    next(err);
  }
});

// ===== STUDENT FEEDBACK ON PAST PAPERS =====

router.post('/templates/:templateId/feedback', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.status(201).json(submitPastPaperFeedbackForUser(user, req.params.templateId, (req.body || {}) as any));
  } catch (err) {
    next(err);
  }
});

router.patch('/feedback/:feedbackId', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(resolvePastPaperFeedbackByAdmin(admin, req.params.feedbackId, (req.body || {}) as any));
  } catch (err) {
    next(err);
  }
});

router.get('/course/:courseId/past-papers/candidates', requireAdmin, (req, res, next) => {
  try {
    res.json({ candidates: scanHistoricalPastPapersForCourse(req.params.courseId) });
  } catch (err) {
    next(err);
  }
});

router.post('/course/:courseId/past-papers/restore', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const created = restoreHistoricalPaperTemplateByAdmin(admin, {
      courseId: req.params.courseId,
      title: String(body.title || ''),
      paperSourceCategory:
        body.paperSourceCategory === 'past_exam' ||
        body.paperSourceCategory === 'textbook_paper' ||
        body.paperSourceCategory === 'teacher_paper' ||
        body.paperSourceCategory === 'practice_set'
          ? body.paperSourceCategory
          : undefined,
      examYear: String(body.examYear || ''),
      semester: String(body.semester || ''),
      schoolName: String(body.schoolName || ''),
      paperVariant: body.paperVariant === 'A' || body.paperVariant === 'B' ? body.paperVariant : '',
      sourceMaterialId: body.sourceMaterialId ? String(body.sourceMaterialId) : null,
      importJobId: body.importJobId ? String(body.importJobId) : null,
      originalTotalScore: typeof body.originalTotalScore === 'number' ? body.originalTotalScore : null,
      originalDurationMinutes: typeof body.originalDurationMinutes === 'number' ? body.originalDurationMinutes : null,
      expectedQuestionCount: typeof body.expectedQuestionCount === 'number' ? body.expectedQuestionCount : null,
      originalFileContainsAnswers: Boolean(body.originalFileContainsAnswers),
      completenessStatus: typeof body.completenessStatus === 'string' ? (body.completenessStatus as any) : undefined,
      items: Array.isArray(body.items) ? (body.items as any) : [],
    });
    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
});

router.post('/past-papers/from-import-job/:jobId', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.status(201).json(buildTemplateFromPublishedImportJobByAdmin(admin, req.params.jobId));
  } catch (err) {
    next(err);
  }
});

router.get('/templates/:templateId/paper-view', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(getPastPaperViewForUser(user, req.params.templateId));
  } catch (err) {
    next(err);
  }
});

router.get('/templates/:templateId/original-file', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const resolved = resolveOriginalFileDownloadForUser(user, req.params.templateId);
    res.setHeader('Content-Type', resolved.mimeType);
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(resolved.fileName)}`);
    res.sendFile(resolved.filePath);
  } catch (err) {
    next(err);
  }
});

router.put('/templates/:templateId/past-paper', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    res.json(updatePastPaperTemplateByAdmin(admin, req.params.templateId, (req.body || {}) as Record<string, unknown>));
  } catch (err) {
    next(err);
  }
});

router.post('/templates/:templateId/start', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const { timingMode, allowPartial } = (req.body || {}) as {
      timingMode?: 'timed' | 'untimed';
      allowPartial?: boolean;
    };
    res
      .status(201)
      .json(startExamFromTemplateForUser(user, req.params.templateId, { timingMode, allowPartial: Boolean(allowPartial) }));
  } catch (err) {
    next(err);
  }
});

router.patch('/templates/:templateId', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const { verifiedStatus } = (req.body || {}) as {
      verifiedStatus?: 'unverified' | 'ai_reviewed' | 'human_verified' | 'disputed' | 'disabled';
    };
    if (!verifiedStatus || !['unverified', 'ai_reviewed', 'human_verified', 'disputed', 'disabled'].includes(verifiedStatus)) {
      res.status(400).json({ error: '无效的试卷核验状态' });
      return;
    }
    res.json(updateExamTemplateStatusByManager(user, req.params.templateId, verifiedStatus));
  } catch (err) {
    next(err);
  }
});

router.get('/:id/publish-preflight', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(getExamPublishPreflightForUser(user, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/publish-template', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const { title, description, difficultyLabel, privateQuestionAction, authorizePrivateShare } = (req.body || {}) as {
      title?: string;
      description?: string;
      difficultyLabel?: string;
      privateQuestionAction?: 'reject' | 'replace_with_public' | 'submit_for_review';
      authorizePrivateShare?: unknown;
    };
    const result = publishExamAsTemplateForUser(user, req.params.id, {
      title,
      description,
      difficultyLabel,
      privateQuestionAction,
      authorizePrivateShare,
    });
    res.status(result.published ? 201 : 202).json(result);
  } catch (err) {
    if (err instanceof HttpError && (err as HttpError & { preflight?: unknown }).preflight) {
      res.status(err.statusCode).json({
        error: err.message,
        code: err.code,
        preflight: (err as HttpError & { preflight?: unknown }).preflight,
      });
      return;
    }
    next(err);
  }
});

router.get('/:id', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    res.json(getExamDetailForUser(userId, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.post('/course/:courseId/generate-mock', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const created = await createMockExamForUser(user, {
      courseId: req.params.courseId,
      ...(req.body as Record<string, unknown>),
    });
    res.status(201).json(created);
  } catch (err) {
    if (err instanceof HttpError && (err as HttpError & { preflight?: unknown }).preflight) {
      res.status(err.statusCode).json({
        error: err.message,
        code: err.code,
        preflight: (err as HttpError & { preflight?: unknown }).preflight,
      });
      return;
    }
    next(err);
  }
});

router.post('/course/:courseId/weakness-exam', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const created = createWeaknessExamForUser(userId, req.params.courseId, (req.body || {}) as Record<string, unknown>);
    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/pause', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    res.json(pauseExamForUser(userId, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/resume', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    res.json(resumeExamForUser(userId, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.put('/:id/progress', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const result = saveExamDraftForUser(userId, req.params.id, (req.body || {}) as Record<string, unknown>);
    if (result.conflict) {
      res.status(result.statusCode).json(result.payload);
      return;
    }
    res.json(result.payload);
  } catch (err) {
    next(err);
  }
});

router.get('/:id/grading-status', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    res.json(getExamGradingStatusForUser(userId, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.get('/:id/grading-stream', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const examId = req.params.id;
    const { initial, unsubscribe } = subscribeExamGradingStreamForUser(userId, examId, (snapshot) => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
      if (
        (snapshot.status === 'graded' || snapshot.status === 'partially_graded') &&
        snapshot.summaryStatus !== 'generating'
      ) {
        cleanup();
        res.end();
      }
    });

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    const pingTimer = setInterval(() => {
      if (!closed && !res.writableEnded) {
        res.write(': ping\n\n');
      }
    }, 15_000);
    pingTimer.unref?.();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      unsubscribe();
    };

    req.on('close', cleanup);
    res.on('close', cleanup);

    res.write(`data: ${JSON.stringify(initial)}\n\n`);
    if (
      (initial.status === 'graded' || initial.status === 'partially_graded') &&
      initial.summaryStatus !== 'generating'
    ) {
      cleanup();
      res.end();
    }
  } catch (err) {
    next(err);
  }
});

router.post('/:id/retry-summary', async (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    res.json(await retryExamSummaryForUser(userId, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/submit', async (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { items, draftVersion, async: asyncFlag, waitForGrading } = (req.body || {}) as {
      items?: Array<{ id: string; userAnswer?: string; flagged?: boolean; userImageData?: string; userDiagramCode?: string }>;
      draftVersion?: number;
      async?: boolean;
      waitForGrading?: boolean;
    };
    const useAsync = waitForGrading === true ? false : asyncFlag !== false;
    res.json(
      await submitExamForUser(userId, req.params.id, items, {
        draftVersion: typeof draftVersion === 'number' ? draftVersion : undefined,
        async: useAsync,
      })
    );
  } catch (err) {
    if (err instanceof HttpError && (err as HttpError & { conflictPayload?: Record<string, unknown> }).conflictPayload) {
      res.status(err.statusCode).json((err as HttpError & { conflictPayload?: Record<string, unknown> }).conflictPayload);
      return;
    }
    next(err);
  }
});

router.post('/:id/regrade', async (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { itemId } = (req.body || {}) as { itemId?: string };
    res.json(await regradeExamPendingItemsForUser(userId, req.params.id, itemId));
  } catch (err) {
    next(err);
  }
});

router.put('/:id/items/:itemId/manual-grade', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { earnedScore, comment = '' } = req.body as { earnedScore?: number; comment?: string };
    res.json(manualGradeExamItemForUser(userId, req.params.id, req.params.itemId, earnedScore, comment));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/items/:itemId/appeal', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const detail = getExamDetailForUser(user.id, req.params.id);
    const item = detail.items.find((it) => String(it.id) === req.params.itemId);
    if (!item) {
      res.status(404).json({ error: '试卷题目不存在' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const appealType =
      body.appealType === 'verify_reference_answer' ? 'verify_reference_answer' : 'review_my_score';
    res.json(
      await runBlindGradeAppealForUser(user, {
        questionId: String(item.questionId),
        examId: req.params.id,
        examItemId: req.params.itemId,
        appealType,
        force: body.force === true,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.get('/:id/items/:itemId/appeals', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json({ appeals: listGradeAppealsForUser(user.id, { examId: req.params.id, examItemId: req.params.itemId }) });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/items/:itemId/appeal/apply', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const { appealId } = (req.body || {}) as { appealId?: string };
    if (!appealId) {
      res.status(400).json({ error: '请提供 appealId' });
      return;
    }
    res.json(applyGradeAppealRevisionForUser(user, appealId));
  } catch (err) {
    next(err);
  }
});

router.get('/:id/export', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const includeAnswers = req.query.answers === '1';
    const md = exportExamMarkdownForUser(userId, req.params.id, includeAnswers);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.send(md);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    deleteExamForUser(userId, req.params.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

export default router;
