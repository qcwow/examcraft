import React, { useEffect, useState } from 'react';
import { Archive, Calendar, Loader2, Pin, SlidersHorizontal, Target, Trash2, X } from 'lucide-react';
import { courseApi } from '../api';
import type { Course } from '../../../shared/types';

interface ShelfCourseSettingsModalProps {
  course: Course | null;
  onClose: () => void;
  onUpdated: (courseId?: string) => Promise<void> | void;
}

export const ShelfCourseSettingsModal: React.FC<ShelfCourseSettingsModalProps> = ({ course, onClose, onUpdated }) => {
  const [customExamDate, setCustomExamDate] = useState('');
  const [targetScore, setTargetScore] = useState(88);
  const [priority, setPriority] = useState(3);
  const [isPinned, setIsPinned] = useState(false);
  const [customScopeSummary, setCustomScopeSummary] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!course) return;
    setCustomExamDate(course.customExamDate || course.examDate || '');
    setTargetScore(course.targetScore ?? 88);
    setPriority(course.priority ?? 3);
    setIsPinned(Boolean(course.isPinned));
    setCustomScopeSummary(course.customScopeSummary || '');
    setError('');
  }, [course?.id]);

  if (!course) return null;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      await courseApi.updateShelf(course.id, {
        customExamDate: customExamDate.trim(),
        targetScore,
        priority,
        isPinned,
        customScopeSummary: customScopeSummary.trim(),
      });
      await onUpdated(course.id);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleArchive = async () => {
    setSaving(true);
    try {
      await courseApi.updateShelf(course.id, { shelfStatus: 'archived', isPinned: false });
      await onUpdated();
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    if (!confirm(`确定将《${course.name}》移出个人书架？\n\n历史作答、错题、笔记与掌握率全部保留，随时可在课程图书馆重新加入恢复。`)) {
      return;
    }
    setSaving(true);
    try {
      await courseApi.removeFromShelf(course.id);
      await onUpdated();
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4">
      <div className="w-full max-w-md rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
          <div className="flex items-center gap-2 min-w-0">
            <SlidersHorizontal className="h-4 w-4 text-indigo-600 shrink-0" />
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 truncate">个人复习配置 · {course.name}</h3>
              <p className="text-[11px] text-slate-400">仅对你本人生效，不影响其他使用该公共课程的同学</p>
            </div>
          </div>
          <button onClick={onClose} className="rounded-lg p-1 text-slate-400 hover:bg-slate-100">
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="p-5 space-y-4">
          <div>
            <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 mb-1">
              <Calendar className="h-3.5 w-3.5 text-indigo-500" /> 我的考试日期（覆盖课程默认日期）
            </label>
            <input
              type="date"
              value={customExamDate}
              onChange={(e) => setCustomExamDate(e.target.value)}
              data-testid="shelf-custom-exam-date"
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
            />
            {course.courseDefaultExamDate && (
              <div className="mt-1 text-[10px] text-slate-400">
                课程默认日期：{course.courseDefaultExamDate}（清空则恢复默认）
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="flex items-center gap-1 text-xs font-semibold text-slate-700 mb-1">
                <Target className="h-3.5 w-3.5 text-emerald-500" /> 个人目标分数
              </label>
              <input
                type="number"
                min={60}
                max={100}
                value={targetScore}
                onChange={(e) => setTargetScore(Number(e.target.value) || 88)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">个人复习优先级</label>
              <select
                value={priority}
                onChange={(e) => setPriority(Number(e.target.value))}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm bg-white focus:border-indigo-500 focus:outline-none"
              >
                <option value={1}>1 - 最高优先（加权倾斜）</option>
                <option value={2}>2 - 较高优先</option>
                <option value={3}>3 - 正常均衡</option>
                <option value={4}>4 - 较低优先</option>
                <option value={5}>5 - 考前速过即可</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">个人考试范围覆盖备注（选填）</label>
            <textarea
              rows={2}
              value={customScopeSummary}
              onChange={(e) => setCustomScopeSummary(e.target.value)}
              placeholder="例如：本校老师明确只考第1-5章，第6章不考"
              className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={isPinned}
              onChange={(e) => setIsPinned(e.target.checked)}
              className="rounded text-indigo-600"
            />
            <Pin className="h-3.5 w-3.5 text-amber-500" /> 在左侧“我的复习科目”中置顶显示
          </label>

          {error && <div className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{error}</div>}

          <div className="flex items-center justify-between pt-3 border-t border-slate-100">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={saving}
                onClick={handleArchive}
                className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                title="考完后归档课程，可随时在图书馆恢复"
              >
                <Archive className="h-3.5 w-3.5" /> 归档
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={handleRemove}
                data-testid="shelf-remove-course-btn"
                className="inline-flex items-center gap-1 rounded-xl border border-rose-200 px-2.5 py-1.5 text-xs text-rose-600 hover:bg-rose-50"
              >
                <Trash2 className="h-3.5 w-3.5" /> 移出书架
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button type="button" onClick={onClose} className="rounded-xl px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-100">
                取消
              </button>
              <button
                type="submit"
                disabled={saving}
                data-testid="shelf-settings-save-btn"
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                保存配置
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
