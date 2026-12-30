import { Router } from 'express';
import { db, uid, nowIso, safeJsonParse, withDbRetry } from '../db.ts';
import { getReqUserId } from '../shared/authContext.ts';
import {
  chatCompletion,
  streamChatCompletion,
  QUESTION_TYPE_LABELS,
  STEM_SYSTEM_PROMPT,
  type ChatMessage,
} from '../services/llm.ts';
import { retrieveTopChunks, splitTextIntoChunks, truncateText, type TextChunk } from '../services/retrieval.ts';
import { detectCourseProfile } from '../services/courseProfiles.ts';
import { AiQuotaExceededError, type RecordedUsageSummary } from '../services/aiMetering.ts';
import { assertQuestionVisible, requireAuthUser } from '../services/permissions.ts';
import { assertCourseAccess } from '../services/coursePermissions.ts';
import { getShanghaiDate } from '../services/time.ts';

const router = Router();

export type TutorMode = 'hint' | 'detailed' | 'exam_fast';

function getQuickPromptsForQuestion(qType: string, profileKey: string, answerRevealed: boolean): Array<{ label: string; prompt: string; category: string }> {
  const general: Array<{ label: string; prompt: string; category: string }> = [
    { label: '这道题考什么？', prompt: '这道题核心考察什么知识点和考法？', category: '通用' },
    ...(answerRevealed
      ? [{ label: '为什么我错了？', prompt: '请结合我的作答和标准答案，指出我错在哪里、哪里理解有偏差？', category: '通用' }]
      : [{ label: '给我第一步思路提示', prompt: '先不要直接告诉我答案，请给我解题的第一步切入点提示。', category: '通用' }]),
    { label: '逐步讲解', prompt: '请按清晰步骤逐步讲解这道题的完整思路，不要跳步。', category: '通用' },
    { label: '用大白话解释', prompt: '请用最通俗的大白话和生活化类比解释这道题的核心原理。', category: '通用' },
    ...(qType === 'single_choice' || qType === 'multiple_choice'
      ? [{ label: '其他选项为什么错？', prompt: '请逐一分析每个干扰选项为什么不对，指出它们的出题陷阱。', category: '通用' }]
      : []),
    { label: '有没有更简单的方法？', prompt: '在考场上这道题有没有更快速、更不容易算错/写错的解法？', category: '通用' },
    { label: '总结解题套路', prompt: '请帮我总结这类题目的通用解题模板与必避易错坑。', category: '通用' },
    { label: '再出一道类似题', prompt: '请现场出一道考察同一核心考点的同类变式练习题让我检验一下（先隐藏答案或最后给解析）。', category: '通用' },
  ];

  const specialized: Array<{ label: string; prompt: string; category: string }> = [];

  if (qType === 'calculation') {
    specialized.push(
      { label: '公式从哪里来？', prompt: '这道计算题用到的核心公式是怎么来的？它的适用前提条件是什么？', category: '计算' },
      { label: '每一步详细展开', prompt: '请把本题的每一步数学推导和数值计算完整展开，不能省略任何中间步。', category: '计算' },
      { label: '为什么代入这个数？', prompt: '请详细解释公式中每个变量的物理/数学含义，以及为什么代入题目中的这些数值。', category: '计算' },
      { label: '检查单位换算', prompt: '请专门帮我核对本题涉及的所有单位换算（如 bit/Byte、kbps/Mbps、ms/s、1000 vs 1024）和常见数量级坑。', category: '计算' },
      { label: '有没有快速计算方法？', prompt: '考场时间紧张时，这类计算题有没有快速估算或巧算技巧？', category: '计算' }
    );
  }

  if (['code_reading', 'code_fill', 'programming'].includes(qType) || profileKey === 'stl') {
    specialized.push(
      { label: '逐行解释代码', prompt: '请逐行解释这段 C++/STL 代码的语法和底层行为。', category: '代码' },
      { label: '模拟程序运行过程', prompt: '请像调试器一样一步一步模拟这段程序的完整执行流程。', category: '代码' },
      { label: '展示变量变化', prompt: '请用 Markdown 表格列出程序执行过程中每个关键变量的值变化过程。', category: '代码' },
      { label: '展示容器内容变化', prompt: '请用表格或图示展示 STL 容器内容及迭代器位置在每一步操作后的变化。', category: '代码' },
      { label: '为什么输出这个结果？', prompt: '请重点解释最终为什么会输出这个结果，容易误判的点在哪里？', category: '代码' },
      { label: '修改某行代码会怎样？', prompt: '如果把本题关键的一两行代码改一下（例如换容器、改迭代器失效场景或改模板参数），运行结果会怎样变化？', category: '代码' }
    );
  }

  if (qType === 'modeling' || profileKey === 'uml') {
    specialized.push(
      { label: '为什么使用这种关系？', prompt: '请解释本题中为什么使用这种 UML 关系（如泛化/实现/关联/聚合/组合/依赖/include/extend），换一种行不行？', category: 'UML' },
      { label: '箭头方向如何判断？', prompt: '请重点教我怎么判断这类 UML 图中的箭头方向和实线/虚线区别，避免画反丢分。', category: 'UML' },
      { label: '如何判断多重性？', prompt: '请结合业务场景详细解释对象/类之间多重性（1、0..1、0..*、1..*）该怎么推出来。', category: 'UML' },
      { label: '一步步教我建模', prompt: '请按“找参与者/类 → 定属性方法 → 判关系方向 → 标多重性”四步教我从零画出这道建模题。', category: 'UML' }
    );
  }

  if (qType === 'material_analysis' || profileKey === 'xisixiang') {
    specialized.push(
      { label: '提炼核心关键词', prompt: '请从标准答案中提炼出考场阅卷最核心的采分关键词（5~8个）。', category: '背诵' },
      { label: '如何快速记忆？', prompt: '请帮我设计一个好记的口诀或逻辑主线，方便考前快速背下来。', category: '背诵' },
      { label: '考试应该怎么写？', prompt: '请示范在考场上如何分点组织答案（总起 + 结合材料分点 + 总结），拿满采分点。', category: '背诵' },
      { label: '哪些是必拿分点？', prompt: '请按重要程度标出这道题的必拿分采分点，以及容易漏写丢分的地方。', category: '背诵' }
    );
  }

  if (qType === 'proof' || profileKey === 'optimization') {
    specialized.push(
      { label: '证明突破口怎么想？', prompt: '请告诉我这道证明/推导题最核心的切入点与思路链条（为什么第一步要这样构造？）。', category: '证明/优化' },
      { label: '哪些前提条件不可或缺？', prompt: '请逐一拆解本题用到的前提假设（如凸性、L-光滑性、对称正定、独立同分布等），并说明去掉某个假设会有什么反例？', category: '证明/优化' },
      { label: '每一步放缩/配方展开', prompt: '请把本题中的每一处不等式放缩、内积展开、配方或链式法则逐行展开，不能跳步。', category: '证明/优化' },
      { label: '结合几何直觉理解', prompt: '请结合几何图像/等高线/切平面/投影直觉，帮我直观理解为什么这个结论或算法更新式成立。', category: '证明/优化' },
      { label: '有没有反例或易错坑？', prompt: '请指出这类优化/证明题在考场上最容易忽略的边界情况（如步长边界、不可微点、非正定 Hessian、s=0）与经典反例。', category: '证明/优化' }
    );
  }

  return [...specialized, ...general];
}

function buildQuestionRagContext(params: {
  questionRow: Record<string, unknown>;
  courseRow: Record<string, unknown>;
  userId: string;
  userQuery: string;
  quotedText: string;
  answerRevealed: boolean;
  userAnswerOverride?: string;
  latestFeedbackOverride?: string;
}) {
  const { questionRow, courseRow, userId, userQuery, quotedText, answerRevealed } = params;
  const courseId = String(courseRow.id);
  const questionId = String(questionRow.id);
  const courseName = String(courseRow.name);
  const qType = String(questionRow.type || 'short_answer');
  const options = safeJsonParse<string[]>(String(questionRow.options_json || '[]'), []);
  const rubric = safeJsonParse<string[]>(String(questionRow.rubric_json || '[]'), []);
  const subQuestions = safeJsonParse<Array<{ id: string; prompt: string; score: number; answer: string; rubric?: string[]; keywords?: string[] }>>(
    String(questionRow.sub_questions_json || '[]'),
    []
  );
  const rawKpNames = safeJsonParse<string[]>(String(questionRow.knowledge_points_json || '[]'), []);

  // Fetch linked knowledge points with summaries & formulas
  const linkedKps = db
    .prepare(`
      SELECT kp.name, kp.summary, kp.formulas, kp.importance, kp.chapter_id
      FROM question_knowledge_points qkp
      JOIN knowledge_points kp ON qkp.kp_id = kp.id
      WHERE qkp.question_id = ? AND qkp.status IN ('confirmed', 'pending_review')
      ORDER BY qkp.confidence DESC
      LIMIT 6
    `)
    .all(questionId) as Array<{ name: string; summary: string; formulas: string; importance: string; chapter_id: string | null }>;

  const kpNames = linkedKps.length > 0 ? linkedKps.map((k) => k.name) : rawKpNames;

  // Fetch user's latest attempt on this question if not explicitly supplied
  const lastAttempt = db
    .prepare(`
      SELECT qa.is_correct, qa.earned_score, qa.max_score, qa.grading_status, qa.attempted_at,
             COALESCE(ei.user_answer, '') AS user_answer,
             COALESCE(ei.ai_feedback_markdown, '') AS ai_feedback_markdown
      FROM question_attempts qa
      LEFT JOIN exam_items ei ON qa.exam_item_id = ei.id
      WHERE qa.user_id = ? AND qa.question_id = ?
      ORDER BY qa.attempted_at DESC
      LIMIT 1
    `)
    .get(userId, questionId) as Record<string, unknown> | undefined;

  const userAnswerText =
    params.userAnswerOverride !== undefined
      ? params.userAnswerOverride
      : lastAttempt
      ? String(lastAttempt.user_answer || '')
      : '';
  const feedbackText =
    params.latestFeedbackOverride?.trim() || (lastAttempt ? String(lastAttempt.ai_feedback_markdown || '').trim() : '');

  // Targeted BM25 retrieval over key_points materials + relevant chapters (strictly capped to control tokens!)
  const queryTerms = [String(questionRow.stem || '').slice(0, 300), kpNames.join(' '), quotedText.slice(0, 200), userQuery.slice(0, 200)]
    .filter(Boolean)
    .join(' ');

  const keyPointMats = db
    .prepare("SELECT title, raw_text FROM materials WHERE course_id = ? AND category IN ('key_points', 'question_types') ORDER BY created_at DESC LIMIT 6")
    .all(courseId) as Array<{ title: string; raw_text: string }>;

  const kpChunks: TextChunk[] = [];
  for (const m of keyPointMats) {
    kpChunks.push(...splitTextIntoChunks(`老师重点·${m.title}`, m.raw_text, 800));
  }
  const topKpChunks = retrieveTopChunks(kpChunks, queryTerms, 2, 1400);

  // Textbook chapters: prioritize question's own chapter or linked KP chapters, then course chapters
  const preferredChapterIds = new Set<string>();
  if (questionRow.chapter_id) preferredChapterIds.add(String(questionRow.chapter_id));
  for (const k of linkedKps) {
    if (k.chapter_id) preferredChapterIds.add(k.chapter_id);
  }

  const chapters = db
    .prepare('SELECT id, title, content, guide_markdown FROM chapters WHERE course_id = ? ORDER BY idx ASC')
    .all(courseId) as Array<{ id: string; title: string; content: string; guide_markdown: string }>;

  const textbookChunks: TextChunk[] = [];
  const orderedChapters = [
    ...chapters.filter((c) => preferredChapterIds.has(c.id)),
    ...chapters.filter((c) => !preferredChapterIds.has(c.id)),
  ].slice(0, 12);

  for (const ch of orderedChapters) {
    const srcText = ch.guide_markdown && ch.guide_markdown.length > 100 ? `${ch.guide_markdown}\n\n${ch.content}` : ch.content;
    textbookChunks.push(...splitTextIntoChunks(`章节·${ch.title}`, truncateText(srcText, 5000), 900));
  }
  const topTextbookChunks = retrieveTopChunks(textbookChunks, queryTerms, 2, 1600);

  const kpBlock =
    linkedKps.length > 0
      ? linkedKps
          .map(
            (k) =>
              `- **${k.name}**${k.importance === 'high' ? '（高频必考）' : ''}：${k.summary || '见题干'}${
                k.formulas ? `｜核心公式：${k.formulas}` : ''
              }`
          )
          .join('\n')
      : kpNames.join('、') || '（暂无已关联知识点）';

  const questionContextLines = [
    `【当前课程】${courseName}`,
    `【题型与难度】${QUESTION_TYPE_LABELS[qType] || qType}（难度：${questionRow.difficulty || 'medium'}）`,
    `【完整题干】\n${String(questionRow.stem || '')}`,
  ];

  if (options.length > 0) {
    questionContextLines.push(`【题目选项】\n${options.join('\n')}`);
  }
  if (subQuestions.length > 0) {
    questionContextLines.push(
      `【子问题】\n${subQuestions.map((sq, i) => `(${i + 1}) ${sq.prompt}（${sq.score} 分）`).join('\n')}`
    );
  }
  if (userAnswerText.trim()) {
    const scoreTag =
      lastAttempt && answerRevealed
        ? `（最近批改：${lastAttempt.is_correct ? '正确' : '错误'}，得分 ${lastAttempt.earned_score ?? '-'}/${lastAttempt.max_score ?? '-'}）`
        : '';
    questionContextLines.push(`【用户本次作答】${scoreTag}\n${userAnswerText.trim()}`);
  }
  if (feedbackText && answerRevealed) {
    questionContextLines.push(`【最近批改反馈与失分原因】\n${feedbackText.slice(0, 1200)}`);
  }

  if (answerRevealed) {
    questionContextLines.push(`【已公开的标准答案】\n${String(questionRow.answer || '（未提供）')}`);
    if (questionRow.explanation) {
      questionContextLines.push(`【详细解析】\n${truncateText(String(questionRow.explanation), 2200)}`);
    }
    if (rubric.length > 0) {
      questionContextLines.push(`【评分标准/采分点】\n${rubric.map((r, i) => `${i + 1}. ${r}`).join('\n')}`);
    }
    if (questionRow.common_mistake) {
      questionContextLines.push(`【常见易错点】${String(questionRow.common_mistake)}`);
    }
    if (questionRow.verified_status && questionRow.verified_status !== 'unverified') {
      questionContextLines.push(
        `【AI 独立复核状态】${String(questionRow.verified_status)}\n${truncateText(String(questionRow.verify_note || ''), 900)}`
      );
    }
  } else {
    questionContextLines.push(
      `【重要提示】用户当前尚未提交本题或尚未查看标准答案！请绝对不要直接泄露出最终选项或最终数值答案，而是循循善诱地给出思路、公式前提、关键突破口或分步引导。`
    );
    // Still give AI the internal answer privately ONLY so it doesn't mislead the student, with strict non-disclosure instruction
    if (questionRow.answer) {
      questionContextLines.push(
        `【仅供助教内部校验、严禁在提示模式下直接透露给学生的参考答案】${String(questionRow.answer).slice(0, 400)}`
      );
    }
  }

  questionContextLines.push(`【关联知识点】\n${kpBlock}`);
  if (questionRow.source_basis) {
    questionContextLines.push(`【题目来源依据】${String(questionRow.source_basis)}`);
  }
  if (topKpChunks.length > 0) {
    questionContextLines.push(
      `【检索到的老师考试重点】\n${topKpChunks.map((c) => `> 来源《${c.sourceTitle}》：\n${c.text}`).join('\n\n')}`
    );
  }
  if (topTextbookChunks.length > 0) {
    questionContextLines.push(
      `【检索到的相关课本/精讲片段】\n${topTextbookChunks.map((c) => `> 来源《${c.sourceTitle}》：\n${c.text}`).join('\n\n')}`
    );
  }

  return questionContextLines.join('\n\n');
}

function buildModeSystemInstruction(mode: TutorMode, answerRevealed: boolean): string {
  const effectiveMode: TutorMode = !answerRevealed && mode !== 'hint' ? 'hint' : mode;
  const modeGuidance =
    effectiveMode === 'hint'
      ? `当前教学模式：【提示模式】。你必须采用苏格拉底式逐步引导，帮学生厘清题意、回忆相关公式/定理或排查思路卡点，**严禁直接说出最终答案字母或最终计算结果**，除非学生明确在追问中要求直接公布。`
      : effectiveMode === 'exam_fast'
      ? `当前教学模式：【考场速解模式】。直奔主题，优先给出考场最省时的秒杀思路、排除法、关键公式代入与采分点，并附 1~2 条防粗心检查要点。`
      : `当前教学模式：【详细讲解模式】。像一位耐心且严谨的大学金牌助教，完整、清晰、不跳步地讲透每一步推导与背后原理。`;

  return `${STEM_SYSTEM_PROMPT}

你现在是本题的**专属 AI 大学助教**。
${modeGuidance}

严格遵守以下教学原则：
1. 优先直接回答学生当下的具体疑问；若学生通过「划词引用」或仅追问某一步（例如“为什么减2？”“第二步怎么来的？”），必须聚焦于这一步讲透，再简短衔接前后文，不要把整题从头到尾机械复述一遍。
2. 数学推导与计算过程严禁随意跳步，涉及单位换算或边界条件必须显式写出。
3. 遇到专业术语或抽象概念时，用通俗中文解释含义，并视情况举小例子或类比。
4. **独立批判性核验**：如果你发现原题的标准答案或解析确实存在数学/逻辑错误，必须明确指出并给出严格推导依据，**不要盲目认同错误答案**；同时也明确说明你不会擅自修改公共题库。
5. **诚实引用来源**：仅引用上下文中真实提供的《老师重点》或《章节》片段名称；**绝对禁止编造不存在的课本页码、政策条文或出处**。`;
}

function serializeMessage(r: Record<string, unknown>) {
  return {
    id: String(r.id),
    conversationId: String(r.conversation_id),
    questionId: String(r.question_id),
    seq: Number(r.seq || 0),
    role: String(r.role) as 'user' | 'assistant',
    content: String(r.content || ''),
    quotedText: String(r.quoted_text || ''),
    mode: String(r.mode || 'detailed') as TutorMode,
    isBookmarked: Boolean(r.is_bookmarked),
    addedToNote: Boolean(r.added_to_note),
    usage:
      r.role === 'assistant'
        ? {
            logId: r.usage_log_id ? String(r.usage_log_id) : null,
            promptTokens: r.prompt_tokens === null ? null : Number(r.prompt_tokens),
            completionTokens: r.completion_tokens === null ? null : Number(r.completion_tokens),
            totalTokens: r.total_tokens === null ? null : Number(r.total_tokens),
            estimatedCost: r.estimated_cost === null ? null : Number(r.estimated_cost),
            currency: String(r.currency || 'CNY'),
            usageSource: String(r.usage_source || 'unknown'),
          }
        : null,
    status: String(r.status || 'completed'),
    createdAt: String(r.created_at || ''),
  };
}

// =========================================================================
// 1. GET QUESTION AI STATE (CONVERSATIONS, ACTIVE MESSAGES, QUICK PROMPTS)
// =========================================================================

router.get('/question/:questionId/state', (req, res) => {
  const user = requireAuthUser(req);
  const userId = user.id;
  const questionId = req.params.questionId;
  const answerRevealed = req.query.answerRevealed !== 'false';
  const requestedConvId = typeof req.query.conversationId === 'string' ? req.query.conversationId : '';

  const qRow = assertQuestionVisible(questionId, user);
  assertCourseAccess(user, String(qRow.course_id));
  const questionRow = {
    id: String(qRow.id),
    course_id: String(qRow.course_id),
    type: String(qRow.type),
  };

  const courseRow = db.prepare('SELECT id, name FROM courses WHERE id = ?').get(questionRow.course_id) as
    | { id: string; name: string }
    | undefined;
  const profileKey = detectCourseProfile(courseRow?.name || '');

  const conversations = (
    db
      .prepare(`
        SELECT * FROM question_ai_conversations
        WHERE user_id = ? AND question_id = ?
        ORDER BY updated_at DESC
        LIMIT 20
      `)
      .all(userId, questionId) as Array<Record<string, unknown>>
  ).map((c) => ({
    id: String(c.id),
    courseId: String(c.course_id),
    questionId: String(c.question_id),
    title: String(c.title || '新对话'),
    mode: String(c.mode || 'detailed') as TutorMode,
    messageCount: Number(c.message_count || 0),
    hasMemorySummary: Boolean(String(c.summary_memory || '').trim()),
    createdAt: String(c.created_at),
    updatedAt: String(c.updated_at),
  }));

  const activeConv =
    (requestedConvId ? conversations.find((c) => c.id === requestedConvId) : null) || conversations[0] || null;

  const messages = activeConv
    ? (
        db
          .prepare('SELECT * FROM question_ai_messages WHERE conversation_id = ? AND user_id = ? ORDER BY seq ASC')
          .all(activeConv.id, userId) as Array<Record<string, unknown>>
      ).map(serializeMessage)
    : [];

  res.json({
    questionId,
    courseId: questionRow.course_id,
    quickPrompts: getQuickPromptsForQuestion(questionRow.type, profileKey, answerRevealed),
    conversations,
    activeConversationId: activeConv?.id || null,
    messages,
  });
});

// =========================================================================
// 2. CREATE / CLEAR CONVERSATIONS (STRICTLY PER-USER)
// =========================================================================

router.post('/question/:questionId/conversations', (req, res) => {
  const user = requireAuthUser(req);
  const userId = user.id;
  const questionId = req.params.questionId;
  const { title = '新对话', mode = 'detailed' } = (req.body || {}) as { title?: string; mode?: TutorMode };

  const qRow = assertQuestionVisible(questionId, user);
  assertCourseAccess(user, String(qRow.course_id));
  const q = { id: String(qRow.id), course_id: String(qRow.course_id) };

  const id = uid();
  const now = nowIso();
  const safeMode: TutorMode = mode === 'hint' || mode === 'exam_fast' ? mode : 'detailed';
  withDbRetry(() => {
    db.prepare(`
      INSERT INTO question_ai_conversations
        (id, user_id, course_id, question_id, title, mode, summary_memory, compressed_until_seq, message_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, '', 0, 0, ?, ?)
    `).run(id, userId, q.course_id, questionId, title.trim().slice(0, 60) || '新对话', safeMode, now, now);
  });

  res.status(201).json({
    id,
    courseId: q.course_id,
    questionId,
    title: title.trim().slice(0, 60) || '新对话',
    mode: safeMode,
    messageCount: 0,
    hasMemorySummary: false,
    createdAt: now,
    updatedAt: now,
  });
});

router.delete('/question/:questionId/conversations', (req, res) => {
  const userId = getReqUserId(req);
  withDbRetry(() => {
    db.prepare('DELETE FROM question_ai_conversations WHERE user_id = ? AND question_id = ?').run(userId, req.params.questionId);
  });
  res.json({ ok: true });
});

router.delete('/conversations/:convId', (req, res) => {
  const userId = getReqUserId(req);
  const info = withDbRetry(() =>
    db.prepare('DELETE FROM question_ai_conversations WHERE id = ? AND user_id = ?').run(req.params.convId, userId)
  );
  if (info.changes === 0) {
    res.status(404).json({ error: '对话不存在或无权删除' });
    return;
  }
  res.json({ ok: true });
});

// =========================================================================
// 3. STREAMING MULTI-TURN ASK WITH QUOTED TEXT, COMPRESSION & USAGE METERING
// =========================================================================

router.post('/question/:questionId/ask', async (req, res) => {
  const userId = getReqUserId(req);
  const questionId = req.params.questionId;
  const {
    conversationId,
    message = '',
    quotedText = '',
    mode,
    answerRevealed = true,
    userAnswer,
    latestFeedback,
    examId,
    regenerate = false,
  } = (req.body || {}) as {
    conversationId?: string;
    message?: string;
    quotedText?: string;
    mode?: TutorMode;
    answerRevealed?: boolean;
    userAnswer?: string;
    latestFeedback?: string;
    examId?: string;
    regenerate?: boolean;
  };

  // Enforce: formal mock exam in progress disables AI tutor until submitted
  if (examId) {
    const exam = db.prepare('SELECT status, mode FROM exams WHERE id = ? AND user_id = ?').get(examId, userId) as
      | { status: string; mode: string }
      | undefined;
    if (exam && exam.mode === 'mock_exam' && exam.status === 'in_progress') {
      res.status(403).json({ error: '正式模拟考试进行中默认关闭 AI 助教，请交卷后再查看解析与追问。' });
      return;
    }
  }

  const user = requireAuthUser(req);
  const questionRow = assertQuestionVisible(questionId, user);
  const courseId = String(questionRow.course_id);
  assertCourseAccess(user, courseId);
  const courseRow = db.prepare('SELECT * FROM courses WHERE id = ?').get(courseId) as Record<string, unknown> | undefined;
  if (!courseRow) {
    res.status(404).json({ error: '课程不存在' });
    return;
  }

  const cleanMsg = message.trim();
  const cleanQuote = quotedText.trim().slice(0, 1500);
  if (!cleanMsg && !regenerate) {
    res.status(400).json({ error: '请输入你想提问的内容' });
    return;
  }

  const effectiveMode: TutorMode =
    !answerRevealed ? 'hint' : mode === 'hint' || mode === 'exam_fast' || mode === 'detailed' ? mode : 'detailed';

  // Resolve or create conversation strictly owned by userId + questionId
  let conv = conversationId
    ? (db
        .prepare('SELECT * FROM question_ai_conversations WHERE id = ? AND user_id = ? AND question_id = ?')
        .get(conversationId, userId, questionId) as Record<string, unknown> | undefined)
    : undefined;

  if (!conv) {
    const newConvId = uid();
    const now = nowIso();
    const autoTitle = (cleanMsg || cleanQuote || '题目追问').replace(/\s+/g, ' ').slice(0, 28);
    withDbRetry(() => {
      db.prepare(`
        INSERT INTO question_ai_conversations
          (id, user_id, course_id, question_id, title, mode, summary_memory, compressed_until_seq, message_count, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, '', 0, 0, ?, ?)
      `).run(newConvId, userId, courseId, questionId, autoTitle, effectiveMode, now, now);
    });
    conv = db.prepare('SELECT * FROM question_ai_conversations WHERE id = ?').get(newConvId) as Record<string, unknown>;
  }

  const convId = String(conv.id);

  // If regenerate requested: remove last assistant message and reuse last user message
  let userMessageRow: Record<string, unknown> | undefined;
  if (regenerate) {
    const lastMsgs = db
      .prepare('SELECT * FROM question_ai_messages WHERE conversation_id = ? AND user_id = ? ORDER BY seq DESC LIMIT 2')
      .all(convId, userId) as Array<Record<string, unknown>>;
    if (lastMsgs[0]?.role === 'assistant') {
      withDbRetry(() => {
        db.prepare('DELETE FROM question_ai_messages WHERE id = ? AND user_id = ?').run(String(lastMsgs[0].id), userId);
      });
      userMessageRow = lastMsgs[1];
    } else {
      userMessageRow = lastMsgs[0];
    }
    if (!userMessageRow || userMessageRow.role !== 'user') {
      res.status(400).json({ error: '没有可重新生成的上一轮提问' });
      return;
    }
  } else {
    const maxSeqRow = db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM question_ai_messages WHERE conversation_id = ?')
      .get(convId) as { m: number };
    const nextSeq = Number(maxSeqRow?.m || 0) + 1;
    const userMsgId = uid();
    const now = nowIso();

    withDbRetry(() => {
      db.prepare(`
        INSERT INTO question_ai_messages
          (id, conversation_id, user_id, question_id, seq, role, content, quoted_text, mode, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'user', ?, ?, ?, 'completed', ?)
      `).run(userMsgId, convId, userId, questionId, nextSeq, cleanMsg, cleanQuote, effectiveMode, now);

      const newTitle =
        Number(conv!.message_count || 0) === 0
          ? cleanMsg.replace(/\s+/g, ' ').slice(0, 28)
          : String(conv!.title || '题目追问');

      db.prepare(`
        UPDATE question_ai_conversations
        SET title = ?, mode = ?, message_count = message_count + 1, updated_at = ?
        WHERE id = ?
      `).run(newTitle, effectiveMode, now, convId);
    });
    userMessageRow = db.prepare('SELECT * FROM question_ai_messages WHERE id = ?').get(userMsgId) as Record<string, unknown>;
  }

  // Setup SSE stream
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const abortController = new AbortController();
  let clientClosed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientClosed = true;
      abortController.abort();
    }
  });

  const sendEvent = (data: Record<string, unknown>) => {
    if (clientClosed || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  sendEvent({
    type: 'meta',
    conversationId: convId,
    questionId,
    mode: effectiveMode,
    userMessage: serializeMessage(userMessageRow),
  });

  try {
    // Load conversation history & perform automatic compression if long (> 12 messages uncompressed)
    const allMsgs = db
      .prepare('SELECT * FROM question_ai_messages WHERE conversation_id = ? AND user_id = ? ORDER BY seq ASC')
      .all(convId, userId) as Array<Record<string, unknown>>;

    let summaryMemory = String(conv.summary_memory || '');
    let compressedUntilSeq = Number(conv.compressed_until_seq || 0);

    const uncompressed = allMsgs.filter((m) => Number(m.seq) > compressedUntilSeq);
    if (uncompressed.length > 12) {
      const toCompress = uncompressed.slice(0, uncompressed.length - 8);
      const lastSeq = Number(toCompress[toCompress.length - 1].seq);
      try {
        const transcript = toCompress
          .map((m) => `${m.role === 'user' ? '学生' : '助教'}${m.quoted_text ? `（引用：${String(m.quoted_text).slice(0, 80)}）` : ''}：${String(m.content).slice(0, 500)}`)
          .join('\n');
        const compressed = await chatCompletion(
          [
            {
              role: 'system',
              content: '请将学生与助教围绕同一道题的历史对话压缩为 200 字以内的要点摘要，保留学生曾经困惑的卡点、已讲清的公式/结论和尚未解决的问题。',
            },
            {
              role: 'user',
              content: `${summaryMemory ? `【已有摘要】\n${summaryMemory}\n\n` : ''}【新增待压缩对话】\n${transcript}`,
            },
          ],
          {
            maxTokens: 500,
            temperature: 0.2,
            usageContext: { feature: 'question_tutor_compress', courseId, questionId, userId },
          }
        );
        summaryMemory = compressed;
        compressedUntilSeq = lastSeq;
        withDbRetry(() => {
          db.prepare('UPDATE question_ai_conversations SET summary_memory = ?, compressed_until_seq = ? WHERE id = ?').run(
            summaryMemory,
            compressedUntilSeq,
            convId
          );
        });
      } catch {
        // Compression failure is non-fatal; continue with sliding window
      }
    }

    const recentWindow = allMsgs.filter((m) => Number(m.seq) > compressedUntilSeq).slice(-10);
    const activeQuestionText = String(userMessageRow.content || '');
    const activeQuoteText = String(userMessageRow.quoted_text || '');

    const ragContext = buildQuestionRagContext({
      questionRow,
      courseRow,
      userId,
      userQuery: activeQuestionText,
      quotedText: activeQuoteText,
      answerRevealed,
      userAnswerOverride: userAnswer,
      latestFeedbackOverride: latestFeedback,
    });

    const systemPrompt = `${buildModeSystemInstruction(effectiveMode, answerRevealed)}

========== 当前题目与精准检索上下文 ==========
${ragContext}
${summaryMemory ? `\n【历史多轮对话压缩摘要】\n${summaryMemory}` : ''}`;

    const llmMessages: ChatMessage[] = [{ role: 'system', content: systemPrompt }];
    for (const m of recentWindow) {
      const qTxt = String(m.quoted_text || '').trim();
      const bodyTxt =
        m.role === 'user' && qTxt
          ? `【学生划词引用的原内容】\n> ${qTxt}\n\n【学生针对此处的提问】\n${String(m.content || '')}`
          : String(m.content || '');
      llmMessages.push({
        role: m.role === 'user' ? 'user' : 'assistant',
        content: bodyTxt,
      });
    }

    let recordedUsage: RecordedUsageSummary | null = null;
    let streamedContent = '';

    await streamChatCompletion(
      llmMessages,
      (delta) => {
        streamedContent += delta;
        sendEvent({ type: 'delta', content: delta });
      },
      {
        maxTokens: 3200,
        temperature: effectiveMode === 'exam_fast' ? 0.25 : 0.4,
        signal: abortController.signal,
        usageContext: { feature: 'question_tutor', courseId, questionId, userId },
        onUsage: (u) => {
          recordedUsage = u;
        },
      }
    );

    const status: 'completed' | 'aborted' = abortController.signal.aborted ? 'aborted' : 'completed';
    const finalText = streamedContent.trim() || (status === 'aborted' ? '（已停止生成）' : '');

    // Persist assistant message along with real metered token/cost data
    const maxSeqRow2 = db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM question_ai_messages WHERE conversation_id = ?')
      .get(convId) as { m: number };
    const assistantSeq = Number(maxSeqRow2?.m || 0) + 1;
    const assistantMsgId = uid();
    const now2 = nowIso();
    const u = recordedUsage as RecordedUsageSummary | null;

    withDbRetry(() => {
      db.prepare(`
        INSERT INTO question_ai_messages (
          id, conversation_id, user_id, question_id, seq, role, content, quoted_text, mode,
          usage_log_id, prompt_tokens, completion_tokens, total_tokens, estimated_cost, currency, usage_source, status, created_at
        ) VALUES (?, ?, ?, ?, ?, 'assistant', ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        assistantMsgId,
        convId,
        userId,
        questionId,
        assistantSeq,
        finalText,
        effectiveMode,
        u?.logId || null,
        u?.promptTokens ?? null,
        u?.completionTokens ?? null,
        u?.totalTokens ?? null,
        u?.estimatedCost ?? null,
        u?.currency || 'CNY',
        u?.usageSource || 'unknown',
        status,
        now2
      );
      db.prepare('UPDATE question_ai_conversations SET message_count = message_count + 1, updated_at = ? WHERE id = ?').run(
        now2,
        convId
      );
    });

    const savedAssistantRow = db
      .prepare('SELECT * FROM question_ai_messages WHERE id = ?')
      .get(assistantMsgId) as Record<string, unknown>;

    sendEvent({
      type: 'done',
      conversationId: convId,
      questionId,
      assistantMessage: serializeMessage(savedAssistantRow),
      usage: u,
    });
    res.end();
  } catch (err) {
    const e = err as Error;
    const isQuota = err instanceof AiQuotaExceededError;
    sendEvent({
      type: 'error',
      code: isQuota ? 'AI_QUOTA_EXCEEDED' : 'AI_ERROR',
      error: e.message || 'AI 助教请求失败',
    });
    res.end();
  }
});

// =========================================================================
// 4. BOOKMARK AI ANSWER OR ADD TO PERSONAL QUESTION REVIEW NOTES
// =========================================================================

router.patch('/messages/:msgId/bookmark', (req, res) => {
  const userId = getReqUserId(req);
  const existing = db
    .prepare('SELECT id, is_bookmarked FROM question_ai_messages WHERE id = ? AND user_id = ?')
    .get(req.params.msgId, userId) as { id: string; is_bookmarked: number } | undefined;

  if (!existing) {
    res.status(404).json({ error: '消息不存在或无权操作' });
    return;
  }

  const nextVal = existing.is_bookmarked ? 0 : 1;
  withDbRetry(() => {
    db.prepare('UPDATE question_ai_messages SET is_bookmarked = ? WHERE id = ? AND user_id = ?').run(
      nextVal,
      req.params.msgId,
      userId
    );
  });
  res.json({ ok: true, isBookmarked: Boolean(nextVal) });
});

router.post('/messages/:msgId/add-to-note', (req, res) => {
  const userId = getReqUserId(req);
  const msg = db
    .prepare(`
      SELECT m.*, q.course_id
      FROM question_ai_messages m
      JOIN questions q ON m.question_id = q.id
      WHERE m.id = ? AND m.user_id = ?
    `)
    .get(req.params.msgId, userId) as Record<string, unknown> | undefined;

  if (!msg) {
    res.status(404).json({ error: '消息不存在或无权操作' });
    return;
  }

  const courseId = String(msg.course_id);
  const questionId = String(msg.question_id);
  const now = nowIso();
  const excerpt = String(msg.content || '').trim();

  const existingNote = db
    .prepare("SELECT id, is_bookmarked, note_markdown FROM user_notes_bookmarks WHERE user_id = ? AND target_type = 'question' AND target_id = ?")
    .get(userId, questionId) as { id: string; is_bookmarked: number; note_markdown: string } | undefined;

  const header = `【AI 助教要点摘录 · ${getShanghaiDate(now)}】`;
  const nextNote = existingNote?.note_markdown
    ? `${existingNote.note_markdown.trim()}\n\n---\n${header}\n${excerpt}`
    : `${header}\n${excerpt}`;

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO user_notes_bookmarks (id, user_id, course_id, target_type, target_id, is_bookmarked, note_markdown, updated_at)
      VALUES (?, ?, ?, 'question', ?, ?, ?, ?)
      ON CONFLICT(user_id, target_type, target_id) DO UPDATE SET
        note_markdown = excluded.note_markdown,
        updated_at = excluded.updated_at
    `).run(existingNote?.id || uid(), userId, courseId, questionId, existingNote?.is_bookmarked ?? 1, nextNote, now);

    db.prepare('UPDATE question_ai_messages SET added_to_note = 1 WHERE id = ? AND user_id = ?').run(
      req.params.msgId,
      userId
    );
  });

  res.json({ ok: true, addedToNote: true, noteMarkdown: nextNote });
});

export default router;
