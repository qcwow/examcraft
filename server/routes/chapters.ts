import { Router } from 'express';
import { db, uid, nowIso, withDbRetry } from '../db.ts';
import { buildCourseContext } from '../services/courseContext.ts';
import { streamChatCompletion, STEM_SYSTEM_PROMPT, type ChatMessage } from '../services/llm.ts';
import { truncateText } from '../services/retrieval.ts';
import { getReqUser, getReqUserId, requireAdmin } from '../shared/authContext.ts';
import { assertCourseAccess } from '../services/coursePermissions.ts';

const router = Router();

interface GuideJobState {
  chapterId: string;
  courseId: string;
  userId: string;
  status: 'queued' | 'running' | 'error';
  chars: number;
  reasoningChars: number;
  partialText: string;
  error?: string;
  focusStyle: 'comprehensive' | 'cram' | 'derivation';
}

const MAX_CONCURRENT_GUIDES = 3;
const guideJobs = new Map<string, GuideJobState>();
const guideQueue: string[] = [];
let activeGuideCount = 0;

function buildGuidePrompt(
  courseName: string,
  chapterTitle: string,
  chapterContent: string,
  keyPointsText: string,
  pastExamStyleText: string,
  focusStyle: 'comprehensive' | 'cram' | 'derivation'
): string {
  const styleInstruction =
    focusStyle === 'cram'
      ? '采用【考前极速冲刺模式】：高度凝练、直击必考得分点、秒杀结论、公式速记口诀与高频坑点。'
      : focusStyle === 'derivation'
        ? '采用【硬核推导与代码模式】：重点把本章涉及的数学公式推导每一步展开、定理证明思路讲透，并给出规范代码/伪代码与时空复杂度推导。'
        : '采用【全面逐节精讲模式】：从零基础直觉引入到硬核推导/深度阐释、知识结构图、高频考点标记、典型例题完整拆解，确保看完就能吃透整章。';

  return `请你针对《${courseName}》的章节【${chapterTitle}】编写一份高质量的期末复习全面精讲讲义。
${styleInstruction}

请按以下结构组织 Markdown 内容（数学公式用 $...$ 和 $$...$$，图表用 \`\`\`mermaid 代码块，代码用对应语言代码块）：
1. **本章知识脉络图**：给出一个清晰简洁的 \`\`\`mermaid 代码块（使用左右结构 \`flowchart LR\`），节点 ID 用英文和数字（如 R、A1、B1），所有中文或含括号/冒号/符号的节点标签一律用英文双引号包裹（如 A1["核心概念（重点）"]），标签内禁用英文双引号且换行用 \`<br/>\`，不得输出 \`%%{init:...}%%\` 或 click 链接。
2. **核心考点评级与考情分析**：结合下方「老师划的重点」和「往年真题风格」，用 🔥必考 / ⭐常考 / 📌了解 标注本章核心点。
3. **逐节通俗全面精讲**：把课本晦涩定义翻译成人话，并给出严格推导/原理过程/代码或实例拆解，绝不跳过关键步骤。
4. **核心公式/核心提法速查表**：用 Markdown 表格整理本章所有关键公式、复杂度、重要概念或必背提法及适用前提条件。
5. **高频易错坑与辨析**：列出期末考试最容易丢分的 3~5 个细节陷阱（如边界条件、定理前提、易混概念辨析等）。
6. **典型例题精讲（2道）**：给出完整的审题思路、标准解答步骤与采分点提示。

【忠实资料约束（必须遵守）】
- 优先严格依据下方已上传的「老师划的重点」「往年真题」与「本章课本/课件原文」进行讲解与引用。
- 若某部分内容在已上传资料中未直接覆盖但为了讲透原理需要补充，请显式标注「[补充说明·请对照教材核对]」。
- 严禁编造不存在的教材页码、定理编号或政策出处。

【老师划的重点 / 考纲】
${keyPointsText || '（暂未上传单独重点）'}

【往年试题风格参考】
${pastExamStyleText || '（暂未上传往年真题）'}

【本章课本/课件原文】
${truncateText(chapterContent, 11000)}`;
}

function enqueueChapterGuide(chapterId: string, courseId: string, focusStyle: 'comprehensive' | 'cram' | 'derivation', userId: string) {
  const existing = guideJobs.get(chapterId);
  if (existing && (existing.status === 'queued' || existing.status === 'running')) {
    return existing.status;
  }
  guideJobs.set(chapterId, {
    chapterId,
    courseId,
    userId,
    status: 'queued',
    chars: 0,
    reasoningChars: 0,
    partialText: '',
    focusStyle,
  });
  if (!guideQueue.includes(chapterId)) {
    guideQueue.push(chapterId);
  }
  drainGuideQueue();
  return guideJobs.get(chapterId)?.status || 'queued';
}

function drainGuideQueue() {
  while (activeGuideCount < MAX_CONCURRENT_GUIDES && guideQueue.length > 0) {
    const nextId = guideQueue.shift()!;
    const job = guideJobs.get(nextId);
    if (!job || job.status !== 'queued') continue;
    activeGuideCount += 1;
    void runGuideJob(job).finally(() => {
      activeGuideCount -= 1;
      drainGuideQueue();
    });
  }
}

async function runGuideJob(job: GuideJobState) {
  const chapter = db.prepare('SELECT id, course_id, title, content FROM chapters WHERE id = ?').get(job.chapterId) as
    | { id: string; course_id: string; title: string; content: string }
    | undefined;
  if (!chapter) {
    guideJobs.delete(job.chapterId);
    return;
  }

  job.status = 'running';
  job.chars = 0;
  job.reasoningChars = 0;
  job.partialText = '';
  job.error = undefined;

  try {
    const ctx = buildCourseContext(chapter.course_id, { maxKeyPointsChars: 2800, maxPastExamChars: 1800 });
    const prompt = buildGuidePrompt(
      ctx.courseName,
      chapter.title,
      chapter.content,
      ctx.keyPointsText,
      ctx.pastExamStyleText,
      job.focusStyle
    );

    const fullText = await streamChatCompletion(
      [
        { role: 'system', content: STEM_SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      (delta) => {
        job.partialText += delta;
        job.chars = job.partialText.length;
      },
      {
        maxTokens: 8192,
        temperature: 0.35,
        timeoutMs: 240000,
        onReasoningDelta: (rDelta) => {
          job.reasoningChars += rDelta.length;
        },
        usageContext: { feature: 'chapter_guide', courseId: chapter.course_id, userId: job.userId },
      }
    );

    if (!fullText || fullText.trim().length < 50) {
      throw new Error(
        `AI 未输出有效正文（内部思考消耗了 ${job.reasoningChars} 字，正文仅 ${fullText.trim().length} 字）。建议在「AI 设置」中将主模型切为非思考模型 deepseek-chat，或增大最大输出 Tokens 后重试。`
      );
    }

    const plainSummary = fullText
      .replace(/```[\s\S]*?```/g, '')
      .replace(/[#>*`]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);

    db.prepare(
      `UPDATE chapters SET guide_markdown = ?, summary = COALESCE(NULLIF(summary, ''), ?), updated_at = ? WHERE id = ?`
    ).run(fullText, plainSummary, nowIso(), chapter.id);

    guideJobs.delete(job.chapterId);
  } catch (err) {
    job.status = 'error';
    job.error = (err as Error).message;
  }
}

router.get('/course/:courseId', (req, res) => {
  const user = getReqUser(req);
  const userId = user.id;
  assertCourseAccess(user, req.params.courseId);
  const rows = db
    .prepare(
      `SELECT c.id, c.course_id, c.material_id, c.idx, c.title, c.summary,
              length(c.content) AS char_count,
              CASE WHEN length(c.guide_markdown) > 20 THEN 1 ELSE 0 END AS has_guide,
              COALESCE(ucp.mastery_score, 0) AS mastery_score, c.start_page, c.scope_status, c.updated_at
       FROM chapters c
       LEFT JOIN user_chapter_progress ucp ON c.id = ucp.chapter_id AND ucp.user_id = ?
       WHERE c.course_id = ?
       ORDER BY c.idx ASC`
    )
    .all(userId, req.params.courseId) as Array<Record<string, unknown>>;

  res.json(
    rows.map((r) => {
      const job = guideJobs.get(String(r.id));
      return {
        ...r,
        guide_job_status: job?.status || null,
        guide_job_chars: job?.chars || 0,
        guide_job_reasoning_chars: job?.reasoningChars || 0,
        guide_job_error: job?.error || '',
      };
    })
  );
});

router.get('/:id', (req, res) => {
  const user = getReqUser(req);
  const userId = user.id;
  const row = db
    .prepare(
      `SELECT c.*,
              COALESCE(ucp.mastery_score, 0) AS user_mastery_score,
              CASE WHEN m.file_path IS NOT NULL AND m.file_path != '' AND m.file_type = 'pdf' THEN 1 ELSE 0 END AS has_pdf,
              COALESCE(m.ocr_status, 'none') AS ocr_status,
              COALESCE(m.ocr_progress, 0) AS ocr_progress,
              COALESCE(m.ocr_total_pages, 0) AS ocr_total_pages
       FROM chapters c
       LEFT JOIN materials m ON c.material_id = m.id
       LEFT JOIN user_chapter_progress ucp ON c.id = ucp.chapter_id AND ucp.user_id = ?
       WHERE c.id = ?`
    )
    .get(userId, req.params.id) as Record<string, unknown> | undefined;
  if (!row) {
    res.status(404).json({ error: '章节不存在' });
    return;
  }
  assertCourseAccess(user, String(row.course_id));
  // Track per-user studied progress cleanly
  if (typeof row.guide_markdown === 'string' && row.guide_markdown.length > 50) {
    withDbRetry(() => {
      db.prepare(`
        INSERT INTO user_chapter_progress (user_id, chapter_id, course_id, mastery_score, study_seconds, last_studied_at)
        VALUES (?, ?, ?, 0, 0, ?)
        ON CONFLICT(user_id, chapter_id) DO UPDATE SET last_studied_at = excluded.last_studied_at
      `).run(userId, String(row.id), String(row.course_id), nowIso());
    });
  }
  const job = guideJobs.get(String(row.id));
  const messages = db
    .prepare('SELECT * FROM tutor_messages WHERE chapter_id = ? AND user_id = ? ORDER BY created_at ASC')
    .all(req.params.id, userId);
  const kps = db
    .prepare(`
      SELECT kp.id, kp.course_id, kp.chapter_id, kp.name, kp.importance, kp.category, kp.summary, kp.formulas,
             COALESCE(ukm.mastery_level, 0) AS mastery_level,
             COALESCE(ukm.practiced_count, 0) AS practiced_count,
             COALESCE(ukm.wrong_count, 0) AS wrong_count
      FROM knowledge_points kp
      LEFT JOIN user_kp_mastery ukm ON kp.id = ukm.kp_id AND ukm.user_id = ?
      WHERE kp.chapter_id = ?
      ORDER BY kp.importance ASC
    `)
    .all(userId, req.params.id);
  res.json({
    chapter: {
      ...row,
      mastery_score: Number(row.user_mastery_score || 0),
      guide_job_status: job?.status || null,
      guide_job_chars: job?.chars || 0,
      guide_job_reasoning_chars: job?.reasoningChars || 0,
      guide_job_error: job?.error || '',
      live_guide_markdown: job?.status === 'running' ? job.partialText : '',
    },
    messages,
    knowledgePoints: kps,
  });
});

/**
 * Queue a single chapter for non-blocking background guide generation (allows generating many chapters concurrently!).
 */
router.post('/:id/generate-guide-async', requireAdmin, (req, res) => {
  const chapter = db.prepare('SELECT id, course_id FROM chapters WHERE id = ?').get(String(req.params.id)) as
    | { id: string; course_id: string }
    | undefined;
  if (!chapter) {
    res.status(404).json({ error: '章节不存在' });
    return;
  }
  const { focusStyle = 'comprehensive' } = (req.body || {}) as { focusStyle?: 'comprehensive' | 'cram' | 'derivation' };
  const status = enqueueChapterGuide(chapter.id, chapter.course_id, focusStyle, getReqUserId(req));
  res.json({ ok: true, status });
});

/**
 * Batch-queue all chapters in a course that do not yet have a guide (runs 3 concurrently in background).
 */
router.post('/course/:courseId/generate-all-guides', requireAdmin, (req, res) => {
  const courseId = String(req.params.courseId);
  const { focusStyle = 'comprehensive', forceAll = false } = (req.body || {}) as {
    focusStyle?: 'comprehensive' | 'cram' | 'derivation';
    forceAll?: boolean;
  };
  const rows = db
    .prepare(
      `SELECT id FROM chapters WHERE course_id = ? ${forceAll ? '' : 'AND length(guide_markdown) <= 20'} ORDER BY idx ASC`
    )
    .all(courseId) as Array<{ id: string }>;

  const triggerUserId = getReqUserId(req);
  let queuedCount = 0;
  for (const r of rows) {
    const existing = guideJobs.get(r.id);
    if (existing && (existing.status === 'queued' || existing.status === 'running')) continue;
    enqueueChapterGuide(r.id, courseId, focusStyle, triggerUserId);
    queuedCount += 1;
  }
  res.json({ ok: true, queuedCount });
});

/**
 * Cancel all queued (not yet started) guide jobs for a course.
 */
router.post('/course/:courseId/cancel-queued-guides', requireAdmin, (req, res) => {
  const courseId = String(req.params.courseId);
  let cancelled = 0;
  for (let i = guideQueue.length - 1; i >= 0; i--) {
    const id = guideQueue[i];
    const job = guideJobs.get(id);
    if (job && job.courseId === courseId && job.status === 'queued') {
      guideQueue.splice(i, 1);
      guideJobs.delete(id);
      cancelled += 1;
    }
  }
  res.json({ ok: true, cancelled });
});

router.post('/course/:courseId', requireAdmin, (req, res) => {
  const { title, content } = req.body as { title?: string; content?: string };
  if (!title?.trim() || !content?.trim()) {
    res.status(400).json({ error: '请填写章节标题和内容' });
    return;
  }
  const maxIdxRow = db
    .prepare('SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM chapters WHERE course_id = ?')
    .get(req.params.courseId) as { maxIdx: number };
  const id = uid();
  const now = nowIso();
  db.prepare(`
    INSERT INTO chapters (id, course_id, material_id, idx, title, content, summary, guide_markdown, mastery_score, updated_at)
    VALUES (?, ?, NULL, ?, ?, ?, '', '', 0, ?)
  `).run(id, req.params.courseId, (maxIdxRow?.maxIdx ?? -1) + 1, title.trim(), content.trim(), now);
  res.status(201).json(db.prepare('SELECT * FROM chapters WHERE id = ?').get(id));
});

router.put('/:id', requireAdmin, (req, res) => {
  const existing = db.prepare('SELECT * FROM chapters WHERE id = ?').get(req.params.id) as Record<string, unknown> | undefined;
  if (!existing) {
    res.status(404).json({ error: '章节不存在' });
    return;
  }
  const { title, content, summary, guide_markdown, mastery_score } = req.body as Record<string, unknown>;
  db.prepare(`
    UPDATE chapters
    SET title = ?, content = ?, summary = ?, guide_markdown = ?, mastery_score = ?, updated_at = ?
    WHERE id = ?
  `).run(
    typeof title === 'string' ? title.trim() : String(existing.title),
    typeof content === 'string' ? content : String(existing.content),
    typeof summary === 'string' ? summary : String(existing.summary || ''),
    typeof guide_markdown === 'string' ? guide_markdown : String(existing.guide_markdown || ''),
    typeof mastery_score === 'number' ? mastery_score : Number(existing.mastery_score || 0),
    nowIso(),
    req.params.id
  );
  res.json(db.prepare('SELECT * FROM chapters WHERE id = ?').get(req.params.id));
});

router.delete('/:id', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM chapters WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

/**
 * Stream a comprehensive textbook deep-dive guide for a chapter (SSE).
 */
router.post('/:id/generate-guide', requireAdmin, async (req, res) => {
  const chapter = db.prepare('SELECT * FROM chapters WHERE id = ?').get(req.params.id) as
    | { id: string; course_id: string; title: string; content: string }
    | undefined;

  if (!chapter) {
    res.status(404).json({ error: '章节不存在' });
    return;
  }

  const { focusStyle = 'comprehensive' } = (req.body || {}) as { focusStyle?: 'comprehensive' | 'cram' | 'derivation' };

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

  try {
    const ctx = buildCourseContext(chapter.course_id, { maxKeyPointsChars: 2800, maxPastExamChars: 1800 });
    const prompt = buildGuidePrompt(
      ctx.courseName,
      chapter.title,
      chapter.content,
      ctx.keyPointsText,
      ctx.pastExamStyleText,
      focusStyle
    );

    const fullText = await streamChatCompletion(
      [
        { role: 'system', content: STEM_SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      (delta) => sendEvent({ type: 'delta', content: delta }),
      {
        maxTokens: 6000,
        temperature: 0.35,
        signal: abortController.signal,
        usageContext: { feature: 'chapter_guide', courseId: chapter.course_id },
      }
    );

    if (abortController.signal.aborted) {
      sendEvent({ type: 'aborted', content: fullText });
      res.end();
      return;
    }

    // Save generated guide and a short summary
    const plainSummary = fullText
      .replace(/```[\s\S]*?```/g, '')
      .replace(/[#>*`]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);

    db.prepare('UPDATE chapters SET guide_markdown = ?, summary = COALESCE(NULLIF(summary, \'\'), ?), updated_at = ? WHERE id = ?').run(
      fullText,
      plainSummary,
      nowIso(),
      chapter.id
    );

    sendEvent({ type: 'done', content: fullText });
    res.end();
  } catch (err) {
    sendEvent({ type: 'error', error: (err as Error).message });
    res.end();
  }
});

/**
 * Interactive AI Tutor chat scoped to a specific chapter (SSE streaming).
 */
router.post('/:id/chat', async (req, res) => {
  const user = getReqUser(req);
  const userId = user.id;
  const chapter = db.prepare('SELECT * FROM chapters WHERE id = ?').get(req.params.id) as
    | { id: string; course_id: string; title: string; content: string; guide_markdown: string }
    | undefined;

  if (!chapter) {
    res.status(404).json({ error: '章节不存在' });
    return;
  }
  assertCourseAccess(user, chapter.course_id);

  const { message } = req.body as { message?: string };
  if (!message?.trim()) {
    res.status(400).json({ error: '请输入你的问题' });
    return;
  }

  const userMsgId = uid();
  const now = nowIso();
  withDbRetry(() => {
    db.prepare(`
      INSERT INTO tutor_messages (id, user_id, course_id, chapter_id, question_id, role, content, created_at)
      VALUES (?, ?, ?, ?, NULL, 'user', ?, ?)
    `).run(userMsgId, userId, chapter.course_id, chapter.id, message.trim(), now);
  });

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

  let streamedSoFar = '';
  try {
    const history = db
      .prepare('SELECT role, content FROM tutor_messages WHERE chapter_id = ? AND user_id = ? ORDER BY created_at ASC LIMIT 16')
      .all(chapter.id, userId) as Array<{ role: 'user' | 'assistant'; content: string }>;

    const ctx = buildCourseContext(chapter.course_id, { maxKeyPointsChars: 1800 });

    const systemMsg: ChatMessage = {
      role: 'system',
      content: `${STEM_SYSTEM_PROMPT}

你现在正在一对一辅导学生学习《${ctx.courseName}》的章节【${chapter.title}】。
请严格遵守：
1. 优先结合下方已上传的「老师重点」和「本章课本原文」解答追问；如果学生说“没听懂”，请换用更直观的类比、小例子或分步推导重新讲解。
2. 如涉及已上传资料未直接覆盖的补充知识，请明确标注「[补充说明·教材未直接提及]」，严禁编造课本页码或出处。

【老师重点】
${ctx.keyPointsText || '无'}

【本章课本原文摘录】
${truncateText(chapter.content, 6500)}`,
    };

    const messages: ChatMessage[] = [systemMsg, ...history];
    const reply = await streamChatCompletion(
      messages,
      (delta) => {
        streamedSoFar += delta;
        sendEvent({ type: 'delta', content: delta });
      },
      {
        maxTokens: 3000,
        temperature: 0.4,
        signal: abortController.signal,
        usageContext: { feature: 'chapter_tutor', courseId: chapter.course_id, userId },
      }
    );

    const wasAborted = abortController.signal.aborted;
    const finalContent = reply.trim()
      ? wasAborted
        ? `${reply.trim()}\n\n> *[已停止生成 · 以上为已保留的部分内容]*`
        : reply.trim()
      : '';

    if (finalContent) {
      withDbRetry(() => {
        db.prepare(`
          INSERT INTO tutor_messages (id, user_id, course_id, chapter_id, question_id, role, content, created_at)
          VALUES (?, ?, ?, ?, NULL, 'assistant', ?, ?)
        `).run(uid(), userId, chapter.course_id, chapter.id, finalContent, nowIso());
      });
    }

    sendEvent({ type: wasAborted ? 'aborted' : 'done', content: finalContent });
    res.end();
  } catch (err) {
    if (streamedSoFar.trim()) {
      const partial = `${streamedSoFar.trim()}\n\n> *[连接中断 · 以上为已保留的部分内容，可重新提问继续]*`;
      withDbRetry(() => {
        db.prepare(`
          INSERT INTO tutor_messages (id, user_id, course_id, chapter_id, question_id, role, content, created_at)
          VALUES (?, ?, ?, ?, NULL, 'assistant', ?, ?)
        `).run(uid(), userId, chapter.course_id, chapter.id, partial, nowIso());
      });
    }
    sendEvent({ type: 'error', error: (err as Error).message, partialContent: streamedSoFar });
    res.end();
  }
});

router.delete('/:id/chat', (req, res) => {
  const userId = getReqUserId(req);
  withDbRetry(() => {
    db.prepare('DELETE FROM tutor_messages WHERE chapter_id = ? AND user_id = ?').run(req.params.id, userId);
  });
  res.json({ ok: true });
});

export default router;
