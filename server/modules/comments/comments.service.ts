import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AdminCommentModerationItem,
  AdminCommentReportItem,
  AuthUser,
  CommentAttachmentItem,
  CommentAuthorPublic,
  CommentCreatePayload,
  CommentItem,
  CommentListResponse,
  CommentRepliesResponse,
  CommentReportReason,
  CommentSortMode,
  CommentStatus,
  CommentTargetType,
} from '../../../shared/contracts/index.ts';
import { COMMENT_LIMITS } from '../../../shared/contracts/index.ts';
import { db, MEDIA_DIR, nowIso, safeJsonParse, uid, withDbRetry } from '../../db.ts';
import { assertCourseAccess } from '../../services/coursePermissions.ts';
import { decodeImageDataUrl, validateAndSanitizeImageBuffer } from '../../services/imageSanitizer.ts';
import { HttpError } from '../../services/permissions.ts';
import { logSecurityAudit } from '../../services/securityAudit.ts';
import { createNotification } from './notifications.service.ts';

const COMMENTS_MEDIA_DIR = path.join(MEDIA_DIR, 'comments');
fs.mkdirSync(COMMENTS_MEDIA_DIR, { recursive: true });

// Simple in-memory per-user post rate limiter (anti-spam: max 12 comments / 60s)
const postRateWindow = new Map<string, number[]>();
const POST_RATE_LIMIT = 12;
const POST_RATE_WINDOW_MS = 60_000;

export interface ResolvedDiscussionTarget {
  targetType: CommentTargetType;
  targetId: string;
  courseId: string | null;
}

/**
 * Resolves a canonical shared question target ID:
 * - Maps `exam_items.id` -> `questions.id` when needed.
 * - Follows explicit `shared_from_question_id` / `origin_question_id` lineage (NEVER merging by stem similarity!).
 * - Enforces course access & private question ownership isolation.
 * - Blocks comment access (`403 EXAM_IN_PROGRESS_COMMENTS_LOCKED`) while the user has an active `in_progress` exam containing this question!
 */
export function resolveCanonicalQuestionTarget(
  user: AuthUser,
  rawQuestionId: string,
  options?: { skipExamLockCheck?: boolean }
): ResolvedDiscussionTarget {
  const cleanId = String(rawQuestionId || '').trim();
  if (!cleanId) throw new HttpError(400, '缺少题目 ID', 'BAD_REQUEST');

  let qRow = db
    .prepare(
      `SELECT id, course_id, owner_user_id, visibility, shared_from_question_id, origin_question_id
       FROM questions WHERE id = ?`
    )
    .get(cleanId) as
    | {
        id: string;
        course_id: string;
        owner_user_id: string | null;
        visibility: string | null;
        shared_from_question_id: string | null;
        origin_question_id: string | null;
      }
    | undefined;

  if (!qRow) {
    // Support passing an exam_items.id belonging to this user
    const ei = db
      .prepare(
        `SELECT ei.question_id, e.user_id FROM exam_items ei JOIN exams e ON e.id = ei.exam_id WHERE ei.id = ?`
      )
      .get(cleanId) as { question_id: string; user_id: string } | undefined;
    if (ei && (ei.user_id === user.id || user.role === 'admin')) {
      qRow = db
        .prepare(
          `SELECT id, course_id, owner_user_id, visibility, shared_from_question_id, origin_question_id
           FROM questions WHERE id = ?`
        )
        .get(ei.question_id) as typeof qRow;
    }
  }

  if (!qRow) {
    throw new HttpError(404, '目标题目不存在或已被删除', 'NOT_FOUND');
  }

  // Enforce course access and private-question isolation
  assertCourseAccess(user, qRow.course_id);
  const isPrivate = Boolean(qRow.owner_user_id) || qRow.visibility === 'private';
  if (isPrivate && qRow.owner_user_id !== user.id && user.role !== 'admin') {
    throw new HttpError(403, '无权访问其他用户的私有题目讨论区', 'FORBIDDEN');
  }

  // Walk explicit lineage (max 4 hops, cycle-safe) ONLY to a public/accessible canonical source question
  const visited = new Set<string>([qRow.id]);
  let canonical = qRow;
  for (let hop = 0; hop < 4; hop++) {
    const parentId = canonical.shared_from_question_id || canonical.origin_question_id;
    if (!parentId || visited.has(parentId)) break;
    visited.add(parentId);
    const parent = db
      .prepare(
        `SELECT id, course_id, owner_user_id, visibility, shared_from_question_id, origin_question_id
         FROM questions WHERE id = ?`
      )
      .get(parentId) as typeof qRow;
    if (!parent) break;
    const parentPrivate = Boolean(parent.owner_user_id) || parent.visibility === 'private';
    if (parentPrivate && parent.owner_user_id !== user.id && user.role !== 'admin') break;
    canonical = parent;
  }

  // Enforce formal exam in-progress lock on server side!
  if (!options?.skipExamLockCheck) {
    const candidateIds = Array.from(visited);
    const placeholders = candidateIds.map(() => '?').join(',');
    const activeLock = db
      .prepare(
        `SELECT e.id FROM exams e
         JOIN exam_items ei ON ei.exam_id = e.id
         WHERE e.user_id = ? AND e.status = 'in_progress' AND ei.question_id IN (${placeholders})
         LIMIT 1`
      )
      .get(user.id, ...candidateIds);
    if (activeLock) {
      throw new HttpError(403, '正式模拟考试进行中，交卷后才可查看或发表本题评论', 'EXAM_IN_PROGRESS_COMMENTS_LOCKED');
    }
  }

  return {
    targetType: 'question',
    targetId: canonical.id,
    courseId: canonical.course_id,
  };
}

function hashQuestionSet(questionIds: string[]): string {
  return crypto.createHash('sha256').update(questionIds.join('|')).digest('hex').slice(0, 12);
}

/**
 * Resolves a canonical shared paper discussion identity:
 * - Same fixed past paper / exam template -> shared `tpl:<templateId>` across all authorized users!
 * - Same dynamic template with a DIFFERENT generated question combination -> distinct `tpl:<templateId>:v:<hash>`!
 * - Personal ad-hoc exam without template -> isolated `exam:<examId>` (owner/admin only, NEVER merged by title!).
 * - Strictly blocks access (`403 EXAM_IN_PROGRESS_COMMENTS_LOCKED`) while user's exam is `in_progress`,
 *   and unlocks immediately once `submitted` / `partially_graded` / `graded`!
 */
export function resolveCanonicalPaperTarget(
  user: AuthUser,
  params: { targetId?: string; examId?: string },
  options?: { skipExamLockCheck?: boolean }
): ResolvedDiscussionTarget {
  const rawExamId = String(params.examId || '').trim();
  const rawTargetId = String(params.targetId || '').trim();

  if (rawExamId) {
    const ex = db
      .prepare('SELECT id, user_id, course_id, status, template_id FROM exams WHERE id = ?')
      .get(rawExamId) as
      | { id: string; user_id: string; course_id: string; status: string; template_id: string | null }
      | undefined;
    if (!ex) throw new HttpError(404, '考试记录不存在', 'NOT_FOUND');
    if (ex.user_id !== user.id && user.role !== 'admin') {
      throw new HttpError(403, '无权访问其他用户的考试记录', 'FORBIDDEN');
    }
    assertCourseAccess(user, ex.course_id);
    if (!options?.skipExamLockCheck && ex.status === 'in_progress') {
      throw new HttpError(403, '正式考试进行中，交卷后开放全卷讨论', 'EXAM_IN_PROGRESS_COMMENTS_LOCKED');
    }

    if (ex.template_id) {
      const tpl = db
        .prepare('SELECT id, course_id, question_items_json FROM exam_templates WHERE id = ?')
        .get(ex.template_id) as { id: string; course_id: string; question_items_json: string } | undefined;
      if (tpl) {
        const tplItems = safeJsonParse<Array<{ questionId?: string; id?: string }>>(tpl.question_items_json || '[]', []);
        const tplQIds = tplItems.map((x) => String(x.questionId || x.id || '')).filter(Boolean);
        const examItems = db
          .prepare('SELECT question_id FROM exam_items WHERE exam_id = ? ORDER BY idx ASC')
          .all(ex.id) as Array<{ question_id: string }>;
        const examQIds = examItems.map((x) => String(x.question_id));

        const sameExactSet =
          tplQIds.length > 0 &&
          tplQIds.length === examQIds.length &&
          tplQIds.every((id, i) => id === examQIds[i]);

        const paperTargetId =
          sameExactSet || tplQIds.length === 0
            ? `tpl:${tpl.id}`
            : `tpl:${tpl.id}:v:${hashQuestionSet(examQIds)}`;

        return {
          targetType: 'paper',
          targetId: paperTargetId,
          courseId: ex.course_id,
        };
      }
    }

    return {
      targetType: 'paper',
      targetId: `exam:${ex.id}`,
      courseId: ex.course_id,
    };
  }

  if (!rawTargetId) throw new HttpError(400, '缺少试卷讨论目标标识', 'BAD_REQUEST');

  if (rawTargetId.startsWith('tpl:')) {
    const tplId = rawTargetId.slice(4).split(':v:')[0];
    const tpl = db
      .prepare('SELECT id, course_id FROM exam_templates WHERE id = ?')
      .get(tplId) as { id: string; course_id: string } | undefined;
    if (!tpl) throw new HttpError(404, '试卷模板不存在', 'NOT_FOUND');
    assertCourseAccess(user, tpl.course_id);

    if (!options?.skipExamLockCheck) {
      const inProg = db
        .prepare("SELECT id FROM exams WHERE user_id = ? AND template_id = ? AND status = 'in_progress' LIMIT 1")
        .get(user.id, tpl.id);
      if (inProg) {
        throw new HttpError(403, '正式考试进行中，交卷后开放全卷讨论', 'EXAM_IN_PROGRESS_COMMENTS_LOCKED');
      }
    }
    return {
      targetType: 'paper',
      targetId: rawTargetId,
      courseId: tpl.course_id,
    };
  }

  if (rawTargetId.startsWith('exam:')) {
    return resolveCanonicalPaperTarget(user, { examId: rawTargetId.slice(5) }, options);
  }

  // Allow bare exam_templates.id convenience lookup
  const directTpl = db
    .prepare('SELECT id, course_id FROM exam_templates WHERE id = ?')
    .get(rawTargetId) as { id: string; course_id: string } | undefined;
  if (directTpl) {
    return resolveCanonicalPaperTarget(user, { targetId: `tpl:${directTpl.id}` }, options);
  }

  throw new HttpError(404, '试卷讨论目标不存在', 'NOT_FOUND');
}

export function resolveDiscussionTarget(
  user: AuthUser,
  params: { targetType: CommentTargetType; targetId?: string; examId?: string },
  options?: { skipExamLockCheck?: boolean }
): ResolvedDiscussionTarget {
  if (params.targetType === 'question') {
    return resolveCanonicalQuestionTarget(user, String(params.targetId || ''), options);
  }
  if (params.targetType === 'paper') {
    return resolveCanonicalPaperTarget(user, { targetId: params.targetId, examId: params.examId }, options);
  }
  throw new HttpError(400, '不支持的讨论类型 targetType', 'BAD_REQUEST');
}

function assertNotCommentMuted(user: AuthUser): void {
  const row = db
    .prepare('SELECT comment_muted_until, comment_mute_reason FROM users WHERE id = ?')
    .get(user.id) as { comment_muted_until?: string | null; comment_mute_reason?: string } | undefined;
  if (row?.comment_muted_until) {
    const untilMs = new Date(row.comment_muted_until).getTime();
    if (Number.isFinite(untilMs) && untilMs > Date.now()) {
      const reason = row.comment_mute_reason ? `（原因：${row.comment_mute_reason}）` : '';
      throw new HttpError(403, `当前账号评论权限已被限制至 ${row.comment_muted_until.slice(0, 16).replace('T', ' ')}${reason}`, 'COMMENT_MUTED');
    }
  }
}

function checkPostRateLimit(userId: string): void {
  const now = Date.now();
  const prev = (postRateWindow.get(userId) || []).filter((t) => now - t < POST_RATE_WINDOW_MS);
  if (prev.length >= POST_RATE_LIMIT) {
    throw new HttpError(429, '评论发送过于频繁，请稍后再试', 'COMMENT_RATE_LIMITED');
  }
  prev.push(now);
  postRateWindow.set(userId, prev);
}

/**
 * Opportunistic cleanup of unattached temporary comment images older than 24h.
 */
export function cleanupExpiredTempAttachments(): number {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const stale = db
    .prepare("SELECT id, file_path, thumb_path FROM comment_attachments WHERE status = 'temp' AND created_at < ? LIMIT 50")
    .all(cutoff) as Array<{ id: string; file_path: string; thumb_path: string }>;
  for (const s of stale) {
    for (const rel of [s.file_path, s.thumb_path]) {
      if (!rel) continue;
      const full = path.join(COMMENTS_MEDIA_DIR, path.basename(rel));
      try {
        if (fs.existsSync(full)) fs.unlinkSync(full);
      } catch {
        // ignore
      }
    }
    db.prepare('DELETE FROM comment_attachments WHERE id = ?').run(s.id);
  }
  return stale.length;
}

export function uploadCommentAttachmentForUser(
  user: AuthUser,
  params: {
    targetType: CommentTargetType;
    targetId?: string;
    examId?: string;
    imageBuffer?: Buffer;
    imageDataUrl?: string;
    thumbBuffer?: Buffer;
    thumbDataUrl?: string;
    width?: number | null;
    height?: number | null;
  }
): CommentAttachmentItem {
  assertNotCommentMuted(user);
  const resolved = resolveDiscussionTarget(user, {
    targetType: params.targetType,
    targetId: params.targetId,
    examId: params.examId,
  });

  const rawOrig = params.imageBuffer ?? (params.imageDataUrl ? decodeImageDataUrl(params.imageDataUrl) : null);
  if (!rawOrig) throw new HttpError(400, '缺少图片数据', 'BAD_REQUEST');
  const orig = validateAndSanitizeImageBuffer(rawOrig, COMMENT_LIMITS.maxAttachmentBytes);

  let thumb = orig;
  const rawThumb = params.thumbBuffer ?? (params.thumbDataUrl ? decodeImageDataUrl(params.thumbDataUrl) : null);
  if (rawThumb) {
    try {
      thumb = validateAndSanitizeImageBuffer(rawThumb, 1.5 * 1024 * 1024);
    } catch {
      thumb = orig;
    }
  }

  const attId = uid();
  const origName = `cm_${attId}_orig.${orig.ext}`;
  const thumbName = thumb === orig ? origName : `cm_${attId}_thumb.${thumb.ext}`;
  fs.mkdirSync(COMMENTS_MEDIA_DIR, { recursive: true });
  fs.writeFileSync(path.join(COMMENTS_MEDIA_DIR, origName), orig.buffer);
  if (thumbName !== origName) {
    fs.writeFileSync(path.join(COMMENTS_MEDIA_DIR, thumbName), thumb.buffer);
  }

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO comment_attachments (
        id, comment_id, uploader_user_id, target_type, target_id,
        file_path, thumb_path, mime_type, width, height, size_bytes, status, created_at
      ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'temp', ?)
    `).run(
      attId,
      user.id,
      resolved.targetType,
      resolved.targetId,
      origName,
      thumbName,
      orig.mimeType,
      params.width ?? null,
      params.height ?? null,
      orig.buffer.length,
      nowIso()
    );
  });

  // Periodically clean old abandoned temp uploads
  cleanupExpiredTempAttachments();

  return {
    id: attId,
    url: `/api/comments/attachments/${attId}/orig`,
    thumbnailUrl: `/api/comments/attachments/${attId}/thumb`,
    mimeType: orig.mimeType,
    width: params.width ?? null,
    height: params.height ?? null,
    sizeBytes: orig.buffer.length,
  };
}

export function getCommentAttachmentFileForUser(
  user: AuthUser,
  attachmentId: string,
  variant: 'orig' | 'thumb'
): { filePath: string; mimeType: string } {
  const row = db
    .prepare('SELECT * FROM comment_attachments WHERE id = ?')
    .get(attachmentId) as Record<string, unknown> | undefined;
  if (!row || String(row.status) === 'deleted') {
    throw new HttpError(404, '图片资源不存在', 'NOT_FOUND');
  }
  // Temp (unpublished) attachments are strictly readable ONLY by their uploader or admin!
  if (String(row.status) === 'temp' && String(row.uploader_user_id) !== user.id && user.role !== 'admin') {
    throw new HttpError(403, '无权访问未发布的临时图片', 'FORBIDDEN');
  }
  // Verify target access & exam-in-progress lock!
  resolveDiscussionTarget(user, {
    targetType: String(row.target_type) as CommentTargetType,
    targetId: String(row.target_id),
  });

  const relName = path.basename(String(variant === 'thumb' ? row.thumb_path || row.file_path : row.file_path));
  const fullPath = path.join(COMMENTS_MEDIA_DIR, relName);
  if (!fs.existsSync(fullPath)) {
    throw new HttpError(404, '图片文件已清理或不存在', 'NOT_FOUND');
  }
  const ext = path.extname(relName).toLowerCase();
  const mimeType =
    ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : String(row.mime_type || 'image/jpeg');
  return { filePath: fullPath, mimeType };
}

function hydrateAttachmentsByCommentIds(commentIds: string[]): Map<string, CommentAttachmentItem[]> {
  const map = new Map<string, CommentAttachmentItem[]>();
  if (commentIds.length === 0) return map;
  const placeholders = commentIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT id, comment_id, mime_type, width, height, size_bytes
       FROM comment_attachments
       WHERE comment_id IN (${placeholders}) AND status = 'attached'
       ORDER BY created_at ASC`
    )
    .all(...commentIds) as Array<Record<string, unknown>>;

  for (const r of rows) {
    const cid = String(r.comment_id);
    const list = map.get(cid) || [];
    list.push({
      id: String(r.id),
      url: `/api/comments/attachments/${String(r.id)}/orig`,
      thumbnailUrl: `/api/comments/attachments/${String(r.id)}/thumb`,
      mimeType: String(r.mime_type || 'image/jpeg'),
      width: r.width !== null && r.width !== undefined ? Number(r.width) : null,
      height: r.height !== null && r.height !== undefined ? Number(r.height) : null,
      sizeBytes: Number(r.size_bytes || 0),
    });
    map.set(cid, list);
  }
  return map;
}

function hydrateLikedSet(userId: string, commentIds: string[]): Set<string> {
  const set = new Set<string>();
  if (commentIds.length === 0) return set;
  const placeholders = commentIds.map(() => '?').join(',');
  const rows = db
    .prepare(`SELECT comment_id FROM comment_likes WHERE user_id = ? AND comment_id IN (${placeholders})`)
    .all(userId, ...commentIds) as Array<{ comment_id: string }>;
  for (const r of rows) set.add(String(r.comment_id));
  return set;
}

function mapCommentRow(
  r: Record<string, unknown>,
  viewerUserId: string,
  attachmentsMap: Map<string, CommentAttachmentItem[]>,
  likedSet: Set<string>
): CommentItem {
  const id = String(r.id);
  const status = String(r.status) as CommentStatus;
  const isDeletedOrHidden = status === 'deleted' || status === 'hidden';
  const author: CommentAuthorPublic = {
    id: String(r.author_user_id),
    displayName: String(r.author_display_name || '同学'),
    role: String(r.author_role || 'student') === 'admin' ? 'admin' : 'student',
    avatarUrl: r.author_avatar_url ? String(r.author_avatar_url) : null,
  };
  const replyToUser: CommentAuthorPublic | null = r.reply_to_user_id
    ? {
        id: String(r.reply_to_user_id),
        displayName: String(r.reply_to_display_name || '同学'),
        role: String(r.reply_to_role || 'student') === 'admin' ? 'admin' : 'student',
        avatarUrl: r.reply_to_avatar_url ? String(r.reply_to_avatar_url) : null,
      }
    : null;

  return {
    id,
    targetType: String(r.target_type) as CommentTargetType,
    targetId: String(r.target_id),
    courseId: r.course_id ? String(r.course_id) : null,
    author,
    rootCommentId: r.root_comment_id ? String(r.root_comment_id) : null,
    parentCommentId: r.parent_comment_id ? String(r.parent_comment_id) : null,
    replyToUser,
    content: isDeletedOrHidden ? '' : String(r.content || ''),
    status,
    attachments: isDeletedOrHidden ? [] : attachmentsMap.get(id) || [],
    likeCount: Number(r.like_count || 0),
    replyCount: Number(r.reply_count || 0),
    isLikedByMe: likedSet.has(id),
    isPinned: Boolean(r.is_pinned),
    isMine: String(r.author_user_id) === viewerUserId,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    deletedAt: r.deleted_at ? String(r.deleted_at) : null,
  };
}

export function listCommentsForUser(
  user: AuthUser,
  params: {
    targetType: CommentTargetType;
    targetId?: string;
    examId?: string;
    sort?: CommentSortMode;
    page?: number;
    limit?: number;
    focusCommentId?: string;
  }
): CommentListResponse {
  const resolved = resolveDiscussionTarget(user, {
    targetType: params.targetType,
    targetId: params.targetId,
    examId: params.examId,
  });

  const sort: CommentSortMode = params.sort === 'hot' ? 'hot' : 'latest';
  const page = Math.max(1, Number(params.page) || 1);
  const limit = Math.max(1, Math.min(50, Number(params.limit) || 15));
  const offset = (page - 1) * limit;

  // Show active roots PLUS deleted/hidden roots that STILL have active child replies (so others' replies are never orphaned!)
  const visibleRootCond = `c.target_type = ? AND c.target_id = ? AND c.root_comment_id IS NULL AND (
    c.status = 'active' OR EXISTS (
      SELECT 1 FROM comments r WHERE r.root_comment_id = c.id AND r.status = 'active'
    )
  )`;

  const totalTopLevel = Number(
    (
      db
        .prepare(`SELECT COUNT(*) AS c FROM comments c WHERE ${visibleRootCond}`)
        .get(resolved.targetType, resolved.targetId) as { c: number }
    )?.c || 0
  );

  const totalCount = Number(
    (
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM comments WHERE target_type = ? AND target_id = ? AND status = 'active'"
        )
        .get(resolved.targetType, resolved.targetId) as { c: number }
    )?.c || 0
  );

  const orderBy =
    sort === 'hot'
      ? `c.is_pinned DESC, (c.like_count * 3 + c.reply_count * 2) DESC, c.created_at DESC`
      : `c.is_pinned DESC, c.created_at DESC`;

  const rootRows = db
    .prepare(`
      SELECT
        c.*,
        au.display_name AS author_display_name, au.role AS author_role, au.avatar_url AS author_avatar_url
      FROM comments c
      LEFT JOIN users au ON au.id = c.author_user_id
      WHERE ${visibleRootCond}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `)
    .all(resolved.targetType, resolved.targetId, limit, offset) as Array<Record<string, unknown>>;

  // If a focusCommentId was requested (deep-link from notification), ensure its root is included
  let focusRootId: string | null = null;
  if (params.focusCommentId) {
    const fc = db
      .prepare('SELECT id, root_comment_id, target_type, target_id FROM comments WHERE id = ?')
      .get(params.focusCommentId) as
      | { id: string; root_comment_id: string | null; target_type: string; target_id: string }
      | undefined;
    if (fc && fc.target_type === resolved.targetType && fc.target_id === resolved.targetId) {
      focusRootId = fc.root_comment_id || fc.id;
      if (!rootRows.some((r) => String(r.id) === focusRootId)) {
        const extraRoot = db
          .prepare(`
            SELECT c.*, au.display_name AS author_display_name, au.role AS author_role, au.avatar_url AS author_avatar_url
            FROM comments c LEFT JOIN users au ON au.id = c.author_user_id
            WHERE c.id = ?
          `)
          .get(focusRootId) as Record<string, unknown> | undefined;
        if (extraRoot) rootRows.unshift(extraRoot);
      }
    }
  }

  const rootIds = rootRows.map((r) => String(r.id));
  const replyRowsByRoot = new Map<string, Array<Record<string, unknown>>>();
  const replyTotalByRoot = new Map<string, number>();
  const allCommentIds: string[] = [...rootIds];

  for (const rid of rootIds) {
    const replyPreviewLimit = rid === focusRootId ? 50 : 3;
    const totalR = Number(
      (
        db
          .prepare("SELECT COUNT(*) AS c FROM comments WHERE root_comment_id = ? AND status = 'active'")
          .get(rid) as { c: number }
      )?.c || 0
    );
    replyTotalByRoot.set(rid, totalR);

    if (totalR > 0) {
      const rRows = db
        .prepare(`
          SELECT
            c.*,
            au.display_name AS author_display_name, au.role AS author_role, au.avatar_url AS author_avatar_url,
            ru.display_name AS reply_to_display_name, ru.role AS reply_to_role, ru.avatar_url AS reply_to_avatar_url
          FROM comments c
          LEFT JOIN users au ON au.id = c.author_user_id
          LEFT JOIN users ru ON ru.id = c.reply_to_user_id
          WHERE c.root_comment_id = ? AND c.status = 'active'
          ORDER BY c.created_at ASC
          LIMIT ?
        `)
        .all(rid, replyPreviewLimit) as Array<Record<string, unknown>>;
      replyRowsByRoot.set(rid, rRows);
      for (const rr of rRows) allCommentIds.push(String(rr.id));
    }
  }

  const attMap = hydrateAttachmentsByCommentIds(allCommentIds);
  const likedSet = hydrateLikedSet(user.id, allCommentIds);

  const items: CommentItem[] = rootRows.map((r) => {
    const item = mapCommentRow(r, user.id, attMap, likedSet);
    const totalReplies = replyTotalByRoot.get(item.id) || 0;
    const previewRows = replyRowsByRoot.get(item.id) || [];
    item.replyCount = totalReplies;
    item.replies = previewRows.map((rr) => mapCommentRow(rr, user.id, attMap, likedSet));
    item.hasMoreReplies = totalReplies > previewRows.length;
    return item;
  });

  const isSubscribed = Boolean(
    db
      .prepare('SELECT 1 FROM discussion_subscriptions WHERE user_id = ? AND target_type = ? AND target_id = ?')
      .get(user.id, resolved.targetType, resolved.targetId)
  );

  return {
    targetType: resolved.targetType,
    targetId: resolved.targetId,
    courseId: resolved.courseId,
    totalTopLevel,
    totalCount,
    page,
    limit,
    hasMore: offset + rootRows.length < totalTopLevel,
    sort,
    isSubscribed,
    items,
  };
}

export function listRepliesForUser(
  user: AuthUser,
  rootCommentId: string,
  options: { page?: number; limit?: number } = {}
): CommentRepliesResponse {
  const root = db
    .prepare('SELECT id, target_type, target_id FROM comments WHERE id = ? AND root_comment_id IS NULL')
    .get(rootCommentId) as { id: string; target_type: CommentTargetType; target_id: string } | undefined;
  if (!root) throw new HttpError(404, '根评论不存在', 'NOT_FOUND');

  // Enforce target access & exam-in-progress lock!
  resolveDiscussionTarget(user, { targetType: root.target_type, targetId: root.target_id });

  const page = Math.max(1, Number(options.page) || 1);
  const limit = Math.max(1, Math.min(50, Number(options.limit) || 20));
  const offset = (page - 1) * limit;

  const total = Number(
    (
      db
        .prepare("SELECT COUNT(*) AS c FROM comments WHERE root_comment_id = ? AND status = 'active'")
        .get(rootCommentId) as { c: number }
    )?.c || 0
  );

  const rows = db
    .prepare(`
      SELECT
        c.*,
        au.display_name AS author_display_name, au.role AS author_role, au.avatar_url AS author_avatar_url,
        ru.display_name AS reply_to_display_name, ru.role AS reply_to_role, ru.avatar_url AS reply_to_avatar_url
      FROM comments c
      LEFT JOIN users au ON au.id = c.author_user_id
      LEFT JOIN users ru ON ru.id = c.reply_to_user_id
      WHERE c.root_comment_id = ? AND c.status = 'active'
      ORDER BY c.created_at ASC
      LIMIT ? OFFSET ?
    `)
    .all(rootCommentId, limit, offset) as Array<Record<string, unknown>>;

  const ids = rows.map((r) => String(r.id));
  const attMap = hydrateAttachmentsByCommentIds(ids);
  const likedSet = hydrateLikedSet(user.id, ids);

  return {
    rootCommentId,
    total,
    page,
    limit,
    hasMore: offset + rows.length < total,
    items: rows.map((r) => mapCommentRow(r, user.id, attMap, likedSet)),
  };
}

export function getBatchCommentCountsForUser(
  user: AuthUser,
  params: { targetType: CommentTargetType; targetIds: string[]; examId?: string }
): Record<string, number> {
  const out: Record<string, number> = {};
  const rawIds = Array.isArray(params.targetIds)
    ? Array.from(new Set(params.targetIds.map((x) => String(x || '').trim()).filter(Boolean))).slice(0, 200)
    : [];
  if (rawIds.length === 0) return out;

  // Map each requested ID to its canonical targetId (skipping locked or unauthorized targets silently as 0)
  const canonicalByRaw = new Map<string, string>();
  const canonicalIds = new Set<string>();
  for (const rid of rawIds) {
    out[rid] = 0;
    try {
      const res = resolveDiscussionTarget(user, {
        targetType: params.targetType,
        targetId: rid,
        examId: params.targetType === 'paper' ? params.examId : undefined,
      });
      canonicalByRaw.set(rid, res.targetId);
      canonicalIds.add(res.targetId);
    } catch {
      // locked during exam or unauthorized -> stays 0
    }
  }

  if (canonicalIds.size === 0) return out;
  const cList = Array.from(canonicalIds);
  const placeholders = cList.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT target_id, COUNT(*) AS c
       FROM comments
       WHERE target_type = ? AND target_id IN (${placeholders}) AND status = 'active'
       GROUP BY target_id`
    )
    .all(params.targetType, ...cList) as Array<{ target_id: string; c: number }>;

  const countMap = new Map(rows.map((r) => [String(r.target_id), Number(r.c || 0)]));
  for (const [rawId, canId] of canonicalByRaw.entries()) {
    out[rawId] = countMap.get(canId) || 0;
  }
  return out;
}

export function createCommentForUser(user: AuthUser, payload: CommentCreatePayload): CommentItem {
  assertNotCommentMuted(user);
  const resolved = resolveDiscussionTarget(user, {
    targetType: payload.targetType,
    targetId: payload.targetId,
    examId: payload.examId,
  });

  const idemKey = payload.idempotencyKey ? String(payload.idempotencyKey).trim().slice(0, 120) : null;
  if (idemKey) {
    const existing = db
      .prepare('SELECT id FROM comments WHERE author_user_id = ? AND idempotency_key = ? LIMIT 1')
      .get(user.id, idemKey) as { id: string } | undefined;
    if (existing) {
      return getHydratedCommentById(user.id, existing.id);
    }
  }

  checkPostRateLimit(user.id);

  const content = String(payload.content || '').trim();
  const attachmentIds = Array.isArray(payload.attachmentIds)
    ? Array.from(new Set(payload.attachmentIds.map((x) => String(x || '').trim()).filter(Boolean)))
    : [];

  if (!content && attachmentIds.length === 0) {
    throw new HttpError(400, '评论内容和图片不能同时为空', 'EMPTY_COMMENT');
  }
  if (Array.from(content).length > COMMENT_LIMITS.maxContentChars) {
    throw new HttpError(400, `评论长度不能超过 ${COMMENT_LIMITS.maxContentChars} 个字符`, 'COMMENT_TOO_LONG');
  }
  if (attachmentIds.length > COMMENT_LIMITS.maxAttachments) {
    throw new HttpError(400, `单条评论最多上传 ${COMMENT_LIMITS.maxAttachments} 张图片`, 'TOO_MANY_ATTACHMENTS');
  }

  // Validate parent/root relationship (MUST belong to the exact same discussion target!)
  let rootCommentId: string | null = null;
  let parentCommentId: string | null = null;
  let replyToUserId: string | null = null;
  let isReplyToReply = false;
  let rootAuthorUserId: string | null = null;

  if (payload.parentCommentId) {
    const parent = db
      .prepare('SELECT id, target_type, target_id, author_user_id, root_comment_id, status FROM comments WHERE id = ?')
      .get(payload.parentCommentId) as
      | {
          id: string;
          target_type: string;
          target_id: string;
          author_user_id: string;
          root_comment_id: string | null;
          status: string;
        }
      | undefined;
    if (!parent || parent.status !== 'active') {
      throw new HttpError(404, '回复的目标评论不存在或已被删除', 'PARENT_NOT_FOUND');
    }
    if (parent.target_type !== resolved.targetType || parent.target_id !== resolved.targetId) {
      throw new HttpError(400, '不能跨讨论区回复评论', 'CROSS_TARGET_REPLY_FORBIDDEN');
    }
    parentCommentId = parent.id;
    replyToUserId = parent.author_user_id;
    if (parent.root_comment_id) {
      rootCommentId = parent.root_comment_id;
      isReplyToReply = true;
      const rootRow = db
        .prepare('SELECT author_user_id FROM comments WHERE id = ?')
        .get(parent.root_comment_id) as { author_user_id?: string } | undefined;
      rootAuthorUserId = rootRow?.author_user_id || null;
    } else {
      rootCommentId = parent.id;
      rootAuthorUserId = parent.author_user_id;
    }
  }

  // Verify ALL attachments belong to this uploader, match this target, and are currently unattached (`temp`)
  if (attachmentIds.length > 0) {
    const placeholders = attachmentIds.map(() => '?').join(',');
    const attRows = db
      .prepare(`SELECT id, uploader_user_id, target_type, target_id, status FROM comment_attachments WHERE id IN (${placeholders})`)
      .all(...attachmentIds) as Array<{
      id: string;
      uploader_user_id: string;
      target_type: string;
      target_id: string;
      status: string;
    }>;
    if (attRows.length !== attachmentIds.length) {
      throw new HttpError(400, '包含无效或已过期的图片附件', 'INVALID_ATTACHMENT');
    }
    for (const a of attRows) {
      if (a.uploader_user_id !== user.id) {
        throw new HttpError(403, '禁止引用其他用户上传的图片附件', 'ATTACHMENT_FORBIDDEN');
      }
      if (a.status !== 'temp') {
        throw new HttpError(400, '图片附件已绑定到其他评论', 'ATTACHMENT_ALREADY_USED');
      }
      if (a.target_type !== resolved.targetType || a.target_id !== resolved.targetId) {
        throw new HttpError(400, '图片附件与当前讨论目标不匹配', 'ATTACHMENT_TARGET_MISMATCH');
      }
    }
  }

  const commentId = uid();
  const now = nowIso();
  const snippet = content || `[图片 × ${attachmentIds.length}]`;

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO comments (
        id, target_type, target_id, course_id, author_user_id,
        root_comment_id, parent_comment_id, reply_to_user_id,
        content, status, like_count, reply_count, is_pinned, idempotency_key,
        created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, 0, 0, ?, ?, ?, NULL)
    `).run(
      commentId,
      resolved.targetType,
      resolved.targetId,
      resolved.courseId,
      user.id,
      rootCommentId,
      parentCommentId,
      replyToUserId,
      content,
      idemKey,
      now,
      now
    );

    if (attachmentIds.length > 0) {
      const stmt = db.prepare("UPDATE comment_attachments SET comment_id = ?, status = 'attached' WHERE id = ? AND uploader_user_id = ?");
      for (const aid of attachmentIds) {
        stmt.run(commentId, aid, user.id);
      }
    }

    if (rootCommentId) {
      db.prepare('UPDATE comments SET reply_count = reply_count + 1, updated_at = ? WHERE id = ?').run(now, rootCommentId);
    }
  });

  // Trigger notifications cleanly (never self, deduplicated)
  const notifiedUsers = new Set<string>([user.id]);
  if (replyToUserId && !notifiedUsers.has(replyToUserId)) {
    notifiedUsers.add(replyToUserId);
    createNotification({
      recipientUserId: replyToUserId,
      actorUserId: user.id,
      type: isReplyToReply ? 'reply_to_reply' : 'comment_reply',
      targetType: resolved.targetType,
      targetId: resolved.targetId,
      courseId: resolved.courseId,
      commentId,
      relatedCommentId: parentCommentId,
      snippet,
      dedupeKey: `reply:${commentId}:${replyToUserId}`,
    });
  }
  if (rootAuthorUserId && !notifiedUsers.has(rootAuthorUserId)) {
    notifiedUsers.add(rootAuthorUserId);
    createNotification({
      recipientUserId: rootAuthorUserId,
      actorUserId: user.id,
      type: 'comment_reply',
      targetType: resolved.targetType,
      targetId: resolved.targetId,
      courseId: resolved.courseId,
      commentId,
      relatedCommentId: rootCommentId,
      snippet,
      dedupeKey: `root_reply:${commentId}:${rootAuthorUserId}`,
    });
  }
  // Notify users who explicitly subscribed to this question/paper discussion (root comments only to prevent spam)
  if (!rootCommentId) {
    const subs = db
      .prepare('SELECT user_id FROM discussion_subscriptions WHERE target_type = ? AND target_id = ?')
      .all(resolved.targetType, resolved.targetId) as Array<{ user_id: string }>;
    for (const s of subs) {
      if (notifiedUsers.has(s.user_id)) continue;
      notifiedUsers.add(s.user_id);
      createNotification({
        recipientUserId: s.user_id,
        actorUserId: user.id,
        type: 'followed_new_comment',
        targetType: resolved.targetType,
        targetId: resolved.targetId,
        courseId: resolved.courseId,
        commentId,
        snippet,
        dedupeKey: `sub:${commentId}:${s.user_id}`,
      });
    }
  }

  return getHydratedCommentById(user.id, commentId);
}

function getHydratedCommentById(viewerUserId: string, commentId: string): CommentItem {
  const row = db
    .prepare(`
      SELECT
        c.*,
        au.display_name AS author_display_name, au.role AS author_role, au.avatar_url AS author_avatar_url,
        ru.display_name AS reply_to_display_name, ru.role AS reply_to_role, ru.avatar_url AS reply_to_avatar_url
      FROM comments c
      LEFT JOIN users au ON au.id = c.author_user_id
      LEFT JOIN users ru ON ru.id = c.reply_to_user_id
      WHERE c.id = ?
    `)
    .get(commentId) as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, '评论不存在', 'NOT_FOUND');
  const attMap = hydrateAttachmentsByCommentIds([commentId]);
  const likedSet = hydrateLikedSet(viewerUserId, [commentId]);
  const item = mapCommentRow(row, viewerUserId, attMap, likedSet);
  if (!item.rootCommentId) {
    item.replies = [];
    item.hasMoreReplies = false;
  }
  return item;
}

export function deleteCommentForUser(user: AuthUser, commentId: string): { ok: true; softDeleted: boolean } {
  const row = db
    .prepare('SELECT id, author_user_id, root_comment_id, status FROM comments WHERE id = ?')
    .get(commentId) as
    | { id: string; author_user_id: string; root_comment_id: string | null; status: string }
    | undefined;
  if (!row) throw new HttpError(404, '评论不存在', 'NOT_FOUND');
  if (row.author_user_id !== user.id && user.role !== 'admin') {
    throw new HttpError(403, '无权删除其他用户的评论', 'FORBIDDEN');
  }
  if (row.status === 'deleted') {
    return { ok: true, softDeleted: true };
  }

  const now = nowIso();
  const hasActiveChildren =
    !row.root_comment_id &&
    Boolean(
      db.prepare("SELECT 1 FROM comments WHERE root_comment_id = ? AND status = 'active' LIMIT 1").get(commentId)
    );

  // Soft-delete preserving parent slot if active replies exist (NEVER delete other users' replies!)
  withDbRetry(() => {
    db.prepare(
      "UPDATE comments SET status = 'deleted', content = '', deleted_at = ?, updated_at = ? WHERE id = ?"
    ).run(now, now, commentId);

    if (row.root_comment_id) {
      db.prepare(
        'UPDATE comments SET reply_count = MAX(0, reply_count - 1), updated_at = ? WHERE id = ?'
      ).run(now, row.root_comment_id);
    }

    // Mark attachments deleted & remove disk files cleanly
    const atts = db
      .prepare('SELECT id, file_path, thumb_path FROM comment_attachments WHERE comment_id = ?')
      .all(commentId) as Array<{ id: string; file_path: string; thumb_path: string }>;
    for (const a of atts) {
      for (const rel of [a.file_path, a.thumb_path]) {
        if (!rel) continue;
        const full = path.join(COMMENTS_MEDIA_DIR, path.basename(rel));
        try {
          if (fs.existsSync(full)) fs.unlinkSync(full);
        } catch {
          // ignore
        }
      }
    }
    db.prepare("UPDATE comment_attachments SET status = 'deleted' WHERE comment_id = ?").run(commentId);
  });

  return { ok: true, softDeleted: hasActiveChildren };
}

export function toggleCommentLikeForUser(
  user: AuthUser,
  commentId: string
): { ok: true; commentId: string; liked: boolean; likeCount: number } {
  const row = db
    .prepare('SELECT id, target_type, target_id, course_id, author_user_id, root_comment_id, content, status FROM comments WHERE id = ?')
    .get(commentId) as
    | {
        id: string;
        target_type: CommentTargetType;
        target_id: string;
        course_id: string | null;
        author_user_id: string;
        root_comment_id: string | null;
        content: string;
        status: string;
      }
    | undefined;
  if (!row || row.status !== 'active') throw new HttpError(404, '评论不存在或已删除', 'NOT_FOUND');

  // Verify access & exam-in-progress lock!
  resolveDiscussionTarget(user, { targetType: row.target_type, targetId: row.target_id });

  const exists = db
    .prepare('SELECT 1 FROM comment_likes WHERE comment_id = ? AND user_id = ?')
    .get(commentId, user.id);

  let liked = false;
  withDbRetry(() => {
    if (exists) {
      db.prepare('DELETE FROM comment_likes WHERE comment_id = ? AND user_id = ?').run(commentId, user.id);
      liked = false;
    } else {
      db.prepare('INSERT OR IGNORE INTO comment_likes (comment_id, user_id, created_at) VALUES (?, ?, ?)').run(
        commentId,
        user.id,
        nowIso()
      );
      liked = true;
    }
    const cnt = Number(
      (db.prepare('SELECT COUNT(*) AS c FROM comment_likes WHERE comment_id = ?').get(commentId) as { c: number })?.c ||
        0
    );
    db.prepare('UPDATE comments SET like_count = ? WHERE id = ?').run(cnt, commentId);
  });

  const updatedCount = Number(
    (db.prepare('SELECT like_count FROM comments WHERE id = ?').get(commentId) as { like_count: number })?.like_count || 0
  );

  if (liked && row.author_user_id !== user.id) {
    // Dedupe key ensures toggling like/unlike repeatedly NEVER floods recipient with duplicate notifications!
    createNotification({
      recipientUserId: row.author_user_id,
      actorUserId: user.id,
      type: row.root_comment_id ? 'reply_like' : 'comment_like',
      targetType: row.target_type,
      targetId: row.target_id,
      courseId: row.course_id,
      commentId: row.id,
      snippet: row.content || '[图片评论]',
      dedupeKey: `like:${row.id}:${user.id}`,
    });
  }

  return { ok: true, commentId, liked, likeCount: updatedCount };
}

export function reportCommentForUser(
  user: AuthUser,
  commentId: string,
  params: { reason: CommentReportReason; detail?: string }
): { ok: true; reportId: string } {
  const validReasons: CommentReportReason[] = [
    'spam',
    'harassment',
    'irrelevant',
    'inappropriate_image',
    'privacy_leak',
    'other',
  ];
  const reason: CommentReportReason = validReasons.includes(params.reason) ? params.reason : 'other';
  const row = db
    .prepare('SELECT id, target_type, target_id, status FROM comments WHERE id = ?')
    .get(commentId) as
    | { id: string; target_type: CommentTargetType; target_id: string; status: string }
    | undefined;
  if (!row || row.status !== 'active') throw new HttpError(404, '评论不存在或已删除', 'NOT_FOUND');

  resolveDiscussionTarget(user, { targetType: row.target_type, targetId: row.target_id });

  // Prevent duplicate open report by same user on same comment
  const dup = db
    .prepare("SELECT id FROM comment_reports WHERE comment_id = ? AND reporter_user_id = ? AND status = 'open' LIMIT 1")
    .get(commentId, user.id) as { id: string } | undefined;
  if (dup) return { ok: true, reportId: dup.id };

  const reportId = uid();
  withDbRetry(() => {
    db.prepare(`
      INSERT INTO comment_reports (id, comment_id, reporter_user_id, reason, detail, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'open', ?)
    `).run(reportId, commentId, user.id, reason, String(params.detail || '').trim().slice(0, 400), nowIso());
  });

  return { ok: true, reportId };
}

export function toggleDiscussionSubscriptionForUser(
  user: AuthUser,
  params: { targetType: CommentTargetType; targetId?: string; examId?: string }
): { ok: true; isSubscribed: boolean; targetType: CommentTargetType; targetId: string } {
  const resolved = resolveDiscussionTarget(user, params);
  const exists = db
    .prepare('SELECT 1 FROM discussion_subscriptions WHERE user_id = ? AND target_type = ? AND target_id = ?')
    .get(user.id, resolved.targetType, resolved.targetId);

  let isSubscribed = false;
  withDbRetry(() => {
    if (exists) {
      db.prepare('DELETE FROM discussion_subscriptions WHERE user_id = ? AND target_type = ? AND target_id = ?').run(
        user.id,
        resolved.targetType,
        resolved.targetId
      );
      isSubscribed = false;
    } else {
      db.prepare(
        'INSERT OR IGNORE INTO discussion_subscriptions (user_id, target_type, target_id, course_id, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(user.id, resolved.targetType, resolved.targetId, resolved.courseId, nowIso());
      isSubscribed = true;
    }
  });
  return { ok: true, isSubscribed, targetType: resolved.targetType, targetId: resolved.targetId };
}

// ===== ADMIN MODERATION =====

function lookupTargetTitleForAdmin(targetType: CommentTargetType, targetId: string): string {
  if (targetType === 'question') {
    const q = db.prepare('SELECT stem FROM questions WHERE id = ?').get(targetId) as { stem?: string } | undefined;
    const s = String(q?.stem || '').replace(/\s+/g, ' ').trim();
    return s ? s.slice(0, 48) + (s.length > 48 ? '…' : '') : `题目 ${targetId.slice(0, 8)}`;
  }
  if (targetId.startsWith('tpl:')) {
    const tplId = targetId.slice(4).split(':v:')[0];
    const t = db.prepare('SELECT title FROM exam_templates WHERE id = ?').get(tplId) as { title?: string } | undefined;
    return t?.title || `试卷 ${tplId.slice(0, 8)}`;
  }
  return `试卷 ${targetId.slice(0, 12)}`;
}

export function adminListComments(filters: {
  courseId?: string;
  userId?: string;
  targetType?: 'all' | CommentTargetType;
  targetId?: string;
  status?: 'all' | CommentStatus;
  keyword?: string;
  limit?: number;
} = {}): AdminCommentModerationItem[] {
  const conds: string[] = ['1=1'];
  const params: Array<string | number> = [];
  if (filters.courseId && filters.courseId !== 'all') {
    conds.push('c.course_id = ?');
    params.push(filters.courseId);
  }
  if (filters.userId && filters.userId !== 'all') {
    conds.push('c.author_user_id = ?');
    params.push(filters.userId);
  }
  if (filters.targetType && filters.targetType !== 'all') {
    conds.push('c.target_type = ?');
    params.push(filters.targetType);
  }
  if (filters.targetId?.trim()) {
    conds.push('c.target_id LIKE ?');
    params.push(`%${filters.targetId.trim()}%`);
  }
  if (filters.status && filters.status !== 'all') {
    conds.push('c.status = ?');
    params.push(filters.status);
  }
  if (filters.keyword?.trim()) {
    conds.push('(c.content LIKE ? OR u.display_name LIKE ? OR u.username LIKE ?)');
    const pat = `%${filters.keyword.trim()}%`;
    params.push(pat, pat, pat);
  }

  const limit = Math.max(1, Math.min(100, Number(filters.limit) || 50));
  const rows = db
    .prepare(`
      SELECT
        c.*,
        u.username AS author_username, u.display_name AS author_display_name, u.role AS author_role,
        u.avatar_url AS author_avatar_url, u.comment_muted_until AS author_muted_until,
        COALESCE(co.name, '') AS course_name,
        (SELECT COUNT(*) FROM comment_reports cr WHERE cr.comment_id = c.id AND cr.status = 'open') AS open_report_count
      FROM comments c
      LEFT JOIN users u ON u.id = c.author_user_id
      LEFT JOIN courses co ON co.id = c.course_id
      WHERE ${conds.join(' AND ')}
      ORDER BY c.created_at DESC
      LIMIT ?
    `)
    .all(...params, limit) as Array<Record<string, unknown>>;

  const attMap = hydrateAttachmentsByCommentIds(rows.map((r) => String(r.id)));
  return rows.map((r) => {
    const id = String(r.id);
    const tType = String(r.target_type) as CommentTargetType;
    const tId = String(r.target_id);
    return {
      id,
      targetType: tType,
      targetId: tId,
      targetTitle: lookupTargetTitleForAdmin(tType, tId),
      courseId: r.course_id ? String(r.course_id) : null,
      courseName: String(r.course_name || '未分类'),
      author: {
        id: String(r.author_user_id),
        username: String(r.author_username || ''),
        displayName: String(r.author_display_name || '用户'),
        role: String(r.author_role || 'student') === 'admin' ? 'admin' : 'student',
        avatarUrl: r.author_avatar_url ? String(r.author_avatar_url) : null,
        commentMutedUntil: r.author_muted_until ? String(r.author_muted_until) : null,
      },
      content: String(r.content || ''),
      status: String(r.status) as CommentStatus,
      isPinned: Boolean(r.is_pinned),
      likeCount: Number(r.like_count || 0),
      replyCount: Number(r.reply_count || 0),
      openReportCount: Number(r.open_report_count || 0),
      attachments: attMap.get(id) || [],
      createdAt: String(r.created_at),
    };
  });
}

export function adminListReports(status: 'open' | 'all' = 'open'): AdminCommentReportItem[] {
  const where = status === 'open' ? "WHERE cr.status = 'open'" : '';
  const rows = db
    .prepare(`
      SELECT
        cr.*,
        c.status AS comment_status, c.content AS comment_content, c.target_type, c.target_id, c.course_id,
        c.author_user_id,
        au.username AS author_username, au.display_name AS author_display_name, au.role AS author_role,
        au.avatar_url AS author_avatar_url, au.comment_muted_until AS author_muted_until,
        ru.username AS reporter_username, ru.display_name AS reporter_display_name, ru.role AS reporter_role,
        ru.avatar_url AS reporter_avatar_url,
        COALESCE(co.name, '') AS course_name
      FROM comment_reports cr
      JOIN comments c ON c.id = cr.comment_id
      LEFT JOIN users au ON au.id = c.author_user_id
      LEFT JOIN users ru ON ru.id = cr.reporter_user_id
      LEFT JOIN courses co ON co.id = c.course_id
      ${where}
      ORDER BY cr.created_at DESC
      LIMIT 100
    `)
    .all() as Array<Record<string, unknown>>;

  const attMap = hydrateAttachmentsByCommentIds(rows.map((r) => String(r.comment_id)));
  return rows.map((r) => {
    const cid = String(r.comment_id);
    const tType = String(r.target_type) as CommentTargetType;
    const tId = String(r.target_id);
    return {
      id: String(r.id),
      commentId: cid,
      commentStatus: String(r.comment_status) as CommentStatus,
      commentContent: String(r.comment_content || ''),
      commentAttachments: attMap.get(cid) || [],
      commentAuthor: {
        id: String(r.author_user_id),
        username: String(r.author_username || ''),
        displayName: String(r.author_display_name || '用户'),
        role: String(r.author_role || 'student') === 'admin' ? 'admin' : 'student',
        avatarUrl: r.author_avatar_url ? String(r.author_avatar_url) : null,
        commentMutedUntil: r.author_muted_until ? String(r.author_muted_until) : null,
      },
      reporter: {
        id: String(r.reporter_user_id),
        username: String(r.reporter_username || ''),
        displayName: String(r.reporter_display_name || '用户'),
        role: String(r.reporter_role || 'student') === 'admin' ? 'admin' : 'student',
        avatarUrl: r.reporter_avatar_url ? String(r.reporter_avatar_url) : null,
      },
      targetType: tType,
      targetId: tId,
      targetTitle: lookupTargetTitleForAdmin(tType, tId),
      courseId: r.course_id ? String(r.course_id) : null,
      courseName: String(r.course_name || '未分类'),
      reason: String(r.reason) as CommentReportReason,
      detail: String(r.detail || ''),
      status: String(r.status) as AdminCommentReportItem['status'],
      handleNote: String(r.handle_note || ''),
      createdAt: String(r.created_at),
      handledAt: r.handled_at ? String(r.handled_at) : null,
    };
  });
}

export function adminModerateComment(
  admin: AuthUser,
  commentId: string,
  action: 'hide' | 'restore' | 'pin' | 'unpin',
  note = ''
): { ok: true; status: CommentStatus; isPinned: boolean } {
  const row = db
    .prepare('SELECT id, author_user_id, root_comment_id, status, is_pinned FROM comments WHERE id = ?')
    .get(commentId) as
    | { id: string; author_user_id: string; root_comment_id: string | null; status: CommentStatus; is_pinned: number }
    | undefined;
  if (!row) throw new HttpError(404, '评论不存在', 'NOT_FOUND');

  const now = nowIso();
  let nextStatus: CommentStatus = row.status;
  let nextPinned = Boolean(row.is_pinned);

  if (action === 'hide') nextStatus = 'hidden';
  else if (action === 'restore') nextStatus = 'active';
  else if (action === 'pin') nextPinned = true;
  else if (action === 'unpin') nextPinned = false;

  withDbRetry(() => {
    db.prepare('UPDATE comments SET status = ?, is_pinned = ?, updated_at = ? WHERE id = ?').run(
      nextStatus,
      nextPinned ? 1 : 0,
      now,
      commentId
    );
    if (row.root_comment_id && (action === 'hide' || action === 'restore')) {
      const activeReplies = Number(
        (
          db
            .prepare("SELECT COUNT(*) AS c FROM comments WHERE root_comment_id = ? AND status = 'active'")
            .get(row.root_comment_id) as { c: number }
        )?.c || 0
      );
      db.prepare('UPDATE comments SET reply_count = ? WHERE id = ?').run(activeReplies, row.root_comment_id);
    }
  });

  logSecurityAudit({
    eventType: 'admin.comment.moderated',
    actorUserId: admin.id,
    actorUsername: admin.username,
    targetUserId: row.author_user_id,
    status: 'success',
    detail: { commentId, action, note },
  });

  return { ok: true, status: nextStatus, isPinned: nextPinned };
}

export function adminHandleReport(
  admin: AuthUser,
  reportId: string,
  params: { decision: 'hide_comment' | 'dismiss'; note?: string }
): { ok: true } {
  const rep = db
    .prepare(
      `SELECT cr.id, cr.comment_id, cr.reporter_user_id, c.target_type, c.target_id, c.course_id
       FROM comment_reports cr JOIN comments c ON c.id = cr.comment_id
       WHERE cr.id = ?`
    )
    .get(reportId) as
    | {
        id: string;
        comment_id: string;
        reporter_user_id: string;
        target_type: CommentTargetType;
        target_id: string;
        course_id: string | null;
      }
    | undefined;
  if (!rep) throw new HttpError(404, '举报记录不存在', 'NOT_FOUND');

  const now = nowIso();
  const note = String(params.note || '').trim().slice(0, 300);
  const nextStatus = params.decision === 'hide_comment' ? 'resolved_hidden' : 'resolved_dismissed';

  if (params.decision === 'hide_comment') {
    adminModerateComment(admin, rep.comment_id, 'hide', note);
  }

  withDbRetry(() => {
    db.prepare(
      'UPDATE comment_reports SET status = ?, handled_by_user_id = ?, handle_note = ?, handled_at = ? WHERE id = ?'
    ).run(nextStatus, admin.id, note, now, reportId);
  });

  createNotification({
    recipientUserId: rep.reporter_user_id,
    actorUserId: admin.id,
    type: 'report_handled',
    targetType: rep.target_type,
    targetId: rep.target_id,
    courseId: rep.course_id,
    commentId: rep.comment_id,
    snippet:
      params.decision === 'hide_comment'
        ? `管理员已处理你的举报并隐藏该违规评论${note ? `：${note}` : ''}`
        : `管理员已审核你的举报${note ? `：${note}` : '，暂未发现违规'}`,
    dedupeKey: `report_handled:${reportId}`,
  });

  logSecurityAudit({
    eventType: 'admin.comment.report_handled',
    actorUserId: admin.id,
    actorUsername: admin.username,
    targetUserId: rep.reporter_user_id,
    status: 'success',
    detail: { reportId, commentId: rep.comment_id, decision: params.decision, note },
  });

  return { ok: true };
}

export function adminSetUserCommentMute(
  admin: AuthUser,
  targetUserId: string,
  params: { muteHours: number; reason?: string }
): { ok: true; commentMutedUntil: string | null } {
  const target = db
    .prepare('SELECT id, username, role FROM users WHERE id = ?')
    .get(targetUserId) as { id: string; username: string; role: string } | undefined;
  if (!target) throw new HttpError(404, '目标用户不存在', 'NOT_FOUND');
  if (target.role === 'admin') {
    throw new HttpError(400, '不能禁言管理员账号', 'CANNOT_MUTE_ADMIN');
  }

  const hours = Number(params.muteHours || 0);
  const mutedUntil = hours > 0 ? new Date(Date.now() + hours * 3600 * 1000).toISOString() : null;
  const reason = mutedUntil ? String(params.reason || '').trim().slice(0, 200) : '';

  withDbRetry(() => {
    db.prepare('UPDATE users SET comment_muted_until = ?, comment_mute_reason = ?, updated_at = ? WHERE id = ?').run(
      mutedUntil,
      reason,
      nowIso(),
      targetUserId
    );
  });

  logSecurityAudit({
    eventType: 'admin.user.comment_mute',
    actorUserId: admin.id,
    actorUsername: admin.username,
    targetUserId,
    status: 'success',
    detail: { muteHours: hours, mutedUntil, reason },
  });

  return { ok: true, commentMutedUntil: mutedUntil };
}
