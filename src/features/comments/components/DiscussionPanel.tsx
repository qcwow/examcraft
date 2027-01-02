import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  BellOff,
  CornerDownRight,
  Flag,
  Heart,
  ImagePlus,
  Loader2,
  MessageCircle,
  Pin,
  RefreshCw,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import type {
  CommentAttachmentItem,
  CommentItem,
  CommentReportReason,
  CommentSortMode,
  CommentTargetType,
} from '../../../../shared/contracts';
import { COMMENT_LIMITS } from '../../../../shared/contracts';
import { UserAvatar } from '../../auth';
import { getUserStorageItem, removeUserStorageItem, setUserStorageItem } from '../../../shared/storage/userStorage';
import { RichContent } from '../../../components/RichContent';
import { commentsApi } from '../api';
import { formatRelativeCommentTime, prepareCommentImageBlob } from '../utils/imagePrepare';
import { CommentImageGallery } from './CommentImageGallery';

export interface DiscussionPanelProps {
  targetType: CommentTargetType;
  targetId?: string;
  examId?: string;
  userId?: string | null;
  compact?: boolean;
  title?: string;
  focusCommentId?: string | null;
  refreshTick?: number;
  extraBottomClearance?: boolean;
  onCountChange?: (totalCount: number) => void;
}

interface PendingUpload {
  localId: string;
  previewUrl: string;
  status: 'uploading' | 'ready' | 'error';
  attachment?: CommentAttachmentItem;
  error?: string;
  file?: Blob;
}

interface ReplyTarget {
  commentId: string;
  rootCommentId: string;
  authorName: string;
}

const REPORT_REASONS: Array<{ value: CommentReportReason; label: string }> = [
  { value: 'spam', label: '广告灌水' },
  { value: 'irrelevant', label: '与本题无关' },
  { value: 'harassment', label: '不友善言论' },
  { value: 'inappropriate_image', label: '图片违规/模糊' },
  { value: 'privacy_leak', label: '泄露隐私' },
  { value: 'other', label: '其他原因' },
];

function needsRichRender(text: string): boolean {
  return /(\$[^$]+\$|```|`|[*_#[\]]|^- |\n\d+\. )/m.test(text);
}

const CommentText: React.FC<{ content: string; compact?: boolean }> = React.memo(({ content, compact }) => {
  if (!content.trim()) return null;
  if (!needsRichRender(content)) {
    return (
      <p
        className={`${compact ? 'text-[13px]' : 'text-sm'} whitespace-pre-wrap break-words leading-relaxed text-slate-800 dark:text-slate-200`}
      >
        {content}
      </p>
    );
  }
  return (
    <div className={`${compact ? 'text-[13px]' : 'text-sm'} prose-compact break-words text-slate-800 dark:text-slate-200`}>
      <RichContent content={content} />
    </div>
  );
});
CommentText.displayName = 'CommentText';

export const DiscussionPanel: React.FC<DiscussionPanelProps> = ({
  targetType,
  targetId,
  examId,
  userId,
  compact = false,
  title,
  focusCommentId,
  refreshTick = 0,
  extraBottomClearance = false,
  onCountChange,
}) => {
  const targetKey = `${targetType}:${targetId || examId || ''}`;
  const draftStorageKey = `comment_draft:${targetKey}`;

  const [sort, setSort] = useState<CommentSortMode>('latest');
  const [items, setItems] = useState<CommentItem[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [totalTopLevel, setTotalTopLevel] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Expanded replies map per rootCommentId
  const [expandedReplies, setExpandedReplies] = useState<
    Record<string, { items: CommentItem[]; page: number; hasMore: boolean; loading: boolean; collapsed?: boolean }>
  >({});

  // Composer state
  const [draft, setDraft] = useState('');
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | null>(null);
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([]);
  const [sending, setSending] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  // Inline delete confirm & report dialog
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [reportingCommentId, setReportingCommentId] = useState<string | null>(null);
  const [reportReason, setReportReason] = useState<CommentReportReason>('irrelevant');
  const [reportDetail, setReportDetail] = useState('');
  const [reportSubmitting, setReportSubmitting] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeIdempotencyKeyRef = useRef<string | null>(null);
  const composingRef = useRef(false);
  const commentNodeRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 2600);
  }, []);

  // Load draft per target & reset transient reply/upload state when switching targets
  useEffect(() => {
    setReplyTarget(null);
    setPendingUploads((prev) => {
      prev.forEach((p) => URL.revokeObjectURL(p.previewUrl));
      return [];
    });
    setExpandedReplies({});
    setConfirmDeleteId(null);
    setComposerError(null);
    activeIdempotencyKeyRef.current = null;
    if (userId && (targetId || examId)) {
      const saved = getUserStorageItem(draftStorageKey, userId) || '';
      setDraft(saved);
    } else {
      setDraft('');
    }
  }, [targetKey, userId, draftStorageKey, targetId, examId]);

  // Persist draft text safely
  useEffect(() => {
    if (!userId || !(targetId || examId)) return;
    if (draft.trim()) {
      setUserStorageItem(draftStorageKey, draft, userId);
    } else {
      removeUserStorageItem(draftStorageKey, userId);
    }
  }, [draft, draftStorageKey, userId, targetId, examId]);

  const fetchComments = useCallback(
    async (nextPage: number, append: boolean) => {
      if (!targetId && !examId) return;
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await commentsApi.list({
          targetType,
          targetId,
          examId,
          sort,
          page: nextPage,
          limit: 15,
          focusCommentId: !append && focusCommentId ? focusCommentId : undefined,
        });
        setItems((prev) => {
          if (!append) return res.items;
          const seen = new Set(prev.map((c) => c.id));
          return [...prev, ...res.items.filter((c) => !seen.has(c.id))];
        });
        setTotalCount(res.totalCount);
        setTotalTopLevel(res.totalTopLevel);
        setPage(res.page);
        setHasMore(res.hasMore);
        setIsSubscribed(res.isSubscribed);
        onCountChange?.(res.totalCount);
      } catch (err) {
        setError(err instanceof Error ? err.message : '加载评论失败');
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [targetType, targetId, examId, sort, focusCommentId, onCountChange]
  );

  useEffect(() => {
    void fetchComments(1, false);
  }, [fetchComments, refreshTick]);

  // Deep-link highlight + scroll to focused comment
  useEffect(() => {
    if (!focusCommentId || loading || items.length === 0) return;
    const existsInDom = () => commentNodeRefs.current.get(focusCommentId);
    const node = existsInDom();
    if (node) {
      setHighlightedId(focusCommentId);
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const timer = window.setTimeout(() => setHighlightedId(null), 3200);
      return () => window.clearTimeout(timer);
    }
    // Check if it might be a reply nested inside a root comment whose replies aren't all loaded
    const matchingRoot = items.find((root) => root.replies?.some((r) => r.id === focusCommentId));
    if (matchingRoot) {
      setHighlightedId(focusCommentId);
      window.setTimeout(() => {
        commentNodeRefs.current.get(focusCommentId)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 120);
    }
  }, [focusCommentId, loading, items]);

  const handleUploadFiles = async (files: FileList | File[]) => {
    const fileList = Array.from(files).filter((f) => f.type.startsWith('image/'));
    if (fileList.length === 0) return;
    const remaining = COMMENT_LIMITS.maxAttachments - pendingUploads.length;
    if (remaining <= 0) {
      setComposerError(`单条评论最多上传 ${COMMENT_LIMITS.maxAttachments} 张图片`);
      return;
    }
    setComposerError(null);
    const toProcess = fileList.slice(0, remaining);

    for (const file of toProcess) {
      const localId = `u_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const previewUrl = URL.createObjectURL(file);
      setPendingUploads((prev) => [...prev, { localId, previewUrl, status: 'uploading', file }]);

      try {
        const prepared = await prepareCommentImageBlob(file);
        const { attachment } = await commentsApi.uploadAttachment({
          targetType,
          targetId,
          examId,
          imageDataUrl: prepared.imageDataUrl,
          thumbDataUrl: prepared.thumbDataUrl,
          width: prepared.width,
          height: prepared.height,
        });
        setPendingUploads((prev) =>
          prev.map((u) => (u.localId === localId ? { ...u, status: 'ready', attachment, error: undefined } : u))
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : '上传失败';
        setPendingUploads((prev) =>
          prev.map((u) => (u.localId === localId ? { ...u, status: 'error', error: msg } : u))
        );
      }
    }
  };

  const retryUpload = async (localId: string) => {
    const item = pendingUploads.find((u) => u.localId === localId);
    if (!item?.file) return;
    setPendingUploads((prev) =>
      prev.map((u) => (u.localId === localId ? { ...u, status: 'uploading', error: undefined } : u))
    );
    try {
      const prepared = await prepareCommentImageBlob(item.file);
      const { attachment } = await commentsApi.uploadAttachment({
        targetType,
        targetId,
        examId,
        imageDataUrl: prepared.imageDataUrl,
        thumbDataUrl: prepared.thumbDataUrl,
        width: prepared.width,
        height: prepared.height,
      });
      setPendingUploads((prev) =>
        prev.map((u) => (u.localId === localId ? { ...u, status: 'ready', attachment, error: undefined } : u))
      );
    } catch (err) {
      setPendingUploads((prev) =>
        prev.map((u) =>
          u.localId === localId ? { ...u, status: 'error', error: err instanceof Error ? err.message : '重试失败' } : u
        )
      );
    }
  };

  const removePendingUpload = (localId: string) => {
    setPendingUploads((prev) => {
      const target = prev.find((u) => u.localId === localId);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((u) => u.localId !== localId);
    });
  };

  const hasUploading = pendingUploads.some((u) => u.status === 'uploading');
  const readyAttachmentIds = useMemo(
    () => pendingUploads.filter((u) => u.status === 'ready' && u.attachment).map((u) => u.attachment!.id),
    [pendingUploads]
  );

  const canSend = !sending && !hasUploading && (draft.trim().length > 0 || readyAttachmentIds.length > 0);

  const handleSend = async () => {
    if (!canSend) return;
    setSending(true);
    setComposerError(null);
    if (!activeIdempotencyKeyRef.current) {
      activeIdempotencyKeyRef.current = `c_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    }
    try {
      const { comment } = await commentsApi.create({
        targetType,
        targetId,
        examId,
        parentCommentId: replyTarget?.commentId || null,
        content: draft.trim(),
        attachmentIds: readyAttachmentIds,
        idempotencyKey: activeIdempotencyKeyRef.current,
      });

      activeIdempotencyKeyRef.current = null;
      setDraft('');
      if (userId) removeUserStorageItem(draftStorageKey, userId);
      setPendingUploads((prev) => {
        prev.forEach((u) => URL.revokeObjectURL(u.previewUrl));
        return [];
      });

      const nextTotal = totalCount + 1;
      setTotalCount(nextTotal);
      onCountChange?.(nextTotal);

      if (replyTarget) {
        const rootId = replyTarget.rootCommentId;
        setItems((prev) =>
          prev.map((root) => {
            if (root.id !== rootId) return root;
            const existingReplies = root.replies || [];
            const already = existingReplies.some((r) => r.id === comment.id);
            return {
              ...root,
              replyCount: root.replyCount + (already ? 0 : 1),
              replies: already ? existingReplies : [...existingReplies, comment],
            };
          })
        );
        setExpandedReplies((prev) => {
          const entry = prev[rootId];
          if (!entry) return prev;
          const already = entry.items.some((r) => r.id === comment.id);
          return {
            ...prev,
            [rootId]: {
              ...entry,
              collapsed: false,
              items: already ? entry.items : [...entry.items, comment],
            },
          };
        });
        setReplyTarget(null);
      } else {
        setTotalTopLevel((n) => n + 1);
        setItems((prev) => {
          if (prev.some((c) => c.id === comment.id)) return prev;
          // Insert right after pinned items
          const pinned = prev.filter((c) => c.isPinned);
          const rest = prev.filter((c) => !c.isPinned);
          return [...pinned, { ...comment, replies: [], hasMoreReplies: false }, ...rest];
        });
      }
      setHighlightedId(comment.id);
      window.setTimeout(() => setHighlightedId((cur) => (cur === comment.id ? null : cur)), 2000);
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '发送失败，请重试');
    } finally {
      setSending(false);
    }
  };

  const handleToggleLike = async (commentId: string, rootId?: string | null) => {
    try {
      const { liked, likeCount } = await commentsApi.toggleLike(commentId);
      const patchItem = (c: CommentItem): CommentItem =>
        c.id === commentId ? { ...c, isLikedByMe: liked, likeCount } : c;
      setItems((prev) =>
        prev.map((root) => {
          if (root.id === commentId) return patchItem(root);
          if (rootId && root.id === rootId && root.replies) {
            return { ...root, replies: root.replies.map(patchItem) };
          }
          return root;
        })
      );
      if (rootId) {
        setExpandedReplies((prev) => {
          const entry = prev[rootId];
          if (!entry) return prev;
          return { ...prev, [rootId]: { ...entry, items: entry.items.map(patchItem) } };
        });
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '点赞失败');
    }
  };

  const handleDelete = async (commentId: string, rootId?: string | null) => {
    try {
      const res = await commentsApi.remove(commentId);
      setConfirmDeleteId(null);
      const nextTotal = Math.max(0, totalCount - 1);
      setTotalCount(nextTotal);
      onCountChange?.(nextTotal);

      if (!rootId) {
        if (res.softDeleted) {
          setItems((prev) =>
            prev.map((root) =>
              root.id === commentId
                ? { ...root, status: 'deleted', content: '', attachments: [], deletedAt: new Date().toISOString() }
                : root
            )
          );
        } else {
          setItems((prev) => prev.filter((root) => root.id !== commentId));
          setTotalTopLevel((n) => Math.max(0, n - 1));
        }
      } else {
        setItems((prev) =>
          prev.map((root) => {
            if (root.id !== rootId) return root;
            return {
              ...root,
              replyCount: Math.max(0, root.replyCount - 1),
              replies: (root.replies || []).filter((r) => r.id !== commentId),
            };
          })
        );
        setExpandedReplies((prev) => {
          const entry = prev[rootId];
          if (!entry) return prev;
          return { ...prev, [rootId]: { ...entry, items: entry.items.filter((r) => r.id !== commentId) } };
        });
      }
      showToast('已删除评论');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleExpandReplies = async (root: CommentItem) => {
    const existing = expandedReplies[root.id];
    if (existing?.collapsed) {
      setExpandedReplies((prev) => ({ ...prev, [root.id]: { ...prev[root.id], collapsed: false } }));
      return;
    }
    const nextPage = existing ? existing.page + 1 : 1;
    setExpandedReplies((prev) => ({
      ...prev,
      [root.id]: {
        items: prev[root.id]?.items || [],
        page: prev[root.id]?.page || 0,
        hasMore: prev[root.id]?.hasMore ?? true,
        loading: true,
        collapsed: false,
      },
    }));
    try {
      const res = await commentsApi.listReplies(root.id, { page: nextPage, limit: 20 });
      setExpandedReplies((prev) => {
        const cur = prev[root.id]?.items || [];
        const merged = nextPage === 1 ? res.items : [...cur, ...res.items.filter((r) => !cur.some((x) => x.id === r.id))];
        return {
          ...prev,
          [root.id]: { items: merged, page: res.page, hasMore: res.hasMore, loading: false, collapsed: false },
        };
      });
    } catch (err) {
      setExpandedReplies((prev) => ({
        ...prev,
        [root.id]: { ...prev[root.id], loading: false },
      }));
      showToast(err instanceof Error ? err.message : '加载回复失败');
    }
  };

  const handleSubmitReport = async () => {
    if (!reportingCommentId || reportSubmitting) return;
    setReportSubmitting(true);
    try {
      await commentsApi.report(reportingCommentId, {
        reason: reportReason,
        detail: reportDetail.trim(),
      });
      setReportingCommentId(null);
      setReportDetail('');
      showToast('已提交举报，感谢反馈');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '举报失败');
    } finally {
      setReportSubmitting(false);
    }
  };

  const handleToggleSubscribe = async () => {
    try {
      const res = await commentsApi.toggleSubscription({ targetType, targetId, examId });
      setIsSubscribed(res.isSubscribed);
      showToast(res.isSubscribed ? '已关注该讨论，有新评论时会提醒你' : '已取消关注');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '操作失败');
    }
  };

  const startReply = (comment: CommentItem, rootId: string) => {
    setReplyTarget({
      commentId: comment.id,
      rootCommentId: rootId,
      authorName: comment.author.displayName,
    });
    window.setTimeout(() => textareaRef.current?.focus(), 20);
  };

  const bindCommentRef = (id: string) => (el: HTMLDivElement | null) => {
    if (el) commentNodeRefs.current.set(id, el);
    else commentNodeRefs.current.delete(id);
  };

  return (
    <div
      data-testid="discussion-panel"
      className="flex h-full min-h-0 flex-col bg-white dark:bg-slate-900"
    >
      {/* Header bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-100 px-3 py-2 dark:border-slate-800">
        <div className="flex items-center gap-2 min-w-0">
          {title && (
            <span className="truncate text-xs font-semibold text-slate-800 dark:text-slate-100">{title}</span>
          )}
          <div className="inline-flex rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => setSort('latest')}
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                sort === 'latest'
                  ? 'bg-white text-indigo-600 shadow-2xs dark:bg-slate-700 dark:text-indigo-300'
                  : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
              }`}
            >
              最新
            </button>
            <button
              type="button"
              onClick={() => setSort('hot')}
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                sort === 'hot'
                  ? 'bg-white text-indigo-600 shadow-2xs dark:bg-slate-700 dark:text-indigo-300'
                  : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
              }`}
            >
              热门
            </button>
          </div>
          <span className="text-[11px] text-slate-400 tabular-nums">{totalCount} 条</span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleToggleSubscribe}
            className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
              isSubscribed
                ? 'bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-300'
                : 'text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800'
            }`}
            title={isSubscribed ? '取消关注新评论' : '关注讨论'}
          >
            {isSubscribed ? <Bell className="h-3 w-3" /> : <BellOff className="h-3 w-3" />}
            <span>{isSubscribed ? '已关注' : '关注'}</span>
          </button>
          <button
            type="button"
            onClick={() => void fetchComments(1, false)}
            disabled={loading}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800"
            title="刷新评论"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Toast */}
      {toast && (
        <div className="mx-3 mt-2 rounded-lg bg-slate-900/90 px-3 py-1.5 text-center text-xs text-white shadow-sm dark:bg-indigo-600">
          {toast}
        </div>
      )}

      {/* Scrollable comment list */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5 space-y-3">
        {loading && items.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-slate-400">
            <Loader2 className="h-5 w-5 animate-spin text-indigo-500" />
            <span className="mt-2 text-xs">加载讨论中...</span>
          </div>
        ) : error ? (
          <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-3 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0 flex-1">
                <p>{error}</p>
                <button
                  type="button"
                  onClick={() => void fetchComments(1, false)}
                  className="mt-1.5 font-medium underline"
                >
                  重试
                </button>
              </div>
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-10 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-slate-100 text-slate-400 dark:bg-slate-800">
              <MessageCircle className="h-5 w-5" />
            </div>
            <p className="mt-2.5 text-xs font-medium text-slate-600 dark:text-slate-300">
              还没有人发言，来写第一条解题思路吧
            </p>
            <p className="mt-1 text-[11px] text-slate-400">支持文字、公式、截图和手写推导图</p>
          </div>
        ) : (
          <>
            {items.map((root) => {
              const exp = expandedReplies[root.id];
              const displayedReplies =
                exp && !exp.collapsed && exp.items.length > 0 ? exp.items : root.replies || [];
              const remainingCount = Math.max(0, root.replyCount - displayedReplies.length);
              const isDeletedPlaceholder = root.status !== 'active';
              const isFocused = highlightedId === root.id;

              return (
                <div
                  key={root.id}
                  ref={bindCommentRef(root.id)}
                  data-comment-id={root.id}
                  className={`rounded-xl border p-2.5 transition ${
                    isFocused
                      ? 'border-indigo-400 bg-indigo-50/50 ring-2 ring-indigo-200 dark:border-indigo-500 dark:bg-indigo-500/10 dark:ring-indigo-500/30'
                      : 'border-slate-100 bg-white hover:border-slate-200/80 dark:border-slate-800 dark:bg-slate-900/60'
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    <UserAvatar
                      userId={root.author.id}
                      displayName={root.author.displayName}
                      avatarUrl={root.author.avatarUrl}
                      size="sm"
                    />
                    <div className="min-w-0 flex-1">
                      {/* Author line */}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-slate-800 dark:text-slate-100">
                          {root.author.displayName}
                        </span>
                        {root.author.role === 'admin' && (
                          <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 dark:bg-indigo-500/20 dark:text-indigo-300">
                            管理员
                          </span>
                        )}
                        {root.isMine && (
                          <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300">
                            我
                          </span>
                        )}
                        {root.isPinned && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
                            <Pin className="h-2.5 w-2.5" />
                            置顶
                          </span>
                        )}
                        <span className="ml-auto text-[11px] text-slate-400">
                          {formatRelativeCommentTime(root.createdAt)}
                        </span>
                      </div>

                      {/* Body */}
                      <div className="mt-1">
                        {isDeletedPlaceholder ? (
                          <p className="text-xs italic text-slate-400">
                            {root.status === 'hidden' ? '该评论已被管理员隐藏' : '该评论已删除'}
                          </p>
                        ) : (
                          <>
                            <CommentText content={root.content} compact={compact} />
                            <CommentImageGallery attachments={root.attachments} compact={compact} />
                          </>
                        )}
                      </div>

                      {/* Actions */}
                      {!isDeletedPlaceholder && (
                        <div className="mt-2 flex items-center gap-3 text-[11px] text-slate-400">
                          <button
                            type="button"
                            onClick={() => void handleToggleLike(root.id, null)}
                            className={`inline-flex items-center gap-1 transition ${
                              root.isLikedByMe
                                ? 'font-medium text-rose-500'
                                : 'hover:text-rose-500 dark:hover:text-rose-400'
                            }`}
                          >
                            <Heart className={`h-3.5 w-3.5 ${root.isLikedByMe ? 'fill-current' : ''}`} />
                            <span className="tabular-nums">{root.likeCount > 0 ? root.likeCount : '赞'}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => startReply(root, root.id)}
                            className="inline-flex items-center gap-1 hover:text-indigo-600 dark:hover:text-indigo-300"
                          >
                            <MessageCircle className="h-3.5 w-3.5" />
                            <span>回复</span>
                          </button>

                          {root.isMine ? (
                            confirmDeleteId === root.id ? (
                              <span className="inline-flex items-center gap-1.5 text-rose-600">
                                <button
                                  type="button"
                                  onClick={() => void handleDelete(root.id, null)}
                                  className="font-semibold hover:underline"
                                >
                                  确认删除
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="text-slate-400 hover:text-slate-600"
                                >
                                  取消
                                </button>
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(root.id)}
                                className="inline-flex items-center gap-0.5 hover:text-rose-500"
                              >
                                <Trash2 className="h-3 w-3" />
                                <span>删除</span>
                              </button>
                            )
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setReportingCommentId(root.id);
                                setReportReason('irrelevant');
                                setReportDetail('');
                              }}
                              className="ml-auto inline-flex items-center gap-0.5 opacity-70 hover:text-amber-600 hover:opacity-100"
                              title="举报"
                            >
                              <Flag className="h-3 w-3" />
                              <span>举报</span>
                            </button>
                          )}
                        </div>
                      )}

                      {/* 2-Level Flattened Replies */}
                      {displayedReplies.length > 0 && (
                        <div className="mt-2.5 space-y-2 rounded-xl bg-slate-50/90 p-2 dark:bg-slate-800/50">
                          {displayedReplies.map((reply) => {
                            const isReplyFocused = highlightedId === reply.id;
                            const showReplyToPrefix =
                              reply.parentCommentId &&
                              reply.parentCommentId !== root.id &&
                              reply.replyToUser;
                            return (
                              <div
                                key={reply.id}
                                ref={bindCommentRef(reply.id)}
                                data-comment-id={reply.id}
                                className={`flex items-start gap-2 rounded-lg p-1 transition ${
                                  isReplyFocused
                                    ? 'bg-indigo-100/70 ring-1 ring-indigo-300 dark:bg-indigo-500/20'
                                    : ''
                                }`}
                              >
                                <UserAvatar
                                  userId={reply.author.id}
                                  displayName={reply.author.displayName}
                                  avatarUrl={reply.author.avatarUrl}
                                  size="xs"
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1">
                                    <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                                      {reply.author.displayName}
                                    </span>
                                    {reply.author.role === 'admin' && (
                                      <span className="rounded bg-indigo-50 px-1 py-0.2 text-[9px] font-medium text-indigo-600 dark:bg-indigo-500/20 dark:text-indigo-300">
                                        管理员
                                      </span>
                                    )}
                                    {reply.isMine && (
                                      <span className="rounded bg-emerald-50 px-1 py-0.2 text-[9px] font-medium text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300">
                                        我
                                      </span>
                                    )}
                                    {showReplyToPrefix && (
                                      <span className="inline-flex items-center gap-0.5 text-[11px] text-slate-400">
                                        <CornerDownRight className="h-2.5 w-2.5" />
                                        <span className="font-medium text-indigo-600 dark:text-indigo-300">
                                          @{reply.replyToUser!.displayName}
                                        </span>
                                      </span>
                                    )}
                                    <span className="ml-auto text-[10px] text-slate-400">
                                      {formatRelativeCommentTime(reply.createdAt)}
                                    </span>
                                  </div>

                                  <div className="mt-0.5">
                                    <CommentText content={reply.content} compact />
                                    <CommentImageGallery attachments={reply.attachments} compact />
                                  </div>

                                  <div className="mt-1 flex items-center gap-3 text-[11px] text-slate-400">
                                    <button
                                      type="button"
                                      onClick={() => void handleToggleLike(reply.id, root.id)}
                                      className={`inline-flex items-center gap-1 transition ${
                                        reply.isLikedByMe ? 'font-medium text-rose-500' : 'hover:text-rose-500'
                                      }`}
                                    >
                                      <Heart className={`h-3 w-3 ${reply.isLikedByMe ? 'fill-current' : ''}`} />
                                      <span className="tabular-nums">
                                        {reply.likeCount > 0 ? reply.likeCount : '赞'}
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => startReply(reply, root.id)}
                                      className="hover:text-indigo-600 dark:hover:text-indigo-300"
                                    >
                                      回复
                                    </button>
                                    {reply.isMine ? (
                                      confirmDeleteId === reply.id ? (
                                        <span className="inline-flex items-center gap-1 text-rose-600">
                                          <button
                                            type="button"
                                            onClick={() => void handleDelete(reply.id, root.id)}
                                            className="font-semibold hover:underline"
                                          >
                                            确认
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => setConfirmDeleteId(null)}
                                            className="text-slate-400"
                                          >
                                            取消
                                          </button>
                                        </span>
                                      ) : (
                                        <button
                                          type="button"
                                          onClick={() => setConfirmDeleteId(reply.id)}
                                          className="hover:text-rose-500"
                                        >
                                          删除
                                        </button>
                                      )
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setReportingCommentId(reply.id);
                                          setReportReason('irrelevant');
                                          setReportDetail('');
                                        }}
                                        className="ml-auto opacity-70 hover:text-amber-600 hover:opacity-100"
                                      >
                                        举报
                                      </button>
                                    )}
                                  </div>
                                </div>
                              </div>
                            );
                          })}

                          {/* Expand / collapse replies controls */}
                          <div className="flex items-center gap-3 pt-0.5 pl-7 text-[11px]">
                            {(remainingCount > 0 || exp?.hasMore) && (
                              <button
                                type="button"
                                onClick={() => void handleExpandReplies(root)}
                                disabled={exp?.loading}
                                className="inline-flex items-center gap-1 font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                              >
                                {exp?.loading && <Loader2 className="h-3 w-3 animate-spin" />}
                                {remainingCount > 0
                                  ? `展开其他 ${remainingCount} 条回复`
                                  : '加载更多回复'}
                              </button>
                            )}
                            {exp && !exp.collapsed && exp.items.length > 2 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedReplies((prev) => ({
                                    ...prev,
                                    [root.id]: { ...prev[root.id], collapsed: true },
                                  }))
                                }
                                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
                              >
                                收起回复
                              </button>
                            )}
                          </div>
                        </div>
                      )}

                      {/* When root has replies not yet in preview (rare) */}
                      {displayedReplies.length === 0 && root.replyCount > 0 && (
                        <button
                          type="button"
                          onClick={() => void handleExpandReplies(root)}
                          className="mt-2 text-[11px] font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                        >
                          展开 {root.replyCount} 条回复
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}

            {hasMore && (
              <div className="pt-1 text-center">
                <button
                  type="button"
                  onClick={() => void fetchComments(page + 1, true)}
                  disabled={loadingMore}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  加载更多评论（已显示 {items.length}/{totalTopLevel}）
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* Inline Report Modal */}
      {reportingCommentId && (
        <div className="mx-3 mb-2 rounded-xl border border-amber-200 bg-amber-50/90 p-3 text-xs dark:border-amber-500/30 dark:bg-amber-950/40">
          <div className="mb-2 flex items-center justify-between font-medium text-amber-800 dark:text-amber-300">
            <span>举报该评论</span>
            <button
              type="button"
              onClick={() => setReportingCommentId(null)}
              className="rounded p-0.5 hover:bg-amber-200/50"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {REPORT_REASONS.map((r) => (
              <button
                key={r.value}
                type="button"
                onClick={() => setReportReason(r.value)}
                className={`rounded-full px-2.5 py-0.5 text-[11px] transition ${
                  reportReason === r.value
                    ? 'bg-amber-600 text-white'
                    : 'bg-white text-slate-600 hover:bg-amber-100 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {r.label}
              </button>
            ))}
          </div>
          <input
            type="text"
            value={reportDetail}
            onChange={(e) => setReportDetail(e.target.value)}
            maxLength={300}
            placeholder="补充说明（选填）"
            className="mt-2 w-full rounded-lg border border-amber-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 outline-none focus:border-amber-400 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          />
          <div className="mt-2 flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setReportingCommentId(null)}
              className="rounded-lg px-2.5 py-1 text-slate-500 hover:bg-white/80"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void handleSubmitReport()}
              disabled={reportSubmitting}
              className="rounded-lg bg-amber-600 px-3 py-1 font-medium text-white hover:bg-amber-700 disabled:opacity-50"
            >
              {reportSubmitting ? '提交中...' : '提交举报'}
            </button>
          </div>
        </div>
      )}

      {/* Sticky Composer */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (e.dataTransfer.files?.length) {
            void handleUploadFiles(e.dataTransfer.files);
          }
        }}
        className={`shrink-0 border-t border-slate-100 bg-slate-50/70 px-3 pt-2 ${
          extraBottomClearance ? 'pb-16 sm:pb-3' : 'pb-2.5'
        } dark:border-slate-800 dark:bg-slate-900/90 ${
          dragOver ? 'ring-2 ring-inset ring-indigo-400 bg-indigo-50/50 dark:bg-indigo-500/10' : ''
        }`}
      >
        {replyTarget && (
          <div className="mb-1.5 flex items-center justify-between rounded-lg bg-indigo-50 px-2.5 py-1 text-[11px] text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300">
            <span className="truncate">回复 @{replyTarget.authorName}</span>
            <button
              type="button"
              onClick={() => setReplyTarget(null)}
              className="ml-2 rounded p-0.5 hover:bg-indigo-100 dark:hover:bg-indigo-500/30"
              title="取消回复"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* Pending image thumbnails */}
        {pendingUploads.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {pendingUploads.map((u) => (
              <div
                key={u.localId}
                className="relative h-14 w-14 overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800"
              >
                <img src={u.previewUrl} alt="待发送图片" className="h-full w-full object-cover" />
                {u.status === 'uploading' && (
                  <div className="absolute inset-0 flex items-center justify-center bg-slate-900/50 text-white">
                    <Loader2 className="h-4 w-4 animate-spin" />
                  </div>
                )}
                {u.status === 'error' && (
                  <button
                    type="button"
                    onClick={() => void retryUpload(u.localId)}
                    className="absolute inset-0 flex flex-col items-center justify-center bg-rose-900/75 text-[10px] font-medium text-white"
                    title={u.error || '点击重试'}
                  >
                    <span>重试</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => removePendingUpload(u.localId)}
                  className="absolute top-0.5 right-0.5 rounded-full bg-slate-900/70 p-0.5 text-white hover:bg-slate-900"
                  title="移除图片"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {composerError && (
          <div className="mb-1.5 text-[11px] text-rose-600 dark:text-rose-400">{composerError}</div>
        )}

        <div className="rounded-xl border border-slate-200 bg-white p-2 focus-within:border-indigo-400 focus-within:ring-2 focus-within:ring-indigo-100 dark:border-slate-700 dark:bg-slate-950 dark:focus-within:ring-indigo-500/20">
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !composingRef.current && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSend();
              }
            }}
            onPaste={(e) => {
              const items = Array.from(e.clipboardData?.items || []);
              const imgFiles = items
                .filter((it) => it.type.startsWith('image/'))
                .map((it) => it.getAsFile())
                .filter((f): f is File => Boolean(f));
              if (imgFiles.length > 0) {
                e.preventDefault();
                void handleUploadFiles(imgFiles);
              }
            }}
            rows={compact ? 2 : 3}
            maxLength={COMMENT_LIMITS.maxContentChars}
            placeholder={
              replyTarget
                ? `回复 @${replyTarget.authorName}（Ctrl/⌘+Enter 发送，支持粘贴截图）`
                : '分享思路、易错点或粘贴推导截图…（Ctrl/⌘+Enter 发送）'
            }
            className="w-full resize-none bg-transparent text-xs leading-relaxed text-slate-800 outline-none placeholder:text-slate-400 dark:text-slate-100"
          />

          <div className="mt-1.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={pendingUploads.length >= COMMENT_LIMITS.maxAttachments}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 transition hover:bg-slate-100 hover:text-indigo-600 disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800"
                title="上传图片（支持多图或粘贴截图）"
              >
                <ImagePlus className="h-3.5 w-3.5" />
                <span>图片</span>
                {pendingUploads.length > 0 && (
                  <span className="tabular-nums text-[10px] text-indigo-600">
                    {pendingUploads.length}/{COMMENT_LIMITS.maxAttachments}
                  </span>
                )}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) void handleUploadFiles(e.target.files);
                  e.target.value = '';
                }}
              />
            </div>

            <div className="flex items-center gap-2">
              {draft.length > COMMENT_LIMITS.maxContentChars - 200 && (
                <span className="text-[10px] text-slate-400 tabular-nums">
                  {draft.length}/{COMMENT_LIMITS.maxContentChars}
                </span>
              )}
              <button
                type="button"
                onClick={() => void handleSend()}
                disabled={!canSend}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 text-xs font-medium text-white shadow-2xs transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-45"
              >
                {sending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />}
                <span>发送</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
