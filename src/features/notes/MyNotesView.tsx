import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Bookmark,
  BookOpen,
  Edit3,
  Loader2,
  NotebookPen,
  RefreshCw,
  Search,
  Star,
  X,
} from 'lucide-react';
import { RichContent } from '../../components/RichContent';
import { QUESTION_TYPE_META, type Course, type QuestionType } from '../../types';
import {
  notesApi,
  type BookmarkTargetType,
  type PersonalNoteHubItem,
  type PersonalNotesHubResponse,
} from '../../shared/api/notes';
import {
  savePersonalNote,
  syncBookmarkFromServerResult,
  togglePersonalBookmark,
  usePersonalNotesStore,
} from '../../shared/stores/personalNotesStore';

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

const TARGET_TYPE_META: Record<BookmarkTargetType, { label: string; cls: string }> = {
  question: { label: '题目笔记', cls: 'bg-indigo-50 text-indigo-700 border border-indigo-200' },
  chapter: { label: '章节笔记', cls: 'bg-emerald-50 text-emerald-700 border border-emerald-200' },
  kp: { label: '考点笔记', cls: 'bg-violet-50 text-violet-700 border border-violet-200' },
};

export const MyNotesView: React.FC<MyNotesViewProps> = ({
  userId,
  courses,
  activeCourseId,
  onJumpToTarget,
}) => {
  const notesStore = usePersonalNotesStore(userId);
  const [courseFilter, setCourseFilter] = useState<string>(activeCourseId || 'all');
  const [chapterFilter, setChapterFilter] = useState<string>('all');
  const [kpFilter, setKpFilter] = useState<string>('all');
  const [typeFilter, setTypeFilter] = useState<'all' | BookmarkTargetType>('all');
  const [bookmarkedOnly, setBookmarkedOnly] = useState(false);
  const [hasNoteOnly, setHasNoteOnly] = useState(false);
  const [keyword, setKeyword] = useState('');

  const [data, setData] = useState<PersonalNotesHubResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Inline note editor state
  const [editingItem, setEditingItem] = useState<PersonalNoteHubItem | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const loadHub = async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await notesApi.queryMyNotesHub({
        courseId: courseFilter,
        chapterId: chapterFilter,
        kpId: kpFilter,
        targetType: typeFilter,
        bookmarkedOnly,
        hasNoteOnly,
        keyword,
      });
      setData(res);
      for (const it of res.items) {
        syncBookmarkFromServerResult(userId, {
          courseId: it.courseId,
          targetType: it.targetType,
          targetId: it.targetId,
          isBookmarked: it.isBookmarked,
          noteMarkdown: it.noteMarkdown,
          updatedAt: it.updatedAt,
        });
      }
    } catch (err) {
      setErrorMsg((err as Error).message || '加载个人笔记失败，请重试');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadHub();
  }, [userId, courseFilter, chapterFilter, kpFilter, typeFilter, bookmarkedOnly, hasNoteOnly, notesStore.version]);

  // Reset chapter & KP filters when course changes
  const availableChapters = useMemo(() => {
    const list = data?.filters.chapters || [];
    if (courseFilter === 'all') return list;
    return list.filter((c) => c.courseId === courseFilter);
  }, [data, courseFilter]);

  const availableKps = useMemo(() => {
    const list = data?.filters.kps || [];
    if (courseFilter === 'all') return list;
    return list.filter((k) => k.courseId === courseFilter);
  }, [data, courseFilter]);

  const mergedCourseOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of courses) map.set(c.id, c.name);
    for (const c of data?.filters.courses || []) map.set(c.id, c.name);
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [courses, data]);

  const handleToggleFav = async (item: PersonalNoteHubItem) => {
    try {
      await togglePersonalBookmark(userId, {
        courseId: item.courseId,
        targetType: item.targetType,
        targetId: item.targetId,
      });
      setBanner({ type: 'ok', text: item.isBookmarked ? '已取消收藏' : '已加入个人收藏' });
    } catch (err) {
      setBanner({ type: 'err', text: `更新收藏失败：${(err as Error).message}` });
    }
  };

  const handleSaveEdit = async () => {
    if (!editingItem) return;
    const clearingExisting = editingItem.noteMarkdown.trim().length > 0 && editDraft.trim().length === 0;
    if (clearingExisting && !confirm('确定清空该条已有笔记吗？清空后无法恢复。')) {
      return;
    }
    setSavingEdit(true);
    setBanner(null);
    try {
      await savePersonalNote(userId, {
        courseId: editingItem.courseId,
        targetType: editingItem.targetType,
        targetId: editingItem.targetId,
        isBookmarked: editingItem.isBookmarked,
        noteMarkdown: editDraft,
        mode: 'replace',
        confirmClear: clearingExisting,
      });
      setEditingItem(null);
      setBanner({ type: 'ok', text: '个人笔记已更新并同步！' });
      await loadHub();
    } catch (err) {
      setBanner({ type: 'err', text: `保存失败：${(err as Error).message}` });
    } finally {
      setSavingEdit(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="rounded-2xl bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 p-5 text-white shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <NotebookPen className="h-5 w-5 text-indigo-300" />
              <h1 className="text-lg font-extrabold tracking-tight">我的个人笔记与收藏</h1>
            </div>
            <p className="text-xs text-slate-300">
              汇总当前账号在刷题、AI 私人教师、章节精讲中保存的全部笔记与收藏；支持全文搜索、Markdown 与 LaTeX 公式渲染，以及一键跳回原题。
            </p>
          </div>
          <div className="flex items-center gap-2.5 text-xs shrink-0">
            <div className="rounded-xl bg-white/10 px-3 py-2 text-center">
              <div className="text-base font-bold text-white">{data?.summary.totalNotes ?? 0}</div>
              <div className="text-[10px] text-slate-300">个人笔记</div>
            </div>
            <div className="rounded-xl bg-white/10 px-3 py-2 text-center">
              <div className="text-base font-bold text-amber-300">{data?.summary.totalBookmarked ?? 0}</div>
              <div className="text-[10px] text-slate-300">个人收藏</div>
            </div>
            <button
              onClick={() => void loadHub()}
              className="inline-flex items-center gap-1 rounded-xl bg-white/15 hover:bg-white/25 px-3 py-2.5 text-xs font-semibold text-white transition"
              title="刷新个人笔记列表"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新
            </button>
          </div>
        </div>
      </div>

      {banner && (
        <div
          className={`flex items-center justify-between rounded-xl border px-4 py-2.5 text-xs font-medium ${
            banner.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          <span>{banner.text}</span>
          <button onClick={() => setBanner(null)} className="opacity-60 hover:opacity-100">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Multi-Dimensional Filter & Full-Text Search Bar */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 text-xs">
          <select
            value={courseFilter}
            onChange={(e) => {
              setCourseFilter(e.target.value);
              setChapterFilter('all');
              setKpFilter('all');
            }}
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2"
          >
            <option value="all">全部课程</option>
            {mergedCourseOptions.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          <select
            value={chapterFilter}
            onChange={(e) => setChapterFilter(e.target.value)}
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2"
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
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2"
          >
            <option value="all">全部知识点</option>
            {availableKps.map((kp) => (
              <option key={kp.id} value={kp.id}>
                {kp.name}
              </option>
            ))}
          </select>

          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as 'all' | BookmarkTargetType)}
            className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2"
          >
            <option value="all">全部类型</option>
            <option value="question">题目笔记/收藏</option>
            <option value="chapter">章节笔记</option>
            <option value="kp">知识点笔记</option>
          </select>

          <div className="relative flex gap-1.5">
            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-2.5" />
            <input
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void loadHub();
              }}
              placeholder="全文搜索笔记或题干..."
              className="w-full rounded-xl border border-slate-200 bg-slate-50 pl-8 pr-2.5 py-2 text-xs focus:bg-white focus:border-indigo-400 focus:outline-none"
            />
            <button
              onClick={() => void loadHub()}
              className="shrink-0 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700"
            >
              搜索
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-600 font-medium">
            <input
              type="checkbox"
              checked={bookmarkedOnly}
              onChange={(e) => setBookmarkedOnly(e.target.checked)}
              className="rounded border-slate-300 text-amber-500"
            />
            <Star className="h-3.5 w-3.5 text-amber-500" /> 仅看已收藏
          </label>
          <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-600 font-medium">
            <input
              type="checkbox"
              checked={hasNoteOnly}
              onChange={(e) => setHasNoteOnly(e.target.checked)}
              className="rounded border-slate-300 text-indigo-600"
            />
            <BookOpen className="h-3.5 w-3.5 text-indigo-500" /> 仅看含文字笔记
          </label>
        </div>
      </div>

      {/* Explicit Loading / Error / Empty / Data States */}
      {errorMsg ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 p-6 text-center space-y-2.5">
          <div className="inline-flex items-center gap-1.5 text-sm font-bold text-rose-700">
            <AlertTriangle className="h-4 w-4" /> 加载失败：{errorMsg}
          </div>
          <div>
            <button
              onClick={() => void loadHub()}
              className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-700"
            >
              重试加载
            </button>
          </div>
        </div>
      ) : loading && !data ? (
        <div className="py-16 text-center text-xs text-slate-400 flex items-center justify-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" /> 正在加载你的个人笔记与收藏...
        </div>
      ) : (data?.items.length || 0) === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-200 bg-white p-12 text-center space-y-2">
          <Bookmark className="h-8 w-8 text-slate-300 mx-auto" />
          <div className="text-sm font-bold text-slate-700">当前筛选条件下暂无笔记或收藏</div>
          <p className="text-xs text-slate-400">
            在刷题页面点击「✎ 个人笔记」「☆ 收藏」，或让全局 AI 老师帮你总结并保存笔记后，都会自动汇总到这里。
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {data!.items.map((item) => {
            const tMeta = TARGET_TYPE_META[item.targetType];
            const qTypeLabel = item.questionType
              ? QUESTION_TYPE_META[item.questionType as QuestionType]?.label || item.questionType
              : null;
            return (
              <div
                key={`${item.targetType}-${item.targetId}`}
                className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-2xs space-y-3"
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
                  <div className="min-w-0 space-y-1.5 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="rounded-md bg-slate-900 px-2 py-0.5 font-bold text-white">{item.courseName}</span>
                      <span className={`rounded-md px-2 py-0.5 font-semibold ${tMeta.cls}`}>{tMeta.label}</span>
                      {qTypeLabel && (
                        <span className="rounded-md bg-slate-100 px-2 py-0.5 text-slate-600">{qTypeLabel}</span>
                      )}
                      {item.chapterTitle && (
                        <span className="rounded-md bg-slate-50 border border-slate-200 px-2 py-0.5 text-slate-500">
                          {item.chapterTitle}
                        </span>
                      )}
                      {item.kpNames.slice(0, 3).map((kp) => (
                        <span key={kp} className="rounded-md bg-sky-50 px-2 py-0.5 text-sky-700 font-medium">
                          #{kp}
                        </span>
                      ))}
                    </div>
                    <h3 className="text-sm font-bold text-slate-900 leading-snug">{item.title}</h3>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => void handleToggleFav(item)}
                      className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${
                        item.isBookmarked
                          ? 'bg-amber-100 text-amber-800 hover:bg-amber-200/80'
                          : 'border border-slate-200 text-slate-500 hover:bg-slate-50'
                      }`}
                    >
                      {item.isBookmarked ? '★ 已收藏' : '☆ 收藏'}
                    </button>
                    <button
                      onClick={() => {
                        setEditingItem(item);
                        setEditDraft(item.noteMarkdown);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      <Edit3 className="h-3.5 w-3.5" /> 编辑
                    </button>
                    <button
                      onClick={() =>
                        onJumpToTarget({
                          courseId: item.courseId,
                          targetType: item.targetType,
                          targetId: item.targetId,
                          openNotesTab: true,
                        })
                      }
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700"
                    >
                      {item.targetType === 'question' ? '跳转原题' : item.targetType === 'chapter' ? '打开章节' : '查看考点'}
                      <ArrowUpRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {item.noteMarkdown.trim() ? (
                  <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3.5 text-xs text-slate-800">
                    <RichContent content={item.noteMarkdown} />
                  </div>
                ) : (
                  <div className="text-[11px] text-slate-400 italic">已收藏，尚未填写文字笔记（点击「编辑」即可补充）。</div>
                )}

                <div className="text-[10px] text-slate-400 text-right">
                  最近更新：{new Date(item.updatedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Inline Edit Modal */}
      {editingItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-2xl rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-extrabold text-slate-900">编辑个人笔记 · {editingItem.courseName}</h3>
              <button onClick={() => setEditingItem(null)} className="text-slate-400 hover:text-slate-700">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="rounded-xl bg-slate-50 p-3 text-xs text-slate-600 line-clamp-2">{editingItem.title}</div>
            <textarea
              rows={12}
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
              placeholder="支持 Markdown、代码块与 LaTeX 数学公式..."
              className="w-full rounded-xl border border-slate-300 p-3 text-xs text-slate-800 leading-relaxed focus:border-indigo-500 focus:outline-none"
            />
            <div className="flex items-center justify-end gap-2">
              <button
                onClick={() => setEditingItem(null)}
                className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600"
              >
                取消
              </button>
              <button
                disabled={savingEdit}
                onClick={() => void handleSaveEdit()}
                className="rounded-xl bg-indigo-600 px-5 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {savingEdit ? '保存中...' : '保存修改'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
