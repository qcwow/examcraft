import { Router } from 'express';
import { dashboardRoutes } from '../modules/dashboard/index.ts';
import { studyTimeRoutes } from '../modules/study-time/index.ts';
import { bookmarksRoutes } from '../modules/bookmarks/index.ts';
import { studyPlanRoutes } from '../modules/study-plan/index.ts';
import { memorizeRoutes } from '../modules/memorize/index.ts';
import { mistakesRoutes } from '../modules/mistakes/index.ts';
import { sprintRoutes } from '../modules/sprint/index.ts';

/**
 * Backward-compatible `/api/hub/*` aggregator composing 7 independent domain modules.
 */
const router = Router();
router.use(dashboardRoutes);
router.use(studyTimeRoutes);
router.use(bookmarksRoutes);
router.use(studyPlanRoutes);
router.use(memorizeRoutes);
router.use(mistakesRoutes);
router.use(sprintRoutes);

export default router;
