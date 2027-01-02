import { Router } from 'express';
import multer from 'multer';
import type {
  CommentReportReason,
  CommentSortMode,
  CommentStatus,
  CommentTargetType,
} from '../../../shared/contracts/index.ts';
import { COMMENT_LIMITS } from '../../../shared/contracts/index.ts';
import { requireAuthUser } from '../../services/permissions.ts';
import { requireAdmin } from '../../shared/authContext.ts';
import {
  adminHandleReport,
  adminListComments,
  adminListReports,
  adminModerateComment,
  adminSetUserCommentMute,
  createCommentForUser,
  deleteCommentForUser,
  getBatchCommentCountsForUser,
  getCommentAttachmentFileForUser,
  listCommentsForUser,
  listRepliesForUser,
  reportCommentForUser,
  toggleCommentLikeForUser,
  toggleDiscussionSubscriptionForUser,
  uploadCommentAttachmentForUser,
} from './comments.service.ts';

const router = Router();

const attachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: COMMENT_LIMITS.maxAttachmentBytes },
});

// List comments for a question or paper
router.get('/', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const q = req.query as Record<string, string | undefined>;
    const targetType = q.targetType as CommentTargetType;
    if (targetType !== 'question' && targetType !== 'paper') {
      res.status(400).json({ error: 'targetType 必须为 question 或 paper' });
      return;
    }
    res.json(
      listCommentsForUser(user, {
        targetType,
        targetId: q.targetId,
        examId: q.examId,
        sort: (q.sort as CommentSortMode) || 'latest',
        page: Number(q.page) || 1,
        limit: Number(q.limit) || 15,
        focusCommentId: q.focusCommentId,
      })
    );
  } catch (err) {
    next(err);
  }
});

// Lightweight batch comment counts (for question lists, answer cards, and exam review bars)
router.post('/counts', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body || {}) as { targetType?: CommentTargetType; targetIds?: string[]; examId?: string };
    const targetType = body.targetType === 'paper' ? 'paper' : 'question';
    res.json({
      counts: getBatchCommentCountsForUser(user, {
        targetType,
        targetIds: Array.isArray(body.targetIds) ? body.targetIds : [],
        examId: body.examId,
      }),
    });
  } catch (err) {
    next(err);
  }
});

// Upload comment image attachment (multipart or JSON data URL; validated & EXIF-stripped on server)
router.post('/attachments', attachmentUpload.single('file'), (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body || {}) as Record<string, unknown>;
    const targetType = String(body.targetType || '') as CommentTargetType;
    if (targetType !== 'question' && targetType !== 'paper') {
      res.status(400).json({ error: 'targetType 必须为 question 或 paper' });
      return;
    }
    const item = uploadCommentAttachmentForUser(user, {
      targetType,
      targetId: body.targetId ? String(body.targetId) : undefined,
      examId: body.examId ? String(body.examId) : undefined,
      imageBuffer: req.file?.buffer,
      imageDataUrl: typeof body.imageDataUrl === 'string' ? body.imageDataUrl : undefined,
      thumbDataUrl: typeof body.thumbDataUrl === 'string' ? body.thumbDataUrl : undefined,
      width: body.width ? Number(body.width) : null,
      height: body.height ? Number(body.height) : null,
    });
    res.status(201).json({ attachment: item });
  } catch (err) {
    next(err);
  }
});

// Stream access-controlled comment image (checks course/question access + active exam lock!)
router.get('/attachments/:id/:variant', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const variant = req.params.variant === 'thumb' ? 'thumb' : 'orig';
    const file = getCommentAttachmentFileForUser(user, String(req.params.id || ''), variant);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(file.filePath);
  } catch (err) {
    next(err);
  }
});

// Create a top-level comment or reply
router.post('/', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const comment = createCommentForUser(user, (req.body || {}) as any);
    res.status(201).json({ comment });
  } catch (err) {
    next(err);
  }
});

// Toggle follow/unfollow on a question or paper discussion
router.post('/subscriptions/toggle', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const body = (req.body || {}) as { targetType?: CommentTargetType; targetId?: string; examId?: string };
    const targetType = body.targetType === 'paper' ? 'paper' : 'question';
    res.json(
      toggleDiscussionSubscriptionForUser(user, {
        targetType,
        targetId: body.targetId,
        examId: body.examId,
      })
    );
  } catch (err) {
    next(err);
  }
});

// ===== ADMIN MODERATION ROUTES =====

router.get('/admin/list', requireAdmin, (req, res, next) => {
  try {
    const q = req.query as Record<string, string | undefined>;
    res.json({
      items: adminListComments({
        courseId: q.courseId,
        userId: q.userId,
        targetType: (q.targetType as 'all' | CommentTargetType) || 'all',
        targetId: q.targetId,
        status: (q.status as 'all' | CommentStatus) || 'all',
        keyword: q.keyword,
        limit: Number(q.limit) || 60,
      }),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/admin/reports', requireAdmin, (req, res, next) => {
  try {
    const status = req.query.status === 'all' ? 'all' : 'open';
    res.json({ items: adminListReports(status) });
  } catch (err) {
    next(err);
  }
});

router.patch('/admin/:id/moderate', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    const { action, note = '' } = (req.body || {}) as {
      action?: 'hide' | 'restore' | 'pin' | 'unpin';
      note?: string;
    };
    if (!action || !['hide', 'restore', 'pin', 'unpin'].includes(action)) {
      res.status(400).json({ error: '无效的审核操作 action' });
      return;
    }
    res.json(adminModerateComment(admin, String(req.params.id || ''), action, note));
  } catch (err) {
    next(err);
  }
});

router.post('/admin/reports/:reportId/handle', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    const { decision, note = '' } = (req.body || {}) as {
      decision?: 'hide_comment' | 'dismiss';
      note?: string;
    };
    if (!decision || !['hide_comment', 'dismiss'].includes(decision)) {
      res.status(400).json({ error: '无效的举报处理决定 decision' });
      return;
    }
    res.json(adminHandleReport(admin, String(req.params.reportId || ''), { decision, note }));
  } catch (err) {
    next(err);
  }
});

router.post('/admin/users/:userId/mute', requireAdmin, (req, res, next) => {
  try {
    const admin = requireAuthUser(req);
    const { muteHours = 0, reason = '' } = (req.body || {}) as { muteHours?: number; reason?: string };
    res.json(adminSetUserCommentMute(admin, String(req.params.userId || ''), { muteHours, reason }));
  } catch (err) {
    next(err);
  }
});

// ===== PER-COMMENT ACTIONS =====

router.get('/:rootId/replies', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const q = req.query as Record<string, string | undefined>;
    res.json(
      listRepliesForUser(user, String(req.params.rootId || ''), {
        page: Number(q.page) || 1,
        limit: Number(q.limit) || 20,
      })
    );
  } catch (err) {
    next(err);
  }
});

router.post('/:id/like', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(toggleCommentLikeForUser(user, String(req.params.id || '')));
  } catch (err) {
    next(err);
  }
});

router.post('/:id/report', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    const { reason = 'other', detail = '' } = (req.body || {}) as {
      reason?: CommentReportReason;
      detail?: string;
    };
    res.status(201).json(reportCommentForUser(user, String(req.params.id || ''), { reason, detail }));
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', (req, res, next) => {
  try {
    const user = requireAuthUser(req);
    res.json(deleteCommentForUser(user, String(req.params.id || '')));
  } catch (err) {
    next(err);
  }
});

export default router;
