import { api } from '../../shared/api/client';
import type {
  AdminCommentModerationItem,
  AdminCommentReportItem,
  CommentAttachmentItem,
  CommentCreatePayload,
  CommentItem,
  CommentListResponse,
  CommentRepliesResponse,
  CommentReportReason,
  CommentSortMode,
  CommentStatus,
  CommentTargetType,
  NotificationListResponse,
} from '../../../shared/contracts';

export const commentsApi = {
  list(params: {
    targetType: CommentTargetType;
    targetId?: string;
    examId?: string;
    sort?: CommentSortMode;
    page?: number;
    limit?: number;
    focusCommentId?: string;
  }): Promise<CommentListResponse> {
    const qs = new URLSearchParams();
    qs.set('targetType', params.targetType);
    if (params.targetId) qs.set('targetId', params.targetId);
    if (params.examId) qs.set('examId', params.examId);
    if (params.sort) qs.set('sort', params.sort);
    if (params.page) qs.set('page', String(params.page));
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.focusCommentId) qs.set('focusCommentId', params.focusCommentId);
    return api.get<CommentListResponse>(`/api/comments?${qs.toString()}`);
  },

  listReplies(rootId: string, params?: { page?: number; limit?: number }): Promise<CommentRepliesResponse> {
    const qs = new URLSearchParams();
    if (params?.page) qs.set('page', String(params.page));
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return api.get<CommentRepliesResponse>(`/api/comments/${encodeURIComponent(rootId)}/replies${suffix}`);
  },

  getCounts(payload: {
    targetType: CommentTargetType;
    targetIds?: string[];
    examId?: string;
  }): Promise<{ counts: Record<string, number> }> {
    return api.post<{ counts: Record<string, number> }>('/api/comments/counts', payload);
  },

  uploadAttachment(payload: {
    targetType: CommentTargetType;
    targetId?: string;
    examId?: string;
    imageDataUrl: string;
    thumbDataUrl?: string;
    width?: number | null;
    height?: number | null;
  }): Promise<{ attachment: CommentAttachmentItem }> {
    return api.post<{ attachment: CommentAttachmentItem }>('/api/comments/attachments', payload);
  },

  create(payload: CommentCreatePayload): Promise<{ comment: CommentItem }> {
    return api.post<{ comment: CommentItem }>('/api/comments', payload);
  },

  toggleLike(commentId: string): Promise<{ liked: boolean; likeCount: number }> {
    return api.post<{ liked: boolean; likeCount: number }>(
      `/api/comments/${encodeURIComponent(commentId)}/like`,
      {}
    );
  },

  remove(commentId: string): Promise<{ ok: boolean; softDeleted: boolean }> {
    return api.delete<{ ok: boolean; softDeleted: boolean }>(
      `/api/comments/${encodeURIComponent(commentId)}`
    );
  },

  report(
    commentId: string,
    payload: { reason: CommentReportReason; detail?: string }
  ): Promise<{ ok: boolean; reportId: string }> {
    return api.post<{ ok: boolean; reportId: string }>(
      `/api/comments/${encodeURIComponent(commentId)}/report`,
      payload
    );
  },

  toggleSubscription(payload: {
    targetType: CommentTargetType;
    targetId?: string;
    examId?: string;
  }): Promise<{ ok: boolean; isSubscribed: boolean }> {
    return api.post<{ ok: boolean; isSubscribed: boolean }>('/api/comments/subscriptions/toggle', payload);
  },

  adminList(params?: {
    courseId?: string;
    targetType?: 'all' | CommentTargetType;
    status?: 'all' | CommentStatus;
    keyword?: string;
    limit?: number;
  }): Promise<{ items: AdminCommentModerationItem[] }> {
    const qs = new URLSearchParams();
    if (params?.courseId) qs.set('courseId', params.courseId);
    if (params?.targetType && params.targetType !== 'all') qs.set('targetType', params.targetType);
    if (params?.status && params.status !== 'all') qs.set('status', params.status);
    if (params?.keyword) qs.set('keyword', params.keyword);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return api.get<{ items: AdminCommentModerationItem[] }>(`/api/comments/admin/list${suffix}`);
  },

  adminListReports(status: 'open' | 'all' = 'open'): Promise<{ items: AdminCommentReportItem[] }> {
    return api.get<{ items: AdminCommentReportItem[] }>(`/api/comments/admin/reports?status=${status}`);
  },

  adminModerate(
    commentId: string,
    payload: { action: 'hide' | 'restore' | 'pin' | 'unpin'; note?: string }
  ): Promise<{ ok: boolean; status: CommentStatus; isPinned: boolean }> {
    return api.patch<{ ok: boolean; status: CommentStatus; isPinned: boolean }>(
      `/api/comments/admin/${encodeURIComponent(commentId)}/moderate`,
      payload
    );
  },

  adminHandleReport(
    reportId: string,
    payload: { decision: 'hide_comment' | 'dismiss'; note?: string }
  ): Promise<{ ok: boolean; status: string }> {
    return api.post<{ ok: boolean; status: string }>(
      `/api/comments/admin/reports/${encodeURIComponent(reportId)}/handle`,
      payload
    );
  },

  adminMuteUser(
    userId: string,
    payload: { muteHours: number; reason?: string }
  ): Promise<{ ok: boolean; commentMutedUntil: string | null }> {
    return api.post<{ ok: boolean; commentMutedUntil: string | null }>(
      `/api/comments/admin/users/${encodeURIComponent(userId)}/mute`,
      payload
    );
  },
};

export const notificationsApi = {
  list(params?: {
    category?: 'all' | 'reply' | 'like' | 'system';
    unreadOnly?: boolean;
    page?: number;
    limit?: number;
  }): Promise<NotificationListResponse> {
    const qs = new URLSearchParams();
    if (params?.category) qs.set('category', params.category);
    if (params?.unreadOnly) qs.set('unreadOnly', '1');
    if (params?.page) qs.set('page', String(params.page));
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return api.get<NotificationListResponse>(`/api/notifications${suffix}`);
  },

  getUnreadCount(): Promise<{ unreadCount: number }> {
    return api.get<{ unreadCount: number }>('/api/notifications/unread-count');
  },

  markRead(id: string): Promise<{ ok: boolean; unreadCount: number }> {
    return api.post<{ ok: boolean; unreadCount: number }>(
      `/api/notifications/${encodeURIComponent(id)}/read`,
      {}
    );
  },

  markAllRead(): Promise<{ ok: boolean; unreadCount: number }> {
    return api.post<{ ok: boolean; unreadCount: number }>('/api/notifications/read-all', {});
  },
};
