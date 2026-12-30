import React, { useEffect, useMemo, useState } from 'react';
import {
  Brain,
  Star,
  Shuffle,
  Eye,
  EyeOff,
  CheckCircle2,
  Sparkles,
  RefreshCw,
  Plus,
  Loader2,
  ChevronRight,
  ChevronLeft,
  Zap,
} from 'lucide-react';
import { api } from '../lib/api';
import type { Course } from '../types';
import { RichContent } from './RichContent';

interface Flashcard {
  id: string;
  courseId: string;
  cardType: string;
  front: string;
  backFull: string;
  backConcise: string;
  keywords: string[];
  rubric: string[];
  memoryTip: string;
  commonMistake: string;
  textbookRef: string;
  isFavorite: boolean;
  intervalDays: number;
  repetitions: number;
  masteryState: 'new' | 'learning' | 'review' | 'mastered';
  lastReviewedAt: string | null;
  nextReviewAt: string | null;
}

interface MemorizeViewProps {
  course: Course;
  initialMode?: string;
}

export const MemorizeView: React.FC<MemorizeViewProps> = ({ course, initialMode }) => {
  const [cards, setCards] = useState<Flashcard[]>([]);
  const [filter, setFilter] = useState<'all' | 'due' | 'unmastered' | 'favorite'>('unmastered');
  const [studyMode, setStudyMode] = useState<'flip' | 'step' | 'cloze' | 'mask' | 'dictation' | 'quick'>(
    (initialMode as 'flip' | 'step' | 'cloze' | 'mask' | 'dictation' | 'quick') || 'flip'
  );
  const [randomOrder, setRandomOrder] = useState(false);
  const [idx, setIdx] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [revealedSteps, setRevealedSteps] = useState(1);
  const [dictationInput, setDictationInput] = useState('');
  const [checkResult, setCheckResult] = useState<{
    matchedKeywords: string[];
    missingKeywords: string[];
    feedback?: string;
    scorePercent?: number;
  } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [aiChecking, setAiChecking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newFront, setNewFront] = useState('');
  const [newBack, setNewBack] = useState('');
  const [newKeywords, setNewKeywords] = useState('');
  const [banner, setBanner] = useState('');

  const loadCards = async () => {
    const list = await api.get<Flashcard[]>(`/api/hub/memorize/course/${course.id}/cards?filter=${filter}`);
    setCards(list);
    setIdx(0);
    setRevealed(false);
    setRevealedSteps(1);
    setDictationInput('');
    setCheckResult(null);
  };

  useEffect(() => {
    loadCards().catch(() => {});
  }, [course.id, filter]);

  const orderedCards = useMemo(() => {
    if (!randomOrder) return cards;
    const copy = [...cards];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }, [cards, randomOrder]);

  const current = orderedCards[idx] || null;

  const backLines = useMemo(() => {
    if (!current) return [];
    return current.backFull
      .split(/\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }, [current]);

  const clozeText = useMemo(() => {
    if (!current) return '';
    let text = current.backConcise || current.backFull;
    for (const kw of current.keywords) {
      if (kw.length >= 2) {
        const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        text = text.replace(new RegExp(escaped, 'g'), '【________】');
      }
    }
    return text;
  }, [current]);

  const handleSync = async () => {
    setSyncing(true);
    setBanner('');
    try {
      const res = await api.post<{ inserted: number; total: number }>(`/api/hub/memorize/course/${course.id}/sync`);
      setBanner(`已自动从本课程简答题与考点同步记忆卡片：新增 ${res.inserted} 张，当前共 ${res.total} 张！`);
      await loadCards();
    } finally {
      setSyncing(false);
    }
  };

  const handleLocalKeywordCheck = () => {
    if (!current || !dictationInput.trim()) return;
    const norm = dictationInput.replace(/\s+/g, '').toLowerCase();
    const matched: string[] = [];
    const missing: string[] = [];
    for (const kw of current.keywords) {
      if (norm.includes(kw.replace(/\s+/g, '').toLowerCase())) matched.push(kw);
      else missing.push(kw);
    }
    const pct = current.keywords.length > 0 ? Math.round((matched.length / current.keywords.length) * 100) : 0;
    setCheckResult({ matchedKeywords: matched, missingKeywords: missing, scorePercent: pct });
    setRevealed(true);
  };

  const handleAiKeywordCheck = async () => {
    if (!current || !dictationInput.trim()) return;
    setAiChecking(true);
    try {
      const res = await api.post<{
        scorePercent: number;
        matchedKeywords: string[];
        missingKeywords: string[];
        feedback: string;
      }>(`/api/hub/memorize/cards/${current.id}/ai-check`, { userInput: dictationInput });
      setCheckResult(res);
      setRevealed(true);
    } catch (err) {
      setBanner((err as Error).message);
    } finally {
      setAiChecking(false);
    }
  };

  const handleRate = async (rating: 1 | 2 | 3 | 4) => {
    if (!current) return;
    const res = await api.post<{ masteryState: string; nextReviewAt: string }>(`/api/hub/memorize/cards/${current.id}/review`, {
      rating,
      mode: studyMode,
      userInput: dictationInput,
    });
    setCards((prev) =>
      prev.map((c) =>
        c.id === current.id
          ? { ...c, masteryState: res.masteryState as Flashcard['masteryState'], nextReviewAt: res.nextReviewAt }
          : c
      )
    );
    setRevealed(false);
    setRevealedSteps(1);
    setDictationInput('');
    setCheckResult(null);
    if (idx < orderedCards.length - 1) setIdx((i) => i + 1);
  };

  const handleToggleFav = async () => {
    if (!current) return;
    const next = !current.isFavorite;
    await api.patch(`/api/hub/memorize/cards/${current.id}/favorite`, { isFavorite: next });
    setCards((prev) => prev.map((c) => (c.id === current.id ? { ...c, isFavorite: next } : c)));
  };

  const handleAddCard = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFront.trim() || !newBack.trim()) return;
    await api.post(`/api/hub/memorize/course/${course.id}/cards`, {
      front: newFront,
      backFull: newBack,
      keywords: newKeywords
        .split(/[,，、\s]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    });
    setNewFront('');
    setNewBack('');
    setNewKeywords('');
    setAdding(false);
    await loadCards();
  };

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-extrabold text-slate-900 flex items-center gap-2">
              <Brain className="h-5 w-5 text-emerald-600" /> 《{course.name}》背诵与间隔记忆中心
            </h1>
            <p className="text-xs text-slate-500 mt-0.5">
              支持翻卡、逐条显示、关键词挖空、全文遮挡、手动默写与考前日期约束的 SM-2 间隔复测，进度自动持久化。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setAdding((v) => !v)}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
            >
              <Plus className="h-3.5 w-3.5" /> 自建卡片
            </button>
            <button
              onClick={handleSync}
              disabled={syncing}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {syncing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              从题库/考点同步卡片
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
          <div className="flex flex-wrap gap-1.5">
            {[
              { id: 'flip', label: '翻转卡片' },
              { id: 'step', label: '逐条显示' },
              { id: 'cloze', label: '关键词挖空' },
              { id: 'mask', label: '全文遮挡' },
              { id: 'dictation', label: '手动默写检验' },
              { id: 'quick', label: '⚡考前速览模式' },
            ].map((m) => (
              <button
                key={m.id}
                onClick={() => {
                  setStudyMode(m.id as typeof studyMode);
                  setRevealed(false);
                  setRevealedSteps(1);
                }}
                className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                  studyMode === m.id ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(['unmastered', 'due', 'favorite', 'all'] as const).map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                  filter === f ? 'bg-indigo-600 text-white' : 'border border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                {f === 'unmastered' ? '只背不会的' : f === 'due' ? '到期复测' : f === 'favorite' ? '我的收藏' : '全部卡片'}
              </button>
            ))}
            <button
              onClick={() => setRandomOrder((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium ${
                randomOrder ? 'bg-amber-100 text-amber-800' : 'border border-slate-200 text-slate-600'
              }`}
            >
              <Shuffle className="h-3.5 w-3.5" /> 随机
            </button>
          </div>
        </div>
      </div>

      {banner && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs text-emerald-800">{banner}</div>
      )}

      {adding && (
        <form onSubmit={handleAddCard} className="rounded-2xl border border-indigo-200 bg-white p-5 space-y-3">
          <div className="text-sm font-bold text-slate-800">新建背诵记忆卡</div>
          <input
            type="text"
            required
            value={newFront}
            onChange={(e) => setNewFront(e.target.value)}
            placeholder="正面问题（如：简述中国式现代化的五个中国特色）"
            className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
          />
          <textarea
            rows={4}
            required
            value={newBack}
            onChange={(e) => setNewBack(e.target.value)}
            placeholder="背面标准答案（分行书写，支持逐条显示）"
            className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
          />
          <input
            type="text"
            value={newKeywords}
            onChange={(e) => setNewKeywords(e.target.value)}
            placeholder="核心关键词（逗号分隔，用于关键词挖空与默写漏词检查）"
            className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setAdding(false)} className="rounded-xl px-3 py-1.5 text-xs text-slate-600">
              取消
            </button>
            <button type="submit" className="rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white">
              保存卡片
            </button>
          </div>
        </form>
      )}

      {/* Quick Pass List Mode */}
      {studyMode === 'quick' ? (
        <div className="rounded-2xl border border-slate-200 bg-white divide-y divide-slate-100">
          {orderedCards.length === 0 ? (
            <div className="p-12 text-center text-sm text-slate-400">暂无卡片，请点击右上角「从题库/考点同步卡片」。</div>
          ) : (
            orderedCards.map((c, i) => (
              <div key={c.id} className="p-4 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-sm font-bold text-slate-900">
                    {i + 1}. {c.front}
                  </div>
                  <span className="rounded bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600">
                    {c.textbookRef || c.cardType}
                  </span>
                </div>
                <div className="text-xs text-slate-700 bg-slate-50 rounded-xl p-3">
                  <RichContent content={c.backConcise || c.backFull} />
                </div>
                {c.keywords.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {c.keywords.map((kw, ki) => (
                      <span key={ki} className="rounded bg-amber-50 border border-amber-200 px-2 py-0.5 text-[11px] font-bold text-amber-800">
                        {kw}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      ) : !current ? (
        <div className="rounded-2xl border border-slate-200 bg-white p-14 text-center space-y-3">
          <Zap className="h-10 w-10 text-emerald-400 mx-auto" />
          <div className="text-base font-bold text-slate-700">当前筛选下没有待背卡片</div>
          <p className="text-xs text-slate-400">点击右上角「从题库/考点同步卡片」一键生成，或切换「全部卡片」查看已掌握内容。</p>
        </div>
      ) : (
        /* Interactive Single Card Arena */
        <div className="max-w-3xl mx-auto rounded-3xl border border-slate-200 bg-white p-6 sm:p-8 shadow-xs space-y-6">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <div className="flex items-center gap-2 text-xs">
              <span className="font-bold text-slate-400">
                第 {idx + 1} / {orderedCards.length} 张
              </span>
              <span className="rounded bg-indigo-50 px-2 py-0.5 font-semibold text-indigo-700">{current.masteryState}</span>
              {current.textbookRef && <span className="text-slate-400">{current.textbookRef}</span>}
            </div>
            <button
              onClick={handleToggleFav}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-semibold ${
                current.isFavorite ? 'bg-amber-100 text-amber-700' : 'text-slate-400 hover:bg-slate-100'
              }`}
            >
              <Star className={`h-3.5 w-3.5 ${current.isFavorite ? 'fill-amber-500' : ''}`} />
              {current.isFavorite ? '已收藏' : '收藏'}
            </button>
          </div>

          {/* Card Front */}
          <div className="text-lg font-extrabold text-slate-900 leading-relaxed">
            <RichContent content={current.front} />
          </div>

          {/* Mode-specific Recall Area */}
          {studyMode === 'cloze' && !revealed && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50/50 p-4 text-sm space-y-2">
              <div className="text-xs font-bold text-amber-800">关键词挖空背诵（先在心里补全空白再显示答案）：</div>
              <RichContent content={clozeText} />
            </div>
          )}

          {studyMode === 'mask' && !revealed && (
            <div
              onClick={() => setRevealed(true)}
              className="cursor-pointer rounded-2xl border-2 border-dashed border-slate-300 bg-slate-100/70 p-10 text-center text-sm font-semibold text-slate-500 hover:bg-slate-100"
            >
              <EyeOff className="h-6 w-6 mx-auto mb-2 text-slate-400" />
              全文已遮挡 — 尝试完整口述后点击任意处揭晓标准答案
            </div>
          )}

          {studyMode === 'step' && (
            <div className="space-y-2">
              {backLines.slice(0, revealed ? backLines.length : revealedSteps).map((line, i) => (
                <div key={i} className="rounded-xl border border-emerald-200 bg-emerald-50/50 px-4 py-2.5 text-sm">
                  <RichContent content={line} />
                </div>
              ))}
              {!revealed && revealedSteps < backLines.length && (
                <button
                  onClick={() => setRevealedSteps((s) => s + 1)}
                  className="w-full rounded-xl border border-indigo-200 bg-indigo-50 py-2 text-xs font-bold text-indigo-700 hover:bg-indigo-100"
                >
                  显示下一条（{revealedSteps}/{backLines.length}）
                </button>
              )}
            </div>
          )}

          {studyMode === 'dictation' && (
            <div className="space-y-3">
              <textarea
                rows={4}
                value={dictationInput}
                onChange={(e) => setDictationInput(e.target.value)}
                placeholder="在此默写要点与核心关键词，提交后自动检测遗漏关键词..."
                className="w-full rounded-2xl border border-slate-300 p-3.5 text-sm focus:border-indigo-500 focus:outline-none"
              />
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={handleLocalKeywordCheck}
                  disabled={!dictationInput.trim()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" /> 立即检测关键词（离线秒检）
                </button>
                <button
                  onClick={handleAiKeywordCheck}
                  disabled={!dictationInput.trim() || aiChecking}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-violet-200 bg-violet-50 px-4 py-2 text-xs font-semibold text-violet-700 hover:bg-violet-100 disabled:opacity-40"
                >
                  {aiChecking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                  AI 深度查漏补缺
                </button>
              </div>
              {checkResult && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs space-y-2">
                  <div className="font-bold text-slate-800">
                    关键词命中率：{checkResult.scorePercent ?? 0}%
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {checkResult.matchedKeywords.map((k, i) => (
                      <span key={i} className="rounded bg-emerald-100 px-2 py-0.5 font-semibold text-emerald-800">
                        ✓ {k}
                      </span>
                    ))}
                    {checkResult.missingKeywords.map((k, i) => (
                      <span key={i} className="rounded bg-rose-100 px-2 py-0.5 font-semibold text-rose-700">
                        ✕ 遗漏：{k}
                      </span>
                    ))}
                  </div>
                  {checkResult.feedback && <p className="text-slate-600 pt-1">{checkResult.feedback}</p>}
                </div>
              )}
            </div>
          )}

          {/* Reveal Button */}
          {!revealed && studyMode !== 'step' && (
            <button
              onClick={() => setRevealed(true)}
              className="w-full inline-flex items-center justify-center gap-2 rounded-2xl bg-slate-900 py-3 text-sm font-bold text-white hover:bg-indigo-600 transition"
            >
              <Eye className="h-4 w-4" /> 显示完整答案与采分要点
            </button>
          )}

          {/* Revealed Back */}
          {revealed && (
            <div className="space-y-3 rounded-2xl border border-emerald-200 bg-emerald-50/40 p-5">
              {current.backConcise && current.backConcise !== current.backFull && (
                <div className="rounded-xl bg-white border border-emerald-200 p-3 text-xs">
                  <div className="font-bold text-emerald-700 mb-1">考场精简背诵版</div>
                  <RichContent content={current.backConcise} />
                </div>
              )}
              <div className="text-xs font-bold text-slate-600">完整标准答案</div>
              <RichContent content={current.backFull} className="text-sm" />

              {current.keywords.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-2 border-t border-emerald-100">
                  <span className="text-[11px] font-bold text-slate-500">采分关键词：</span>
                  {current.keywords.map((k, i) => (
                    <span key={i} className="rounded bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-800">
                      {k}
                    </span>
                  ))}
                </div>
              )}

              {current.memoryTip && (
                <div className="text-xs text-indigo-700 bg-indigo-50 rounded-lg px-3 py-2">
                  💡 记忆口诀：{current.memoryTip}
                </div>
              )}
              {current.commonMistake && (
                <div className="text-xs text-rose-700 bg-rose-50 rounded-lg px-3 py-2">
                  ⚠️ 常见易错：{current.commonMistake}
                </div>
              )}
            </div>
          )}

          {/* Spaced Repetition Self-Rating Footer */}
          <div className="pt-3 border-t border-slate-100 space-y-3">
            <div className="text-center text-[11px] font-semibold text-slate-500">
              自评掌握程度（系统将结合考期动态安排下次复测日期）：
            </div>
            <div className="grid grid-cols-4 gap-2">
              <button
                onClick={() => handleRate(1)}
                className="rounded-xl border border-rose-200 bg-rose-50 py-2.5 text-xs font-bold text-rose-700 hover:bg-rose-100"
              >
                1. 完全忘了
              </button>
              <button
                onClick={() => handleRate(2)}
                className="rounded-xl border border-amber-200 bg-amber-50 py-2.5 text-xs font-bold text-amber-800 hover:bg-amber-100"
              >
                2. 模糊卡壳
              </button>
              <button
                onClick={() => handleRate(3)}
                className="rounded-xl border border-indigo-200 bg-indigo-50 py-2.5 text-xs font-bold text-indigo-700 hover:bg-indigo-100"
              >
                3. 基本记住
              </button>
              <button
                onClick={() => handleRate(4)}
                className="rounded-xl border border-emerald-200 bg-emerald-50 py-2.5 text-xs font-bold text-emerald-700 hover:bg-emerald-100"
              >
                4. 熟练秒背
              </button>
            </div>
            <div className="flex items-center justify-between pt-1">
              <button
                onClick={() => {
                  setIdx((i) => Math.max(0, i - 1));
                  setRevealed(false);
                }}
                disabled={idx === 0}
                className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 disabled:opacity-40"
              >
                <ChevronLeft className="h-4 w-4" /> 上一张
              </button>
              <button
                onClick={() => {
                  setIdx((i) => Math.min(orderedCards.length - 1, i + 1));
                  setRevealed(false);
                }}
                disabled={idx >= orderedCards.length - 1}
                className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 disabled:opacity-40"
              >
                下一张 <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
