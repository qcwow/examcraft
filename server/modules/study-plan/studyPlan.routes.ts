import { Router } from 'express';
import { getReqUserId } from '../../shared/authContext.ts';
import { getShanghaiDate } from '../../services/time.ts';
import { generateDailyPlanForUser, loadPlanByDate, updatePlanTaskStatusForUser } from './studyPlan.service.ts';

const router = Router();

router.get('/daily-plan', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const dateStr = String(req.query.date || getShanghaiDate());
    res.json(loadPlanByDate(userId, dateStr));
  } catch (err) {
    next(err);
  }
});

router.post('/daily-plan/generate', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const plan = generateDailyPlanForUser(userId, req.body as Record<string, unknown>);
    res.status(201).json(plan);
  } catch (err) {
    next(err);
  }
});

router.patch('/daily-plan/tasks/:taskId', (req, res, next) => {
  try {
    const userId = getReqUserId(req);
    const { status } = req.body as { status?: 'pending' | 'in_progress' | 'completed' | 'rescheduled' | 'skipped' };
    if (!status) {
      res.status(400).json({ error: '缺少任务状态' });
      return;
    }
    res.json(updatePlanTaskStatusForUser(userId, req.params.taskId, status));
  } catch (err) {
    next(err);
  }
});

export default router;
