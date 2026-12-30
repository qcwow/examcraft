import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import express from 'express';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-choice-quality-'));
process.env.EXAMCRAFT_DATA_DIR = tmpDir;
process.env.ADMIN_PASSWORD = 'ChoiceAdminPass!2026';

const { db, uid, nowIso } = await import('../db.ts');
const { hashPassword } = await import('../services/password.ts');
const { computeStemHash } = await import('../services/bankHealth.ts');
const {
  inspectChoiceQuestion,
  scanQuestionBankChoiceQuality,
  previewChoiceGradeImpact,
  repairChoiceQuestionsByAdmin,
  rollbackChoiceQuestionsByAdmin,
} = await import('../services/choiceOptionQuality.ts');
const { runAiQuestionQualityGate } = await import('../services/questionQuality.ts');
const { questionRoutes, listQuestionsForUser, verifyQuestionByAdmin } = await import('../modules/question/index.ts');
const { createMockExamForUser } = await import('../modules/exam/index.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const kpEngineRoutes = (await import('../routes/kpEngine.ts')).default;
const { authMiddleware } = await import('../shared/authContext.ts');

let server: http.Server;
let baseUrl = '';
let adminCookie = '';
let studentCookie = '';
let adminUser: { id: string; username: string; displayName: string; role: 'admin' };
let studentUser: { id: string; username: string; displayName: string; role: 'student' };
let courseId = '';

async function apiFetch(urlPath: string, opts: { method?: string; cookie?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, headers: res.headers };
}

function getCookie(headers: Headers): string {
  const raw = headers.get('set-cookie') || '';
  const m = raw.match(/examcraft_session=[^;]+/);
  return m ? m[0] : '';
}

before(async () => {
  const now = nowIso();
  const adminRow = db.prepare("SELECT id, username, display_name FROM users WHERE role = 'admin' LIMIT 1").get() as {
    id: string;
    username: string;
    display_name: string;
  };
  adminUser = { id: adminRow.id, username: adminRow.username, displayName: adminRow.display_name, role: 'admin' };

  const studentId = uid();
  db.prepare(
    "INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at) VALUES (?, 'cq_student', '测试学生', ?, 'student', 1, ?, ?)"
  ).run(studentId, hashPassword('StudentPass!2026'), now, now);
  studentUser = { id: studentId, username: 'cq_student', displayName: '测试学生', role: 'student' };

  courseId = uid();
  db.prepare(
    `INSERT INTO courses (id, name, description, exam_date, target_score, exam_blueprint, visibility, publish_status, created_at, updated_at)
     VALUES (?, '选择题质量测试课程', '回归测试课程', '2027-01-10', 90, '{}', 'public', 'approved', ?, ?)`
  ).run(courseId, now, now);
  db.prepare(
    "INSERT INTO user_courses (user_id, course_id, shelf_status, joined_at, updated_at) VALUES (?, ?, 'active', ?, ?)"
  ).run(studentId, courseId, now, now);

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api/kp-engine', authMiddleware, kpEngineRoutes);
  app.use('/api/questions', authMiddleware, questionRoutes);
  app.use((err: Error & { status?: number; code?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status || 500).json({ error: err.message, code: err.code || 'INTERNAL_ERROR' });
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const adminLogin = await apiFetch('/api/auth/login', {
    method: 'POST',
    body: { username: adminUser.username, password: process.env.ADMIN_PASSWORD },
  });
  assert.equal(adminLogin.status, 200);
  adminCookie = getCookie(adminLogin.headers);

  const studentLogin = await apiFetch('/api/auth/login', {
    method: 'POST',
    body: { username: 'cq_student', password: 'StudentPass!2026' },
  });
  assert.equal(studentLogin.status, 200);
  studentCookie = getCookie(studentLogin.headers);
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Choice Option Quality & Repair Regression Suite', () => {
  it('1. Accurately detects and splits all 5+ desensitized production glued-option samples and punctuation variants', () => {
    const cases = [
      {
        name: 'Sample 1: Chinese merged with C. no space (answer A)',
        type: 'single_choice',
        options: ['A. 共同富裕', 'B. 社会和谐C.人民主体地位', 'D. 解决社会主要矛盾'],
        answer: 'A',
        expected: ['A. 共同富裕', 'B. 社会和谐', 'C. 人民主体地位', 'D. 解决社会主要矛盾'],
      },
      {
        name: 'Sample 2: Chinese merged with space + bare C followed by 和平 without punctuation (answer B)',
        type: 'single_choice',
        options: [
          'A. 经济、安全、公平、正义、合作、共赢',
          'B. 和平、发展、公平、正义、民主、自由 C和平、发展、合作、开放、民主、自由',
          'D. 经济、发展、合作、包容、民主、共赢',
        ],
        answer: 'B',
        expected: [
          'A. 经济、安全、公平、正义、合作、共赢',
          'B. 和平、发展、公平、正义、民主、自由',
          'C. 和平、发展、合作、开放、民主、自由',
          'D. 经济、发展、合作、包容、民主、共赢',
        ],
      },
      {
        name: 'Sample 3: Multiple choice merged C. with unselectable C in ABCD',
        type: 'multiple_choice',
        options: ['A. 个人服从组织', 'B. 少数服从多数C.下级服从上级', 'D. 全员服从大会决议'],
        answer: 'ABCD',
        expected: ['A. 个人服从组织', 'B. 少数服从多数', 'C. 下级服从上级', 'D. 全员服从大会决议'],
      },
      {
        name: 'Sample 4: Multiple choice merged C. with unselectable C in ACD',
        type: 'multiple_choice',
        options: ['A. 目标为了群众', 'B. 目标便利群众C.目标依靠群众', 'D. 成果由群众共享'],
        answer: 'ACD',
        expected: ['A. 目标为了群众', 'B. 目标便利群众', 'C. 目标依靠群众', 'D. 成果由群众共享'],
      },
      {
        name: 'Sample 5: ASCII protocol merged POPC. SNMP with unselectable C',
        type: 'single_choice',
        options: ['A. FTP', 'B. POPC. SNMP', 'D. SMTP'],
        answer: 'C',
        expected: ['A. FTP', 'B. POP', 'C. SNMP', 'D. SMTP'],
      },
      {
        name: 'Sample 6: ASCII protocol merged TelnetC. SNMP with unselectable C',
        type: 'single_choice',
        options: ['A. FTP', 'B. TelnetC. SNMP', 'D. SMTP'],
        answer: 'C',
        expected: ['A. FTP', 'B. Telnet', 'C. SNMP', 'D. SMTP'],
      },
      {
        name: 'Variant formats: Chinese dot, ideographic comma, parentheses',
        type: 'single_choice',
        options: ['A、节点一', 'B）节点二C。节点三', 'D：节点四'],
        answer: 'C',
        expected: ['A. 节点一', 'B. 节点二', 'C. 节点三', 'D. 节点四'],
      },
    ];

    for (const tc of cases) {
      const res = inspectChoiceQuestion({ type: tc.type, options: tc.options, answer: tc.answer });
      assert.equal(res.valid, false, `${tc.name} should be flagged invalid`);
      assert.equal(res.repairability, 'auto_high', `${tc.name} should be auto_high`);
      assert.ok(
        res.anomalies.some((a) => a.code === 'option_merged'),
        `${tc.name} should report option_merged`
      );
      assert.deepEqual(res.proposedOptions, tc.expected, `${tc.name} split mismatch`);

      // Verify post-repair passes with zero anomalies
      const post = inspectChoiceQuestion({ type: tc.type, options: res.proposedOptions, answer: tc.answer });
      assert.equal(post.valid, true, `${tc.name} repaired options must be valid`);
    }
  });

  it('2. Zero false positives on valid 3/4/5-option questions, English abbreviations, code, LaTeX, IPv6/MAC, and IP classes', () => {
    const validCases = [
      {
        name: 'Valid 3-option single choice',
        type: 'single_choice',
        options: ['A. 线性时间 O(n)', 'B. 平方时间 O(n^2)', 'C. 对数时间 O(log n)'],
        answer: 'C',
      },
      {
        name: 'Valid 4-option IP Class B/C/D/E',
        type: 'single_choice',
        options: ['A. B 类, 255.255.0.0', 'B. A 类, 255.0.0.0', 'C. C 类, 255.255.0.0', 'D. C 类, 255.255.255.0'],
        answer: 'D',
      },
      {
        name: 'Valid 5-option multiple choice',
        type: 'multiple_choice',
        options: ['A. 选项一', 'B. 选项二', 'C. 选项三', 'D. 选项四', 'E. 选项五'],
        answer: 'ACE',
      },
      {
        name: 'Valid C / C++ / parenthesized CRC acronym',
        type: 'multiple_choice',
        options: [
          'A. 如果没有 STL，部分（C 和 C++）任务仍可完成',
          'B. 循环冗余校验（CRC）与 C 语言位运算',
          'C. D 类多播地址与 E 类保留地址',
          'D. 以上均正确',
        ],
        answer: 'AB',
      },
      {
        name: 'Valid English abbreviations (A.D., B.C., U.S., C.P.U., e.g.)',
        type: 'single_choice',
        options: [
          'A. 公元前 B.C. 200 与公元 A.D. 100',
          'B. 美国 U.S. 标准与 C.P.U. 调度',
          'C. 例如 e.g. 或 i.e. 所示规则',
          'D. 以上均不符合',
        ],
        answer: 'B',
      },
      {
        name: 'Valid code snippets & LaTeX math formulas',
        type: 'single_choice',
        options: [
          'A. 调用 `obj.C.size()` 与 `B.push_back(x)`',
          'B. 源码文件 `mainC.cpp` 与 `std::C`',
          'C. 矩阵点积 $A.B + C.D = 0$ 与函数 $f(C)$',
          'D. 返回值 `nullptr`',
        ],
        answer: 'A',
      },
      {
        name: 'Valid IPv6 & MAC colon notation',
        type: 'single_choice',
        options: [
          'A. 12AB:0:0:CD30::',
          'B. FF60::601:BC::05D7',
          'C. 2001:0DB8:AC10:FE01::',
          'D. FF:12:DD:23:A1:39',
        ],
        answer: 'B',
      },
    ];

    for (const tc of validCases) {
      const res = inspectChoiceQuestion({ type: tc.type, options: tc.options, answer: tc.answer });
      assert.equal(res.valid, true, `${tc.name} had unexpected anomalies: ${JSON.stringify(res.anomalies)}`);
      assert.equal(res.repairability, 'none');
    }
  });

  it('3. Routes duplicate labels, empty options, and answer format errors to manual_review (never blind auto-fix)', () => {
    const dupD = inspectChoiceQuestion({
      type: 'multiple_choice',
      options: ['A. 选项1', 'B. 选项2', 'C. 选项3', 'D. 选项4', 'D. 串入的无关选项'],
      answer: 'AB',
    });
    assert.equal(dupD.valid, false);
    assert.equal(dupD.repairability, 'manual_review');
    assert.ok(dupD.anomalies.some((a) => a.code === 'option_duplicate'));

    const emptyOpt = inspectChoiceQuestion({
      type: 'single_choice',
      options: ['A. 正常', 'B. ', 'C. 正常三', 'D. 正常四'],
      answer: 'A',
    });
    assert.equal(emptyOpt.valid, false);
    assert.equal(emptyOpt.repairability, 'manual_review');
    assert.ok(emptyOpt.anomalies.some((a) => a.code === 'option_empty'));

    const singleMultiAns = inspectChoiceQuestion({
      type: 'single_choice',
      options: ['A. 一', 'B. 二', 'C. 三', 'D. 四'],
      answer: 'AB',
    });
    assert.equal(singleMultiAns.valid, false);
    assert.equal(singleMultiAns.repairability, 'manual_review');
    assert.ok(singleMultiAns.anomalies.some((a) => a.code === 'single_choice_multi_answer'));

    const multiSingleAns = inspectChoiceQuestion({
      type: 'multiple_choice',
      options: ['A. 一', 'B. 二', 'C. 三', 'D. 四'],
      answer: 'C',
    });
    assert.equal(multiSingleAns.valid, false);
    assert.equal(multiSingleAns.repairability, 'manual_review');
    assert.ok(multiSingleAns.anomalies.some((a) => a.code === 'multiple_choice_invalid_answer'));
  });

  it('4. Enforces ingestion gate, blocks broken questions from human_verified/drill/mock, previews grade impact, repairs with backup & rolls back cleanly', async () => {
    const now = nowIso();

    // 4a. Ingestion gate rejects malformed choice question
    const rejectedGate = runAiQuestionQualityGate({
      courseId,
      type: 'single_choice',
      stem: '测试粘连入库拦截题干：以下哪个协议无连接？',
      options: ['A. FTP', 'B. TelnetC. SNMP', 'D. SMTP'],
      answer: 'C',
      userId: adminUser.id,
      targetShared: true,
    });
    assert.equal(rejectedGate.action, 'reject');
    assert.match(rejectedGate.rejectReason || '', /结构校验未通过/);

    // Seed 1 valid public question + 1 glued-option question (answer C unselectable) + 1 manual_review duplicate-D question
    const validQId = uid();
    const gluedQId = uid();
    const dupQId = uid();

    const insertQ = db.prepare(`
      INSERT INTO questions (
        id, course_id, source, type, difficulty, stem, options_json, answer, explanation,
        knowledge_points_json, tags_json, verified_status, quality_status, scope_status,
        visibility, owner_user_id, stem_hash, created_at
      ) VALUES (?, ?, 'extracted_past_exam', ?, 'medium', ?, ?, ?, '解析内容充足且规范', '[]', '[]', 'unverified', 'unverified', 'in_scope', 'public', NULL, ?, ?)
    `);

    insertQ.run(
      validQId,
      courseId,
      'single_choice',
      '正常公共单选题：以下哪个协议使用 TCP？',
      JSON.stringify(['A. HTTP', 'B. UDP', 'C. ICMP', 'D. ARP']),
      'A',
      computeStemHash('正常公共单选题：以下哪个协议使用 TCP？'),
      now
    );
    insertQ.run(
      gluedQId,
      courseId,
      'single_choice',
      '粘连异常题：以下不支持 Email 服务的协议是？',
      JSON.stringify(['A. FTP', 'B. POPC. SNMP', 'D. SMTP']),
      'C',
      computeStemHash('粘连异常题：以下不支持 Email 服务的协议是？'),
      now
    );
    insertQ.run(
      dupQId,
      courseId,
      'multiple_choice',
      '重复编号异常题：以下哪些属于传输层协议？',
      JSON.stringify(['A. TCP', 'B. UDP', 'C. IP', 'D. ARP', 'D. 串入无关项']),
      'AB',
      computeStemHash('重复编号异常题：以下哪些属于传输层协议？'),
      now
    );

    // Seed a historical wrong attempt + mistake on the glued question (student couldn't pick C!)
    const attId = uid();
    db.prepare(`
      INSERT INTO question_attempts (
        id, course_id, question_id, source_mode, score_ratio, earned_score, max_score,
        is_correct, difficulty, grading_status, attempted_at, user_id, shanghai_date, ownership_status
      ) VALUES (?, ?, ?, 'type_drill', 0, 0, 2, 0, 'medium', 'graded', ?, ?, '2026-12-30', 'verified')
    `).run(attId, courseId, gluedQId, now, studentUser.id);
    db.prepare(`
      INSERT INTO mistake_records (
        id, user_id, course_id, question_id, first_wrong_at, last_wrong_at, last_attempt_at,
        wrong_count, status, updated_at, ownership_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, 'verified')
    `).run(uid(), studentUser.id, courseId, gluedQId, now, now, now, now);

    // 4b. Broken questions are excluded from drill and mock exam assembly!
    const drillList = listQuestionsForUser({ courseId, userId: studentUser.id }, studentUser);
    assert.deepEqual(
      drillList.map((q) => q.id),
      [validQId],
      'Broken choice questions must be excluded from drill list'
    );

    const mock = await createMockExamForUser(studentUser, {
      courseId,
      title: '质量过滤测试模考',
      sourceMode: 'bank_only',
      sharePolicy: 'course_shared',
      allowIncomplete: true,
      customBlueprint: {
        durationMinutes: 60,
        sections: [{ type: 'single_choice', label: '单选', count: 2, scorePerQuestion: 2 }],
        difficultyDistribution: { easy: 0.3, medium: 0.5, hard: 0.2 },
        extraInstructions: '',
      },
    });
    assert.equal(mock.questionCount, 1, 'Mock exam must pick only the 1 structurally valid question');
    const mockItems = db
      .prepare('SELECT question_id FROM exam_items WHERE exam_id = ?')
      .all(mock.id) as Array<{ question_id: string }>;
    assert.deepEqual(
      mockItems.map((i) => i.question_id),
      [validQId]
    );

    // 4c. Broken question cannot be marked human_verified
    await assert.rejects(
      () => verifyQuestionByAdmin(gluedQId, { answer: 'C' }),
      (err: Error & { code?: string }) => err.code === 'CHOICE_STRUCTURE_INVALID'
    );

    // 4d. Student is forbidden from admin choice-quality/repair endpoints
    const stuScan = await apiFetch(`/api/kp-engine/course/${courseId}/choice-quality`, { cookie: studentCookie });
    assert.equal(stuScan.status, 403);
    const stuRepair = await apiFetch(`/api/kp-engine/course/${courseId}/choice-quality/repair`, {
      method: 'POST',
      cookie: studentCookie,
      body: { mode: 'batch_auto' },
    });
    assert.equal(stuRepair.status, 403);

    // 4e. Admin scan & grade impact preview (read-only)
    const scan = scanQuestionBankChoiceQuality({ courseId });
    assert.equal(scan.totalChoiceQuestionsScanned, 3);
    assert.equal(scan.anomalyCount, 2);
    assert.equal(scan.autoRepairableCount, 1);
    assert.equal(scan.manualReviewCount, 1);

    const impact = previewChoiceGradeImpact({ courseId });
    assert.equal(impact.affectedAttemptsCount, 1);
    assert.equal(impact.potentiallyMisgradedCount, 1);
    assert.equal(impact.affectedMistakesCount, 1);
    assert.deepEqual(impact.items[0].unselectableAnswerLetters, ['C']);

    // 4f. Dry-run preview does not mutate DB
    const dryRes = repairChoiceQuestionsByAdmin(adminUser, { courseId, mode: 'batch_auto', dryRun: true });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.repairedCount, 1);
    assert.equal(dryRes.skippedCount, 1);
    assert.equal(dryRes.backupDbPath, null);

    // 4g. Apply batch_auto repair: fixes gluedQId, skips dupQId, preserves ID + historical score untouched!
    const applyRes = await apiFetch(`/api/kp-engine/course/${courseId}/choice-quality/repair`, {
      method: 'POST',
      cookie: adminCookie,
      body: { mode: 'batch_auto', dryRun: false },
    });
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.repairedCount, 1);
    assert.equal(applyRes.json.skippedCount, 1);
    assert.ok(typeof applyRes.json.backupDbPath === 'string' && fs.existsSync(String(applyRes.json.backupDbPath)));
    const rollbackFile = String(applyRes.json.rollbackFileName);
    assert.ok(rollbackFile.startsWith('choice_repair_rollback_'));

    const repairedRow = db.prepare('SELECT id, options_json FROM questions WHERE id = ?').get(gluedQId) as {
      id: string;
      options_json: string;
    };
    assert.deepEqual(JSON.parse(repairedRow.options_json), ['A. FTP', 'B. POP', 'C. SNMP', 'D. SMTP']);

    // Historical score must remain untouched!
    const attAfter = db.prepare('SELECT earned_score, is_correct FROM question_attempts WHERE id = ?').get(attId) as {
      earned_score: number;
      is_correct: number;
    };
    assert.equal(attAfter.earned_score, 0);
    assert.equal(attAfter.is_correct, 0);

    // Now repaired question enters drill & can be marked human_verified!
    const drillAfter = listQuestionsForUser({ courseId, userId: studentUser.id }, studentUser);
    assert.equal(drillAfter.length, 2);
    const verified = await verifyQuestionByAdmin(gluedQId, { answer: 'C' });
    assert.equal(verified.verifiedStatus, 'human_verified');

    // 4h. Rollback restores exact original options
    const rbRes = rollbackChoiceQuestionsByAdmin(adminUser, rollbackFile);
    assert.equal(rbRes.restoredCount, 1);
    const restoredRow = db.prepare('SELECT options_json, verified_status FROM questions WHERE id = ?').get(gluedQId) as {
      options_json: string;
      verified_status: string;
    };
    assert.deepEqual(JSON.parse(restoredRow.options_json), ['A. FTP', 'B. POPC. SNMP', 'D. SMTP']);
    assert.equal(restoredRow.verified_status, 'unverified');
  });
});
