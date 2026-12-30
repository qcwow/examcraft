import { Router } from 'express';
import { DEFAULT_BLUEPRINT, type ExamBlueprint } from '../../db.ts';
import { buildCourseContext } from '../../services/courseContext.ts';
import { HttpError, requireAuthUser } from '../../services/permissions.ts';
import { getReqUserId } from '../../shared/authContext.ts';
import {
  createMockExamForUser,
  createWeaknessExamForUser,
  deleteExamForUser,
  exportExamMarkdownForUser,
  getExamDetailForUser,
  getExamPublishPreflightForUser,
  listCourseExamsForUser,
  listCourseExamTemplatesForUser,
  manualGradeExamItemForUser,
  pauseExamForUser,
  publishExamAsTemplateForUser,
  regradeExamPendingItemsForUser,
  resumeExamForUser,
  runMockPreflightForUser,
  saveExamDraftForUser,
  startExamFromTemplateForUser,
  submitExamForUser,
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
    res.json(listCourseExamTemplatesForUser(user, req.params.courseId));
  } catch (err) {
    next(err);
  }
});

router.post('/templates/:templateId/start', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const { timingMode } = (req.body || {}) as { timingMode?: 'timed' | 'untimed' };
    res.status(201).json(startExamFromTemplateForUser(user, req.params.templateId, { timingMode }));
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

router.post('/:id/submit', async (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { items, draftVersion } = (req.body || {}) as {
      items?: Array<{ id: string; userAnswer?: string; flagged?: boolean; userImageData?: string; userDiagramCode?: string }>;
      draftVersion?: number;
    };
    res.json(
      await submitExamForUser(userId, req.params.id, items, {
        draftVersion: typeof draftVersion === 'number' ? draftVersion : undefined,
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
