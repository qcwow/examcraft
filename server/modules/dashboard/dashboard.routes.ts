import { Router } from 'express';
import { requireAuthUser } from '../../services/permissions.ts';
import { getCommandCenterForUser } from './dashboard.service.ts';

const router = Router();

router.get('/command-center', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(getCommandCenterForUser(user));
  } catch (err) {
    next(err);
  }
});

export default router;
