import type { AuthUser } from '../../../shared/contracts/index.ts';
import { getAISettings, nowIso, uid } from '../../db.ts';
import { computeStemHash } from '../../services/bankHealth.ts';
import { assertChoiceQuestionValidForVerification } from '../../services/choiceOptionQuality.ts';
import { buildCourseContext } from '../../services/courseContext.ts';
import { assertCourseAccess, canManageCourse } from '../../services/coursePermissions.ts';
import { autoLinkQuestion } from '../../services/kpMatcher.ts';
import { invalidatePastPaperAuditCacheByQuestion } from '../../services/pastPaperCacheInvalidator.ts';
import {
  chatCompletion,
  chatJSON,
  makeAiCacheKey,
  normalizeMermaidReferenceCode,
  QUESTION_TYPE_LABELS,
  STEM_SYSTEM_PROMPT,
} from '../../services/llm.ts';
import { assertQuestionManageable, assertQuestionVisible, HttpError } from '../../services/permissions.ts';
import {
  listQuestionFeedbacksForAdmin,
  resolveQuestionFeedbackByAdmin,
  runAiQuestionQualityGate,
  submitQuestionFeedbackForUser,
  updateQuestionQualityStatusByAdmin,
} from '../../services/questionQuality.ts';
import { buildScopePromptInstruction } from '../../services/scopeEngine.ts';
import { normalizeObjectiveAnswer } from './grading.service.ts';
import {
  deleteQuestionById,
  findCourseNameById,
  findQuestionRowById,
  insertQuestionRecord,
  listVisibleQuestions,
  queryQuestionBankForUser,
  reviewQuestionShareRequest,
  serializeQuestion,
  submitQuestionShareRequest,
  updateCrossCheckStatus,
  updateHumanVerification,
  updateQuestionFields,
} from './question.repository.ts';
import type { GenerateQuestionsInput, QuestionBankFilter, QuestionListFilter, SerializedQuestion, SubQuestionDef } from './question.types.ts';

export function listQuestionsForUser(filter: QuestionListFilter, user?: AuthUser): SerializedQuestion[] {
  if (user) {
    assertCourseAccess(user, filter.courseId);
  }
  return listVisibleQuestions(filter);
}

export function getQuestionBankForUser(user: AuthUser, filter: QuestionBankFilter) {
  return queryQuestionBankForUser(user, filter);
}

export function requestShareQuestionForUser(user: AuthUser, questionId: string) {
  return submitQuestionShareRequest(user, questionId);
}

export function reviewShareQuestionByAdmin(
  admin: AuthUser,
  questionId: string,
  decision: 'approve' | 'reject',
  note?: string
) {
  return reviewQuestionShareRequest(admin, questionId, decision, note);
}

export function reportQuestionFeedback(
  user: AuthUser,
  questionId: string,
  payload: { issueType?: string; description: string; suggestedAnswer?: string }
) {
  return submitQuestionFeedbackForUser(user, questionId, payload);
}

export function getAdminQuestionFeedbacks(admin: AuthUser, filter?: { status?: string; courseId?: string }) {
  return listQuestionFeedbacksForAdmin(admin, filter);
}

export function resolveAdminQuestionFeedback(
  admin: AuthUser,
  feedbackId: string,
  payload: { action: 'correct' | 'verify' | 'disable' | 'dismiss'; answer?: string; explanation?: string; adminNote?: string }
) {
  return resolveQuestionFeedbackByAdmin(admin, feedbackId, payload);
}

export function setAdminQuestionQualityStatus(
  admin: AuthUser,
  questionId: string,
  payload: {
    qualityStatus: 'unverified' | 'ai_reviewed' | 'human_verified' | 'disputed' | 'corrected' | 'disabled';
    answer?: string;
    explanation?: string;
    verifyNote?: string;
  }
) {
  return updateQuestionQualityStatusByAdmin(admin, questionId, payload);
}

export async function generateTargetedQuestions(
  user: AuthUser,
  input: GenerateQuestionsInput
): Promise<SerializedQuestion[]> {
  const {
    courseId,
    type = 'single_choice',
    count = 5,
    difficulty = 'mixed',
    chapterIds = [],
    focusKeyPointsOnly = false,
    customTopic = '',
    specialtyTag = '',
    signal,
  } = input;

  assertCourseAccess(user, courseId);
  const safeCount = Math.max(1, Math.min(12, Number(count) || 5));
  const typeLabel = QUESTION_TYPE_LABELS[type] || '单选题';
  const ctx = buildCourseContext(courseId, {
    user,
    chapterIds: Array.isArray(chapterIds) ? chapterIds : [],
    query: [customTopic, typeLabel, focusKeyPointsOnly ? '重点 必考' : ''].filter(Boolean).join(' '),
    maxTextbookChars: 9000,
  });
  const scopePrompt = buildScopePromptInstruction(courseId, type);

  const formatHint =
    type === 'single_choice'
      ? '每道题必须有 4 个选项（["A. ...", "B. ...", "C. ...", "D. ..."]），answer 只写单个大写字母如 "B"。'
      : type === 'multiple_choice'
        ? '每道题必须有 4~5 个选项（["A. ...", ...]），正确答案包含 2~4 个选项，answer 写字母组合如 "ACD"。'
        : type === 'true_false'
          ? 'options 固定为 ["正确", "错误"]，answer 只能是 "正确" 或 "错误"。'
          : type === 'fill_blank'
            ? '题干用 ______ 标出空位，options 为 []，answer 给出准确填空结果（多个空用分号隔开）。'
            : type === 'modeling'
              ? 'options 为 []，题干给出具体业务场景要求绘制指定UML图（仅限用例图/类图/状态图/活动图/顺序图，严禁组件/部署/包图），referenceDiagramCode 必须提供可渲染的 Mermaid 图源码，rubric 按对象、关系、方向、多重性列采分点。'
              : type === 'material_analysis'
                ? 'options 为 []，stem 为完整背景材料（严禁编造教材原文/政策出处），subQuestions 必须包含 2 个子问（每问含 id, prompt, score: 15, answer, rubric, keywords），answer 为两问综合标准答案。'
                : type === 'code_reading'
                  ? 'options 为 []，stem 包含完整规范的 C++ 代码（无未定义行为、符合 C++11/17 标准，含头文件与 main 函数）并要求写出运行输出结果，answer 写精确输出，explanation 必须含逐行变量/容器状态追踪。'
                  : type === 'code_fill'
                    ? 'options 为 []，stem 包含完整 C++ 代码框架并用 /* ___(1)___ */ 标出 2~4 处填空位，answer 给出每空标准答案，explanation 讲清原理。'
                    : type === 'proof'
                      ? 'options 为 []，stem 给出清晰严密的数学/理论证明命题（明确所有假设条件），answer 给出不跳步的完整严谨证明过程（使用标准 LaTeX 公式），rubric 给出 3~5 条按步骤分配的采分点，commonMistake 指出证明中常见逻辑漏洞或边界遗漏。'
                      : 'options 为 []，answer 给出完整严谨的标准解答（推导过程/代码/分点论述），rubric 给出 3~5 条清晰的采分点。';

  const generated = await chatJSON<{
    questions: Array<{
      difficulty: string;
      stem: string;
      options?: string[];
      answer: string;
      conciseAnswer?: string;
      keywords?: string[];
      memoryTip?: string;
      rubric?: string[];
      explanation: string;
      knowledgePoints?: string[];
      sourceBasis?: string;
      commonMistake?: string;
      referenceDiagramCode?: string;
      subQuestions?: SubQuestionDef[];
    }>;
  }>(
    [
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `请为课程《${ctx.courseName}》精准命制 **${safeCount} 道【${typeLabel}】**（type="${type}"）。
难度要求：${difficulty === 'mixed' ? '基础/中等/拔高合理搭配' : difficulty}。
${focusKeyPointsOnly ? '务必优先围绕「老师划的重点」命题！' : ''}
${customTopic ? `额外指定考点/主题：${customTopic}` : ''}

【严格考试范围约束（必须遵守，超纲题一律作废）】
${scopePrompt || '紧扣已上传课本与老师重点'}

格式约束：
- ${formatHint}
- 所有数学公式使用 $...$ 或 $$...$$，代码使用代码块。
- 每道题必须填写 sourceBasis（依据哪章哪节/老师重点）、commonMistake（易错原因）和 knowledgePoints（优先复用：${ctx.knowledgePointNames.slice(0, 25).join('、') || '自动提炼'}）。

【老师划的重点】
${ctx.keyPointsText || '（无）'}

【往年试题风格参考】
${ctx.pastExamStyleText || '（无）'}

【课本/讲义内容】
${ctx.textbookExcerpt}

严格返回 JSON（注意：生成的题目必须**纯文字自洽**，把所有拓扑连接、路由表、数值或交互过程在题干文字/Markdown 表格中写清楚，禁止出现无配图的“如图所示/见下图”）：
{
  "questions": [
    {
      "difficulty": "easy | medium | hard",
      "stem": "题干内容",
      "options": [],
      "answer": "标准答案",
      "conciseAnswer": "考场精简背诵版（简答/概念题填写，其他可留空）",
      "keywords": ["核心关键词1", "核心关键词2"],
      "memoryTip": "记忆口诀或要点",
      "rubric": ["采分点1", "采分点2"],
      "explanation": "详细解析（含推导过程/逐行追踪/错项排除）",
      "knowledgePoints": ["知识点名称"],
      "sourceBasis": "对应章节或老师重点依据",
      "commonMistake": "常见丢分与易错原因",
      "referenceDiagramCode": "",
      "subQuestions": []
    }
  ]
}`,
      },
    ],
    { maxTokens: 6000, temperature: 0.4, signal, usageContext: { userId: user.id, feature: 'question_generate', courseId } }
  );

  if (signal?.aborted) {
    const abortErr = new Error('任务已取消');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  // Unified AI question ownership policy (applies identically to students AND admins):
  // - General AI generation defaults to course shared AI candidate bank ('course_shared').
  // - Personalized generation (weakness / private_material / mistake) defaults to 'private'.
  // - Users can explicitly choose 'course_shared' or 'private' before generating!
  const isPersonalCustom =
    input.customBasis === 'weakness' || input.customBasis === 'private_material' || input.customBasis === 'mistake';
  const effectivePolicy: 'course_shared' | 'private' =
    input.sharePolicy === 'private' || input.visibilityTarget === 'private'
      ? 'private'
      : input.sharePolicy === 'course_shared' || input.visibilityTarget === 'public'
        ? 'course_shared'
        : isPersonalCustom
          ? 'private'
          : 'course_shared';

  let visibility: 'public' | 'private' | 'pending_review';
  let ownerUserId: string | null;
  if (user.role === 'admin' && input.visibilityTarget === 'pending_review') {
    visibility = 'pending_review';
    ownerUserId = user.id;
  } else if (effectivePolicy === 'private') {
    visibility = 'private';
    ownerUserId = user.id;
  } else {
    visibility = 'public';
    ownerUserId = null;
  }

  const generationScope: 'course_shared' | 'private_custom' =
    effectivePolicy === 'private' ? 'private_custom' : 'course_shared';
  const isSharedCandidate = visibility === 'public' && ownerUserId === null;
  const generationModel = getAISettings().modelName || 'deepseek-chat';
  const targetChapterId = Array.isArray(chapterIds) && chapterIds.length === 1 ? chapterIds[0] : null;
  const now = nowIso();
  const saved: SerializedQuestion[] = [];
  const codeVerStatus = ['code_reading', 'code_fill', 'programming'].includes(type) ? 'pending_verify' : 'not_applicable';

  for (const q of generated.questions || []) {
    if (!q.stem || !q.answer) continue;
    const opts = Array.isArray(q.options) ? q.options : type === 'true_false' ? ['正确', '错误'] : [];

    // Run deterministic quality & dedupe gate BEFORE inserting
    const gate = runAiQuestionQualityGate({
      courseId,
      chapterId: targetChapterId,
      type,
      stem: q.stem,
      options: opts,
      answer: String(q.answer),
      userId: user.id,
      targetShared: isSharedCandidate,
    });
    if (gate.action === 'reject') continue;
    if (gate.action === 'reuse_existing' && gate.existingQuestionId) {
      const existingRow = findQuestionRowById(gate.existingQuestionId);
      if (existingRow) saved.push(serializeQuestion(existingRow));
      continue;
    }

    const id = uid();
    const diff = q.difficulty === 'easy' || q.difficulty === 'hard' ? q.difficulty : 'medium';
    const rubric = Array.isArray(q.rubric) ? q.rubric : [];
    const kps = Array.isArray(q.knowledgePoints) ? q.knowledgePoints : [];
    const tags = ['AI生成', typeLabel, ...(customTopic ? [customTopic] : [])];
    const verifyNote = gate.similarityNote || (isSharedCandidate ? 'AI共享候选题目，待核验' : 'AI生成题目，待人工核验');

    insertQuestionRecord({
      id,
      courseId,
      chapterId: targetChapterId,
      source: 'generated',
      type: gate.normalizedType,
      difficulty: diff,
      stem: q.stem,
      options: opts,
      answer: String(q.answer),
      rubric,
      explanation: q.explanation || '',
      knowledgePoints: kps,
      tags,
      verifiedStatus: 'unverified',
      qualityStatus: 'unverified',
      verifyNote,
      scopeStatus: gate.scopeStatus,
      isAiGenerated: true,
      isSharedCandidate,
      generationScope,
      sourceBasis: q.sourceBasis || 'AI依据课程资料命题',
      commonMistake: q.commonMistake || '',
      subQuestions: Array.isArray(q.subQuestions) ? q.subQuestions : [],
      referenceDiagramCode: normalizeMermaidReferenceCode(q.referenceDiagramCode),
      codeVerificationStatus: codeVerStatus,
      specialtyTag: specialtyTag || '',
      conciseAnswer: q.conciseAnswer || '',
      keywords: Array.isArray(q.keywords) ? q.keywords : [],
      memoryTip: q.memoryTip || '',
      textbookRef: q.sourceBasis || '',
      stemHash: gate.stemHash,
      normalizedFingerprint: gate.fingerprint,
      ownerUserId,
      creatorUserId: user.id,
      visibility,
      generationModel,
      shareStatus: visibility === 'pending_review' ? 'pending_review' : 'none',
      createdAt: now,
    });

    autoLinkQuestion(courseId, id);
    const row = findQuestionRowById(id);
    if (row) saved.push(serializeQuestion(row));
  }

  return saved;
}

export async function generateQuestionDiagram(user: AuthUser, questionId: string): Promise<string> {
  const row = assertQuestionVisible(questionId, user);
  const q = serializeQuestion(row);
  const diagram = await chatCompletion(
    [
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `按题意和参考答案画一张 Mermaid v11 参考图，只返回纯 Mermaid 代码（不要包含说明文字）。
严格遵守：
1. 仅使用 flowchart LR/TD、classDiagram、sequenceDiagram、stateDiagram-v2 或 erDiagram（严禁 usecaseDiagram）。
2. 节点/参与者 ID 使用英文和数字，中文或含括号/冒号/运算符的标签一律用英文双引号包裹（如 A1["fs.seekg(0)"]），标签内禁止未转义英文双引号，换行用 <br/>。
3. 用例图用 flowchart LR：参与者和用例使用无向实线关联，«include» 从基础用例指向被包含用例，«extend» 从扩展用例指向基础用例。
4. stateDiagram-v2 转换标签禁止出现双冒号 ::（如 C++ ios::ate 请写 ios_ate 或 ios∶∶ate）；sequenceDiagram 消息文本禁止出现英文分号 ;。
5. 不得输出样式初始化指令 %%{init:...}%%、click 链接或 HTML 脚本。
题目：${q.stem}
答案：${q.answer}
解析：${q.explanation}`,
      },
    ],
    { temperature: 0.2, maxTokens: 3000, usageContext: { feature: 'question_diagram', courseId: q.courseId, questionId: q.id } }
  );
  const code = diagram.match(/\x60{3}(?:mermaid)?\s*([\s\S]*?)\x60{3}/i)?.[1]?.trim() || diagram.trim();
  if (!/^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(-v2)?|erDiagram)\b/.test(code) || /\x60{3}|%%\{|^\s*click\s/im.test(code)) {
    throw new HttpError(502, '未生成有效的图表，请重试', 'INVALID_DIAGRAM');
  }
  return code;
}

export async function generateVariantQuestion(
  user: AuthUser,
  questionId: string,
  signal?: AbortSignal
): Promise<SerializedQuestion> {
  const row = assertQuestionVisible(questionId, user);
  if (signal?.aborted) {
    const abortErr = new Error('任务已取消');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const ownerUserId = user.id; // Variant questions default to personal bank; user can submit to share
  const generationModel = getAISettings().modelName || 'deepseek-chat';
  const orig = serializeQuestion(row);
  assertCourseAccess(user, orig.courseId);
  const courseName = findCourseNameById(orig.courseId);

  const variant = await chatJSON<{
    stem: string;
    options?: string[];
    answer: string;
    rubric?: string[];
    explanation: string;
    knowledgePoints?: string[];
    commonMistake?: string;
  }>(
    [
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `请基于下面这道《${courseName}》的原题，命制 **1 道考察同一核心知识点但改变数值、条件或角度的同类变式巩固题**。
保持题型为 "${orig.type}"（${QUESTION_TYPE_LABELS[orig.type] || orig.type}），难度为 "${orig.difficulty}"。

【原题题干】
${orig.stem}

【原题选项】
${orig.options.join('\n') || '无'}

【原题答案与知识点】
答案：${orig.answer}
知识点：${orig.knowledgePoints.join('、')}

严格返回 JSON（注意：生成的题目必须**纯文字自洽**，把所有拓扑连接、路由表、数值或交互过程在题干文字/Markdown 表格中写清楚，禁止出现无配图的“如图所示/见下图”）：
{
  "stem": "新变式题题干（公式用 $...$）",
  "options": [],
  "answer": "标准答案",
  "rubric": ["采分点1", "采分点2"],
  "explanation": "完整解析，并指出与原题的联系与区别",
  "knowledgePoints": ${JSON.stringify(orig.knowledgePoints)},
  "commonMistake": "本题易错点"
}`,
      },
    ],
    { signal, usageContext: { userId: user.id, feature: 'mistake_variant', courseId: orig.courseId, questionId: orig.id } }
  );

  const id = uid();
  const variantOpts = Array.isArray(variant.options) ? variant.options : orig.type === 'true_false' ? ['正确', '错误'] : [];
  const variantGate = runAiQuestionQualityGate({
    courseId: orig.courseId,
    chapterId: orig.chapterId,
    type: orig.type,
    stem: variant.stem,
    options: variantOpts,
    answer: String(variant.answer),
    userId: user.id,
    targetShared: false,
  });
  if (variantGate.action === 'reject') {
    throw new HttpError(422, variantGate.rejectReason || 'AI 生成的变式题未通过结构校验，请重试', 'CHOICE_STRUCTURE_INVALID');
  }
  insertQuestionRecord({
    id,
    courseId: orig.courseId,
    chapterId: orig.chapterId,
    source: 'variant',
    type: orig.type,
    difficulty: orig.difficulty,
    stem: variant.stem,
    options: variantOpts,
    answer: String(variant.answer),
    rubric: Array.isArray(variant.rubric) ? variant.rubric : [],
    explanation: variant.explanation || '',
    knowledgePoints: Array.isArray(variant.knowledgePoints) ? variant.knowledgePoints : orig.knowledgePoints,
    tags: ['AI变式题', '错题变式巩固'],
    verifiedStatus: 'unverified',
    qualityStatus: 'unverified',
    verifyNote: 'AI变式题，待人工核验',
    scopeStatus: orig.scopeStatus || 'in_scope',
    isAiGenerated: true,
    isSharedCandidate: false,
    generationScope: 'private_custom',
    sourceBasis: '基于原题变式生成',
    commonMistake: variant.commonMistake || orig.commonMistake || '',
    specialtyTag: orig.specialtyTag || '',
    stemHash: variantGate.stemHash,
    normalizedFingerprint: variantGate.fingerprint,
    ownerUserId,
    creatorUserId: user.id,
    visibility: 'private',
    generationModel,
    originQuestionId: orig.id,
    createdAt: nowIso(),
  });

  autoLinkQuestion(orig.courseId, id);
  const saved = findQuestionRowById(id);
  if (!saved) throw new HttpError(500, '变式题保存失败', 'INTERNAL_ERROR');
  return serializeQuestion(saved);
}

export function createManualQuestionForUser(
  user: AuthUser,
  courseId: string,
  payload: {
    type?: string;
    difficulty?: string;
    chapterId?: string | null;
    stem?: string;
    options?: string[];
    answer?: string;
    explanation?: string;
    knowledgePoints?: string[];
    tags?: string[];
    visibility?: 'public' | 'private';
    conciseAnswer?: string;
  }
): SerializedQuestion {
  assertCourseAccess(user, courseId);
  const stem = String(payload.stem || '').trim();
  if (!stem) throw new HttpError(400, '题干不能为空', 'VALIDATION_ERROR');
  const type = String(payload.type || 'single_choice').trim();
  const answer = String(payload.answer || '').trim();
  const options = Array.isArray(payload.options)
    ? payload.options.map((o) => String(o ?? '').trim())
    : type === 'true_false'
      ? ['正确', '错误']
      : [];

  if (type === 'single_choice' || type === 'multiple_choice') {
    assertChoiceQuestionValidForVerification({ type, stem, options, answer }, '手动新增选择题');
  }

  const isPublic = user.role === 'admin' && payload.visibility === 'public';
  const id = uid();
  insertQuestionRecord({
    id,
    courseId,
    chapterId: payload.chapterId || null,
    source: 'manual',
    type,
    difficulty: payload.difficulty === 'easy' || payload.difficulty === 'hard' ? payload.difficulty : 'medium',
    stem,
    options,
    answer,
    rubric: [],
    explanation: String(payload.explanation || '').trim(),
    knowledgePoints: Array.isArray(payload.knowledgePoints) ? payload.knowledgePoints.map(String) : [],
    tags: Array.isArray(payload.tags) ? payload.tags.map(String) : ['手动录入'],
    verifiedStatus: isPublic ? 'human_verified' : 'unverified',
    qualityStatus: isPublic ? 'human_verified' : 'unverified',
    verifyNote: isPublic ? '管理员手动录入' : '学生私人录入',
    scopeStatus: 'in_scope',
    isAiGenerated: false,
    sourceBasis: '手动新增',
    commonMistake: '',
    conciseAnswer: String(payload.conciseAnswer || '').trim(),
    stemHash: computeStemHash(stem),
    ownerUserId: isPublic ? null : user.id,
    creatorUserId: user.id,
    visibility: isPublic ? 'public' : 'private',
    createdAt: nowIso(),
  });

  // Automatically link to course knowledge points on manual creation
  autoLinkQuestion(courseId, id);
  const saved = findQuestionRowById(id);
  if (!saved) throw new HttpError(500, '题目保存失败', 'INTERNAL_ERROR');
  return serializeQuestion(saved);
}

export function updateQuestionByAdmin(questionId: string, fields: Record<string, unknown>): SerializedQuestion {
  const existing = findQuestionRowById(questionId);
  if (!existing) throw new HttpError(404, '题目不存在', 'NOT_FOUND');
  const nextType = typeof fields.type === 'string' ? fields.type : String(existing.type);
  const nextStem = typeof fields.stem === 'string' ? fields.stem : String(existing.stem || '');
  const nextOptions = Array.isArray(fields.options) ? fields.options : existing.options_json;
  const nextAnswer = typeof fields.answer === 'string' ? fields.answer : String(existing.answer || '');

  if (
    (nextType === 'single_choice' || nextType === 'multiple_choice') &&
    (fields.type !== undefined || fields.options !== undefined || fields.answer !== undefined || fields.stem !== undefined)
  ) {
    assertChoiceQuestionValidForVerification(
      { type: nextType, stem: nextStem, options: nextOptions, answer: nextAnswer },
      '保存选择题修改'
    );
  }

  const updated = updateQuestionFields(questionId, fields);
  if (!updated) throw new HttpError(404, '题目不存在', 'NOT_FOUND');
  invalidatePastPaperAuditCacheByQuestion(questionId, String(updated.course_id));
  // Auto-link only if question does not already have confirmed links (strictly preserves manual confirmations)
  autoLinkQuestion(String(updated.course_id), questionId, { skipIfConfirmed: true });
  return serializeQuestion(updated);
}

export async function verifyQuestionByAdmin(
  questionId: string,
  params: { answer?: string; explanation?: string; verifyNote?: string; regenerateExplanation?: boolean }
): Promise<SerializedQuestion> {
  const row = findQuestionRowById(questionId);
  if (!row) throw new HttpError(404, '题目不存在', 'NOT_FOUND');
  const q = serializeQuestion(row);

  const nextAnswer = params.answer !== undefined && params.answer.trim() ? params.answer.trim() : q.answer;
  assertChoiceQuestionValidForVerification(
    { type: q.type, stem: q.stem, options: q.options, answer: nextAnswer },
    '标记人工已核验'
  );
  let nextExplanation = params.explanation !== undefined ? params.explanation : q.explanation;

  if (params.regenerateExplanation) {
    const courseName = findCourseNameById(q.courseId);
    nextExplanation = await chatCompletion(
      [
        { role: 'system', content: STEM_SYSTEM_PROMPT },
        {
          role: 'user',
          content: `下面这道《${courseName}》题目的标准答案已经过人工/权威题库核验，确定为：**${nextAnswer}**。
请你严格基于这个**已核验的标准答案**，重新编写清晰、严谨、步骤完整的推导与解析。

【题干】
${q.stem}

【选项】
${q.options.join('\n') || '无'}

【已核验标准答案】
${nextAnswer}`,
        },
      ],
      { temperature: 0.25, maxTokens: 2048, usageContext: { feature: 'question_verify', courseId: q.courseId, questionId: q.id } }
    );
  }

  const updated = updateHumanVerification(
    q.id,
    nextAnswer,
    nextExplanation,
    (params.verifyNote || '已人工/搜题软件核验').trim() || '已人工/搜题软件核验'
  );
  if (!updated) throw new HttpError(404, '题目不存在', 'NOT_FOUND');
  invalidatePastPaperAuditCacheByQuestion(q.id, q.courseId);
  return serializeQuestion(updated);
}

export async function crossCheckQuestion(user: AuthUser, questionId: string) {
  const row = assertQuestionVisible(questionId, user);
  const q = serializeQuestion(row);
  const settings = getAISettings();
  const verifierModel = settings.verifierModelName || settings.modelName;

  const blindSolve = await chatJSON<{
    independentAnswer: string;
    derivationMarkdown: string;
    confidence: 'high' | 'medium' | 'low';
  }>(
    [
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `请作为独立审题专家，从零开始严谨求解下面这道【${QUESTION_TYPE_LABELS[q.type] || q.type}】。
若是单选题，independentAnswer 只写单个字母（如 "B"）；多选题写字母组合（如 "ABC"）；判断题写 "正确" 或 "错误"。

【题干】
${q.stem}

【选项】
${q.options.join('\n') || '无'}

严格返回 JSON（注意：生成的题目必须**纯文字自洽**，把所有拓扑连接、路由表、数值或交互过程在题干文字/Markdown 表格中写清楚，禁止出现无配图的“如图所示/见下图”）：
{
  "independentAnswer": "你的独立计算最终答案",
  "derivationMarkdown": "你的完整验算步骤（Markdown + LaTeX）",
  "confidence": "high | medium | low"
}`,
      },
    ],
    {
      temperature: 0.1,
      maxTokens: 3000,
      overrideSettings: { modelName: verifierModel },
      cacheKey: makeAiCacheKey('cross_check', { qId: q.id, model: verifierModel, stem: q.stem }),
      cachePurpose: 'question_cross_check',
      usageContext: { feature: 'question_verify', courseId: q.courseId, questionId: q.id },
    }
  );

  let consistent = false;
  let comparisonSummary = '';

  if (['single_choice', 'multiple_choice', 'true_false'].includes(q.type)) {
    const a1 = normalizeObjectiveAnswer(q.type, q.answer);
    const a2 = normalizeObjectiveAnswer(q.type, blindSolve.independentAnswer);
    consistent = a1 === a2;
    comparisonSummary = consistent
      ? `独立复核模型（${verifierModel}）盲测结果为 **${a2}**，与原答案 **${a1}** 完全一致。`
      : `⚠️ 存在分歧！原答案为 **${a1}**，独立复核模型（${verifierModel}）盲测结果为 **${a2}**，建议人工核实！`;
  } else {
    const judge = await chatJSON<{ isEquivalent: boolean; summary: string }>(
      [
        { role: 'system', content: STEM_SYSTEM_PROMPT },
        {
          role: 'user',
          content: `请比对同一道题的【原答案】与【独立复核答案】在数学/逻辑上是否本质等价一致。
【原答案】
${q.answer}

【独立复核答案】
${blindSolve.independentAnswer}

严格返回 JSON（注意：生成的题目必须**纯文字自洽**，把所有拓扑连接、路由表、数值或交互过程在题干文字/Markdown 表格中写清楚，禁止出现无配图的“如图所示/见下图”）：{ "isEquivalent": true, "summary": "简明对比结论" }`,
        },
      ],
      { temperature: 0.1, maxTokens: 800, usageContext: { feature: 'question_verify', courseId: q.courseId, questionId: q.id } }
    );
    consistent = Boolean(judge.isEquivalent);
    comparisonSummary = consistent
      ? `✅ 独立复核（${verifierModel}）结论一致：${judge.summary}`
      : `⚠️ 独立复核（${verifierModel}）发现分歧：${judge.summary}`;
  }

  const nextStatus = consistent ? 'ai_consistent' : 'ai_conflict';
  const note = `${comparisonSummary}\n\n**独立验算过程**：\n${blindSolve.derivationMarkdown}`;

  const canPersistToBank = user.role === 'admin' || (row.owner_user_id && String(row.owner_user_id) === user.id);
  let resultQuestion: SerializedQuestion = {
    ...q,
    verifiedStatus: nextStatus as SerializedQuestion['verifiedStatus'],
    verifyNote: note,
  };
  if (canPersistToBank) {
    const updated = updateCrossCheckStatus(q.id, nextStatus, note);
    if (updated) resultQuestion = serializeQuestion(updated);
  }

  return {
    question: resultQuestion,
    persistedToSharedBank: Boolean(canPersistToBank),
    consistent,
    independentAnswer: blindSolve.independentAnswer,
    verifierModel,
    comparisonSummary,
    derivationMarkdown: blindSolve.derivationMarkdown,
  };
}

export async function lookupExternalTiku(user: AuthUser, questionId: string) {
  const row = assertQuestionVisible(questionId, user);
  const q = serializeQuestion(row);
  const settings = getAISettings();
  if (!settings.externalTikuUrl) {
    throw new HttpError(400, '尚未配置外部题库查题接口（可在左下角「AI 设置 -> 进阶」中配置）。', 'BAD_REQUEST');
  }

  const typeCodeMap: Record<string, number> = {
    single_choice: 0,
    multiple_choice: 1,
    fill_blank: 2,
    true_false: 3,
    short_answer: 4,
    analysis: 4,
    calculation: 4,
    programming: 4,
    modeling: 4,
    material_analysis: 4,
    code_reading: 4,
    code_fill: 2,
    proof: 4,
  };

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (settings.externalTikuToken) headers.Authorization = `Bearer ${settings.externalTikuToken}`;

  const resp = await fetch(settings.externalTikuUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      question: q.stem.replace(/\$+/g, ''),
      options: q.options,
      type: typeCodeMap[q.type] ?? 0,
    }),
  });

  const text = await resp.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // keep raw
  }
  if (!resp.ok) {
    throw new HttpError(502, `外部题库接口返回异常 (${resp.status}): ${text.slice(0, 200)}`, 'UPSTREAM_ERROR');
  }
  return { ok: true, result: parsed };
}

export function deleteQuestionForUser(user: AuthUser, questionId: string): void {
  assertQuestionManageable(questionId, user);
  deleteQuestionById(questionId);
  invalidatePastPaperAuditCacheByQuestion(questionId);
}
