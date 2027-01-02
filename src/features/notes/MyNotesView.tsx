import React, { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  FileText,
  Flame,
  Grid,
  LayoutList,
  List,
  Loader2,
  NotebookPen,
  PenTool,
  Plus,
  RefreshCw,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type {
  Course,
  PaperTemplateStyle,
  PersonalNoteKind,
  PersonalNotesListResponse,
  PersonalNoteSummary,
  PersonalNoteTargetType,
} from '../../shared/types';
import type { BookmarkTargetType } from '../../shared/api/notes';
import { usePersonalNotesStore } from '../../shared/stores/personalNotesStore';
import { personalNotesApi } from './api';
import type { NoteStudioMode } from './components/NoteStudioModal';
import { emitPersonalNoteChanged } from './utils/noteSyncBus';

const LazyNoteStudioModal = lazy(() =>
  import('./components/NoteStudioModal').then((m) => ({ default: m.NoteStudioModal }))
);

interface MyNotesViewProps {
  userId: string;
  courses: Course[];
  activeCourseId: string | null;
  onJumpToTarget: (params: {
    courseId: string;
    targetType: BookmarkTargetType;
    targetId: string;
    openNotesTab?: boolean;
  }) => void;
}

const TARGET_BADGE: Record<PersonalNoteTargetType, { label: string; cls: string }> = {
  question: { label: '题目', cls: 'bg-indigo-50 text-indigo-700 border border-indigo-200' },
  chapter: { label: '章节', cls: 'bg-emerald-50 text-emerald-700 border border-emerald-200' },
  kp: { label: '考点', cls: 'bg-violet-50 text-violet-700 border border-violet-200' },
  standalone: { label: '独立', cls: 'bg-amber-50 text-amber-800 border border-amber-200' },
};

const KIND_BADGE: Record<PersonalNoteKind, { label: string; cls: string }> = {
  handwriting: { label: '手写', cls: 'bg-sky-50 text-sky-700 border border-sky-200' },
  hybrid: { label: '混合', cls: 'bg-fuchsia-50 text-fuchsia-700 border border-fuchsia-200' },
  text: { label: '文字', cls: 'bg-slate-100 text-slate-600 border border-slate-200' },
};

export const MyNotesView: React.FC<MyNotesViewProps> = ({
  userId,
  courses,
  activeCourseId,
  onJumpToTarget,
}) => {
  const legacyNotesStore = usePersonalNotesStore(userId);
  const [courseFilter, setCourseFilter] = useState<string>(activeCourseId || 'all');
  const [chapterFilter, setChapterFilter] = useState<string>('all');
  const [kpFilter, setKpFilter] = useState<string>('all');
  const [targetFilter, setTargetFilter] = useState<'all' | PersonalNoteTargetType>('all');
  const [kindFilter, setKindFilter] = useState<'all' | PersonalNoteKind>('all');
  const [starredOnly, setStarredOnly] = useState(false);
  const [examFocusOnly, setExamFocusOnly] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');

  const [data, setData] = useState<PersonalNotesListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Studio Modal state
  const [studioState, setStudioState] = useState<{
    open: boolean;
    noteId: string | null;
    initialMode: NoteStudioMode;
  }>({ open: false, noteId: null, initialMode: 'handwriting' });

  // Create Standalone Note Dialog state
  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newCourseId, setNewCourseId] = useState<string>(activeCourseId || 'none');
  const [newMode, setNewMode] = useState<PersonalNoteKind>('handwriting');
  const [newPaper, setNewPaper] = useState<PaperTemplateStyle>('grid');
  const [creating, setCreating] = useState(false);

  // Exam Cram Deck (continuous reading across filtered notes)
  const [cramIndex, setCramIndex] = useState<number | null>(null);

  const loadList = async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await personalNotesApi.list({
        courseId: courseFilter,
        chapterId: chapterFilter,
        kpId: kpFilter,
        targetType: targetFilter,
        noteKind: kindFilter,
        starredOnly,
        examFocusOnly,
        keyword,
      });
      setData(res);
    } catch (err) {
      setErrorMsg((err as Error).message || '加载个人笔记失败，请重试');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadList();
  }, [
    userId,
    courseFilter,
    chapterFilter,
    kpFilter,
    targetFilter,
    kindFilter,
    starredOnly,
    examFocusOnly,
    legacyNotesStore.version,
  ]);

  const availableChapters = useMemo(() => {
    const list = data?.filters.chapters || [];
    if (courseFilter === 'all' || courseFilter === 'uncategorized') return list;
    return list.filter((c) => c.courseId === courseFilter);
  }, [data, courseFilter]);

  const availableKps = useMemo(() => {
    const list = data?.filters.kps || [];
    if (courseFilter === 'all' || courseFilter === 'uncategorized') return list;
    return list.filter((k) => k.courseId === courseFilter);
  }, [data, courseFilter]);

  const mergedCourseOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of courses) map.set(c.id, c.name);
    for (const c of data?.filters.courses || []) map.set(c.id, c.name);
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [courses, data]);

  const openNoteInStudio = (item: PersonalNoteSummary, preferredMode?: NoteStudioMode) => {
    const mode: NoteStudioMode =
      preferredMode || (item.noteKind === 'handwriting' ? 'handwriting' : 'hybrid');
    setStudioState({ open: true, noteId: item.id, initialMode: mode });
  };

  const handleCreateStandalone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating) return;
    setCreating(true);
    try {
      const res = await personalNotesApi.create({
        title: newTitle.trim() || (newMode === 'handwriting' ? '新建手写笔记' : newMode === 'hybrid' ? '新建混合笔记' : '新建文字笔记'),
        courseId: newCourseId === 'none' ? null : newCourseId,
        initialMode: newMode,
        paperTemplate: newPaper,
      });
      setCreateOpen(false);
      setNewTitle('');
      await loadList();
      setStudioState({
        open: true,
        noteId: res.note.id,
        initialMode: newMode === 'handwriting' ? 'handwriting' : 'hybrid',
      });
    } catch (err) {
      setBanner({ type: 'err', text: `创建失败：${(err as Error).message}` });
    } finally {
      setCreating(false);
    }
  };

  const handleToggleStar = async (item: PersonalNoteSummary, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      if (item.isLegacyBookmark) {
        const opened = await personalNotesApi.get(item.id);
        await personalNotesApi.save(opened.note.id, { isStarred: !item.isStarred, force: true });
      } else {
        await personalNotesApi.save(item.id, { isStarred: !item.isStarred, force: true });
      }
      await loadList();
    } catch (err) {
      setBanner({ type: 'err', text: `更新星标失败：${(err as Error).message}` });
    }
  };

  const handleDeleteNote = async (item: PersonalNoteSummary, e: React.MouseEvent) => {
    e.stopPropagation();
    if (item.isLegacyBookmark) {
      setBanner({ type: 'err', text: '请点开后在编辑界面清空历史收藏笔记' });
      return;
    }
    if (!window.confirm(`确定删除笔记「${item.title}」吗？（不会影响原题、错题与课程数据）`)) return;
    try {
      await personalNotesApi.remove(item.id);
      emitPersonalNoteChanged({
        userId,
        noteId: item.id,
        targetType: item.targetType,
        targetId: item.targetId,
        courseId: item.courseId,
        deleted: true,
        reason: 'delete',
      });
      setBanner({ type: 'ok', text: '个人笔记已删除' });
      await loadList();
    } catch (err) {
      setBanner({ type: 'err', text: `删除失败：${(err as Error).message}` });
    }
  };

  const items = data?.items || [];
  const activeCramItem = cramIndex !== null ? items[cramIndex] || null : null;

  return (
    <div className="space-y-4">
      {/* Compact Header */}
      <div className="rounded-2xl bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 p-4 sm:p-5 text-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <NotebookPen className="h-5 w-5 text-indigo-300 shrink-0" />
            <div>
              <h1 className="text-lg font-extrabold tracking-tight">我的复习笔记本</h1>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-300 mt-0.5">
                <span>全部 {data?.summary.totalNotes ?? 0}</span>
                <span>· 手写 {(data?.summary.handwritingNotes ?? 0) + (data?.summary.hybridNotes ?? 0)}</span>
                <span>· 星标 {data?.summary.starredNotes ?? 0}</span>
                <span>· 考前重点 {data?.summary.examFocusNotes ?? 0}</span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {items.length > 0 && (
              <button
                type="button"
                data-testid="notes-exam-cram-btn"
                onClick={() => setCramIndex(0)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500/20 border border-amber-400/40 px-3 py-2 text-xs font-bold text-amber-200 hover:bg-amber-500/30 whitespace-nowrap"
              >
                <BookOpen className="h-3.5 w-3.5" /> 考前速览 ({items.length})
              </button>
            )}
            <button
              type="button"
              data-testid="notes-create-btn"
              onClick={() => {
                setNewCourseId(courseFilter !== 'all' && courseFilter !== 'uncategorized' ? courseFilter : activeCourseId || 'none');
                setCreateOpen(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 px-3.5 py-2 text-xs font-bold text-white shadow-xs whitespace-nowrap"
            >
              <Plus className="h-4 w-4" /> 新建笔记
            </button>
            <button
              type="button"
              onClick={() => void loadList()}
              aria-label="刷新笔记"
              className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 text-white"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
      </div>

      {banner && (
        <div
          className={`flex items-center justify-between rounded-xl border px-4 py-2 text-xs font-medium ${
            banner.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          <span>{banner.text}</span>
          <button type="button" onClick={() => setBanner(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Filter & View Bar */}
      <div className="rounded-2xl border border-slate-200 bg-white p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* Quick Category Pills */}
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {(
              [
                ['all', '全部'],
                ['handwriting', '手写'],
                ['hybrid', '混合'],
                ['text', '文字'],
              ] as Array<['all' | PersonalNoteKind, string]>
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                data-testid={`notes-filter-kind-${k}`}
                onClick={() => setKindFilter(k)}
                className={`rounded-xl px-2.5 py-1 font-semibold transition whitespace-nowrap ${
                  kindFilter === k ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {lbl}
              </button>
            ))}

            <button
              type="button"
              onClick={() => setStarredOnly((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-xl px-2.5 py-1 font-semibold transition whitespace-nowrap ${
                starredOnly ? 'bg-amber-500 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              <Star className="h-3 w-3" /> 星标
            </button>
            <button
              type="button"
              onClick={() => setExamFocusOnly((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-xl px-2.5 py-1 font-semibold transition whitespace-nowrap ${
                examFocusOnly ? 'bg-rose-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              <Flame className="h-3 w-3" /> 考前重点
            </button>
          </div>

          {/* Grid / List Toggle */}
          <div className="inline-flex rounded-xl bg-slate-100 p-0.5 text-xs shrink-0">
            <button
              type="button"
              data-testid="notes-view-grid"
              onClick={() => setViewMode('grid')}
              className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold ${
                viewMode === 'grid' ? 'bg-white text-indigo-700 shadow-2xs' : 'text-slate-500'
              }`}
            >
              <Grid className="h-3.5 w-3.5" /> 网格
            </button>
            <button
              type="button"
              data-testid="notes-view-list"
              onClick={() => setViewMode('list')}
              className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold ${
                viewMode === 'list' ? 'bg-white text-indigo-700 shadow-2xs' : 'text-slate-500'
              }`}
            >
              <List className="h-3.5 w-3.5" /> 列表
            </button>
          </div>
        </div>

        {/* Selectors + Search */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
          <select
            value={courseFilter}
            onChange={(e) => {
              setCourseFilter(e.target.value);
              setChapterFilter('all');
              setKpFilter('all');
            }}
            className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5"
          >
            <option value="all">全部课程</option>
            <option value="uncategorized">未分类笔记</option>
            {mergedCourseOptions.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          <select
            value={targetFilter}
            onChange={(e) => setTargetFilter(e.target.value as 'all' | PersonalNoteTargetType)}
            className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5"
          >
            <option value="all">全部来源</option>
            <option value="standalone">独立笔记</option>
            <option value="question">题目笔记</option>
            <option value="chapter">章节笔记</option>
            <option value="kp">考点笔记</option>
          </select>

          <select
            value={chapterFilter}
            onChange={(e) => setChapterFilter(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5"
          >
            <option value="all">全部章节</option>
            {availableChapters.map((ch) => (
              <option key={ch.id} value={ch.id}>
                {ch.title}
              </option>
            ))}
          </select>

          <select
            value={kpFilter}
            onChange={(e) => setKpFilter(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5"
          >
            <option value="all">全部考点</option>
            {availableKps.map((kp) => (
              <option key={kp.id} value={kp.id}>
                {kp.name}
              </option>
            ))}
          </select>

          <div className="relative col-span-2 sm:col-span-1 flex gap-1">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-2" />
            <input
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void loadList();
              }}
              placeholder="搜索标题或内容..."
              className="w-full rounded-xl border border-slate-200 bg-slate-50 pl-8 pr-2 py-1.5 text-xs focus:bg-white focus:border-indigo-400 focus:outline-none"
            />
          </div>
        </div>
      </div>

      {/* Content Area */}
      {errorMsg ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-center space-y-2">
          <div className="inline-flex items-center gap-1.5 text-sm font-bold text-rose-700">
            <AlertTriangle className="h-4 w-4" /> {errorMsg}
          </div>
          <div>
            <button
              type="button"
              onClick={() => void loadList()}
              className="rounded-xl bg-rose-600 px-4 py-1.5 text-xs font-bold text-white"
            >
              重试
            </button>
          </div>
        </div>
      ) : loading && !data ? (
        <div className="py-16 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" /> 正在加载笔记本...
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white p-12 text-center space-y-3">
          <NotebookPen className="h-9 w-9 text-slate-300 mx-auto" />
          <div className="text-sm font-bold text-slate-700">暂无符合条件的笔记</div>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white hover:bg-indigo-700"
          >
            <Plus className="h-4 w-4" /> 新建第一篇手写笔记
          </button>
        </div>
      ) : viewMode === 'grid' ? (
        <div
          data-testid="notes-grid-view"
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3.5"
        >
          {items.map((item) => {
            const tMeta = TARGET_BADGE[item.targetType];
            const kMeta = KIND_BADGE[item.noteKind];
            return (
              <div
                key={item.id}
                data-testid={`note-card-${item.id}`}
                onClick={() => openNoteInStudio(item)}
                className="group cursor-pointer rounded-2xl border border-slate-200 bg-white overflow-hidden shadow-2xs hover:border-indigo-300 hover:shadow-md transition flex flex-col"
              >
                {/* Cached Lazy Handwriting Preview Thumbnail */}
                <div className="relative h-40 bg-slate-50 border-b border-slate-100 flex items-center justify-center overflow-hidden">
                  {item.thumbnailDataUrl ? (
                    <img
                      src={item.thumbnailDataUrl}
                      loading="lazy"
                      alt={item.title}
                      className="h-full w-full object-contain bg-white p-1.5"
                    />
                  ) : item.plainTextPreview ? (
                    <div className="p-3.5 text-xs text-slate-600 leading-relaxed line-clamp-6 w-full h-full bg-white">
                      {item.plainTextPreview}
                    </div>
                  ) : (
                    <div className="flex flex-col items-center gap-1 text-slate-300">
                      <PenTool className="h-7 w-7" />
                      <span className="text-[11px]">空白手写页</span>
                    </div>
                  )}

                  {/* Top-Right Quick Icons */}
                  <div className="absolute top-2 right-2 flex items-center gap-1">
                    {item.isExamFocus && (
                      <span className="rounded-full bg-rose-500 p-1 text-white shadow-xs" title="考前重点">
                        <Flame className="h-3 w-3" />
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={(e) => void handleToggleStar(item, e)}
                      className={`rounded-full p-1 shadow-xs transition ${
                        item.isStarred ? 'bg-amber-400 text-white' : 'bg-white/90 text-slate-400 hover:text-amber-500'
                      }`}
                    >
                      <Star className={`h-3 w-3 ${item.isStarred ? 'fill-white' : ''}`} />
                    </button>
                  </div>

                  {/* Page Count Pill */}
                  {item.pageCount > 0 && (
                    <span className="absolute bottom-2 right-2 rounded-md bg-slate-900/75 px-1.5 py-0.5 text-[10px] font-bold text-white">
                      {item.pageCount} 页
                    </span>
                  )}
                </div>

                {/* Compact Card Footer */}
                <div className="p-3 space-y-1.5 flex-1 flex flex-col justify-between">
                  <div className="space-y-1">
                    <h3 className="text-sm font-bold text-slate-900 line-clamp-2 leading-snug">{item.title}</h3>
                    <div className="flex flex-wrap items-center gap-1 text-[10px]">
                      <span className="rounded bg-slate-900 px-1.5 py-0.5 font-semibold text-white">
                        {item.courseName}
                      </span>
                      <span className={`rounded px-1.5 py-0.5 font-semibold ${tMeta.cls}`}>{tMeta.label}</span>
                      <span className={`rounded px-1.5 py-0.5 font-semibold ${kMeta.cls}`}>{kMeta.label}</span>
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-1.5 text-[10px] text-slate-400">
                    <span>{new Date(item.updatedAt).toLocaleDateString('zh-CN')}</span>
                    <div className="flex items-center gap-1.5">
                      {item.targetType !== 'standalone' && item.targetId && item.courseId && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onJumpToTarget({
                              courseId: item.courseId!,
                              targetType: item.targetType as BookmarkTargetType,
                              targetId: item.targetId!,
                              openNotesTab: true,
                            });
                          }}
                          className="inline-flex items-center gap-0.5 font-bold text-indigo-600 hover:underline"
                        >
                          原处 <ArrowUpRight className="h-3 w-3" />
                        </button>
                      )}
                      {!item.isLegacyBookmark && (
                        <button
                          type="button"
                          title="删除笔记"
                          onClick={(e) => void handleDeleteNote(item, e)}
                          className="text-slate-400 hover:text-rose-600"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div data-testid="notes-list-view" className="space-y-2.5">
          {items.map((item) => {
            const tMeta = TARGET_BADGE[item.targetType];
            const kMeta = KIND_BADGE[item.noteKind];
            return (
              <div
                key={item.id}
                onClick={() => openNoteInStudio(item)}
                className="cursor-pointer rounded-2xl border border-slate-200 bg-white p-3.5 hover:border-indigo-300 transition flex items-center gap-3.5"
              >
                <div className="h-16 w-16 shrink-0 rounded-xl border border-slate-200 bg-slate-50 overflow-hidden flex items-center justify-center">
                  {item.thumbnailDataUrl ? (
                    <img src={item.thumbnailDataUrl} loading="lazy" alt="" className="h-full w-full object-contain bg-white" />
                  ) : (
                    <FileText className="h-6 w-6 text-slate-300" />
                  )}
                </div>

                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                    <span className="rounded bg-slate-900 px-1.5 py-0.5 font-bold text-white">{item.courseName}</span>
                    <span className={`rounded px-1.5 py-0.5 font-semibold ${tMeta.cls}`}>{tMeta.label}</span>
                    <span className={`rounded px-1.5 py-0.5 font-semibold ${kMeta.cls}`}>{kMeta.label}</span>
                    {item.pageCount > 0 && <span className="text-slate-400 font-semibold">{item.pageCount} 页</span>}
                  </div>
                  <div className="text-sm font-bold text-slate-900 truncate">{item.title}</div>
                  {item.plainTextPreview && (
                    <div className="text-xs text-slate-500 truncate">{item.plainTextPreview}</div>
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      openNoteInStudio(item, 'reading');
                    }}
                    className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                  >
                    阅读
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      openNoteInStudio(item, 'handwriting');
                    }}
                    className="rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 whitespace-nowrap"
                  >
                    手写编辑
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create Standalone Note Modal */}
      {createOpen && (
        <div
          data-testid="notes-create-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleCreateStandalone}
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl space-y-4 text-xs"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-extrabold text-slate-900">新建个人笔记</h3>
              <button type="button" onClick={() => setCreateOpen(false)} className="text-slate-400">
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-1">
              <label className="font-bold text-slate-700">笔记标题</label>
              <input
                type="text"
                data-testid="notes-new-title-input"
                autoFocus
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="如：计网考前公式汇总 / UML 易错点..."
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
              />
            </div>

            <div className="space-y-1">
              <label className="font-bold text-slate-700">笔记形式</label>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    ['handwriting', '空白手写', PenTool],
                    ['hybrid', '图文混合', LayoutList],
                    ['text', '纯文字', FileText],
                  ] as Array<[PersonalNoteKind, string, React.FC<{ className?: string }>]>
                ).map(([k, lbl, Icon]) => (
                  <button
                    key={k}
                    type="button"
                    data-testid={`notes-new-mode-${k}`}
                    onClick={() => setNewMode(k)}
                    className={`flex flex-col items-center gap-1 rounded-xl border py-2.5 font-bold ${
                      newMode === k
                        ? 'border-indigo-500 bg-indigo-50 text-indigo-700'
                        : 'border-slate-200 text-slate-600'
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    {lbl}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div className="space-y-1">
                <label className="font-bold text-slate-700">关联课程（可选）</label>
                <select
                  value={newCourseId}
                  onChange={(e) => setNewCourseId(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 bg-white px-2.5 py-2"
                >
                  <option value="none">暂不分类</option>
                  {mergedCourseOptions.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>

              {newMode !== 'text' && (
                <div className="space-y-1">
                  <label className="font-bold text-slate-700">纸张底纹</label>
                  <select
                    value={newPaper}
                    onChange={(e) => setNewPaper(e.target.value as PaperTemplateStyle)}
                    className="w-full rounded-xl border border-slate-300 bg-white px-2.5 py-2"
                  >
                    <option value="grid">方格纸</option>
                    <option value="ruled">横线纸</option>
                    <option value="dot">点阵纸</option>
                    <option value="blank">空白纸</option>
                  </select>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                className="rounded-xl border border-slate-200 px-4 py-2 font-semibold text-slate-600"
              >
                取消
              </button>
              <button
                type="submit"
                data-testid="notes-create-confirm-btn"
                disabled={creating}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-5 py-2 font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {creating && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                创建并进入
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Full Handwriting / Hybrid / Reading Note Studio Modal */}
      {studioState.open && studioState.noteId && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 text-white text-sm gap-2">
              <Loader2 className="h-5 w-5 animate-spin" /> 加载手写笔记本...
            </div>
          }
        >
          <LazyNoteStudioModal
            userId={userId}
            noteId={studioState.noteId}
            initialMode={studioState.initialMode}
            onSaved={() => void loadList()}
            onClose={() => {
              setStudioState({ open: false, noteId: null, initialMode: 'handwriting' });
              void loadList();
            }}
          />
        </Suspense>
      )}

      {/* Pre-Exam Cram Sequential Reader */}
      {activeCramItem && (
        <Suspense fallback={null}>
          <div className="fixed inset-0 z-50 flex flex-col">
            <LazyNoteStudioModal
              key={activeCramItem.id}
              userId={userId}
              noteId={activeCramItem.id}
              initialMode="reading"
              onClose={() => setCramIndex(null)}
            />
            <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[60] flex items-center gap-2 rounded-full bg-slate-900/92 px-3 py-1.5 text-xs text-white shadow-2xl">
              <button
                type="button"
                disabled={cramIndex === 0}
                onClick={() => setCramIndex((i) => Math.max(0, (i ?? 0) - 1))}
                className="rounded-full bg-slate-800 px-2.5 py-1 font-bold disabled:opacity-35"
              >
                上一篇
              </button>
              <span className="font-mono font-bold px-1">
                考前速览 {(cramIndex ?? 0) + 1} / {items.length}
              </span>
              <button
                type="button"
                disabled={(cramIndex ?? 0) >= items.length - 1}
                onClick={() => setCramIndex((i) => Math.min(items.length - 1, (i ?? 0) + 1))}
                className="rounded-full bg-indigo-600 px-2.5 py-1 font-bold disabled:opacity-35"
              >
                下一篇
              </button>
            </div>
          </div>
        </Suspense>
      )}
    </div>
  );
};
