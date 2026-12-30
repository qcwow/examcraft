import type {
  ErrorCategory,
  ExamListItem,
  MasteryStatus,
  MaterialCategory,
  QuestionType,
  ScopeStatus,
} from '../../shared/contracts/index.ts';

export * from '../../shared/contracts/index.ts';

export interface AISettings {
  apiBaseUrl: string;
  apiKey: string;
  apiKeyMasked?: string;
  modelName: string;
  verifierModelName?: string;
  externalTikuUrl?: string;
  externalTikuToken?: string;
  mineruToken?: string;
  mineruModelVersion?: 'vlm' | 'pipeline';
  temperature: number;
  maxTokens: number;
  hasApiKey?: boolean;
  isAdmin?: boolean;
  providers?: import('../../shared/contracts/index.ts').AdminAiProviderConfig[];
  routing?: import('../../shared/contracts/index.ts').AiRoutingConfig;
  teachers?: import('../../shared/contracts/index.ts').PublicAiTeacherInfo[];
}

export interface MaterialItem {
  id: string;
  course_id: string;
  title: string;
  category: MaterialCategory;
  file_name: string;
  file_type: string;
  file_path?: string;
  char_count: number;
  chapter_count: number;
  ocr_status?: 'none' | 'queued' | 'running' | 'done' | 'failed';
  ocr_progress?: number;
  ocr_total_pages?: number;
  ocr_error?: string;
  visibility?: 'course_shared' | 'private';
  canManage?: boolean;
  created_at: string;
  preview?: string;
  raw_text?: string;
}

export interface ChapterSummary {
  id: string;
  course_id: string;
  material_id: string | null;
  idx: number;
  title: string;
  summary: string;
  char_count: number;
  has_guide: number;
  mastery_score: number;
  start_page?: number;
  scope_status?: ScopeStatus;
  guide_job_status?: 'queued' | 'running' | 'error' | null;
  guide_job_chars?: number;
  guide_job_reasoning_chars?: number;
  guide_job_error?: string;
  updated_at: string;
}

export interface ChapterDetail {
  id: string;
  course_id: string;
  material_id: string | null;
  idx: number;
  title: string;
  content: string;
  summary: string;
  guide_markdown: string;
  live_guide_markdown?: string;
  guide_job_status?: 'queued' | 'running' | 'error' | null;
  guide_job_chars?: number;
  guide_job_reasoning_chars?: number;
  guide_job_error?: string;
  mastery_score: number;
  start_page?: number;
  has_pdf?: number;
  ocr_status?: 'none' | 'queued' | 'running' | 'done' | 'failed';
  ocr_progress?: number;
  ocr_total_pages?: number;
  updated_at: string;
}

export interface DashboardData {
  materialBreakdown: Array<{ category: MaterialCategory; count: number; chars: number }>;
  chapterStats: { total: number; explained: number };
  questionBreakdown: Array<{ type: QuestionType; count: number }>;
  recentExams: ExamListItem[];
  kpSummary: { total: number; highCount: number; avgMastery: number };
  activeMistakeCount: number;
}

export const QUESTION_TYPE_META: Record<QuestionType, { label: string; short: string; color: string }> = {
  single_choice: { label: '单选题', short: '单选', color: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  multiple_choice: { label: '多选题', short: '多选', color: 'bg-violet-50 text-violet-700 border-violet-200' },
  true_false: { label: '判断题', short: '判断', color: 'bg-sky-50 text-sky-700 border-sky-200' },
  fill_blank: { label: '填空题', short: '填空', color: 'bg-amber-50 text-amber-700 border-amber-200' },
  short_answer: { label: '简答题', short: '简答', color: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  analysis: { label: '分析题', short: '分析', color: 'bg-orange-50 text-orange-700 border-orange-200' },
  calculation: { label: '计算与推导/综合题', short: '计算/综合', color: 'bg-rose-50 text-rose-700 border-rose-200' },
  programming: { label: '编程与算法设计题', short: '编程/算法', color: 'bg-teal-50 text-teal-700 border-teal-200' },
  modeling: { label: 'UML 分析建模题', short: 'UML建模', color: 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200' },
  material_analysis: { label: '材料分析题（多问）', short: '材料分析', color: 'bg-red-50 text-red-700 border-red-200' },
  code_reading: { label: '程序阅读写结果', short: '程序阅读', color: 'bg-cyan-50 text-cyan-700 border-cyan-200' },
  code_fill: { label: '程序填空题', short: '程序填空', color: 'bg-lime-50 text-lime-700 border-lime-200' },
  proof: { label: '证明题', short: '证明', color: 'bg-purple-50 text-purple-700 border-purple-200' },
};

export const SCOPE_STATUS_META: Record<ScopeStatus, { label: string; badge: string }> = {
  must_exam: { label: '必考', badge: 'bg-rose-50 text-rose-700 border-rose-200' },
  high_freq: { label: '高频', badge: 'bg-amber-50 text-amber-700 border-amber-200' },
  normal: { label: '普通', badge: 'bg-slate-100 text-slate-700 border-slate-200' },
  objective_only: { label: '仅客观题', badge: 'bg-sky-50 text-sky-700 border-sky-200' },
  subjective_only: { label: '仅主观题', badge: 'bg-violet-50 text-violet-700 border-violet-200' },
  know_only: { label: '了解即可', badge: 'bg-slate-50 text-slate-500 border-slate-200' },
  excluded: { label: '不考(超纲)', badge: 'bg-zinc-200 text-zinc-600 border-zinc-300' },
  pending_confirm: { label: '待确认', badge: 'bg-orange-50 text-orange-700 border-orange-200' },
};

export const MASTERY_STATUS_META: Record<MasteryStatus, { label: string; badge: string }> = {
  unlearned: { label: '未学习', badge: 'bg-slate-100 text-slate-600 border-slate-200' },
  learned_unpracticed: { label: '已学习未练习', badge: 'bg-sky-50 text-sky-700 border-sky-200' },
  initial_understanding: { label: '初步理解', badge: 'bg-amber-50 text-amber-700 border-amber-200' },
  weak_focus: { label: '重点薄弱', badge: 'bg-rose-50 text-rose-700 border-rose-200' },
  basic_mastery: { label: '基本掌握', badge: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  proficient: { label: '熟练掌握', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  needs_review: { label: '待复测', badge: 'bg-orange-50 text-orange-700 border-orange-200' },
};

export const ERROR_CATEGORY_LABELS: Record<ErrorCategory, string> = {
  unclassified: '未分类',
  concept_unclear: '概念不清',
  formula_forgotten: '公式遗忘',
  calculation_error: '计算错误',
  misread_question: '审题错误',
  code_misunderstanding: '代码理解错误',
  knowledge_gap: '知识遗漏',
  careless: '粗心',
  no_idea: '完全不会',
};

export const MATERIAL_CATEGORY_META: Record<
  MaterialCategory,
  { label: string; subtitle: string; badge: string }
> = {
  textbook: {
    label: '课本 / 课件讲义',
    subtitle: '自动按章节拆分，供 AI 逐章精讲、公式推导与出题依据',
    badge: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  },
  past_exam: {
    label: '往年试题 / 习题集',
    subtitle: '可一键抽取为结构化题库，并作为模拟卷命题风格参考',
    badge: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  },
  key_points: {
    label: '重点 / 考纲 / 笔记',
    subtitle: '老师划的重点范围，自动高亮于精讲与高频出题权重中',
    badge: 'bg-amber-50 text-amber-700 border-amber-200',
  },
  question_types: {
    label: '题型与分值说明',
    subtitle: '上传或粘贴题型分值要求，一键解析为整套模拟卷蓝图',
    badge: 'bg-rose-50 text-rose-700 border-rose-200',
  },
};
