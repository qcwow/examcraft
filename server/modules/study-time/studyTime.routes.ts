import { Router } from 'express';
import { getReqUserId } from '../../shared/authContext.ts';
import { recordStudyTimePing } from './studyTime.service.ts';

const router = Router();

router.post('/study-time/ping', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { courseId = '', seconds = 60 } = (req.body || {}) as { courseId?: string; seconds?: number };
    res.json(recordStudyTimePing(userId, courseId, seconds));
  } catch (err) {
    next(err);
  }
});

export default router;
