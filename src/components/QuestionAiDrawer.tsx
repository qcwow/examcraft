import React, { useEffect, useRef, useState } from 'react';
import {
  Bot,
  X,
  Maximize2,
  Minimize2,
  Send,
  Square,
  RotateCcw,
  Plus,
  Trash2,
  Copy,
  Check,
  Star,
  BookMarked,
  Sparkles,
  Quote,
  GripVertical,
  Lightbulb,
  Zap,
  BookOpen,
} from 'lucide-react';
import { aiAgentApi } from '../features/ai-agent';
import { mediaApi } from '../shared/api/media';
import { QuestionMedia } from '../shared/components/QuestionMedia';
import type { QuestionMediaItem } from '../../shared/contracts/index';
import { RichContent } from './RichContent';

export type TutorMode = 'hint' | 'detailed' | 'exam_fast';

export interface QuestionAiUsageInfo {
  logId: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  estimatedCost: number | null;
  currency: string;
  usageSource: string;
}

export interface QuestionAiMessage {
  id: string;
  conversationId: string;
  questionId: string;
  seq: number;
  role: 'user' | 'assistant';
  content: string;
  quotedText: string;
  mode: TutorMode;
  isBookmarked: boolean;
  addedToNote: boolean;
  usage: QuestionAiUsageInfo | null;
  status: string;
  createdAt: string;
}

interface QuestionAiConversation {
  id: string;
  title: string;
  mode: TutorMode;
  messageCount: number;
  hasMemorySummary: boolean;
  updatedAt: string;
}

interface QuickPromptItem {
  label: string;
  prompt: string;
  category: string;
}

export interface SelectionAskRequest {
  quotedText: string;
  autoPrompt?: string;
  seq: number;
}

const SELECTION_ACTIONS: Array<{ label: string; prompt: string | null }> = [
  { label: '解释这一步', prompt: '请重点详细解释我选中的这一步是什么意思、为什么成立？' },
  { label: '为什么这样做', prompt: '请解释这里为什么要这样做？如果不这样做会有什么问题？' },
  { label: '详细推导', prompt: '请把选中部分的完整推导过程一步步展开，不要跳步。' },
  { label: '举个例子', prompt: '请结合这道题，给我举一个具体直观的小例子来理解选中部分。' },
  { label: '通俗解释', prompt: '请用大白话和通俗类比重新解释选中的这段内容。' },
  { label: '针对此处提问', prompt: null },
];

/**
 * Reusable text-selection floating popover ("划词追问") that attaches to any containerRef
 * (question stem, explanation, code block, or AI reply area).
 */
export const SelectionAskPopover: React.FC<{
  containerRef: React.RefObject<HTMLElement | null>;
  disabled?: boolean;
  onAction: (quotedText: string, autoPrompt?: string) => void;
}> = ({ containerRef, disabled = false, onAction }) => {
  const [popup, setPopup] = useState<{ text: string; top: number; left: number } | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (disabled) {
      setPopup(null);
      return;
    }

    const handleSelectionCheck = (ev: MouseEvent | TouchEvent) => {
      if (popRef.current && ev.target instanceof Node && popRef.current.contains(ev.target)) {
        return;
      }
      setTimeout(() => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
          setPopup(null);
          return;
        }
        const text = sel.toString().trim();
        if (text.length < 2 || text.length > 900) {
          setPopup(null);
          return;
        }
        const container = containerRef.current;
        if (!container) return;
        const range = sel.getRangeAt(0);
        const anchorNode = range.commonAncestorContainer;
        if (!container.contains(anchorNode)) {
          setPopup(null);
          return;
        }
        const rect = range.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
          setPopup(null);
          return;
        }
        const top = Math.max(12, rect.top - 48);
        const left = Math.min(Math.max(12, rect.left + rect.width / 2), window.innerWidth - 180);
        setPopup({ text, top, left });
      }, 15);
    };

    const handleScrollOrKey = () => setPopup(null);

    document.addEventListener('mouseup', handleSelectionCheck);
    document.addEventListener('touchend', handleSelectionCheck);
    window.addEventListener('scroll', handleScrollOrKey, true);
    return () => {
      document.removeEventListener('mouseup', handleSelectionCheck);
      document.removeEventListener('touchend', handleSelectionCheck);
      window.removeEventListener('scroll', handleScrollOrKey, true);
    };
  }, [containerRef, disabled]);

  if (!popup) return null;

  return (
    <div
      ref={popRef}
      style={{ top: popup.top, left: popup.left, transform: 'translateX(-50%)' }}
      className="fixed z-[70] flex flex-wrap items-center gap-1 rounded-xl border border-indigo-200 bg-slate-900/95 px-2 py-1.5 text-[11px] text-white shadow-xl backdrop-blur"
    >
      <Sparkles className="h-3.5 w-3.5 text-amber-300 shrink-0 mr-0.5" />
      {SELECTION_ACTIONS.map((act) => (
        <button
          key={act.label}
          type="button"
          onMouseDown={(e) => {
            e.preventDefault();
            const q = popup.text;
            setPopup(null);
            window.getSelection()?.removeAllRanges();
            onAction(q, act.prompt || undefined);
          }}
          className="rounded-lg px-2 py-1 font-semibold hover:bg-indigo-600 transition whitespace-nowrap"
        >
          {act.label}
        </button>
      ))}
    </div>
  );
};

interface QuestionAiDrawerProps {
  open: boolean;
  onClose: () => void;
  embedded?: boolean;
  questionId: string | null;
  questionLabel?: string;
  answerRevealed: boolean;
  userAnswer?: string;
  latestFeedback?: string;
  examId?: string;
  pendingSelection?: SelectionAskRequest | null;
  onClearPendingSelection?: () => void;
  onNoteAdded?: (
    questionId: string,
    noteMarkdown: string,
    meta?: { courseId?: string; isBookmarked?: boolean; updatedAt?: string }
  ) => void;
}

function formatUsageFooter(u: QuestionAiUsageInfo | null): string | null {
  if (!u) return null;
  if (u.usageSource !== 'provider_usage' || u.totalTokens === null) {
    return '本次用量未知';
  }
  const sym = u.currency === 'USD' ? '$' : '¥';
  const costText = u.estimatedCost !== null ? ` · 本次预估费用 ${sym}${u.estimatedCost.toFixed(4)}` : ' · 费用未定价';
  return `本次消耗 ${u.totalTokens.toLocaleString('zh-CN')} Tokens${costText}`;
}

export const QuestionAiDrawer: React.FC<QuestionAiDrawerProps> = ({
  open,
  onClose,
  embedded = false,
  questionId,
  questionLabel,
  answerRevealed,
  userAnswer,
  latestFeedback,
  examId,
  pendingSelection,
  onClearPendingSelection,
  onNoteAdded,
}) => {
  const [width, setWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('ec_qai_width') || 460);
    return Number.isFinite(saved) ? Math.max(360, Math.min(760, saved)) : 460;
  });
  const [fullScreen, setFullScreen] = useState(false);

  const [conversations, setConversations] = useState<QuestionAiConversation[]>([]);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [messages, setMessages] = useState<QuestionAiMessage[]>([]);
  const [questionMedia, setQuestionMedia] = useState<QuestionMediaItem[]>([]);
  const [showMediaRef, setShowMediaRef] = useState(true);
  const [quickPrompts, setQuickPrompts] = useState<QuickPromptItem[]>([]);
  const [mode, setMode] = useState<TutorMode>(answerRevealed ? 'detailed' : 'hint');
  const [loadingState, setLoadingState] = useState(false);

  const [input, setInput] = useState('');
  const [quotedText, setQuotedText] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamDraft, setStreamDraft] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [noteToast, setNoteToast] = useState('');

  const abortRef = useRef<AbortController | null>(null);
  const activeQuestionRef = useRef<string | null>(questionId);
  const messagesBoxRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const draggingRef = useRef(false);

  // Sync default mode when answerRevealed transitions
  useEffect(() => {
    setMode(answerRevealed ? 'detailed' : 'hint');
  }, [answerRevealed, questionId]);

  // Abort in-flight stream & switch conversation cleanly whenever questionId changes!
  useEffect(() => {
    activeQuestionRef.current = questionId;
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setStreaming(false);
    setStreamDraft('');
    setErrorMsg('');
    setQuotedText('');
    setConversations([]);
    setActiveConvId(null);
    setMessages([]);
    setQuestionMedia([]);

    if (open && questionId) {
      void loadQuestionState(questionId);
      mediaApi
        .listQuestionMedia(questionId, answerRevealed)
        .then((res) => {
          if (activeQuestionRef.current === questionId) {
            setQuestionMedia(res.items || []);
          }
        })
        .catch(() => {
          // non-blocking
        });
    }
  }, [questionId, open, answerRevealed]);

  // Auto-scroll messages when streaming or new messages arrive
  useEffect(() => {
    const el = messagesBoxRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, streamDraft]);

  // Handle incoming 划词追问 request from parent question pane
  useEffect(() => {
    if (!pendingSelection || !open || !questionId) return;
    const { quotedText: qt, autoPrompt } = pendingSelection;
    onClearPendingSelection?.();
    if (autoPrompt) {
      void sendAsk(autoPrompt, qt);
    } else {
      setQuotedText(qt);
      setTimeout(() => inputRef.current?.focus(), 60);
    }
  }, [pendingSelection?.seq, open, questionId]);

  // Desktop width drag resize
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!draggingRef.current) return;
      const nextW = Math.max(360, Math.min(780, window.innerWidth - e.clientX));
      setWidth(nextW);
      localStorage.setItem('ec_qai_width', String(nextW));
    };
    const onUp = () => {
      draggingRef.current = false;
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const loadQuestionState = async (qId: string, convId?: string) => {
    setLoadingState(true);
    setErrorMsg('');
    try {
      const res = await aiAgentApi.getQuestionTutorState<{
        quickPrompts: QuickPromptItem[];
        conversations: QuestionAiConversation[];
        activeConversationId: string | null;
        messages: QuestionAiMessage[];
      }>(qId, { answerRevealed, conversationId: convId });

      if (activeQuestionRef.current !== qId) return;
      setQuickPrompts(res.quickPrompts || []);
      setConversations(res.conversations || []);
      setActiveConvId(res.activeConversationId);
      setMessages(res.messages || []);
    } catch (e) {
      if (activeQuestionRef.current === qId) {
        setErrorMsg((e as Error).message);
      }
    } finally {
      if (activeQuestionRef.current === qId) {
        setLoadingState(false);
      }
    }
  };

  const handleStopStream = () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  };

  const sendAsk = async (
    promptText: string,
    overrideQuote?: string,
    options?: { regenerate?: boolean }
  ) => {
    const targetQId = questionId;
    if (!targetQId || streaming) return;
    const cleanText = promptText.trim();
    const quoteToSend = overrideQuote !== undefined ? overrideQuote : quotedText;
    if (!cleanText && !options?.regenerate) return;

    setErrorMsg('');
    setStreaming(true);
    setStreamDraft('');
    if (!options?.regenerate) {
      setInput('');
      setQuotedText('');
    }

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await fetch(`/api/question-ai/question/${encodeURIComponent(targetQId)}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          conversationId: activeConvId || undefined,
          message: cleanText,
          quotedText: quoteToSend,
          mode: !answerRevealed ? 'hint' : mode,
          answerRevealed,
          userAnswer,
          latestFeedback,
          examId,
          regenerate: Boolean(options?.regenerate),
        }),
      });

      if (!res.ok || !res.body) {
        let msg = `提问失败 (${res.status})`;
        try {
          const errData = (await res.json()) as { error?: string };
          if (errData.error) msg = errData.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (activeQuestionRef.current !== targetQId) {
          controller.abort();
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';

        for (const part of parts) {
          const line = part.split('\n').find((l) => l.startsWith('data:'));
          if (!line) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          try {
            const evt = JSON.parse(payload) as {
              type: string;
              conversationId?: string;
              questionId?: string;
              userMessage?: QuestionAiMessage;
              assistantMessage?: QuestionAiMessage;
              content?: string;
              error?: string;
            };
            if (evt.questionId && evt.questionId !== activeQuestionRef.current) continue;

            if (evt.type === 'meta') {
              if (evt.conversationId) setActiveConvId(evt.conversationId);
              if (evt.userMessage && !options?.regenerate) {
                setMessages((prev) => [...prev, evt.userMessage!]);
              } else if (options?.regenerate) {
                setMessages((prev) => (prev.length > 0 && prev[prev.length - 1].role === 'assistant' ? prev.slice(0, -1) : prev));
              }
            } else if (evt.type === 'delta' && evt.content) {
              setStreamDraft((prev) => prev + evt.content);
            } else if (evt.type === 'done' && evt.assistantMessage) {
              setStreamDraft('');
              setMessages((prev) => [...prev, evt.assistantMessage!]);
              // Refresh conversation list metadata cleanly
              void loadQuestionState(targetQId, evt.conversationId || activeConvId || undefined);
            } else if (evt.type === 'error') {
              setErrorMsg(evt.error || 'AI 生成失败');
            }
          } catch {
            // ignore malformed event
          }
        }
      }
    } catch (err) {
      const e = err as Error;
      if (e.name === 'AbortError') {
        // Reload conversation state in case backend saved aborted partial response
        if (activeQuestionRef.current === targetQId) {
          setTimeout(() => {
            if (activeQuestionRef.current === targetQId) {
              void loadQuestionState(targetQId, activeConvId || undefined);
            }
          }, 250);
        }
      } else if (activeQuestionRef.current === targetQId) {
        setErrorMsg(e.message || 'AI 助教请求失败');
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (activeQuestionRef.current === targetQId) {
        setStreaming(false);
        setStreamDraft('');
      }
    }
  };

  const handleNewConversation = async () => {
    if (!questionId || streaming) return;
    try {
      const created = await aiAgentApi.createQuestionConversation<QuestionAiConversation>(questionId, {
        title: '新对话',
        mode: !answerRevealed ? 'hint' : mode,
      });
      setConversations((prev) => [created, ...prev]);
      setActiveConvId(created.id);
      setMessages([]);
      setQuotedText('');
      setErrorMsg('');
    } catch (e) {
      setErrorMsg((e as Error).message);
    }
  };

  const handleClearHistory = async () => {
    if (!questionId || streaming) return;
    if (!window.confirm('确定清空你在本题下的所有个人 AI 追问记录吗？（不影响其他用户）')) return;
    try {
      await aiAgentApi.clearQuestionConversations(questionId);
      setConversations([]);
      setActiveConvId(null);
      setMessages([]);
    } catch (e) {
      setErrorMsg((e as Error).message);
    }
  };

  const handleToggleBookmark = async (msgId: string) => {
    try {
      const res = await aiAgentApi.toggleMessageBookmark(msgId);
      setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, isBookmarked: res.isBookmarked } : m)));
    } catch {
      // ignore
    }
  };

  const handleAddToNote = async (msgId: string) => {
    if (!questionId) return;
    try {
      const res = await aiAgentApi.addMessageToNote(msgId);
      setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, addedToNote: true } : m)));
      onNoteAdded?.(questionId, res.noteMarkdown, {
        courseId: res.courseId,
        isBookmarked: res.isBookmarked,
        updatedAt: res.updatedAt,
      });
      setNoteToast('已加入本题个人复习笔记！');
      setTimeout(() => setNoteToast(''), 2200);
    } catch (e) {
      setErrorMsg((e as Error).message);
    }
  };

  if (!open || !questionId) return null;

  const isInlineEmbedded = embedded && !fullScreen;

  const panelStyle: React.CSSProperties | undefined = isInlineEmbedded
    ? undefined
    : fullScreen
    ? { width: '100vw', maxWidth: '100vw' }
    : { width: `min(100vw, ${width}px)` };

  return (
    <div
      style={panelStyle}
      className={
        isInlineEmbedded
          ? 'flex flex-col h-full min-h-[540px] max-h-[calc(100vh-140px)] bg-white overflow-hidden'
          : `fixed inset-y-0 right-0 z-50 flex flex-col border-l border-slate-200 bg-white shadow-2xl transition-[width] duration-100 ${
              fullScreen ? '' : 'max-sm:inset-x-0 max-sm:top-10 max-sm:rounded-t-2xl max-sm:border-t max-sm:border-l-0'
            }`
      }
    >
      {/* Desktop resize handle (floating drawer mode only) */}
      {!fullScreen && !embedded && (
        <div
          onMouseDown={() => {
            draggingRef.current = true;
            document.body.style.userSelect = 'none';
          }}
          title="拖动调整面板宽度"
          className="hidden sm:flex absolute left-0 top-0 bottom-0 w-2 -translate-x-1 cursor-col-resize items-center justify-center group"
        >
          <div className="h-12 w-1 rounded-full bg-slate-300 group-hover:bg-indigo-500 transition" />
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-gradient-to-r from-indigo-50/90 to-white px-4 py-3">
        <div className="min-w-0 flex items-center gap-2">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white">
            <Bot className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <h3 className="truncate text-sm font-extrabold text-slate-900">题目专属 AI 助教</h3>
              {questionLabel && (
                <span className="truncate rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-bold text-indigo-700">
                  {questionLabel}
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-500 truncate">
              自动携带本题上下文与精准资料 · 支持选中文字直接追问
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            onClick={() => setFullScreen((v) => !v)}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
            title={fullScreen ? '收起全屏' : '全屏展开'}
          >
            {fullScreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
          </button>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
            title="收起对话面板"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Mode Switcher + Conversation Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/70 px-3.5 py-2 text-[11px]">
        <div className="flex items-center gap-1 rounded-lg bg-white p-0.5 border border-slate-200">
          {(
            [
              { id: 'hint', label: '提示模式', icon: Lightbulb, desc: '引导思路不剧透答案' },
              { id: 'detailed', label: '详细讲解', icon: BookOpen, desc: '完整推导不跳步' },
              { id: 'exam_fast', label: '考场速解', icon: Zap, desc: '快速得分套路' },
            ] as const
          ).map((m) => {
            const Icon = m.icon;
            const lockedOut = !answerRevealed && m.id !== 'hint';
            return (
              <button
                key={m.id}
                type="button"
                disabled={lockedOut}
                title={lockedOut ? '提交本题或查看答案后可切换为详细讲解/考场速解' : m.desc}
                onClick={() => setMode(m.id)}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-bold transition ${
                  mode === m.id
                    ? 'bg-indigo-600 text-white'
                    : lockedOut
                    ? 'text-slate-300 cursor-not-allowed'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                <Icon className="h-3 w-3" /> {m.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1">
          {conversations.length > 0 && (
            <select
              value={activeConvId || ''}
              onChange={(e) => {
                if (e.target.value && questionId) {
                  setActiveConvId(e.target.value);
                  void loadQuestionState(questionId, e.target.value);
                }
              }}
              className="max-w-[130px] rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700"
            >
              {conversations.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title} ({c.messageCount})
                </option>
              ))}
            </select>
          )}
          <button
            onClick={handleNewConversation}
            disabled={streaming}
            className="inline-flex items-center gap-0.5 rounded-lg border border-slate-200 bg-white px-2 py-1 font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-50"
            title="开启本题新对话"
          >
            <Plus className="h-3 w-3" /> 新对话
          </button>
          {conversations.length > 0 && (
            <button
              onClick={handleClearHistory}
              disabled={streaming}
              className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50"
              title="清空我在本题的历史对话"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Question Media Strip (for visual reference while asking AI Teacher) */}
      {questionMedia.length > 0 && (
        <div className="border-b border-slate-100 bg-slate-50/50 px-3.5 py-2">
          <button
            type="button"
            onClick={() => setShowMediaRef((v) => !v)}
            className="text-[11px] font-semibold text-indigo-700 hover:text-indigo-900"
          >
            {showMediaRef ? '▼ 收起本题配图参考' : `▶ 展开本题配图参考（${questionMedia.length} 张）`}
          </button>
          {showMediaRef && (
            <div className="mt-1.5">
              <QuestionMedia
                media={questionMedia}
                hideAnswerMedia={!answerRevealed}
                compact
              />
            </div>
          )}
        </div>
      )}

      {/* Quick Prompt Chips */}
      {quickPrompts.length > 0 && (
        <div className="flex items-center gap-1.5 overflow-x-auto border-b border-slate-100 px-3.5 py-2 no-scrollbar">
          {quickPrompts.slice(0, 10).map((qp) => (
            <button
              key={qp.label}
              type="button"
              disabled={streaming}
              onClick={() => void sendAsk(qp.prompt)}
              className="shrink-0 rounded-full border border-indigo-100 bg-indigo-50/70 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
            >
              {qp.label}
            </button>
          ))}
        </div>
      )}

      {noteToast && (
        <div className="bg-emerald-50 px-4 py-1.5 text-center text-xs font-semibold text-emerald-700 border-b border-emerald-100">
          {noteToast}
        </div>
      )}

      {/* Messages Area (also supports 划词追问 on AI answers!) */}
      <div ref={messagesBoxRef} className="relative flex-1 overflow-y-auto px-4 py-3 space-y-3.5 bg-slate-50/40">
        <SelectionAskPopover
          containerRef={messagesBoxRef}
          disabled={streaming}
          onAction={(text, autoPrompt) => {
            if (autoPrompt) {
              void sendAsk(autoPrompt, text);
            } else {
              setQuotedText(text);
              setTimeout(() => inputRef.current?.focus(), 40);
            }
          }}
        />

        {loadingState && messages.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-400">正在恢复本题专属对话记录...</div>
        ) : messages.length === 0 && !streamDraft ? (
          <div className="rounded-2xl border border-dashed border-indigo-200 bg-white p-5 text-center space-y-2.5">
            <Sparkles className="mx-auto h-7 w-7 text-indigo-500" />
            <div className="text-sm font-bold text-slate-800">针对当前题目自由追问</div>
            <p className="text-xs text-slate-500 leading-relaxed">
              无需复制题干，AI 已自动读取本题、你的作答、关联知识点与精准课本片段。
              <br />
              你也可以直接<strong>用鼠标划选左侧题干、解析、公式或代码中的任意一句</strong>，弹出快捷追问菜单！
            </p>
            {!answerRevealed && (
              <div className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-3 py-1 text-[11px] font-semibold text-amber-700">
                <Lightbulb className="h-3.5 w-3.5" /> 未交题前默认「提示模式」，引导思路不提前剧透答案
              </div>
            )}
          </div>
        ) : (
          messages.map((m, idx) => {
            const isLastAssistant = m.role === 'assistant' && idx === messages.length - 1;
            const usageFooter = formatUsageFooter(m.usage);
            return (
              <div key={m.id} className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}>
                <div
                  className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 text-sm shadow-xs ${
                    m.role === 'user'
                      ? 'bg-indigo-600 text-white'
                      : 'border border-slate-200 bg-white text-slate-800'
                  }`}
                >
                  {m.quotedText && (
                    <div
                      className={`mb-2 rounded-lg border-l-2 px-2.5 py-1.5 text-[11px] ${
                        m.role === 'user'
                          ? 'border-indigo-200 bg-indigo-700/60 text-indigo-100'
                          : 'border-indigo-400 bg-indigo-50 text-slate-600'
                      }`}
                    >
                      <div className="font-bold opacity-80 mb-0.5 flex items-center gap-1">
                        <Quote className="h-3 w-3" /> 引用内容
                      </div>
                      <div className="line-clamp-3 whitespace-pre-wrap">{m.quotedText}</div>
                    </div>
                  )}

                  {m.role === 'user' ? (
                    <div className="whitespace-pre-wrap leading-relaxed">{m.content}</div>
                  ) : (
                    <div className="prose-sm max-w-none">
                      <RichContent content={m.content} />
                    </div>
                  )}

                  {m.role === 'assistant' && (
                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2 text-[11px] text-slate-400">
                      <div className="flex items-center gap-1.5">
                        <button
                          onClick={() => {
                            void navigator.clipboard.writeText(m.content);
                            setCopiedId(m.id);
                            setTimeout(() => setCopiedId(null), 1500);
                          }}
                          className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 hover:bg-slate-100 hover:text-slate-700"
                        >
                          {copiedId === m.id ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                          {copiedId === m.id ? '已复制' : '复制'}
                        </button>
                        <button
                          onClick={() => void handleToggleBookmark(m.id)}
                          className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 ${
                            m.isBookmarked
                              ? 'bg-amber-50 text-amber-700 font-semibold'
                              : 'hover:bg-slate-100 hover:text-slate-700'
                          }`}
                        >
                          <Star className={`h-3 w-3 ${m.isBookmarked ? 'fill-amber-400' : ''}`} />
                          {m.isBookmarked ? '已收藏' : '收藏'}
                        </button>
                        <button
                          onClick={() => void handleAddToNote(m.id)}
                          className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 ${
                            m.addedToNote
                              ? 'bg-indigo-50 text-indigo-700 font-semibold'
                              : 'hover:bg-slate-100 hover:text-slate-700'
                          }`}
                        >
                          <BookMarked className="h-3 w-3" />
                          {m.addedToNote ? '已入笔记' : '加入笔记'}
                        </button>
                        {isLastAssistant && !streaming && (
                          <button
                            onClick={() => void sendAsk('', '', { regenerate: true })}
                            className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 hover:bg-slate-100 hover:text-slate-700"
                          >
                            <RotateCcw className="h-3 w-3" /> 重新生成
                          </button>
                        )}
                      </div>
                      {usageFooter && <span className="text-[10px] text-slate-400">{usageFooter}</span>}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}

        {/* Live streaming bubble */}
        {streaming && (
          <div className="flex flex-col items-start">
            <div className="max-w-[92%] rounded-2xl border border-indigo-200 bg-white px-3.5 py-2.5 text-sm text-slate-800 shadow-xs">
              {streamDraft ? (
                <RichContent content={streamDraft} streaming />
              ) : (
                <div className="flex items-center gap-2 text-xs text-indigo-600">
                  <span className="inline-block h-2 w-2 animate-ping rounded-full bg-indigo-500" />
                  AI 助教正在结合题目与精准资料思考...
                </div>
              )}
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700">
            {errorMsg}
          </div>
        )}
      </div>

      {/* Input Area */}
      <div className="border-t border-slate-200 bg-white p-3 space-y-2">
        {quotedText && (
          <div className="flex items-start justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-xs">
            <div className="min-w-0">
              <div className="font-bold text-indigo-700 flex items-center gap-1">
                <Quote className="h-3 w-3" /> 正在引用以下内容追问：
              </div>
              <div className="mt-0.5 line-clamp-2 text-slate-600 whitespace-pre-wrap">{quotedText}</div>
            </div>
            <button
              onClick={() => setQuotedText('')}
              className="rounded p-1 text-slate-400 hover:bg-indigo-100 hover:text-indigo-700"
              title="取消引用"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendAsk(input);
              }
            }}
            placeholder={
              quotedText
                ? '针对上方引用内容直接发问（如：为什么减2？）Enter 发送...'
                : '直接提问（如：第二步怎么推出来的？为什么不能选C？）Enter 发送...'
            }
            className="flex-1 resize-none rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800 focus:border-indigo-400 focus:bg-white focus:outline-none"
          />

          {streaming ? (
            <button
              type="button"
              onClick={handleStopStream}
              className="inline-flex h-10 items-center gap-1 rounded-xl bg-rose-600 px-3.5 text-xs font-bold text-white hover:bg-rose-700"
            >
              <Square className="h-3.5 w-3.5 fill-white" /> 停止
            </button>
          ) : (
            <button
              type="button"
              disabled={!input.trim()}
              onClick={() => void sendAsk(input)}
              className="inline-flex h-10 items-center gap-1 rounded-xl bg-indigo-600 px-3.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-40"
            >
              <Send className="h-3.5 w-3.5" /> 发送
            </button>
          )}
        </div>
        <div className="flex items-center justify-between text-[10px] text-slate-400">
          <span className="flex items-center gap-1">
            <GripVertical className="h-3 w-3" /> 划选左侧题干/解析/公式/AI回答可快捷追问
          </span>
          <span>个人对话严格隔离 · 刷新保留</span>
        </div>
      </div>
    </div>
  );
};
