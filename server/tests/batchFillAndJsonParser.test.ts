import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuthUser } from '../../shared/contracts/index.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-batchfill-test-'));
process.env.EXAMCRAFT_DATA_DIR = tmpDir;
process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'BatchFillTestAdmin!2026';

const { db, uid, nowIso, DEFAULT_BLUEPRINT } = await import('../db.ts');
const { runMigrations } = await import('../migrations.ts');
const { AiJsonParseError, extractJsonFromLLM } = await import('../services/llm.ts');
const {
  listBatchFillJobsForAdmin,
  pauseBatchFillJobForAdmin,
  recoverInterruptedBatchFillJobs,
  resumeBatchFillJobForAdmin,
  startBatchFillJobForAdmin,
  validateGapFillStartParams,
} = await import('../services/batchFill.service.ts');
const { computeStemHash } = await import('../services/bankHealth.ts');
const { insertQuestionRecord } = await import('../modules/question/question.repository.ts');

let adminUser: AuthUser;
let studentUser: AuthUser;
let courseId: string;

function insertTestUser(username: string, role: 'admin' | 'student'): AuthUser {
  const id = uid();
  const now = nowIso();
  db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at)
     VALUES (?, ?, ?, 'dummy-hash', ?, 1, ?, ?)`
  ).run(id, username, username, role, now, now);
  return { id, username, displayName: username, role };
}

function makeChoiceQ(tag: string, idx: number) {
  return {
    difficulty: 'medium',
    stem: `【${tag}】关于系统设计核心概念的第 ${idx} 道测试选择题，哪项表述最准确？`,
    options: ['A. 选项甲', 'B. 选项乙', 'C. 选项丙', 'D. 选项丁'],
    answer: 'B',
    explanation: `这是第 ${idx} 题解析，含公式 $O(n \\log n)$。`,
    knowledgePoints: ['系统建模'],
  };
}

before(() => {
  runMigrations(db, path.join(tmpDir, 'review.db'), { skipBackup: true });
  adminUser = insertTestUser('bf_admin', 'admin');
  studentUser = insertTestUser('bf_student', 'student');

  const now = nowIso();
  courseId = uid();
  db.prepare(
    `INSERT INTO courses (id, name, exam_date, exam_blueprint, visibility, created_at, updated_at)
     VALUES (?, 'UML与算法综合测试课', '2027-01-20', ?, 'public', ?, ?)`
  ).run(courseId, JSON.stringify(DEFAULT_BLUEPRINT), now, now);

  db.prepare(
    `INSERT INTO knowledge_points (id, course_id, chapter_id, kp_code, name, aliases_json, importance, scope_status, summary, created_at)
     VALUES (?, ?, NULL, 'KP-01', '系统建模', '["UML","用例图","系统建模"]', 'high', 'must_exam', '用例图、类图与状态图建模', ?)`
  ).run(uid(), courseId, now);
});

after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
});

describe('P0 Global AI JSON Parser (extractJsonFromLLM)', () => {
  it('1. Parses valid plain JSON directly', () => {
    const raw = JSON.stringify({ questions: [{ stem: '普通题目', answer: 'A', options: ['A. 1', 'B. 2'] }] });
    const parsed = extractJsonFromLLM<{ questions: Array<{ stem: string }> }>(raw);
    assert.equal(parsed.questions.length, 1);
    assert.equal(parsed.questions[0].stem, '普通题目');
  });

  it('2. Parses JSON containing Mermaid diagram & [系统边界] (reproduces production job 2e2b6603)', () => {
    const mermaidAnswer = [
      '用例图如下：',
      '```mermaid',
      'flowchart LR',
      '  actor1[学生]',
      '  subgraph sb[系统边界]',
      '    uc1((选课))',
      '    uc2((退课))',
      '    uc1 -.->|include| uc2',
      '  end',
      '  actor1 --> uc1',
      '```',
    ].join('\n');

    const raw = JSON.stringify({
      questions: [
        {
          stem: '请绘制选课系统的 UML 用例图并标明系统边界。',
          answer: mermaidAnswer,
          explanation: '使用 subgraph sb[系统边界] 表示系统边界。',
        },
      ],
    });

    const parsed = extractJsonFromLLM<{ questions: Array<{ answer: string }> }>(raw);
    assert.equal(parsed.questions.length, 1);
    assert.ok(parsed.questions[0].answer.includes('```mermaid'));
    assert.ok(parsed.questions[0].answer.includes('subgraph sb[系统边界]'));
  });

  it('3. Parses JSON containing C++, Python, and Markdown code blocks (reproduces production job 896aaf1e)', () => {
    const cppAndPy = [
      'C++ 参考实现：',
      '```cpp',
      '#include <vector>',
      'int solve(const std::vector<int>& v) {',
      '  int sum = 0;',
      '  for (int x : v) { sum += x; }',
      '  return sum;',
      '}',
      '```',
      'Python 对照：',
      '```python',
      'def solve(arr):',
      '    return sum(arr)',
      '```',
    ].join('\n');

    const raw = JSON.stringify({
      questions: [{ stem: '写出求和函数实现。', answer: cppAndPy, explanation: '时间复杂度 O(n)。' }],
    });

    const parsed = extractJsonFromLLM<{ questions: Array<{ answer: string }> }>(raw);
    assert.ok(parsed.questions[0].answer.includes('```cpp'));
    assert.ok(parsed.questions[0].answer.includes('for (int x : v) { sum += x; }'));
    assert.ok(parsed.questions[0].answer.includes('```python'));
  });

  it('4. Parses JSON containing unescaped LaTeX formulas and complex escapes', () => {
    // Deliberately construct raw JSON text with single-backslash LaTeX commands (\frac, \sum, \alpha, \log, \int)
    const raw =
      '{"questions":[{"stem":"计算 $\\frac{1}{n} \\sum_{i=1}^{n} \\alpha_i$ 与 $O(n \\log n)$","answer":"使用 \\int_0^1 x^2 dx = \\frac{1}{3}，引号 \\"测试\\" 保留","explanation":"公式：$$\\\\frac{a}{b}$$"}]}';
    const parsed = extractJsonFromLLM<{ questions: Array<{ stem: string; answer: string }> }>(raw);
    assert.equal(parsed.questions.length, 1);
    assert.ok(parsed.questions[0].stem.includes('\\frac{1}{n}'));
    assert.ok(parsed.questions[0].answer.includes('\\int_0^1'));
    assert.ok(parsed.questions[0].answer.includes('"测试"'));
  });

  it('5. Handles outermost ```json markdown fence wrapping JSON that ALSO contains inner ```mermaid & ```cpp fences + surrounding prose', () => {
    const innerJson = JSON.stringify(
      {
        questions: [
          {
            stem: '综合建模与代码题',
            answer: '```mermaid\nflowchart LR\n  subgraph sb[系统边界]\n    A((用例))\n  end\n```\n```cpp\nint main() { return 0; }\n```',
          },
        ],
      },
      null,
      2
    );

    // Case 5a: pure outer ```json ... ``` fence
    const fenced = '```json\n' + innerJson + '\n```';
    const parsedA = extractJsonFromLLM<{ questions: Array<{ answer: string }> }>(fenced);
    assert.ok(parsedA.questions[0].answer.includes('subgraph sb[系统边界]'));
    assert.ok(parsedA.questions[0].answer.includes('int main() { return 0; }'));

    // Case 5b: prose before and after JSON with internal curly braces & brackets
    const withProse = `好的，以下为您生成题目（共[1]道）：\n\`\`\`json\n${innerJson}\n\`\`\`\n希望以上内容有帮助！`;
    const parsedB = extractJsonFromLLM<{ questions: Array<{ answer: string }> }>(withProse);
    assert.equal(parsedB.questions.length, 1);
    assert.ok(parsedB.questions[0].answer.includes('```mermaid'));
  });

  it('6. Classifies empty response, truncated JSON (reproduces b7dcb04a), and invalid JSON cleanly', () => {
    assert.throws(
      () => extractJsonFromLLM('   \n  '),
      (err: unknown) => err instanceof AiJsonParseError && err.category === 'empty_response'
    );

    const truncated = '{"questions":[{"stem":"编写快速排序","answer":"```cpp\\nvoid qsort() { int a = 1;';
    assert.throws(
      () => extractJsonFromLLM(truncated),
      (err: unknown) => err instanceof AiJsonParseError && err.category === 'truncated_json'
    );

    const invalid = '抱歉，我无法为您生成题目，请稍后再试。';
    assert.throws(
      () => extractJsonFromLLM(invalid),
      (err: unknown) => err instanceof AiJsonParseError && err.category === 'invalid_json'
    );
  });
});

describe('P1/P2 Batch Gap-Fill Execution, Atomicity, Resume, Dedupe & Permissions', () => {
  it('7. Generates 12 questions in 3 batches of 4 cleanly and marks completed only at 12/12', async () => {
    let batchCalls = 0;
    let seq = 1;
    const { job, donePromise } = startBatchFillJobForAdmin(
      adminUser,
      courseId,
      { items: [{ type: 'single_choice', count: 12 }], batchSize: 4 },
      {
        retryBackoffMs: 0,
        customGenerator: async ({ requestedCount }) => {
          batchCalls += 1;
          const qs = Array.from({ length: requestedCount }, () => makeChoiceQ('normal12', seq++));
          return {
            rawText: JSON.stringify({ questions: qs }),
            usage: { totalTokens: 800, estimatedCost: 0.002, currency: 'CNY', provider: 'deepseek' },
          };
        },
      }
    );
    await donePromise;

    assert.equal(batchCalls, 3);
    const list = listBatchFillJobsForAdmin(adminUser, courseId);
    const finished = list.find((j) => j.id === job.id)!;
    assert.equal(finished.status, 'completed');
    assert.equal(finished.completedItems, 12);
    assert.equal(finished.remainingItems, 0);
    assert.equal(finished.failedItems, 0);
    assert.equal(finished.actualTokens, 2400);
    const dbCnt = (
      db.prepare('SELECT COUNT(*) AS c FROM questions WHERE source_job_id = ?').get(job.id) as { c: number }
    ).c;
    assert.equal(dbCnt, 12);
  });

  it('8. First batch fails -> resumes cleanly to 12/12 with failedItems=0 while keeping historical failedAttempts', async () => {
    let seq = 1;
    const { job, donePromise } = startBatchFillJobForAdmin(
      adminUser,
      courseId,
      { items: [{ type: 'single_choice', count: 12 }], batchSize: 4 },
      {
        retryBackoffMs: 0,
        maxConsecutiveRetries: 2,
        customGenerator: async () => ({
          rawText: '{"questions":[{"stem":"截断中...', // triggers truncated_json -> exhausts 2 retries -> failed
          usage: { totalTokens: 500, estimatedCost: 0.001, currency: 'CNY', provider: 'deepseek' },
        }),
      }
    );
    await donePromise;

    const failedJob = listBatchFillJobsForAdmin(adminUser, courseId).find((j) => j.id === job.id)!;
    assert.equal(failedJob.status, 'failed');
    assert.equal(failedJob.completedItems, 0);
    assert.equal(failedJob.failedItems, 12);
    assert.equal(failedJob.failedAttempts, 2);
    // Token usage MUST still be recorded even when parsing failed!
    assert.equal(failedJob.actualTokens, 1000);
    // Error message must be friendly Chinese, never raw JSON parse dump
    assert.ok(!failedJob.errorMessage.includes('Unexpected token'));

    // Now resume and succeed on all 12 questions!
    const { donePromise: resumeDone } = resumeBatchFillJobForAdmin(adminUser, job.id, {
      retryBackoffMs: 0,
      customGenerator: async ({ requestedCount }) => {
        const qs = Array.from({ length: requestedCount }, () => makeChoiceQ('retry12', seq++));
        return {
          rawText: JSON.stringify({ questions: qs }),
          usage: { totalTokens: 600, estimatedCost: 0.0015, currency: 'CNY', provider: 'deepseek' },
        };
      },
    });
    await resumeDone;

    const recovered = listBatchFillJobsForAdmin(adminUser, courseId).find((j) => j.id === job.id)!;
    assert.equal(recovered.status, 'completed');
    assert.equal(recovered.completedItems, 12);
    assert.equal(recovered.remainingItems, 0);
    assert.equal(recovered.failedItems, 0, 'Successful retry must clear failedItems back to 0');
    assert.equal(recovered.failedAttempts, 2, 'Historical failedAttempts counter is preserved separately');
  });

  it('9. Deficit-only fill: asks for 4 but gets only 2 valid -> next batch requests ONLY remaining deficit (no regeneration)', async () => {
    const requestedCounts: number[] = [];
    let seq = 1;
    const { job, donePromise } = startBatchFillJobForAdmin(
      adminUser,
      courseId,
      { items: [{ type: 'single_choice', count: 6 }], batchSize: 4 },
      {
        retryBackoffMs: 0,
        customGenerator: async ({ requestedCount }) => {
          requestedCounts.push(requestedCount);
          // Return only 2 valid items + 1 malformed item (missing answer) on first call!
          const toReturn = Math.min(2, requestedCount);
          const validQs = Array.from({ length: toReturn }, () => makeChoiceQ('shortfall', seq++));
          const payload =
            requestedCounts.length === 1
              ? [...validQs, { stem: '无答案坏题', options: ['A.1', 'B.2'], answer: '' }]
              : validQs;
          return {
            rawText: JSON.stringify({ questions: payload }),
            usage: { totalTokens: 400, estimatedCost: 0.001, currency: 'CNY', provider: 'deepseek' },
          };
        },
      }
    );
    await donePromise;

    // 1st call asks 4 -> inserts 2 (deficit=4) -> 2nd asks 4 -> inserts 2 (deficit=2) -> 3rd asks ONLY 2 -> inserts 2 (6/6)!
    assert.deepEqual(requestedCounts, [4, 4, 2]);
    const done = listBatchFillJobsForAdmin(adminUser, courseId).find((j) => j.id === job.id)!;
    assert.equal(done.status, 'completed');
    assert.equal(done.completedItems, 6);
    assert.equal(done.progress.rejectedInvalid, 1);
  });

  it('10. Atomic mutual exclusion prevents duplicate concurrent resume of the same job', async () => {
    let seq = 1;
    let releaseFirstBatch!: () => void;
    const firstBatchGate = new Promise<void>((r) => {
      releaseFirstBatch = r;
    });

    const { job, donePromise } = startBatchFillJobForAdmin(
      adminUser,
      courseId,
      { items: [{ type: 'single_choice', count: 4 }], batchSize: 4 },
      {
        retryBackoffMs: 0,
        customGenerator: async ({ requestedCount }) => {
          await firstBatchGate;
          const qs = Array.from({ length: requestedCount }, () => makeChoiceQ('mutex', seq++));
          return { rawText: JSON.stringify({ questions: qs }) };
        },
      }
    );

    // While job is running, a duplicate resume attempt MUST be rejected with 409!
    assert.throws(
      () => resumeBatchFillJobForAdmin(adminUser, job.id, { retryBackoffMs: 0 }),
      (err: Error & { statusCode?: number; code?: string }) =>
        err.statusCode === 409 && err.code === 'JOB_ALREADY_RUNNING'
    );

    releaseFirstBatch();
    await donePromise;

    // After completion, another resume attempt MUST also be rejected with 409 JOB_ALREADY_COMPLETED!
    assert.throws(
      () => resumeBatchFillJobForAdmin(adminUser, job.id, { retryBackoffMs: 0 }),
      (err: Error & { statusCode?: number; code?: string }) =>
        err.statusCode === 409 && err.code === 'JOB_ALREADY_COMPLETED'
    );
  });

  it('11. Mid-insert database exception rolls back atomically with zero dirty questions or progress drift', async () => {
    let seq = 1;
    const { job, donePromise } = startBatchFillJobForAdmin(
      adminUser,
      courseId,
      { items: [{ type: 'single_choice', count: 4 }], batchSize: 4 },
      {
        retryBackoffMs: 0,
        maxConsecutiveRetries: 1,
        customGenerator: async ({ requestedCount }) => ({
          rawText: JSON.stringify({
            questions: Array.from({ length: requestedCount }, () => makeChoiceQ('txfail', seq++)),
          }),
        }),
        onBeforeCommitTx: () => {
          throw new Error('SQLITE_BUSY: database is locked');
        },
      }
    );
    await donePromise;

    const failed = listBatchFillJobsForAdmin(adminUser, courseId).find((j) => j.id === job.id)!;
    assert.equal(failed.status, 'failed');
    assert.equal(failed.completedItems, 0);
    const dbCnt = (
      db.prepare('SELECT COUNT(*) AS c FROM questions WHERE source_job_id = ?').get(job.id) as { c: number }
    ).c;
    assert.equal(dbCnt, 0, 'Rolled-back transaction must leave 0 orphaned questions in DB');
  });

  it('12. Server restart recovery & legacy historical job (2e2b6603 format) compatibility', async () => {
    const now = nowIso();
    // 12a. Simulate orphaned `running` job after process crash with 2/6 already inserted
    const crashJobId = uid();
    db.prepare(`
      INSERT INTO batch_jobs (id, course_id, user_id, job_type, status, total_items, completed_items, failed_items, estimated_tokens, estimated_cost_cny, lock_token, config_json, progress_json, error_message, created_at, updated_at)
      VALUES (?, ?, ?, 'gap_fill', 'running', 6, 2, 0, 3900, 0.01, 'stale-lock-xyz', ?, ?, '', ?, ?)
    `).run(
      crashJobId,
      courseId,
      adminUser.id,
      JSON.stringify({ items: [{ type: 'single_choice', count: 6 }], batchSize: 2 }),
      JSON.stringify({ cursor: 1, logs: ['第 1 批：成功入库 2 道'] }),
      now,
      now
    );

    const rec = recoverInterruptedBatchFillJobs();
    assert.equal(rec.pausedCount, 1);

    const afterRec = listBatchFillJobsForAdmin(adminUser, courseId).find((j) => j.id === crashJobId)!;
    assert.equal(afterRec.status, 'paused');
    assert.equal(afterRec.completedItems, 2);
    assert.equal(afterRec.remainingItems, 4);

    // Resume after restart -> generates ONLY the remaining 4 questions!
    let generatedAfterRestart = 0;
    let seq = 1;
    const { donePromise } = resumeBatchFillJobForAdmin(adminUser, crashJobId, {
      retryBackoffMs: 0,
      customGenerator: async ({ requestedCount }) => {
        generatedAfterRestart += requestedCount;
        return {
          rawText: JSON.stringify({
            questions: Array.from({ length: requestedCount }, () => makeChoiceQ('restart', seq++)),
          }),
        };
      },
    });
    await donePromise;
    assert.equal(generatedAfterRestart, 4, 'Must only generate the remaining 4 questions after restart recovery');
    const finishedCrash = listBatchFillJobsForAdmin(adminUser, courseId).find((j) => j.id === crashJobId)!;
    assert.equal(finishedCrash.status, 'completed');
    assert.equal(finishedCrash.completedItems, 6);

    // 12b. Legacy failed job (exact 2e2b6603 format) displays clean message and resumes cleanly
    const legacyId = uid();
    db.prepare(`
      INSERT INTO batch_jobs (id, course_id, user_id, job_type, status, total_items, completed_items, failed_items, estimated_tokens, estimated_cost_cny, config_json, progress_json, error_message, created_at, updated_at)
      VALUES (?, ?, ?, 'gap_fill', 'failed', 2, 0, 2, 1300, 0.01, ?, ?, ?, ?, ?)
    `).run(
      legacyId,
      courseId,
      adminUser.id,
      JSON.stringify({ items: [{ type: 'short_answer', count: 2 }], batchSize: 4 }),
      JSON.stringify({ cursor: 0, logs: ['批次 1/1 失败'] }),
      '无法解析 AI 返回的 JSON 数据: Unexpected token \'系\', "[系统边界]\\n   "... is not valid JSON',
      now,
      now
    );
    const legacyView = listBatchFillJobsForAdmin(adminUser, courseId).find((j) => j.id === legacyId)!;
    assert.ok(!legacyView.errorMessage.includes('[系统边界]'), 'Must sanitize raw model snippet in legacy error message');
  });

  it('13. Filters duplicate questions by course stem_hash and fills remaining deficit with unique questions', async () => {
    const existingStem = '【已有真题】请简述 UML 状态图中复合状态与正交状态的区别。';
    insertQuestionRecord({
      id: uid(),
      courseId,
      chapterId: null,
      source: 'extracted_past_exam',
      type: 'short_answer',
      difficulty: 'medium',
      stem: existingStem,
      options: [],
      answer: '复合状态含嵌套子状态，正交状态支持并发区域。',
      rubric: [],
      explanation: '',
      knowledgePoints: [],
      tags: [],
      verifiedStatus: 'human_verified',
      qualityStatus: 'human_verified',
      verifyNote: '',
      scopeStatus: 'in_scope',
      isAiGenerated: false,
      sourceBasis: '',
      commonMistake: '',
      stemHash: computeStemHash(existingStem),
      ownerUserId: null,
      visibility: 'public',
      createdAt: nowIso(),
    });

    let callNo = 0;
    const { job, donePromise } = startBatchFillJobForAdmin(
      adminUser,
      courseId,
      { items: [{ type: 'short_answer', count: 2 }], batchSize: 2 },
      {
        retryBackoffMs: 0,
        customGenerator: async ({ requestedCount }) => {
          callNo += 1;
          if (callNo === 1) {
            // 1 duplicate matching existingStem + 1 unique
            return {
              rawText: JSON.stringify({
                questions: [
                  { stem: existingStem, answer: '重复答案' },
                  { stem: '【唯一新题1】请说明顺序图与通信图的语义等价性及差异。', answer: '顺序图强调时间序，通信图强调结构连接。' },
                ],
              }),
            };
          }
          assert.equal(requestedCount, 1, 'After 1 duplicate skipped & 1 unique inserted, next batch must request ONLY 1');
          return {
            rawText: JSON.stringify({
              questions: [{ stem: '【唯一新题2】请对比活动图泳道与对象流的作用。', answer: '泳道划分职责，对象流描述数据传递。' }],
            }),
          };
        },
      }
    );
    await donePromise;

    const done = listBatchFillJobsForAdmin(adminUser, courseId).find((j) => j.id === job.id)!;
    assert.equal(done.status, 'completed');
    assert.equal(done.completedItems, 2);
    assert.equal(done.progress.skippedDuplicates, 1);
  });

  it('14. Enforces strict super-admin permission, input validation, and task-type isolation from kp_smart_match', () => {
    // Student forbidden from all batch-fill operations
    assert.throws(
      () => listBatchFillJobsForAdmin(studentUser, courseId),
      (err: Error & { statusCode?: number }) => err.statusCode === 403
    );
    assert.throws(
      () => startBatchFillJobForAdmin(studentUser, courseId, { items: [{ type: 'single_choice', count: 4 }] }),
      (err: Error & { statusCode?: number }) => err.statusCode === 403
    );

    // Parameter validation rejects float, negative, out-of-range, invalid type, excessive total
    assert.throws(() => validateGapFillStartParams({ items: [] }), (e: Error & { statusCode?: number }) => e.statusCode === 400);
    assert.throws(
      () => validateGapFillStartParams({ items: [{ type: 'single_choice', count: 2.5 }] }),
      (e: Error & { statusCode?: number }) => e.statusCode === 400
    );
    assert.throws(
      () => validateGapFillStartParams({ items: [{ type: 'nonexistent_type', count: 2 }] }),
      (e: Error & { statusCode?: number }) => e.statusCode === 400
    );
    assert.throws(
      () => validateGapFillStartParams({ items: [{ type: 'single_choice', count: 30 }, { type: 'short_answer', count: 31 }] }),
      (e: Error & { statusCode?: number }) => e.statusCode === 400
    );
    assert.throws(
      () => validateGapFillStartParams({ items: [{ type: 'single_choice', count: 4 }], batchSize: 20 }),
      (e: Error & { statusCode?: number }) => e.statusCode === 400
    );

    // Isolation between `gap_fill` and `kp_smart_match`
    const kpJobId = uid();
    const now = nowIso();
    db.prepare(`
      INSERT INTO batch_jobs (id, course_id, user_id, job_type, status, total_items, completed_items, failed_items, estimated_tokens, estimated_cost_cny, config_json, progress_json, error_message, created_at, updated_at)
      VALUES (?, ?, ?, 'kp_smart_match', 'paused', 10, 4, 0, 1000, 0.01, '{}', '{}', '', ?, ?)
    `).run(kpJobId, courseId, adminUser.id, now, now);

    const gapFillList = listBatchFillJobsForAdmin(adminUser, courseId);
    assert.ok(
      gapFillList.every((j) => j.jobType === 'gap_fill' && j.id !== kpJobId),
      'Gap-fill list must NEVER include kp_smart_match jobs'
    );

    assert.throws(
      () => pauseBatchFillJobForAdmin(adminUser, kpJobId),
      (err: Error & { statusCode?: number; code?: string }) =>
        err.statusCode === 400 && err.code === 'INVALID_JOB_TYPE'
    );
    assert.throws(
      () => resumeBatchFillJobForAdmin(adminUser, kpJobId),
      (err: Error & { statusCode?: number; code?: string }) =>
        err.statusCode === 400 && err.code === 'INVALID_JOB_TYPE'
    );
  });
});
