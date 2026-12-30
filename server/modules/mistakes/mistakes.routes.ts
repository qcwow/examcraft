import { Router } from 'express';
import { getReqUserId } from '../../shared/authContext.ts';
import { listMistakesForUser, updateMistakeForUser } from './mistakes.service.ts';

const router = Router();

router.get('/mistakes/course/:courseId', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { status = 'active_or_reviewing', category = 'all', dueOnly = '0' } = req.query as Record<
      string,
      string | undefined
    >;
    res.json(listMistakesForUser(userId, req.params.courseId, { status, category, dueOnly: dueOnly === '1' }));
  } catch (err) {
    next(err);
  }
});

router.patch('/mistakes/:mistakeId', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    res.json(updateMistakeForUser(userId, req.params.mistakeId, (req.body || {}) as Record<string, unknown>));
  } catch (err) {
    next(err);
  }
});

export default router;
