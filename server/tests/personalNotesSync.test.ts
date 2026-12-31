import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuthUser } from '../../shared/contracts/index.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-notes-sync-test-'));
process.env.EXAMCRAFT_DATA_DIR = tmpDir;
process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD = 'NotesSyncTestAdmin!2026';

const { db, uid, nowIso, DEFAULT_BLUEPRINT } = await import('../db.ts');
const { runMigrations } = await import('../migrations.ts');
const {
  getBookmarkForUser,
  listBookmarksForUser,
  listPersonalNotesHubForUser,
  upsertBookmarkForUser,
} = await import('../modules/bookmarks/index.ts');
const { executeAgentTool } = await import('../modules/ai-agent/index.ts');
const { insertQuestionRecord } = await import('../modules/question/question.repository.ts');
const { computeStemHash } = await import('../services/bankHealth.ts');
const {
  acceptServerNoteUpdate,
  ensurePersonalNotesUser,
  getPersonalNotesSnapshot,
  makeNoteKey,
  resetPersonalNotesStore,
  setLocalNoteDraft,
  subscribePersonalNotes,
  syncBookmarkFromServerResult,
} = await import('../../src/shared/stores/personalNotesStore.ts');

let studentA: AuthUser;
let studentB: AuthUser;
let courseNetId: string;
let courseOtherId: string;
let chId: string;
let kpCrcId: string;
let crcQuestionId: string;
let privQuestionAId: string;
let examItemId: string;

function insertTestUser(username: string, role: 'admin' | 'student'): AuthUser {
  const id = uid();
  const now = nowIso();
  db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at)
     VALUES (?, ?, ?, 'dummy-hash', ?, 1, ?, ?)`
  ).run(id, username, username, role, now, now);
  return { id, username, displayName: username, role };
}

before(() => {
  runMigrations(db, path.join(tmpDir, 'review.db'), { skipBackup: true });
  studentA = insertTestUser('notes_stu_a', 'student');
  studentB = insertTestUser('notes_stu_b', 'student');

  const now = nowIso();
  courseNetId = uid();
  courseOtherId = uid();
  db.prepare(
    `INSERT INTO courses (id, name, exam_date, exam_blueprint, visibility, created_at, updated_at)
     VALUES (?, '网络及其计算', '2027-01-12', ?, 'public', ?, ?)`
  ).run(courseNetId, JSON.stringify(DEFAULT_BLUEPRINT), now, now);
  db.prepare(
    `INSERT INTO courses (id, name, exam_date, exam_blueprint, visibility, created_at, updated_at)
     VALUES (?, '习思想', '2027-01-15', ?, 'public', ?, ?)`
  ).run(courseOtherId, JSON.stringify(DEFAULT_BLUEPRINT), now, now);

  chId = uid();
  db.prepare(
    `INSERT INTO chapters (id, course_id, idx, title, content, scope_status, updated_at)
     VALUES (?, ?, 3, '第3章 数据链路层', 'CRC 循环冗余检验与差错检测', 'must_exam', ?)`
  ).run(chId, courseNetId, now);

  kpCrcId = uid();
  db.prepare(
    `INSERT INTO knowledge_points (id, course_id, chapter_id, kp_code, name, aliases_json, importance, scope_status, summary, created_at)
     VALUES (?, ?, ?, 'NET-03', 'CRC循环冗余检验', '["CRC","循环冗余"]', 'high', 'must_exam', '模2除法计算FCS帧检验序列', ?)`
  ).run(kpCrcId, courseNetId, chId, now);

  crcQuestionId = uid();
  insertQuestionRecord({
    id: crcQuestionId,
    courseId: courseNetId,
    chapterId: chId,
    source: 'extracted_past_exam',
    type: 'calculation',
    difficulty: 'medium',
    stem: '【2023级计网B卷】已知消息 $M$ 为 9 位，除数 $P$ 为 4 位，求 CRC 检验码 FCS。',
    options: [],
    answer: 'FCS 长度为 3 位。',
    rubric: [],
    explanation: '生成多项式位数为 k，余数 r = k - 1 = 3 位。',
    knowledgePoints: ['CRC循环冗余检验'],
    tags: [],
    verifiedStatus: 'human_verified',
    qualityStatus: 'human_verified',
    verifyNote: '',
    scopeStatus: 'in_scope',
    isAiGenerated: false,
    sourceBasis: '',
    commonMistake: '',
    stemHash: computeStemHash('crc-test-q'),
    ownerUserId: null,
    visibility: 'public',
    createdAt: now,
  });
  db.prepare(
    `INSERT INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, matched_term, created_at, updated_at)
     VALUES (?, ?, 1.0, 'manual', 'confirmed', 'CRC', ?, ?)`
  ).run(crcQuestionId, kpCrcId, now, now);

  // Student A's private question
  privQuestionAId = uid();
  insertQuestionRecord({
    id: privQuestionAId,
    courseId: courseNetId,
    chapterId: chId,
    source: 'variant',
    type: 'short_answer',
    difficulty: 'medium',
    stem: '学生A私人变式题：解释海明码纠错距离。',
    options: [],
    answer: 'd >= 3 可纠 1 位错。',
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
    stemHash: computeStemHash('priv-q-a'),
    ownerUserId: studentA.id,
    visibility: 'private',
    createdAt: now,
  });

  // Mock exam instance referencing crcQuestionId -> tests exam_items.id -> questions.id canonical resolution!
  const examId = uid();
  examItemId = uid();
  db.prepare(
    `INSERT INTO exams (id, course_id, user_id, title, mode, status, duration_minutes, total_score, earned_score, started_at, submitted_at)
     VALUES (?, ?, ?, '计网模拟卷', 'mock_exam', 'graded', 90, 100, 80, ?, ?)`
  ).run(examId, courseNetId, studentA.id, now, now);
  db.prepare(
    `INSERT INTO exam_items (id, exam_id, question_id, idx, max_score)
     VALUES (?, ?, ?, 1, 10)`
  ).run(examItemId, examId, crcQuestionId);
});

after(() => {
  resetPersonalNotesStore();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

describe('Personal Notes & Bookmarks Sync, Append Protection, Isolation & My Notes Hub', () => {
  it('1. AI save_personal_note appends by default (never overwrites existing note), resolves exam_item_id & canonical courseId, and syncs live to store without refresh', async () => {
    // Step 1a: Student A manually writes an initial personal note on CRC question
    upsertBookmarkForUser(studentA.id, {
      courseId: courseNetId,
      targetType: 'question',
      targetId: crcQuestionId,
      isBookmarked: false,
      noteMarkdown: '我的手写笔记：余数长度 r = 除数位数 - 1。',
      mode: 'replace',
    });

    // Step 1b: Simulate DrillView subscribed to unified personalNotesStore
    ensurePersonalNotesUser(studentA.id);
    syncBookmarkFromServerResult(studentA.id, getBookmarkForUser(studentA.id, 'question', crcQuestionId));

    let storeEvents = 0;
    const unsub = subscribePersonalNotes(() => {
      storeEvents += 1;
    });

    // Step 1c: Global AI invokes `save_personal_note` passing examItemId AND a mismatched courseId!
    const aiNote = '### CRC 循环冗余检验核心速记\n\n公式：发送总长 $n = m + r$，模 2 除法异或无进位。';
    const execRes = await executeAgentTool({
      user: studentA,
      toolName: 'save_personal_note',
      args: {
        courseId: courseOtherId, // deliberately wrong courseId -> must normalize to courseNetId!
        targetType: 'question',
        targetId: examItemId, // exam_items.id -> must resolve to canonical crcQuestionId!
        isBookmarked: true,
        noteMarkdown: aiNote,
      },
      confirmed: true,
    });

    const data = execRes.data as {
      courseId: string;
      targetType: 'question';
      targetId: string;
      isBookmarked: boolean;
      noteMarkdown: string;
      modeApplied: string;
    };

    assert.equal(data.targetId, crcQuestionId, 'exam_items.id must resolve to canonical questions.id');
    assert.equal(data.courseId, courseNetId, 'courseId must normalize to real question course_id');
    assert.equal(data.isBookmarked, true);
    assert.equal(data.modeApplied, 'append');
    assert.ok(data.noteMarkdown.includes('我的手写笔记'), 'AI save MUST preserve existing manual note via append!');
    assert.ok(data.noteMarkdown.includes('CRC 循环冗余检验核心速记'), 'AI note must be appended');

    // Immediately sync into unified store (exact flow triggered by GlobalAiTeacher.handleConfirmTool)
    syncBookmarkFromServerResult(studentA.id, data);
    unsub();

    assert.ok(storeEvents >= 1, 'Store must notify DrillView immediately without manual refresh');
    const snap = getPersonalNotesSnapshot();
    const key = makeNoteKey('question', crcQuestionId);
    assert.equal(snap.entries[key]?.isBookmarked, true);
    assert.ok(snap.entries[key]?.noteMarkdown.includes('我的手写笔记'));
    assert.ok(snap.entries[key]?.noteMarkdown.includes('CRC 循环冗余检验核心速记'));

    // Re-running identical AI append must be idempotent (no duplicate block!)
    const lenBefore = data.noteMarkdown.length;
    const secondRes = await executeAgentTool({
      user: studentA,
      toolName: 'save_personal_note',
      args: {
        courseId: courseNetId,
        targetType: 'question',
        targetId: crcQuestionId,
        noteMarkdown: aiNote,
      },
      confirmed: true,
    });
    assert.equal((secondRes.data as { noteMarkdown: string }).noteMarkdown.length, lenBefore);
  });

  it('2. Blocks accidental empty-note overwrite unless confirmClear=true, and protects unsaved local drafts against external updates', () => {
    // Server-side guard: trying to overwrite existing non-empty note with "" without confirmClear MUST fail with 409!
    assert.throws(
      () =>
        upsertBookmarkForUser(studentA.id, {
          courseId: courseNetId,
          targetType: 'question',
          targetId: crcQuestionId,
          noteMarkdown: '',
          mode: 'replace',
        }),
      (err: Error & { statusCode?: number; code?: string }) =>
        err.statusCode === 409 && err.code === 'EMPTY_NOTE_OVERWRITE_BLOCKED'
    );

    // Local draft protection: Student A starts typing an unsaved local draft
    ensurePersonalNotesUser(studentA.id);
    const key = makeNoteKey('question', crcQuestionId);
    setLocalNoteDraft(studentA.id, 'question', crcQuestionId, '我正在输入的未保存草稿...');

    // External update arrives from AI or another device
    syncBookmarkFromServerResult(studentA.id, {
      courseId: courseNetId,
      targetType: 'question',
      targetId: crcQuestionId,
      isBookmarked: true,
      noteMarkdown: '服务端最新同步笔记（来自另一台设备）',
    });

    const snap1 = getPersonalNotesSnapshot();
    assert.equal(snap1.dirtyDrafts[key], '我正在输入的未保存草稿...', 'Unsaved local draft must NEVER be silently overwritten');
    assert.equal(snap1.serverUpdatePending[key], '服务端最新同步笔记（来自另一台设备）');

    // User chooses merge_append -> keeps BOTH server update and local draft!
    acceptServerNoteUpdate(studentA.id, 'question', crcQuestionId, 'merge_append');
    const snap2 = getPersonalNotesSnapshot();
    assert.ok(snap2.dirtyDrafts[key].includes('服务端最新同步笔记'));
    assert.ok(snap2.dirtyDrafts[key].includes('我正在输入的未保存草稿'));
    assert.equal(snap2.serverUpdatePending[key], undefined);
  });

  it('3. Enforces strict multi-account isolation on DB, private question access, My Notes hub, and frontend cache switch', () => {
    // Student B CANNOT write or read notes on Student A's private question
    assert.throws(
      () =>
        upsertBookmarkForUser(studentB.id, {
          courseId: courseNetId,
          targetType: 'question',
          targetId: privQuestionAId,
          noteMarkdown: '越权笔记',
        }),
      (err: Error & { statusCode?: number }) => err.statusCode === 403
    );

    // Student B has 0 notes & 0 bookmarks on courseNetId (strictly isolated from Student A's CRC note!)
    assert.equal(listBookmarksForUser(studentB.id, courseNetId).length, 0);
    assert.equal(getBookmarkForUser(studentB.id, 'question', crcQuestionId), null);
    const hubB = listPersonalNotesHubForUser(studentB.id);
    assert.equal(hubB.items.length, 0);
    assert.equal(hubB.summary.totalNotes, 0);
    assert.equal(hubB.summary.totalBookmarked, 0);

    // Switching frontend store from Student A -> Student B immediately wipes ALL cached entries & drafts!
    ensurePersonalNotesUser(studentA.id);
    assert.ok(Object.keys(getPersonalNotesSnapshot().entries).length >= 1);
    ensurePersonalNotesUser(studentB.id);
    const snapB = getPersonalNotesSnapshot();
    assert.equal(snapB.userId, studentB.id);
    assert.equal(Object.keys(snapB.entries).length, 0);
    assert.equal(Object.keys(snapB.dirtyDrafts).length, 0);
    assert.equal(Object.keys(snapB.courseStatus).length, 0);

    // Student A's My Notes Hub supports filtering by course, chapter, KP, bookmarkedOnly, and full-text keyword!
    upsertBookmarkForUser(studentA.id, {
      courseId: courseNetId,
      targetType: 'chapter',
      targetId: chId,
      isBookmarked: false,
      noteMarkdown: '第3章数据链路层重点：CSMA/CD 与以太网帧最小长度 64B。',
    });

    const hubAll = listPersonalNotesHubForUser(studentA.id);
    assert.equal(hubAll.items.length, 2);
    assert.equal(hubAll.summary.totalNotes, 2);
    assert.equal(hubAll.summary.totalBookmarked, 1);

    const hubByKp = listPersonalNotesHubForUser(studentA.id, { kpId: kpCrcId });
    assert.equal(hubByKp.items.length, 1);
    assert.equal(hubByKp.items[0].targetId, crcQuestionId);

    const hubByKw = listPersonalNotesHubForUser(studentA.id, { keyword: 'CSMA/CD' });
    assert.equal(hubByKw.items.length, 1);
    assert.equal(hubByKw.items[0].targetType, 'chapter');

    const hubFav = listPersonalNotesHubForUser(studentA.id, { bookmarkedOnly: true });
    assert.equal(hubFav.items.length, 1);
    assert.equal(hubFav.items[0].targetId, crcQuestionId);

    // Explicit confirmClear=true clears note while preserving bookmark
    const cleared = upsertBookmarkForUser(studentA.id, {
      courseId: courseNetId,
      targetType: 'question',
      targetId: crcQuestionId,
      noteMarkdown: '',
      mode: 'replace',
      confirmClear: true,
    });
    assert.equal(cleared.noteMarkdown, '');
    assert.equal(cleared.isBookmarked, true);
  });
});
