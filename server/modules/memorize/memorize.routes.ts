import { Router } from 'express';
import { getReqUserId } from '../../shared/authContext.ts';
import {
  aiCheckFlashcardForUser,
  createFlashcardForUser,
  listFlashcardsForUser,
  reviewFlashcardForUser,
  syncFlashcardsForUser,
  toggleFlashcardFavoriteForUser,
} from './memorize.service.ts';

const router = Router();

router.post('/memorize/course/:courseId/sync', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    res.json(syncFlashcardsForUser(userId, req.params.courseId));
  } catch (err) {
    next(err);
  }
});

router.get('/memorize/course/:courseId/cards', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { filter = 'all', cardType = 'all' } = req.query as Record<string, string | undefined>;
    res.json(listFlashcardsForUser(userId, req.params.courseId, { filter, cardType }));
  } catch (err) {
    next(err);
  }
});

router.post('/memorize/course/:courseId/cards', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    res.status(201).json(createFlashcardForUser(userId, req.params.courseId, (req.body || {}) as Record<string, unknown>));
  } catch (err) {
    next(err);
  }
});

router.patch('/memorize/cards/:cardId/favorite', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { isFavorite } = req.body as { isFavorite?: boolean };
    res.json(toggleFlashcardFavoriteForUser(userId, req.params.cardId, Boolean(isFavorite)));
  } catch (err) {
    next(err);
  }
});

router.post('/memorize/cards/:cardId/review', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    res.json(reviewFlashcardForUser(userId, req.params.cardId, (req.body || {}) as Record<string, unknown>));
  } catch (err) {
    next(err);
  }
});

router.post('/memorize/cards/:cardId/ai-check', async (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { userInput = '' } = req.body as { userInput?: string };
    res.json(await aiCheckFlashcardForUser(userId, req.params.cardId, userInput));
  } catch (err) {
    next(err);
  }
});

export default router;
