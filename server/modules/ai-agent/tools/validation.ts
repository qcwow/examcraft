import { HttpError } from '../../../services/permissions.ts';

const VALID_QUESTION_TYPES = new Set([
  'single_choice',
  'multiple_choice',
  'true_false',
  'fill_blank',
  'short_answer',
  'analysis',
  'calculation',
  'programming',
  'modeling',
  'material_analysis',
  'code_reading',
  'code_fill',
  'proof',
]);

const VALID_MISTAKE_STATUSES = new Set(['active_or_reviewing', 'active', 'reviewing', 'graduated', 'all']);
const VALID_SOURCE_MODES = new Set(['bank_only', 'hybrid', 'ai_fresh']);
const VALID_TIMING_MODES = new Set(['timed', 'untimed']);
const VALID_UI_ACTION_TYPES = new Set(['navigate', 'highlight', 'open_modal']);
const VALID_NOTE_TARGETS = new Set(['chapter', 'question', 'kp']);

export function assertStrictConfirmation(confirmed: unknown, toolName: string): void {
  if (confirmed !== true) {
    throw new HttpError(
      403,
      `工具 "${toolName}" 涉及写入或 AI 额度消耗，必须提供显式布尔值 confirmed === true 后方可执行`,
      'CONFIRMATION_REQUIRED'
    );
  }
}

export function assertPlainArgsObject(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, '工具参数 args 必须是 JSON 对象', 'INVALID_TOOL_ARGS');
  }
  return raw as Record<string, unknown>;
}

function requireNonEmptyString(args: Record<string, unknown>, key: string, maxLen = 200): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) {
    throw new HttpError(400, `参数 ${key} 必须是非空字符串`, 'INVALID_TOOL_ARGS');
  }
  const trimmed = v.trim();
  if (trimmed.length > maxLen) {
    throw new HttpError(400, `参数 ${key} 长度不能超过 ${maxLen} 字符`, 'INVALID_TOOL_ARGS');
  }
  return trimmed;
}

function optionalString(args: Record<string, unknown>, key: string, maxLen = 200): string | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') {
    throw new HttpError(400, `参数 ${key} 必须是字符串`, 'INVALID_TOOL_ARGS');
  }
  const trimmed = v.trim();
  if (trimmed.length > maxLen) {
    throw new HttpError(400, `参数 ${key} 长度不能超过 ${maxLen} 字符`, 'INVALID_TOOL_ARGS');
  }
  return trimmed;
}

function optionalStrictBoolean(args: Record<string, unknown>, key: string, defaultValue: boolean): boolean {
  const v = args[key];
  if (v === undefined) return defaultValue;
  if (typeof v !== 'boolean') {
    throw new HttpError(400, `参数 ${key} 必须是布尔值 (true/false)`, 'INVALID_TOOL_ARGS');
  }
  return v;
}

function optionalBoundedInteger(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  defaultValue: number
): number {
  const v = args[key];
  if (v === undefined) return defaultValue;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new HttpError(400, `参数 ${key} 必须是 [${min}, ${max}] 范围内的整数`, 'INVALID_TOOL_ARGS');
  }
  return v;
}

function optionalBoundedNumber(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  defaultValue: number
): number {
  const v = args[key];
  if (v === undefined) return defaultValue;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    throw new HttpError(400, `参数 ${key} 必须是 [${min}, ${max}] 范围内的有效数值`, 'INVALID_TOOL_ARGS');
  }
  return v;
}

function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  key: string,
  allowed: Set<string>,
  defaultValue: T
): T {
  const v = args[key];
  if (v === undefined) return defaultValue;
  if (typeof v !== 'string' || !allowed.has(v)) {
    throw new HttpError(
      400,
      `参数 ${key} 无效，仅允许: ${Array.from(allowed).join(', ')}`,
      'INVALID_TOOL_ARGS'
    );
  }
  return v as T;
}

export function validateToolArgs(toolName: string, rawArgs: unknown): Record<string, unknown> {
  const args = assertPlainArgsObject(rawArgs);

  switch (toolName) {
    case 'get_personal_mastery':
      return {
        courseId: requireNonEmptyString(args, 'courseId', 80),
        limit: optionalBoundedInteger(args, 'limit', 1, 200, 50),
      };

    case 'list_personal_mistakes':
      return {
        courseId: requireNonEmptyString(args, 'courseId', 80),
        status: optionalEnum(args, 'status', VALID_MISTAKE_STATUSES, 'active_or_reviewing'),
        dueOnly: optionalStrictBoolean(args, 'dueOnly', false),
      };

    case 'search_course_materials':
      return {
        courseId: requireNonEmptyString(args, 'courseId', 80),
        query: requireNonEmptyString(args, 'query', 300),
        maxChars: optionalBoundedInteger(args, 'maxChars', 500, 8000, 3500),
      };

    case 'get_exam_scope':
      return {
        courseId: requireNonEmptyString(args, 'courseId', 80),
      };

    case 'get_learning_progress': {
      const courseId = optionalString(args, 'courseId', 80);
      if (args.courseId !== undefined && !courseId) {
        throw new HttpError(400, '参数 courseId 若传入则不能为空字符串', 'INVALID_TOOL_ARGS');
      }
      return { courseId: courseId || '' };
    }

    case 'get_my_ai_usage':
      return {};

    case 'get_system_help':
      return {
        query: optionalString(args, 'query', 200),
        pageId: optionalString(args, 'pageId', 60),
      };

    case 'navigate_ui':
      return {
        type: optionalEnum<'navigate' | 'highlight' | 'open_modal'>(args, 'type', VALID_UI_ACTION_TYPES, 'navigate'),
        label: requireNonEmptyString(args, 'label', 60),
        tab: optionalString(args, 'tab', 40),
        courseId: optionalString(args, 'courseId', 80),
        chapterId: optionalString(args, 'chapterId', 80),
        kpId: optionalString(args, 'kpId', 80),
        targetElementId: optionalString(args, 'targetElementId', 80),
        hint: optionalString(args, 'hint', 120),
      };

    case 'save_personal_note':
      return {
        courseId: requireNonEmptyString(args, 'courseId', 80),
        targetType: optionalEnum<'chapter' | 'question' | 'kp'>(args, 'targetType', VALID_NOTE_TARGETS, 'question'),
        targetId: requireNonEmptyString(args, 'targetId', 80),
        isBookmarked: args.isBookmarked === undefined ? undefined : optionalStrictBoolean(args, 'isBookmarked', false),
        noteMarkdown: optionalString(args, 'noteMarkdown', 8000),
        mode: optionalEnum<'append' | 'replace'>(args, 'mode', new Set(['append', 'replace']), 'append'),
      };

    case 'schedule_mistake_retest':
      return {
        mistakeId: requireNonEmptyString(args, 'mistakeId', 80),
        errorCategory: optionalString(args, 'errorCategory', 60),
        errorReason: optionalString(args, 'errorReason', 500),
        nextRetestAt: optionalString(args, 'nextRetestAt', 60),
      };

    case 'create_daily_study_plan':
      return {
        availableHours: optionalBoundedNumber(args, 'availableHours', 0.5, 12, 4),
        priorityCourseId: optionalString(args, 'priorityCourseId', 80) || '',
        replanRemainingOnly: optionalStrictBoolean(args, 'replanRemainingOnly', false),
      };

    case 'generate_targeted_drill': {
      const useAi = optionalStrictBoolean(args, 'useAi', false);
      const maxCount = useAi ? 5 : 20;
      const defaultCount = useAi ? 3 : 5;
      return {
        courseId: requireNonEmptyString(args, 'courseId', 80),
        useAi,
        type: optionalEnum(args, 'type', VALID_QUESTION_TYPES, 'single_choice'),
        count: optionalBoundedInteger(args, 'count', 1, maxCount, defaultCount),
        kpId: optionalString(args, 'kpId', 80),
        customTopic: optionalString(args, 'customTopic', 200) || '',
      };
    }

    case 'create_mock_exam':
      return {
        courseId: requireNonEmptyString(args, 'courseId', 80),
        sourceMode: optionalEnum<'bank_only' | 'hybrid' | 'ai_fresh'>(args, 'sourceMode', VALID_SOURCE_MODES, 'bank_only'),
        timingMode: optionalEnum<'timed' | 'untimed'>(args, 'timingMode', VALID_TIMING_MODES, 'timed'),
        title: optionalString(args, 'title', 120),
      };

    default:
      throw new HttpError(404, `未知的 Agent 工具: ${toolName}`, 'TOOL_NOT_FOUND');
  }
}

export function validateOptionalTimeoutMs(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 50 || raw > 120_000) {
    throw new HttpError(400, 'timeoutMs 必须是 [50, 120000] 范围内的整数毫秒值', 'INVALID_TOOL_ARGS');
  }
  return raw;
}
