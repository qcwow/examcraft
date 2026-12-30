import { Router } from 'express';
import { requireAuthUser } from '../../services/permissions.ts';
import { getSprintPackageForUser } from './sprint.service.ts';

const router = Router();

router.get('/sprint/course/:courseId', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const requestedMode = String(req.query.mode || 'auto');
    res.json(getSprintPackageForUser(user, req.params.courseId, requestedMode));
  } catch (err) {
    next(err);
  }
});

export default router;
