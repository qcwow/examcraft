import type { AuthUser } from '../../../../shared/contracts/index.ts';
import { buildCourseContext } from '../../../services/courseContext.ts';
import { listPersonalMasteryForCourse } from '../../../services/mastery.ts';
import { buildScopePromptInstruction, listCourseScopeRules } from '../../../services/scopeEngine.ts';
import { computeCoursePersonalStats, computeGlobalPersonalStats } from '../../../services/stats.ts';
import { createMockExamForUser } from '../../exam/index.ts';
import { listMistakesForUser } from '../../mistakes/index.ts';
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
  inputSchema: Record<string, unknown>;
  execute: (ctx: AgentToolContext, validatedArgs: Record<string, unknown>) => Promise<unknown> | unknown;
}

/**
 * Pure registry of controlled business tools for the future AI Agent.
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
      const limit = Number(args.limit);
      return {
        courseId,
        userId: ctx.user.id,
        knowledgePoints: listPersonalMasteryForCourse(ctx.user.id, courseId, limit),
      };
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
    execute: (_ctx, args) => {
      const courseId = String(args.courseId);
      const query = String(args.query);
      const maxChars = Number(args.maxChars);
      const ctx = buildCourseContext(courseId, { query, maxTextbookChars: maxChars });
      return {
        courseId,
        courseName: ctx.courseName,
        query,
        keyPointsText: ctx.keyPointsText,
        textbookExcerpt: ctx.textbookExcerpt,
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
    execute: (_ctx, args) => {
      const courseId = String(args.courseId);
      return {
        courseId,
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
      return {
        global: computeGlobalPersonalStats(ctx.user.id),
        course: courseId ? computeCoursePersonalStats(ctx.user.id, courseId) : null,
      };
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
