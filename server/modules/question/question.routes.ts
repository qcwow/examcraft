import { Router } from 'express';
import { getReqUserId, requireAdmin } from '../../shared/authContext.ts';
import { requireAuthUser } from '../../services/permissions.ts';
import { gradeDrillQuestion, manualGradeQuestion } from './grading.service.ts';
import {
  getDrillHistoryForUser,
  getDrillSessionStateForUser,
  resetDrillRoundForUser,
  saveDrillSessionStateForUser,
} from './drillProgress.service.ts';
import {
  crossCheckQuestion,
  deleteQuestionForUser,
  generateQuestionDiagram,
  generateTargetedQuestions,
  generateVariantQuestion,
  listQuestionsForUser,
  lookupExternalTiku,
  updateQuestionByAdmin,
  verifyQuestionByAdmin,
} from './question.service.ts';

const router = Router();

router.get('/course/:courseId', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { type, chapterId, difficulty, kpId, specialtyTag, includeOutOfScope } = req.query as Record<
      string,
      string | undefined
    >;
    const list = listQuestionsForUser({
      courseId: req.params.courseId,
      userId,
      type,
      chapterId,
      difficulty,
      kpId,
      specialtyTag,
      includeOutOfScope: includeOutOfScope === '1',
    });
    res.json(list);
  } catch (err) {
    next(err);
  }
});

router.get('/course/:courseId/drill-state', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(getDrillSessionStateForUser(user, req.params.courseId));
  } catch (err) {
    next(err);
  }
});

router.put('/course/:courseId/drill-state', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const result = saveDrillSessionStateForUser(user, req.params.courseId, {
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      roundNo: typeof body.roundNo === 'number' ? body.roundNo : undefined,
      version: typeof body.version === 'number' ? body.version : undefined,
      filters: body.filters as Record<string, unknown> | undefined,
      questionIds: Array.isArray(body.questionIds) ? (body.questionIds as string[]) : undefined,
      currentQuestionId:
        body.currentQuestionId === null
          ? null
          : typeof body.currentQuestionId === 'string'
            ? body.currentQuestionId
            : undefined,
      navPage: typeof body.navPage === 'number' ? body.navPage : undefined,
      drafts:
        body.drafts && typeof body.drafts === 'object'
          ? (body.drafts as Record<string, Record<string, string>>)
          : undefined,
    });
    if (result.conflict) {
      res.status(result.statusCode).json(result.payload);
      return;
    }
    res.json(result.payload);
  } catch (err) {
    next(err);
  }
});

router.post('/course/:courseId/drill-state/reset', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    res.json(
      resetDrillRoundForUser(user, req.params.courseId, {
        confirmReset: body.confirmReset,
        keepFilters: body.keepFilters as Record<string, unknown> | undefined,
        filterSummaryLabel: typeof body.filterSummaryLabel === 'string' ? body.filterSummaryLabel : undefined,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.get('/course/:courseId/drill-history', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(getDrillHistoryForUser(user, req.params.courseId));
  } catch (err) {
    next(err);
  }
});

router.post('/course/:courseId/generate', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const questions = await generateTargetedQuestions(user, {
      courseId: req.params.courseId,
      ...(req.body as Record<string, unknown>),
    });
    res.status(201).json({ questions });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/diagram', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const code = await generateQuestionDiagram(user, req.params.id);
    res.json({ code });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/grade', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = req.body as Record<string, unknown>;
    const result = await gradeDrillQuestion(user, {
      questionId: req.params.id,
      userAnswer: typeof body.userAnswer === 'string' ? body.userAnswer : '',
      maxScore: typeof body.maxScore === 'number' ? body.maxScore : Number(body.maxScore) || 10,
      userImageData: typeof body.userImageData === 'string' ? body.userImageData : '',
      userDiagramCode: typeof body.userDiagramCode === 'string' ? body.userDiagramCode : '',
      subAnswers: body.subAnswers && typeof body.subAnswers === 'object' ? (body.subAnswers as Record<string, string>) : undefined,
      sourceMode: typeof body.sourceMode === 'string' ? body.sourceMode : 'type_drill',
      examItemId: typeof body.examItemId === 'string' ? body.examItemId : undefined,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/manual-grade', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const { examItemId, earnedScore, maxScore = 10, comment = '人工自评' } = req.body as {
      examItemId?: string;
      earnedScore?: number;
      maxScore?: number;
      comment?: string;
    };
    const outcome = manualGradeQuestion(user, {
      questionId: req.params.id,
      examItemId,
      earnedScore,
      maxScore,
      comment,
    });
    res.json({ ok: true, ...outcome });
  } catch (err) {
    next(err);
  }
});

router.patch('/:id', requireAdmin, (req, res, next) => {
  try {
    const updated = updateQuestionByAdmin(req.params.id, req.body as Record<string, unknown>);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/variant', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const variant = await generateVariantQuestion(user, req.params.id);
    res.status(201).json(variant);
  } catch (err) {
    next(err);
  }
});

router.put('/:id/verify', requireAdmin, async (req, res, next) => {
  try {
    const updated = await verifyQuestionByAdmin(req.params.id, req.body as Record<string, unknown>);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/cross-check', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const result = await crossCheckQuestion(user, req.params.id);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/external-lookup', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const result = await lookupExternalTiku(user, req.params.id);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    deleteQuestionForUser(user, req.params.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

export default router;
