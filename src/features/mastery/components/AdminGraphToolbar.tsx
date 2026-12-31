import React from 'react';
import {
  Activity,
  AlertTriangle,
  CalendarClock,
  Download,
  Flame,
  Layers,
  Loader2,
  Network,
  RotateCcw,
  Route,
  Shapes,
  SlidersHorizontal,
  Sparkles,
  Star,
} from 'lucide-react';
import type {
  KpGraphCommunity,
  KpGraphFilter,
  KpGraphHeatMode,
  KpGraphMode,
  KpGraphVisualView,
} from '../../../shared/types';
import type { GraphVisualSettings } from '../graph/constellationRenderer';
import { HEAT_MODE_META } from '../graph/densityHeatmap';

interface AdminGraphToolbarProps {
  academicMode: boolean;
  visualView: KpGraphVisualView;
  heatMode: KpGraphHeatMode;
  mode: KpGraphMode;
  filter: KpGraphFilter;
  includeOutOfScope: boolean;
  controlsOpen: boolean;
  settings: GraphVisualSettings;
  clusteringMethod: 'louvain' | 'chapter_fallback';
  modularity: number;
  communities: KpGraphCommunity[];
  edgeCount: number;
  extractingAi: boolean;
  onChangeAcademicMode: (academic: boolean) => void;
  onChangeVisualView: (v: KpGraphVisualView) => void;
  onChangeHeatMode: (hm: KpGraphHeatMode) => void;
  onChangeMode: (m: KpGraphMode) => void;
  onChangeFilter: (f: KpGraphFilter) => void;
  onToggleOutOfScope: (checked: boolean) => void;
  onToggleHulls: () => void;
  onToggleControls: () => void;
  onResetLayout: () => void;
  onExportPng: () => void;
  onExtractAiRelations: () => void;
}

/**
 * Super-Admin-only collapsible advanced analysis toolbar.
 * Students NEVER see or load this panel; admins also default to the clean progressive map
 * and expand this toolbar on demand for full academic analysis, Louvain tuning, PNG export, and AI relation extraction.
 */
export const AdminGraphToolbar: React.FC<AdminGraphToolbarProps> = ({
  academicMode,
  visualView,
  heatMode,
  mode,
  filter,
  includeOutOfScope,
  controlsOpen,
  settings,
  clusteringMethod,
  modularity,
  communities,
  edgeCount,
  extractingAi,
  onChangeAcademicMode,
  onChangeVisualView,
  onChangeHeatMode,
  onChangeMode,
  onChangeFilter,
  onToggleOutOfScope,
  onToggleHulls,
  onToggleControls,
  onResetLayout,
  onExportPng,
  onExtractAiRelations,
}) => {
  const activeHeatMeta = HEAT_MODE_META[heatMode];

  return (
    <div
      data-testid="admin-graph-toolbar"
      className="rounded-2xl border border-slate-200 bg-white p-3 shadow-2xs dark:border-slate-800 dark:bg-slate-900 space-y-2.5 text-xs shrink-0"
    >
      {/* Row 1: Progressive vs Full Academic View + Algorithm Telemetry + Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex rounded-xl bg-slate-100 p-0.5 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => onChangeAcademicMode(false)}
              className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                !academicMode
                  ? 'bg-white text-slate-900 shadow-2xs dark:bg-slate-700 dark:text-white'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
              }`}
            >
              分层总览
            </button>
            <button
              type="button"
              data-testid="admin-full-network-btn"
              onClick={() => onChangeAcademicMode(true)}
              className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition ${
                academicMode
                  ? 'bg-indigo-600 text-white shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
              }`}
            >
              全网分析
            </button>
          </div>

          {academicMode && (
            <div className="flex flex-wrap items-center gap-1 rounded-xl bg-slate-100 p-0.5 dark:bg-slate-800">
              {(
                [
                  { id: 'network', label: '网络聚类', icon: Network, testId: 'view-network' },
                  { id: 'overlay', label: '学习进度', icon: Activity, testId: 'view-overlay' },
                  { id: 'density', label: '掌握热力', icon: Flame, testId: 'view-density' },
                  { id: 'timeline', label: '复习演化', icon: CalendarClock, testId: 'view-timeline' },
                ] as const
              ).map((v) => {
                const Icon = v.icon;
                return (
                  <button
                    key={v.id}
                    type="button"
                    data-testid={v.testId}
                    onClick={() => onChangeVisualView(v.id)}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                      visualView === v.id
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-600 hover:bg-white/80 dark:text-slate-300 dark:hover:bg-slate-700'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" /> {v.label}
                  </button>
                );
              })}
            </div>
          )}

          <span className="rounded-lg bg-slate-100 px-2 py-1 text-[11px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            {clusteringMethod === 'louvain'
              ? `Louvain · ${communities.length} 簇 (Q=${modularity.toFixed(2)})`
              : `章节分组 · ${communities.length} 簇`}{' '}
            · {edgeCount} 边
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {academicMode && visualView !== 'density' && (
            <button
              type="button"
              data-testid="toggle-cluster-hulls"
              onClick={onToggleHulls}
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-semibold ${
                settings.showClusterHulls
                  ? 'border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300'
                  : 'border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              <Shapes className="h-3 w-3" /> 聚类轮廓
            </button>
          )}
          <button
            type="button"
            data-testid="toggle-graph-controls"
            onClick={onToggleControls}
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-semibold ${
              controlsOpen
                ? 'border-indigo-500 bg-indigo-600 text-white'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
            }`}
          >
            <SlidersHorizontal className="h-3 w-3" /> 参数调节
          </button>
          <button
            type="button"
            onClick={onResetLayout}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            <RotateCcw className="h-3 w-3" /> 重置布局
          </button>
          <button
            type="button"
            data-testid="export-graph-png"
            onClick={onExportPng}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            <Download className="h-3 w-3" /> 导出 PNG
          </button>
          <button
            type="button"
            disabled={extractingAi}
            onClick={onExtractAiRelations}
            className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300"
          >
            {extractingAi ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
            AI 补充关系
          </button>
        </div>
      </div>

      {/* Density Sub-bar (only in academic density view) */}
      {academicMode && visualView === 'density' && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-50 px-3 py-1.5 dark:bg-slate-800/70">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-slate-600 dark:text-slate-300">热力模式：</span>
            {(
              [
                { id: 'knowledge', label: '知识密度' },
                { id: 'exam_focus', label: '考试重点密度' },
                { id: 'weakness', label: '个人薄弱密度' },
                { id: 'mastery', label: '掌握程度密度' },
              ] as const
            ).map((hm) => (
              <button
                key={hm.id}
                type="button"
                data-testid={`heat-mode-${hm.id}`}
                onClick={() => onChangeHeatMode(hm.id)}
                className={`rounded-lg px-2 py-0.5 text-[11px] font-semibold ${
                  heatMode === hm.id
                    ? 'bg-rose-600 text-white'
                    : 'border border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300'
                }`}
              >
                {hm.label}
              </button>
            ))}
          </div>
          <span className="text-[11px] text-slate-500 dark:text-slate-400">{activeHeatMeta.desc}</span>
        </div>
      )}

      {/* Row 2: Focus Modes + Filters + Out-of-Scope */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2 dark:border-slate-800">
        <div className="flex flex-wrap items-center gap-1.5">
          {academicMode && (
            <div className="inline-flex items-center gap-0.5 rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700 dark:bg-slate-800">
              {(
                [
                  { id: 'all', label: '全部', icon: Layers, testId: 'constellation-mode-all' },
                  { id: 'must_exam', label: '必考', icon: Star, testId: 'constellation-mode-must' },
                  { id: 'weak', label: '薄弱', icon: AlertTriangle, testId: 'constellation-mode-weak' },
                  { id: 'path', label: '路径', icon: Route, testId: 'constellation-mode-path' },
                ] as const
              ).map((m) => {
                const Icon = m.icon;
                return (
                  <button
                    key={m.id}
                    type="button"
                    data-testid={m.testId}
                    onClick={() => onChangeMode(m.id)}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                      mode === m.id
                        ? 'bg-slate-900 text-white dark:bg-indigo-500'
                        : 'text-slate-600 hover:bg-white dark:text-slate-300'
                    }`}
                  >
                    <Icon className="h-3 w-3" /> {m.label}
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { id: 'all', label: '全部可见' },
                { id: 'must_exam', label: '仅必考点' },
                { id: 'unlit', label: '未学习' },
                { id: 'needs_review', label: '待复测' },
                { id: 'has_mistakes', label: '存在错题' },
                { id: 'no_questions', label: '缺关联题' },
              ] as Array<{ id: KpGraphFilter; label: string }>
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => onChangeFilter(f.id)}
                className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${
                  filter === f.id
                    ? 'bg-slate-900 text-white dark:bg-indigo-500'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200/70 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-600 dark:text-slate-300 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={includeOutOfScope}
            onChange={(e) => onToggleOutOfScope(e.target.checked)}
            className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
          />
          显示超纲考点
        </label>
      </div>
    </div>
  );
};
