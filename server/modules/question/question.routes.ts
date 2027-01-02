import { Router } from 'express';
import { getReqUserId, requireAdmin } from '../../shared/authContext.ts';
import { requireAuthUser } from '../../services/permissions.ts';
import { generateOnDemandGradeExplanation, gradeDrillQuestion, manualGradeQuestion } from './grading.service.ts';
import {
  applyGradeAppealRevisionForUser,
  listGradeAppealsForUser,
  runBlindGradeAppealForUser,
} from './gradeAppeal.service.ts';
import {
  getDrillHistoryForUser,
  getDrillSessionStateForUser,
  resetDrillRoundForUser,
  saveDrillSessionStateForUser,
} from './drillProgress.service.ts';
import {
  getOrGenerateSkimHintForUser,
  getSkimStateForUser,
  recordSkimInteractionForUser,
  resetSkimRoundForUser,
  saveSkimMetaForUser,
} from './skimDrill.service.ts';
import {
  createManualQuestionForUser,
  crossCheckQuestion,
  deleteQuestionForUser,
  generateQuestionDiagram,
  generateTargetedQuestions,
  generateVariantQuestion,
  getAdminQuestionFeedbacks,
  getQuestionBankForUser,
  listQuestionsForUser,
  lookupExternalTiku,
  reportQuestionFeedback,
  requestShareQuestionForUser,
  resolveAdminQuestionFeedback,
  reviewShareQuestionByAdmin,
  setAdminQuestionQualityStatus,
  updateQuestionByAdmin,
  verifyQuestionByAdmin,
} from './question.service.ts';
import type { QuestionBankCategory } from './question.types.ts';

const router = Router();

router.get('/bank', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const q = req.query as Record<string, string | undefined>;
    res.json(
      getQuestionBankForUser(user, {
        category: (q.category as QuestionBankCategory) || 'all',
        courseId: q.courseId,
        chapterId: q.chapterId,
        kpId: q.kpId,
        source: q.source,
        model: q.model,
        difficulty: q.difficulty,
        verifiedStatus: q.verifiedStatus,
        qualityStatus: q.qualityStatus,
        dateFrom: q.dateFrom,
        dateTo: q.dateTo,
        keyword: q.keyword,
        limit: q.limit ? Number(q.limit) : undefined,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.post('/:id/share-request', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(requestShareQuestionForUser(user, req.params.id));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/share-review', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    const { decision, note = '' } = (req.body || {}) as { decision?: 'approve' | 'reject'; note?: string };
    if (decision !== 'approve' && decision !== 'reject') {
      res.status(400).json({ error: 'decision 必须为 approve 或 reject' });
      return;
    }
    res.json(reviewShareQuestionByAdmin(admin, req.params.id, decision, note));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/feedback', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const { issueType, description = '', suggestedAnswer = '' } = (req.body || {}) as {
      issueType?: string;
      description?: string;
      suggestedAnswer?: string;
    };
    res.status(201).json(reportQuestionFeedback(user, req.params.id, { issueType, description, suggestedAnswer }));
  } catch (err) {
    next(err);
  }
});

router.get('/admin/feedbacks', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    const { status, courseId } = req.query as Record<string, string | undefined>;
    res.json(getAdminQuestionFeedbacks(admin, { status, courseId }));
  } catch (err) {
    next(err);
  }
});

router.post('/admin/feedbacks/:feedbackId/resolve', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    const { action, answer, explanation, adminNote } = (req.body || {}) as {
      action?: 'correct' | 'verify' | 'disable' | 'dismiss';
      answer?: string;
      explanation?: string;
      adminNote?: string;
    };
    if (!action || !['correct', 'verify', 'disable', 'dismiss'].includes(action)) {
      res.status(400).json({ error: '无效的处理动作 action' });
      return;
    }
    res.json(resolveAdminQuestionFeedback(admin, req.params.feedbackId, { action, answer, explanation, adminNote }));
  } catch (err) {
    next(err);
  }
});

router.patch('/:id/quality-status', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    const { qualityStatus, answer, explanation, verifyNote } = (req.body || {}) as {
      qualityStatus?: 'unverified' | 'ai_reviewed' | 'human_verified' | 'disputed' | 'corrected' | 'disabled';
      answer?: string;
      explanation?: string;
      verifyNote?: string;
    };
    if (!qualityStatus) {
      res.status(400).json({ error: '请指定 qualityStatus' });
      return;
    }
    res.json(setAdminQuestionQualityStatus(admin, req.params.id, { qualityStatus, answer, explanation, verifyNote }));
  } catch (err) {
    next(err);
  }
});

router.get('/course/:courseId', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const { type, chapterId, difficulty, kpId, specialtyTag, includeOutOfScope, includeUnverified } = req.query as Record<
      string,
      string | undefined
    >;
    const list = listQuestionsForUser(
      {
        courseId: req.params.courseId,
        userId: user.id,
        type,
        chapterId,
        difficulty,
        kpId,
        specialtyTag,
        includeOutOfScope: includeOutOfScope === '1',
        includeUnverified: includeUnverified === '0' ? false : true,
      },
      user
    );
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

// === Skim-Drill (看刷模式) Independent Progress & Progressive Hints ===
router.get('/course/:courseId/skim-state', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(getSkimStateForUser(user, req.params.courseId));
  } catch (err) {
    next(err);
  }
});

router.put('/course/:courseId/skim-state/record', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    res.json(
      recordSkimInteractionForUser(user, req.params.courseId, {
        questionId: typeof body.questionId === 'string' ? body.questionId : undefined,
        viewed: typeof body.viewed === 'boolean' ? body.viewed : undefined,
        hintLevel: typeof body.hintLevel === 'number' ? body.hintLevel : undefined,
        answerRevealed: typeof body.answerRevealed === 'boolean' ? body.answerRevealed : undefined,
        hasIdea: typeof body.hasIdea === 'boolean' ? body.hasIdea : undefined,
        isImportant: typeof body.isImportant === 'boolean' ? body.isImportant : undefined,
        incrementViewCount: typeof body.incrementViewCount === 'boolean' ? body.incrementViewCount : undefined,
        thinkingDeltaSeconds: typeof body.thinkingDeltaSeconds === 'number' ? body.thinkingDeltaSeconds : undefined,
        currentQuestionId:
          typeof body.currentQuestionId === 'string' || body.currentQuestionId === null
            ? body.currentQuestionId
            : undefined,
        filterMode: typeof body.filterMode === 'string' ? body.filterMode : undefined,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.put('/course/:courseId/skim-state/meta', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    res.json(
      saveSkimMetaForUser(user, req.params.courseId, {
        currentQuestionId:
          typeof body.currentQuestionId === 'string' || body.currentQuestionId === null
            ? body.currentQuestionId
            : undefined,
        filterMode: typeof body.filterMode === 'string' ? body.filterMode : undefined,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.post('/course/:courseId/skim-state/reset', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    res.json(
      resetSkimRoundForUser(user, req.params.courseId, {
        filterMode: typeof body.filterMode === 'string' ? body.filterMode : undefined,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.post('/:id/skim-hint', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    res.json(await getOrGenerateSkimHintForUser(user, req.params.id, body.level));
  } catch (err) {
    next(err);
  }
});

router.post('/course/:courseId', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const created = createManualQuestionForUser(user, req.params.courseId, (req.body || {}) as Record<string, unknown>);
    res.status(201).json(created);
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

router.post('/grade-appeals/:appealId/apply', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(applyGradeAppealRevisionForUser(user, req.params.appealId));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/explain-grade', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    res.json(
      await generateOnDemandGradeExplanation(user, {
        questionId: req.params.id,
        examItemId: typeof body.examItemId === 'string' ? body.examItemId : undefined,
        userAnswer: typeof body.userAnswer === 'string' ? body.userAnswer : undefined,
        earnedScore: typeof body.earnedScore === 'number' ? body.earnedScore : undefined,
        maxScore: typeof body.maxScore === 'number' ? body.maxScore : undefined,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.post('/:id/grade-appeal', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const appealType =
      body.appealType === 'verify_reference_answer' ? 'verify_reference_answer' : 'review_my_score';
    res.json(
      await runBlindGradeAppealForUser(user, {
        questionId: req.params.id,
        examId: typeof body.examId === 'string' ? body.examId : null,
        examItemId: typeof body.examItemId === 'string' ? body.examItemId : null,
        appealType,
        force: body.force === true,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.get('/:id/grade-appeals', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const examItemId = typeof req.query.examItemId === 'string' ? req.query.examItemId : undefined;
    res.json({ appeals: listGradeAppealsForUser(user.id, { questionId: req.params.id, examItemId }) });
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
