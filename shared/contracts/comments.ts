import type { UserRole } from './auth.ts';

export type CommentTargetType = 'question' | 'paper';
export type CommentSortMode = 'latest' | 'hot';
export type CommentStatus = 'active' | 'deleted' | 'hidden';
export type CommentReportReason =
  | 'spam'
  | 'harassment'
  | 'irrelevant'
  | 'inappropriate_image'
  | 'privacy_leak'
  | 'other';

export type CommentReportStatus = 'open' | 'resolved_hidden' | 'resolved_dismissed';

export type NotificationType =
  | 'comment_reply'
  | 'reply_to_reply'
  | 'comment_like'
  | 'reply_like'
  | 'report_handled'
  | 'followed_new_comment';

export const COMMENT_LIMITS = {
  maxContentChars: 2000,
  maxAttachments: 9,
  maxAttachmentBytes: 8 * 1024 * 1024, // 8 MB per uploaded image
  maxAvatarBytes: 5 * 1024 * 1024, // 5 MB raw avatar upload
} as const;

/**
 * Strictly public author identity shown in comment sections.
 * NEVER exposes login username, school, major, email, password metadata, or internal stats.
 */
export interface CommentAuthorPublic {
  id: string;
  displayName: string;
  role: UserRole;
  avatarUrl: string | null;
}

export interface CommentAttachmentItem {
  id: string;
  url: string;
  thumbnailUrl: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  sizeBytes: number;
}

export interface CommentItem {
  id: string;
  targetType: CommentTargetType;
  targetId: string;
  courseId: string | null;
  author: CommentAuthorPublic;
  rootCommentId: string | null;
  parentCommentId: string | null;
  replyToUser: CommentAuthorPublic | null;
  content: string;
  status: CommentStatus;
  attachments: CommentAttachmentItem[];
  likeCount: number;
  replyCount: number;
  isLikedByMe: boolean;
  isPinned: boolean;
  isMine: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  /** Preview replies (2-level flat Douyin-style thread) populated on root comments */
  replies?: CommentItem[];
  hasMoreReplies?: boolean;
}

export interface CommentListResponse {
  targetType: CommentTargetType;
  targetId: string;
  courseId: string | null;
  totalTopLevel: number;
  totalCount: number;
  page: number;
  limit: number;
  hasMore: boolean;
  sort: CommentSortMode;
  isSubscribed: boolean;
  items: CommentItem[];
}

export interface CommentRepliesResponse {
  rootCommentId: string;
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
  items: CommentItem[];
}

export interface CommentCreatePayload {
  targetType: CommentTargetType;
  targetId?: string;
  examId?: string;
  parentCommentId?: string | null;
  content?: string;
  attachmentIds?: string[];
  idempotencyKey?: string;
}

export interface NotificationItem {
  id: string;
  type: NotificationType;
  actor: CommentAuthorPublic | null;
  targetType: CommentTargetType;
  targetId: string;
  courseId: string | null;
  courseName: string;
  targetTitle: string;
  commentId: string | null;
  relatedCommentId: string | null;
  snippet: string;
  isTargetDeleted: boolean;
  isExamLocked: boolean;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationListResponse {
  unreadCount: number;
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
  items: NotificationItem[];
}

export interface AdminCommentModerationItem {
  id: string;
  targetType: CommentTargetType;
  targetId: string;
  targetTitle: string;
  courseId: string | null;
  courseName: string;
  author: CommentAuthorPublic & { username: string; commentMutedUntil: string | null };
  content: string;
  status: CommentStatus;
  isPinned: boolean;
  likeCount: number;
  replyCount: number;
  openReportCount: number;
  attachments: CommentAttachmentItem[];
  createdAt: string;
}

export interface AdminCommentReportItem {
  id: string;
  commentId: string;
  commentStatus: CommentStatus;
  commentContent: string;
  commentAttachments: CommentAttachmentItem[];
  commentAuthor: CommentAuthorPublic & { username: string; commentMutedUntil: string | null };
  reporter: CommentAuthorPublic & { username: string };
  targetType: CommentTargetType;
  targetId: string;
  targetTitle: string;
  courseId: string | null;
  courseName: string;
  reason: CommentReportReason;
  detail: string;
  status: CommentReportStatus;
  handleNote: string;
  createdAt: string;
  handledAt: string | null;
}
