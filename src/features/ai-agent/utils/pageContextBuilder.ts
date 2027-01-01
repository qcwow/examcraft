import type { AiPageContext } from '../../../shared/types';

/**
 * Fields tightly bound to a single active question / study item.
 * Whenever the active question changes (Q1 -> Q2 or Q1 -> null) or the page changes,
 * every field in this list MUST be stripped before applying the new context so no
 * previous answer, mistake reason, chapter, index, image, or reveal state can ever leak.
 */
export const QUESTION_SCOPED_CONTEXT_KEYS = [
  'questionId',
  'questionIndex',
  'questionTotal',
  'chapterId',
  'chapterTitle',
  'attemptId',
  'userAnswerDraft',
  'userImageData',
  'answerRevealed',
  'selectedText',
  'currentAction',
  'knowledgePointId',
  'knowledgePointName',
  'flashcardId',
] as const;

function stripQuestionScopedFields(ctx: Partial<AiPageContext>): Partial<AiPageContext> {
  const cleaned: Partial<AiPageContext> = { ...ctx };
  for (const key of QUESTION_SCOPED_CONTEXT_KEYS) {
    delete cleaned[key];
  }
  return cleaned;
}

export function shallowEqualContext(a: Partial<AiPageContext>, b: Partial<AiPageContext>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if ((a as Record<string, unknown>)[k] !== (b as Record<string, unknown>)[k]) {
      return false;
    }
  }
  return true;
}

/**
 * Pure, deterministic page-context merger.
 * Guarantees zero cross-question field leakage when switching questions or pages.
 */
export function mergeCleanPageContextPatch(
  prev: Partial<AiPageContext>,
  incoming: Partial<AiPageContext>,
  options?: { replace?: boolean }
): Partial<AiPageContext> {
  const prevQid = prev.questionId || null;
  const hasIncomingQid = Object.prototype.hasOwnProperty.call(incoming, 'questionId');
  const nextQid = hasIncomingQid ? incoming.questionId || null : prevQid;
  const pageChanged = Boolean(incoming.pageId && prev.pageId && incoming.pageId !== prev.pageId);
  const questionChanged = hasIncomingQid && nextQid !== prevQid;
  const prevVersion = Number(prev.contextVersion || 0);

  if (options?.replace || pageChanged || questionChanged) {
    // Preserve active formal exam lock metadata if still on mock exam page and caller didn't override it
    const preservedExam: Partial<AiPageContext> = {};
    if (
      !pageChanged &&
      prev.examStatus === 'in_progress' &&
      (!incoming.pageId || incoming.pageId === 'mock') &&
      incoming.examStatus === undefined
    ) {
      preservedExam.examId = prev.examId ?? null;
      preservedExam.examStatus = prev.examStatus;
    }

    const basePatch = options?.replace || pageChanged ? {} : stripQuestionScopedFields(prev);
    const merged: Partial<AiPageContext> = {
      ...basePatch,
      ...preservedExam,
      ...incoming,
      contextVersion: questionChanged || pageChanged ? prevVersion + 1 : prevVersion,
    };

    // Explicitly normalize question-bound defaults so old values never bleed through
    if (questionChanged || options?.replace) {
      if (!merged.questionId) {
        merged.questionId = null;
        merged.questionIndex = null;
        merged.questionTotal = null;
        merged.userAnswerDraft = null;
        merged.userImageData = null;
        merged.answerRevealed = Boolean(incoming.answerRevealed ?? false);
      } else {
        merged.userAnswerDraft = incoming.userAnswerDraft ?? null;
        merged.userImageData = incoming.userImageData ?? null;
        merged.selectedText = incoming.selectedText ?? null;
        merged.answerRevealed =
          merged.examStatus === 'in_progress' ? false : Boolean(incoming.answerRevealed ?? false);
      }
    }

    return merged;
  }

  return {
    ...prev,
    ...incoming,
  };
}

export function buildMistakesOverviewContext(params: {
  courseId: string;
  courseName: string;
  count: number;
}): Partial<AiPageContext> {
  return {
    pageId: 'mistakes',
    pageTitle: '错题与间隔复测',
    courseId: params.courseId,
    courseName: params.courseName,
    chapterId: null,
    questionId: null,
    questionIndex: null,
    questionTotal: params.count,
    userAnswerDraft: null,
    userImageData: null,
    selectedText: null,
    answerRevealed: false,
    currentAction: `浏览错题本（当前筛选 ${params.count} 道错题，未指定单题）`,
  };
}

export function buildMistakeQuestionContext(params: {
  courseId: string;
  courseName: string;
  questionId: string;
  chapterId?: string | null;
  index: number;
  total: number;
  lastUserAnswer?: string | null;
  errorCategoryLabel?: string;
  errorReason?: string | null;
  typeLabel?: string;
}): Partial<AiPageContext> {
  const reason = String(params.errorReason || '').trim();
  const cat = String(params.errorCategoryLabel || '').trim();
  const actionParts = [`错题精讲（第 ${params.index} 题${params.typeLabel ? ` · ${params.typeLabel}` : ''}）`];
  if (cat) actionParts.push(`错因分类：${cat}`);
  if (reason) actionParts.push(`已记录错因：${reason.slice(0, 120)}`);

  return {
    pageId: 'mistakes',
    pageTitle: '错题与间隔复测',
    courseId: params.courseId,
    courseName: params.courseName,
    chapterId: params.chapterId || null,
    questionId: params.questionId,
    questionIndex: params.index,
    questionTotal: params.total,
    userAnswerDraft: params.lastUserAnswer ? String(params.lastUserAnswer) : null,
    userImageData: null,
    selectedText: null,
    answerRevealed: true,
    currentAction: actionParts.join(' | '),
  };
}

export function buildDrillQuestionContext(params: {
  courseId: string;
  courseName: string;
  questionId: string;
  chapterId?: string | null;
  index: number;
  total: number;
  isSkimMode: boolean;
  skimStage?: number;
  userAnswerDraft?: string | null;
  userImageData?: string | null;
  answerRevealed: boolean;
  customAction?: string;
}): Partial<AiPageContext> {
  const skimStage = Number(params.skimStage || 0);
  const revealed = params.isSkimMode ? skimStage >= 3 : Boolean(params.answerRevealed);
  const defaultAction = params.isSkimMode
    ? revealed
      ? `看刷模式：查看第 ${params.index} 题完整解析`
      : skimStage > 0
        ? `看刷模式：第 ${params.index} 题已查看第 ${skimStage} 级提示`
        : `看刷模式：第 ${params.index} 题快速阅题思考中`
    : revealed
      ? `查看第 ${params.index} 题判卷解析`
      : `正在作答第 ${params.index} 题（未提交）`;

  return {
    pageId: 'drill',
    pageTitle: params.isSkimMode ? '专项刷题 · 看刷模式' : '专项题型刷题',
    courseId: params.courseId,
    courseName: params.courseName,
    chapterId: params.chapterId || null,
    questionId: params.questionId,
    questionIndex: params.index,
    questionTotal: params.total,
    userAnswerDraft: params.isSkimMode ? null : params.userAnswerDraft || null,
    userImageData: params.isSkimMode ? null : params.userImageData || null,
    selectedText: null,
    answerRevealed: revealed,
    currentAction: params.customAction || defaultAction,
  };
}

export function buildSpecialtyQuestionContext(params: {
  courseId: string;
  courseName: string;
  moduleTitle?: string | null;
  questionId: string;
  chapterId?: string | null;
  index: number;
  total: number;
  userAnswerDraft?: string | null;
  userImageData?: string | null;
  answerRevealed: boolean;
  customAction?: string;
}): Partial<AiPageContext> {
  const pageTitle = params.moduleTitle ? `课程提分专项 · ${params.moduleTitle}` : '课程提分专项';
  const defaultAction = params.answerRevealed
    ? `查看专项训练第 ${params.index} 题解析`
    : `正在练习专项训练第 ${params.index} 题（未提交）`;

  return {
    pageId: 'specialty',
    pageTitle,
    courseId: params.courseId,
    courseName: params.courseName,
    chapterId: params.chapterId || null,
    questionId: params.questionId,
    questionIndex: params.index,
    questionTotal: params.total,
    userAnswerDraft: params.userAnswerDraft || null,
    userImageData: params.userImageData || null,
    selectedText: null,
    answerRevealed: Boolean(params.answerRevealed),
    currentAction: params.customAction || defaultAction,
  };
}

export function buildMockExamQuestionContext(params: {
  courseId: string;
  courseName: string;
  examId: string;
  examTitle?: string | null;
  examStatus: string;
  questionId: string;
  chapterId?: string | null;
  index: number;
  total: number;
  userAnswerDraft?: string | null;
  userImageData?: string | null;
  typeLabel?: string;
  isCorrect?: boolean | null;
  earnedScore?: number | null;
  maxScore?: number | null;
}): Partial<AiPageContext> {
  const inProgress = params.examStatus === 'in_progress';
  if (inProgress) {
    return {
      pageId: 'mock',
      pageTitle: '整套模拟考试',
      courseId: params.courseId,
      courseName: params.courseName,
      examId: params.examId,
      examStatus: 'in_progress',
      chapterId: null,
      questionId: params.questionId,
      questionIndex: params.index,
      questionTotal: params.total,
      userAnswerDraft: null,
      userImageData: null,
      selectedText: null,
      answerRevealed: false,
      currentAction: `正在进行正式模考：${params.examTitle || '模拟卷'}（交卷前禁用AI解题）`,
    };
  }

  const isGraded = params.examStatus === 'graded';
  const scoreSummary =
    isGraded && params.earnedScore !== null && params.earnedScore !== undefined && params.maxScore !== null && params.maxScore !== undefined
      ? `得分 ${params.earnedScore}/${params.maxScore}`
      : '';

  return {
    pageId: 'mock',
    pageTitle: '模拟考复盘',
    courseId: params.courseId,
    courseName: params.courseName,
    examId: params.examId,
    examStatus: params.examStatus,
    chapterId: params.chapterId || null,
    questionId: params.questionId,
    questionIndex: params.index,
    questionTotal: params.total,
    userAnswerDraft: params.userAnswerDraft || null,
    userImageData: params.userImageData || null,
    selectedText: null,
    answerRevealed: isGraded,
    currentAction: `复盘模拟卷第 ${params.index} 题${params.typeLabel ? `（${params.typeLabel}）` : ''}${scoreSummary ? ` · ${scoreSummary}` : ''}`,
  };
}
