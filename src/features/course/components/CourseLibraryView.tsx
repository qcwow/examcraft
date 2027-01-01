import React, { useEffect, useState } from 'react';
import {
  Archive,
  BookOpen,
  BookPlus,
  Building2,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  Globe,
  KeyRound,
  Layers,
  Library,
  Loader2,
  Lock,
  Plus,
  RotateCcw,
  Search,
  Send,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { courseApi, type CourseLibraryResponse, type CoursePreviewResponse } from '../api';
import type { AuthUser, Course } from '../../../shared/types';

interface CourseLibraryViewProps {
  currentUser: AuthUser;
  onRefreshShelf: (selectCourseId?: string) => Promise<void> | void;
  onOpenCreateCourse: () => void;
  onOpenCourse: (courseId: string) => void;
  onOpenImport?: (courseId: string) => void;
}

const VIS_BADGE: Record<string, { label: string; cls: string; icon: React.ReactNode }> = {
  public: { label: '公共课程', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', icon: <Globe className="h-3 w-3" /> },
  school: { label: '校级课程', cls: 'bg-sky-50 text-sky-700 border-sky-200', icon: <Building2 className="h-3 w-3" /> },
  invite: { label: '邀请课程', cls: 'bg-amber-50 text-amber-700 border-amber-200', icon: <KeyRound className="h-3 w-3" /> },
  private: { label: '私人课程', cls: 'bg-slate-100 text-slate-700 border-slate-200', icon: <Lock className="h-3 w-3" /> },
};

export const CourseLibraryView: React.FC<CourseLibraryViewProps> = ({
  currentUser,
  onRefreshShelf,
  onOpenCreateCourse,
  onOpenCourse,
  onOpenImport,
}) => {
  const [data, setData] = useState<CourseLibraryResponse | null>(null);
  const [archivedCourses, setArchivedCourses] = useState<Course[]>([]);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<'library' | 'archived'>('library');

  // Filters
  const [q, setQ] = useState('');
  const [school, setSchool] = useState('all');
  const [major, setMajor] = useState('all');
  const [semester, setSemester] = useState('all');
  const [textbook, setTextbook] = useState('all');
  const [category, setCategory] = useState('all');
  const [visibility, setVisibility] = useState('all');
  const [onlyMine, setOnlyMine] = useState(false);

  // Invite modal
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteCode, setInviteCode] = useState('');
  const [joiningInvite, setJoiningInvite] = useState(false);

  // Preview drawer
  const [preview, setPreview] = useState<CoursePreviewResponse | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);

  // Fork modal
  const [forkTarget, setForkTarget] = useState<Course | null>(null);
  const [forkName, setForkName] = useState('');
  const [forkSchool, setForkSchool] = useState(currentUser.school || '');
  const [forkExamDate, setForkExamDate] = useState('');
  const [forking, setForking] = useState(false);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const loadLibrary = async () => {
    setLoading(true);
    try {
      const [lib, shelfAll] = await Promise.all([
        courseApi.searchLibrary({
          q: q.trim(),
          school,
          major,
          semester,
          textbook,
          category,
          visibility,
          onlyMine: onlyMine ? '1' : '',
        }),
        courseApi.listShelfAll(),
      ]);
      setData(lib);
      setArchivedCourses(shelfAll.filter((c) => c.shelfStatus === 'archived'));
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadLibrary();
  }, [school, major, semester, textbook, category, visibility, onlyMine]);

  const handleJoinShelf = async (course: Course) => {
    setBusyId(course.id);
    setBanner(null);
    try {
      await courseApi.joinShelf(course.id);
      setBanner({ type: 'ok', text: `已将《${course.name}》加入你的复习书架（历史学习进度自动保留）` });
      await Promise.all([loadLibrary(), onRefreshShelf(course.id)]);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleRemoveShelf = async (course: Course) => {
    if (!confirm(`确定将《${course.name}》移出你的复习书架？\n\n移出仅隐藏展示，你的历史刷题记录、错题、笔记与掌握率将完整保留，随时可重新加入恢复。`)) {
      return;
    }
    setBusyId(course.id);
    setBanner(null);
    try {
      await courseApi.removeFromShelf(course.id);
      setBanner({ type: 'ok', text: `已将《${course.name}》移出书架，历史学习数据已保留。` });
      await Promise.all([loadLibrary(), onRefreshShelf()]);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleUnarchive = async (course: Course) => {
    setBusyId(course.id);
    try {
      await courseApi.updateShelf(course.id, { shelfStatus: 'active' });
      setBanner({ type: 'ok', text: `已将《${course.name}》从归档恢复至在读复习书架` });
      await Promise.all([loadLibrary(), onRefreshShelf(course.id)]);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleOpenPreview = async (courseId: string) => {
    setLoadingPreview(true);
    try {
      const res = await courseApi.getPreview(courseId);
      setPreview(res);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleForkSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!forkTarget) return;
    setForking(true);
    try {
      const created = await courseApi.forkCourse(forkTarget.id, {
        name: forkName.trim() || `${forkTarget.name}（个人版）`,
        school: forkSchool.trim(),
        examDate: forkExamDate.trim(),
      });
      setForkTarget(null);
      setBanner({ type: 'ok', text: `已复制创建个人课程《${created.name}》并加入书架，可自由上传本校考纲与教材！` });
      await Promise.all([loadLibrary(), onRefreshShelf(created.id)]);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setForking(false);
    }
  };

  const handleRequestPublish = async (course: Course) => {
    setBusyId(course.id);
    setBanner(null);
    try {
      const res = await courseApi.requestPublish(course.id);
      setBanner({ type: 'ok', text: res.message });
      await loadLibrary();
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleJoinInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteCode.trim()) return;
    setJoiningInvite(true);
    setBanner(null);
    try {
      const joined = await courseApi.joinByInvite(inviteCode.trim());
      setInviteCode('');
      setInviteOpen(false);
      setBanner({ type: 'ok', text: `成功通过邀请码加入《${joined.name}》！` });
      await Promise.all([loadLibrary(), onRefreshShelf(joined.id)]);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setJoiningInvite(false);
    }
  };

  const handleDeleteOwnCourse = async (course: Course) => {
    if (!confirm(`确定永久删除课程《${course.name}》？此操作不可撤销。`)) return;
    setBusyId(course.id);
    try {
      await courseApi.delete(course.id);
      setBanner({ type: 'ok', text: `已删除课程《${course.name}》` });
      await Promise.all([loadLibrary(), onRefreshShelf()]);
    } catch (err) {
      setBanner({ type: 'err', text: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const list = viewMode === 'archived' ? archivedCourses : data?.courses || [];
  const facets = data?.facets || { schools: [], majors: [], semesters: [], categories: [], textbooks: [] };

  return (
    <div className="space-y-5">
      {/* Header Banner */}
      <div className="rounded-2xl bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 p-5 text-white shadow-sm">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Library className="h-5 w-5 text-indigo-300" />
              <h1 className="text-lg font-extrabold tracking-tight">课程图书馆 · 多校课程资源广场</h1>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed max-w-2xl">
              不同学校、不同教材与考纲版本的课程可独立共存。加入公共课程直接复用题库与精讲且支持自定义个人考试日期；也可复制为个人课程或创建自己的私人课程。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              onClick={() => setInviteOpen(true)}
              data-testid="library-invite-btn"
              className="inline-flex items-center gap-1.5 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 px-3.5 py-2 text-xs font-semibold text-white transition"
            >
              <KeyRound className="h-3.5 w-3.5" /> 邀请码加课
            </button>
            <button
              onClick={onOpenCreateCourse}
              data-testid="library-create-course-btn"
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 px-4 py-2 text-xs font-semibold text-white shadow-xs transition"
            >
              <BookPlus className="h-3.5 w-3.5" /> 新建我的课程
            </button>
          </div>
        </div>
      </div>

      {banner && (
        <div
          className={`flex items-center justify-between rounded-xl border px-4 py-2.5 text-xs ${
            banner.type === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
              : 'border-rose-200 bg-rose-50 text-rose-700'
          }`}
        >
          <span>{banner.text}</span>
          <button onClick={() => setBanner(null)} className="p-0.5 opacity-60 hover:opacity-100">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Mode tabs + Multi-dimensional Filter Bar */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 bg-slate-100 p-1 rounded-xl">
            <button
              onClick={() => setViewMode('library')}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                viewMode === 'library' ? 'bg-white text-indigo-700 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              全部可发现课程 ({data?.totalAccessible ?? 0})
            </button>
            <button
              onClick={() => setViewMode('archived')}
              className={`inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                viewMode === 'archived' ? 'bg-white text-indigo-700 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Archive className="h-3.5 w-3.5" /> 我的已归档 ({archivedCourses.length})
            </button>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              loadLibrary();
            }}
            className="flex items-center gap-2 flex-1 max-w-md"
          >
            <div className="relative flex-1">
              <Search className="h-3.5 w-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="搜课程名、学校、专业、教材、老师..."
                className="w-full rounded-xl border border-slate-200 pl-8 pr-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <button
              type="submit"
              className="rounded-xl bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
            >
              搜索
            </button>
          </form>
        </div>

        {viewMode === 'library' && (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-2 pt-1 border-t border-slate-100">
            <select value={school} onChange={(e) => setSchool(e.target.value)} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700">
              <option value="all">全部学校</option>
              {facets.schools.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <select value={major} onChange={(e) => setMajor(e.target.value)} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700">
              <option value="all">全部专业</option>
              {facets.majors.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
            <select value={semester} onChange={(e) => setSemester(e.target.value)} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700">
              <option value="all">全部学期</option>
              {facets.semesters.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <select value={textbook} onChange={(e) => setTextbook(e.target.value)} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700">
              <option value="all">全部教材版本</option>
              {facets.textbooks.map((t) => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
            <select value={category} onChange={(e) => setCategory(e.target.value)} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700">
              <option value="all">全部课程分类</option>
              {facets.categories.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
            <select value={visibility} onChange={(e) => setVisibility(e.target.value)} className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700">
              <option value="all">全部可见范围</option>
              <option value="public">公共课程</option>
              <option value="school">校级课程</option>
              <option value="invite">邀请课程</option>
              <option value="private">私人课程</option>
            </select>
            <label className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700 cursor-pointer select-none">
              <input type="checkbox" checked={onlyMine} onChange={(e) => setOnlyMine(e.target.checked)} className="rounded text-indigo-600" />
              只看我创建的
            </label>
          </div>
        )}
      </div>

      {/* Course Cards */}
      {loading ? (
        <div className="flex items-center justify-center py-16 text-sm text-slate-400">
          <Loader2 className="h-5 w-5 animate-spin mr-2" /> 正在加载课程图书馆...
        </div>
      ) : list.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-12 text-center space-y-3">
          <Library className="h-10 w-10 text-slate-300 mx-auto" />
          <div className="text-sm font-semibold text-slate-700">
            {viewMode === 'archived' ? '暂无已归档课程' : '未找到匹配的课程资源包'}
          </div>
          <p className="text-xs text-slate-400">你可以调整筛选条件、使用邀请码加入同学课程，或创建属于你自己的课程。</p>
          <button
            onClick={onOpenCreateCourse}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
          >
            <Plus className="h-3.5 w-3.5" /> 创建我的课程
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {list.map((course) => {
            const visMeta = VIS_BADGE[course.visibility || 'public'] || VIS_BADGE.public;
            const isBusy = busyId === course.id;
            const isCreator = course.creatorUserId === currentUser.id;
            return (
              <div
                key={course.id}
                data-testid={`library-course-card-${course.id}`}
                className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-4 shadow-xs hover:border-indigo-300 transition"
              >
                <div className="space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <h3 className="text-base font-bold text-slate-900 truncate">{course.name}</h3>
                        {course.inShelf && (
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
                            <Check className="h-2.5 w-2.5" /> 已在书架
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                        <span className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${visMeta.cls}`}>
                          {visMeta.icon} {visMeta.label}
                        </span>
                        {course.school && <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">{course.school}</span>}
                        {course.major && <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">{course.major}</span>}
                        {course.semester && <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">{course.semester}</span>}
                        {course.publishStatus === 'pending_review' && (
                          <span className="rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">发布待审</span>
                        )}
                        {course.publishStatus === 'rejected' && (
                          <span className="rounded-md bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">发布未通过</span>
                        )}
                      </div>
                    </div>
                  </div>

                  {(course.textbookName || course.instructor) && (
                    <div className="text-[11px] text-slate-600 flex flex-wrap gap-x-3 gap-y-1">
                      {course.textbookName && (
                        <span>
                          教材：{course.textbookName}
                          {course.textbookEdition ? `（${course.textbookEdition}）` : ''}
                        </span>
                      )}
                      {course.instructor && <span>教师：{course.instructor}</span>}
                    </div>
                  )}

                  {course.description && (
                    <p className="text-xs text-slate-500 line-clamp-2 leading-relaxed">{course.description}</p>
                  )}

                  {course.inviteCode && (
                    <div className="flex items-center justify-between rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1 text-[11px] text-amber-800">
                      <span>邀请码：<strong className="font-mono">{course.inviteCode}</strong></span>
                      <button
                        onClick={() => navigator.clipboard?.writeText(course.inviteCode || '')}
                        className="text-[10px] underline hover:text-amber-950"
                      >
                        复制
                      </button>
                    </div>
                  )}

                  {/* Resource stats vs personal progress (strictly separated) */}
                  <div className="rounded-xl bg-slate-50 border border-slate-100 p-2.5 space-y-2">
                    <div className="flex items-center justify-between text-[10px] font-semibold text-slate-500">
                      <span>课程资源库</span>
                      <span>
                        {course.stats.chapterCount} 章 · {course.stats.kpCount} 考点 · {course.stats.memberCount ?? 0} 人在读
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-1.5 text-center">
                      <div className="rounded-lg bg-white px-1.5 py-1 border border-slate-100">
                        <div className="text-xs font-bold text-indigo-700">{course.stats.publicQuestionCount ?? course.stats.questionCount}</div>
                        <div className="text-[10px] text-slate-400">公共题库</div>
                      </div>
                      <div className="rounded-lg bg-white px-1.5 py-1 border border-slate-100">
                        <div className="text-xs font-bold text-amber-700">{course.stats.pastExamQuestionCount ?? 0}</div>
                        <div className="text-[10px] text-slate-400">历年真题</div>
                      </div>
                      <div className="rounded-lg bg-white px-1.5 py-1 border border-slate-100">
                        <div className="text-xs font-bold text-violet-700">{course.stats.aiQuestionCount ?? 0}</div>
                        <div className="text-[10px] text-slate-400">AI 生成题</div>
                      </div>
                      <div className="rounded-lg bg-white px-1.5 py-1 border border-slate-100">
                        <div className="text-xs font-bold text-emerald-700">{course.stats.humanVerifiedQuestionCount ?? 0}</div>
                        <div className="text-[10px] text-slate-400">人工核验</div>
                      </div>
                      <div className="rounded-lg bg-white px-1.5 py-1 border border-slate-100">
                        <div className="text-xs font-bold text-slate-600">{course.stats.unverifiedQuestionCount ?? 0}</div>
                        <div className="text-[10px] text-slate-400">待核验</div>
                      </div>
                      <div className="rounded-lg bg-white px-1.5 py-1 border border-slate-100">
                        <div className="text-xs font-bold text-sky-700">{course.stats.templateCount ?? 0}</div>
                        <div className="text-[10px] text-slate-400">可用试卷</div>
                      </div>
                    </div>

                    {/* Personal progress bar strictly isolated per user */}
                    <div className="pt-1.5 border-t border-slate-200/70 space-y-1">
                      <div className="flex items-center justify-between text-[10px]">
                        <span className="font-semibold text-slate-600">我的刷题进度</span>
                        <span className="text-slate-600">
                          个人已练 <strong className="text-emerald-700">{course.stats.personalPracticedCount ?? 0}</strong> · 未练{' '}
                          <strong className="text-slate-800">{course.stats.personalUnpracticedCount ?? course.stats.questionCount}</strong>
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-emerald-500 transition-all"
                          style={{
                            width: `${Math.min(
                              100,
                              Math.round(
                                ((course.stats.personalPracticedCount ?? 0) /
                                  Math.max(1, (course.stats.personalPracticedCount ?? 0) + (course.stats.personalUnpracticedCount ?? 0))) *
                                  100
                              )
                            )}%`,
                          }}
                        />
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between text-[10px] text-slate-400">
                    <span className="inline-flex items-center gap-1"><Users className="h-3 w-3" /> {course.creatorName || '平台教研组'}</span>
                    <span>更新：{course.updatedAt.slice(0, 10)}</span>
                  </div>
                </div>

                {/* Action buttons */}
                <div className="mt-3 pt-3 border-t border-slate-100 flex flex-wrap items-center gap-1.5">
                  {viewMode === 'archived' ? (
                    <button
                      disabled={isBusy}
                      onClick={() => handleUnarchive(course)}
                      className="flex-1 inline-flex items-center justify-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      <RotateCcw className="h-3.5 w-3.5" /> 恢复到书架
                    </button>
                  ) : course.inShelf ? (
                    <>
                      <button
                        onClick={() => onOpenCourse(course.id)}
                        className="flex-1 inline-flex items-center justify-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                      >
                        <BookOpen className="h-3.5 w-3.5" /> 进入复习
                      </button>
                      <button
                        disabled={isBusy}
                        onClick={() => handleRemoveShelf(course)}
                        className="rounded-xl border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:border-rose-300 hover:text-rose-600 disabled:opacity-50"
                        title="移出我的书架（保留所有历史学习进度）"
                      >
                        移出书架
                      </button>
                    </>
                  ) : (
                    <button
                      disabled={isBusy}
                      onClick={() => handleJoinShelf(course)}
                      data-testid={`join-shelf-btn-${course.id}`}
                      className="flex-1 inline-flex items-center justify-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {isBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                      加入我的书架
                    </button>
                  )}

                  <button
                    onClick={() => handleOpenPreview(course.id)}
                    className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                    title="预览课程目录与考点"
                  >
                    <Eye className="h-3.5 w-3.5" /> 预览
                  </button>

                  <button
                    onClick={() => {
                      setForkTarget(course);
                      setForkName(`${course.name}（${currentUser.school || '个人版'}）`);
                      setForkSchool(currentUser.school || course.school || '');
                      setForkExamDate(course.examDate || '');
                    }}
                    className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                    title="复制为独立个人课程，自由上传本校教材与考纲"
                  >
                    <Copy className="h-3.5 w-3.5" /> 复制
                  </button>

                  {isCreator && course.visibility !== 'public' && course.publishStatus !== 'pending_review' && (
                    <button
                      disabled={isBusy}
                      onClick={() => handleRequestPublish(course)}
                      className="inline-flex items-center gap-1 rounded-xl border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                      title="申请发布至课程图书馆供其他同学共享"
                    >
                      <Send className="h-3 w-3" /> 申请共享
                    </button>
                  )}

                  {course.canManage && (isCreator || currentUser.role === 'admin') && course.visibility === 'private' && (
                    <button
                      disabled={isBusy}
                      onClick={() => handleDeleteOwnCourse(course)}
                      className="rounded-xl border border-slate-200 p-1.5 text-slate-400 hover:border-rose-300 hover:text-rose-600"
                      title="删除个人课程"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Invite Code Modal */}
      {inviteOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                <KeyRound className="h-4 w-4 text-amber-600" /> 输入课程邀请码加入
              </h3>
              <button onClick={() => setInviteOpen(false)} className="rounded-lg p-1 text-slate-400 hover:bg-slate-100">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleJoinInvite} className="space-y-3">
              <input
                type="text"
                required
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value.toUpperCase())}
                placeholder="输入 8 位课程邀请码，如 A1B2C3D4"
                className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm font-mono uppercase tracking-wider focus:border-indigo-500 focus:outline-none"
              />
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setInviteOpen(false)} className="rounded-xl px-3.5 py-1.5 text-xs text-slate-600 hover:bg-slate-100">
                  取消
                </button>
                <button
                  type="submit"
                  disabled={joiningInvite}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {joiningInvite && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  验证并加入书架
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Fork Course Modal */}
      {forkTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                <Copy className="h-4 w-4 text-indigo-600" /> 复制《{forkTarget.name}》为个人课程
              </h3>
              <button onClick={() => setForkTarget(null)} className="rounded-lg p-1 text-slate-400 hover:bg-slate-100">
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs text-slate-500">
              将复制原课程的章节目录、知识点体系、考纲蓝图和公共题库到你的私人课程中，互不影响，你可以自由上传本校教材与重点。
            </p>
            <form onSubmit={handleForkSubmit} className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">新课程名称</label>
                <input
                  type="text"
                  required
                  value={forkName}
                  onChange={(e) => setForkName(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">我的学校</label>
                  <input
                    type="text"
                    value={forkSchool}
                    onChange={(e) => setForkSchool(e.target.value)}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">我的考试日期</label>
                  <input
                    type="date"
                    value={forkExamDate}
                    onChange={(e) => setForkExamDate(e.target.value)}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button type="button" onClick={() => setForkTarget(null)} className="rounded-xl px-3.5 py-1.5 text-xs text-slate-600 hover:bg-slate-100">
                  取消
                </button>
                <button
                  type="submit"
                  disabled={forking}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {forking && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  确认复制并加入书架
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Course Preview Modal */}
      {(preview || loadingPreview) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-2xl max-h-[85vh] flex flex-col rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
              <div className="min-w-0">
                <h3 className="text-base font-bold text-slate-900 truncate">
                  {preview ? `课程详情与目录预览 · ${preview.course.name}` : '正在加载预览...'}
                </h3>
                {preview && (
                  <p className="text-[11px] text-slate-500">
                    {[preview.course.school, preview.course.major, preview.course.semester, preview.course.textbookName].filter(Boolean).join(' · ') || '公共复习资源包'}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {preview && onOpenImport && (
                  <button
                    onClick={() => {
                      const cid = preview.course.id;
                      setPreview(null);
                      onOpenImport(cid);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-bold text-white hover:bg-emerald-700"
                  >
                    <Plus className="h-3.5 w-3.5" /> 贡献题目
                  </button>
                )}
                <button onClick={() => setPreview(null)} className="rounded-lg p-1 text-slate-400 hover:bg-slate-100">
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            {loadingPreview || !preview ? (
              <div className="p-10 flex items-center justify-center text-sm text-slate-400">
                <Loader2 className="h-5 w-5 animate-spin mr-2" /> 加载课程目录与考点...
              </div>
            ) : (
              <div className="flex-1 overflow-y-auto p-5 space-y-4">
                {preview.course.examScopeSummary && (
                  <div className="rounded-xl bg-indigo-50 border border-indigo-100 p-3 text-xs text-indigo-900">
                    <strong>考试范围：</strong>
                    {preview.course.examScopeSummary}
                  </div>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
                  <div className="rounded-xl bg-slate-50 border border-slate-200/70 p-2">
                    <div className="text-sm font-bold text-indigo-700">{preview.course.stats.publicQuestionCount ?? preview.course.stats.questionCount}</div>
                    <div className="text-[10px] text-slate-500">公共题库总量</div>
                  </div>
                  <div className="rounded-xl bg-slate-50 border border-slate-200/70 p-2">
                    <div className="text-sm font-bold text-amber-700">{preview.course.stats.pastExamQuestionCount ?? 0}</div>
                    <div className="text-[10px] text-slate-500">历年真题</div>
                  </div>
                  <div className="rounded-xl bg-slate-50 border border-slate-200/70 p-2">
                    <div className="text-sm font-bold text-violet-700">{preview.course.stats.aiQuestionCount ?? 0}</div>
                    <div className="text-[10px] text-slate-500">AI 生成题</div>
                  </div>
                  <div className="rounded-xl bg-slate-50 border border-slate-200/70 p-2">
                    <div className="text-sm font-bold text-sky-700">{preview.course.stats.templateCount ?? 0}</div>
                    <div className="text-[10px] text-slate-500">可用模拟试卷</div>
                  </div>
                  <div className="rounded-xl bg-emerald-50/70 border border-emerald-200/70 p-2">
                    <div className="text-sm font-bold text-emerald-700">{preview.course.stats.humanVerifiedQuestionCount ?? 0}</div>
                    <div className="text-[10px] text-emerald-800/80">人工已核验</div>
                  </div>
                  <div className="rounded-xl bg-slate-50 border border-slate-200/70 p-2">
                    <div className="text-sm font-bold text-slate-700">{preview.course.stats.unverifiedQuestionCount ?? 0}</div>
                    <div className="text-[10px] text-slate-500">待核验题量</div>
                  </div>
                  <div className="rounded-xl bg-indigo-50/60 border border-indigo-200/70 p-2">
                    <div className="text-sm font-bold text-indigo-700">{preview.course.stats.personalPracticedCount ?? 0}</div>
                    <div className="text-[10px] text-indigo-700">个人已练题量</div>
                  </div>
                  <div className="rounded-xl bg-slate-50 border border-slate-200/70 p-2">
                    <div className="text-sm font-bold text-slate-800">{preview.course.stats.personalUnpracticedCount ?? preview.course.stats.questionCount}</div>
                    <div className="text-[10px] text-slate-500">个人未练题量</div>
                  </div>
                </div>

                <div>
                  <h4 className="text-xs font-bold text-slate-700 mb-2 flex items-center gap-1.5">
                    <BookOpen className="h-3.5 w-3.5 text-indigo-600" /> 章节目录 ({preview.chapters.length})
                  </h4>
                  {preview.chapters.length === 0 ? (
                    <div className="text-xs text-slate-400">暂无章节目录</div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-44 overflow-y-auto">
                      {preview.chapters.map((ch) => (
                        <div key={ch.id} className="flex items-center justify-between rounded-lg border border-slate-100 bg-slate-50 px-2.5 py-1.5 text-xs">
                          <span className="truncate text-slate-700">{ch.title}</span>
                          {ch.hasGuide && (
                            <span className="shrink-0 ml-1.5 inline-flex items-center gap-0.5 text-[10px] text-emerald-600 font-medium">
                              <CheckCircle2 className="h-3 w-3" /> 精讲
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <h4 className="text-xs font-bold text-slate-700 mb-2 flex items-center gap-1.5">
                    <Layers className="h-3.5 w-3.5 text-violet-600" /> 核心知识点 ({preview.knowledgePoints.length})
                  </h4>
                  <div className="flex flex-wrap gap-1.5">
                    {preview.knowledgePoints.slice(0, 30).map((kp) => (
                      <span
                        key={kp.id}
                        className={`rounded-lg px-2 py-0.5 text-[11px] border ${
                          kp.importance === 'high'
                            ? 'bg-rose-50 text-rose-700 border-rose-200 font-medium'
                            : 'bg-slate-50 text-slate-600 border-slate-200'
                        }`}
                      >
                        {kp.name}
                      </span>
                    ))}
                    {preview.knowledgePoints.length === 0 && <span className="text-xs text-slate-400">暂无知识点</span>}
                  </div>
                </div>

                <div>
                  <h4 className="text-xs font-bold text-slate-700 mb-2">试卷蓝图（总分 {preview.course.examBlueprint.sections.reduce((s, x) => s + x.count * x.scorePerQuestion, 0)} 分）</h4>
                  <div className="flex flex-wrap gap-2">
                    {preview.course.examBlueprint.sections.map((sec, idx) => (
                      <span key={idx} className="rounded-lg bg-slate-100 px-2.5 py-1 text-xs text-slate-700">
                        {sec.label}：{sec.count}题 × {sec.scorePerQuestion}分
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            )}
            {preview && (
              <div className="border-t border-slate-100 px-5 py-3 flex justify-end gap-2 bg-slate-50">
                <button onClick={() => setPreview(null)} className="rounded-xl px-4 py-1.5 text-xs text-slate-600 hover:bg-slate-200">
                  关闭
                </button>
                {preview.course.inShelf ? (
                  <button
                    onClick={() => {
                      const cid = preview.course.id;
                      setPreview(null);
                      onOpenCourse(cid);
                    }}
                    className="rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                  >
                    进入复习
                  </button>
                ) : (
                  <button
                    onClick={async () => {
                      const c = preview.course;
                      setPreview(null);
                      await handleJoinShelf(c);
                    }}
                    className="rounded-xl bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
                  >
                    加入我的书架
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
