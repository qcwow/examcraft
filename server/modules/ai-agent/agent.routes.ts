import { Router } from 'express';
import { requireAuthUser } from '../../services/permissions.ts';
import { executeAgentTool, listAgentTools } from './agent.service.ts';

const router = Router();

router.get('/tools', (_req, res) => {
  res.json({ tools: listAgentTools() });
});

router.post('/tools/:toolName/execute', async (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });
    // Pass raw `confirmed`, `args`, `timeoutMs` directly without loose coercion!
    const result = await executeAgentTool({
      user,
      toolName: req.params.toolName,
      args: body.args,
      confirmed: body.confirmed,
      timeoutMs: body.timeoutMs,
      signal: ac.signal,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
