import React from 'react';
import type { Question, SkimQuestionRecord } from '../../../shared/types';
import { getSkimNavVisualState, type SkimScopedStats } from '../useSkimMode';

interface SkimNavigatorPanelProps {
  questions: Question[];
  records: Record<string, SkimQuestionRecord>;
  activeIdx: number;
  navPage: number;
  onNavPageChange: (page: number) => void;
  onSelectIndex: (idx: number) => void;
  stats: SkimScopedStats;
}

export const SkimNavigatorPanel: React.FC<SkimNavigatorPanelProps> = ({
  questions,
  records,
  activeIdx,
  navPage,
  onNavPageChange,
  onSelectIndex,
  stats,
}) => {
  const totalPages = Math.max(1, Math.ceil(questions.length / 50));

  return (
    <div data-testid="skim-navigator-panel" className="p-4 space-y-3">
      <div className="flex items-center justify-between text-xs font-bold text-slate-700">
        <span>看刷进度卡 ({questions.length} 题)</span>
        {questions.length > 50 && (
          <div className="flex items-center gap-1 font-normal">
            <button
              type="button"
              onClick={() => onNavPageChange(Math.max(0, navPage - 1))}
              disabled={navPage === 0}
              className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px] disabled:opacity-40"
            >
              ‹
            </button>
            <span className="text-[11px] text-slate-500">
              {navPage + 1}/{totalPages}
            </span>
            <button
              type="button"
              onClick={() => onNavPageChange(Math.min(totalPages - 1, navPage + 1))}
              disabled={(navPage + 1) * 50 >= questions.length}
              className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px] disabled:opacity-40"
            >
              ›
            </button>
          </div>
        )}
      </div>

      {/* 6-Color Legend matching Section 8 */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10px] text-slate-500">
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-xs bg-slate-200" /> 未浏览
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-xs bg-emerald-500" /> 有思路
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-xs bg-amber-300 border border-amber-500" /> 需提示
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-xs bg-orange-500" /> 看答案
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-full bg-violet-600" /> 重点
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-xs ring-2 ring-blue-600 bg-white" /> 当前
        </span>
      </div>

      <div className="grid grid-cols-5 gap-2 max-h-[48vh] overflow-y-auto pr-0.5">
        {questions.slice(navPage * 50, navPage * 50 + 50).map((q, localIdx) => {
          const idx = navPage * 50 + localIdx;
          const rec = records[q.id];
          const visual = getSkimNavVisualState(rec);
          const isImportant = Boolean(rec?.isImportant);
          const active = idx === activeIdx;

          let cls = 'bg-slate-100 text-slate-600 hover:bg-slate-200';
          let statusLabel = '尚未浏览';
          if (visual === 'idea') {
            cls = 'bg-emerald-500 text-white hover:bg-emerald-600';
            statusLabel = '自评有思路';
          } else if (visual === 'hinted') {
            cls = 'bg-amber-300 text-amber-950 border border-amber-400 hover:bg-amber-400';
            statusLabel = '查看过提示';
          } else if (visual === 'revealed') {
            cls = 'bg-orange-500 text-white hover:bg-orange-600';
            statusLabel = '查看过答案';
          }

          return (
            <button
              key={q.id}
              type="button"
              data-testid={`skim-nav-q-${idx + 1}`}
              data-skim-state={visual}
              data-important={isImportant ? '1' : '0'}
              title={`第 ${idx + 1} 题 · ${statusLabel}${isImportant ? ' · 重点复习' : ''}`}
              onClick={() => onSelectIndex(idx)}
              className={`relative h-9 rounded-lg text-xs font-bold transition ${cls} ${
                active ? 'ring-2 ring-blue-600 ring-offset-1' : ''
              }`}
            >
              {idx + 1}
              {isImportant && (
                <span
                  aria-label="重点复习"
                  className="absolute -top-1 -right-1 h-2.5 w-2.5 rounded-full bg-violet-600 ring-2 ring-white"
                />
              )}
            </button>
          );
        })}
      </div>

      {/* Scoped Skim Stats matching Section 8 */}
      <div
        data-testid="skim-scoped-stats"
        className="pt-3 border-t border-slate-100 space-y-1.5 text-[11px] text-slate-600"
      >
        <div className="grid grid-cols-2 gap-x-3 gap-y-1">
          <div className="flex items-center justify-between">
            <span>总题量</span>
            <strong className="text-slate-900">{stats.total}</strong>
          </div>
          <div className="flex items-center justify-between">
            <span>已浏览</span>
            <strong className="text-indigo-700">{stats.viewed}</strong>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-emerald-700">有思路</span>
            <strong className="text-emerald-700">{stats.hasIdea}</strong>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-amber-700">需提示</span>
            <strong className="text-amber-700">{stats.hinted}</strong>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-orange-700">看答案</span>
            <strong className="text-orange-700">{stats.revealed}</strong>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-violet-700">重点复习</span>
            <strong className="text-violet-700">{stats.important}</strong>
          </div>
        </div>
        <div className="flex items-center justify-between pt-1 border-t border-slate-100 text-[10px] text-slate-400">
          <span>剩余未浏览：{stats.remaining} 题</span>
          <span>
            累计思考：{stats.totalThinkingSeconds >= 60 ? `${Math.floor(stats.totalThinkingSeconds / 60)}分${stats.totalThinkingSeconds % 60}秒` : `${stats.totalThinkingSeconds}秒`}
          </span>
        </div>
      </div>
    </div>
  );
};
