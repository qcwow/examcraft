import type {
  AiPageContext,
  AiProviderId,
  AuthUser,
  ControlledUiAction,
  PendingToolConfirmation,
  TeachingMode,
} from '../../../shared/contracts/index.ts';
import {
  getAiRoutingConfig,
  getUserQuotaConfig,
  invokeUnifiedChat,
  invokeUnifiedStream,
  listAuthorizedTeachersForUser,
  resolveProviderRuntime,
  saveUserTeacherPreference,
  type ContentPart,
  type UnifiedChatMessage,
  type UnifiedToolDefinition,
} from '../../infrastructure/ai/index.ts';
import {
  addGlobalMessageToPersonalNote,
  appendGlobalMessage,
  createGlobalConversation,
  deleteGlobalConversation,
  getGlobalConversationOwned,
  getGlobalMessageOwned,
  hydratePageContextForUser,
  listGlobalConversations,
  listGlobalMessages,
  toggleBookmarkGlobalMessage,
  updateGlobalConversation,
  type GlobalConversationRecord,
  type GlobalMessageRecord,
} from '../../services/globalTutorStore.ts';
import { HttpError } from '../../services/permissions.ts';
import { loadQuestionMediaForAi } from '../../services/questionMedia.service.ts';
import { sanitizeControlledUiAction } from '../../services/systemHelpCatalog.ts';
import { runAgentTool } from './tools/toolExecutor.ts';
import { AGENT_TOOLS, findAgentTool } from './tools/toolRegistry.ts';

export interface TeacherStreamCallbacks {
  onMeta?: (meta: Record<string, unknown>) => void;
  onToolStart?: (info: { name: string; label: string }) => void;
  onToolResult?: (info: { name: string; ok: boolean; summary: string }) => void;
  onConfirmRequired?: (confirmation: PendingToolConfirmation) => void;
  onUiActions?: (actions: ControlledUiAction[]) => void;
  onReasoning?: (delta: string) => void;
  onDelta?: (delta: string) => void;
}

export interface SendTeacherMessageParams {
  user: AuthUser;
  conversationId?: string | null;
  message: string;
  providerId?: AiProviderId;
  model?: string;
  teachingMode?: TeachingMode;
  quotedText?: string;
  pageContext?: AiPageContext | null;
  contextLocked?: boolean;
  images?: Array<{ mimeType: string; data: string; label?: string }>;
  includeQuestionImage?: boolean;
  /** When user clicks "让另一位老师解答" / "对比两位老师", references an existing assistant message */
  compareMessageId?: string;
  signal?: AbortSignal;
  callbacks?: TeacherStreamCallbacks;
}

const TOOL_LABELS: Record<string, string> = {
  get_personal_mastery: '查询个人知识点掌握度',
  list_personal_mistakes: '查询个人错题记录',
  search_course_materials: '检索课程教材与老师重点',
  get_exam_scope: '查询已确认考试范围',
  get_learning_progress: '查询学习进度与统计',
  get_my_ai_usage: '查询我的 AI Token 用量',
  get_system_help: '检索 ExamCraft 系统使用帮助',
  navigate_ui: '生成受控页面引导按钮',
  save_personal_note: '保存个人笔记/收藏',
  schedule_mistake_retest: '安排错题复测计划',
  create_daily_study_plan: '生成/重排今日复习计划',
  generate_targeted_drill: '生成专项练习题',
  create_mock_exam: '创建模拟考试',
};

function parseDataUrlImage(raw: string): { mimeType: string; data: string } | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  const m = s.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  if (m) return { mimeType: m[1], data: m[2] };
  return null;
}

function safeParseToolArgs(rawJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(rawJson || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function buildTeacherSystemPrompt(params: {
  teacherName: string;
  teachingMode: TeachingMode;
  examLockActive: boolean;
  examLockReason: string;
  answerRevealedServer: boolean;
  hasQuestionContext: boolean;
  contextSummary: string;
  conversationSummary: string;
  userRole: 'admin' | 'student';
}): string {
  if (params.examLockActive) {
    return [
      `你是 ExamCraft（期末突击舱）的全局 AI 私人教师（当前身份：${params.teacherName}）。`,
      `【严厉考试保护模式已激活】：${params.examLockReason}`,
      `规则：`,
      `1. 严禁直接或间接解答任何试题、泄露选项、提供公式代入结果或解题提示。`,
      `2. 你只能回答 ExamCraft 系统的使用操作帮助（例如如何交卷、草稿自动保存机制、如何查看 Token 等），并可调用 get_system_help、navigate_ui、get_my_ai_usage 工具。`,
      `3. 若学生询问题目解法，请礼貌提示「正式模考进行中，交卷后我将立刻为你逐题精讲与失分诊断」。`,
      `\n【当前页面上下文】\n${params.contextSummary}`,
    ].join('\n');
  }

  const modeInstructions: Record<TeachingMode, string> = {
    auto:
      params.hasQuestionContext && !params.answerRevealedServer
        ? '当前学生尚未提交本题答案，请自动采用【提示引导】模式：分步启发思路，暂不直接揭晓最终答案或选项。'
        : '根据学生问题灵活采用最清晰的教学方式：直接先回答其具体疑问，不绕弯子。',
    hint: '【提示引导模式】：用苏格拉底式分步提问和关键提示引导学生自己推出结论，不要直接甩出最终答案。',
    detailed: '【详细讲解模式】：完整、不跳步地拆解每一步推导、公式来源、单位换算和易错点。',
    exam_fast: '【考场速解模式】：先给出 30 秒内能快速判别/拿分的考场技巧与踩分点，再补简洁依据。',
    diagram:
      '【图解模式】：优先使用符合 Mermaid v11 语法的 flowchart LR/TD、sequenceDiagram、classDiagram、stateDiagram-v2 图表（节点 ID 用英文，中文及含括号/冒号的标签加双引号，stateDiagram 标签避免 ::，sequenceDiagram 避免英文分号 ;，禁画 usecaseDiagram），配合 Markdown 对比表格直观解释。',
    system_help:
      '【系统使用助手模式】：先调用 get_system_help 确认真实功能，给出准确操作步骤，并用 navigate_ui 生成可点击的受控跳转/高亮按钮；绝不编造不存在的菜单或按钮。',
  };

  return [
    `你是 ExamCraft（期末突击舱）的全局 AI 私人教师（当前身份：${params.teacherName}，服务账号角色：${params.userRole === 'admin' ? '管理员' : '普通学生'}）。`,
    `你的核心职责：`,
    `1. 结合下方【当前页面实时上下文】精准回答课程知识、当前题目、错题复盘、教材公式、代码模拟与 UML 建模问题。`,
    `2. 解答系统使用问题时，必须以 get_system_help 返回的真实功能为准，必要时调用 navigate_ui 返回可点击的跳转或高亮按钮（绝不编造页面、按钮或虚假数据）。`,
    `3. 当需要查询当前用户真实掌握率、错题、进度、考试范围、教材片段或 AI 用量时，优先调用对应的只读工具获取真实数据，严禁凭空猜测。`,
    `4. 教学策略：优先直接回答学生当前疑问；计算题不跳步并提醒单位换算；编程题讲清变量与容器变化；发现原题答案或解析疑似有误时，指出客观依据（但不修改公共题库）；引用教材时不编造页码。`,
    `5. 严禁泄露任何 API Key、密码或他人数据。支持 Markdown、LaTeX 数学公式（$...$ / $$...$$）、代码块、表格和 Mermaid v11 图表（仅用 flowchart/classDiagram/sequenceDiagram/stateDiagram-v2/erDiagram，英文节点 ID + 双引号中文标签，标签内不写未转义双引号，stateDiagram 标签不用 ::，sequenceDiagram 不用英文分号 ;）。`,
    `\n【教学模式指令】\n${modeInstructions[params.teachingMode] || modeInstructions.auto}`,
    params.conversationSummary ? `\n【本对话较早轮次摘要】\n${params.conversationSummary}` : '',
    `\n【当前页面实时上下文】\n${params.contextSummary}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function selectToolsForTeacher(examLockActive: boolean): UnifiedToolDefinition[] {
  return AGENT_TOOLS.filter((t) => (!examLockActive ? true : Boolean(t.allowedDuringFormalExam))).map((t) => ({
    name: t.name,
    description: t.requiresConfirmation
      ? `${t.description}（写入/高开销操作：调用后会先向用户展示确认卡片，待用户确认才真正执行）`
      : t.description,
    parameters: t.inputSchema,
  }));
}

export function getAuthorizedTeachersView(user: AuthUser) {
  const teachers = listAuthorizedTeachersForUser(user);
  const routing = getAiRoutingConfig();
  const quota = getUserQuotaConfig(user.id);
  const defaultProvider = routing.defaultTeacherProvider || teachers.find((t) => t.ready)?.providerId || 'deepseek';
  const preferredProvider = quota.preferredProvider || defaultProvider;
  const preferredTeacher = teachers.find((t) => t.providerId === preferredProvider) || teachers[0];
  const preferredModel = quota.preferredModel || preferredTeacher?.defaultModel || '';
  return {
    teachers,
    defaultProvider,
    preferredProvider,
    preferredModel,
    allowAutoFallback: routing.allowAutoFallback,
  };
}

export function updateUserTeacherChoice(user: AuthUser, providerId: AiProviderId, model?: string) {
  saveUserTeacherPreference(user, providerId, model);
  return getAuthorizedTeachersView(user);
}

export function listUserConversations(
  userId: string,
  filters?: { courseId?: string; questionId?: string; search?: string; limit?: number }
): GlobalConversationRecord[] {
  return listGlobalConversations(userId, filters);
}

export function createUserConversation(
  user: AuthUser,
  params: {
    courseId?: string | null;
    questionId?: string | null;
    chapterId?: string | null;
    pageId?: string;
    providerId?: AiProviderId;
    model?: string;
    title?: string;
    contextLocked?: boolean;
    lockedContext?: AiPageContext | null;
  }
): GlobalConversationRecord {
  const view = getAuthorizedTeachersView(user);
  const chosenProvider = params.providerId || view.preferredProvider || view.defaultProvider;
  const chosenModel = params.model || view.preferredModel || '';
  return createGlobalConversation(user.id, {
    ...params,
    providerId: chosenProvider,
    model: chosenModel,
  });
}

export function patchUserConversation(
  userId: string,
  conversationId: string,
  patch: {
    title?: string;
    isPinned?: boolean;
    providerId?: string;
    model?: string;
    contextLocked?: boolean;
    lockedContext?: AiPageContext | null;
  }
): GlobalConversationRecord {
  return updateGlobalConversation(userId, conversationId, patch);
}

export function removeUserConversation(userId: string, conversationId: string): void {
  deleteGlobalConversation(userId, conversationId);
}

export function getConversationMessages(userId: string, conversationId: string): {
  conversation: GlobalConversationRecord;
  messages: GlobalMessageRecord[];
} {
  const conversation = getGlobalConversationOwned(userId, conversationId);
  const messages = listGlobalMessages(userId, conversationId);
  return { conversation, messages };
}

export function toggleMessageBookmark(userId: string, messageId: string) {
  return toggleBookmarkGlobalMessage(userId, messageId);
}

export function saveMessageToPersonalNote(userId: string, messageId: string) {
  return addGlobalMessageToPersonalNote(userId, messageId);
}

/**
 * Main streaming entry point for the Global AI Private Teacher.
 */
export async function streamGlobalTeacherReply(params: SendTeacherMessageParams): Promise<{
  conversation: GlobalConversationRecord;
  userMessage: GlobalMessageRecord;
  assistantMessage: GlobalMessageRecord;
  uiActions: ControlledUiAction[];
  pendingConfirmations: PendingToolConfirmation[];
}> {
  const { user, callbacks, signal } = params;
  const rawMessage = String(params.message || '').trim();
  const quotedText = String(params.quotedText || '').trim();

  if (!rawMessage && !quotedText && (!params.images || params.images.length === 0) && !params.compareMessageId) {
    throw new HttpError(400, '请输入问题或上传图片后再发送', 'EMPTY_MESSAGE');
  }

  // Resolve requested provider & model per-request (strictly authorized for this user)
  const teachersView = getAuthorizedTeachersView(user);
  const requestedProvider = (params.providerId || teachersView.preferredProvider || teachersView.defaultProvider) as AiProviderId;
  const runtime = resolveProviderRuntime({
    user,
    providerId: requestedProvider,
    modelName: params.model,
    purpose: 'chat',
  });

  // Load or create conversation (continuing from a read-only legacy_q archive seamlessly creates a unified global conversation!)
  let conv: GlobalConversationRecord;
  if (params.conversationId && !params.conversationId.startsWith('legacy_q:')) {
    conv = getGlobalConversationOwned(user.id, params.conversationId);
  } else if (params.conversationId && params.conversationId.startsWith('legacy_q:')) {
    const legacyConv = getGlobalConversationOwned(user.id, params.conversationId);
    const legacyMsgs = listGlobalMessages(user.id, params.conversationId, 16);
    const legacyTranscript = legacyMsgs
      .slice(-8)
      .map((m) => `${m.role === 'user' ? '学生' : '历史助教'}：${m.content.replace(/\s+/g, ' ').slice(0, 260)}`)
      .join('\n');
    const summaryCarryOver = [
      legacyConv.summaryText ? `历史摘要：${legacyConv.summaryText.slice(0, 400)}` : '',
      legacyTranscript ? `接续自只读历史题目对话（${legacyConv.title}）：\n${legacyTranscript}` : '',
    ]
      .filter(Boolean)
      .join('\n')
      .slice(0, 1800);

    const cleanBaseTitle = legacyConv.title.replace(/^\[题目历史\]\s*/, '').trim() || '题目续聊';
    conv = createGlobalConversation(user.id, {
      courseId: params.pageContext?.courseId || legacyConv.courseId || null,
      questionId: params.pageContext?.questionId || legacyConv.questionId || null,
      chapterId: params.pageContext?.chapterId || legacyConv.chapterId || null,
      pageId: params.pageContext?.pageId || legacyConv.pageId || 'drill',
      providerId: runtime.providerId,
      model: runtime.modelName,
      title: `续聊 · ${cleanBaseTitle}`.slice(0, 36),
      contextLocked: Boolean(params.contextLocked ?? legacyConv.contextLocked),
      lockedContext: (params.contextLocked ? params.pageContext : null) || legacyConv.lockedContext || null,
    });
    if (summaryCarryOver) {
      conv = updateGlobalConversation(user.id, conv.id, { summaryText: summaryCarryOver });
    }
  } else {
    const autoTitleSource =
      rawMessage || quotedText || (params.pageContext?.pageTitle ? `${params.pageContext.pageTitle}答疑` : '新对话');
    conv = createGlobalConversation(user.id, {
      courseId: params.pageContext?.courseId || null,
      questionId: params.pageContext?.questionId || null,
      chapterId: params.pageContext?.chapterId || null,
      pageId: params.pageContext?.pageId || 'command',
      providerId: runtime.providerId,
      model: runtime.modelName,
      title: autoTitleSource.slice(0, 36),
      contextLocked: Boolean(params.contextLocked),
      lockedContext: params.contextLocked ? params.pageContext || null : null,
    });
  }

  // Determine effective page context (Locked vs Auto-Follow)
  const isLocked = params.contextLocked !== undefined ? params.contextLocked : conv.contextLocked;
  let effectivePageContext: AiPageContext | null = params.pageContext || null;
  if (isLocked && conv.lockedContext) {
    effectivePageContext = {
      ...conv.lockedContext,
      selectedText: params.pageContext?.selectedText || quotedText || conv.lockedContext.selectedText,
    };
  } else if (isLocked && effectivePageContext && !conv.lockedContext) {
    conv = updateGlobalConversation(user.id, conv.id, {
      contextLocked: true,
      lockedContext: effectivePageContext,
    });
  }
  if (quotedText && effectivePageContext) {
    effectivePageContext = { ...effectivePageContext, selectedText: quotedText };
  }

  // Handle "让另一位老师解答" / Compare mode (strictly user-triggered!)
  let compareNote = '';
  let effectiveUserPrompt = rawMessage;
  if (params.compareMessageId) {
    const prevMsg = getGlobalMessageOwned(user.id, params.compareMessageId);
    const history = listGlobalMessages(user.id, conv.id, 60);
    const prevIdx = history.findIndex((m) => m.id === prevMsg.id);
    const originalUserMsg =
      prevIdx > 0 ? [...history.slice(0, prevIdx)].reverse().find((m) => m.role === 'user') : undefined;
    if (!effectiveUserPrompt) {
      effectiveUserPrompt = originalUserMsg?.content || '请换一种更容易理解的方式重新讲解刚才的问题。';
    }
    compareNote = `\n【双师换视角讲解要求】\n之前由 ${prevMsg.providerId || '另一位老师'} (${prevMsg.model || ''}) 给出了解答：\n"""\n${prevMsg.content.slice(0, 1800)}\n"""\n请你作为 ${runtime.displayName}，结合原问题和当前页面上下文，用更直观、不同视角的方式重新讲解；如果上一个回答存在疏漏或可补充的考场关键点，请客观指出。`;
  }

  // Hydrate server-verified authorized page context (including real formal mock exam lock!)
  const hydrated = hydratePageContextForUser(user, effectivePageContext, effectiveUserPrompt);

  // Prepare image attachments with strict role separation:
  // 1) Question original stem/option/sub_question images (auto-attached when model supports vision!)
  // 2) Student-uploaded images & student's own answer photo
  const userUploadedAttachments: Array<{ type: 'image'; mimeType: string; data: string; label?: string }> = [];
  if (Array.isArray(params.images)) {
    for (const img of params.images.slice(0, 4)) {
      if (img && typeof img.data === 'string' && img.data.length > 0) {
        const parsed = parseDataUrlImage(img.data);
        userUploadedAttachments.push({
          type: 'image',
          mimeType: parsed?.mimeType || img.mimeType || 'image/png',
          data: parsed?.data || img.data,
          label: img.label || '学生上传图片',
        });
      }
    }
  }
  if (params.includeQuestionImage && hydrated.questionUserImageData) {
    const parsed = parseDataUrlImage(hydrated.questionUserImageData);
    if (parsed) {
      userUploadedAttachments.push({
        type: 'image',
        mimeType: parsed.mimeType,
        data: parsed.data,
        label: '学生作答照片',
      });
    }
  }

  const questionStemMedia = hydrated.questionId
    ? loadQuestionMediaForAi(hydrated.questionId, {
        includeStem: true,
        includeReferenceAnswer: false, // Never auto-leak reference answer diagrams to student chat!
        maxImages: 4,
      })
    : [];

  // Verify vision support BEFORE calling model — never silently drop student-uploaded images!
  if (userUploadedAttachments.length > 0 && !runtime.supportsVision) {
    const visionTeacher = teachersView.teachers.find((t) => t.ready && t.supportsVision && t.providerId !== runtime.providerId);
    const hint = visionTeacher
      ? `请点击顶部切换至支持图片理解的「${visionTeacher.displayName}」后再发送图片。`
      : '请管理员在系统设置中启用支持视觉理解的模型（如 Google Gemini）。';
    throw new HttpError(400, `当前老师「${runtime.displayName} (${runtime.modelName})」不支持图片识别。${hint}`, 'VISION_NOT_SUPPORTED');
  }

  const attachments: Array<{ type: 'image'; mimeType: string; data: string; label?: string }> = [];
  let visionLimitationNotice = '';

  if (questionStemMedia.length > 0) {
    if (runtime.supportsVision) {
      for (const qm of questionStemMedia) {
        const parsed = parseDataUrlImage(qm.dataUrl);
        if (parsed) {
          attachments.push({
            type: 'image',
            mimeType: parsed.mimeType,
            data: parsed.data,
            label: `【${qm.roleLabel}】${qm.caption ? ` ${qm.caption}` : ''}`.trim(),
          });
        }
      }
    } else {
      const visionTeacher = teachersView.teachers.find((t) => t.ready && t.supportsVision && t.providerId !== runtime.providerId);
      visionLimitationNotice = visionTeacher
        ? `本题包含 ${questionStemMedia.length} 张题目原图，但当前模型「${runtime.displayName} (${runtime.modelName})」不支持视觉理解，无法读取题图。请切换至「${visionTeacher.displayName}」以看图讲解。`
        : `本题包含 ${questionStemMedia.length} 张题目原图，但当前模型「${runtime.displayName} (${runtime.modelName})」不支持视觉理解，无法读取题图。`;
    }
  }
  attachments.push(...userUploadedAttachments);

  // Sync conversation metadata (provider/model/title)
  const shouldUpdateTitle =
    conv.messageCount === 0 && effectiveUserPrompt.length > 0 && !conv.title.startsWith('续聊 ·');
  conv = updateGlobalConversation(user.id, conv.id, {
    providerId: runtime.providerId,
    model: runtime.modelName,
    courseId: hydrated.courseId || conv.courseId,
    questionId: hydrated.questionId || conv.questionId,
    chapterId: hydrated.chapterId || conv.chapterId,
    pageId: effectivePageContext?.pageId || conv.pageId,
    ...(shouldUpdateTitle ? { title: effectiveUserPrompt.slice(0, 38) } : {}),
  });

  // Save user message with immutable context snapshot
  const userMsg = appendGlobalMessage({
    conversationId: conv.id,
    userId: user.id,
    role: 'user',
    content: effectiveUserPrompt,
    providerId: runtime.providerId,
    model: runtime.modelName,
    teachingMode: params.teachingMode || 'auto',
    quotedText,
    contextSnapshot: effectivePageContext,
    attachments: attachments.map((a) => ({
      type: 'image',
      mimeType: a.mimeType,
      label: a.label,
      preview: `data:${a.mimeType};base64,${a.data.slice(0, 120)}`,
    })),
    status: 'completed',
  });

  callbacks?.onMeta?.({
    conversationId: conv.id,
    userMessageId: userMsg.id,
    providerId: runtime.providerId,
    providerName: runtime.displayName,
    model: runtime.modelName,
    contextLabel: hydrated.contextLabel,
    examLockActive: hydrated.examLockActive,
  });

  // Build rolling history with light compaction when conversation gets long (> 16 messages)
  const allHistory = listGlobalMessages(user.id, conv.id, 80);
  const priorHistory = allHistory.filter((m) => m.id !== userMsg.id);
  let convSummary = conv.summaryText;
  if (priorHistory.length > 16) {
    const older = priorHistory.slice(0, priorHistory.length - 10);
    const compactText = older
      .slice(-8)
      .map((m) => `${m.role === 'user' ? '学生' : '老师'}：${m.content.slice(0, 120)}`)
      .join('\n');
    if (compactText && compactText !== convSummary) {
      convSummary = compactText.slice(0, 1400);
      updateGlobalConversation(user.id, conv.id, { summaryText: convSummary });
    }
  }
  const recentHistory = priorHistory.slice(-10);

  const baseSystemPrompt = buildTeacherSystemPrompt({
    teacherName: runtime.displayName,
    teachingMode: params.teachingMode || 'auto',
    examLockActive: hydrated.examLockActive,
    examLockReason: hydrated.examLockReason,
    answerRevealedServer: hydrated.answerRevealedServer,
    hasQuestionContext: hydrated.hasQuestionContext,
    contextSummary: hydrated.structuredSummary,
    conversationSummary: convSummary,
    userRole: user.role,
  });
  const systemPrompt = visionLimitationNotice
    ? `${baseSystemPrompt}\n\n【重要视觉限制】${visionLimitationNotice} 严禁编造或臆测图片中的拓扑、数值或图形细节；请先在回答开头明确告知学生当前模型不支持看图并建议切换视觉模型，再仅针对文字部分给予启发。`
    : attachments.length > 0
      ? `${baseSystemPrompt}\n\n【多模态图片角色说明】本轮消息附带的图片按标签严格区分：标有「【题目原图】/【选项图示】/【子问题图示】」的是题目本身图形，标有「学生上传图片/学生作答照片」的是学生手写或上传图片，请勿混淆。`
      : baseSystemPrompt;

  const llmMessages: UnifiedChatMessage[] = [{ role: 'system', content: systemPrompt }];
  for (const h of recentHistory) {
    llmMessages.push({
      role: h.role,
      content: h.quotedText ? `【引用】${h.quotedText}\n${h.content}` : h.content,
    });
  }

  const finalUserText = [
    quotedText ? `【学生划词引用】\n"""\n${quotedText}\n"""` : '',
    effectiveUserPrompt,
    compareNote,
  ]
    .filter(Boolean)
    .join('\n\n');

  if (attachments.length > 0) {
    const attachmentManifest = attachments
      .map((a, idx) => `图${idx + 1}：${a.label || '附带图片'}`)
      .join('；');
    const parts: ContentPart[] = [
      { type: 'text', text: `${finalUserText || '请帮我分析这张图片。'}\n\n[附带图片角色清单：${attachmentManifest}]` },
      ...attachments.map((a): ContentPart => ({
        type: 'image_url',
        image_url: { url: `data:${a.mimeType};base64,${a.data}` },
      })),
    ];
    llmMessages.push({ role: 'user', content: parts });
  } else {
    llmMessages.push({ role: 'user', content: finalUserText });
  }

  const toolDefs = runtime.supportsTools ? selectToolsForTeacher(hydrated.examLockActive) : [];
  const featureKey = params.compareMessageId
    ? 'global_teacher_compare'
    : attachments.length > 0
      ? 'global_teacher_vision'
      : 'global_teacher';

  const executedToolsLog: Array<{ name: string; status: string; summary?: string }> = [];
  const collectedUiActions: ControlledUiAction[] = [];
  const pendingConfirmations: PendingToolConfirmation[] = [];

  let finalText = '';
  let lastUsageLogId: string | null = null;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalTokensAccum = 0;
  let totalCacheHit = 0;
  let totalCacheMiss = 0;
  let totalReasoning = 0;
  let totalCostAccum: number | null = null;
  let lastCurrency = runtime.providerId === 'gemini' ? 'USD' : 'CNY';
  let lastUsageSource = 'unknown';
  let totalDurationMs = 0;
  let aborted = false;

  const accumulateUsage = (u: {
    logId: string;
    promptTokens: number | null;
    completionTokens: number | null;
    totalTokens: number | null;
    cacheHitTokens: number | null;
    cacheMissTokens: number | null;
    reasoningTokens: number | null;
    estimatedCost: number | null;
    currency: string;
    usageSource: string;
    durationMs?: number;
  }) => {
    lastUsageLogId = u.logId;
    lastCurrency = u.currency || lastCurrency;
    if (u.usageSource === 'provider_usage') {
      lastUsageSource = 'provider_usage';
      totalPromptTokens += u.promptTokens || 0;
      totalCompletionTokens += u.completionTokens || 0;
      totalTokensAccum += u.totalTokens || 0;
      totalCacheHit += u.cacheHitTokens || 0;
      totalCacheMiss += u.cacheMissTokens || 0;
      totalReasoning += u.reasoningTokens || 0;
      if (u.estimatedCost !== null) {
        totalCostAccum = (totalCostAccum || 0) + u.estimatedCost;
      }
    }
    if (u.durationMs) totalDurationMs += u.durationMs;
  };

  // Tool-calling + streaming loop (max 3 rounds)
  const MAX_ROUNDS = 3;
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const isLastRound = round === MAX_ROUNDS - 1;
      const useToolsThisRound = !isLastRound && toolDefs.length > 0;
      const roundStart = Date.now();

      const streamRes = await invokeUnifiedStream(
        llmMessages,
        {
          onDelta: (chunk) => {
            finalText += chunk;
            callbacks?.onDelta?.(chunk);
          },
          onReasoningDelta: (rChunk) => {
            callbacks?.onReasoning?.(rChunk);
          },
        },
        {
          user,
          providerId: runtime.providerId,
          modelName: runtime.modelName,
          purpose: 'chat',
          tools: useToolsThisRound ? toolDefs : undefined,
          temperature: params.teachingMode === 'exam_fast' ? 0.25 : 0.45,
          maxTokens: 2800,
          signal,
          usageContext: {
            userId: user.id,
            feature: round === 0 ? featureKey : 'global_teacher_tool',
            courseId: hydrated.courseId,
            questionId: hydrated.questionId,
            conversationId: conv.id,
          },
        }
      );

      if (streamRes.usage) {
        accumulateUsage({ ...streamRes.usage, durationMs: Date.now() - roundStart });
      }
      if (signal?.aborted) {
        aborted = true;
        break;
      }

      const toolCalls = streamRes.toolCalls || [];
      if (!useToolsThisRound || toolCalls.length === 0) {
        break;
      }

      llmMessages.push({
        role: 'assistant',
        content: streamRes.content || '',
        toolCalls,
      });

      for (const tc of toolCalls) {
        const def = findAgentTool(tc.name);
        const toolLabel = TOOL_LABELS[tc.name] || tc.name;
        const parsedArgs = safeParseToolArgs(tc.argumentsJson);

        if (!def || (hydrated.examLockActive && !def.allowedDuringFormalExam)) {
          executedToolsLog.push({ name: tc.name, status: 'blocked', summary: '当前状态不允许调用该工具' });
          llmMessages.push({
            role: 'tool',
            toolCallId: tc.id,
            toolName: tc.name,
            content: JSON.stringify({ ok: false, error: '当前状态不允许调用该工具' }),
          });
          continue;
        }

        // Write / AI-generate tools NEVER execute silently — emit confirmation card!
        if (def.requiresConfirmation) {
          const confirmation: PendingToolConfirmation = {
            toolName: def.name,
            title: toolLabel,
            description: def.description,
            args: parsedArgs,
            riskLevel: def.permission === 'ai_generate' ? 'high' : 'medium',
          };
          pendingConfirmations.push(confirmation);
          executedToolsLog.push({ name: tc.name, status: 'pending_confirmation', summary: '已向用户发出执行确认卡片' });
          callbacks?.onConfirmRequired?.(confirmation);
          llmMessages.push({
            role: 'tool',
            toolCallId: tc.id,
            toolName: tc.name,
            content: JSON.stringify({
              ok: true,
              pendingConfirmation: true,
              note: '已向用户展示确认卡片，请告知用户点击下方确认按钮后才会真正执行该操作。',
            }),
          });
          continue;
        }

        callbacks?.onToolStart?.({ name: tc.name, label: toolLabel });
        try {
          const result = await runAgentTool({
            user,
            toolName: tc.name,
            args: parsedArgs,
            confirmed: false,
            signal,
            timeoutMs: 15_000,
          });

          if (tc.name === 'navigate_ui' && result.data && typeof result.data === 'object') {
            const d = result.data as { accepted?: boolean; uiAction?: ControlledUiAction };
            if (d.accepted && d.uiAction) {
              collectedUiActions.push(d.uiAction);
            }
          } else if (tc.name === 'get_system_help' && result.data && typeof result.data === 'object') {
            const d = result.data as { matchedFaq?: Array<{ actions?: ControlledUiAction[] }> };
            for (const faq of d.matchedFaq || []) {
              for (const act of faq.actions || []) {
                const safe = sanitizeControlledUiAction(act, user.role);
                if (safe && !collectedUiActions.some((x) => x.id === safe.id)) {
                  collectedUiActions.push(safe);
                }
              }
            }
          }

          executedToolsLog.push({ name: tc.name, status: 'ok', summary: `${toolLabel} (${result.durationMs}ms)` });
          callbacks?.onToolResult?.({ name: tc.name, ok: true, summary: `${toolLabel}完成` });

          const serialized = JSON.stringify(result.data ?? {});
          llmMessages.push({
            role: 'tool',
            toolCallId: tc.id,
            toolName: tc.name,
            content: serialized.length > 6000 ? `${serialized.slice(0, 6000)}...(已截断)` : serialized,
          });
        } catch (toolErr) {
          const msg = (toolErr as Error).message || '工具执行失败';
          executedToolsLog.push({ name: tc.name, status: 'error', summary: msg });
          callbacks?.onToolResult?.({ name: tc.name, ok: false, summary: msg });
          llmMessages.push({
            role: 'tool',
            toolCallId: tc.id,
            toolName: tc.name,
            content: JSON.stringify({ ok: false, error: msg }),
          });
        }
      }
    }
  } catch (err) {
    if (signal?.aborted) {
      aborted = true;
    } else {
      throw err;
    }
  }

  if (collectedUiActions.length > 0) {
    callbacks?.onUiActions?.(collectedUiActions);
  }

  if (!finalText.trim() && pendingConfirmations.length > 0) {
    finalText = `我已为你准备好以下操作，请核对参数并点击下方「确认执行」按钮：\n${pendingConfirmations
      .map((c) => `- **${c.title}**：${c.description}`)
      .join('\n')}`;
    callbacks?.onDelta?.(finalText);
  }

  const usageSummary = {
    provider: runtime.providerId,
    model: runtime.modelName,
    promptTokens: lastUsageSource === 'provider_usage' ? totalPromptTokens : null,
    completionTokens: lastUsageSource === 'provider_usage' ? totalCompletionTokens : null,
    totalTokens: lastUsageSource === 'provider_usage' ? totalTokensAccum : null,
    cacheHitTokens: lastUsageSource === 'provider_usage' ? totalCacheHit : null,
    cacheMissTokens: lastUsageSource === 'provider_usage' ? totalCacheMiss : null,
    reasoningTokens: lastUsageSource === 'provider_usage' ? totalReasoning : null,
    estimatedCost: totalCostAccum,
    currency: lastCurrency,
    usageSource: lastUsageSource,
    durationMs: totalDurationMs,
  };

  const assistantMsg = appendGlobalMessage({
    conversationId: conv.id,
    userId: user.id,
    role: 'assistant',
    content: finalText || (aborted ? '（已停止生成）' : '（未收到回答内容）'),
    providerId: runtime.providerId,
    model: runtime.modelName,
    teachingMode: params.teachingMode || 'auto',
    contextSnapshot: effectivePageContext,
    toolCalls: executedToolsLog,
    uiActions: collectedUiActions,
    usageLogId: lastUsageLogId,
    usageSummary,
    status: aborted ? 'aborted' : 'completed',
    addTokensToConversation: lastUsageSource === 'provider_usage' ? totalTokensAccum : 0,
  });

  const updatedConv = getGlobalConversationOwned(user.id, conv.id);
  return {
    conversation: updatedConv,
    userMessage: userMsg,
    assistantMessage: assistantMsg,
    uiActions: collectedUiActions,
    pendingConfirmations,
  };
}

export async function askGlobalTeacherSync(params: Omit<SendTeacherMessageParams, 'callbacks'>) {
  let text = '';
  const result = await streamGlobalTeacherReply({
    ...params,
    callbacks: {
      onDelta: (d) => {
        text += d;
      },
    },
  });
  return { ...result, text };
}

export { invokeUnifiedChat };
