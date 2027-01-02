import type {
  AuthUser,
  CommentAuthorPublic,
  CommentTargetType,
  NotificationItem,
  NotificationListResponse,
  NotificationType,
} from '../../../shared/contracts/index.ts';
import { db, nowIso, uid, withDbRetry } from '../../db.ts';
import { HttpError } from '../../services/permissions.ts';

function getActiveInProgressExamLockedTargets(userId: string): {
  questionIds: Set<string>;
  paperTargetIds: Set<string>;
} {
  const questionIds = new Set<string>();
  const paperTargetIds = new Set<string>();
  const activeExams = db
    .prepare("SELECT id, template_id FROM exams WHERE user_id = ? AND status = 'in_progress'")
    .all(userId) as Array<{ id: string; template_id: string | null }>;

  if (activeExams.length === 0) return { questionIds, paperTargetIds };

  for (const ex of activeExams) {
    paperTargetIds.add(`exam:${ex.id}`);
    if (ex.template_id) {
      paperTargetIds.add(`tpl:${ex.template_id}`);
    }
    const items = db
      .prepare('SELECT question_id FROM exam_items WHERE exam_id = ?')
      .all(ex.id) as Array<{ question_id: string }>;
    for (const it of items) {
      if (it.question_id) questionIds.add(it.question_id);
    }
  }

  // Also include canonical ancestors of locked questions
  for (const qid of Array.from(questionIds)) {
    const q = db
      .prepare('SELECT shared_from_question_id, origin_question_id FROM questions WHERE id = ?')
      .get(qid) as { shared_from_question_id?: string | null; origin_question_id?: string | null } | undefined;
    if (q?.shared_from_question_id) questionIds.add(q.shared_from_question_id);
    if (q?.origin_question_id) questionIds.add(q.origin_question_id);
  }

  return { questionIds, paperTargetIds };
}

export function createNotification(params: {
  recipientUserId: string;
  actorUserId?: string | null;
  type: NotificationType;
  targetType: CommentTargetType;
  targetId: string;
  courseId?: string | null;
  commentId?: string | null;
  relatedCommentId?: string | null;
  snippet?: string;
  dedupeKey?: string | null;
}): void {
  const { recipientUserId, actorUserId = null, type, targetType, targetId, courseId = null } = params;
  if (!recipientUserId) return;
  // Never notify user about their own actions (except system/report_handled where actor differs or is null)
  if (actorUserId && actorUserId === recipientUserId && type !== 'report_handled') return;

  const dedupeKey = params.dedupeKey ? String(params.dedupeKey).slice(0, 160) : null;
  if (dedupeKey) {
    const exists = db
      .prepare('SELECT id FROM notifications WHERE recipient_user_id = ? AND dedupe_key = ? LIMIT 1')
      .get(recipientUserId, dedupeKey);
    if (exists) return;
  }

  const snippet = String(params.snippet || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO notifications (
        id, recipient_user_id, actor_user_id, notification_type, target_type, target_id,
        course_id, comment_id, related_comment_id, snippet, dedupe_key, read_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
    `).run(
      uid(),
      recipientUserId,
      actorUserId,
      type,
      targetType,
      targetId,
      courseId,
      params.commentId || null,
      params.relatedCommentId || null,
      snippet,
      dedupeKey,
      nowIso()
    );
  });
}

function resolveNotificationTargetLabel(
  targetType: CommentTargetType,
  targetId: string
): { targetTitle: string; courseId: string | null; courseName: string } {
  if (targetType === 'question') {
    const q = db
      .prepare(
        `SELECT q.stem, q.course_id, COALESCE(c.name, '') AS course_name
         FROM questions q LEFT JOIN courses c ON c.id = q.course_id
         WHERE q.id = ?`
      )
      .get(targetId) as { stem?: string; course_id?: string | null; course_name?: string } | undefined;
    const stem = String(q?.stem || '').replace(/\s+/g, ' ').trim();
    return {
      targetTitle: stem ? stem.slice(0, 42) + (stem.length > 42 ? '…' : '') : '题目讨论',
      courseId: q?.course_id || null,
      courseName: q?.course_name || '',
    };
  }

  if (targetId.startsWith('tpl:')) {
    const tplId = targetId.slice(4).split(':v:')[0];
    const tpl = db
      .prepare(
        `SELECT t.title, t.course_id, COALESCE(c.name, '') AS course_name
         FROM exam_templates t LEFT JOIN courses c ON c.id = t.course_id
         WHERE t.id = ?`
      )
      .get(tplId) as { title?: string; course_id?: string | null; course_name?: string } | undefined;
    return {
      targetTitle: tpl?.title || '试卷讨论',
      courseId: tpl?.course_id || null,
      courseName: tpl?.course_name || '',
    };
  }

  if (targetId.startsWith('exam:')) {
    const examId = targetId.slice(5);
    const ex = db
      .prepare(
        `SELECT e.title, e.course_id, COALESCE(c.name, '') AS course_name
         FROM exams e LEFT JOIN courses c ON c.id = e.course_id
         WHERE e.id = ?`
      )
      .get(examId) as { title?: string; course_id?: string | null; course_name?: string } | undefined;
    return {
      targetTitle: ex?.title || '模拟考试讨论',
      courseId: ex?.course_id || null,
      courseName: ex?.course_name || '',
    };
  }

  return { targetTitle: '学习讨论', courseId: null, courseName: '' };
}

export function getUnreadNotificationCountForUser(user: AuthUser): number {
  const row = db
    .prepare('SELECT COUNT(*) AS c FROM notifications WHERE recipient_user_id = ? AND read_at IS NULL')
    .get(user.id) as { c: number } | undefined;
  return Number(row?.c || 0);
}

export function listNotificationsForUser(
  user: AuthUser,
  options: {
    category?: 'all' | 'reply' | 'like' | 'system';
    unreadOnly?: boolean;
    page?: number;
    limit?: number;
  } = {}
): NotificationListResponse {
  const page = Math.max(1, Number(options.page) || 1);
  const limit = Math.max(1, Math.min(50, Number(options.limit) || 20));
  const offset = (page - 1) * limit;

  const conds: string[] = ['n.recipient_user_id = ?'];
  const params: Array<string | number> = [user.id];

  if (options.unreadOnly) {
    conds.push('n.read_at IS NULL');
  }
  if (options.category === 'reply') {
    conds.push("n.notification_type IN ('comment_reply', 'reply_to_reply', 'followed_new_comment')");
  } else if (options.category === 'like') {
    conds.push("n.notification_type IN ('comment_like', 'reply_like')");
  } else if (options.category === 'system') {
    conds.push("n.notification_type = 'report_handled'");
  }

  const whereSql = conds.join(' AND ');
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS c FROM notifications n WHERE ${whereSql}`)
    .get(...params) as { c: number };
  const total = Number(totalRow?.c || 0);
  const unreadCount = getUnreadNotificationCountForUser(user);

  const rows = db
    .prepare(`
      SELECT
        n.*,
        u.id AS actor_id, u.display_name AS actor_display_name, u.role AS actor_role, u.avatar_url AS actor_avatar_url,
        c.status AS comment_status,
        co.name AS course_name_direct
      FROM notifications n
      LEFT JOIN users u ON u.id = n.actor_user_id
      LEFT JOIN comments c ON c.id = n.comment_id
      LEFT JOIN courses co ON co.id = n.course_id
      WHERE ${whereSql}
      ORDER BY n.created_at DESC
      LIMIT ? OFFSET ?
    `)
    .all(...params, limit, offset) as Array<Record<string, unknown>>;

  const locked = getActiveInProgressExamLockedTargets(user.id);

  const items: NotificationItem[] = rows.map((r) => {
    const tType = String(r.target_type) as CommentTargetType;
    const tId = String(r.target_id);
    const meta = resolveNotificationTargetLabel(tType, tId);

    const isExamLocked =
      (tType === 'question' && locked.questionIds.has(tId)) ||
      (tType === 'paper' &&
        (locked.paperTargetIds.has(tId) ||
          (tId.startsWith('tpl:') && locked.paperTargetIds.has(`tpl:${tId.slice(4).split(':v:')[0]}`))));

    const commentStatus = r.comment_status ? String(r.comment_status) : null;
    const isTargetDeleted = Boolean(r.comment_id && (!commentStatus || commentStatus === 'deleted' || commentStatus === 'hidden'));

    const actor: CommentAuthorPublic | null = r.actor_id
      ? {
          id: String(r.actor_id),
          displayName: String(r.actor_display_name || '同学'),
          role: (String(r.actor_role || 'student') === 'admin' ? 'admin' : 'student'),
          avatarUrl: r.actor_avatar_url ? String(r.actor_avatar_url) : null,
        }
      : null;

    return {
      id: String(r.id),
      type: String(r.notification_type) as NotificationType,
      actor,
      targetType: tType,
      targetId: tId,
      courseId: r.course_id ? String(r.course_id) : meta.courseId,
      courseName: String(r.course_name_direct || meta.courseName || ''),
      targetTitle: isExamLocked ? '正在进行的考试内容' : meta.targetTitle,
      commentId: r.comment_id ? String(r.comment_id) : null,
      relatedCommentId: r.related_comment_id ? String(r.related_comment_id) : null,
      snippet: isExamLocked
        ? '考试进行中，交卷后可查看评论详情'
        : isTargetDeleted
          ? '该评论已删除'
          : String(r.snippet || ''),
      isTargetDeleted,
      isExamLocked,
      readAt: r.read_at ? String(r.read_at) : null,
      createdAt: String(r.created_at),
    };
  });

  return {
    unreadCount,
    total,
    page,
    limit,
    hasMore: offset + items.length < total,
    items,
  };
}

export function markNotificationReadForUser(user: AuthUser, notificationId: string): { ok: true; unreadCount: number } {
  const row = db
    .prepare('SELECT id, recipient_user_id FROM notifications WHERE id = ?')
    .get(notificationId) as { id: string; recipient_user_id: string } | undefined;
  if (!row) throw new HttpError(404, '消息不存在', 'NOT_FOUND');
  if (row.recipient_user_id !== user.id) throw new HttpError(403, '无权访问其他用户的消息', 'FORBIDDEN');

  withDbRetry(() => {
    db.prepare('UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND recipient_user_id = ?').run(
      nowIso(),
      notificationId,
      user.id
    );
  });
  return { ok: true, unreadCount: getUnreadNotificationCountForUser(user) };
}

export function markAllNotificationsReadForUser(user: AuthUser): { ok: true; unreadCount: number } {
  withDbRetry(() => {
    db.prepare('UPDATE notifications SET read_at = ? WHERE recipient_user_id = ? AND read_at IS NULL').run(
      nowIso(),
      user.id
    );
  });
  return { ok: true, unreadCount: 0 };
}
