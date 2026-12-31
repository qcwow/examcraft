import React from 'react';
import { RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import { DEFAULT_GRAPH_SETTINGS, type GraphVisualSettings } from '../graph/constellationRenderer';

interface GraphControlsPanelProps {
  open: boolean;
  settings: GraphVisualSettings;
  clusteringMethod: 'louvain' | 'chapter_fallback';
  modularity: number;
  communityCount: number;
  onChange: (patch: Partial<GraphVisualSettings>) => void;
  onReset: () => void;
  onClose: () => void;
}

export const GraphControlsPanel: React.FC<GraphControlsPanelProps> = ({
  open,
  settings,
  clusteringMethod,
  modularity,
  communityCount,
  onChange,
  onReset,
  onClose,
}) => {
  if (!open) return null;

  return (
    <div
      data-testid="graph-controls-panel"
      className="absolute left-3 top-3 z-20 w-[276px] max-h-[calc(100%-24px)] overflow-y-auto rounded-2xl border border-slate-200 bg-white/95 p-3.5 shadow-xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/95 space-y-3 text-xs"
    >
      <div className="flex items-center justify-between border-b border-slate-100 pb-2 dark:border-slate-800">
        <div className="flex items-center gap-1.5 font-bold text-slate-900 dark:text-slate-100">
          <SlidersHorizontal className="h-3.5 w-3.5 text-indigo-600" />
          VOSviewer 图谱参数
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onReset}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800"
            title="恢复默认参数"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800"
            title="收起设置面板"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Algorithm readout */}
      <div className="rounded-xl bg-slate-50 px-2.5 py-2 text-[11px] text-slate-600 dark:bg-slate-800/80 dark:text-slate-300 flex items-center justify-between">
        <span>
          聚类算法：
          <strong className="text-slate-900 dark:text-white">
            {clusteringMethod === 'louvain' ? 'Louvain 社区发现' : '章节分组回退'}
          </strong>
        </span>
        <span className="font-mono text-[10px] text-indigo-600 dark:text-indigo-400">
          {communityCount} 簇{clusteringMethod === 'louvain' ? ` · Q=${modularity.toFixed(2)}` : ''}
        </span>
      </div>

      {/* Sliders */}
      <div className="space-y-2.5">
        {[
          {
            key: 'nodeSizeScale' as const,
            label: '节点大小',
            min: 0.65,
            max: 1.65,
            step: 0.05,
            val: settings.nodeSizeScale,
            fmt: (v: number) => `${Math.round(v * 100)}%`,
          },
          {
            key: 'labelSizeScale' as const,
            label: '标签字号',
            min: 0.75,
            max: 1.5,
            step: 0.05,
            val: settings.labelSizeScale,
            fmt: (v: number) => `${Math.round(v * 100)}%`,
          },
          {
            key: 'labelDensity' as const,
            label: '标签显示密度',
            min: 0.4,
            max: 2.0,
            step: 0.1,
            val: settings.labelDensity,
            fmt: (v: number) => `${v.toFixed(1)}×`,
          },
          {
            key: 'edgeOpacity' as const,
            label: '连线透明度',
            min: 0.15,
            max: 1.0,
            step: 0.05,
            val: settings.edgeOpacity,
            fmt: (v: number) => `${Math.round(v * 100)}%`,
          },
          {
            key: 'minEdgeStrength' as const,
            label: '最低关联强度',
            min: 0.0,
            max: 0.85,
            step: 0.05,
            val: settings.minEdgeStrength,
            fmt: (v: number) => v.toFixed(2),
          },
          {
            key: 'resolution' as const,
            label: '聚类分辨率 (γ)',
            min: 0.5,
            max: 2.0,
            step: 0.05,
            val: settings.resolution,
            fmt: (v: number) => v.toFixed(2),
          },
          {
            key: 'clusterSpacing' as const,
            label: '聚类空间间距',
            min: 0.7,
            max: 1.65,
            step: 0.05,
            val: settings.clusterSpacing,
            fmt: (v: number) => `${Math.round(v * 100)}%`,
          },
        ].map((s) => (
          <div key={s.key} className="space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-slate-600 dark:text-slate-300">{s.label}</span>
              <span className="font-mono font-bold text-slate-800 dark:text-slate-100">{s.fmt(s.val)}</span>
            </div>
            <input
              type="range"
              min={s.min}
              max={s.max}
              step={s.step}
              value={s.val}
              onChange={(e) => onChange({ [s.key]: Number(e.target.value) })}
              className="w-full accent-indigo-600 cursor-pointer h-1.5"
            />
          </div>
        ))}
      </div>

      {/* Toggles */}
      <div className="border-t border-slate-100 pt-2.5 dark:border-slate-800 space-y-1.5">
        {[
          { key: 'showClusterHulls' as const, label: '显示 CiteSpace 聚类轮廓与标签' },
          { key: 'showCrossClusterEdges' as const, label: '显示跨聚类桥接连线' },
          { key: 'showUnlearned' as const, label: '显示未学习节点' },
          { key: 'showMustExamStars' as const, label: '显示必考星标' },
        ].map((t) => (
          <label key={t.key} className="flex items-center justify-between gap-2 cursor-pointer py-0.5">
            <span className="text-[11px] text-slate-700 dark:text-slate-300">{t.label}</span>
            <input
              type="checkbox"
              checked={settings[t.key]}
              onChange={(e) => onChange({ [t.key]: e.target.checked })}
              className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
            />
          </label>
        ))}
      </div>

      {JSON.stringify(settings) !== JSON.stringify(DEFAULT_GRAPH_SETTINGS) && (
        <button
          type="button"
          onClick={onReset}
          className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
        >
          恢复默认布局与参数
        </button>
      )}
    </div>
  );
};
