import type React from 'react';
import {
  AlertTriangle,
  BookOpen,
  Brain,
  ClipboardList,
  Coins,
  Compass,
  Database,
  FilePlus2,
  Flame,
  FolderUp,
  Layers,
  LayoutDashboard,
  Library,
  NotebookPen,
  Shield,
  Target,
} from 'lucide-react';

export type NavTab =
  | 'command'
  | 'library'
  | 'my_notes'
  | 'question_bank'
  | 'question_import'
  | 'specialty'
  | 'kpmap'
  | 'drill'
  | 'mock'
  | 'memorize'
  | 'mistakes'
  | 'sprint'
  | 'textbook'
  | 'materials'
  | 'ai_usage'
  | 'admin_hub';

export type ThemeMode = 'light' | 'eyecare' | 'dark';

export type NavGroup = 'learn' | 'practice' | 'sprint' | 'manage';

export const NAV_GROUPS: Array<{ id: NavGroup; label: string }> = [
  { id: 'learn', label: '学习' },
  { id: 'practice', label: '练习' },
  { id: 'sprint', label: '冲刺' },
  { id: 'manage', label: '管理' },
];

export const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  group: NavGroup;
  icon: React.FC<{ className?: string }>;
  requiresCourse?: boolean;
  adminOnly?: boolean;
}> = [
  { id: 'command', label: '期末作战中心', group: 'learn', icon: LayoutDashboard, requiresCourse: false },
  { id: 'library', label: '课程图书馆', group: 'learn', icon: Library, requiresCourse: false },
  { id: 'my_notes', label: '我的笔记', group: 'learn', icon: NotebookPen, requiresCourse: false },
  { id: 'textbook', label: '课本全面精讲', group: 'learn', icon: BookOpen, requiresCourse: true },
  { id: 'kpmap', label: '考点地图与体检', group: 'learn', icon: Layers, requiresCourse: true },
  { id: 'drill', label: '专项题型刷题', group: 'practice', icon: Target, requiresCourse: true },
  { id: 'specialty', label: '课程提分专项', group: 'practice', icon: Compass, requiresCourse: true },
  { id: 'question_bank', label: '我的题库', group: 'practice', icon: Database, requiresCourse: false },
  { id: 'question_import', label: '添加题目', group: 'practice', icon: FilePlus2, requiresCourse: false },
  { id: 'mock', label: '整套模拟考试', group: 'practice', icon: ClipboardList, requiresCourse: true },
  { id: 'memorize', label: '背诵与记忆中心', group: 'sprint', icon: Brain, requiresCourse: true },
  { id: 'mistakes', label: '错题与间隔复测', group: 'sprint', icon: AlertTriangle, requiresCourse: true },
  { id: 'sprint', label: '考前冲刺中心', group: 'sprint', icon: Flame, requiresCourse: true },
  { id: 'materials', label: '资料与题型蓝图', group: 'manage', icon: FolderUp, requiresCourse: true },
  { id: 'ai_usage', label: 'AI 用量与费用', group: 'manage', icon: Coins, requiresCourse: false },
  { id: 'admin_hub', label: '管理后台', group: 'manage', icon: Shield, requiresCourse: false, adminOnly: true },
];

export const COURSE_DOT_COLORS: Record<string, string> = {
  xi_thought: 'bg-rose-500',
  xishixiang: 'bg-rose-500',
  xisixiang: 'bg-rose-500',
  network: 'bg-sky-500',
  uml: 'bg-violet-500',
  stl: 'bg-emerald-500',
};
