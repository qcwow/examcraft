import type { AuthUser, ControlledUiAction } from '../../../../shared/contracts/index.ts';
import { buildCourseContext } from '../../../services/courseContext.ts';
import { assertCourseAccess, getEffectiveCourseConfigForUser } from '../../../services/coursePermissions.ts';
import { computeDaysUntilShanghai } from '../../../services/time.ts';
import { getMyAiUsageSummaryForTool } from '../../../services/globalTutorStore.ts';
import { listPersonalMasteryForCourse } from '../../../services/mastery.ts';
import { getKnowledgeGraphContextForAgent } from '../../../services/knowledgeGraph.service.ts';
import { buildScopePromptInstruction, listCourseScopeRules } from '../../../services/scopeEngine.ts';
import { computeCoursePersonalStats, computeGlobalPersonalStats } from '../../../services/stats.ts';
import { sanitizeControlledUiAction, searchSystemHelp } from '../../../services/systemHelpCatalog.ts';
import { upsertBookmarkForUser } from '../../bookmarks/index.ts';
import { createMockExamForUser } from '../../exam/index.ts';
import { listMistakesForUser, updateMistakeForUser } from '../../mistakes/index.ts';
import { generateTargetedQuestions, listQuestionsForUser } from '../../question/index.ts';
import { generateDailyPlanForUser } from '../../study-plan/index.ts';

export type AgentToolPermission = 'read_personal' | 'read_public' | 'write_personal' | 'ai_generate';

export interface AgentToolContext {
  user: AuthUser;
  confirmed: boolean;
  signal: AbortSignal;
}

export interface AgentToolDefinition {
  name: string;
  description: string;
  permission: AgentToolPermission;
  requiresConfirmation: boolean;
  /** Whether this tool is allowed while a formal mock exam is in progress (only non-spoiler system/usage tools). */
  allowedDuringFormalExam?: boolean;
  inputSchema: Record<string, unknown>;
  execute: (ctx: AgentToolContext, validatedArgs: Record<string, unknown>) => Promise<unknown> | unknown;
}

/**
 * Pure registry of controlled business tools for the ExamCraft AI Agent.
 * Guarantees:
 * 1. ZERO direct database imports or raw SQL — every tool delegates strictly to public domain services.
 * 2. Every personal read/write receives `ctx.user` and operates strictly inside that user's boundary.
 * 3. Every async/AI tool receives `ctx.signal` for cancellation & timeout propagation.
 */
export const AGENT_TOOLS: readonly AgentToolDefinition[] = [
  {
    name: 'get_personal_mastery',
    description: '查询当前用户在指定课程下各知识点的个人掌握度、覆盖率与薄弱状态',
    permission: 'read_personal',
    requiresConfirmation: false,
    inputSchema: {
      type: 'object',
      required: ['courseId'],
      properties: {
        courseId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
    },
    execute: (ctx, args) => {
      const courseId = String(args.courseId);
      assertCourseAccess(ctx.user, courseId);
      const limit = Number(args.limit);
      return {
        courseId,
        userId: ctx.user.id,
        knowledgePoints: listPersonalMasteryForCourse(ctx.user.id, courseId, limit),
      };
    },
  },
  {
    name: 'get_knowledge_graph_context',
    description:
      '查询当前用户在指定课程的知识星图点亮状态、知识点前置/后续/易混淆关联关系、遗漏必考点和推荐复习路径',
    permission: 'read_personal',
    requiresConfirmation: false,
    inputSchema: {
      type: 'object',
      required: ['courseId'],
      properties: {
        courseId: { type: 'string' },
        kpId: { type: 'string', description: '可选：聚焦查看某个知识点的关联关系、点亮阶段与掌握依据' },
      },
    },
    execute: (ctx, args) => {
      const courseId = String(args.courseId);
      assertCourseAccess(ctx.user, courseId);
      const kpId = typeof args.kpId === 'string' && args.kpId.trim() ? args.kpId.trim() : undefined;
      return getKnowledgeGraphContextForAgent(ctx.user, courseId, kpId);
    },
  },
  {
    name: 'list_personal_mistakes',
    description: '查询当前用户在指定课程下的未解决/到期复测错题记录',
    permission: 'read_personal',
    requiresConfirmation: false,
    inputSchema: {
      type: 'object',
      required: ['courseId'],
      properties: {
        courseId: { type: 'string' },
        status: { type: 'string', enum: ['active_or_reviewing', 'active', 'reviewing', 'graduated', 'all'] },
        dueOnly: { type: 'boolean' },
      },
    },
    execute: (ctx, args) => {
      const courseId = String(args.courseId);
      assertCourseAccess(ctx.user, courseId);
      return {
        courseId,
        mistakes: listMistakesForUser(ctx.user.id, courseId, {
          status: String(args.status),
          dueOnly: Boolean(args.dueOnly),
        }),
      };
    },
  },
  {
    name: 'search_course_materials',
    description: '检索当前课程已上传的共享教材、讲义和重点片段（不访问他人私人数据）',
    permission: 'read_public',
    requiresConfirmation: false,
    inputSchema: {
      type: 'object',
      required: ['courseId', 'query'],
      properties: {
        courseId: { type: 'string' },
        query: { type: 'string' },
        maxChars: { type: 'integer', minimum: 500, maximum: 8000, default: 3500 },
      },
    },
    execute: (ctx, args) => {
      const courseId = String(args.courseId);
      assertCourseAccess(ctx.user, courseId);
      const query = String(args.query);
      const maxChars = Number(args.maxChars);
      const bundle = buildCourseContext(courseId, { user: ctx.user, query, maxTextbookChars: maxChars });
      return {
        courseId,
        courseName: bundle.courseName,
        query,
        keyPointsText: bundle.keyPointsText,
        textbookExcerpt: bundle.textbookExcerpt,
      };
    },
  },
  {
    name: 'get_exam_scope',
    description: '获取课程已确认的考试范围规则、必考/不考章节与蓝图约束',
    permission: 'read_public',
    requiresConfirmation: false,
    inputSchema: {
      type: 'object',
      required: ['courseId'],
      properties: { courseId: { type: 'string' } },
    },
    execute: (ctx, args) => {
      const courseId = String(args.courseId);
      const courseRow = assertCourseAccess(ctx.user, courseId);
      const eff = getEffectiveCourseConfigForUser(ctx.user.id, courseRow);
      return {
        courseId,
        examDate: eff.examDate,
        daysLeft: computeDaysUntilShanghai(eff.examDate),
        targetScore: eff.targetScore,
        priority: eff.priority,
        isPinned: eff.isPinned,
        examScopeSummary: eff.examScopeSummary,
        rules: listCourseScopeRules(courseId),
        scopeSummaryPrompt: buildScopePromptInstruction(courseId),
      };
    },
  },
  {
    name: 'get_learning_progress',
    description: '查询当前用户的个人刷题数、正确率、连续学习天数、模考与错题汇总',
    permission: 'read_personal',
    requiresConfirmation: false,
    inputSchema: {
      type: 'object',
      properties: { courseId: { type: 'string' } },
    },
    execute: (ctx, args) => {
      const courseId = String(args.courseId || '');
      let personalCoursePrefs: Record<string, unknown> | null = null;
      if (courseId) {
        const courseRow = assertCourseAccess(ctx.user, courseId);
        const eff = getEffectiveCourseConfigForUser(ctx.user.id, courseRow);
        personalCoursePrefs = {
          examDate: eff.examDate,
          daysLeft: computeDaysUntilShanghai(eff.examDate),
          targetScore: eff.targetScore,
          priority: eff.priority,
          isPinned: eff.isPinned,
        };
      }
      return {
        global: computeGlobalPersonalStats(ctx.user.id),
        course: courseId ? computeCoursePersonalStats(ctx.user.id, courseId) : null,
        personalCoursePrefs,
      };
    },
  },
  {
    name: 'get_my_ai_usage',
    description: '查询当前登录用户自己的今日/本月 DeepSeek 与 Gemini Token 消耗、分币种费用与剩余额度',
    permission: 'read_personal',
    requiresConfirmation: false,
    allowedDuringFormalExam: true,
    inputSchema: {
      type: 'object',
      properties: {},
    },
    execute: (ctx) => {
      return getMyAiUsageSummaryForTool(ctx.user.id);
    },
  },
  {
    name: 'get_system_help',
    description: '查询 ExamCraft 系统真实页面说明、导航位置、按钮含义、权限限制及常见问题（严禁编造功能）',
    permission: 'read_public',
    requiresConfirmation: false,
    allowedDuringFormalExam: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        pageId: { type: 'string' },
      },
    },
    execute: (ctx, args) => {
      return searchSystemHelp(
        typeof args.query === 'string' ? args.query : undefined,
        typeof args.pageId === 'string' ? args.pageId : undefined,
        ctx.user.role
      );
    },
  },
  {
    name: 'navigate_ui',
    description: '生成受控的系统页面跳转或页面按钮高亮引导按钮（如打开错题本、前往上传资料并高亮按钮）',
    permission: 'read_public',
    requiresConfirmation: false,
    allowedDuringFormalExam: true,
    inputSchema: {
      type: 'object',
      required: ['type', 'label'],
      properties: {
        type: { type: 'string', enum: ['navigate', 'highlight', 'open_modal'] },
        label: { type: 'string' },
        tab: { type: 'string' },
        courseId: { type: 'string' },
        chapterId: { type: 'string' },
        kpId: { type: 'string' },
        targetElementId: { type: 'string' },
        hint: { type: 'string' },
      },
    },
    execute: (ctx, args) => {
      const action = sanitizeControlledUiAction(
        {
          type: args.type as ControlledUiAction['type'],
          label: String(args.label),
          tab: typeof args.tab === 'string' ? args.tab : undefined,
          courseId: typeof args.courseId === 'string' ? args.courseId : undefined,
          chapterId: typeof args.chapterId === 'string' ? args.chapterId : undefined,
          kpId: typeof args.kpId === 'string' ? args.kpId : undefined,
          targetElementId: typeof args.targetElementId === 'string' ? args.targetElementId : undefined,
          hint: typeof args.hint === 'string' ? args.hint : undefined,
        },
        ctx.user.role
      );
      if (!action) {
        return { accepted: false, reason: '该页面或操作标识不在受控白名单内，或当前账号无权限打开' };
      }
      return { accepted: true, uiAction: action };
    },
  },
  {
    name: 'save_personal_note',
    description: '为当前用户保存或追加个人学习笔记/收藏（关联题目、章节或知识点）',
    permission: 'write_personal',
    requiresConfirmation: true,
    inputSchema: {
      type: 'object',
      required: ['courseId', 'targetType', 'targetId'],
      properties: {
        courseId: { type: 'string' },
        targetType: { type: 'string', enum: ['chapter', 'question', 'kp'] },
        targetId: { type: 'string' },
        isBookmarked: { type: 'boolean' },
        noteMarkdown: { type: 'string' },
        mode: { type: 'string', enum: ['append', 'replace'], default: 'append' },
      },
    },
    execute: (ctx, args) => {
      return upsertBookmarkForUser(ctx.user.id, {
        courseId: String(args.courseId),
        targetType: args.targetType as 'chapter' | 'question' | 'kp',
        targetId: String(args.targetId),
        isBookmarked: typeof args.isBookmarked === 'boolean' ? args.isBookmarked : undefined,
        noteMarkdown: typeof args.noteMarkdown === 'string' ? args.noteMarkdown : undefined,
        mode: args.mode === 'replace' ? 'replace' : 'append',
      });
    },
  },
  {
    name: 'schedule_mistake_retest',
    description: '更新当前用户某道错题的错因分类、错因笔记或下次复测时间',
    permission: 'write_personal',
    requiresConfirmation: true,
    inputSchema: {
      type: 'object',
      required: ['mistakeId'],
      properties: {
        mistakeId: { type: 'string' },
        errorCategory: { type: 'string' },
        errorReason: { type: 'string' },
        nextRetestAt: { type: 'string' },
      },
    },
    execute: (ctx, args) => {
      return updateMistakeForUser(ctx.user.id, String(args.mistakeId), {
        errorCategory: typeof args.errorCategory === 'string' ? args.errorCategory : undefined,
        errorReason: typeof args.errorReason === 'string' ? args.errorReason : undefined,
        nextRetestAt: typeof args.nextRetestAt === 'string' ? args.nextRetestAt : undefined,
      });
    },
  },
  {
    name: 'create_daily_study_plan',
    description: '为当前用户生成或重排今日个性化复习计划',
    permission: 'write_personal',
    requiresConfirmation: true,
    inputSchema: {
      type: 'object',
      properties: {
        availableHours: { type: 'number', minimum: 0.5, maximum: 12, default: 4 },
        priorityCourseId: { type: 'string' },
        replanRemainingOnly: { type: 'boolean', default: false },
      },
    },
    execute: (ctx, args) => {
      return generateDailyPlanForUser(ctx.user.id, {
        availableHours: Number(args.availableHours),
        priorityCourseId: String(args.priorityCourseId || ''),
        replanRemainingOnly: Boolean(args.replanRemainingOnly),
      });
    },
  },
  {
    name: 'generate_targeted_drill',
    description: '获取或按需为当前用户生成定向专项练习题（优先复用公共题库，AI 新出题归属个人私有题）',
    permission: 'ai_generate',
    requiresConfirmation: true,
    inputSchema: {
      type: 'object',
      required: ['courseId'],
      properties: {
        courseId: { type: 'string' },
        useAi: { type: 'boolean', default: false },
        type: { type: 'string' },
        count: { type: 'integer', minimum: 1, maximum: 20 },
        kpId: { type: 'string' },
        customTopic: { type: 'string' },
      },
    },
    execute: async (ctx, args) => {
      const courseId = String(args.courseId);
      const useAi = Boolean(args.useAi);
      const type = String(args.type);
      const count = Number(args.count);

      if (!useAi) {
        const questions = listQuestionsForUser({
          courseId,
          userId: ctx.user.id,
          type,
          kpId: typeof args.kpId === 'string' ? args.kpId : undefined,
        }).slice(0, count);
        return { source: 'bank', questions };
      }

      const questions = await generateTargetedQuestions(ctx.user, {
        courseId,
        type,
        count,
        customTopic: String(args.customTopic || ''),
        signal: ctx.signal,
      });
      return { source: 'ai_generated', questions };
    },
  },
  {
    name: 'create_mock_exam',
    description: '按课程考试蓝图为当前用户创建一套模拟试卷（默认优先本地题库免费组卷）',
    permission: 'write_personal',
    requiresConfirmation: true,
    inputSchema: {
      type: 'object',
      required: ['courseId'],
      properties: {
        courseId: { type: 'string' },
        sourceMode: { type: 'string', enum: ['bank_only', 'hybrid', 'ai_fresh'], default: 'bank_only' },
        timingMode: { type: 'string', enum: ['timed', 'untimed'], default: 'timed' },
        title: { type: 'string' },
      },
    },
    execute: async (ctx, args) => {
      return createMockExamForUser(ctx.user, {
        courseId: String(args.courseId),
        sourceMode: args.sourceMode as 'bank_only' | 'hybrid' | 'ai_fresh',
        timingMode: args.timingMode as 'timed' | 'untimed',
        title: typeof args.title === 'string' ? args.title : undefined,
        signal: ctx.signal,
      });
    },
  },
];

const toolMap = new Map<string, AgentToolDefinition>(AGENT_TOOLS.map((t) => [t.name, t]));

export function findAgentTool(name: string): AgentToolDefinition | undefined {
  return toolMap.get(name);
}
