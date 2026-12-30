import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuthUser } from '../../shared/contracts/index.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-kp-link-test-'));
process.env.EXAMCRAFT_DATA_DIR = tmpDir;
process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'KpLinkTestAdmin!2026';

const { db, uid, nowIso, DEFAULT_BLUEPRINT } = await import('../db.ts');
const { runMigrations } = await import('../migrations.ts');
const {
  autoLinkQuestion,
  batchMatchCourseQuestions,
  getCourseMatchReport,
} = await import('../services/kpMatcher.ts');
const {
  batchUpdateKpLinksForUser,
  cancelBatchKpMatchJob,
  manualSetQuestionKpsForUser,
  pauseBatchKpMatchJob,
  previewBatchKpMatch,
  queryKpLinkManagementItems,
  resumeBatchKpMatchJob,
  retryFailedKpMatchJob,
  revokeQuestionKpLinkForUser,
  startBatchKpMatchJob,
} = await import('../services/kpBatchMatcher.service.ts');
const { analyzeBankHealth, computeStemHash } = await import('../services/bankHealth.ts');
const { getCommandCenterForUser } = await import('../modules/dashboard/dashboard.service.ts');
const { insertQuestionRecord } = await import('../modules/question/question.repository.ts');
const { createManualQuestionForUser } = await import('../modules/question/question.service.ts');
const { recordQuestionAttempt } = await import('../services/mastery.ts');

let adminUser: AuthUser;
let studentA: AuthUser;
let studentB: AuthUser;
let emptyCourseId: string;
let courseId: string;
let kpTcpId: string;
let kpRipId: string;
let kpEmptyId: string;
let chId: string;

function insertTestUser(username: string, role: 'admin' | 'student'): AuthUser {
  const id = uid();
  const now = nowIso();
  db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at)
     VALUES (?, ?, ?, 'dummy-hash', ?, 1, ?, ?)`
  ).run(id, username, username, role, now, now);
  return { id, username, displayName: username, role };
}

function enrollCourse(userId: string, cId: string) {
  const now = nowIso();
  db.prepare(
    `INSERT OR IGNORE INTO user_courses (user_id, course_id, is_pinned, priority, target_score, joined_at, updated_at)
     VALUES (?, ?, 0, 3, 88, ?, ?)`
  ).run(userId, cId, now, now);
}

before(() => {
  runMigrations(db, path.join(tmpDir, 'review.db'), { skipBackup: true });
  adminUser = insertTestUser('kp_admin', 'admin');
  studentA = insertTestUser('kp_stu_a', 'student');
  studentB = insertTestUser('kp_stu_b', 'student');

  const now = nowIso();
  emptyCourseId = uid();
  db.prepare(
    `INSERT INTO courses (id, name, exam_date, exam_blueprint, visibility, created_at, updated_at)
     VALUES (?, '空白题库课程', '2027-01-15', ?, 'public', ?, ?)`
  ).run(emptyCourseId, JSON.stringify(DEFAULT_BLUEPRINT), now, now);
  enrollCourse(studentA.id, emptyCourseId);

  courseId = uid();
  db.prepare(
    `INSERT INTO courses (id, name, exam_date, exam_blueprint, visibility, created_at, updated_at)
     VALUES (?, '网络协议测试课', '2027-01-20', ?, 'public', ?, ?)`
  ).run(courseId, JSON.stringify(DEFAULT_BLUEPRINT), now, now);
  enrollCourse(adminUser.id, courseId);
  enrollCourse(studentA.id, courseId);
  enrollCourse(studentB.id, courseId);

  chId = uid();
  db.prepare(
    `INSERT INTO chapters (id, course_id, idx, title, content, scope_status, updated_at)
     VALUES (?, ?, 1, '第1章 传输层与路由协议', 'TCP 拥塞控制与 RIP 距离向量路由协议精讲', 'must_exam', ?)`
  ).run(chId, courseId, now);

  kpTcpId = uid();
  kpRipId = uid();
  kpEmptyId = uid();
  db.prepare(
    `INSERT INTO knowledge_points (id, course_id, chapter_id, kp_code, name, aliases_json, importance, scope_status, summary, created_at)
     VALUES (?, ?, ?, 'KP-01', 'TCP拥塞控制', ?, 'high', 'must_exam', '慢开始、拥塞避免、快重传、快恢复与拥塞窗口cwnd变化', ?)`
  ).run(kpTcpId, courseId, chId, JSON.stringify(['TCP拥塞控制', '慢开始', '快重传', 'cwnd']), now);

  db.prepare(
    `INSERT INTO knowledge_points (id, course_id, chapter_id, kp_code, name, aliases_json, importance, scope_status, summary, created_at)
     VALUES (?, ?, ?, 'KP-02', 'RIP路由协议', ?, 'high', 'must_exam', '基于UDP的距离向量算法，最大跳数15，路由器交换路由表', ?)`
  ).run(kpRipId, courseId, chId, JSON.stringify(['RIP路由协议', '距离向量', '最大跳数15']), now);

  db.prepare(
    `INSERT INTO knowledge_points (id, course_id, chapter_id, kp_code, name, aliases_json, importance, scope_status, summary, created_at)
     VALUES (?, ?, ?, 'KP-03', 'OSPF链路状态协议', ?, 'medium', 'high_freq', '使用Dijkstra最短路径优先算法洪泛链路状态', ?)`
  ).run(kpEmptyId, courseId, chId, JSON.stringify(['OSPF', '链路状态']), now);
});

after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
});

describe('KP Association Accuracy, Tiered Batch Matching, Resync & Isolation', () => {
  it('1. Empty bank displays null (暂无数据), multi-KP question counts ONCE, disabled/out_of_scope excluded, and accounts isolated', () => {
    // Empty course -> null scores (no fake 0% / 100%)
    const emptyHealth = analyzeBankHealth(emptyCourseId, studentA.id);
    const emptyReport = getCourseMatchReport(emptyCourseId, { userId: studentA.id });
    assert.equal(emptyHealth.completenessScore, null);
    assert.equal(emptyReport.associationRate, null);

    const now = nowIso();
    // Q1: public valid, linked to BOTH kpTcpId AND kpRipId (must count ONLY ONCE!)
    const q1 = uid();
    insertQuestionRecord({
      id: q1,
      courseId,
      chapterId: chId,
      source: 'extracted_past_exam',
      type: 'single_choice',
      difficulty: 'medium',
      stem: '同时考察 TCP 慢开始与 RIP 距离向量跳数限制的综合题',
      options: ['A. 15', 'B. 16', 'C. 32', 'D. 64'],
      answer: 'A',
      rubric: [],
      explanation: 'RIP 最大跳数为 15，TCP 使用 cwnd 慢开始。',
      knowledgePoints: ['TCP拥塞控制', 'RIP路由协议'],
      tags: [],
      verifiedStatus: 'human_verified',
      qualityStatus: 'human_verified',
      verifyNote: '',
      scopeStatus: 'in_scope',
      isAiGenerated: false,
      sourceBasis: '',
      commonMistake: '',
      stemHash: computeStemHash('q1-multi-kp'),
      ownerUserId: null,
      visibility: 'public',
      createdAt: now,
    });
    autoLinkQuestion(courseId, q1);

    // Q2: public valid, unlinked initially
    const q2 = uid();
    insertQuestionRecord({
      id: q2,
      courseId,
      chapterId: chId,
      source: 'textbook_bank',
      type: 'short_answer',
      difficulty: 'medium',
      stem: '请分析网络中报文分片重组的边界条件。',
      options: [],
      answer: '依据MTU与片偏移字段。',
      rubric: [],
      explanation: '无显式别名关键词。',
      knowledgePoints: [],
      tags: [],
      verifiedStatus: 'unverified',
      qualityStatus: 'unverified',
      verifyNote: '',
      scopeStatus: 'in_scope',
      isAiGenerated: false,
      sourceBasis: '',
      commonMistake: '',
      stemHash: computeStemHash('q2-unlinked'),
      ownerUserId: null,
      visibility: 'public',
      createdAt: now,
    });

    // Q3: public OUT_OF_SCOPE (must be excluded from valid count & association rate)
    const q3Out = uid();
    insertQuestionRecord({
      id: q3Out,
      courseId,
      chapterId: null,
      source: 'textbook_bank',
      type: 'single_choice',
      difficulty: 'easy',
      stem: '超纲题目示例',
      options: ['A. 1', 'B. 2'],
      answer: 'A',
      rubric: [],
      explanation: '',
      knowledgePoints: [],
      tags: [],
      verifiedStatus: 'unverified',
      qualityStatus: 'unverified',
      verifyNote: '',
      scopeStatus: 'out_of_scope',
      isAiGenerated: false,
      sourceBasis: '',
      commonMistake: '',
      stemHash: computeStemHash('q3-out'),
      ownerUserId: null,
      visibility: 'public',
      createdAt: now,
    });

    // Q4: public DISABLED (must be excluded from valid count & association rate)
    const q4Dis = uid();
    insertQuestionRecord({
      id: q4Dis,
      courseId,
      chapterId: chId,
      source: 'textbook_bank',
      type: 'single_choice',
      difficulty: 'easy',
      stem: '已停用错题示例',
      options: ['A. 1', 'B. 2'],
      answer: 'A',
      rubric: [],
      explanation: '',
      knowledgePoints: [],
      tags: [],
      verifiedStatus: 'unverified',
      qualityStatus: 'disabled',
      verifyNote: '',
      scopeStatus: 'in_scope',
      isAiGenerated: false,
      sourceBasis: '',
      commonMistake: '',
      stemHash: computeStemHash('q4-disabled'),
      ownerUserId: null,
      visibility: 'public',
      createdAt: now,
    });

    // Q5: Student A's PRIVATE manual question -> auto-linked on creation!
    const createdPriv = createManualQuestionForUser(studentA, courseId, {
      type: 'single_choice',
      stem: '学生A私人题：TCP快重传需要连续收到几个重复ACK？',
      options: ['A. 1个', 'B. 2个', 'C. 3个', 'D. 4个'],
      answer: 'C',
      explanation: 'TCP拥塞控制中快重传触发条件是3个冗余ACK。',
      knowledgePoints: ['TCP拥塞控制'],
      visibility: 'private',
    });
    assert.ok(createdPriv.id);

    // Check Q1 actually has 2 confirmed KPs in DB, yet counts ONLY ONCE in report!
    const q1KpCnt = (
      db
        .prepare("SELECT COUNT(*) AS c FROM question_knowledge_points WHERE question_id = ? AND status = 'confirmed'")
        .get(q1) as { c: number }
    ).c;
    assert.equal(q1KpCnt, 2, 'Q1 should have 2 confirmed KP links');

    // Student B sees ONLY public valid questions: Q1 (confirmed) + Q2 (unlinked) = 2 valid, 1 confirmed -> 50.0%
    const reportB = getCourseMatchReport(courseId, { userId: studentB.id });
    assert.equal(reportB.inScopeQuestions, 2);
    assert.equal(reportB.linkedConfirmedQuestions, 1, 'Multi-KP question Q1 must count ONLY ONCE');
    assert.equal(reportB.associationRate, 50);
    assert.equal(reportB.publicStats.validQuestions, 2);
    assert.equal(reportB.privateStats.validQuestions, 0);
    assert.equal(reportB.kpCoverage.totalKps, 3);
    assert.equal(reportB.kpCoverage.coveredKps, 2);
    assert.equal(reportB.kpCoverage.emptyKps, 1);
    assert.equal(reportB.kpCoverage.emptyKpList[0].kpId, kpEmptyId);

    // Student A sees 2 public + 1 own private (auto-linked) = 3 valid, 2 confirmed -> 66.7%
    const reportA = getCourseMatchReport(courseId, { userId: studentA.id });
    assert.equal(reportA.inScopeQuestions, 3);
    assert.equal(reportA.linkedConfirmedQuestions, 2);
    assert.equal(reportA.associationRate, 66.7);
    assert.equal(reportA.publicStats.validQuestions, 2);
    assert.equal(reportA.privateStats.validQuestions, 1);
    assert.equal(reportA.privateStats.confirmedQuestions, 1);

    // Command Center dashboard strictly isolates A vs B and exposes exact confirmed/valid numbers!
    const ccA = getCommandCenterForUser(studentA);
    const ccB = getCommandCenterForUser(studentB);
    const ccEmptyA = ccA.courses.find((c) => c.courseId === emptyCourseId)!;
    assert.equal(ccEmptyA.bankCompletenessScore, null);
    assert.equal(ccEmptyA.kpAssociationRate, null);

    const ccCourseA = ccA.courses.find((c) => c.courseId === courseId)!;
    const ccCourseB = ccB.courses.find((c) => c.courseId === courseId)!;
    assert.equal(ccCourseA.kpConfirmedQuestionCount, 2);
    assert.equal(ccCourseA.kpValidQuestionCount, 3);
    assert.equal(ccCourseA.kpAssociationRate, 66.7);
    assert.equal(ccCourseB.kpConfirmedQuestionCount, 1);
    assert.equal(ccCourseB.kpValidQuestionCount, 2);
    assert.equal(ccCourseB.kpAssociationRate, 50);
  });

  it('2. Protects manual confirmations, enforces permissions, and resyncs per-user mastery without mixing accounts', () => {
    // Pick the unlinked public question Q2
    const listRes = queryKpLinkManagementItems(adminUser, courseId, { linkStatus: 'unlinked', ownership: 'public' });
    assert.ok(listRes.items.length >= 1);
    const unlinkedQId = listRes.items[0].questionId;

    // Student B CANNOT modify public question links (403)
    assert.throws(
      () => batchUpdateKpLinksForUser(studentB, courseId, [{ questionId: unlinkedQId, kpId: kpTcpId, status: 'confirmed' }]),
      (err: Error & { statusCode?: number }) => err.statusCode === 403
    );
    assert.throws(
      () => previewBatchKpMatch(studentB, courseId, { scope: 'public' }),
      (err: Error & { statusCode?: number }) => err.statusCode === 403
    );

    // Student A answers unlinkedQId CORRECTLY; Student B answers unlinkedQId WRONGLY BEFORE linking
    recordQuestionAttempt({
      userId: studentA.id,
      courseId,
      questionId: unlinkedQId,
      sourceMode: 'type_drill',
      isCorrect: true,
      earnedScore: 10,
      maxScore: 10,
      gradingStatus: 'graded',
    });
    recordQuestionAttempt({
      userId: studentB.id,
      courseId,
      questionId: unlinkedQId,
      sourceMode: 'type_drill',
      isCorrect: false,
      earnedScore: 0,
      maxScore: 10,
      gradingStatus: 'graded',
    });

    // Before linking, kpEmptyId (OSPF) has 0 mastery for both A and B
    const beforeA = db
      .prepare('SELECT mastery_level, practiced_count FROM user_kp_mastery WHERE user_id = ? AND kp_id = ?')
      .get(studentA.id, kpEmptyId) as { mastery_level: number; practiced_count: number } | undefined;
    assert.equal(beforeA?.mastery_level || 0, 0);

    // Admin manually sets unlinkedQId -> kpEmptyId (OSPF) -> triggers per-user mastery resync!
    manualSetQuestionKpsForUser(adminUser, unlinkedQId, { kpIds: [kpEmptyId] });

    const afterA = db
      .prepare('SELECT mastery_level, practiced_count, distinct_questions_practiced FROM user_kp_mastery WHERE user_id = ? AND kp_id = ?')
      .get(studentA.id, kpEmptyId) as { mastery_level: number; practiced_count: number; distinct_questions_practiced: number };
    const afterB = db
      .prepare('SELECT mastery_level, practiced_count, wrong_count FROM user_kp_mastery WHERE user_id = ? AND kp_id = ?')
      .get(studentB.id, kpEmptyId) as { mastery_level: number; practiced_count: number; wrong_count: number };

    assert.ok(afterA.mastery_level > 0, 'Student A mastery on OSPF must recalculate from their prior correct attempt');
    assert.equal(afterA.practiced_count, 1, 'Attempt count must NOT be duplicated');
    assert.equal(afterB.mastery_level, 0, 'Student B had a wrong attempt so mastery remains 0');
    assert.equal(afterB.wrong_count, 1, 'Student B wrong count must reflect only B');

    // Manual confirmation protection: running batchMatchCourseQuestions & autoLinkQuestion must NOT overwrite manual link!
    batchMatchCourseQuestions(courseId, { userId: adminUser.id, scope: 'public' });
    autoLinkQuestion(courseId, unlinkedQId);
    const manualRow = db
      .prepare("SELECT kp_id, match_method, status FROM question_knowledge_points WHERE question_id = ? AND status = 'confirmed'")
      .all(unlinkedQId) as Array<{ kp_id: string; match_method: string; status: string }>;
    assert.equal(manualRow.length, 1);
    assert.equal(manualRow[0].kp_id, kpEmptyId);
    assert.equal(manualRow[0].match_method, 'manual');

    // Revoke erroneous link -> both users' mastery on kpEmptyId must resync cleanly back to 0!
    revokeQuestionKpLinkForUser(adminUser, unlinkedQId, kpEmptyId);
    const revokedA = db
      .prepare('SELECT mastery_level, practiced_count FROM user_kp_mastery WHERE user_id = ? AND kp_id = ?')
      .get(studentA.id, kpEmptyId) as { mastery_level: number; practiced_count: number };
    assert.equal(revokedA.mastery_level, 0);
    assert.equal(revokedA.practiced_count, 0);
  });

  it('3. Tiered batch matching: local-first, no forced wrong match, cost preview, failure retry, and pause/resume/cancel', async () => {
    const now = nowIso();
    const qBatchIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const qid = uid();
      qBatchIds.push(qid);
      insertQuestionRecord({
        id: qid,
        courseId,
        chapterId: chId,
        source: 'generated',
        type: 'short_answer',
        difficulty: 'medium',
        stem:
          i === 0
            ? '请解释慢开始与拥塞窗口 cwnd 的增长规律。' // Local high confidence match -> 0 AI tokens!
            : i === 3
              ? '请论述量子纠缠在星际通信中的哲学意义。' // Totally unrelated -> AI returns noMatch!
              : `关于网络协议机制的语义分析题 #${i}`, // Needs AI semantic match
        options: [],
        answer: i === 0 ? 'cwnd指数增长' : '语义分析参考答案',
        rubric: [],
        explanation: '',
        knowledgePoints: [],
        tags: [],
        verifiedStatus: 'unverified',
        qualityStatus: 'unverified',
        verifyNote: '',
        scopeStatus: 'in_scope',
        isAiGenerated: true,
        sourceBasis: '',
        commonMistake: '',
        stemHash: computeStemHash(`batch-q-${i}`),
        ownerUserId: null,
        visibility: 'public',
        createdAt: now,
      });
    }

    // 3a. Preview accurately separates local zero-cost match vs AI candidates & estimates cost
    const preview = previewBatchKpMatch(adminUser, courseId, {
      scope: 'public',
      questionIds: qBatchIds,
      useAi: true,
      batchSize: 2,
    });
    assert.equal(preview.totalCandidates, 4);
    assert.ok(preview.localAutoConfirmCount >= 1, 'Q0 should be matched locally with 0 AI tokens');
    assert.ok(preview.aiCandidateCount <= 3, 'Local-matched Q0 must NOT be sent to AI');
    assert.ok(preview.estimatedTotalTokens > 0);
    assert.ok(preview.currency === 'CNY' || preview.currency === 'USD');

    // 3b. Simulate failure on 2nd AI batch, then verify retryFailedKpMatchJob ONLY retries failed items!
    let aiCallCount = 0;
    const seenByAi: string[] = [];
    const { job: job1, donePromise: done1 } = startBatchKpMatchJob(adminUser, courseId, {
      scope: 'public',
      questionIds: qBatchIds,
      useAi: true,
      batchSize: 2,
      customAiMatcher: async ({ candidates }) => {
        aiCallCount += 1;
        for (const c of candidates) seenByAi.push(c.questionId);
        if (aiCallCount === 2) {
          throw new Error('模拟网络瞬断 503');
        }
        return {
          matches: candidates.map((c) => ({
            questionId: c.questionId,
            kpIndices: [1], // RIP
            confidence: 0.9,
            reason: 'AI语义确认匹配RIP',
          })),
          tokensUsed: 320,
          costUsed: 0.0012,
          currency: 'CNY',
        };
      },
    });
    await done1;

    const failedRow = db.prepare('SELECT status, failed_items, progress_json FROM batch_jobs WHERE id = ?').get(job1.id) as {
      status: string;
      failed_items: number;
      progress_json: string;
    };
    assert.equal(failedRow.status, 'failed');
    assert.ok(failedRow.failed_items >= 1);
    assert.ok(!seenByAi.includes(qBatchIds[0]), 'Locally confirmed Q0 must NEVER be sent to AI');

    // Retry ONLY failed items -> Q3 gets noMatch with suggestedKpName (never forced onto wrong KP!)
    const retrySeen: string[] = [];
    const { job: retryJob, donePromise: retryDone } = retryFailedKpMatchJob(adminUser, job1.id, async ({ candidates }) => {
      for (const c of candidates) retrySeen.push(c.questionId);
      return {
        matches: candidates.map((c) =>
          c.questionId === qBatchIds[3]
            ? { questionId: c.questionId, kpIndices: [], confidence: 0, noMatch: true, suggestedKpName: '量子通信基础' }
            : { questionId: c.questionId, kpIndices: [1], confidence: 0.68, reason: '中置信度待人工审' }
        ),
        tokensUsed: 260,
        costUsed: 0.0009,
        currency: 'CNY',
      };
    });
    await retryDone;

    assert.ok(!retrySeen.includes(qBatchIds[0]) && !retrySeen.includes(qBatchIds[1]), 'Retry must NOT re-process already succeeded items');
    const retryRow = db.prepare('SELECT status FROM batch_jobs WHERE id = ?').get(retryJob.id) as { status: string };
    assert.equal(retryRow.status, 'completed');

    // Verify Q3 is marked no_match with suggestedKpName and has 0 forced links!
    const q3Row = db.prepare('SELECT kp_link_state, suggested_kp_name FROM questions WHERE id = ?').get(qBatchIds[3]) as {
      kp_link_state: string;
      suggested_kp_name: string;
    };
    assert.equal(q3Row.kp_link_state, 'no_match');
    assert.equal(q3Row.suggested_kp_name, '量子通信基础');
    const q3Links = db.prepare('SELECT COUNT(*) AS c FROM question_knowledge_points WHERE question_id = ?').get(qBatchIds[3]) as {
      c: number;
    };
    assert.equal(q3Links.c, 0, 'Unrelated question must NEVER be force-linked to a wrong KP');

    // 3c. Pause -> Resume -> Cancel job lifecycle test on Student A's private questions
    const privIds = [uid(), uid(), uid(), uid()];
    for (let i = 0; i < privIds.length; i++) {
      insertQuestionRecord({
        id: privIds[i],
        courseId,
        chapterId: chId,
        source: 'generated',
        type: 'short_answer',
        difficulty: 'medium',
        stem: `学生A私人语义待匹配题 #${i}`,
        options: [],
        answer: '私有答案',
        rubric: [],
        explanation: '',
        knowledgePoints: [],
        tags: [],
        verifiedStatus: 'unverified',
        qualityStatus: 'unverified',
        verifyNote: '',
        scopeStatus: 'in_scope',
        isAiGenerated: true,
        sourceBasis: '',
        commonMistake: '',
        stemHash: computeStemHash(`priv-batch-${i}`),
        ownerUserId: studentA.id,
        visibility: 'private',
        createdAt: now,
      });
    }

    let pauseTriggered = false;
    const { job: pauseJob, donePromise: pauseDone } = startBatchKpMatchJob(studentA, courseId, {
      scope: 'private',
      questionIds: privIds,
      useAi: true,
      batchSize: 2,
      customAiMatcher: async ({ candidates }) => {
        await new Promise((r) => setTimeout(r, 5));
        if (!pauseTriggered) {
          pauseTriggered = true;
          pauseBatchKpMatchJob(studentA, pauseJob.id);
        }
        return {
          matches: candidates.map((c) => ({ questionId: c.questionId, kpIndices: [0], confidence: 0.88, reason: 'ok' })),
          tokensUsed: 150,
          costUsed: 0.0002,
          currency: 'USD',
        };
      },
    });
    await pauseDone;
    const pausedDb = db.prepare('SELECT status, completed_items FROM batch_jobs WHERE id = ?').get(pauseJob.id) as {
      status: string;
      completed_items: number;
    };
    assert.equal(pausedDb.status, 'paused');
    assert.equal(pausedDb.completed_items, 2);

    // Resume and complete remaining 2 items cleanly!
    const { donePromise: resumeDone } = resumeBatchKpMatchJob(studentA, pauseJob.id, async ({ candidates }) => ({
      matches: candidates.map((c) => ({ questionId: c.questionId, kpIndices: [0], confidence: 0.88, reason: 'resumed' })),
      tokensUsed: 140,
      costUsed: 0.0002,
      currency: 'USD',
    }));
    await resumeDone;
    const resumedDb = db.prepare('SELECT status, completed_items FROM batch_jobs WHERE id = ?').get(pauseJob.id) as {
      status: string;
      completed_items: number;
    };
    assert.equal(resumedDb.status, 'completed');
    assert.equal(resumedDb.completed_items, 4);

    // Cancel test with AbortSignal propagation
    const cancelQId = uid();
    insertQuestionRecord({
      id: cancelQId,
      courseId,
      chapterId: chId,
      source: 'generated',
      type: 'short_answer',
      difficulty: 'medium',
      stem: '取消测试题目',
      options: [],
      answer: '答',
      rubric: [],
      explanation: '',
      knowledgePoints: [],
      tags: [],
      verifiedStatus: 'unverified',
      qualityStatus: 'unverified',
      verifyNote: '',
      scopeStatus: 'in_scope',
      isAiGenerated: true,
      sourceBasis: '',
      commonMistake: '',
      stemHash: computeStemHash('cancel-q'),
      ownerUserId: studentA.id,
      visibility: 'private',
      createdAt: now,
    });
    let signalWasAborted = false;
    const { job: cancelJob, donePromise: cancelDone } = startBatchKpMatchJob(studentA, courseId, {
      scope: 'private',
      questionIds: [cancelQId],
      useAi: true,
      batchSize: 2,
      customAiMatcher: async ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            signalWasAborted = true;
            reject(new Error('Aborted'));
          });
          setTimeout(() => cancelBatchKpMatchJob(studentA, cancelJob.id), 15);
        }),
    });
    await cancelDone;
    assert.equal(signalWasAborted, true, 'Cancelling a smart-match job must abort the in-flight AI request');
    const cancelledDb = db.prepare('SELECT status FROM batch_jobs WHERE id = ?').get(cancelJob.id) as { status: string };
    assert.equal(cancelledDb.status, 'cancelled');
  });
});
