import React, { useCallback, useEffect, useState } from 'react';
import {
  Ban,
  CheckCircle2,
  Eye,
  EyeOff,
  Flag,
  Loader2,
  MessageSquare,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  ShieldCheck,
} from 'lucide-react';
import type {
  AdminCommentModerationItem,
  AdminCommentReportItem,
  CommentStatus,
} from '../../../../shared/contracts';
import { UserAvatar } from '../../auth';
import { commentsApi } from '../api';
import { formatRelativeCommentTime } from '../utils/imagePrepare';
import { CommentImageGallery } from './CommentImageGallery';

const REASON_LABELS: Record<string, string> = {
  spam: '广告灌水',
  harassment: '不友善言论',
  irrelevant: '与题目无关',
  inappropriate_image: '图片违规',
  privacy_leak: '泄露隐私',
  other: '其他',
};

export const AdminCommentModerationPanel: React.FC = () => {
  const [subTab, setSubTab] = useState<'reports' | 'comments'>('reports');
  const [reportFilter, setReportFilter] = useState<'open' | 'all'>('open');
  const [statusFilter, setStatusFilter] = useState<'all' | CommentStatus>('all');
  const [keyword, setKeyword] = useState('');

  const [reports, setReports] = useState<AdminCommentReportItem[]>([]);
  const [comments, setComments] = useState<AdminCommentModerationItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const flash = (msg: string) => {
    setFeedback(msg);
    window.setTimeout(() => setFeedback((cur) => (cur === msg ? null : cur)), 2800);
  };

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      if (subTab === 'reports') {
        const res = await commentsApi.adminListReports(reportFilter);
        setReports(res.items);
      } else {
        const res = await commentsApi.adminList({
          status: statusFilter,
          keyword: keyword.trim() || undefined,
          limit: 80,
        });
        setComments(res.items);
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : '加载失败');
    } finally {
      setLoading(false);
    }
  }, [subTab, reportFilter, statusFilter, keyword]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleReportDecision = async (reportId: string, decision: 'hide_comment' | 'dismiss') => {
    setBusyId(reportId);
    try {
      await commentsApi.adminHandleReport(reportId, { decision });
      flash(decision === 'hide_comment' ? '已隐藏违规评论并结案举报' : '已忽略该举报');
      await loadData();
    } catch (err) {
      flash(err instanceof Error ? err.message : '处理失败');
    } finally {
      setBusyId(null);
    }
  };

  const handleModerate = async (commentId: string, action: 'hide' | 'restore' | 'pin' | 'unpin') => {
    setBusyId(commentId);
    try {
      await commentsApi.adminModerate(commentId, { action });
      flash('审核操作已完成');
      await loadData();
    } catch (err) {
      flash(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusyId(null);
    }
  };

  const handleMute = async (userId: string, muteHours: number) => {
    setBusyId(`mute:${userId}`);
    try {
      await commentsApi.adminMuteUser(userId, {
        muteHours,
        reason: muteHours > 0 ? '评论区违规禁言' : '管理员解除禁言',
      });
      flash(muteHours > 0 ? `已禁言 ${muteHours} 小时` : '已解除禁言');
      await loadData();
    } catch (err) {
      flash(err instanceof Error ? err.message : '禁言操作失败');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-xl border border-slate-200 bg-slate-50 p-1 dark:border-slate-700 dark:bg-slate-800">
          <button
            type="button"
            onClick={() => setSubTab('reports')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              subTab === 'reports'
                ? 'bg-white text-indigo-600 shadow-2xs dark:bg-slate-700 dark:text-indigo-300'
                : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
            }`}
          >
            <Flag className="h-3.5 w-3.5" />
            举报队列
          </button>
          <button
            type="button"
            onClick={() => setSubTab('comments')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              subTab === 'comments'
                ? 'bg-white text-indigo-600 shadow-2xs dark:bg-slate-700 dark:text-indigo-300'
                : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            全部评论管理
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {subTab === 'reports' ? (
            <select
              value={reportFilter}
              onChange={(e) => setReportFilter(e.target.value as 'open' | 'all')}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
            >
              <option value="open">待处理举报</option>
              <option value="all">全部举报记录</option>
            </select>
          ) : (
            <>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'all' | CommentStatus)}
                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-900"
              >
                <option value="all">全部状态</option>
                <option value="active">正常显示</option>
                <option value="hidden">已隐藏</option>
                <option value="deleted">已删除</option>
              </select>
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void loadData()}
                  placeholder="搜索评论内容或用户..."
                  className="rounded-lg border border-slate-200 bg-white py-1.5 pr-3 pl-8 text-xs outline-none focus:border-indigo-400 dark:border-slate-700 dark:bg-slate-900"
                />
              </div>
            </>
          )}
          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </button>
        </div>
      </div>

      {feedback && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-xs text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-300">
          {feedback}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-12 text-slate-400">
          <Loader2 className="h-5 w-5 animate-spin text-indigo-500" />
          <span className="ml-2 text-xs">加载评论审核数据...</span>
        </div>
      ) : subTab === 'reports' ? (
        reports.length === 0 ? (
          <div className="rounded-2xl border border-slate-200/80 bg-white py-12 text-center dark:border-slate-800 dark:bg-slate-900">
            <ShieldCheck className="mx-auto h-8 w-8 text-emerald-500" />
            <p className="mt-2 text-sm font-medium text-slate-700 dark:text-slate-200">暂无待处理举报</p>
          </div>
        ) : (
          <div className="space-y-3">
            {reports.map((rep) => (
              <div
                key={rep.id}
                className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-2xs dark:border-slate-800 dark:bg-slate-900"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs">
                    <span className="rounded-full bg-rose-50 px-2 py-0.5 font-medium text-rose-600 dark:bg-rose-500/15 dark:text-rose-300">
                      {REASON_LABELS[rep.reason] || rep.reason}
                    </span>
                    <span className="text-slate-500">
                      举报人：{rep.reporter.displayName} (@{rep.reporter.username})
                    </span>
                    <span className="text-slate-400">· {formatRelativeCommentTime(rep.createdAt)}</span>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      rep.status === 'open'
                        ? 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300'
                        : 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400'
                    }`}
                  >
                    {rep.status === 'open'
                      ? '待处理'
                      : rep.status === 'resolved_hidden'
                      ? '已隐藏评论'
                      : '已忽略'}
                  </span>
                </div>

                {rep.detail && (
                  <p className="mt-1.5 text-xs text-slate-600 dark:text-slate-300">补充说明：{rep.detail}</p>
                )}

                <div className="mt-3 rounded-xl border border-slate-100 bg-slate-50/80 p-3 dark:border-slate-800 dark:bg-slate-800/60">
                  <div className="flex items-center gap-2 text-xs">
                    <UserAvatar
                      userId={rep.commentAuthor.id}
                      displayName={rep.commentAuthor.displayName}
                      avatarUrl={rep.commentAuthor.avatarUrl}
                      size="xs"
                    />
                    <span className="font-semibold text-slate-800 dark:text-slate-100">
                      {rep.commentAuthor.displayName}
                    </span>
                    <span className="text-slate-400">@{rep.commentAuthor.username}</span>
                    {rep.courseName && (
                      <span className="ml-auto rounded bg-white px-1.5 py-0.5 text-[10px] text-slate-500 dark:bg-slate-900">
                        {rep.courseName} · {rep.targetTitle}
                      </span>
                    )}
                  </div>
                  <p className="mt-1.5 text-xs whitespace-pre-wrap text-slate-700 dark:text-slate-200">
                    {rep.commentContent || '[纯图片评论]'}
                  </p>
                  <CommentImageGallery attachments={rep.commentAttachments} compact />
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {rep.status === 'open' && (
                    <>
                      <button
                        type="button"
                        disabled={busyId === rep.id}
                        onClick={() => void handleReportDecision(rep.id, 'hide_comment')}
                        className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
                      >
                        <EyeOff className="h-3.5 w-3.5" />
                        隐藏违规评论
                      </button>
                      <button
                        type="button"
                        disabled={busyId === rep.id}
                        onClick={() => void handleReportDecision(rep.id, 'dismiss')}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        忽略举报
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    disabled={busyId === `mute:${rep.commentAuthor.id}`}
                    onClick={() => void handleMute(rep.commentAuthor.id, 24)}
                    className="ml-auto inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-700 hover:bg-amber-100 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
                  >
                    <Ban className="h-3.5 w-3.5" />
                    禁言24h
                  </button>
                </div>
              </div>
            ))}
          </div>
        )
      ) : comments.length === 0 ? (
        <div className="rounded-2xl border border-slate-200/80 bg-white py-12 text-center text-xs text-slate-400 dark:border-slate-800 dark:bg-slate-900">
          暂无符合条件的评论
        </div>
      ) : (
        <div className="space-y-2.5">
          {comments.map((c) => {
            const isMuted = Boolean(c.author.commentMutedUntil && Date.parse(c.author.commentMutedUntil) > Date.now());
            return (
              <div
                key={c.id}
                className="rounded-2xl border border-slate-200/80 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900"
              >
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <UserAvatar
                    userId={c.author.id}
                    displayName={c.author.displayName}
                    avatarUrl={c.author.avatarUrl}
                    size="xs"
                  />
                  <span className="font-semibold text-slate-800 dark:text-slate-100">{c.author.displayName}</span>
                  <span className="text-slate-400">@{c.author.username}</span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      c.status === 'active'
                        ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                        : c.status === 'hidden'
                        ? 'bg-rose-50 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300'
                        : 'bg-slate-100 text-slate-500 dark:bg-slate-800'
                    }`}
                  >
                    {c.status === 'active' ? '正常' : c.status === 'hidden' ? '已隐藏' : '已删除'}
                  </span>
                  {c.isPinned && (
                    <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700">
                      置顶
                    </span>
                  )}
                  {isMuted && (
                    <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-medium text-rose-700">
                      已禁言
                    </span>
                  )}
                  <span className="ml-auto text-[11px] text-slate-400">
                    {c.courseName ? `${c.courseName} · ` : ''}
                    {c.targetTitle} · {formatRelativeCommentTime(c.createdAt)}
                  </span>
                </div>

                <p className="mt-2 text-xs whitespace-pre-wrap text-slate-700 dark:text-slate-200">
                  {c.content || '[纯图片评论]'}
                </p>
                <CommentImageGallery attachments={c.attachments} compact />

                <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
                  {c.status === 'active' ? (
                    <button
                      type="button"
                      disabled={busyId === c.id}
                      onClick={() => void handleModerate(c.id, 'hide')}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-2.5 py-1 text-rose-600 hover:bg-rose-50 dark:border-rose-500/30 dark:hover:bg-rose-500/10"
                    >
                      <EyeOff className="h-3 w-3" />
                      隐藏
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busyId === c.id}
                      onClick={() => void handleModerate(c.id, 'restore')}
                      className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 px-2.5 py-1 text-emerald-600 hover:bg-emerald-50 dark:border-emerald-500/30"
                    >
                      <Eye className="h-3 w-3" />
                      恢复
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={busyId === c.id}
                    onClick={() => void handleModerate(c.id, c.isPinned ? 'unpin' : 'pin')}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300"
                  >
                    {c.isPinned ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
                    {c.isPinned ? '取消置顶' : '置顶'}
                  </button>

                  {isMuted ? (
                    <button
                      type="button"
                      disabled={busyId === `mute:${c.author.id}`}
                      onClick={() => void handleMute(c.author.id, 0)}
                      className="ml-auto inline-flex items-center gap-1 rounded-lg border border-emerald-200 px-2.5 py-1 text-emerald-700 hover:bg-emerald-50"
                    >
                      解除禁言
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busyId === `mute:${c.author.id}`}
                      onClick={() => void handleMute(c.author.id, 24)}
                      className="ml-auto inline-flex items-center gap-1 rounded-lg border border-amber-200 px-2.5 py-1 text-amber-700 hover:bg-amber-50 dark:border-amber-500/30 dark:text-amber-300"
                    >
                      <Ban className="h-3 w-3" />
                      禁言24h
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
