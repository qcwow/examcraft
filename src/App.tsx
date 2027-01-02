import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import {
  Bell,
  Settings,
  Plus,
  Sparkles,
  GraduationCap,
  Trash2,
  Loader2,
  LogOut,
  Sun,
  Moon,
  Eye,
  Menu,
  X,
  Users,
  Shield,
  Coins,
  PanelLeftClose,
  PanelLeftOpen,
  Library,
  Pin,
  SlidersHorizontal,
  GripVertical,
} from 'lucide-react';
import {
  api,
  resetAuthSessionEpoch,
  setAdminMismatchListener,
  setAuthExpiredListener,
  StaleSessionError,
} from './shared/api/client';
import {
  broadcastAuthUser,
  clearLegacyUnscopedKeys,
  getBroadcastAuthUserKey,
  getUserStorageItem,
  setUserStorageItem,
} from './shared/storage/userStorage';
import { clearAllPastPaperListCache } from './features/exam/hooks/usePastPaperListCache';
import type {
  AISettings,
  AuthUser,
  ControlledUiAction,
  Course,
  ExamTemplateItemSummary,
  PastPaperListCardItem,
  FixedPaperDrillSession,
} from './shared/types';
import { COURSE_DOT_COLORS, NAV_GROUPS, NAV_ITEMS, type NavTab } from './app/navigation';
import { useTheme } from './app/hooks/useTheme';
import { useStudyHeartbeat } from './app/hooks/useStudyHeartbeat';
import {
  authApi,
  AccountSecurityModal,
  ChangePasswordModal,
  LoginView,
  ProfileSettingsModal,
  UserAvatar,
} from './features/auth';
import { NotificationDrawer, notificationsApi } from './features/comments';
import type { NotificationItem } from '../shared/contracts';
import { courseApi, CourseModal, ShelfCourseSettingsModal } from './features/course';
import { adminApi, AdminUsersModal, SettingsModal } from './features/admin';
import { CommandCenterView, studyPlanApi } from './features/study-plan';
import { GlobalAiTeacher, GlobalSelectionPopover, PageContextProvider } from './features/ai-agent';
import { formatMultiCurrencyText } from './shared/utils/currency';
import { resetPersonalNotesStore } from './shared/stores/personalNotesStore';
import { clearPersonalNoteSidebarCache } from './features/notes';
import { clearUrlRouteParams, patchUrlRouteParams, readUrlRouteParams } from './shared/utils/urlRouteState';
import {
  loadDeviceLayoutPref,
  saveDeviceLayoutPref,
  setOverlayDrawerActive,
  useResponsiveLayout,
} from './shared/hooks/useResponsiveLayout';

const CourseLibraryView = lazy(() => import('./features/course').then((m) => ({ default: m.CourseLibraryView })));
const QuestionBankView = lazy(() => import('./features/drill').then((m) => ({ default: m.QuestionBankView })));
const QuestionImportCenterView = lazy(() =>
  import('./features/question-import').then((m) => ({ default: m.QuestionImportCenterView }))
);
const AdminHubView = lazy(() => import('./features/admin').then((m) => ({ default: m.AdminHubView })));
const MaterialsView = lazy(() => import('./features/materials').then((m) => ({ default: m.MaterialsView })));
const TextbookView = lazy(() => import('./features/textbook').then((m) => ({ default: m.TextbookView })));
const DrillView = lazy(() => import('./features/drill').then((m) => ({ default: m.DrillView })));
const MockExamView = lazy(() => import('./features/exam').then((m) => ({ default: m.MockExamView })));
const MistakesView = lazy(() => import('./features/mistakes').then((m) => ({ default: m.MistakesView })));
const KnowledgeMapView = lazy(() => import('./features/mastery').then((m) => ({ default: m.KnowledgeMapView })));
const SpecialtyView = lazy(() => import('./features/drill').then((m) => ({ default: m.SpecialtyView })));
const MemorizeView = lazy(() => import('./features/memorize').then((m) => ({ default: m.MemorizeView })));
const SprintView = lazy(() => import('./features/study-plan').then((m) => ({ default: m.SprintView })));
const AiUsageView = lazy(() => import('./features/admin').then((m) => ({ default: m.AiUsageView })));
const MyNotesView = lazy(() => import('./features/notes').then((m) => ({ default: m.MyNotesView })));

interface SidebarLiveMeta {
  todayTokens: number;
  todayCost: number;
  todayCostByCurrency: Record<string, number>;
  todayUnknownCalls: number;
  courseBadges: Record<string, { daysLeft: number | null; dueRetestMistakes: number; activeMistakes: number; profileKey: string }>;
}

export default function App() {
  const [courses, setCourses] = useState<Course[]>([]);
  const [activeCourseId, setActiveCourseId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>('command');
  const { theme, cycleTheme } = useTheme();
  const layout = useResponsiveLayout();
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => localStorage.getItem('ec_sidebar_collapsed') === '1');
  const [tabletSidebarPinned, setTabletSidebarPinned] = useState<boolean>(false);
  const [sidebarMeta, setSidebarMeta] = useState<SidebarLiveMeta>({
    todayTokens: 0,
    todayCost: 0,
    todayCostByCurrency: {},
    todayUnknownCalls: 0,
    courseBadges: {},
  });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [aiSettings, setAiSettings] = useState<AISettings | null>(null);
  const [bootstrapping, setBootstrapping] = useState(false);

  // Multi-user auth state
  const [authChecked, setAuthChecked] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);

  // Modals
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [courseModalOpen, setCourseModalOpen] = useState(false);
  const [shelfSettingsCourse, setShelfSettingsCourse] = useState<Course | null>(null);
  const [dragCourseId, setDragCourseId] = useState<string | null>(null);
  const [usersModalOpen, setUsersModalOpen] = useState(false);
  const [changePwdOpen, setChangePwdOpen] = useState(false);
  const [securityModalOpen, setSecurityModalOpen] = useState(false);
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [unreadNotificationCount, setUnreadNotificationCount] = useState(0);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [newDeviceNotice, setNewDeviceNotice] = useState(false);
  const [loadingDemo, setLoadingDemo] = useState(false);

  // Cross-view deep links
  const [drillChapterId, setDrillChapterId] = useState<string | null>(null);
  const [drillKpId, setDrillKpId] = useState<string | null>(null);
  const [drillQuestionId, setDrillQuestionId] = useState<string | null>(null);
  const [drillRightTab, setDrillRightTab] = useState<'nav' | 'notes' | 'comments' | null>(null);
  const [drillFocusCommentId, setDrillFocusCommentId] = useState<string | null>(null);
  const [textbookChapterId, setTextbookChapterId] = useState<string | null>(null);
  const [specialtyId, setSpecialtyId] = useState<string | null>(null);
  const [memorizeMode, setMemorizeMode] = useState<string | undefined>(undefined);
  const [openExamId, setOpenExamId] = useState<string | null>(null);
  const [mockSubTab, setMockSubTab] = useState<'past_papers' | 'smart_generate' | 'history' | null>(null);
  const [mockViewerTemplateId, setMockViewerTemplateId] = useState<string | null>(null);
  const [mockFocusCommentId, setMockFocusCommentId] = useState<string | null>(null);
  const [fixedPaperSession, setFixedPaperSession] = useState<FixedPaperDrillSession | null>(null);
  const [importMaterialId, setImportMaterialId] = useState<string | null>(null);
  const [kpmapSubTab, setKpmapSubTab] = useState<'constellation' | 'matrix' | 'links' | 'scope' | 'health' | null>(null);

  // Hydrate per-device-bucket sidebar preference (desktop & tablet preferences never overwrite each other!)
  useEffect(() => {
    if (!currentUser?.id) return;
    const savedDesktop = loadDeviceLayoutPref(currentUser.id, 'desktop', 'sidebar_collapsed');
    if (savedDesktop !== null) {
      setSidebarCollapsed(savedDesktop === '1');
    }
    const savedTabletPin = loadDeviceLayoutPref(currentUser.id, 'tablet', 'sidebar_pinned');
    setTabletSidebarPinned(savedTabletPin === '1');
  }, [currentUser?.id]);

  // Keep overlay drawer active state synced with GlobalAiTeacher FAB avoidance
  useEffect(() => {
    setOverlayDrawerActive('left_nav', mobileMenuOpen);
    return () => setOverlayDrawerActive('left_nav', false);
  }, [mobileMenuOpen]);

  // Lightweight visible-tab unread notification count sync
  useEffect(() => {
    if (!authenticated || !currentUser?.id) {
      setUnreadNotificationCount(0);
      return;
    }
    let disposed = false;
    const refreshUnread = async () => {
      if (disposed || document.visibilityState === 'hidden') return;
      try {
        const res = await notificationsApi.getUnreadCount();
        if (!disposed) setUnreadNotificationCount(res.unreadCount);
      } catch {
        // non-blocking
      }
    };
    void refreshUnread();
    const timer = window.setInterval(() => {
      void refreshUnread();
    }, 60_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshUnread();
    };
    window.addEventListener('focus', refreshUnread);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshUnread);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [authenticated, currentUser?.id]);

  const handleSetDesktopSidebarCollapsed = (next: boolean) => {
    setSidebarCollapsed(next);
    try {
      localStorage.setItem('ec_sidebar_collapsed', next ? '1' : '0');
    } catch {
      // ignore
    }
    if (currentUser?.id) {
      saveDeviceLayoutPref(currentUser.id, 'desktop', 'sidebar_collapsed', next ? '1' : '0');
    }
  };

  const handleSetTabletSidebarPinned = (next: boolean) => {
    setTabletSidebarPinned(next);
    if (currentUser?.id) {
      saveDeviceLayoutPref(currentUser.id, 'tablet', 'sidebar_pinned', next ? '1' : '0');
    }
    if (next) setMobileMenuOpen(false);
  };

  const showDockedSidebar = layout.isDesktop || (layout.canDockLeftSidebar && tabletSidebarPinned);

  // Restore/persist fixed past-paper drill/skim session per user & course so browser refresh never loses paper mode!
  const fixedPaperStorageKey =
    currentUser && activeCourseId ? `ec_fixed_paper_${currentUser.id}_${activeCourseId}` : null;

  useEffect(() => {
    if (!fixedPaperStorageKey) {
      setFixedPaperSession(null);
      return;
    }
    try {
      const raw = sessionStorage.getItem(fixedPaperStorageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as FixedPaperDrillSession;
        if (parsed?.templateId && Array.isArray(parsed.questionItems) && parsed.questionItems.length > 0) {
          setFixedPaperSession(parsed);
          return;
        }
      }
    } catch {
      // ignore
    }
    setFixedPaperSession(null);
  }, [fixedPaperStorageKey]);

  const launchFixedPaperDrill = (tpl: PastPaperListCardItem | ExamTemplateItemSummary, mode: 'normal' | 'skim') => {
    const session: FixedPaperDrillSession = {
      templateId: tpl.id,
      title: tpl.title,
      examYear: tpl.examYear,
      paperVariant: tpl.paperVariant,
      initialMode: mode,
      questionItems: 'questionItems' in tpl && Array.isArray(tpl.questionItems) ? tpl.questionItems : [],
    };
    if (currentUser && tpl.courseId) {
      try {
        sessionStorage.setItem(`ec_fixed_paper_${currentUser.id}_${tpl.courseId}`, JSON.stringify(session));
      } catch {
        // ignore
      }
    }
    setActiveCourseId(tpl.courseId);
    setFixedPaperSession(session);
    // Do NOT mutate normal-drill deep-link props (chapter/kp/questionId), so exiting the past paper
    // restores normal drill's exact filters & position, and DrillView restores this paper's own saved slot!
    setDrillChapterId(null);
    setDrillKpId(null);
    setDrillQuestionId(null);
    setActiveTab('drill');
  };

  const clearFixedPaperSession = (destination: 'past_papers' | 'normal_drill' = 'past_papers') => {
    if (fixedPaperStorageKey) {
      try {
        sessionStorage.removeItem(fixedPaperStorageKey);
      } catch {
        // ignore
      }
    }
    setFixedPaperSession(null);
    if (destination === 'normal_drill') {
      setActiveTab('drill');
    } else {
      setMockSubTab('past_papers');
      setActiveTab('mock');
    }
  };

  const handleOpenPublishedPaperAction = async (
    action: 'view' | 'exam' | 'drill' | 'skim',
    courseId: string,
    templateId: string
  ) => {
    setActiveCourseId(courseId);
    if (action === 'view') {
      setMockSubTab('past_papers');
      setMockViewerTemplateId(templateId);
      setActiveTab('mock');
      return;
    }
    try {
      const templates = await api.get<ExamTemplateItemSummary[]>(`/api/exams/course/${courseId}/templates`);
      const tpl = templates.find((t) => t.id === templateId);
      if (!tpl) {
        setMockSubTab('past_papers');
        setActiveTab('mock');
        return;
      }
      if (action === 'exam') {
        const started = await api.post<{ id: string }>(`/api/exams/templates/${templateId}/start`, { timingMode: 'timed' });
        setOpenExamId(started.id);
        setActiveTab('mock');
      } else {
        launchFixedPaperDrill(tpl, action === 'skim' ? 'skim' : 'normal');
      }
    } catch {
      setMockSubTab('past_papers');
      setActiveTab('mock');
    }
  };

  const isAdmin = currentUser?.role === 'admin';
  const navHydratedRef = useRef(false);

  const clearPersonalUiState = (clearUrl = false) => {
    navHydratedRef.current = false;
    if (clearUrl) clearUrlRouteParams();
    setCourses([]);
    setActiveCourseId(null);
    setActiveTab('command');
    setSidebarMeta({
      todayTokens: 0,
      todayCost: 0,
      todayCostByCurrency: {},
      todayUnknownCalls: 0,
      courseBadges: {},
    });
    setAiSettings(null);
    setOpenExamId(null);
    setMockSubTab(null);
    setMockViewerTemplateId(null);
    setFixedPaperSession(null);
    setImportMaterialId(null);
    setDrillChapterId(null);
    setDrillKpId(null);
    setDrillQuestionId(null);
    setDrillRightTab(null);
    setTextbookChapterId(null);
    setSpecialtyId(null);
    setMemorizeMode(undefined);
    setKpmapSubTab(null);
    resetPersonalNotesStore();
    clearPersonalNoteSidebarCache(null);
    setSettingsOpen(false);
    setCourseModalOpen(false);
    setShelfSettingsCourse(null);
    setDragCourseId(null);
    setUsersModalOpen(false);
    setChangePwdOpen(false);
    setSecurityModalOpen(false);
    setLogoutError(null);
    setNewDeviceNotice(false);
    setMobileMenuOpen(false);
  };

  useEffect(() => {
    if (currentUser?.id && navHydratedRef.current) {
      setUserStorageItem(currentUser.id, 'tab', activeTab);
      if (activeTab === 'question_import') {
        patchUrlRouteParams({ tab: activeTab });
      } else {
        patchUrlRouteParams({
          tab: activeTab,
          importSubTab: null,
          jobId: null,
          itemId: null,
          filter: null,
          fileIdx: null,
          pageIdx: null,
        });
      }
    }
  }, [activeTab, currentUser?.id]);

  useEffect(() => {
    if (currentUser?.id && activeCourseId && navHydratedRef.current) {
      setUserStorageItem(currentUser.id, 'courseId', activeCourseId);
      patchUrlRouteParams({ courseId: activeCourseId });
    }
  }, [activeCourseId, currentUser?.id]);

  useEffect(() => {
    localStorage.setItem('ec_sidebar_collapsed', sidebarCollapsed ? '1' : '0');
  }, [sidebarCollapsed]);

  const loadSidebarMeta = () => {
    studyPlanApi
      .getCommandCenter<{
        studySummary?: {
          todayTokens?: number;
          todayCost?: number;
          todayCostByCurrency?: Record<string, number>;
          todayUnknownCalls?: number;
        };
        courses?: Array<{ courseId: string; daysLeft: number | null; dueRetestMistakes: number; activeMistakes: number; profileKey: string }>;
      }>()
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
          todayCostByCurrency: res.studySummary?.todayCostByCurrency || {},
          todayUnknownCalls: Number(res.studySummary?.todayUnknownCalls || 0),
          courseBadges,
        });
      })
      .catch(() => {});
  };

  const loadCourses = async (selectId?: string, forUserId?: string) => {
    const list = await courseApi.list();
    setCourses(list);
    loadSidebarMeta();
    const uidKey = forUserId || currentUser?.id;
    const urlParams = readUrlRouteParams();
    const savedCourseId = getUserStorageItem(uidKey, 'courseId');
    if (selectId && list.some((c) => c.id === selectId)) {
      setActiveCourseId(selectId);
    } else if (urlParams.courseId && list.some((c) => c.id === urlParams.courseId)) {
      setActiveCourseId(urlParams.courseId);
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
    const urlParams = readUrlRouteParams();
    const urlTab = urlParams.tab as NavTab | undefined;
    const savedTab = getUserStorageItem(user.id, 'tab') as NavTab | null;
    const validTab = (t?: string | null): t is NavTab =>
      Boolean(t && NAV_ITEMS.some((n) => n.id === t) && (t !== 'admin_hub' || user.role === 'admin'));
    const nextTab: NavTab = validTab(urlTab) ? urlTab : validTab(savedTab) ? savedTab : 'command';
    setActiveTab(nextTab);
    try {
      const [settingsRes] = await Promise.all([
        adminApi.getSettings().catch(() => null),
        loadCourses(urlParams.courseId, user.id),
      ]);
      if (settingsRes) setAiSettings(settingsRes);
    } catch (err) {
      if (!(err instanceof StaleSessionError)) {
        // ignore transient bootstrap errors
      }
    } finally {
      navHydratedRef.current = true;
      setBootstrapping(false);
    }
  };

  const syncAuthStatus = async () => {
    try {
      const res = await authApi.getStatus();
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

    setAdminMismatchListener(() => {
      if (currentUser?.role === 'admin') {
        void syncAuthStatus();
      }
    });

    const onStorage = (e: StorageEvent) => {
      if (e.key !== getBroadcastAuthUserKey()) return;
      const incomingUserId = e.newValue;
      if (incomingUserId !== (currentUser?.id || null)) {
        resetAuthSessionEpoch();
        clearPersonalUiState(true);
        setAuthChecked(false);
        void syncAuthStatus();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      setAuthExpiredListener(null);
      setAdminMismatchListener(null);
      window.removeEventListener('storage', onStorage);
    };
  }, [currentUser?.id, currentUser?.role]);

  useStudyHeartbeat({ authenticated, userId: currentUser?.id, courseId: activeCourseId });

  const handleBeforeLogin = () => {
    resetAuthSessionEpoch();
    clearAllPastPaperListCache();
    clearPersonalUiState(true);
    clearLegacyUnscopedKeys();
  };

  const handleLoginSuccess = async (user: AuthUser, meta?: { newDeviceLogin?: boolean }) => {
    setCurrentUser(user);
    setAuthenticated(true);
    setLogoutError(null);
    setNewDeviceNotice(Boolean(meta?.newDeviceLogin));
    broadcastAuthUser(user.id);
    await bootstrapData(user);
  };

  const handleLogout = async () => {
    setLogoutError(null);
    try {
      await authApi.logout();
    } catch (err) {
      setLogoutError(`退出登录失败（服务端会话可能仍有效）：${(err as Error).message || '网络异常'}`);
      return;
    }
    resetAuthSessionEpoch();
    clearAllPastPaperListCache();
    clearPersonalUiState(true);
    clearLegacyUnscopedKeys();
    broadcastAuthUser(null);
    setAuthenticated(false);
    setCurrentUser(null);
  };

  const handleNavigateFromNotification = (item: NotificationItem) => {
    const fallbackCourseId = item.courseId || activeCourseId || courses[0]?.id || '';
    if (item.targetType === 'question') {
      if (fallbackCourseId) {
        handleJump(fallbackCourseId, 'drill', {
          questionId: item.targetId,
          rightTab: 'comments',
          focusCommentId: item.commentId || undefined,
        });
      }
      return;
    }
    if (item.targetType === 'paper') {
      if (fallbackCourseId) {
        const examMatch = item.targetId.startsWith('exam:') ? item.targetId.slice('exam:'.length) : undefined;
        setMockSubTab(examMatch ? null : 'history');
        handleJump(fallbackCourseId, 'mock', {
          examId: examMatch,
          focusCommentId: item.commentId || undefined,
        });
      }
    }
  };

  const activeCourse = courses.find((c) => c.id === activeCourseId) || null;

  const handleJump = (courseId: string, tab: string, params?: Record<string, unknown>) => {
    setActiveCourseId(courseId);
    if (params?.kpId && typeof params.kpId === 'string') setDrillKpId(params.kpId);
    else if (tab !== 'drill') setDrillKpId(null);

    if (params?.questionId && typeof params.questionId === 'string') {
      setDrillQuestionId(params.questionId);
    } else if (tab !== 'drill') {
      setDrillQuestionId(null);
    }
    if (params?.rightTab === 'nav' || params?.rightTab === 'notes' || params?.rightTab === 'comments') {
      setDrillRightTab(params.rightTab);
    } else if (tab !== 'drill') {
      setDrillRightTab(null);
    }
    if (params?.focusCommentId && typeof params.focusCommentId === 'string') {
      if (tab === 'mock') setMockFocusCommentId(params.focusCommentId);
      else setDrillFocusCommentId(params.focusCommentId);
    } else {
      if (tab !== 'drill') setDrillFocusCommentId(null);
      if (tab !== 'mock') setMockFocusCommentId(null);
    }

    if (params?.chapterId && typeof params.chapterId === 'string') {
      if (tab === 'textbook') setTextbookChapterId(params.chapterId);
      else setDrillChapterId(params.chapterId);
    }
    if (params?.examId && typeof params.examId === 'string') {
      setOpenExamId(params.examId);
    }
    if (params?.specialtyId && typeof params.specialtyId === 'string') setSpecialtyId(params.specialtyId);
    if (params?.mode && typeof params.mode === 'string') setMemorizeMode(params.mode);
    if (tab === 'kpmap') {
      const st = params?.subTab;
      if (st === 'constellation' || st === 'matrix' || st === 'links' || st === 'scope' || st === 'health') {
        setKpmapSubTab(st);
      } else if (params?.kpId && typeof params.kpId === 'string') {
        setKpmapSubTab('constellation');
        const focusId = params.kpId;
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('examcraft:focus-kp', { detail: { kpId: focusId } }));
        }, 240);
      } else {
        setKpmapSubTab(null);
      }
    }

    setActiveTab(tab as NavTab);
    setMobileMenuOpen(false);
  };

  const handleLoadDemo = async () => {
    setLoadingDemo(true);
    try {
      const demo = await courseApi.createDemo();
      await loadCourses(demo.id);
      setActiveTab('command');
    } finally {
      setLoadingDemo(false);
    }
  };

  const handleDeleteCourse = async (id: string) => {
    if (!confirm('确定删除该科目及其所有资料、题库、精讲与模拟卷记录吗？')) return;
    await courseApi.delete(id);
    await loadCourses();
  };

  const handleTogglePinCourse = async (course: Course) => {
    await courseApi.updateShelf(course.id, { isPinned: !course.isPinned });
    await loadCourses(activeCourseId || undefined);
  };

  const handleShelfDrop = async (targetId: string) => {
    if (!dragCourseId || dragCourseId === targetId) {
      setDragCourseId(null);
      return;
    }
    const ids = courses.map((c) => c.id);
    const fromIdx = ids.indexOf(dragCourseId);
    const toIdx = ids.indexOf(targetId);
    if (fromIdx === -1 || toIdx === -1) {
      setDragCourseId(null);
      return;
    }
    const reordered = [...courses];
    const [moved] = reordered.splice(fromIdx, 1);
    reordered.splice(toIdx, 0, moved);
    setCourses(reordered);
    setDragCourseId(null);
    try {
      await courseApi.reorderShelf(reordered.map((c) => c.id));
    } catch {
      await loadCourses(activeCourseId || undefined);
    }
  };

  const isAiReady = Boolean(
    aiSettings?.teachers?.some((t) => t.ready) ||
      (aiSettings?.modelName &&
        (aiSettings?.hasApiKey || /localhost|127\.0\.0\.1/.test(aiSettings?.apiBaseUrl || '')))
  );
  const hasExternalTiku = Boolean(aiSettings?.externalTikuUrl);

  const activeNavMeta = NAV_ITEMS.find((n) => n.id === activeTab);

  const handleGlobalUiAction = (action: ControlledUiAction) => {
    if (action.type === 'open_modal') {
      if (action.targetElementId === 'settings' && isAdmin) setSettingsOpen(true);
      if (action.targetElementId === 'account_manage' && isAdmin) setUsersModalOpen(true);
      return;
    }
    const targetTab = (action.tab || activeTab) as NavTab;
    const targetCourseId = action.courseId || activeCourseId || courses[0]?.id || '';
    const openNotesMatch =
      typeof action.targetElementId === 'string' && action.targetElementId.startsWith('open_notes:')
        ? action.targetElementId.slice('open_notes:'.length)
        : undefined;
    if (targetCourseId && NAV_ITEMS.some((n) => n.id === targetTab)) {
      handleJump(targetCourseId, targetTab, {
        chapterId: action.chapterId,
        kpId: action.kpId,
        examId: action.examId,
        specialtyId: action.specialtyId,
        ...(openNotesMatch ? { questionId: openNotesMatch, rightTab: 'notes' } : {}),
      });
    } else if (NAV_ITEMS.some((n) => n.id === targetTab)) {
      setActiveTab(targetTab);
      setMobileMenuOpen(false);
    }
  };

  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-slate-400 text-sm">
        <Loader2 className="h-5 w-5 animate-spin mr-2" /> 正在连接期末突击舱...
      </div>
    );
  }

  if (!authenticated || !currentUser) {
    return <LoginView onBeforeLogin={handleBeforeLogin} onLoginSuccess={handleLoginSuccess} />;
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
                onClick={() => {
                  if (layout.isDesktop) {
                    handleSetDesktopSidebarCollapsed(true);
                  } else if (showDockedSidebar) {
                    handleSetTabletSidebarPinned(false);
                  } else {
                    setMobileMenuOpen(false);
                  }
                }}
                className="inline-flex rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-100"
                title={layout.isDesktop ? '折叠左侧导航栏' : showDockedSidebar ? '取消固定侧栏' : '收起导航抽屉'}
              >
                <PanelLeftClose className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        {collapsed && (
          <div className="flex flex-col items-center gap-1.5 py-2 border-b border-slate-100">
            <button
              onClick={() => handleSetDesktopSidebarCollapsed(false)}
              className="rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-100"
              title="展开左侧导航栏"
            >
              <PanelLeftOpen className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setProfileModalOpen(true)}
              className="rounded-full ring-offset-1 transition hover:ring-2 hover:ring-indigo-400"
              title={`${currentUser.displayName}（编辑个人资料）`}
            >
              <UserAvatar
                userId={currentUser.id}
                displayName={currentUser.displayName}
                avatarUrl={currentUser.avatarUrl}
                size="sm"
              />
            </button>
            <button
              type="button"
              onClick={() => setNotificationsOpen(true)}
              className="relative rounded-lg border border-slate-200 p-1.5 text-slate-500 hover:bg-slate-100 hover:text-indigo-600"
              title="互动消息通知"
            >
              <Bell className="h-3.5 w-3.5" />
              {unreadNotificationCount > 0 && (
                <span className="absolute -top-1 -right-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-rose-500 px-1 text-[9px] font-bold text-white">
                  {unreadNotificationCount > 99 ? '99+' : unreadNotificationCount}
                </span>
              )}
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
          <div
            data-testid="sidebar-user-card"
            className="px-3 py-2.5 border-b border-slate-100 bg-slate-50/70"
          >
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                data-testid="sidebar-profile-trigger"
                onClick={() => setProfileModalOpen(true)}
                className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl p-1 -m-1 text-left transition hover:bg-white/90"
                title="编辑头像与个人资料"
              >
                <UserAvatar
                  userId={currentUser.id}
                  displayName={currentUser.displayName}
                  avatarUrl={currentUser.avatarUrl}
                  size="md"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-extrabold text-slate-900 truncate">{currentUser.displayName}</span>
                    <span
                      className={`inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-bold ${
                        isAdmin ? 'bg-indigo-100 text-indigo-700' : 'bg-emerald-100 text-emerald-700'
                      }`}
                    >
                      {isAdmin && <Shield className="h-2.5 w-2.5" />}
                      {isAdmin ? '管理员' : '学生'}
                    </span>
                  </div>
                  <div className="text-[10px] text-slate-400 font-mono truncate">@{currentUser.username}</div>
                </div>
              </button>
              <div className="flex flex-col items-center gap-0.5 shrink-0">
                <button
                  type="button"
                  data-testid="sidebar-notifications-btn"
                  onClick={() => setNotificationsOpen(true)}
                  className="relative rounded-lg p-1.5 text-slate-500 hover:bg-white hover:text-indigo-600"
                  title="互动消息通知"
                >
                  <Bell className="h-3.5 w-3.5" />
                  {unreadNotificationCount > 0 && (
                    <span
                      data-testid="sidebar-unread-badge"
                      className="absolute -top-0.5 -right-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-rose-500 px-1 text-[9px] font-bold text-white"
                    >
                      {unreadNotificationCount > 99 ? '99+' : unreadNotificationCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  data-testid="sidebar-profile-settings-btn"
                  onClick={() => setProfileModalOpen(true)}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-white hover:text-indigo-600"
                  title="个人资料与账号安全设置"
                >
                  <Settings className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Personal Study Shelf ("我的复习科目") with Pin, Drag-Sort & Settings */}
        <div className={`${collapsed ? 'px-1.5 py-2' : 'px-3 py-2.5'} border-b border-slate-100`}>
          {!collapsed && (
            <div className="flex items-center justify-between mb-1.5 px-0.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">我的复习科目 ({courses.length})</span>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => {
                    setActiveTab('library');
                    setMobileMenuOpen(false);
                  }}
                  data-testid="sidebar-library-btn"
                  className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-slate-500 hover:text-indigo-600"
                  title="打开课程图书馆"
                >
                  <Library className="h-3 w-3" /> 图书馆
                </button>
                <button
                  onClick={() => setCourseModalOpen(true)}
                  data-testid="sidebar-create-course-btn"
                  className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-indigo-600 hover:text-indigo-700"
                  title="新建我的课程"
                >
                  <Plus className="h-3 w-3" /> 添加
                </button>
              </div>
            </div>
          )}

          {courses.length > 0 ? (
            <div className="space-y-1 max-h-44 overflow-y-auto">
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
                    draggable
                    onDragStart={() => setDragCourseId(c.id)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => handleShelfDrop(c.id)}
                    onDragEnd={() => setDragCourseId(null)}
                    data-testid={`shelf-course-item-${c.id}`}
                    onClick={() => {
                      setActiveCourseId(c.id);
                      setOpenExamId(null);
                      setDrillKpId(null);
                      setSpecialtyId(null);
                      setMobileMenuOpen(false);
                    }}
                    className={`group flex items-center justify-between gap-1 rounded-xl px-2 py-1.5 text-xs font-semibold cursor-pointer transition ${
                      selected ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200/80' : 'text-slate-600 hover:bg-slate-100'
                    } ${dragCourseId === c.id ? 'opacity-50' : ''}`}
                  >
                    <div className="flex items-center gap-1 min-w-0">
                      <GripVertical className="h-3 w-3 shrink-0 text-slate-300 opacity-0 group-hover:opacity-100 cursor-grab" />
                      <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} />
                      {c.isPinned && <Pin className="h-2.5 w-2.5 shrink-0 text-amber-500" />}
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
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleTogglePinCourse(c);
                        }}
                        className="opacity-0 group-hover:opacity-100 text-slate-400 hover:text-amber-600 transition"
                        title={c.isPinned ? '取消置顶' : '置顶课程'}
                      >
                        <Pin className="h-3 w-3" />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setShelfSettingsCourse(c);
                        }}
                        data-testid={`shelf-course-settings-${c.id}`}
                        className="opacity-0 group-hover:opacity-100 text-slate-400 hover:text-indigo-600 transition"
                        title="个人考试日期 / 目标分 / 归档 / 移出书架"
                      >
                        <SlidersHorizontal className="h-3 w-3" />
                      </button>
                      {isAdmin && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteCourse(c.id);
                          }}
                          className="opacity-0 group-hover:opacity-100 text-slate-400 hover:text-rose-600 transition"
                          title="管理员永久删除课程"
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
            !collapsed && (
              <button
                onClick={() => setActiveTab('library')}
                className="w-full rounded-xl border border-dashed border-indigo-200 bg-indigo-50/50 py-2 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-50"
              >
                + 从课程图书馆加入课程
              </button>
            )
          )}
        </div>

        {/* Grouped Navigation Menu */}
        <nav className={`flex-1 overflow-y-auto ${collapsed ? 'px-1.5' : 'px-2.5'} py-2 space-y-2.5`}>
          {NAV_GROUPS.map((group) => {
            const items = NAV_ITEMS.filter((it) => it.group === group.id && (!it.adminOnly || isAdmin));
            if (items.length === 0) return null;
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
            data-ai-target="ai-usage-nav"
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
            <span className="font-mono font-bold text-slate-800 text-right">
              {sidebarMeta.todayTokens.toLocaleString('zh-CN')}
              <span className="ml-1 text-[10px] font-normal text-emerald-700">
                {formatMultiCurrencyText(sidebarMeta.todayCostByCurrency, {
                  precision: 3,
                  separator: ' · ',
                  unknownCalls: sidebarMeta.todayUnknownCalls,
                })}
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
                data-ai-target="settings-btn"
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
            <div className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-600 flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-700">
                <span className={`h-2 w-2 rounded-full ${isAiReady ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                {isAiReady ? 'AI 在线' : '离线可用'}
              </span>
            </div>
          )
        )}

        {logoutError && !collapsed && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-2.5 py-2 text-[11px] text-rose-700 space-y-1">
            <div>{logoutError}</div>
            <button
              onClick={handleLogout}
              className="rounded-md bg-rose-600 px-2 py-0.5 text-[10px] font-bold text-white hover:bg-rose-700"
            >
              重新注销
            </button>
          </div>
        )}

        {newDeviceNotice && !collapsed && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-800 space-y-1">
            <div className="font-semibold">检测到新设备/新网络登录</div>
            <div className="flex items-center justify-between gap-1">
              <button
                onClick={() => setSecurityModalOpen(true)}
                className="text-[10px] font-bold text-indigo-700 hover:underline"
              >
                查看活跃设备
              </button>
              <button
                onClick={() => setNewDeviceNotice(false)}
                className="text-[10px] text-amber-700 hover:underline"
              >
                知道了
              </button>
            </div>
          </div>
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
    <PageContextProvider
      key={`page-ctx-${currentUser.id}`}
      userId={currentUser.id}
      baseContext={{
        pageId: activeTab,
        pageTitle: activeNavMeta?.label || '期末作战中心',
        courseId: activeCourse?.id || null,
        courseName: activeCourse?.name || null,
      }}
      onNavigateAction={handleGlobalUiAction}
    >
      <div
        data-viewport-tier={layout.tier}
        className={`min-h-screen flex bg-slate-50 text-slate-900 ${showDockedSidebar ? 'flex-row' : 'flex-col'}`}
      >
      {/* Tablet & Mobile Compact Top Bar (shown whenever left sidebar is in overlay-drawer mode) */}
      {!showDockedSidebar && (
        <header
          data-testid="app-compact-header"
          className="no-print sticky top-0 z-30 flex items-center justify-between gap-2 border-b border-slate-200/90 bg-white/95 backdrop-blur-xs px-3 sm:px-4 h-12"
        >
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              data-testid="app-menu-btn"
              aria-label="打开课程与导航菜单"
              onClick={() => setMobileMenuOpen((v) => !v)}
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100"
            >
              {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
            </button>
            <div className="flex items-center gap-1.5 min-w-0">
              {activeCourse ? (
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(true)}
                  className="rounded-lg bg-indigo-50 px-2.5 py-1 text-xs font-bold text-indigo-700 hover:bg-indigo-100 truncate max-w-[140px] sm:max-w-[200px] whitespace-nowrap"
                >
                  {activeCourse.name}
                </button>
              ) : (
                <span className="text-sm font-extrabold text-slate-900 whitespace-nowrap">期末突击舱</span>
              )}
              {activeNavMeta && (
                <span className="hidden sm:inline text-xs font-semibold text-slate-500 truncate whitespace-nowrap">
                  / {activeNavMeta.label}
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="compact-header-notifications-btn"
              aria-label="互动消息通知"
              onClick={() => setNotificationsOpen(true)}
              className="relative inline-flex h-10 w-10 items-center justify-center rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-100 shrink-0"
            >
              <Bell className="h-4 w-4" />
              {unreadNotificationCount > 0 && (
                <span className="absolute top-1.5 right-1.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-rose-500 px-1 text-[9px] font-bold text-white">
                  {unreadNotificationCount > 99 ? '99+' : unreadNotificationCount}
                </span>
              )}
            </button>
            {layout.canDockLeftSidebar && (
              <button
                type="button"
                data-testid="app-pin-sidebar-btn"
                onClick={() => handleSetTabletSidebarPinned(true)}
                className="inline-flex h-9 items-center gap-1 rounded-xl border border-slate-200 px-2.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 whitespace-nowrap shrink-0"
                title="固定左侧导航栏"
              >
                <PanelLeftOpen className="h-4 w-4" />
                <span className="hidden md:inline">固定侧栏</span>
              </button>
            )}
            <button
              type="button"
              aria-label="切换主题"
              onClick={cycleTheme}
              className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-slate-200 text-slate-500 hover:bg-slate-100 shrink-0"
            >
              {theme === 'light' ? <Sun className="h-4 w-4" /> : theme === 'eyecare' ? <Eye className="h-4 w-4 text-amber-600" /> : <Moon className="h-4 w-4 text-indigo-400" />}
            </button>
          </div>
        </header>
      )}

      {/* Tablet & Mobile Overlay Navigation Drawer */}
      {!showDockedSidebar && mobileMenuOpen && (
        <div data-testid="app-nav-drawer" className="no-print fixed inset-0 z-[72] flex">
          <div className="w-[272px] max-w-[85vw] bg-white h-full shadow-2xl border-r border-slate-200">
            {renderSidebarContent(false)}
          </div>
          <div className="flex-1 bg-slate-900/40 backdrop-blur-[1px]" onClick={() => setMobileMenuOpen(false)} />
        </div>
      )}

      {/* Docked Left Sidebar (Desktop always, Tablet only when explicitly pinned!) */}
      {showDockedSidebar && (
        <aside
          data-testid="app-docked-sidebar"
          className={`no-print flex shrink-0 border-r border-slate-200 bg-white flex-col sticky top-0 h-screen transition-[width] duration-200 ${
            layout.isDesktop && sidebarCollapsed ? 'w-[68px]' : 'w-64'
          }`}
        >
          {renderSidebarContent(layout.isDesktop && sidebarCollapsed)}
        </aside>
      )}

      {/* Main Content Canvas */}
      <main className="flex-1 min-w-0 px-3 py-3 sm:px-5 sm:py-4 xl:px-7 xl:py-6 max-w-[1480px] mx-auto w-full">
        {bootstrapping ? (
          <div className="min-h-[70vh] flex items-center justify-center text-slate-400 text-sm">
            <Loader2 className="h-5 w-5 animate-spin mr-2" /> 正在加载 {currentUser.displayName} 的个人学习空间...
          </div>
        ) : courses.length === 0 && !['library', 'my_notes', 'question_bank', 'question_import', 'ai_usage', 'admin_hub'].includes(activeTab) ? (
          <div className="min-h-[80vh] flex items-center justify-center">
            <div className="max-w-xl w-full rounded-3xl border border-slate-200 bg-white p-10 text-center shadow-xs space-y-6">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-indigo-600 text-white shadow-md">
                <GraduationCap className="h-9 w-9" />
              </div>
              <div className="space-y-2">
                <h1 className="text-2xl font-extrabold text-slate-900">欢迎来到期末突击舱 · 个人复习书架</h1>
                <p className="text-sm text-slate-500 leading-relaxed">
                  你的复习书架目前还没有课程。你可以从「课程图书馆」一键加入共享课程（保留独立考试日期与进度），或创建属于自己的私人课程并上传本校教材与考纲。
                </p>
              </div>
              <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
                <button
                  onClick={() => setActiveTab('library')}
                  data-testid="onboarding-open-library-btn"
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-6 py-3 text-sm font-semibold text-white hover:bg-indigo-700"
                >
                  <Library className="h-4 w-4" /> 去课程图书馆选课
                </button>
                <button
                  onClick={() => setCourseModalOpen(true)}
                  data-testid="onboarding-create-course-btn"
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-5 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50"
                >
                  <Plus className="h-4 w-4 text-indigo-600" /> 创建我的私人课程
                </button>
                {isAdmin && (
                  <button
                    onClick={handleLoadDemo}
                    disabled={loadingDemo}
                    className="w-full sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-50"
                  >
                    {loadingDemo ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4 text-indigo-600" />}
                    加载示例课
                  </button>
                )}
              </div>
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
            {activeTab === 'library' && (
              <CourseLibraryView
                key={`lib-${currentUser.id}`}
                currentUser={currentUser}
                onRefreshShelf={(cid) => loadCourses(cid)}
                onOpenCreateCourse={() => setCourseModalOpen(true)}
                onOpenCourse={(cid) => {
                  setActiveCourseId(cid);
                  setActiveTab('command');
                }}
                onOpenImport={(cid) => {
                  setActiveCourseId(cid);
                  setImportMaterialId(null);
                  setActiveTab('question_import');
                }}
              />
            )}

            {activeTab === 'my_notes' && (
              <MyNotesView
                key={`my-notes-${currentUser.id}`}
                userId={currentUser.id}
                courses={courses}
                activeCourseId={activeCourseId}
                onJumpToTarget={(target) => {
                  if (target.targetType === 'question') {
                    handleJump(target.courseId, 'drill', {
                      questionId: target.targetId,
                      rightTab: target.openNotesTab ? 'notes' : 'nav',
                    });
                  } else if (target.targetType === 'chapter') {
                    handleJump(target.courseId, 'textbook', { chapterId: target.targetId });
                  } else {
                    handleJump(target.courseId, 'kpmap', { subTab: 'matrix' });
                  }
                }}
              />
            )}

            {activeTab === 'question_bank' && (
              <QuestionBankView
                key={`qbank-${currentUser.id}`}
                currentUser={currentUser}
                courses={courses}
                activeCourseId={activeCourseId}
                onPracticeQuestion={(cid, q) => {
                  setActiveCourseId(cid);
                  setDrillChapterId(q.chapterId || null);
                  setDrillKpId(null);
                  setActiveTab('drill');
                }}
                onOpenKpLinks={(cid) => handleJump(cid, 'kpmap', { subTab: 'links' })}
                onOpenImport={(cid) => {
                  if (cid) setActiveCourseId(cid);
                  setImportMaterialId(null);
                  setActiveTab('question_import');
                }}
              />
            )}

            {activeTab === 'question_import' && (
              <QuestionImportCenterView
                key={`qimport-${currentUser.id}`}
                currentUser={currentUser}
                courses={courses}
                activeCourseId={activeCourseId}
                initialMaterialId={importMaterialId}
                onQuestionsPublished={() => {
                  void loadCourses(activeCourseId || undefined);
                }}
                onOpenPublishedPaperAction={(action, cid, tplId) => {
                  void handleOpenPublishedPaperAction(action, cid, tplId);
                }}
              />
            )}

            {activeTab === 'admin_hub' && isAdmin && (
              <AdminHubView
                key={`admin-hub-${currentUser.id}`}
                onOpenSettings={() => setSettingsOpen(true)}
                onOpenUsersModal={() => setUsersModalOpen(true)}
                onOpenAiUsage={() => setActiveTab('ai_usage')}
                onRefreshShelf={() => loadCourses(activeCourseId || undefined)}
              />
            )}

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
                userId={currentUser.id}
                course={activeCourse}
                isAdmin={isAdmin}
                initialSpecialtyId={specialtyId}
                onRefreshCourse={() => loadCourses(activeCourse.id)}
              />
            )}

            {activeCourse && activeTab === 'kpmap' && (
              <KnowledgeMapView
                key={`${currentUser.id}-${activeCourse.id}`}
                userId={currentUser.id}
                course={activeCourse}
                isAdmin={isAdmin}
                initialSubTab={kpmapSubTab}
                onJumpToDrill={(p) => {
                  if (p.mode) {
                    try {
                      localStorage.setItem(`ec_drill_mode_${currentUser.id}`, p.mode);
                    } catch {
                      // ignore storage errors
                    }
                  }
                  setDrillKpId(p.kpId || null);
                  setDrillChapterId(p.chapterId || null);
                  setActiveTab('drill');
                }}
                onJumpToChapter={(chId) => {
                  setTextbookChapterId(chId);
                  setActiveTab('textbook');
                }}
                onJumpToMistakes={() => setActiveTab('mistakes')}
                onJumpToMemorize={() => setActiveTab('memorize')}
                onAddToTodayPlan={() => setActiveTab('command')}
                onRefreshCourse={() => loadCourses(activeCourse.id)}
              />
            )}

            {activeCourse && activeTab === 'materials' && (
              <MaterialsView
                key={`${currentUser.id}-${activeCourse.id}`}
                course={activeCourse}
                isAdmin={isAdmin}
                canManageCourse={Boolean(activeCourse.canManage)}
                onCourseUpdated={(updated) => {
                  setCourses((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
                }}
                onOpenImportFromMaterial={(materialId) => {
                  setImportMaterialId(materialId || null);
                  setActiveTab('question_import');
                }}
              />
            )}

            {activeCourse && activeTab === 'textbook' && (
              <TextbookView
                key={`${currentUser.id}-${activeCourse.id}`}
                userId={currentUser.id}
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
                userId={currentUser.id}
                course={activeCourse}
                isAdmin={isAdmin}
                initialChapterId={drillChapterId}
                initialKpId={drillKpId}
                initialQuestionId={drillQuestionId}
                initialRightTab={drillRightTab}
                initialFocusCommentId={drillFocusCommentId}
                fixedPaperSession={fixedPaperSession}
                onExitFixedPaper={clearFixedPaperSession}
                hasExternalTiku={hasExternalTiku}
                onRefreshCourse={() => loadCourses(activeCourse.id)}
                onOpenChapter={(chapterId) => {
                  setTextbookChapterId(chapterId);
                  setActiveTab('textbook');
                }}
              />
            )}

            {activeCourse && activeTab === 'mock' && (
              <MockExamView
                key={`${currentUser.id}-${activeCourse.id}`}
                course={activeCourse}
                userId={currentUser.id}
                isAdmin={isAdmin}
                initialExamId={openExamId}
                initialSubTab={mockSubTab}
                initialOpenViewerTemplateId={mockViewerTemplateId}
                initialFocusCommentId={mockFocusCommentId}
                hasExternalTiku={hasExternalTiku}
                onRefreshCourse={() => loadCourses(activeCourse.id)}
                onGoMaterials={() => setActiveTab('materials')}
                onStartPastPaperDrill={launchFixedPaperDrill}
                onOpenImportWithMaterial={(materialId) => {
                  setImportMaterialId(materialId || null);
                  setActiveTab('question_import');
                }}
                onClearInitialIntent={() => {
                  setMockSubTab(null);
                  setMockViewerTemplateId(null);
                  setMockFocusCommentId(null);
                }}
              />
            )}

            {activeCourse && activeTab === 'memorize' && (
              <MemorizeView key={`${currentUser.id}-${activeCourse.id}`} course={activeCourse} initialMode={memorizeMode} />
            )}

            {activeCourse && activeTab === 'mistakes' && (
              <MistakesView
                key={`${currentUser.id}-${activeCourse.id}`}
                userId={currentUser.id}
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

      <CourseModal
        open={courseModalOpen}
        isAdmin={isAdmin}
        defaultSchool={currentUser.school || ''}
        defaultMajor={currentUser.major || ''}
        onClose={() => setCourseModalOpen(false)}
        onCreated={async (created) => {
          await loadCourses(created.id);
          setActiveTab('materials');
        }}
      />

      <ShelfCourseSettingsModal
        course={shelfSettingsCourse}
        onClose={() => setShelfSettingsCourse(null)}
        onUpdated={async (cid) => {
          await loadCourses(cid);
        }}
      />

      {isAdmin && (
        <>
          <SettingsModal
            open={settingsOpen}
            onClose={() => setSettingsOpen(false)}
            onSaved={(s) => setAiSettings({ ...s, hasApiKey: Boolean(s.apiKey), isAdmin: true })}
          />
          <AdminUsersModal
            open={usersModalOpen}
            currentUserId={currentUser.id}
            onClose={() => setUsersModalOpen(false)}
          />
        </>
      )}

      <ChangePasswordModal open={changePwdOpen} onClose={() => setChangePwdOpen(false)} />

      {profileModalOpen && (
        <ProfileSettingsModal
          user={currentUser}
          onClose={() => setProfileModalOpen(false)}
          onUpdated={(updated) => setCurrentUser(updated)}
          onOpenChangePassword={() => setChangePwdOpen(true)}
          onOpenSecurity={() => setSecurityModalOpen(true)}
        />
      )}

      <NotificationDrawer
        open={notificationsOpen}
        onClose={() => setNotificationsOpen(false)}
        onUnreadCountChange={(cnt) => setUnreadNotificationCount(cnt)}
        onNavigateToTarget={handleNavigateFromNotification}
      />

      <AccountSecurityModal
        open={securityModalOpen}
        user={currentUser}
        onClose={() => setSecurityModalOpen(false)}
        onSignedOutAll={() => {
          resetAuthSessionEpoch();
          clearPersonalUiState();
          clearLegacyUnscopedKeys();
          broadcastAuthUser(null);
          setAuthenticated(false);
          setCurrentUser(null);
        }}
        onUserUpdated={(patch) => {
          setCurrentUser((prev) => (prev ? { ...prev, ...patch } : prev));
        }}
      />

      {/* Unified Global Floating AI Private Teacher + Selection Ask (1 instance per signed-in user) */}
      <GlobalAiTeacher key={`global-ai-${currentUser.id}`} userId={currentUser.id} isAdmin={isAdmin} onUsageUpdated={loadSidebarMeta} />
      <GlobalSelectionPopover />
      </div>
    </PageContextProvider>
  );
}
