import React from 'react';
import { CalendarClock, Pause, Play, RotateCcw } from 'lucide-react';
import type { KpTimelineRange } from '../../../shared/types';

interface TimelinePlaybackBarProps {
  range: KpTimelineRange;
  dates: string[];
  currentIndex: number;
  playing: boolean;
  totalKps: number;
  litAtDateCount: number;
  masteredAtDateCount: number;
  minDate: string | null;
  maxDate: string | null;
  totalEvents: number;
  onChangeRange: (range: KpTimelineRange) => void;
  onChangeIndex: (idx: number) => void;
  onTogglePlay: () => void;
  onReset: () => void;
}

const RANGE_OPTIONS: Array<{ id: KpTimelineRange; label: string }> = [
  { id: 'today', label: '今天' },
  { id: '3d', label: '最近3天' },
  { id: '7d', label: '最近7天' },
  { id: '30d', label: '最近30天' },
  { id: 'all', label: '全部过程' },
];

export const TimelinePlaybackBar: React.FC<TimelinePlaybackBarProps> = ({
  range,
  dates,
  currentIndex,
  playing,
  totalKps,
  litAtDateCount,
  masteredAtDateCount,
  minDate,
  maxDate,
  totalEvents,
  onChangeRange,
  onChangeIndex,
  onTogglePlay,
  onReset,
}) => {
  const safeIdx = Math.max(0, Math.min(dates.length - 1, currentIndex));
  const currentDate = dates[safeIdx] || maxDate || '暂无记录';

  return (
    <div
      data-testid="timeline-playback-bar"
      className="rounded-2xl border border-indigo-200/80 bg-indigo-50/60 px-4 py-3 dark:border-indigo-900/60 dark:bg-indigo-950/35 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-extrabold text-indigo-800 dark:text-indigo-200">
            <CalendarClock className="h-4 w-4" />
            CiteSpace 个人复习时间演化
          </span>
          {minDate && maxDate ? (
            <span className="rounded-full bg-white/90 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600 dark:bg-slate-900/80 dark:text-slate-300">
              可回溯真实记录：{minDate} 至 {maxDate}（共 {totalEvents} 条事件）
            </span>
          ) : (
            <span className="rounded-full bg-amber-100/80 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">
              当前账号暂无带时间戳的历史复习记录（系统绝不伪造学习历史，完成任意刷题/看刷/阅读后自动记录）
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {RANGE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => onChangeRange(opt.id)}
              className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                range === opt.id
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'bg-white/90 text-slate-600 hover:bg-white dark:bg-slate-900/70 dark:text-slate-300'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {dates.length > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onTogglePlay}
              disabled={dates.length <= 1}
              className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-45"
            >
              {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              {playing ? '暂停' : '播放演化'}
            </button>
            <button
              type="button"
              onClick={onReset}
              className="rounded-lg border border-indigo-200 bg-white p-1.5 text-indigo-700 hover:bg-indigo-50 dark:border-indigo-800 dark:bg-slate-900 dark:text-indigo-300"
              title="回到起始日"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="flex-1 min-w-[180px] flex items-center gap-2.5">
            <span className="text-[11px] font-mono text-slate-500 shrink-0">{dates[0]}</span>
            <input
              type="range"
              min={0}
              max={Math.max(0, dates.length - 1)}
              step={1}
              value={safeIdx}
              onChange={(e) => onChangeIndex(Number(e.target.value))}
              className="w-full accent-indigo-600 cursor-pointer"
            />
            <span className="text-[11px] font-mono text-slate-500 shrink-0">{dates[dates.length - 1]}</span>
          </div>

          <div className="flex items-center gap-2 text-[11px] font-bold shrink-0">
            <span className="rounded-lg bg-slate-900 px-2.5 py-1 font-mono text-white dark:bg-indigo-500">
              {currentDate}
            </span>
            <span className="text-indigo-700 dark:text-indigo-300">
              已点亮 {litAtDateCount}/{totalKps}
            </span>
            <span className="text-emerald-700 dark:text-emerald-400">
              已掌握 {masteredAtDateCount}
            </span>
          </div>
        </div>
      )}
    </div>
  );
};
