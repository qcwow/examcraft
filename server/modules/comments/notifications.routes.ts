import { Router } from 'express';
import { requireAuthUser } from '../../services/permissions.ts';
import {
  getUnreadNotificationCountForUser,
  listNotificationsForUser,
  markAllNotificationsReadForUser,
  markNotificationReadForUser,
} from './notifications.service.ts';

const router = Router();

router.get('/', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const q = req.query as Record<string, string | undefined>;
    const cat =
      q.category === 'reply' || q.category === 'like' || q.category === 'system' ? q.category : 'all';
    res.json(
      listNotificationsForUser(user, {
        category: cat,
        unreadOnly: q.unreadOnly === '1' || q.unreadOnly === 'true',
        page: Number(q.page) || 1,
        limit: Number(q.limit) || 20,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.get('/unread-count', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json({ unreadCount: getUnreadNotificationCountForUser(user) });
  } catch (err) {
    next(err);
  }
});

router.post('/read-all', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(markAllNotificationsReadForUser(user));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/read', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(markNotificationReadForUser(user, String(req.params.id || '')));
  } catch (err) {
    next(err);
  }
});

export default router;
