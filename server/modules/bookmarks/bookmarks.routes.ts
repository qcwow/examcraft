import { Router } from 'express';
import { getReqUserId } from '../../shared/authContext.ts';
import {
  getBookmarkForUser,
  listBookmarksForUser,
  listPersonalNotesHubForUser,
  upsertBookmarkForUser,
  type BookmarkTargetType,
} from './bookmarks.service.ts';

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

router.get('/bookmarks/item', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const targetType = String(req.query.targetType || 'question') as BookmarkTargetType;
    const targetId = String(req.query.targetId || '');
    const item = getBookmarkForUser(userId, targetType, targetId);
    res.json({ item });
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

router.get('/notes', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const q = req.query as Record<string, string | undefined>;
    res.json(
      listPersonalNotesHubForUser(userId, {
        courseId: q.courseId,
        chapterId: q.chapterId,
        kpId: q.kpId,
        targetType: (q.targetType as 'all' | BookmarkTargetType) || 'all',
        bookmarkedOnly: q.bookmarkedOnly === '1' || q.bookmarkedOnly === 'true',
        hasNoteOnly: q.hasNoteOnly === '1' || q.hasNoteOnly === 'true',
        keyword: q.keyword,
      })
    );
  } catch (err) {
    next(err);
  }
});

export default router;
