import React, { Suspense, lazy, useEffect, useState } from 'react';
import {
  LayoutDashboard,
  FolderUp,
  BookOpen,
  Target,
  ClipboardList,
  AlertTriangle,
  Settings,
  Plus,
  Sparkles,
  GraduationCap,
  Trash2,
  Loader2,
  Lock,
  LogOut,
  Layers,
  Brain,
  Flame,
  Compass,
  Sun,
  Moon,
  Eye,
  Menu,
  X,
  Users,
  KeyRound,
  Shield,
  Coins,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import { api, resetAuthSessionEpoch, setAuthExpiredListener, StaleSessionError } from './lib/api';
import {
  broadcastAuthUser,
  clearLegacyUnscopedKeys,
  getBroadcastAuthUserKey,
  getUserStorageItem,
  setUserStorageItem,
} from './lib/userStorage';
import type { AISettings, AuthUser, Course } from './types';
import { SettingsModal } from './components/SettingsModal';
import { CourseModal } from './components/CourseModal';
import { AdminUsersModal } from './components/AdminUsersModal';
import { CommandCenterView } from './components/CommandCenterView';

const MaterialsView = lazy(() => import('./components/MaterialsView').then((m) => ({ default: m.MaterialsView })));
const TextbookView = lazy(() => import('./components/TextbookView').then((m) => ({ default: m.TextbookView })));
const DrillView = lazy(() => import('./components/DrillView').then((m) => ({ default: m.DrillView })));
const MockExamView = lazy(() => import('./components/MockExamView').then((m) => ({ default: m.MockExamView })));
const MistakesView = lazy(() => import('./components/MistakesView').then((m) => ({ default: m.MistakesView })));
const KnowledgeMapView = lazy(() => import('./components/KnowledgeMapView').then((m) => ({ default: m.KnowledgeMapView })));
const SpecialtyView = lazy(() => import('./components/SpecialtyView').then((m) => ({ default: m.SpecialtyView })));
const MemorizeView = lazy(() => import('./components/MemorizeView').then((m) => ({ default: m.MemorizeView })));
const SprintView = lazy(() => import('./components/SprintView').then((m) => ({ default: m.SprintView })));
const AiUsageView = lazy(() => import('./components/AiUsageView').then((m) => ({ default: m.AiUsageView })));

type NavTab =
  | 'command'
  | 'specialty'
  | 'kpmap'
  | 'drill'
  | 'mock'
  | 'memorize'
  | 'mistakes'
  | 'sprint'
  | 'textbook'
  | 'materials'
  | 'ai_usage';

type ThemeMode = 'light' | 'eyecare' | 'dark';

type NavGroup = 'learn' | 'practice' | 'sprint' | 'manage';

const NAV_GROUPS: Array<{ id: NavGroup; label: string }> = [
  { id: 'learn', label: '学习' },
  { id: 'practice', label: '练习' },
  { id: 'sprint', label: '冲刺' },
  { id: 'manage', label: '管理' },
];

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  group: NavGroup;
  icon: React.FC<{ className?: string }>;
  requiresCourse?: boolean;
}> = [
  { id: 'command', label: '期末作战中心', group: 'learn', icon: LayoutDashboard, requiresCourse: false },
  { id: 'textbook', label: '课本全面精讲', group: 'learn', icon: BookOpen, requiresCourse: true },
  { id: 'kpmap', label: '考点地图与体检', group: 'learn', icon: Layers, requiresCourse: true },
  { id: 'drill', label: '专项题型刷题', group: 'practice', icon: Target, requiresCourse: true },
  { id: 'specialty', label: '四科提分专项', group: 'practice', icon: Compass, requiresCourse: true },
  { id: 'mock', label: '整套模拟考试', group: 'practice', icon: ClipboardList, requiresCourse: true },
  { id: 'memorize', label: '背诵与记忆中心', group: 'sprint', icon: Brain, requiresCourse: true },
  { id: 'mistakes', label: '错题与间隔复测', group: 'sprint', icon: AlertTriangle, requiresCourse: true },
  { id: 'sprint', label: '考前冲刺中心', group: 'sprint', icon: Flame, requiresCourse: true },
  { id: 'materials', label: '资料与题型蓝图', group: 'manage', icon: FolderUp, requiresCourse: true },
  { id: 'ai_usage', label: 'AI 用量与费用', group: 'manage', icon: Coins, requiresCourse: false },
];

interface SidebarLiveMeta {
  todayTokens: number;
  todayCost: number;
  courseBadges: Record<string, { daysLeft: number | null; dueRetestMistakes: number; activeMistakes: number; profileKey: string }>;
}

const COURSE_DOT_COLORS: Record<string, string> = {
  xi_thought: 'bg-rose-500',
  xishixiang: 'bg-rose-500',
  network: 'bg-sky-500',
  uml: 'bg-violet-500',
  stl: 'bg-emerald-500',
};

export default function App() {
  const [courses, setCourses] = useState<Course[]>([]);
  const [activeCourseId, setActiveCourseId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>('command');
  const [theme, setTheme] = useState<ThemeMode>(() => (localStorage.getItem('ec_theme') as ThemeMode) || 'light');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => localStorage.getItem('ec_sidebar_collapsed') === '1');
  const [sidebarMeta, setSidebarMeta] = useState<SidebarLiveMeta>({ todayTokens: 0, todayCost: 0, courseBadges: {} });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [aiSettings, setAiSettings] = useState<AISettings | null>(null);
  const [bootstrapping, setBootstrapping] = useState(false);

  // Multi-user auth state
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const [usernameInput, setUsernameInput] = useState('');
  const [pwdInput, setPwdInput] = useState('');
  const [pwdError, setPwdError] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);

  // Modals
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [courseModalOpen, setCourseModalOpen] = useState(false);
  const [usersModalOpen, setUsersModalOpen] = useState(false);
  const [changePwdOpen, setChangePwdOpen] = useState(false);
  const [oldPwd, setOldPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [changePwdMsg, setChangePwdMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [loadingDemo, setLoadingDemo] = useState(false);

  // Cross-view deep links
  const [drillChapterId, setDrillChapterId] = useState<string | null>(null);
  const [drillKpId, setDrillKpId] = useState<string | null>(null);
  const [textbookChapterId, setTextbookChapterId] = useState<string | null>(null);
  const [specialtyId, setSpecialtyId] = useState<string | null>(null);
  const [memorizeMode, setMemorizeMode] = useState<string | undefined>(undefined);
  const [openExamId, setOpenExamId] = useState<string | null>(null);

  const isAdmin = currentUser?.role === 'admin';

  const clearPersonalUiState = () => {
    setCourses([]);
    setActiveCourseId(null);
    setActiveTab('command');
    setSidebarMeta({ todayTokens: 0, todayCost: 0, courseBadges: {} });
    setAiSettings(null);
    setOpenExamId(null);
    setDrillChapterId(null);
    setDrillKpId(null);
    setTextbookChapterId(null);
    setSpecialtyId(null);
    setMemorizeMode(undefined);
    setSettingsOpen(false);
    setCourseModalOpen(false);
    setUsersModalOpen(false);
    setChangePwdOpen(false);
    setMobileMenuOpen(false);
  };

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('ec_theme', theme);
  }, [theme]);

  useEffect(() => {
    if (currentUser?.id) {
      setUserStorageItem(currentUser.id, 'tab', activeTab);
    }
  }, [activeTab, currentUser?.id]);

  useEffect(() => {
    if (currentUser?.id && activeCourseId) {
      setUserStorageItem(currentUser.id, 'courseId', activeCourseId);
    }
  }, [activeCourseId, currentUser?.id]);

  useEffect(() => {
    localStorage.setItem('ec_sidebar_collapsed', sidebarCollapsed ? '1' : '0');
  }, [sidebarCollapsed]);

  const loadSidebarMeta = () => {
    api
      .get<{
        studySummary?: { todayTokens?: number; todayCost?: number };
        courses?: Array<{ courseId: string; daysLeft: number | null; dueRetestMistakes: number; activeMistakes: number; profileKey: string }>;
      }>('/api/hub/command-center')
      .then((res) => {
        const courseBadges: SidebarLiveMeta['courseBadges'] = {};
        for (const c of res.courses || []) {
          courseBadges[c.courseId] = {
            daysLeft: c.daysLeft,
            dueRetestMistakes: c.dueRetestMistakes,
            activeMistakes: c.activeMistakes,
            profileKey: c.profileKey,
          };
        }
        setSidebarMeta({
          todayTokens: Number(res.studySummary?.todayTokens || 0),
          todayCost: Number(res.studySummary?.todayCost || 0),
          courseBadges,
        });
      })
      .catch(() => {});
  };

  const loadCourses = async (selectId?: string, forUserId?: string) => {
    const list = await api.get<Course[]>('/api/courses');
    setCourses(list);
    loadSidebarMeta();
    const uidKey = forUserId || currentUser?.id;
    const savedCourseId = getUserStorageItem(uidKey, 'courseId');
    if (selectId && list.some((c) => c.id === selectId)) {
      setActiveCourseId(selectId);
    } else {
      setActiveCourseId((prev) => {
        if (prev && list.some((c) => c.id === prev)) return prev;
        if (savedCourseId && list.some((c) => c.id === savedCourseId)) return savedCourseId;
        return list[0]?.id || null;
      });
    }
  };

  const bootstrapData = async (user: AuthUser) => {
    setBootstrapping(true);
    const savedTab = getUserStorageItem(user.id, 'tab') as NavTab | null;
    setActiveTab(savedTab && NAV_ITEMS.some((n) => n.id === savedTab) ? savedTab : 'command');
    try {
      const [settingsRes] = await Promise.all([
        api.get<AISettings>('/api/settings').catch(() => null),
        loadCourses(undefined, user.id),
      ]);
      if (settingsRes) setAiSettings(settingsRes);
    } catch (err) {
      if (!(err instanceof StaleSessionError)) {
        // ignore transient bootstrap errors
      }
    } finally {
      setBootstrapping(false);
    }
  };

  const syncAuthStatus = async () => {
    try {
      const res = await api.get<{ authEnabled: boolean; authenticated: boolean; user: AuthUser | null }>('/api/auth/status');
      clearLegacyUnscopedKeys();
      if (res.authenticated && res.user) {
        setAuthenticated(true);
        setCurrentUser(res.user);
        broadcastAuthUser(res.user.id);
        setAuthChecked(true);
        await bootstrapData(res.user);
      } else {
        resetAuthSessionEpoch();
        clearPersonalUiState();
        setAuthenticated(false);
        setCurrentUser(null);
        broadcastAuthUser(null);
        setAuthChecked(true);
      }
    } catch {
      setAuthChecked(true);
    }
  };

  useEffect(() => {
    void syncAuthStatus();
  }, []);

  // Auto-handle 401 session expiry & cross-tab account switch / logout!
  useEffect(() => {
    setAuthExpiredListener(() => {
      resetAuthSessionEpoch();
      clearPersonalUiState();
      setAuthenticated(false);
      setCurrentUser(null);
      broadcastAuthUser(null);
    });

    const onStorage = (e: StorageEvent) => {
      if (e.key !== getBroadcastAuthUserKey()) return;
      const incomingUserId = e.newValue;
      if (incomingUserId !== (currentUser?.id || null)) {
        resetAuthSessionEpoch();
        clearPersonalUiState();
        setAuthChecked(false);
        void syncAuthStatus();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      setAuthExpiredListener(null);
      window.removeEventListener('storage', onStorage);
    };
  }, [currentUser?.id]);

  // Per-user active study time heartbeat every 60 seconds when tab is visible
  useEffect(() => {
    if (!authenticated || !currentUser?.id || !activeCourseId) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        api.post('/api/hub/study-time/ping', { courseId: activeCourseId, seconds: 60 }).catch(() => {});
      }
    }, 60000);
    return () => clearInterval(timer);
  }, [authenticated, currentUser?.id, activeCourseId]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoggingIn(true);
    setPwdError('');
    try {
      // Abort any leftover requests and clear all previous user state BEFORE switching user
      resetAuthSessionEpoch();
      clearPersonalUiState();
      clearLegacyUnscopedKeys();

      const res = await api.post<{ ok: boolean; user: AuthUser }>('/api/auth/login', {
        username: usernameInput.trim(),
        password: pwdInput,
      });
      setCurrentUser(res.user);
      setAuthenticated(true);
      setPwdInput('');
      broadcastAuthUser(res.user.id);
      await bootstrapData(res.user);
    } catch (err) {
      setPwdError((err as Error).message);
    } finally {
      setLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    resetAuthSessionEpoch();
    try {
      await api.post('/api/auth/logout');
    } catch {
      // ignore network error on logout
    }
    clearPersonalUiState();
    clearLegacyUnscopedKeys();
    broadcastAuthUser(null);
    setAuthenticated(false);
    setCurrentUser(null);
    setUsernameInput('');
    setPwdInput('');
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setChangePwdMsg(null);
    try {
      await api.post('/api/auth/change-password', { oldPassword: oldPwd, newPassword: newPwd });
      setChangePwdMsg({ type: 'ok', text: '密码修改成功！' });
      setOldPwd('');
      setNewPwd('');
    } catch (err) {
      setChangePwdMsg({ type: 'err', text: (err as Error).message });
    }
  };

  const activeCourse = courses.find((c) => c.id === activeCourseId) || null;

  const handleJump = (courseId: string, tab: string, params?: Record<string, unknown>) => {
    setActiveCourseId(courseId);
    if (params?.kpId && typeof params.kpId === 'string') setDrillKpId(params.kpId);
    else if (tab !== 'drill') setDrillKpId(null);

    if (params?.chapterId && typeof params.chapterId === 'string') {
      if (tab === 'textbook') setTextbookChapterId(params.chapterId);
      else setDrillChapterId(params.chapterId);
    }
    if (params?.examId && typeof params.examId === 'string') {
      setOpenExamId(params.examId);
    }
    if (params?.specialtyId && typeof params.specialtyId === 'string') setSpecialtyId(params.specialtyId);
    if (params?.mode && typeof params.mode === 'string') setMemorizeMode(params.mode);

    setActiveTab(tab as NavTab);
    setMobileMenuOpen(false);
  };

  const handleLoadDemo = async () => {
    setLoadingDemo(true);
    try {
      const demo = await api.post<Course>('/api/courses/demo');
      await loadCourses(demo.id);
      setActiveTab('command');
    } finally {
      setLoadingDemo(false);
    }
  };

  const handleDeleteCourse = async (id: string) => {
    if (!confirm('确定删除该科目及其所有资料、题库、精讲与模拟卷记录吗？')) return;
    await api.delete(`/api/courses/${id}`);
    await loadCourses();
  };

  const cycleTheme = () => {
    setTheme((prev) => (prev === 'light' ? 'eyecare' : prev === 'eyecare' ? 'dark' : 'light'));
  };

  const isAiReady = Boolean(
    aiSettings?.modelName &&
      (aiSettings?.hasApiKey || /localhost|127\.0\.0\.1/.test(aiSettings?.apiBaseUrl || ''))
  );
  const hasExternalTiku = Boolean(aiSettings?.externalTikuUrl);

  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-slate-400 text-sm">
        <Loader2 className="h-5 w-5 animate-spin mr-2" /> 正在连接期末突击舱...
      </div>
    );
  }

  if (!authenticated || !currentUser) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 p-4">
        <div className="w-full max-w-sm rounded-3xl border border-slate-200 bg-white p-8 shadow-lg space-y-6">
          <div className="text-center space-y-2">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-600 text-white shadow-md">
              <Lock className="h-7 w-7" />
            </div>
            <h1 className="text-xl font-extrabold text-slate-900">期末突击舱 · 多人独立学习</h1>
            <p className="text-xs text-slate-500 leading-relaxed">
              共享课程资料、精讲与公共题库；你的刷题、错题、掌握率、模拟卷与背诵进度完全独立并支持跨设备同步。
            </p>
          </div>
          <form onSubmit={handleLogin} className="space-y-3.5">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">用户名</label>
              <input
                type="text"
                required
                autoFocus
                value={usernameInput}
                onChange={(e) => setUsernameInput(e.target.value)}
                placeholder="请输入个人用户名（如 admin）"
                className="w-full rounded-xl border border-slate-300 px-4 py-2.5 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">密码</label>
              <input
                type="password"
                required
                value={pwdInput}
                onChange={(e) => setPwdInput(e.target.value)}
                placeholder="请输入登录密码"
                className="w-full rounded-xl border border-slate-300 px-4 py-2.5 text-sm focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-100"
              />
            </div>
            {pwdError && <div className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-600">{pwdError}</div>}
            <button
              type="submit"
              disabled={loggingIn}
              className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 py-3 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {loggingIn && <Loader2 className="h-4 w-4 animate-spin" />}
              登录进入个人复习舱
            </button>
          </form>
          <div className="text-center text-[11px] text-slate-400">
            本系统不开放公开注册，如需账号或忘记密码请联系管理员创建/重置。
          </div>
        </div>
      </div>
    );
  }

  const activeCourseBadge = activeCourseId ? sidebarMeta.courseBadges[activeCourseId] : undefined;

  const renderSidebarContent = (collapsed: boolean) => (
    <div className="flex flex-col justify-between h-full">
      <div className="flex flex-col min-h-0 flex-1">
        {/* Brand + Collapse + Theme */}
        <div className={`flex items-center ${collapsed ? 'justify-center px-2' : 'justify-between px-3.5'} py-3 border-b border-slate-100`}>
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-indigo-600 to-indigo-700 text-white shadow-xs">
              <GraduationCap className="h-5 w-5" />
            </div>
            {!collapsed && (
              <div className="min-w-0">
                <div className="text-sm font-extrabold tracking-tight text-slate-900 truncate">期末突击舱</div>
                <div className="text-[10px] text-slate-400">ExamCraft 学习工作台</div>
              </div>
            )}
          </div>
          {!collapsed && (
            <div className="flex items-center gap-1 shrink-0">
              <button
                onClick={cycleTheme}
                className="rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-100"
                title={`切换阅读模式（当前：${theme === 'light' ? '明亮' : theme === 'eyecare' ? '护眼暖色' : '深色'}）`}
              >
                {theme === 'light' ? <Sun className="h-3.5 w-3.5" /> : theme === 'eyecare' ? <Eye className="h-3.5 w-3.5 text-amber-600" /> : <Moon className="h-3.5 w-3.5 text-indigo-400" />}
              </button>
              <button
                onClick={() => setSidebarCollapsed(true)}
                className="hidden lg:inline-flex rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-100"
                title="折叠左侧导航栏"
              >
                <PanelLeftClose className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        {collapsed && (
          <div className="flex flex-col items-center gap-1.5 py-2 border-b border-slate-100">
            <button
              onClick={() => setSidebarCollapsed(false)}
              className="rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-100"
              title="展开左侧导航栏"
            >
              <PanelLeftOpen className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={cycleTheme}
              className="rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-100"
              title="切换主题"
            >
              {theme === 'light' ? <Sun className="h-3.5 w-3.5" /> : theme === 'eyecare' ? <Eye className="h-3.5 w-3.5 text-amber-600" /> : <Moon className="h-3.5 w-3.5 text-indigo-400" />}
            </button>
          </div>
        )}

        {/* Active User Profile Card */}
        {!collapsed && (
          <div className="px-3.5 py-2 border-b border-slate-100 bg-slate-50/70">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-extrabold text-slate-900 truncate">{currentUser.displayName}</span>
                  <span
                    className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-bold ${
                      isAdmin ? 'bg-indigo-100 text-indigo-700' : 'bg-emerald-100 text-emerald-700'
                    }`}
                  >
                    {isAdmin && <Shield className="h-2.5 w-2.5" />}
                    {isAdmin ? '管理员' : '学习者'}
                  </span>
                </div>
                <div className="text-[10px] text-slate-400 font-mono truncate">@{currentUser.username} · 个人数据独立</div>
              </div>
              <button
                onClick={() => {
                  setChangePwdMsg(null);
                  setChangePwdOpen(true);
                }}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-white hover:text-indigo-600"
                title="修改个人密码"
              >
                <KeyRound className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Course Switcher with Countdown & Mistake Badges */}
        <div className={`${collapsed ? 'px-1.5 py-2' : 'px-3 py-2.5'} border-b border-slate-100`}>
          {!collapsed && (
            <div className="flex items-center justify-between mb-1.5 px-0.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">共享复习科目 ({courses.length})</span>
              {isAdmin && (
                <button
                  onClick={() => setCourseModalOpen(true)}
                  className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-indigo-600 hover:text-indigo-700"
                >
                  <Plus className="h-3 w-3" /> 新建
                </button>
              )}
            </div>
          )}

          {courses.length > 0 ? (
            <div className="space-y-1 max-h-40 overflow-y-auto">
              {courses.map((c) => {
                const selected = c.id === activeCourseId;
                const badge = sidebarMeta.courseBadges[c.id];
                const dotColor = COURSE_DOT_COLORS[badge?.profileKey || ''] || 'bg-indigo-500';
                const daysLeft = badge?.daysLeft;
                const activeMistakesCount = badge?.activeMistakes || 0;
                const dueMistakes = badge?.dueRetestMistakes || 0;

                if (collapsed) {
                  return (
                    <button
                      key={c.id}
                      onClick={() => {
                        setActiveCourseId(c.id);
                        setOpenExamId(null);
                        setDrillKpId(null);
                        setSpecialtyId(null);
                      }}
                      title={`${c.name}${daysLeft !== null && daysLeft !== undefined ? `（距考 ${daysLeft} 天）` : ''}${activeMistakesCount > 0 ? ` · 待复测错题 ${activeMistakesCount}` : ''}`}
                      className={`w-full flex flex-col items-center justify-center rounded-xl py-1.5 text-[11px] font-bold transition ${
                        selected ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200' : 'text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      <span className={`h-2 w-2 rounded-full ${dotColor} mb-0.5`} />
                      <span className="truncate max-w-[48px]">{c.name.slice(0, 2)}</span>
                    </button>
                  );
                }

                return (
                  <div
                    key={c.id}
                    onClick={() => {
                      setActiveCourseId(c.id);
                      setOpenExamId(null);
                      setDrillKpId(null);
                      setSpecialtyId(null);
                    }}
                    className={`group flex items-center justify-between gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-semibold cursor-pointer transition ${
                      selected ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200/80' : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} />
                      <span className="truncate">{c.name}</span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {activeMistakesCount > 0 && (
                        <span
                          className={`rounded px-1 py-0.5 text-[9px] font-bold ${
                            dueMistakes > 0 ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-800'
                          }`}
                          title={`待复测错题 ${activeMistakesCount} 道`}
                        >
                          错{activeMistakesCount}
                        </span>
                      )}
                      {daysLeft !== null && daysLeft !== undefined && daysLeft >= 0 && (
                        <span
                          className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${
                            daysLeft <= 7 ? 'bg-rose-50 text-rose-700' : 'bg-slate-100 text-slate-500'
                          }`}
                        >
                          {daysLeft}天
                        </span>
                      )}
                      {isAdmin && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteCourse(c.id);
                          }}
                          className="opacity-0 group-hover:opacity-100 text-slate-400 hover:text-rose-600 transition"
                          title="删除科目"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            !collapsed && <div className="text-xs text-slate-400 py-1">暂无科目</div>
          )}
        </div>

        {/* Grouped Navigation Menu */}
        <nav className={`flex-1 overflow-y-auto ${collapsed ? 'px-1.5' : 'px-2.5'} py-2 space-y-2.5`}>
          {NAV_GROUPS.map((group) => {
            const items = NAV_ITEMS.filter((it) => it.group === group.id);
            return (
              <div key={group.id} className="space-y-0.5">
                {!collapsed ? (
                  <div className="px-2.5 pb-0.5 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    {group.label}
                  </div>
                ) : (
                  <div className="mx-2 my-1 border-t border-slate-100" />
                )}
                {items.map((item) => {
                  const Icon = item.icon;
                  const active = activeTab === item.id;
                  const disabled = Boolean(item.requiresCourse && !activeCourse);
                  const mistakeCount = item.id === 'mistakes' ? activeCourseBadge?.activeMistakes || 0 : 0;
                  const showTokenBadge = item.id === 'ai_usage' && sidebarMeta.todayTokens > 0;

                  return (
                    <button
                      key={item.id}
                      disabled={disabled}
                      title={collapsed ? item.label : undefined}
                      onClick={() => {
                        setActiveTab(item.id);
                        if (item.id !== 'mock') setOpenExamId(null);
                        setMobileMenuOpen(false);
                      }}
                      className={`w-full flex items-center ${collapsed ? 'justify-center px-0' : 'justify-between px-2.5'} py-1.5 rounded-xl text-xs font-semibold transition disabled:opacity-40 ${
                        active
                          ? 'bg-slate-900 text-white shadow-xs'
                          : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                      }`}
                    >
                      <span className="inline-flex items-center gap-2 min-w-0">
                        <Icon className="h-4 w-4 shrink-0" />
                        {!collapsed && <span className="truncate">{item.label}</span>}
                      </span>
                      {!collapsed && mistakeCount > 0 && (
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                            active ? 'bg-rose-500 text-white' : 'bg-rose-100 text-rose-700'
                          }`}
                        >
                          {mistakeCount}
                        </span>
                      )}
                      {!collapsed && showTokenBadge && (
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[9px] font-mono font-bold ${
                            active ? 'bg-indigo-500 text-white' : 'bg-indigo-50 text-indigo-700'
                          }`}
                        >
                          {sidebarMeta.todayTokens >= 1000
                            ? `${(sidebarMeta.todayTokens / 1000).toFixed(1)}k`
                            : sidebarMeta.todayTokens}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </nav>
      </div>

      {/* Bottom Today AI Token Strip + Admin & Auth Controls */}
      <div className={`${collapsed ? 'p-1.5' : 'p-2.5'} border-t border-slate-100 space-y-1.5`}>
        {!collapsed && (
          <button
            onClick={() => {
              setActiveTab('ai_usage');
              setMobileMenuOpen(false);
            }}
            className="w-full flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50/80 px-2.5 py-1.5 text-[11px] hover:border-indigo-200 hover:bg-indigo-50/40 transition"
            title="查看今日 AI Token 用量与费用明细"
          >
            <span className="inline-flex items-center gap-1.5 text-slate-600 font-semibold">
              <Coins className="h-3.5 w-3.5 text-indigo-500" /> 今日 Token
            </span>
            <span className="font-mono font-bold text-slate-800">
              {sidebarMeta.todayTokens.toLocaleString('zh-CN')}
              <span className="ml-1 text-[10px] font-normal text-emerald-700">
                ¥{sidebarMeta.todayCost.toFixed(3)}
              </span>
            </span>
          </button>
        )}

        {isAdmin ? (
          collapsed ? (
            <div className="flex flex-col items-center gap-1">
              <button
                onClick={() => setUsersModalOpen(true)}
                className="w-full flex justify-center rounded-xl border border-indigo-200 bg-indigo-50/70 py-1.5 text-indigo-700 hover:bg-indigo-100"
                title="多人账号管理"
              >
                <Users className="h-4 w-4" />
              </button>
              <button
                onClick={() => setSettingsOpen(true)}
                className="w-full flex justify-center rounded-xl border border-slate-200 bg-white py-1.5 text-slate-600 hover:bg-slate-100"
                title="AI 接口设置"
              >
                <Settings className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-1.5">
              <button
                onClick={() => setUsersModalOpen(true)}
                className="flex items-center justify-center gap-1 rounded-xl border border-indigo-200 bg-indigo-50/70 px-2 py-1.5 text-[11px] font-bold text-indigo-800 hover:bg-indigo-100/70 transition"
              >
                <Users className="h-3.5 w-3.5" /> 账号管理
              </button>
              <button
                onClick={() => setSettingsOpen(true)}
                className={`flex items-center justify-center gap-1 rounded-xl border px-2 py-1.5 text-[11px] font-bold transition ${
                  isAiReady
                    ? 'border-emerald-200 bg-emerald-50/70 text-emerald-800 hover:bg-emerald-100/70'
                    : 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                }`}
                title={aiSettings?.modelName || '点击配置共享 AI 模型'}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${isAiReady ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                {isAiReady ? 'AI 就绪' : '配置 AI'}
              </button>
            </div>
          )
        ) : (
          !collapsed && (
            <div className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[10px] text-slate-500 flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-700">
                <span className={`h-2 w-2 rounded-full ${isAiReady ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                {isAiReady ? '共享 AI 在线' : '离线题库可用'}
              </span>
              <span>管理员托管</span>
            </div>
          )
        )}

        <button
          onClick={handleLogout}
          title={collapsed ? '退出登录' : undefined}
          className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:bg-slate-100"
        >
          <LogOut className="h-3.5 w-3.5" /> {!collapsed && '退出登录'}
        </button>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-slate-50 text-slate-900">
      {/* Mobile Header */}
      <header className="no-print lg:hidden sticky top-0 z-30 flex items-center justify-between border-b border-slate-200 bg-white px-4 py-3">
        <div className="flex items-center gap-2">
          <button onClick={() => setMobileMenuOpen((v) => !v)} className="rounded-lg p-1.5 text-slate-600 hover:bg-slate-100">
            {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
          <span className="text-sm font-extrabold text-slate-900">期末突击舱</span>
          {activeCourse && (
            <span className="rounded bg-indigo-50 px-2 py-0.5 text-xs font-bold text-indigo-700">{activeCourse.name}</span>
          )}
        </div>
        <button onClick={cycleTheme} className="rounded-lg border border-slate-200 p-1.5 text-slate-500">
          {theme === 'light' ? <Sun className="h-4 w-4" /> : theme === 'eyecare' ? <Eye className="h-4 w-4 text-amber-600" /> : <Moon className="h-4 w-4 text-indigo-400" />}
        </button>
      </header>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="no-print lg:hidden fixed inset-0 z-40 flex">
          <div className="w-64 bg-white h-full shadow-2xl border-r border-slate-200">{renderSidebarContent(false)}</div>
          <div className="flex-1 bg-slate-900/40" onClick={() => setMobileMenuOpen(false)} />
        </div>
      )}

      {/* Desktop Left Sidebar (Collapsible) */}
      <aside
        className={`no-print hidden lg:flex shrink-0 border-r border-slate-200 bg-white flex-col sticky top-0 h-screen transition-[width] duration-200 ${
          sidebarCollapsed ? 'w-[68px]' : 'w-64'
        }`}
      >
        {renderSidebarContent(sidebarCollapsed)}
      </aside>

      {/* Main Content Canvas */}
      <main className="flex-1 min-w-0 p-4 sm:p-6 lg:p-7 max-w-[1460px] mx-auto w-full">
        {bootstrapping ? (
          <div className="min-h-[70vh] flex items-center justify-center text-slate-400 text-sm">
            <Loader2 className="h-5 w-5 animate-spin mr-2" /> 正在加载 {currentUser.displayName} 的个人学习空间...
          </div>
        ) : courses.length === 0 ? (
          <div className="min-h-[80vh] flex items-center justify-center">
            <div className="max-w-xl w-full rounded-3xl border border-slate-200 bg-white p-10 text-center shadow-xs space-y-6">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-indigo-600 text-white shadow-md">
                <GraduationCap className="h-9 w-9" />
              </div>
              <div className="space-y-2">
                <h1 className="text-2xl font-extrabold text-slate-900">欢迎来到期末突击舱</h1>
                <p className="text-sm text-slate-500 leading-relaxed">
                  {isAdmin
                    ? '导入课本、往年真题与老师重点，供所有学习成员共享，每个人独立记录刷题、错题与掌握率。'
                    : '管理员尚未创建复习课程，请稍候或联系管理员导入课程资料。'}
                </p>
              </div>
              {isAdmin && (
                <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
                  <button
                    onClick={() => setCourseModalOpen(true)}
                    className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-6 py-3 text-sm font-semibold text-white hover:bg-indigo-700"
                  >
                    <Plus className="h-4 w-4" /> 新建复习科目
                  </button>
                  <button
                    onClick={handleLoadDemo}
                    disabled={loadingDemo}
                    className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-5 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    {loadingDemo ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4 text-indigo-600" />}
                    加载示例课
                  </button>
                </div>
              )}
            </div>
          </div>
        ) : (
          <Suspense
            fallback={
              <div className="min-h-[60vh] flex items-center justify-center text-slate-400 text-sm">
                <Loader2 className="h-5 w-5 animate-spin mr-2" /> 正在加载页面模块...
              </div>
            }
          >
            {activeTab === 'command' && (
              <CommandCenterView
                key={currentUser.id}
                activeCourseId={activeCourseId}
                isAdmin={isAdmin}
                onSelectCourse={(id) => setActiveCourseId(id)}
                onJump={handleJump}
                onRefreshCourses={() => loadCourses(activeCourseId || undefined)}
              />
            )}

            {activeCourse && activeTab === 'specialty' && (
              <SpecialtyView
                key={`${currentUser.id}-${activeCourse.id}`}
                course={activeCourse}
                isAdmin={isAdmin}
                initialSpecialtyId={specialtyId}
                onRefreshCourse={() => loadCourses(activeCourse.id)}
              />
            )}

            {activeCourse && activeTab === 'kpmap' && (
              <KnowledgeMapView
                key={`${currentUser.id}-${activeCourse.id}`}
                course={activeCourse}
                isAdmin={isAdmin}
                onJumpToDrill={(p) => {
                  setDrillKpId(p.kpId || null);
                  setDrillChapterId(p.chapterId || null);
                  setActiveTab('drill');
                }}
                onJumpToChapter={(chId) => {
                  setTextbookChapterId(chId);
                  setActiveTab('textbook');
                }}
                onJumpToMistakes={() => setActiveTab('mistakes')}
                onRefreshCourse={() => loadCourses(activeCourse.id)}
              />
            )}

            {activeCourse && activeTab === 'materials' && (
              <MaterialsView
                key={`${currentUser.id}-${activeCourse.id}`}
                course={activeCourse}
                isAdmin={isAdmin}
                onCourseUpdated={(updated) => {
                  setCourses((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
                }}
              />
            )}

            {activeCourse && activeTab === 'textbook' && (
              <TextbookView
                key={`${currentUser.id}-${activeCourse.id}`}
                course={activeCourse}
                isAdmin={isAdmin}
                initialChapterId={textbookChapterId}
                onJumpToDrill={(chId) => {
                  setDrillChapterId(chId);
                  setDrillKpId(null);
                  setActiveTab('drill');
                }}
              />
            )}

            {activeCourse && activeTab === 'drill' && (
              <DrillView
                key={`${currentUser.id}-${activeCourse.id}`}
                course={activeCourse}
                isAdmin={isAdmin}
                initialChapterId={drillChapterId}
                initialKpId={drillKpId}
                hasExternalTiku={hasExternalTiku}
                onRefreshCourse={() => loadCourses(activeCourse.id)}
              />
            )}

            {activeCourse && activeTab === 'mock' && (
              <MockExamView
                key={`${currentUser.id}-${activeCourse.id}`}
                course={activeCourse}
                userId={currentUser.id}
                isAdmin={isAdmin}
                initialExamId={openExamId}
                hasExternalTiku={hasExternalTiku}
                onRefreshCourse={() => loadCourses(activeCourse.id)}
                onGoMaterials={() => setActiveTab('materials')}
              />
            )}

            {activeCourse && activeTab === 'memorize' && (
              <MemorizeView key={`${currentUser.id}-${activeCourse.id}`} course={activeCourse} initialMode={memorizeMode} />
            )}

            {activeCourse && activeTab === 'mistakes' && (
              <MistakesView
                key={`${currentUser.id}-${activeCourse.id}`}
                course={activeCourse}
                isAdmin={isAdmin}
                hasExternalTiku={hasExternalTiku}
                onOpenWeaknessExam={(examId) => {
                  setOpenExamId(examId);
                  setActiveTab('mock');
                }}
                onRefreshCourse={() => loadCourses(activeCourse.id)}
              />
            )}

            {activeTab === 'ai_usage' && <AiUsageView key={`usage-${currentUser.id}`} isAdmin={isAdmin} />}

            {activeCourse && activeTab === 'sprint' && (
              <SprintView
                key={`${currentUser.id}-${activeCourse.id}`}
                course={activeCourse}
                onJumpToDrill={(kpId) => {
                  setDrillKpId(kpId || null);
                  setActiveTab('drill');
                }}
              />
            )}
          </Suspense>
        )}
      </main>

      {isAdmin && (
        <>
          <SettingsModal
            open={settingsOpen}
            onClose={() => setSettingsOpen(false)}
            onSaved={(s) => setAiSettings({ ...s, hasApiKey: Boolean(s.apiKey), isAdmin: true })}
          />
          <CourseModal
            open={courseModalOpen}
            onClose={() => setCourseModalOpen(false)}
            onCreated={(created) => {
              setCourses((prev) => [created, ...prev]);
              setActiveCourseId(created.id);
              setActiveTab('materials');
            }}
          />
          <AdminUsersModal
            open={usersModalOpen}
            currentUserId={currentUser.id}
            onClose={() => setUsersModalOpen(false)}
          />
        </>
      )}

      {/* Personal Change Password Modal */}
      {changePwdOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-extrabold text-slate-900">修改个人登录密码</h3>
              <button onClick={() => setChangePwdOpen(false)} className="text-slate-400 hover:text-slate-700">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleChangePassword} className="space-y-3 text-xs">
              <input
                type="password"
                required
                value={oldPwd}
                onChange={(e) => setOldPwd(e.target.value)}
                placeholder="原密码"
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
              />
              <input
                type="password"
                required
                minLength={6}
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
                placeholder="新密码（至少 6 位）"
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
              />
              {changePwdMsg && (
                <div className={changePwdMsg.type === 'ok' ? 'text-emerald-700' : 'text-rose-600'}>{changePwdMsg.text}</div>
              )}
              <button
                type="submit"
                className="w-full rounded-xl bg-indigo-600 py-2.5 text-xs font-bold text-white hover:bg-indigo-700"
              >
                保存新密码
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
