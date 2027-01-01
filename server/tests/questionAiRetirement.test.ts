import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import express from 'express';

import {
  buildDrillQuestionContext,
  buildMistakeQuestionContext,
  buildMistakesOverviewContext,
  buildMockExamQuestionContext,
  mergeCleanPageContextPatch,
} from '../../src/features/ai-agent/utils/pageContextBuilder.ts';
import type { AiPageContext } from '../../shared/contracts/index.ts';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-qai-retire-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminRetireTest123!';

const { db, nowIso, uid } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const questionAiRoutes = (await import('../routes/questionAi.ts')).default;
const { aiAgentRoutes } = await import('../modules/ai-agent/index.ts');
const { bookmarksRoutes } = await import('../modules/bookmarks/index.ts');
const { hydratePageContextForUser } = await import('../services/globalTutorStore.ts');

let server: http.Server | undefined;
let baseUrl = '';
let studentAToken = '';
let studentAId = '';
let studentBToken = '';
let studentBId = '';
let courseId = '';
let questionId = '';
let legacyConvId = '';
let legacyMsgId = '';

async function apiReq(
  method: string,
  route: string,
  options?: { token?: string; body?: unknown }
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (options?.token) headers.Authorization = `Bearer ${options.token}`;
  if (options?.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/question-ai', questionAiRoutes);
  app.use('/api/ai-agent', aiAgentRoutes);
  app.use('/api/hub', bookmarksRoutes);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message });
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server?.address();
      if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  // Admin login -> create two isolated student accounts -> student logins
  const adminLogin = await apiReq('POST', '/api/auth/login', {
    body: { username: 'admin', password: 'AdminRetireTest123!' },
  });
  assert.equal(adminLogin.status, 200);
  const adminToken = String(adminLogin.json.token);

  for (const u of [
    { username: 'retire_stu_a', displayName: '学生A', password: 'PasswordA123!' },
    { username: 'retire_stu_b', displayName: '学生B', password: 'PasswordB123!' },
  ]) {
    const cr = await apiReq('POST', '/api/auth/users', {
      token: adminToken,
      body: { ...u, role: 'student' },
    });
    assert.equal(cr.status, 201);
  }

  const loginA = await apiReq('POST', '/api/auth/login', {
    body: { username: 'retire_stu_a', password: 'PasswordA123!' },
  });
  assert.equal(loginA.status, 200);
  studentAToken = String(loginA.json.token);
  studentAId = String((loginA.json.user as { id: string }).id);

  const loginB = await apiReq('POST', '/api/auth/login', {
    body: { username: 'retire_stu_b', password: 'PasswordB123!' },
  });
  assert.equal(loginB.status, 200);
  studentBToken = String(loginB.json.token);
  studentBId = String((loginB.json.user as { id: string }).id);

  // Seed public course, KP, question, and a historical legacy question_ai_conversation owned by Student A
  const now = nowIso();
  courseId = uid();
  questionId = uid();
  const kpId = uid();
  legacyConvId = uid();
  legacyMsgId = uid();

  db.prepare(`
    INSERT INTO courses (id, name, school, semester, visibility, exam_blueprint, created_at, updated_at)
    VALUES (?, '计算机网络（助教下线验收课）', '测试大学', '2026秋', 'public', '{"sections":[]}', ?, ?)
  `).run(courseId, now, now);

  db.prepare(`
    INSERT INTO knowledge_points (id, course_id, name, summary, formulas, importance, scope_status, created_at)
    VALUES (?, ?, 'TCP 拥塞控制', '慢开始、拥塞避免、快重传、快恢复', 'cwnd *= 2 / cwnd += 1', 'high', 'in_scope', ?)
  `).run(kpId, courseId, now);

  db.prepare(`
    INSERT INTO questions (
      id, course_id, type, stem, options_json, answer, explanation, difficulty, source, visibility, created_at
    ) VALUES (
      ?, ?, 'single_choice',
      'TCP 收到 3 个冗余 ACK 时立即执行的算法是？',
      '["A. 慢开始","B. 拥塞避免","C. 快重传","D. 超时重传"]',
      'C',
      '连续收到 3 个冗余 ACK 触发快重传，随后进入快恢复阶段。',
      'medium', 'manual', 'public', ?
    )
  `).run(questionId, courseId, now);

  db.prepare(`
    INSERT INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, matched_term, created_at, updated_at)
    VALUES (?, ?, 1.0, 'manual', 'confirmed', 'TCP 拥塞控制', ?, ?)
  `).run(questionId, kpId, now, now);

  // Historical legacy conversation & message for Student A (must NEVER be deleted!)
  db.prepare(`
    INSERT INTO question_ai_conversations
      (id, user_id, course_id, question_id, title, mode, summary_memory, compressed_until_seq, message_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, '学生A的历史题目助教对话', 'detailed', '', 0, 1, ?, ?)
  `).run(legacyConvId, studentAId, courseId, questionId, now, now);

  db.prepare(`
    INSERT INTO question_ai_messages
      (id, conversation_id, user_id, question_id, seq, role, content, quoted_text, mode, is_bookmarked, added_to_note, created_at)
    VALUES (?, ?, ?, ?, 1, 'assistant', '历史解析要点：3个冗余ACK触发快重传，不需等待超时。', '', 'detailed', 0, 0, ?)
  `).run(legacyMsgId, legacyConvId, studentAId, questionId, now);
});

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('Question-Side AI Drawer Retirement & Unified Global AI Teacher Acceptance', () => {
  test('1. [Frontend Codebase Hygiene] QuestionAiDrawer deleted, zero references in 4 views, single GlobalSelectionPopover, TextbookView chapter tutor preserved', () => {
    const root = process.cwd();
    assert.equal(fs.existsSync(path.join(root, 'src/components/QuestionAiDrawer.tsx')), false, 'QuestionAiDrawer.tsx must be removed');

    for (const rel of [
      'src/components/DrillView.tsx',
      'src/components/MockExamView.tsx',
      'src/components/MistakesView.tsx',
      'src/components/SpecialtyView.tsx',
    ]) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.ok(!src.includes('QuestionAiDrawer'), `${rel} must not reference QuestionAiDrawer`);
      assert.ok(!src.includes('SelectionAskPopover'), `${rel} must not reference SelectionAskPopover`);
      assert.ok(!src.includes('ec_qai_width'), `${rel} must not reference ec_qai_width`);
      assert.match(src, /openTeacher\(/, `${rel} must invoke GlobalAiTeacher via openTeacher(...)`);
      assert.match(src, /useRegisterAiPageContext\(/, `${rel} must register live page context`);
    }

    // DrillView right workbench has ONLY 2 tabs (题目导航 + 笔记), NO AI助教 tab
    const drillSrc = fs.readFileSync(path.join(root, 'src/components/DrillView.tsx'), 'utf8');
    assert.ok(!drillSrc.includes("setRightTab('ai')"), 'DrillView must not have ai rightTab');
    assert.ok(!drillSrc.includes('AI助教'), 'DrillView must not render AI助教 tab');
    assert.match(drillSrc, /题目导航/);
    assert.match(drillSrc, /笔记/);

    // App.tsx keeps GlobalAiTeacher + GlobalSelectionPopover
    const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
    assert.match(appSrc, /<GlobalAiTeacher/);
    assert.match(appSrc, /<GlobalSelectionPopover/);

    // TextbookView independent chapter AI tutor is preserved untouched
    const textbookSrc = fs.readFileSync(path.join(root, 'src/components/TextbookView.tsx'), 'utf8');
    assert.match(textbookSrc, /本章专属 AI 助教/);

    // Legacy drawer API wrappers removed from aiAgentApi
    const apiSrc = fs.readFileSync(path.join(root, 'src/features/ai-agent/api.ts'), 'utf8');
    assert.ok(!apiSrc.includes('/api/question-ai/'), 'Legacy /api/question-ai/ wrappers must be removed from aiAgentApi');

    // Help catalog updated from 3-tab to 2-tab + floating global teacher
    const helpSrc = fs.readFileSync(path.join(root, 'server/services/systemHelpCatalog.ts'), 'utf8');
    assert.ok(!helpSrc.includes('右侧三标签工作区'), 'Help catalog must not mention retired 右侧三标签工作区');
    assert.match(helpSrc, /右侧双标签工作区/);
  });

  test('2. [Backend Deprecation & History Preservation] Legacy write routes return HTTP 410 without creating rows; historical data stays readable & append-to-note works', async () => {
    const beforeConvCount = (db.prepare('SELECT COUNT(*) AS c FROM question_ai_conversations').get() as { c: number }).c;
    const beforeMsgCount = (db.prepare('SELECT COUNT(*) AS c FROM question_ai_messages').get() as { c: number }).c;

    // All legacy write/create/delete endpoints return 410 Gone
    const createRes = await apiReq('POST', `/api/question-ai/question/${questionId}/conversations`, {
      token: studentAToken,
      body: { title: 'should-not-create', mode: 'detailed' },
    });
    assert.equal(createRes.status, 410);
    assert.equal(createRes.json.code, 'QUESTION_AI_DEPRECATED');

    const askRes = await apiReq('POST', `/api/question-ai/question/${questionId}/ask`, {
      token: studentAToken,
      body: { message: '请讲这道题' },
    });
    assert.equal(askRes.status, 410);
    assert.equal(askRes.json.code, 'QUESTION_AI_DEPRECATED');

    const delAllRes = await apiReq('DELETE', `/api/question-ai/question/${questionId}/conversations`, {
      token: studentAToken,
    });
    assert.equal(delAllRes.status, 410);

    const delOneRes = await apiReq('DELETE', `/api/question-ai/conversations/${legacyConvId}`, {
      token: studentAToken,
    });
    assert.equal(delOneRes.status, 410);

    // Zero new orphan rows created, zero historical rows deleted!
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM question_ai_conversations').get() as { c: number }).c, beforeConvCount);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM question_ai_messages').get() as { c: number }).c, beforeMsgCount);

    // Historical conversation remains readable in BOTH read-only legacy state AND Global AI Teacher unified history!
    const stateA = await apiReq('GET', `/api/question-ai/question/${questionId}/state`, { token: studentAToken });
    assert.equal(stateA.status, 200);
    assert.equal(stateA.json.deprecated, true);
    assert.equal(stateA.json.readOnly, true);
    assert.equal((stateA.json.conversations as unknown[]).length, 1);
    assert.equal((stateA.json.messages as unknown[]).length, 1);

    const unifiedA = await apiReq('GET', '/api/ai-agent/conversations', { token: studentAToken });
    assert.equal(unifiedA.status, 200);
    const itemsA = unifiedA.json.items as Array<{ id: string }>;
    assert.ok(itemsA.some((c) => c.id === `legacy_q:${legacyConvId}`), 'GlobalAiTeacher history must still surface legacy question conversations');

    // Seed an existing personal note for Student A, then append historical AI message -> MUST APPEND without overwriting!
    const initNote = await apiReq('PUT', '/api/hub/bookmarks', {
      token: studentAToken,
      body: { courseId, targetType: 'question', targetId: questionId, isBookmarked: true, noteMarkdown: '学生A原有笔记内容' },
    });
    assert.equal(initNote.status, 200);

    const bmMsg = await apiReq('PATCH', `/api/question-ai/messages/${legacyMsgId}/bookmark`, { token: studentAToken });
    assert.equal(bmMsg.status, 200);
    assert.equal(bmMsg.json.isBookmarked, true);

    const addNote = await apiReq('POST', `/api/question-ai/messages/${legacyMsgId}/add-to-note`, { token: studentAToken });
    assert.equal(addNote.status, 200);
    assert.match(String(addNote.json.noteMarkdown), /学生A原有笔记内容/);
    assert.match(String(addNote.json.noteMarkdown), /3个冗余ACK触发快重传/);
  });

  test('3. [Context Hydration, Strict Multi-Account Isolation & Role Protection] GlobalAiTeacher hydrates full question context and isolates Student A vs Student B', async () => {
    // Hydrate question context for GlobalAiTeacher (stem, options, linked KPs, user draft, answer, explanation)
    const hydrated = hydratePageContextForUser(
      { id: studentAId, username: 'retire_stu_a', displayName: '学生A', role: 'student' },
      {
        pageId: 'drill',
        pageTitle: '专项题型刷题',
        courseId,
        courseName: '计算机网络（助教下线验收课）',
        questionId,
        questionIndex: 1,
        questionTotal: 10,
        userAnswerDraft: 'B',
        answerRevealed: true,
      },
      '为什么选 C 不选 B？'
    );
    assert.equal(hydrated.hasQuestionContext, true);
    assert.match(hydrated.structuredSummary, /TCP 收到 3 个冗余 ACK/);
    assert.match(hydrated.structuredSummary, /快重传/);
    assert.match(hydrated.structuredSummary, /TCP 拥塞控制/);
    assert.match(hydrated.structuredSummary, /用户当前草稿作答：B/);
    assert.match(hydrated.structuredSummary, /参考答案：C/);
    assert.match(hydrated.structuredSummary, /原题解析：连续收到 3 个冗余 ACK/);

    // Student B CANNOT see Student A's legacy AI conversations, global conversations, or personal notes!
    const stateB = await apiReq('GET', `/api/question-ai/question/${questionId}/state`, { token: studentBToken });
    assert.equal(stateB.status, 200);
    assert.equal((stateB.json.conversations as unknown[]).length, 0);

    const unifiedB = await apiReq('GET', '/api/ai-agent/conversations', { token: studentBToken });
    assert.equal(unifiedB.status, 200);
    assert.equal((unifiedB.json.items as unknown[]).length, 0);

    const stealMsgBm = await apiReq('PATCH', `/api/question-ai/messages/${legacyMsgId}/bookmark`, { token: studentBToken });
    assert.equal(stealMsgBm.status, 404);

    const stealMsgNote = await apiReq('POST', `/api/question-ai/messages/${legacyMsgId}/add-to-note`, { token: studentBToken });
    assert.equal(stealMsgNote.status, 404);

    // GlobalAiTeacher save_personal_note appends to Student A's existing note without overwriting
    const toolNote = await apiReq('POST', '/api/ai-agent/tools/save_personal_note/execute', {
      token: studentAToken,
      body: {
        confirmed: true,
        args: {
          courseId,
          targetType: 'question',
          targetId: questionId,
          noteMarkdown: '全局私人老师追加：注意快重传之后进入快恢复。',
          isBookmarked: true,
        },
      },
    });
    assert.equal(toolNote.status, 200);
    const notesA = await apiReq('GET', `/api/hub/bookmarks/course/${courseId}?targetType=question`, { token: studentAToken });
    assert.equal(notesA.status, 200);
    const listA = Array.isArray(notesA.json) ? (notesA.json as Array<{ noteMarkdown?: string; isBookmarked?: boolean }>) : [];
    assert.equal(listA.length, 1);
    assert.equal(listA[0]?.isBookmarked, true);
    assert.match(String(listA[0]?.noteMarkdown), /学生A原有笔记内容/);
    assert.match(String(listA[0]?.noteMarkdown), /3个冗余ACK触发快重传/);
    assert.match(String(listA[0]?.noteMarkdown), /注意快重传之后进入快恢复/);

    const notesB = await apiReq('GET', `/api/hub/bookmarks/course/${courseId}?targetType=question`, { token: studentBToken });
    assert.equal(notesB.status, 200);
    assert.equal(Array.isArray(notesB.json) ? notesB.json.length : 0, 0);

    // Student CANNOT access admin user management endpoint (403)
    const adminCheck = await apiReq('GET', '/api/auth/users', { token: studentAToken });
    assert.equal(adminCheck.status, 403);
  });

  test('4. [Cross-Question Context Isolation] Switching across 10 questions & Mistakes Q1->Q2 wipes all stale draft/reason/chapter/image/reveal fields', () => {
    // Mistakes overview MUST NOT default to records[0]
    const overview = buildMistakesOverviewContext({ courseId, courseName: '计算机网络', count: 5 });
    assert.equal(overview.questionId, null);
    assert.equal(overview.answerRevealed, false);

    // Click "问私人老师" on Mistake #1 (Q1)
    const q1Ctx = buildMistakeQuestionContext({
      courseId,
      courseName: '计算机网络',
      questionId: 'q-mistake-1',
      chapterId: 'ch-1',
      index: 1,
      total: 5,
      lastUserAnswer: '误选A（慢开始）',
      errorCategoryLabel: '概念混淆',
      errorReason: '把快重传记成了超时重传',
      typeLabel: '单选题',
    });
    let state: Partial<AiPageContext> = mergeCleanPageContextPatch({}, q1Ctx, { replace: true });
    state = { ...state, userImageData: 'data:image/png;base64,OLD_Q1_IMAGE', selectedText: 'Q1旧引用' };

    // Highlight text on Mistake #2 (Q2) even if caller ONLY sends `{ questionId: 'q-mistake-2' }` -> ZERO Q1 leakage!
    const partialSwitch = mergeCleanPageContextPatch(state, { questionId: 'q-mistake-2' });
    assert.equal(partialSwitch.questionId, 'q-mistake-2');
    assert.equal(partialSwitch.userAnswerDraft, null);
    assert.equal(partialSwitch.userImageData, null);
    assert.equal(partialSwitch.selectedText, null);
    assert.equal(partialSwitch.chapterId, undefined);
    assert.equal(partialSwitch.questionIndex, undefined);
    assert.equal(partialSwitch.currentAction, undefined);
    assert.equal(partialSwitch.answerRevealed, false);

    // Unified resolver switch to Mistake #2 (Q2) carries ONLY Q2's data
    const q2Ctx = buildMistakeQuestionContext({
      courseId,
      courseName: '计算机网络',
      questionId: 'q-mistake-2',
      chapterId: 'ch-4',
      index: 2,
      total: 5,
      lastUserAnswer: '漏算30dB换算',
      errorCategoryLabel: '计算失误',
      errorReason: '香农公式SNR忘记把分贝转比值',
      typeLabel: '计算题',
    });
    const cleanQ2 = mergeCleanPageContextPatch(state, q2Ctx, { replace: true });
    assert.equal(cleanQ2.questionId, 'q-mistake-2');
    assert.equal(cleanQ2.chapterId, 'ch-4');
    assert.equal(cleanQ2.questionIndex, 2);
    assert.equal(cleanQ2.userAnswerDraft, '漏算30dB换算');
    assert.equal(cleanQ2.userImageData, null);
    assert.match(String(cleanQ2.currentAction), /香农公式SNR/);
    assert.doesNotMatch(String(cleanQ2.currentAction), /快重传/);

    // 10 consecutive question switches in DrillView (alternating answered/unanswered & skim stages)
    let drillState: Partial<AiPageContext> = {};
    for (let i = 1; i <= 10; i++) {
      const isAnswered = i % 2 === 1;
      const next = buildDrillQuestionContext({
        courseId,
        courseName: '计算机网络',
        questionId: `drill-q-${i}`,
        chapterId: `ch-${i}`,
        index: i,
        total: 10,
        isSkimMode: i >= 8,
        skimStage: i === 10 ? 3 : 1,
        userAnswerDraft: isAnswered ? `ANS_${i}` : null,
        userImageData: isAnswered ? `img_${i}` : null,
        answerRevealed: isAnswered,
      });
      drillState = mergeCleanPageContextPatch(drillState, next);
      assert.equal(drillState.questionId, `drill-q-${i}`);
      assert.equal(drillState.chapterId, `ch-${i}`);
      assert.equal(drillState.questionIndex, i);
      if (i >= 8) {
        // Skim mode never leaks previous formal draft or image; stage 1 -> unrevealed, stage 3 -> revealed
        assert.equal(drillState.userAnswerDraft, null);
        assert.equal(drillState.userImageData, null);
        assert.equal(drillState.answerRevealed, i === 10);
      } else {
        assert.equal(drillState.userAnswerDraft, isAnswered ? `ANS_${i}` : null);
        assert.equal(drillState.userImageData, isAnswered ? `img_${i}` : null);
        assert.equal(drillState.answerRevealed, isAnswered);
      }
    }

    // Formal mock exam in_progress MUST suppress answerRevealed & userAnswerDraft
    const activeExamCtx = buildMockExamQuestionContext({
      courseId,
      courseName: '计算机网络',
      examId: 'exam-live-1',
      examTitle: '期末全真模拟卷',
      examStatus: 'in_progress',
      questionId: 'exam-q-1',
      chapterId: 'ch-2',
      index: 1,
      total: 20,
      userAnswerDraft: 'C',
    });
    assert.equal(activeExamCtx.examStatus, 'in_progress');
    assert.equal(activeExamCtx.answerRevealed, false);
    assert.equal(activeExamCtx.userAnswerDraft, null);

    // Frontend source invariants for unified context & legacy message controls
    const repoRoot = process.cwd();
    const mistakesSrc = fs.readFileSync(path.join(repoRoot, 'src/components/MistakesView.tsx'), 'utf-8');
    assert.doesNotMatch(mistakesSrc, /records\[0\]\?\.questionId/, 'MistakesView must NOT default questionId to records[0]');
    for (const rel of [
      'src/components/MistakesView.tsx',
      'src/components/DrillView.tsx',
      'src/components/SpecialtyView.tsx',
      'src/components/MockExamView.tsx',
    ]) {
      const src = fs.readFileSync(path.join(repoRoot, rel), 'utf-8');
      assert.match(src, /useRegisterQuestionContextResolver/, `${rel} must register unified QuestionContextResolver`);
      assert.match(src, /data-qid=/, `${rel} must tag question container with data-qid`);
    }
    const teacherSrc = fs.readFileSync(path.join(repoRoot, 'src/features/ai-agent/components/GlobalAiTeacher.tsx'), 'utf-8');
    assert.match(teacherSrc, /data-testid="ai-msg-bookmark-btn"/, 'GlobalAiTeacher must expose bookmark button for all messages including legacy_m');
    assert.match(teacherSrc, /data-testid="ai-msg-add-note-btn"/, 'GlobalAiTeacher must expose add-to-note button for all messages including legacy_m');
  });

  test('5. [Server Formal Exam Lock & Unanswered Hint Consistency] Active formal mock exam blocks AI even across tabs; Round 2 unanswered withholds old Round 1 answer/feedback', () => {
    const now = nowIso();
    // Seed a historical Round 1 attempt for Student A on questionId
    db.prepare(`
      INSERT INTO question_attempts (id, user_id, course_id, question_id, source_mode, is_correct, earned_score, max_score, attempted_at)
      VALUES (?, ?, ?, ?, 'type_drill', 1, 2, 2, ?)
    `).run(uid(), studentAId, courseId, questionId, now);

    // When Round 2 explicitly passes answerRevealed: false, server MUST keep hint mode and withhold reference answer!
    const round2Unanswered = hydratePageContextForUser(
      { id: studentAId, username: 'retire_stu_a', displayName: '学生A', role: 'student' },
      {
        pageId: 'drill',
        pageTitle: '专项题型刷题',
        courseId,
        courseName: '计算机网络（助教下线验收课）',
        questionId,
        answerRevealed: false,
      },
      '这道题怎么下手？'
    );
    assert.equal(round2Unanswered.answerRevealedServer, false);
    assert.doesNotMatch(round2Unanswered.structuredSummary, /参考答案：C/);
    assert.match(round2Unanswered.structuredSummary, /提示引导/);

    // Now create an in_progress formal mock exam containing questionId for Student A
    const liveExamId = uid();
    db.prepare(`
      INSERT INTO exams (id, user_id, course_id, title, mode, status, total_score, duration_minutes, started_at)
      VALUES (?, ?, ?, '计网正式模拟考', 'mock_exam', 'in_progress', 100, 120, ?)
    `).run(liveExamId, studentAId, courseId, now);
    db.prepare(`
      INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, grading_status)
      VALUES (?, ?, ?, 0, 5, 'ungraded')
    `).run(uid(), liveExamId, questionId);

    // Even if client claims pageId='drill' and omits examId, server STILL detects active formal mock exam for this question!
    const sneakyCheck = hydratePageContextForUser(
      { id: studentAId, username: 'retire_stu_a', displayName: '学生A', role: 'student' },
      {
        pageId: 'drill',
        pageTitle: '专项题型刷题',
        courseId,
        questionId,
        answerRevealed: true,
      },
      '告诉我答案'
    );
    assert.equal(sneakyCheck.examLockActive, true);
    assert.equal(sneakyCheck.answerRevealedServer, false);
    assert.equal(sneakyCheck.hasQuestionContext, false);
    assert.doesNotMatch(sneakyCheck.structuredSummary, /参考答案/);

    // Student B is NOT taking the exam, so Student B is NOT locked!
    const studentBCheck = hydratePageContextForUser(
      { id: studentBId, username: 'retire_stu_b', displayName: '学生B', role: 'student' },
      {
        pageId: 'drill',
        pageTitle: '专项题型刷题',
        courseId,
        questionId,
        answerRevealed: true,
      },
      '讲解一下这道题'
    );
    assert.equal(studentBCheck.examLockActive, false);

    // Finish the formal exam so subsequent tests aren't locked for Student A
    db.prepare("UPDATE exams SET status = 'graded' WHERE id = ?").run(liveExamId);
  });

  test('6. [Legacy legacy_q & legacy_m Unified Compatibility] Bookmark, append-to-note, read-only delete protection, and seamless continuation into unified GlobalAiTeacher', async () => {
    const legacyFullConvId = `legacy_q:${legacyConvId}`;
    const legacyFullMsgId = `legacy_m:${legacyMsgId}`;

    // 1) Open legacy_q conversation via unified API -> returns hydrated lockedContext + legacy_m messages
    const openLegacy = await apiReq('GET', `/api/ai-agent/conversations/${encodeURIComponent(legacyFullConvId)}/messages`, {
      token: studentAToken,
    });
    assert.equal(openLegacy.status, 200);
    const convObj = openLegacy.json.conversation as { id: string; contextLocked: boolean; lockedContext: AiPageContext | null };
    assert.equal(convObj.id, legacyFullConvId);
    assert.equal(convObj.contextLocked, true);
    assert.equal(convObj.lockedContext?.questionId, questionId);
    assert.equal(convObj.lockedContext?.courseId, courseId);
    const msgs = openLegacy.json.messages as Array<{ id: string }>;
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].id, legacyFullMsgId);

    // 2) Toggle bookmark on legacy_m via unified /api/ai-agent/messages/:id/bookmark
    const bmToggle = await apiReq('PATCH', `/api/ai-agent/messages/${encodeURIComponent(legacyFullMsgId)}/bookmark`, {
      token: studentAToken,
    });
    assert.equal(bmToggle.status, 200);
    assert.equal(typeof bmToggle.json.isBookmarked, 'boolean');

    // Student B CANNOT bookmark or add Student A's legacy_m to note
    const stealBm = await apiReq('PATCH', `/api/ai-agent/messages/${encodeURIComponent(legacyFullMsgId)}/bookmark`, {
      token: studentBToken,
    });
    assert.equal(stealBm.status, 404);
    const stealNote = await apiReq('POST', `/api/ai-agent/messages/${encodeURIComponent(legacyFullMsgId)}/add-to-note`, {
      token: studentBToken,
    });
    assert.equal(stealNote.status, 404);

    // 3) Append a second distinct legacy_m message to personal note via unified /api/ai-agent/messages/:id/add-to-note
    const legacyMsg2RawId = uid();
    const legacyFullMsg2Id = `legacy_m:${legacyMsg2RawId}`;
    db.prepare(`
      INSERT INTO question_ai_messages
        (id, conversation_id, user_id, question_id, seq, role, content, quoted_text, mode, is_bookmarked, added_to_note, created_at)
      VALUES (?, ?, ?, ?, 2, 'assistant', '历史解析补充：快恢复将 ssthresh 设为 cwnd/2 并线性增长。', '', 'detailed', 0, 0, ?)
    `).run(legacyMsg2RawId, legacyConvId, studentAId, questionId, nowIso());

    const addNoteUnified = await apiReq('POST', `/api/ai-agent/messages/${encodeURIComponent(legacyFullMsg2Id)}/add-to-note`, {
      token: studentAToken,
    });
    assert.equal(addNoteUnified.status, 200);
    assert.equal(addNoteUnified.json.targetType, 'question');
    assert.equal(addNoteUnified.json.targetId, questionId);
    assert.match(String(addNoteUnified.json.noteMarkdown), /学生A原有笔记内容/);
    assert.match(String(addNoteUnified.json.noteMarkdown), /历史题目 AI 助教笔记/);
    assert.match(String(addNoteUnified.json.noteMarkdown), /快恢复将 ssthresh 设为 cwnd\/2/);

    // 4) DELETE legacy_q archive is blocked as read-only (historical rows preserved!)
    const delLegacy = await apiReq('DELETE', `/api/ai-agent/conversations/${encodeURIComponent(legacyFullConvId)}`, {
      token: studentAToken,
    });
    assert.equal(delLegacy.status, 400);
    assert.equal(delLegacy.json.code, 'LEGACY_READONLY');
    const stillExists = db.prepare('SELECT COUNT(*) AS c FROM question_ai_conversations WHERE id = ?').get(legacyConvId) as { c: number };
    assert.equal(stillExists.c, 1);

    // 5) Continuing a legacy_q conversation streams into a NEW unified ai_conversations record (0 legacy writes!)
    let capturedSystemPrompt = '';
    const mockLlm = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body) as { messages?: Array<{ role: string; content: string }> };
          capturedSystemPrompt = parsed.messages?.find((m) => m.role === 'system')?.content || '';
        } catch {
          // ignore
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '已接续历史题目对话：快重传之后立即进入快恢复阶段。' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', () => resolve()));
    const mockPort = (mockLlm.address() as { port: number }).port;

    try {
      const { updateAdminProviderConfig } = await import('../infrastructure/ai/index.ts');
      updateAdminProviderConfig('deepseek', {
        enabled: true,
        apiBaseUrl: `http://127.0.0.1:${mockPort}`,
        apiKey: 'sk-test-local-mock-key',
        defaultModel: 'deepseek-chat',
        availableModels: ['deepseek-chat'],
      });

      const legConvBefore = (db.prepare('SELECT COUNT(*) AS c FROM question_ai_conversations').get() as { c: number }).c;
      const legMsgBefore = (db.prepare('SELECT COUNT(*) AS c FROM question_ai_messages').get() as { c: number }).c;

      const streamRes = await fetch(`${baseUrl}/api/ai-agent/chat/stream`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${studentAToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          conversationId: legacyFullConvId,
          message: '接着上次讲的，快重传之后 cwnd 怎么变？',
          providerId: 'deepseek',
          model: 'deepseek-chat',
          pageContext: {
            pageId: 'drill',
            pageTitle: '专项题型刷题',
            courseId,
            questionId,
            answerRevealed: true,
          },
        }),
      });
      assert.equal(streamRes.status, 200);
      const sseText = await streamRes.text();
      assert.match(sseText, /已接续历史题目对话/);
      assert.match(capturedSystemPrompt, /接续自只读历史题目对话/);
      assert.match(capturedSystemPrompt, /3个冗余ACK触发快重传/);

      // ZERO writes to legacy tables, AND 1 new unified conversation created in ai_conversations!
      const legConvAfter = (db.prepare('SELECT COUNT(*) AS c FROM question_ai_conversations').get() as { c: number }).c;
      const legMsgAfter = (db.prepare('SELECT COUNT(*) AS c FROM question_ai_messages').get() as { c: number }).c;
      assert.equal(legConvAfter, legConvBefore);
      assert.equal(legMsgAfter, legMsgBefore);

      const unifiedConvs = db
        .prepare('SELECT id, title, summary_memory FROM ai_conversations WHERE user_id = ?')
        .all(studentAId) as Array<{ id: string; title: string; summary_memory: string }>;
      assert.ok(unifiedConvs.length >= 1);
      assert.ok(unifiedConvs.some((c) => c.title.startsWith('续聊 ·')));
    } finally {
      await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
    }
  });
});
