import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Sparkles,
  Loader2,
  MessageSquare,
  Send,
  FileText,
  Plus,
  Trash2,
  CheckCircle2,
  X,
  RotateCcw,
  Square,
  NotebookPen,
} from 'lucide-react';
import { api, streamSSE } from '../lib/api';
import { masteryApi } from '../features/mastery';
import { useRegisterAiPageContext } from '../features/ai-agent';
import type { ChapterDetail, ChapterSummary, Course, KnowledgePoint, TutorMessage } from '../types';
import { RichContent } from './RichContent';

const LazyTextbookNoteStudio = lazy(() =>
  import('../features/notes/components/NoteStudioModal').then((m) => ({ default: m.NoteStudioModal }))
);

interface TextbookViewProps {
  userId?: string;
  course: Course;
  isAdmin?: boolean;
  initialChapterId?: string | null;
  onJumpToDrill: (chapterId: string) => void;
}

export const TextbookView: React.FC<TextbookViewProps> = ({
  userId = '',
  course,
  isAdmin = false,
  initialChapterId,
  onJumpToDrill,
}) => {
  const [chapters, setChapters] = useState<ChapterSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ChapterDetail | null>(null);
  const [messages, setMessages] = useState<TutorMessage[]>([]);
  const [chapterKps, setChapterKps] = useState<KnowledgePoint[]>([]);
  const [readKpIds, setReadKpIds] = useState<Record<string, boolean>>({});
  const [lightingKpId, setLightingKpId] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<'guide' | 'raw' | 'pdf'>('guide');
  const [pdfPage, setPdfPage] = useState<number>(1);
  const [focusStyle, setFocusStyle] = useState<'comprehensive' | 'cram' | 'derivation'>('comprehensive');
  const [startingBatch, setStartingBatch] = useState(false);
  const [error, setError] = useState('');

  // Tutor chat state
  const [chatOpen, setChatOpen] = useState(false);
  const [noteStudioOpen, setNoteStudioOpen] = useState(false);
  const [chatInput, setChatInput] = useState('');
  const [chatStreaming, setChatStreaming] = useState(false);
  const [streamingReply, setStreamingReply] = useState('');
  const [chatStatusNote, setChatStatusNote] = useState('');
  const [lastFailedPrompt, setLastFailedPrompt] = useState('');
  const chatAbortRef = useRef<AbortController | null>(null);
  const activeChapterRef = useRef<string | null>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);

  // Add manual chapter modal
  const [addOpen, setAddOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newContent, setNewContent] = useState('');

  useRegisterAiPageContext({
    pageId: 'textbook',
    pageTitle: '课本全面精讲',
    courseId: course.id,
    courseName: course.name,
    chapterId: detail?.id || selectedId || null,
    chapterTitle: detail?.title || chapters.find((c) => c.id === selectedId)?.title || null,
    currentAction: viewMode === 'guide' ? '阅读 AI 章节精讲' : viewMode === 'pdf' ? '阅读 PDF 原文' : '查看原始文本',
  });

  const loadChapters = async (keepSelection = true) => {
    const list = await api.get<ChapterSummary[]>(`/api/chapters/course/${course.id}`);
    setChapters(list);
    if (initialChapterId && list.some((c) => c.id === initialChapterId) && !keepSelection) {
      setSelectedId(initialChapterId);
      return;
    }
    if (!keepSelection || !selectedId || !list.some((c) => c.id === selectedId)) {
      setSelectedId(list[0]?.id || null);
    }
  };

  useEffect(() => {
    setSelectedId(initialChapterId || null);
    setDetail(null);
    loadChapters(false);
  }, [course.id, initialChapterId]);

  const loadChapterDetail = async (id: string) => {
    const res = await api.get<{
      chapter: ChapterDetail;
      messages: TutorMessage[];
      knowledgePoints: KnowledgePoint[];
    }>(`/api/chapters/${id}`);
    if (activeChapterRef.current !== id) return;
    setDetail(res.chapter);
    setMessages(res.messages);
    setChapterKps(res.knowledgePoints);
    if (res.chapter.guide_job_status === 'error' && res.chapter.guide_job_error) {
      setError(res.chapter.guide_job_error);
    } else {
      setError('');
    }
  };

  useEffect(() => {
    activeChapterRef.current = selectedId;
    // Abort any in-flight chapter tutor stream on chapter switch so old chunks NEVER overwrite new chapter!
    if (chatAbortRef.current) {
      chatAbortRef.current.abort();
      chatAbortRef.current = null;
    }
    setChatStreaming(false);
    setStreamingReply('');
    setChatStatusNote('');
    setLastFailedPrompt('');

    if (selectedId) {
      loadChapterDetail(selectedId).catch(() => {});
    } else {
      setDetail(null);
    }
  }, [selectedId]);

  useEffect(() => {
    return () => {
      chatAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (detail?.start_page && detail.start_page > 0) {
      setPdfPage(detail.start_page);
    } else {
      setPdfPage(1);
    }
  }, [detail?.id, detail?.start_page]);

  // Auto-poll whenever ANY chapter in this course is generating/queued OR OCR is running
  const isChapterOcrRunning = detail?.ocr_status === 'queued' || detail?.ocr_status === 'running';
  const hasAnyGuideJob = chapters.some((c) => c.guide_job_status === 'queued' || c.guide_job_status === 'running')
    || detail?.guide_job_status === 'queued'
    || detail?.guide_job_status === 'running';

  useEffect(() => {
    if (!isChapterOcrRunning && !hasAnyGuideJob) return;
    const timer = setInterval(() => {
      loadChapters(true).catch(() => {});
      if (selectedId) {
        loadChapterDetail(selectedId).catch(() => {});
      }
    }, 2500);
    return () => clearInterval(timer);
  }, [isChapterOcrRunning, hasAnyGuideJob, selectedId]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streamingReply, chatOpen]);

  const handleGenerateGuide = async () => {
    if (!detail) return;
    setViewMode('guide');
    setError('');
    try {
      await api.post(`/api/chapters/${detail.id}/generate-guide-async`, { focusStyle });
      await Promise.all([loadChapters(true), loadChapterDetail(detail.id)]);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleGenerateAllGuides = async () => {
    const pendingCount = chapters.filter(
      (c) => !c.has_guide && c.guide_job_status !== 'queued' && c.guide_job_status !== 'running'
    ).length;
    if (pendingCount === 0) return;
    if (!confirm(`将为剩余 ${pendingCount} 个未精讲章节启动后台并发精讲（每次 3 章并行，切页面/关浏览器不受影响），确定开始？`)) {
      return;
    }
    setStartingBatch(true);
    setError('');
    try {
      await api.post(`/api/chapters/course/${course.id}/generate-all-guides`, { focusStyle });
      await loadChapters(true);
      if (selectedId) await loadChapterDetail(selectedId);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setStartingBatch(false);
    }
  };

  const handleCancelQueued = async () => {
    await api.post(`/api/chapters/course/${course.id}/cancel-queued-guides`, {});
    await loadChapters(true);
    if (selectedId) await loadChapterDetail(selectedId);
  };

  const handleStopChat = () => {
    if (chatAbortRef.current) {
      chatAbortRef.current.abort();
      chatAbortRef.current = null;
    }
  };

  const handleSendChat = async (presetText?: string) => {
    if (!detail) return;
    const targetChapterId = detail.id;
    const text = (presetText ?? chatInput).trim();
    if (!text || chatStreaming) return;

    setChatInput('');
    setChatStreaming(true);
    setStreamingReply('');
    setChatStatusNote('');
    setLastFailedPrompt('');
    setError('');

    const controller = new AbortController();
    chatAbortRef.current = controller;

    const optimisticUser: TutorMessage = {
      id: `temp-${Date.now()}`,
      role: 'user',
      content: text,
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUser]);

    let acc = '';
    try {
      await streamSSE(
        `/api/chapters/${targetChapterId}/chat`,
        { message: text },
        {
          signal: controller.signal,
          onDelta: (chunk) => {
            if (activeChapterRef.current !== targetChapterId) return;
            acc += chunk;
            setStreamingReply(acc);
          },
          onDone: (full) => {
            if (activeChapterRef.current !== targetChapterId) return;
            setMessages((prev) => [
              ...prev,
              {
                id: `asst-${Date.now()}`,
                role: 'assistant',
                content: full || acc,
                created_at: new Date().toISOString(),
              },
            ]);
            setStreamingReply('');
            setChatStatusNote('');
          },
          onAborted: (partial) => {
            if (activeChapterRef.current !== targetChapterId) return;
            const kept = (partial || acc).trim();
            if (kept) {
              setMessages((prev) => [
                ...prev,
                {
                  id: `asst-aborted-${Date.now()}`,
                  role: 'assistant',
                  content: kept.includes('已停止生成') ? kept : `${kept}\n\n> *[已停止生成 · 以上为已保留的部分内容]*`,
                  created_at: new Date().toISOString(),
                },
              ]);
            }
            setStreamingReply('');
            setChatStatusNote('已停止生成（已保留部分回复）');
          },
          onError: (msg, partial) => {
            if (activeChapterRef.current !== targetChapterId) return;
            const kept = (partial || acc).trim();
            if (kept) {
              setMessages((prev) => [
                ...prev,
                {
                  id: `asst-partial-${Date.now()}`,
                  role: 'assistant',
                  content: `${kept}\n\n> *[连接中断 · 以上为已保留的部分内容]*`,
                  created_at: new Date().toISOString(),
                },
              ]);
            }
            setStreamingReply('');
            setError(msg);
            setLastFailedPrompt(text);
          },
        }
      );
    } catch (err) {
      if (activeChapterRef.current === targetChapterId) {
        setError((err as Error).message);
        setLastFailedPrompt(text);
      }
    } finally {
      if (chatAbortRef.current === controller) {
        chatAbortRef.current = null;
      }
      if (activeChapterRef.current === targetChapterId) {
        setChatStreaming(false);
      }
    }
  };

  const handleClearChat = async () => {
    if (!detail) return;
    await api.delete(`/api/chapters/${detail.id}/chat`);
    setMessages([]);
  };

  const handleAddChapter = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newContent.trim()) return;
    const created = await api.post<ChapterDetail>(`/api/chapters/course/${course.id}`, {
      title: newTitle,
      content: newContent,
    });
    setAddOpen(false);
    setNewTitle('');
    setNewContent('');
    await loadChapters(false);
    setSelectedId(created.id);
  };

  const handleDeleteChapter = async (id: string) => {
    if (!confirm('确定删除该章节吗？')) return;
    await api.delete(`/api/chapters/${id}`);
    await loadChapters(false);
  };

  const isCurrentGenerating = detail?.guide_job_status === 'running' || detail?.guide_job_status === 'queued';
  const activeGuideText =
    detail?.guide_job_status === 'running' && detail?.live_guide_markdown
      ? detail.live_guide_markdown
      : detail?.guide_markdown || '';
  const unexplainedCount = chapters.filter(
    (c) => !c.has_guide && c.guide_job_status !== 'queued' && c.guide_job_status !== 'running'
  ).length;
  const runningCount = chapters.filter((c) => c.guide_job_status === 'running').length;
  const queuedCount = chapters.filter((c) => c.guide_job_status === 'queued').length;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 min-h-[75vh]">
      {/* Left Chapter List */}
      <div className="lg:col-span-3 rounded-2xl border border-slate-200 bg-white flex flex-col overflow-hidden max-h-[82vh]">
        <div className="border-b border-slate-100 px-4 py-3 bg-slate-50/70 space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <BookOpen className="h-4 w-4 text-indigo-600" />
              <span className="text-sm font-bold text-slate-800">课本章节 ({chapters.length})</span>
            </div>
            {isAdmin && (
              <button
                onClick={() => setAddOpen(true)}
                className="rounded-lg p-1 text-slate-500 hover:bg-indigo-50 hover:text-indigo-600"
                title="手动添加章节（仅管理员）"
              >
                <Plus className="h-4 w-4" />
              </button>
            )}
          </div>

          {isAdmin && unexplainedCount > 0 && (
            <button
              onClick={handleGenerateAllGuides}
              disabled={startingBatch}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-50 border border-indigo-200 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
            >
              {startingBatch ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              一键批量精讲剩余 {unexplainedCount} 章（3章并发）
            </button>
          )}

          {(runningCount > 0 || queuedCount > 0) && (
            <div className="flex items-center justify-between rounded-lg bg-indigo-600/10 px-2.5 py-1.5 text-[11px] text-indigo-800 font-medium">
              <span className="inline-flex items-center gap-1">
                <Loader2 className="h-3 w-3 animate-spin" />
                并发中 {runningCount} · 排队 {queuedCount}
              </span>
              {queuedCount > 0 && (
                <button onClick={handleCancelQueued} className="text-rose-600 hover:underline font-semibold">
                  取消排队
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {chapters.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-400">
              暂未导入课本章节，请先到「资料中心」上传课本/课件，或点击右上角 + 手动添加。
            </div>
          ) : (
            chapters.map((ch, idx) => {
              const active = ch.id === selectedId;
              return (
                <div
                  key={ch.id}
                  onClick={() => setSelectedId(ch.id)}
                  className={`group cursor-pointer px-4 py-3.5 transition ${
                    active ? 'bg-indigo-50/80 border-l-4 border-indigo-600' : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="text-sm font-semibold text-slate-800 leading-snug">
                      {idx + 1}. {ch.title}
                    </div>
                    {isAdmin && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteChapter(ch.id);
                        }}
                        className="opacity-0 group-hover:opacity-100 rounded p-0.5 text-slate-400 hover:text-rose-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[11px]">
                    <span className="text-slate-400">{ch.char_count.toLocaleString()} 字</span>
                    {ch.guide_job_status === 'running' ? (
                      <span className="inline-flex items-center gap-1 text-indigo-600 font-semibold">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        {ch.guide_job_chars
                          ? `写作中 ${(ch.guide_job_chars / 1000).toFixed(1)}k字`
                          : ch.guide_job_reasoning_chars
                            ? `思考中 ${(ch.guide_job_reasoning_chars / 1000).toFixed(1)}k字`
                            : '生成中...'}
                      </span>
                    ) : ch.guide_job_status === 'queued' ? (
                      <span className="text-amber-600 font-medium">排队中...</span>
                    ) : ch.guide_job_status === 'error' ? (
                      <span className="text-rose-600 font-medium">生成失败</span>
                    ) : ch.has_guide ? (
                      <span className="inline-flex items-center gap-1 text-emerald-600 font-medium">
                        <CheckCircle2 className="h-3 w-3" /> 已精讲
                      </span>
                    ) : (
                      <span className="text-slate-400">待精讲</span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Right Main Reading + Tutor Workspace */}
      <div className="lg:col-span-9 flex flex-col gap-4">
        {!detail ? (
          <div className="flex-1 rounded-2xl border border-slate-200 bg-white flex flex-col items-center justify-center p-12 text-center">
            <BookOpen className="h-10 w-10 text-slate-300 mb-3" />
            <div className="text-base font-semibold text-slate-700">请选择左侧章节开始全面精讲</div>
            <p className="text-xs text-slate-400 mt-1">系统会自动结合你上传的「老师重点」与「往年真题」，生成带公式推导与思维导图的逐节精讲</p>
          </div>
        ) : (
          <>
            {/* Chapter Action Toolbar */}
            <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div>
                  <h2 className="text-lg font-bold text-slate-900">{detail.title}</h2>
                  {chapterKps.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      {chapterKps.map((kp) => {
                        const isRead = Boolean(readKpIds[kp.id]);
                        const isBusy = lightingKpId === kp.id;
                        return (
                          <button
                            key={kp.id}
                            type="button"
                            disabled={isBusy}
                            onClick={async () => {
                              setLightingKpId(kp.id);
                              try {
                                await masteryApi.recordKpLearningEvent(kp.id, 'guide_read', detail.id);
                                setReadKpIds((prev) => ({ ...prev, [kp.id]: true }));
                              } catch {
                                // ignore transient network failure
                              } finally {
                                setLightingKpId(null);
                              }
                            }}
                            title="点击确认已精读该知识点讲义，将在知识星图中点亮此单节点（不会批量点亮整章）"
                            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                              isRead
                                ? 'bg-sky-50 text-sky-700 border border-sky-300'
                                : kp.importance === 'high'
                                  ? 'bg-rose-50 text-rose-700 border border-rose-200 hover:border-sky-300 hover:bg-sky-50 hover:text-sky-700'
                                  : 'bg-slate-100 text-slate-600 border border-transparent hover:border-sky-300 hover:bg-sky-50 hover:text-sky-700'
                            }`}
                          >
                            {isBusy ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : isRead ? (
                              <CheckCircle2 className="h-3 w-3 text-sky-600" />
                            ) : kp.importance === 'high' ? (
                              <span>🔥</span>
                            ) : null}
                            {kp.name}
                            {isRead && <span className="text-[10px] text-sky-600">已点亮</span>}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {isAdmin && (
                    <>
                      <select
                        value={focusStyle}
                        onChange={(e) => setFocusStyle(e.target.value as typeof focusStyle)}
                        className="rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700"
                      >
                        <option value="comprehensive">全面逐节精讲模式</option>
                        <option value="derivation">硬核公式推导/代码模式</option>
                        <option value="cram">考前极速冲刺模式</option>
                      </select>

                      <button
                        onClick={handleGenerateGuide}
                        disabled={isCurrentGenerating}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                      >
                        {isCurrentGenerating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                        {detail.guide_job_status === 'queued'
                          ? '已加入队列...'
                          : detail.guide_job_status === 'running'
                            ? detail.guide_job_chars
                              ? `后台写作中 (${detail.guide_job_chars}字)`
                              : detail.guide_job_reasoning_chars
                                ? `模型思考中 (${detail.guide_job_reasoning_chars}字)`
                                : '后台生成中...'
                            : activeGuideText
                              ? '重新生成精讲'
                              : 'AI 生成本章全面精讲'}
                      </button>
                    </>
                  )}

                  {userId && detail && (
                    <button
                      type="button"
                      data-testid="textbook-open-handwriting-note-btn"
                      onClick={() => setNoteStudioOpen(true)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2 text-xs font-bold text-emerald-800 hover:bg-emerald-100 whitespace-nowrap"
                    >
                      <NotebookPen className="h-3.5 w-3.5" /> 分屏手写笔记
                    </button>
                  )}

                  <button
                    onClick={() => setChatOpen((v) => !v)}
                    className={`inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-semibold transition ${
                      chatOpen
                        ? 'border-indigo-500 bg-indigo-50 text-indigo-700'
                        : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <MessageSquare className="h-3.5 w-3.5" />
                    追问 AI 助教 ({messages.length})
                  </button>

                  <button
                    onClick={() => onJumpToDrill(detail.id)}
                    className="inline-flex items-center gap-1 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-700 hover:bg-emerald-100"
                  >
                    刷本章题目 →
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2.5">
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setViewMode('guide')}
                    className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                      viewMode === 'guide' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    AI 全面精讲讲义
                  </button>
                  <button
                    onClick={() => setViewMode('raw')}
                    className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                      viewMode === 'raw' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    <FileText className="h-3.5 w-3.5" /> 课本提取文字 ({detail.content.length.toLocaleString()} 字)
                  </button>
                  {detail.has_pdf === 1 && detail.material_id && (
                    <button
                      onClick={() => {
                        setPdfPage(detail.start_page || 1);
                        setViewMode('pdf');
                      }}
                      className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                        viewMode === 'pdf' ? 'bg-indigo-600 text-white' : 'text-indigo-700 bg-indigo-50 hover:bg-indigo-100'
                      }`}
                    >
                      <BookOpen className="h-3.5 w-3.5" /> 查看原版 PDF (第 {detail.start_page || 1} 页)
                    </button>
                  )}
                </div>

                {isChapterOcrRunning && (
                  <div className="inline-flex items-center gap-1.5 rounded-full bg-indigo-50 border border-indigo-200 px-3 py-1 text-[11px] font-semibold text-indigo-700">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    后台 OCR 识别中：第 {detail.ocr_progress || 0} / {detail.ocr_total_pages || '?'} 页（已识别内容可直接使用）
                  </div>
                )}
              </div>
            </div>

            {error && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
                {error}
              </div>
            )}

            {/* Reading Body + Optional Side Chat */}
            <div className={`grid gap-4 ${chatOpen ? 'grid-cols-1 xl:grid-cols-12' : 'grid-cols-1'}`}>
              <div
                className={`${
                  chatOpen ? 'xl:col-span-7' : ''
                } rounded-2xl border border-slate-200 bg-white ${
                  viewMode === 'pdf' ? 'p-0 overflow-hidden h-[76vh] flex flex-col' : 'p-6 overflow-y-auto max-h-[68vh]'
                }`}
              >
                {viewMode === 'pdf' && detail.material_id ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50 px-4 py-2 text-xs">
                      <span className="text-slate-600">
                        已自动定位到本章起始页（PDF 物理第 <strong className="text-indigo-700">{detail.start_page || 1}</strong> 页）
                      </span>
                      <div className="flex items-center gap-2">
                        <label className="inline-flex items-center gap-1 text-slate-500">
                          跳页：
                          <input
                            type="number"
                            min={1}
                            value={pdfPage}
                            onChange={(e) => setPdfPage(Math.max(1, Number(e.target.value) || 1))}
                            className="w-16 rounded-md border border-slate-300 bg-white px-2 py-0.5 text-center text-xs"
                          />
                        </label>
                        <a
                          href={`/api/materials/${detail.material_id}/file#page=${pdfPage}`}
                          target="_blank"
                          rel="noreferrer"
                          className="rounded-md bg-white border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-50"
                        >
                          新标签页打开 ↗
                        </a>
                      </div>
                    </div>
                    <iframe
                      key={`${detail.material_id}-${pdfPage}`}
                      src={`/api/materials/${detail.material_id}/file?p=${pdfPage}#page=${pdfPage}`}
                      title={detail.title}
                      className="flex-1 w-full bg-slate-100"
                    />
                  </>
                ) : viewMode === 'raw' ? (
                  <pre className="whitespace-pre-wrap text-sm leading-relaxed text-slate-700 font-sans">
                    {detail.content}
                  </pre>
                ) : activeGuideText ? (
                  <div>
                    {isCurrentGenerating && (
                      <div className="mb-3 inline-flex items-center gap-2 rounded-full bg-indigo-50 px-3 py-1 text-xs font-medium text-indigo-700">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        AI 正在后台撰写本章精讲（已写 {detail.guide_job_chars || activeGuideText.length} 字，可随意切换其他章节同时生成）...
                      </div>
                    )}
                    <RichContent content={activeGuideText} streaming={isCurrentGenerating} />
                  </div>
                ) : isCurrentGenerating ? (
                  <div className="py-16 text-center space-y-2">
                    <Loader2 className="h-9 w-9 text-indigo-500 animate-spin mx-auto" />
                    <div className="text-sm font-bold text-slate-800">
                      {detail.guide_job_status === 'queued'
                        ? '本章已加入后台并发队列，马上开始生成...'
                        : detail.guide_job_reasoning_chars
                          ? `模型正在深度思考中（已思考 ${detail.guide_job_reasoning_chars} 字，思考完立即输出正文）...`
                          : 'AI 正在后台撰写本章全面精讲...'}
                    </div>
                    <p className="text-xs text-slate-500">你可以直接切到其他章节继续点生成，或去刷题，后台写完会自动保存。</p>
                  </div>
                ) : (
                  <div className="py-16 text-center">
                    <Sparkles className="h-10 w-10 text-indigo-300 mx-auto mb-3" />
                    <div className="text-base font-bold text-slate-800">本章尚未生成 AI 全面精讲</div>
                    <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
                      点击上方「AI 生成本章全面精讲」，系统会自动阅读本章课本原文、结合你上传的老师重点与真题风格，生成知识脉络图、公式推导、避坑指南与例题拆解。
                    </p>
                    <button
                      onClick={handleGenerateGuide}
                      disabled={isCurrentGenerating}
                      className="mt-5 inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
                    >
                      <Sparkles className="h-4 w-4" /> 立即生成本章精讲
                    </button>
                  </div>
                )}
              </div>

              {/* Chapter AI Tutor Drawer */}
              {chatOpen && (
                <div className="xl:col-span-5 rounded-2xl border border-slate-200 bg-white flex flex-col max-h-[68vh] overflow-hidden">
                  <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3 bg-slate-50/70">
                    <span className="text-xs font-bold text-slate-800">本章专属 AI 助教（已加载课本原文）</span>
                    <div className="flex items-center gap-1">
                      <button
                        onClick={handleClearChat}
                        className="rounded p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-600"
                        title="清空对话"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </button>
                      <button
                        onClick={() => setChatOpen(false)}
                        className="rounded p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-600"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="flex-1 overflow-y-auto p-4 space-y-3">
                    {messages.length === 0 && !streamingReply && (
                      <div className="space-y-2 py-4">
                        <p className="text-xs text-slate-500 text-center mb-3">看不懂某个推导或概念？直接追问：</p>
                        {[
                          '用最通俗的例子重新解释本章最难的核心概念',
                          '把本章所有必背公式和适用前提条件列成速查表',
                          '给我出一道本章最容易踩坑的概念辨析小测试',
                        ].map((q) => (
                          <button
                            key={q}
                            onClick={() => handleSendChat(q)}
                            className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-left text-xs text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/60"
                          >
                            💡 {q}
                          </button>
                        ))}
                      </div>
                    )}

                    {messages.map((m) => (
                      <div
                        key={m.id}
                        className={`rounded-xl px-3.5 py-2.5 text-sm ${
                          m.role === 'user'
                            ? 'ml-6 bg-indigo-600 text-white'
                            : 'mr-3 bg-slate-50 border border-slate-200 text-slate-800'
                        }`}
                      >
                        {m.role === 'user' ? (
                          <div className="whitespace-pre-wrap">{m.content}</div>
                        ) : (
                          <RichContent content={m.content} className="text-xs" />
                        )}
                      </div>
                    ))}

                    {streamingReply && (
                      <div className="mr-3 rounded-xl bg-slate-50 border border-indigo-200 px-3.5 py-2.5">
                        <RichContent content={streamingReply} className="text-xs" streaming={chatStreaming} />
                      </div>
                    )}
                    {chatStatusNote && (
                      <div className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                        {chatStatusNote}
                      </div>
                    )}
                    {lastFailedPrompt && !chatStreaming && (
                      <div className="flex items-center justify-between gap-2 text-[11px] text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5">
                        <span>上次生成未能完整结束</span>
                        <button
                          type="button"
                          onClick={() => void handleSendChat(lastFailedPrompt)}
                          className="rounded bg-rose-600 px-2 py-0.5 font-bold text-white hover:bg-rose-700"
                        >
                          重新生成
                        </button>
                      </div>
                    )}
                    <div ref={chatEndRef} />
                  </div>

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      handleSendChat();
                    }}
                    className="border-t border-slate-100 p-3 flex items-center gap-2"
                  >
                    <input
                      type="text"
                      value={chatInput}
                      onChange={(e) => setChatInput(e.target.value)}
                      placeholder="输入不懂的公式、步骤或代码..."
                      disabled={chatStreaming}
                      className="flex-1 rounded-xl border border-slate-300 px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
                    />
                    {chatStreaming ? (
                      <button
                        type="button"
                        onClick={handleStopChat}
                        className="inline-flex items-center gap-1 rounded-xl bg-rose-600 px-2.5 py-2 text-xs font-bold text-white hover:bg-rose-700"
                        title="停止生成并保留已有内容"
                      >
                        <Square className="h-3.5 w-3.5 fill-white" /> 停止
                      </button>
                    ) : (
                      <button
                        type="submit"
                        disabled={!chatInput.trim()}
                        className="rounded-xl bg-indigo-600 p-2 text-white hover:bg-indigo-700 disabled:opacity-50"
                      >
                        <Send className="h-4 w-4" />
                      </button>
                    )}
                  </form>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Add Manual Chapter Modal */}
      {addOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-2xl rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-6 py-4">
              <h3 className="text-base font-bold text-slate-900">手动新增课本章节</h3>
              <button onClick={() => setAddOpen(false)} className="text-slate-400 hover:text-slate-600">
                <X className="h-5 w-5" />
              </button>
            </div>
            <form onSubmit={handleAddChapter} className="p-6 space-y-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">章节标题</label>
                <input
                  type="text"
                  required
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="例如：第四章 动态规划与贪心算法"
                  className="w-full rounded-xl border border-slate-300 px-3.5 py-2 text-sm"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">章节正文 / 笔记内容</label>
                <textarea
                  rows={10}
                  required
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                  placeholder="粘贴本章课本内容或讲义..."
                  className="w-full rounded-xl border border-slate-300 px-3.5 py-2 text-sm"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setAddOpen(false)} className="rounded-xl px-4 py-2 text-sm text-slate-600 hover:bg-slate-100">
                  取消
                </button>
                <button type="submit" className="rounded-xl bg-indigo-600 px-5 py-2 text-sm font-semibold text-white hover:bg-indigo-700">
                  添加章节
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {noteStudioOpen && userId && detail && (
        <Suspense fallback={null}>
          <LazyTextbookNoteStudio
            userId={userId}
            target={{
              targetType: 'chapter',
              targetId: detail.id,
              courseId: course.id,
              title: `${detail.title} · 章节笔记`,
              ensureHandwritingPage: true,
            }}
            initialMode="handwriting"
            leftReferencePane={{
              title: detail.title,
              subtitle: `${course.name} · 章节精讲`,
              quoteMarkdown: activeGuideText || detail.content || '',
              content: (
                <div className="text-xs leading-relaxed">
                  <RichContent content={activeGuideText || detail.content || '（暂无章节正文）'} />
                </div>
              ),
            }}
            onClose={() => setNoteStudioOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
};
