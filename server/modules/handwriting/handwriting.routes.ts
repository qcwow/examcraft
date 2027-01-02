import { Router } from 'express';
import { requireAuthUser } from '../../services/permissions.ts';
import { listHandwritingGradingTracesForUser } from '../question/index.ts';
import {
  createHandwritingSnapshotForUser,
  deleteHandwritingDocForUser,
  getHandwritingDocForUser,
  listHandwritingConflictCopiesForUser,
  listHandwritingDocsByExamForUser,
  listHandwritingSnapshotsForUser,
  saveHandwritingDocForUser,
} from './handwriting.service.ts';

const router = Router();

router.get('/doc', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const scopeKey = String(req.query.scopeKey || '');
    res.json({ doc: getHandwritingDocForUser(user, scopeKey) });
  } catch (err) {
    next(err);
  }
});

router.get('/exam/:examId/docs', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json({ docs: listHandwritingDocsByExamForUser(user, req.params.examId) });
  } catch (err) {
    next(err);
  }
});

router.get('/doc/conflicts', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const scopeKey = String(req.query.scopeKey || '');
    res.json({ copies: listHandwritingConflictCopiesForUser(user, scopeKey) });
  } catch (err) {
    next(err);
  }
});

router.put('/doc', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body || {}) as {
      doc?: any;
      expectedVersion?: number;
      force?: boolean;
      createConflictCopy?: boolean;
    };
    if (!body.doc) {
      res.status(400).json({ error: '缺少手写文档数据 doc' });
      return;
    }
    const result = saveHandwritingDocForUser(user, body.doc, {
      expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
      force: Boolean(body.force),
      createConflictCopy: Boolean(body.createConflictCopy),
    });
    if (!result.ok) {
      res.status(409).json({
        error: '检测到另一设备已更新手写笔迹，已返回服务端最新版本',
        code: 'HANDWRITING_VERSION_CONFLICT',
        serverDoc: result.serverDoc,
      });
      return;
    }
    res.json({ ok: true, doc: result.doc, ...(result.conflictCopy ? { conflictCopy: result.conflictCopy } : {}) });
  } catch (err) {
    next(err);
  }
});

router.delete('/doc', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const scopeKey = String(req.query.scopeKey || '');
    res.json(deleteHandwritingDocForUser(user, scopeKey));
  } catch (err) {
    next(err);
  }
});

router.post('/snapshots', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.status(201).json({ snapshot: createHandwritingSnapshotForUser(user, (req.body || {}) as any) });
  } catch (err) {
    next(err);
  }
});

router.get('/snapshots', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const q = req.query as Record<string, string | undefined>;
    res.json({
      snapshots: listHandwritingSnapshotsForUser(user, {
        questionId: q.questionId,
        examId: q.examId,
        examItemId: q.examItemId,
        limit: q.limit ? Number(q.limit) : undefined,
      }),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/grading-traces', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const q = req.query as Record<string, string | undefined>;
    res.json({
      traces: listHandwritingGradingTracesForUser(user.id, {
        questionId: q.questionId,
        examItemId: q.examItemId,
        limit: q.limit ? Number(q.limit) : undefined,
      }),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
