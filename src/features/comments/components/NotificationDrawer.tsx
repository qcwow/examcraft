import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Bell,
  CheckCheck,
  Heart,
  Loader2,
  Lock,
  MessageSquare,
  ShieldAlert,
  X,
} from 'lucide-react';
import type { NotificationItem } from '../../../../shared/contracts';
import { UserAvatar } from '../../auth';
import { notificationsApi } from '../api';
import { formatRelativeCommentTime } from '../utils/imagePrepare';

interface NotificationDrawerProps {
  open: boolean;
  onClose: () => void;
  onUnreadCountChange: (count: number) => void;
  onNavigateToTarget: (item: NotificationItem) => void;
}

type CategoryTab = 'all' | 'reply' | 'like' | 'system';

const CATEGORY_TABS: Array<{ id: CategoryTab; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'reply', label: '回复' },
  { id: 'like', label: '点赞' },
  { id: 'system', label: '系统' },
];

function notificationActionText(item: NotificationItem): string {
  switch (item.type) {
    case 'comment_reply':
      return '回复了你的评论';
    case 'reply_to_reply':
      return '在楼中楼回复了你';
    case 'comment_like':
      return '赞了你的评论';
    case 'reply_like':
      return '赞了你的回复';
    case 'followed_new_comment':
      return '在你关注的讨论中发表了新评论';
    case 'report_handled':
      return '系统通知';
    default:
      return '新互动提醒';
  }
}

export const NotificationDrawer: React.FC<NotificationDrawerProps> = ({
  open,
  onClose,
  onUnreadCountChange,
  onNavigateToTarget,
}) => {
  const [category, setCategory] = useState<CategoryTab>('all');
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadNotifications = useCallback(
    async (nextPage: number, append: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const res = await notificationsApi.list({ category, page: nextPage, limit: 20 });
        setItems((prev) => (append ? [...prev, ...res.items] : res.items));
        setUnreadCount(res.unreadCount);
        setPage(res.page);
        setHasMore(res.hasMore);
        onUnreadCountChange(res.unreadCount);
      } catch (err) {
        setError(err instanceof Error ? err.message : '加载消息失败');
      } finally {
        setLoading(false);
      }
    },
    [category, onUnreadCountChange]
  );

  useEffect(() => {
    if (!open) return;
    void loadNotifications(1, false);
  }, [open, loadNotifications]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  const handleMarkAllRead = async () => {
    if (markingAll || unreadCount === 0) return;
    setMarkingAll(true);
    try {
      const res = await notificationsApi.markAllRead();
      setUnreadCount(res.unreadCount);
      onUnreadCountChange(res.unreadCount);
      const now = new Date().toISOString();
      setItems((prev) => prev.map((it) => (it.readAt ? it : { ...it, readAt: now })));
    } finally {
      setMarkingAll(false);
    }
  };

  const handleItemClick = async (item: NotificationItem) => {
    if (!item.readAt) {
      try {
        const res = await notificationsApi.markRead(item.id);
        setUnreadCount(res.unreadCount);
        onUnreadCountChange(res.unreadCount);
        setItems((prev) => prev.map((x) => (x.id === item.id ? { ...x, readAt: new Date().toISOString() } : x)));
      } catch {
        // non-blocking
      }
    }
    if (item.isExamLocked || item.isTargetDeleted) return;
    onNavigateToTarget(item);
    onClose();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[1310] flex justify-end bg-slate-950/40 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        data-testid="notification-drawer"
        className="flex h-full w-full max-w-md flex-col border-l border-slate-200/80 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3.5 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">互动消息</h2>
            {unreadCount > 0 && (
              <span className="rounded-full bg-rose-500 px-1.5 py-0.5 text-[10px] font-semibold text-white tabular-nums">
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleMarkAllRead()}
              disabled={markingAll || unreadCount === 0}
              className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium text-indigo-600 transition hover:bg-indigo-50 disabled:opacity-40 dark:text-indigo-400 dark:hover:bg-indigo-500/10"
            >
              <CheckCheck className="h-3.5 w-3.5" />
              <span>全部已读</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800"
              aria-label="关闭消息中心"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Category Filter Bar */}
        <div className="flex items-center gap-1 border-b border-slate-100 px-4 py-2 dark:border-slate-800">
          {CATEGORY_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setCategory(t.id)}
              className={`rounded-lg px-3 py-1 text-xs font-medium transition ${
                category === t.id
                  ? 'bg-indigo-50 text-indigo-600 dark:bg-indigo-500/20 dark:text-indigo-300'
                  : 'text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* List */}
        <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/80">
          {loading && items.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-14 text-slate-400">
              <Loader2 className="h-5 w-5 animate-spin text-indigo-500" />
              <span className="mt-2 text-xs">加载消息中...</span>
            </div>
          ) : error ? (
            <div className="p-4 text-xs text-rose-600 dark:text-rose-400">{error}</div>
          ) : items.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-full bg-slate-100 text-slate-400 dark:bg-slate-800">
                <Bell className="h-5 w-5" />
              </div>
              <p className="mt-3 text-xs font-medium text-slate-600 dark:text-slate-300">暂无消息通知</p>
              <p className="mt-1 text-[11px] text-slate-400">收到评论回复或点赞时会显示在这里</p>
            </div>
          ) : (
            <>
              {items.map((item) => {
                const isUnread = !item.readAt;
                const isLike = item.type === 'comment_like' || item.type === 'reply_like';
                const isSystem = item.type === 'report_handled';

                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => void handleItemClick(item)}
                    className={`flex w-full items-start gap-3 px-4 py-3 text-left transition ${
                      isUnread
                        ? 'bg-indigo-50/45 hover:bg-indigo-50/80 dark:bg-indigo-500/10 dark:hover:bg-indigo-500/15'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                    } ${item.isExamLocked || item.isTargetDeleted ? 'cursor-default opacity-80' : 'cursor-pointer'}`}
                  >
                    <div className="relative shrink-0 pt-0.5">
                      {item.actor ? (
                        <UserAvatar
                          userId={item.actor.id}
                          displayName={item.actor.displayName}
                          avatarUrl={item.actor.avatarUrl}
                          size="sm"
                        />
                      ) : (
                        <div className="flex h-8 w-8 items-center justify-center rounded-full bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300">
                          <ShieldAlert className="h-4 w-4" />
                        </div>
                      )}
                      <span
                        className={`absolute -right-0.5 -bottom-0.5 flex h-4 w-4 items-center justify-center rounded-full border border-white text-white dark:border-slate-900 ${
                          isLike ? 'bg-rose-500' : isSystem ? 'bg-amber-500' : 'bg-indigo-500'
                        }`}
                      >
                        {isLike ? (
                          <Heart className="h-2.5 w-2.5 fill-current" />
                        ) : (
                          <MessageSquare className="h-2.5 w-2.5" />
                        )}
                      </span>
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5 text-xs">
                          <span className="truncate font-semibold text-slate-800 dark:text-slate-100">
                            {item.actor?.displayName || '系统审核'}
                          </span>
                          <span className="shrink-0 text-slate-500 dark:text-slate-400">
                            {notificationActionText(item)}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {isUnread && <span className="h-2 w-2 rounded-full bg-rose-500" />}
                          <span className="text-[10px] text-slate-400">
                            {formatRelativeCommentTime(item.createdAt)}
                          </span>
                        </div>
                      </div>

                      {item.isExamLocked ? (
                        <div className="mt-1.5 inline-flex items-center gap-1 rounded-md bg-amber-50 px-2 py-1 text-[11px] text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                          <Lock className="h-3 w-3 shrink-0" />
                          <span>考试进行中，交卷后可查看评论内容</span>
                        </div>
                      ) : item.isTargetDeleted ? (
                        <p className="mt-1 text-xs italic text-slate-400">原评论或目标已删除</p>
                      ) : (
                        item.snippet && (
                          <p className="mt-1 line-clamp-2 rounded-lg bg-slate-100/80 px-2.5 py-1.5 text-xs text-slate-700 dark:bg-slate-800/80 dark:text-slate-300">
                            {item.snippet}
                          </p>
                        )
                      )}

                      <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-slate-400">
                        {item.courseName && (
                          <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                            {item.courseName}
                          </span>
                        )}
                        <span className="truncate">{item.targetTitle}</span>
                      </div>
                    </div>
                  </button>
                );
              })}

              {hasMore && (
                <div className="p-3 text-center">
                  <button
                    type="button"
                    onClick={() => void loadNotifications(page + 1, true)}
                    disabled={loading}
                    className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                  >
                    {loading ? '加载中...' : '加载更多消息'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
