import React, { useMemo, useState } from 'react';
import {
  Expand,
  Maximize2,
  Minimize2,
  Search,
  SlidersHorizontal,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { KpGraphCommunity, KpGraphNode, KpGraphProgressSummary } from '../../../shared/types';
import { cleanKnowledgeTitle } from '../graph/clusterNaming';
import { STAGE_COLORS } from '../graph/constellationRenderer';

interface ConstellationHeaderProps {
  progress: KpGraphProgressSummary;
  nodes: KpGraphNode[];
  communityByNodeId: Map<string, KpGraphCommunity>;
  fullscreen: boolean;
  isAdmin: boolean;
  adminAdvancedOpen: boolean;
  onSelectSearchNode: (node: KpGraphNode) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitAll: () => void;
  onToggleFullscreen: () => void;
  onToggleAdminAdvanced: () => void;
}

/**
 * Compact, airy Knowledge Map header (<= 72px desktop) designed for zero visual clutter.
 * Students see ONLY title, one-line learning summary (已学习 / 已掌握 / 待复习),
 * search, fit/zoom, and fullscreen. Admin gets a single subtle `高级分析` toggle.
 */
export const ConstellationHeader: React.FC<ConstellationHeaderProps> = ({
  progress,
  nodes,
  communityByNodeId,
  fullscreen,
  isAdmin,
  adminAdvancedOpen,
  onSelectSearchNode,
  onZoomIn,
  onZoomOut,
  onFitAll,
  onToggleFullscreen,
  onToggleAdminAdvanced,
}) => {
  const [searchText, setSearchText] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);

  const searchResults = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    if (!q) return [];
    return nodes
      .filter(
        (n) =>
          n.name.toLowerCase().includes(q) ||
          cleanKnowledgeTitle(n.name).toLowerCase().includes(q) ||
          n.aliases.some((a) => a.toLowerCase().includes(q))
      )
      .slice(0, 8);
  }, [searchText, nodes]);

  return (
    <div
      data-testid="constellation-header"
      className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-slate-200 bg-white px-4 py-2.5 shadow-2xs dark:border-slate-800 dark:bg-slate-900 shrink-0"
    >
      {/* Left: Title + Single-Line Calm Learning Summary */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 min-w-0">
        <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100 shrink-0">知识图谱</h2>
        <div
          data-testid="constellation-student-summary"
          className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-600 dark:text-slate-300"
        >
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-indigo-500" />
            已学习 <strong className="font-semibold text-slate-900 dark:text-white">{progress.litKps}</strong>/{progress.totalKps}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-emerald-500" />
            已掌握 <strong className="font-semibold text-emerald-700 dark:text-emerald-400">{progress.masteredKps}</strong>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-amber-500" />
            待复习 <strong className="font-semibold text-amber-700 dark:text-amber-400">{progress.needsReviewCount}</strong>
          </span>
        </div>
      </div>

      {/* Right: Search + Essential Navigation Controls (+ Admin Advanced Toggle) */}
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-400" />
          <input
            type="text"
            data-testid="constellation-search"
            value={searchText}
            onFocus={() => setSearchOpen(true)}
            onBlur={() => setTimeout(() => setSearchOpen(false), 180)}
            onChange={(e) => {
              setSearchText(e.target.value);
              setSearchOpen(true);
            }}
            placeholder="搜索知识点..."
            className="w-40 sm:w-52 rounded-xl border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-7 text-xs text-slate-800 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          />
          {searchText && (
            <button
              type="button"
              onClick={() => {
                setSearchText('');
                setSearchOpen(false);
              }}
              className="absolute right-2 top-1.5 rounded p-0.5 text-slate-400 hover:text-slate-600"
              aria-label="清空搜索"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          {searchOpen && searchResults.length > 0 && (
            <div
              data-testid="constellation-search-results"
              className="absolute right-0 top-9 z-40 w-72 rounded-xl border border-slate-200 bg-white p-1.5 shadow-xl dark:border-slate-700 dark:bg-slate-900"
            >
              {searchResults.map((n) => {
                const comm = communityByNodeId.get(n.id);
                return (
                  <button
                    key={n.id}
                    type="button"
                    onMouseDown={() => {
                      onSelectSearchNode(n);
                      setSearchText(cleanKnowledgeTitle(n.name));
                      setSearchOpen(false);
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs hover:bg-indigo-50 dark:hover:bg-slate-800"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-slate-800 dark:text-slate-100">
                        {cleanKnowledgeTitle(n.name)}
                      </div>
                      {comm && (
                        <div className="truncate text-[10px] text-slate-400">所属主题：{comm.label}</div>
                      )}
                    </div>
                    <span className="shrink-0 text-[10px] font-medium text-slate-500">
                      {STAGE_COLORS[n.lightingStage]?.label}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="inline-flex items-center rounded-xl border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700 dark:bg-slate-800">
          <button
            type="button"
            data-testid="constellation-zoom-in"
            onClick={onZoomIn}
            className="rounded-lg p-1.5 text-slate-600 hover:bg-white hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-700"
            title="放大"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-testid="constellation-zoom-out"
            onClick={onZoomOut}
            className="rounded-lg p-1.5 text-slate-600 hover:bg-white hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-700"
            title="缩小"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-testid="constellation-fit-btn"
            onClick={onFitAll}
            className="rounded-lg p-1.5 text-slate-600 hover:bg-white hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-700"
            title="自动居中"
          >
            <Expand className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            data-testid="toggle-fullscreen-graph"
            onClick={onToggleFullscreen}
            className="rounded-lg p-1.5 text-slate-600 hover:bg-white hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-700"
            title={fullscreen ? '退出全屏' : '全屏查看'}
          >
            {fullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>
        </div>

        {isAdmin && (
          <button
            type="button"
            data-testid="toggle-admin-advanced"
            onClick={onToggleAdminAdvanced}
            className={`inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-xs font-semibold transition ${
              adminAdvancedOpen
                ? 'border-indigo-500 bg-indigo-600 text-white'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
            }`}
            title="展开超管高级分析工具栏（全网视图、热力、时间演化、参数与 AI 关系抽取）"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">高级分析</span>
          </button>
        )}
      </div>
    </div>
  );
};
