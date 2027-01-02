import React, { useRef } from 'react';
import {
  ArrowRight,
  BarChart3,
  BookOpen,
  BookmarkCheck,
  BookmarkPlus,
  CheckCircle2,
  ChevronLeft,
  Compass,
  Eye,
  Lightbulb,
  Loader2,
  Sparkles,
} from 'lucide-react';
import type { Question, SkimHintLevel, SkimQuestionRecord } from '../../../shared/types';
import { RichContent } from '../../../components/RichContent';
import { QuestionMedia } from '../../../shared/components/QuestionMedia';
import type { QuestionHintBundle } from '../useSkimMode';
import { QuestionAnswerReviewPanel } from './QuestionAnswerReviewPanel';

interface SkimQuestionPanelProps {
  question: Question;
  activeIdx: number;
  totalCount: number;
  record?: SkimQuestionRecord;
  stage: 0 | 1 | 2 | 3;
  hintBundle: QuestionHintBundle;
  loadingHintLevel: SkimHintLevel | null;
  hintError: string;
  isAdmin?: boolean;
  hasExternalTiku?: boolean;
  creatingVariant?: boolean;
  onPrev: () => void;
  onHasIdeaNext: () => void;
  canPrev?: boolean;
  canNext?: boolean;
  isRandomMode?: boolean;
  isRandomRoundComplete?: boolean;
  onRequestHint: (level: SkimHintLevel) => void;
  onRevealAnswer: () => void;
  onToggleImportant: () => void;
  onOpenSummary: () => void;
  onQuestionUpdated: (updated: Question) => void;
  onOpenAiTutor: () => void;
  onOpenNotes: () => void;
  onGenerateVariant: () => void;
}

function isInsideHorizontalScrollable(target: EventTarget | null): boolean {
  let el = target instanceof HTMLElement ? target : null;
  while (el) {
    const tag = el.tagName;
    if (tag === 'PRE' || tag === 'CODE' || tag === 'TABLE' || tag === 'SVG' || tag === 'IMG') {
      return true;
    }
    if (el.classList.contains('katex-display') || el.classList.contains('overflow-x-auto')) {
      return true;
    }
    if (el.scrollWidth > el.clientWidth + 4) {
      const overflowX = window.getComputedStyle(el).overflowX;
      if (overflowX === 'auto' || overflowX === 'scroll') return true;
    }
    el = el.parentElement;
  }
  return false;
}

export const SkimQuestionPanel: React.FC<SkimQuestionPanelProps> = ({
  question,
  activeIdx,
  totalCount,
  record,
  stage,
  hintBundle,
  loadingHintLevel,
  hintError,
  isAdmin = false,
  hasExternalTiku,
  creatingVariant = false,
  onPrev,
  onHasIdeaNext,
  canPrev,
  canNext,
  isRandomMode = false,
  isRandomRoundComplete = false,
  onRequestHint,
  onRevealAnswer,
  onToggleImportant,
  onOpenSummary,
  onQuestionUpdated,
  onOpenAiTutor,
  onOpenNotes,
  onGenerateVariant,
}) => {
  const isImportant = Boolean(record?.isImportant);
  const answerVisible = stage >= 3;
  const l1 = hintBundle.level1;
  const l2 = hintBundle.level2;
  const effectiveCanPrev = canPrev !== undefined ? canPrev : activeIdx > 0;
  const isLast = isRandomMode ? isRandomRoundComplete : activeIdx >= totalCount - 1;
  const effectiveCanNext = canNext !== undefined ? canNext : totalCount > 1;

  // Smart mobile swipe left/right (avoids conflict with code/formula/table/image horizontal scroll)
  const touchStartRef = useRef<{ x: number; y: number; blocked: boolean } | null>(null);

  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    touchStartRef.current = {
      x: t.clientX,
      y: t.clientY,
      blocked: isInsideHorizontalScrollable(e.target),
    };
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!start || start.blocked || e.changedTouches.length !== 1) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
    if (dx < 0) {
      if (effectiveCanNext || isLast) onHasIdeaNext();
    } else if (effectiveCanPrev) {
      onPrev();
    }
  };

  // Compute highlighted option letters ONLY once Level 3 answer is revealed
  const stdChoiceLetters = (() => {
    if (!answerVisible || !question.answer) return new Set<string>();
    const raw = question.answer.trim().toUpperCase();
    const matches = raw.match(/[A-F]/g) || [];
    return new Set(matches);
  })();

  const stdTfValue = (() => {
    if (!answerVisible || !question.answer) return null;
    const raw = question.answer.trim().toUpperCase();
    return ['正确', '对', 'TRUE', 'T', 'YES', '√', '1'].includes(raw) ? '正确' : '错误';
  })();

  return (
    <div
      data-testid="skim-question-panel"
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      className="space-y-4 pb-16 md:pb-0"
    >
      {/* Read-Only Choice Options (no click-to-judge; mental check only!) */}
      {(question.type === 'single_choice' || question.type === 'multiple_choice') && question.options.length > 0 && (
        <div className="space-y-2 pt-1">
          <div className="flex items-center justify-between text-[11px] text-slate-400">
            <span>看刷模式 · 心中判断选项即可，无需点击提交</span>
            {question.type === 'multiple_choice' && <span>多选题</span>}
          </div>
          {question.options.map((opt, i) => {
            const letter = opt.trim().match(/^([A-F])[.、\s]/i)?.[1]?.toUpperCase() || String.fromCharCode(65 + i);
            const isCorrectOpt = answerVisible && stdChoiceLetters.has(letter);
            return (
              <div
                key={i}
                data-testid={`skim-opt-${letter}`}
                data-highlighted={isCorrectOpt ? '1' : '0'}
                className={`w-full flex items-start gap-3 rounded-xl border p-3.5 transition ${
                  isCorrectOpt
                    ? 'border-emerald-500 bg-emerald-50/80 ring-2 ring-emerald-100'
                    : 'border-slate-200 bg-slate-50/40'
                }`}
              >
                <span
                  className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                    isCorrectOpt ? 'bg-emerald-600 text-white' : 'bg-slate-200/80 text-slate-700'
                  }`}
                >
                  {letter}
                </span>
                <div className="flex-1 text-sm text-slate-800">
                  <RichContent content={opt.replace(/^[A-F][.、\s]+/i, '')} />
                  <QuestionMedia media={question.media} role="option" optionKey={letter} compact />
                </div>
                {isCorrectOpt && (
                  <span className="shrink-0 inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2 py-0.5 text-[10px] font-bold text-white">
                    <CheckCircle2 className="h-3 w-3" /> 正确选项
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {question.type === 'true_false' && (
        <div className="grid grid-cols-2 gap-3 pt-1">
          {['正确', '错误'].map((val) => {
            const isCorrectOpt = answerVisible && stdTfValue === val;
            return (
              <div
                key={val}
                className={`rounded-xl border py-3 text-center text-sm font-semibold transition ${
                  isCorrectOpt
                    ? 'border-emerald-500 bg-emerald-50 text-emerald-800 ring-2 ring-emerald-100'
                    : 'border-slate-200 bg-slate-50/50 text-slate-600'
                }`}
              >
                {val === '正确' ? '✓ 正确 (True)' : '✕ 错误 (False)'}
              </div>
            );
          })}
        </div>
      )}

      {/* Subjective/Calculation/UML/STL Prompt Banner (no heavy input box!) */}
      {!['single_choice', 'multiple_choice', 'true_false'].includes(question.type) && (
        <div className="rounded-xl border border-dashed border-sky-200 bg-sky-50/40 px-4 py-3 text-xs text-sky-900 flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5">
            <Compass className="h-4 w-4 text-sky-600 shrink-0" />
            在脑中过一遍解题步骤与核心公式即可：有思路直接下一题，卡壳可逐级展开提示或查看标准答案。
          </span>
          {record && record.viewCount > 1 && (
            <span className="text-[11px] text-sky-600 font-semibold">本轮已看 {record.viewCount} 次</span>
          )}
        </div>
      )}

      {/* Desktop Primary Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 pt-2 border-t border-slate-100">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="skim-prev-btn"
            onClick={onPrev}
            disabled={!effectiveCanPrev}
            className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-40"
          >
            <ChevronLeft className="h-4 w-4" /> 上一题
          </button>

          {stage < 1 ? (
            <button
              type="button"
              data-testid="skim-hint-l1-btn"
              onClick={() => onRequestHint(1)}
              disabled={loadingHintLevel === 1}
              className="inline-flex items-center gap-1.5 rounded-xl border border-sky-300 bg-sky-50 px-3.5 py-2 text-xs font-bold text-sky-800 hover:bg-sky-100 disabled:opacity-50"
            >
              {loadingHintLevel === 1 ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Lightbulb className="h-3.5 w-3.5" />}
              知识点提示
            </button>
          ) : stage < 2 ? (
            <button
              type="button"
              data-testid="skim-hint-l2-btn"
              onClick={() => onRequestHint(2)}
              disabled={loadingHintLevel === 2}
              className="inline-flex items-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2 text-xs font-bold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
            >
              {loadingHintLevel === 2 ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              进一步提示
            </button>
          ) : null}

          {stage < 3 && (
            <button
              type="button"
              data-testid="skim-reveal-answer-btn"
              onClick={onRevealAnswer}
              className="inline-flex items-center gap-1.5 rounded-xl border border-orange-300 bg-orange-50 px-3.5 py-2 text-xs font-bold text-orange-800 hover:bg-orange-100"
            >
              <Eye className="h-3.5 w-3.5" /> 查看答案
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="skim-important-btn"
            onClick={onToggleImportant}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-bold transition ${
              isImportant
                ? 'border-violet-400 bg-violet-600 text-white hover:bg-violet-700'
                : 'border-violet-200 bg-violet-50 text-violet-700 hover:bg-violet-100'
            }`}
            title="标记重点复习（快捷键 F）"
          >
            {isImportant ? <BookmarkCheck className="h-3.5 w-3.5" /> : <BookmarkPlus className="h-3.5 w-3.5" />}
            {isImportant ? '已标重点' : '标记重点'}
          </button>

          <button
            type="button"
            data-testid="skim-summary-btn"
            onClick={onOpenSummary}
            className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <BarChart3 className="h-3.5 w-3.5 text-indigo-600" /> 总结
          </button>

          <button
            type="button"
            data-testid="skim-next-idea-btn"
            onClick={onHasIdeaNext}
            disabled={totalCount <= 1 && !isLast}
            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-700 shadow-xs disabled:opacity-40"
            title="有思路并进入下一题（快捷键 Enter）"
          >
            {isLast ? '有思路，查看本轮总结' : isRandomMode ? '有思路，随机下一题' : '有思路，下一题'}
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Desktop Keyboard Shortcuts Strip */}
      <div className="hidden md:flex items-center justify-between text-[11px] text-slate-400 px-1">
        <span>快捷键：← 上一题 · → 下一题 · Space 逐级展开提示/答案 · Enter 有思路下一题 · F 标记重点</span>
        {record?.answerRevealed && (
          <span className="text-orange-600 font-medium">本题已查看过答案（切题后仍保留记录，不会覆盖为独立有思路）</span>
        )}
      </div>

      {hintError && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-700">{hintError}</div>
      )}

      {/* Stage 1: Level 1 Knowledge-Point Hint (Zero-Spoiler, Local-First) */}
      {stage >= 1 && (
        <div data-testid="skim-hint-l1-card" className="rounded-2xl border border-sky-200 bg-sky-50/70 p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-bold text-sky-900">
              <Lightbulb className="h-4 w-4 text-sky-600" />
              第一级 · 知识点提示
            </div>
            <div className="flex items-center gap-1.5 text-[10px]">
              <span className="rounded-full bg-white border border-sky-200 px-2 py-0.5 text-sky-700 font-semibold">
                不泄露正确答案
              </span>
              {l1 && (
                <span className="rounded-full bg-sky-100 px-2 py-0.5 text-sky-700">
                  {l1.cacheHit ? '本地缓存 · 0 Token' : '本地解析 · 0 Token'}
                </span>
              )}
            </div>
          </div>

          {loadingHintLevel === 1 && !l1 ? (
            <div className="flex items-center gap-2 py-2 text-xs text-sky-700">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在读取关联知识点与章节提示...
            </div>
          ) : l1 ? (
            <div className="space-y-2 text-xs text-slate-700">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1 rounded-md bg-white border border-sky-200 px-2 py-0.5 font-semibold text-slate-700">
                  <BookOpen className="h-3 w-3 text-sky-600" /> 所属章节：{l1.chapterTitle}
                </span>
                {l1.knowledgePoints.map((kp) => (
                  <span key={kp} className="rounded-md bg-sky-100/90 px-2 py-0.5 font-semibold text-sky-900">
                    #{kp}
                  </span>
                ))}
              </div>

              {l1.formulaNames.length > 0 && (
                <div>
                  <span className="font-bold text-slate-800">需要回忆的公式 / 模型：</span>
                  <span>{l1.formulaNames.join('；')}</span>
                </div>
              )}

              {l1.coreConcepts.length > 0 && (
                <div className="space-y-1">
                  <div className="font-bold text-slate-800">核心概念要点：</div>
                  <ul className="list-disc pl-4 space-y-0.5">
                    {l1.coreConcepts.map((c, idx) => (
                      <li key={idx}>
                        <RichContent content={c} className="inline text-xs" />
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {l1.direction && (
                <div className="rounded-xl bg-white/85 border border-sky-100 px-3 py-2">
                  <strong className="text-sky-900">解题方向：</strong>
                  <RichContent content={l1.direction} className="inline text-xs" />
                </div>
              )}

              {l1.courseSpecificTip && <div className="text-[11px] text-sky-700">{l1.courseSpecificTip}</div>}

              {stage === 1 && (
                <div className="pt-1 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => onRequestHint(2)}
                    disabled={loadingHintLevel === 2}
                    className="inline-flex items-center gap-1 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-600 disabled:opacity-50"
                  >
                    {loadingHintLevel === 2 ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
                    还是没思路？查看进一步提示
                  </button>
                  <button
                    type="button"
                    onClick={onRevealAnswer}
                    className="inline-flex items-center gap-1 rounded-lg border border-orange-300 bg-white px-3 py-1.5 text-xs font-semibold text-orange-700 hover:bg-orange-50"
                  >
                    <Eye className="h-3 w-3" /> 直接查看完整答案
                  </button>
                </div>
              )}
            </div>
          ) : null}
        </div>
      )}

      {/* Stage 2: Level 2 Deeper Method Hint (Cache-First, On-Demand AI, Anti-Spoiler) */}
      {stage >= 2 && (
        <div data-testid="skim-hint-l2-card" className="rounded-2xl border border-amber-200 bg-amber-50/70 p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-bold text-amber-900">
              <Sparkles className="h-4 w-4 text-amber-600" />
              第二级 · 进一步思路提示
            </div>
            <div className="flex items-center gap-1.5 text-[10px]">
              <span className="rounded-full bg-white border border-amber-200 px-2 py-0.5 text-amber-800 font-semibold">
                只给突破口 · 不公布最终结果
              </span>
              {l2 && (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-800">
                  {l2.cacheHit ? '已命中缓存 · 0 Token' : l2.source === 'ai' ? `AI 生成${l2.model ? ` · ${l2.model}` : ''}` : '本地提炼 · 0 Token'}
                </span>
              )}
            </div>
          </div>

          {loadingHintLevel === 2 && !l2 ? (
            <div className="flex items-center gap-2 py-2 text-xs text-amber-800">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在按学科题型生成无剧透进阶提示...
            </div>
          ) : l2 ? (
            <div className="space-y-2 text-xs text-slate-800">
              {l2.keyFormulas.length > 0 && (
                <div className="rounded-xl bg-white/90 border border-amber-100 p-3 space-y-1">
                  <div className="font-bold text-amber-900">关键公式 / 核心规则：</div>
                  {l2.keyFormulas.map((f, idx) => (
                    <RichContent key={idx} content={f} className="text-xs" />
                  ))}
                </div>
              )}

              {l2.breakthrough && (
                <div>
                  <strong className="text-amber-900">解题突破口：</strong>
                  <RichContent content={l2.breakthrough} className="inline text-xs" />
                </div>
              )}

              {l2.recommendedMethod && (
                <div>
                  <strong className="text-amber-900">推荐方法：</strong>
                  <RichContent content={l2.recommendedMethod} className="inline text-xs" />
                </div>
              )}

              {l2.firstStep && (
                <div className="rounded-xl bg-white/90 border border-amber-100 px-3 py-2">
                  <strong className="text-amber-900">第一步如何开始：</strong>
                  <RichContent content={l2.firstStep} className="inline text-xs" />
                </div>
              )}

              {l2.easyToMiss.length > 0 && (
                <div>
                  <div className="font-bold text-amber-900">容易忽略的条件：</div>
                  <ul className="list-disc pl-4 space-y-0.5">
                    {l2.easyToMiss.map((item, idx) => (
                      <li key={idx}>
                        <RichContent content={item} className="inline text-xs" />
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {l2.commonPitfalls.length > 0 && (
                <div>
                  <div className="font-bold text-rose-800">常见误区避坑：</div>
                  <ul className="list-disc pl-4 space-y-0.5 text-rose-900/90">
                    {l2.commonPitfalls.map((item, idx) => (
                      <li key={idx}>
                        <RichContent content={item} className="inline text-xs" />
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {stage === 2 && (
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={onRevealAnswer}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-orange-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-orange-700"
                  >
                    <Eye className="h-3.5 w-3.5" /> 查看完整答案与详细解析
                  </button>
                </div>
              )}
            </div>
          ) : null}
        </div>
      )}

      {/* Stage 3: Full Unified Answer & Explanation Panel (Zero fake score/error!) */}
      {stage >= 3 && (
        <QuestionAnswerReviewPanel
          mode="skim"
          question={question}
          isAdmin={isAdmin}
          hasExternalTiku={hasExternalTiku}
          onQuestionUpdated={onQuestionUpdated}
          onOpenAiTutor={onOpenAiTutor}
          onOpenNotes={onOpenNotes}
          onGenerateVariant={onGenerateVariant}
          creatingVariant={creatingVariant}
        />
      )}

      {/* Mobile Fixed Compact Bottom Bar (Section 11, leaves right clearance for floating AI Teacher orb) */}
      <div
        data-testid="skim-mobile-bottom-bar"
        className="md:hidden fixed bottom-0 left-0 right-0 z-30 border-t border-slate-200 bg-white/95 backdrop-blur-xs pl-3 pr-16 py-2 shadow-lg flex items-center gap-2"
      >
        <button
          type="button"
          onClick={() => (stage < 1 ? onRequestHint(1) : stage < 2 ? onRequestHint(2) : onRevealAnswer())}
          disabled={loadingHintLevel !== null}
          className="flex-1 inline-flex items-center justify-center gap-1 rounded-xl border border-sky-300 bg-sky-50 py-2.5 text-xs font-bold text-sky-800 active:scale-[0.98]"
        >
          <Lightbulb className="h-3.5 w-3.5" />
          {stage < 1 ? '知识提示' : stage < 2 ? '再提示' : '已提示'}
        </button>
        <button
          type="button"
          onClick={onRevealAnswer}
          className="flex-1 inline-flex items-center justify-center gap-1 rounded-xl border border-orange-300 bg-orange-50 py-2.5 text-xs font-bold text-orange-800 active:scale-[0.98]"
        >
          <Eye className="h-3.5 w-3.5" /> 查看答案
        </button>
        <button
          type="button"
          onClick={onHasIdeaNext}
          className="flex-1 inline-flex items-center justify-center gap-1 rounded-xl bg-emerald-600 py-2.5 text-xs font-bold text-white active:scale-[0.98]"
        >
          下一题 <ArrowRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
};
