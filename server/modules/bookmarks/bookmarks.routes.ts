import { Router } from 'express';
import { getReqUserId } from '../../shared/authContext.ts';
import { listBookmarksForUser, upsertBookmarkForUser } from './bookmarks.service.ts';

const router = Router();

router.get('/bookmarks/course/:courseId', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { targetType } = req.query as { targetType?: string };
    res.json(listBookmarksForUser(userId, req.params.courseId, targetType));
  } catch (err) {
    next(err);
  }
});

router.put('/bookmarks', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    res.json(upsertBookmarkForUser(userId, (req.body || {}) as Record<string, unknown>));
  } catch (err) {
    next(err);
  }
});

export default router;
