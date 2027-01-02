import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-comments-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminCommentsPassword123!';

const { db, nowIso, DEFAULT_BLUEPRINT, uid } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const { authMiddleware } = await import('../shared/authContext.ts');
const coursesRoutes = (await import('../routes/courses.ts')).default;
const { commentsRoutes, notificationsRoutes } = await import('../modules/comments/index.ts');

// Valid 1x1 transparent PNG (68 bytes)
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

let server: http.Server | undefined;
let baseUrl = '';

async function apiReq(
  method: string,
  route: string,
  options?: { token?: string; body?: unknown }
): Promise<{ status: number; json: Record<string, any>; contentType: string; buf: Buffer }> {
  const headers: Record<string, string> = {};
  if (options?.token) headers.Authorization = `Bearer ${options.token}`;
  if (options?.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  const contentType = res.headers.get('content-type') || '';
  let json: Record<string, any> = {};
  if (contentType.includes('application/json')) {
    try {
      json = JSON.parse(buf.toString('utf8')) as Record<string, any>;
    } catch {
      json = { raw: buf.toString('utf8') };
    }
  }
  return { status: res.status, json, contentType, buf };
}

before(async () => {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api', authMiddleware);
  app.use('/api/courses', coursesRoutes);
  app.use('/api/comments', commentsRoutes);
  app.use('/api/notifications', notificationsRoutes);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err.message });
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server!.address();
      if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('Public Comments, Profiles, Avatars, Notifications & Exam Lock (3+ Users)', () => {
  let adminToken = '';
  let tokenA = '';
  let tokenB = '';
  let tokenC = '';
  let userAId = '';
  let userBId = '';
  let userCId = '';
  let courseId = '';
  let qPublicId = '';
  let qVariantId = '';
  let qPrivateAId = '';
  let templateId = '';
  let examAId = '';
  let examBId = '';
  let examDynamicCId = '';

  let rootCommentAId = '';
  let replyBId = '';
  let replyCId = '';
  let attachmentAId = '';
  let attachmentAUrl = '';

  test('0. Setup: Admin creates 3 student accounts, shared course, public/private questions, and shared past-paper template', async () => {
    const adminLogin = await apiReq('POST', '/api/auth/login', {
      body: { username: 'admin', password: 'AdminCommentsPassword123!' },
    });
    assert.equal(adminLogin.status, 200);
    adminToken = adminLogin.json.token;

    const createUser = async (username: string, displayName: string) => {
      const res = await apiReq('POST', '/api/auth/users', {
        token: adminToken,
        body: { username, password: 'StudentPass123!', displayName, role: 'student', school: '测试大学', major: '计算机' },
      });
      assert.equal(res.status, 201);
      const login = await apiReq('POST', '/api/auth/login', {
        body: { username, password: 'StudentPass123!' },
      });
      assert.equal(login.status, 200);
      return { token: login.json.token as string, id: login.json.user.id as string };
    };

    const a = await createUser('stu_alpha', '小明A');
    const b = await createUser('stu_beta', '小红B');
    const c = await createUser('stu_gamma', '小刚C');
    tokenA = a.token;
    userAId = a.id;
    tokenB = b.token;
    userBId = b.id;
    tokenC = c.token;
    userCId = c.id;

    // Create public course
    const cRes = await apiReq('POST', '/api/courses', {
      token: adminToken,
      body: {
        name: '计算机网络（评论测试课）',
        examDate: '2027-01-10',
        visibility: 'public',
        examBlueprint: DEFAULT_BLUEPRINT,
      },
    });
    assert.equal(cRes.status, 201);
    courseId = cRes.json.id;

    // Seed public question Q1, a derivative copy Q2 pointing to Q1, and a private question owned by A
    const now = nowIso();
    qPublicId = `q_${uid()}`;
    qVariantId = `q_${uid()}`;
    qPrivateAId = `q_${uid()}`;
    db.prepare(
      `INSERT INTO questions (id, course_id, type, stem, options_json, answer, explanation, difficulty, visibility, owner_user_id, created_at)
       VALUES (?, ?, 'single_choice', '子网掩码 255.255.255.0 对应的可用主机数是多少？', '["A. 254","B. 255","C. 256","D. 252"]', 'A', '2^8 - 2 = 254', 'medium', 'public', NULL, ?)`
    ).run(qPublicId, courseId, now);
    db.prepare(
      `INSERT INTO questions (id, course_id, type, stem, options_json, answer, explanation, difficulty, visibility, owner_user_id, shared_from_question_id, created_at)
       VALUES (?, ?, 'single_choice', '子网掩码 255.255.255.0 对应的可用主机数是多少？（镜像）', '["A. 254","B. 255"]', 'A', '2^8 - 2 = 254', 'medium', 'public', NULL, ?, ?)`
    ).run(qVariantId, courseId, qPublicId, now);
    db.prepare(
      `INSERT INTO questions (id, course_id, type, stem, options_json, answer, explanation, difficulty, visibility, owner_user_id, created_at)
       VALUES (?, ?, 'short_answer', '这是小明A的私有自测题', '[]', '私有答案', '私有解析', 'medium', 'private', ?, ?)`
    ).run(qPrivateAId, courseId, userAId, now);

    // Seed a shared fixed past-paper template containing qPublicId
    templateId = `tpl_${uid()}`;
    db.prepare(
      `INSERT INTO exam_templates (
        id, course_id, title, paper_kind, source_mode,
        question_items_json, total_score, duration_minutes, creator_user_id, created_at, updated_at
      ) VALUES (?, ?, '2026年计网期末真题A卷', 'past_exam', 'paper_only', ?, 100, 120, ?, ?, ?)`
    ).run(templateId, courseId, JSON.stringify([{ questionId: qPublicId, maxScore: 2 }]), userAId, now, now);

    // Create 2 exam instances from the same fixed template (A & B), plus 1 dynamic exam C with different question list
    examAId = `exam_${uid()}`;
    examBId = `exam_${uid()}`;
    examDynamicCId = `exam_${uid()}`;
    for (const [eid, uidVal, tpl, status] of [
      [examAId, userAId, templateId, 'graded'],
      [examBId, userBId, templateId, 'in_progress'],
      [examDynamicCId, userCId, templateId, 'graded'],
    ] as const) {
      db.prepare(
        `INSERT INTO exams (id, user_id, course_id, title, mode, total_score, duration_minutes, status, template_id, started_at)
         VALUES (?, ?, ?, '2026年计网期末真题A卷', 'mock_exam', 100, 120, ?, ?, ?)`
      ).run(eid, uidVal, courseId, status, tpl, now);
    }
    db.prepare(
      `INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, grading_status) VALUES (?, ?, ?, 0, 2, 'graded')`
    ).run(`ei_${uid()}`, examAId, qPublicId);
    db.prepare(
      `INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, grading_status) VALUES (?, ?, ?, 0, 2, 'not_graded')`
    ).run(`ei_${uid()}`, examBId, qPublicId);
    // Exam C is a modified variant (different question set!)
    const qOtherId = `q_${uid()}`;
    db.prepare(
      `INSERT INTO questions (id, course_id, type, stem, options_json, answer, explanation, difficulty, visibility, created_at)
       VALUES (?, ?, 'single_choice', 'TCP 三次握手第一次发送的标志位是？', '["A. SYN","B. ACK"]', 'A', 'SYN=1', 'easy', 'public', ?)`
    ).run(qOtherId, courseId, now);
    db.prepare(
      `INSERT INTO exam_items (id, exam_id, question_id, idx, max_score, grading_status) VALUES (?, ?, ?, 0, 2, 'graded')`
    ).run(`ei_${uid()}`, examDynamicCId, qOtherId);
    const dynTplId = `tpl_${uid()}`;
    db.prepare(
      `INSERT INTO exam_templates (
        id, course_id, title, paper_kind, source_mode,
        question_items_json, total_score, duration_minutes, creator_user_id, created_at, updated_at
      ) VALUES (?, ?, 'AI智能组卷模板', 'mock_paper', 'hybrid', ?, 100, 90, ?, ?, ?)`
    ).run(dynTplId, courseId, JSON.stringify([{ questionId: qPublicId, maxScore: 2 }]), userAId, now, now);
    db.prepare(`UPDATE exams SET template_id = ? WHERE id = ?`).run(dynTplId, examDynamicCId);
  });

  test('1. Profile editing: whitelist enforcement, privilege tamper 403, impersonation guard, duplicate nickname isolation & avatar lifecycle', async () => {
    // Attempt to tamper role/username/id -> MUST 403
    const tamperRole = await apiReq('PATCH', '/api/auth/profile', {
      token: tokenA,
      body: { displayName: '正常昵称', role: 'admin' },
    });
    assert.equal(tamperRole.status, 403);

    const tamperUsername = await apiReq('PATCH', '/api/auth/profile', {
      token: tokenA,
      body: { username: 'admin' },
    });
    assert.equal(tamperUsername.status, 403);

    // Non-admin impersonation -> MUST 400
    const impersonate = await apiReq('PATCH', '/api/auth/profile', {
      token: tokenA,
      body: { displayName: '官方管理员' },
    });
    assert.equal(impersonate.status, 400);

    // Both A and B set the EXACT SAME nickname -> allowed, isolated by users.id!
    const upA = await apiReq('PATCH', '/api/auth/profile', {
      token: tokenA,
      body: { displayName: '卷王同学', school: '清北测试大学', major: '软件工程' },
    });
    assert.equal(upA.status, 200);
    assert.equal(upA.json.user.displayName, '卷王同学');
    assert.equal(upA.json.user.username, 'stu_alpha');
    assert.equal(upA.json.user.role, 'student');

    const upB = await apiReq('PATCH', '/api/auth/profile', {
      token: tokenB,
      body: { displayName: '卷王同学' },
    });
    assert.equal(upB.status, 200);
    assert.equal(upB.json.user.displayName, '卷王同学');
    assert.notEqual(upA.json.user.id, upB.json.user.id);

    // Invalid avatar data -> 400
    const badAvatar = await apiReq('POST', '/api/auth/profile/avatar', {
      token: tokenA,
      body: { imageDataUrl: 'data:image/png;base64,bm90LWEtcG5n' },
    });
    assert.equal(badAvatar.status, 400);

    // Valid avatar upload -> returns avatarUrl and serves PNG only to authenticated requests
    const okAvatar = await apiReq('POST', '/api/auth/profile/avatar', {
      token: tokenA,
      body: { imageDataUrl: TINY_PNG_DATA_URL },
    });
    assert.equal(okAvatar.status, 200);
    const avatarUrl = String(okAvatar.json.user?.avatarUrl || '');
    assert.ok(avatarUrl.startsWith('/api/auth/avatars/'));

    const unauthImg = await apiReq('GET', avatarUrl);
    assert.equal(unauthImg.status, 401);

    const authImg = await apiReq('GET', avatarUrl, { token: tokenB });
    assert.equal(authImg.status, 200);
    assert.equal(authImg.contentType, 'image/png');
    assert.ok(authImg.buf.length > 0);

    // Reset avatar works
    const resetRes = await apiReq('DELETE', '/api/auth/profile/avatar', { token: tokenA });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.user.avatarUrl, null);

    // Re-upload avatar for downstream comment author check
    const reUp = await apiReq('POST', '/api/auth/profile/avatar', {
      token: tokenA,
      body: { imageDataUrl: TINY_PNG_DATA_URL },
    });
    assert.equal(reUp.status, 200);
  });

  test('2. Public comments, disk-backed image attachments, idempotency, privacy projection, 2-level replies & likes', async () => {
    // Upload image attachment for Q1
    const upAtt = await apiReq('POST', '/api/comments/attachments', {
      token: tokenA,
      body: {
        targetType: 'question',
        targetId: qPublicId,
        imageDataUrl: TINY_PNG_DATA_URL,
        thumbDataUrl: TINY_PNG_DATA_URL,
        width: 1,
        height: 1,
      },
    });
    assert.equal(upAtt.status, 201);
    attachmentAId = upAtt.json.attachment.id;
    attachmentAUrl = upAtt.json.attachment.url;
    assert.ok(attachmentAUrl.includes(`/api/comments/attachments/${attachmentAId}/`));

    // Verify DB does NOT store raw Base64 image data
    const attRow = db.prepare(`SELECT file_path FROM comment_attachments WHERE id = ?`).get(attachmentAId) as {
      file_path: string;
    };
    assert.ok(attRow.file_path && !attRow.file_path.startsWith('data:'));

    // Create comment with idempotency key
    const idemKey = 'idem_test_001';
    const c1 = await apiReq('POST', '/api/comments', {
      token: tokenA,
      body: {
        targetType: 'question',
        targetId: qPublicId,
        content: '这道题减 2 是因为要排除网络地址和广播地址！',
        attachmentIds: [attachmentAId],
        idempotencyKey: idemKey,
      },
    });
    assert.equal(c1.status, 201);
    rootCommentAId = c1.json.comment.id;
    assert.equal(c1.json.comment.attachments.length, 1);

    // Public author object MUST NOT leak username, school, major, passwordHash
    assert.equal(c1.json.comment.author.displayName, '卷王同学');
    assert.equal(c1.json.comment.author.username, undefined);
    assert.equal(c1.json.comment.author.school, undefined);
    assert.equal(c1.json.comment.author.major, undefined);

    // Duplicate idempotencyKey returns SAME comment id without creating duplicate
    const c1Dup = await apiReq('POST', '/api/comments', {
      token: tokenA,
      body: {
        targetType: 'question',
        targetId: qPublicId,
        content: '这道题减 2 是因为要排除网络地址和广播地址！',
        attachmentIds: [attachmentAId],
        idempotencyKey: idemKey,
      },
    });
    assert.equal(c1Dup.status, 201);
    assert.equal(c1Dup.json.comment.id, rootCommentAId);

    // Canonical identity: querying Q2 (shared_from_question_id = Q1) returns Q1's comment!
    const canonicalList = await apiReq('GET', `/api/comments?targetType=question&targetId=${qVariantId}`, {
      token: tokenC,
    });
    assert.equal(canonicalList.status, 200);
    assert.equal(canonicalList.json.targetId, qPublicId);
    assert.equal(canonicalList.json.totalCount, 1);

    // Updating Student A's nickname immediately reflects on historical comments (dynamic JOIN)
    await apiReq('PATCH', '/api/auth/profile', {
      token: tokenA,
      body: { displayName: '计网冲刺王' },
    });
    const afterRename = await apiReq('GET', `/api/comments?targetType=question&targetId=${qPublicId}`, {
      token: tokenC,
    });
    assert.equal(afterRename.json.items[0].author.displayName, '计网冲刺王');

    // Student C replies to A's comment (note: B is currently in an active exam, tested next!)
    const rC1 = await apiReq('POST', '/api/comments', {
      token: tokenC,
      body: {
        targetType: 'question',
        targetId: qPublicId,
        parentCommentId: rootCommentAId,
        content: '感谢总结，非常清楚！',
      },
    });
    assert.equal(rC1.status, 201);
    replyCId = rC1.json.comment.id;
    assert.equal(rC1.json.comment.rootCommentId, rootCommentAId);

    // Student A replies to C's reply -> flattened to 2nd level with replyToUser = C
    const rA2 = await apiReq('POST', '/api/comments', {
      token: tokenA,
      body: {
        targetType: 'question',
        targetId: qPublicId,
        parentCommentId: replyCId,
        content: '不客气，/31 链路例外考前也可以顺带记住',
      },
    });
    assert.equal(rA2.status, 201);
    assert.equal(rA2.json.comment.rootCommentId, rootCommentAId);
    assert.equal(rA2.json.comment.parentCommentId, replyCId);
    assert.equal(rA2.json.comment.replyToUser.id, userCId);

    // Like & unlike atomic toggle + self-like produces NO notification
    const likeC = await apiReq('POST', `/api/comments/${rootCommentAId}/like`, { token: tokenC });
    assert.equal(likeC.status, 200);
    assert.equal(likeC.json.liked, true);
    assert.equal(likeC.json.likeCount, 1);

    const selfLike = await apiReq('POST', `/api/comments/${rootCommentAId}/like`, { token: tokenA });
    assert.equal(selfLike.status, 200);
    assert.equal(selfLike.json.likeCount, 2);

    const unlikeSelf = await apiReq('POST', `/api/comments/${rootCommentAId}/like`, { token: tokenA });
    assert.equal(unlikeSelf.json.liked, false);
    assert.equal(unlikeSelf.json.likeCount, 1);

    // Private question isolation: C cannot read or post comments on A's private question
    const privRead = await apiReq('GET', `/api/comments?targetType=question&targetId=${qPrivateAId}`, {
      token: tokenC,
    });
    assert.equal(privRead.status, 403);
    const privPost = await apiReq('POST', '/api/comments', {
      token: tokenC,
      body: { targetType: 'question', targetId: qPrivateAId, content: '越权评论' },
    });
    assert.equal(privPost.status, 403);

    // Student C cannot delete Student A's comment
    const illegalDel = await apiReq('DELETE', `/api/comments/${rootCommentAId}`, { token: tokenC });
    assert.equal(illegalDel.status, 403);
  });

  test('3. Formal exam in_progress lock + post-submit unlock + shared paper discussion vs dynamic variant isolation', async () => {
    // Student B has examBId IN PROGRESS containing qPublicId!
    // 3.1 Question comments MUST be blocked with 403 EXAM_IN_PROGRESS_COMMENTS_LOCKED
    const lockedQ = await apiReq('GET', `/api/comments?targetType=question&targetId=${qPublicId}`, {
      token: tokenB,
    });
    assert.equal(lockedQ.status, 403);
    assert.equal(lockedQ.json.code, 'EXAM_IN_PROGRESS_COMMENTS_LOCKED');

    // 3.2 Paper comments MUST be blocked during in_progress
    const lockedPaper = await apiReq('GET', `/api/comments?targetType=paper&examId=${examBId}`, {
      token: tokenB,
    });
    assert.equal(lockedPaper.status, 403);
    assert.equal(lockedPaper.json.code, 'EXAM_IN_PROGRESS_COMMENTS_LOCKED');

    // 3.3 Direct image attachment URL for that question MUST ALSO be blocked during in_progress!
    const lockedAtt = await apiReq('GET', attachmentAUrl, { token: tokenB });
    assert.equal(lockedAtt.status, 403);

    // 3.4 Student A (already graded!) posts in shared paper discussion for examAId
    const paperPostA = await apiReq('POST', '/api/comments', {
      token: tokenA,
      body: {
        targetType: 'paper',
        examId: examAId,
        content: '这套 2026 真题计算题占分比很高，大题第2题容易漏减2。',
      },
    });
    assert.equal(paperPostA.status, 201);
    assert.equal(paperPostA.json.comment.targetId, `tpl:${templateId}`);

    // 3.5 Student B submits exam (status -> 'submitted') -> IMMEDIATELY unlocks both question & shared paper comments!
    db.prepare(`UPDATE exams SET status = 'submitted', submitted_at = ? WHERE id = ?`).run(nowIso(), examBId);

    const unlockedQ = await apiReq('GET', `/api/comments?targetType=question&targetId=${qPublicId}`, {
      token: tokenB,
    });
    assert.equal(unlockedQ.status, 200);
    assert.equal(unlockedQ.json.items.length, 1);
    assert.equal(unlockedQ.json.items[0].id, rootCommentAId);

    const unlockedAtt = await apiReq('GET', attachmentAUrl, { token: tokenB });
    assert.equal(unlockedAtt.status, 200);
    assert.equal(unlockedAtt.contentType, 'image/png');

    // Student B sees Student A's paper comment in 全卷讨论 because both took fixed past-paper templateId!
    const unlockedPaperB = await apiReq('GET', `/api/comments?targetType=paper&examId=${examBId}`, {
      token: tokenB,
    });
    assert.equal(unlockedPaperB.status, 200);
    assert.equal(unlockedPaperB.json.targetId, `tpl:${templateId}`);
    assert.equal(unlockedPaperB.json.items.length, 1);
    assert.ok(unlockedPaperB.json.items[0].content.includes('2026 真题'));

    // Student C's dynamic variant examDynamicCId has different questions -> isolated discussion key!
    const dynamicPaperC = await apiReq('GET', `/api/comments?targetType=paper&examId=${examDynamicCId}`, {
      token: tokenC,
    });
    assert.equal(dynamicPaperC.status, 200);
    assert.notEqual(dynamicPaperC.json.targetId, `tpl:${templateId}`);
    assert.equal(dynamicPaperC.json.items.length, 0);

    // Student B replies to A's comment after unlocking
    const rB = await apiReq('POST', '/api/comments', {
      token: tokenB,
      body: {
        targetType: 'question',
        targetId: qPublicId,
        parentCommentId: rootCommentAId,
        content: '刚交卷过来看评论，果然我也是这里忘了减2！',
      },
    });
    assert.equal(rB.status, 201);
    replyBId = rB.json.comment.id;
  });

  test('4. Soft-delete preserves replies, notifications work offline & cross-user isolation is strict', async () => {
    // Student A received notifications from C (reply + like) and B (reply)
    const notifA = await apiReq('GET', '/api/notifications', { token: tokenA });
    assert.equal(notifA.status, 200);
    assert.ok(notifA.json.unreadCount >= 3, `Expected >= 3 unread for A, got ${notifA.json.unreadCount}`);
    const firstNotifAId = notifA.json.items[0].id;

    // Student C cannot mark Student A's notification read
    const crossRead = await apiReq('POST', `/api/notifications/${firstNotifAId}/read`, { token: tokenC });
    assert.equal(crossRead.status, 403);

    // Mark single read then mark all read
    const singleRead = await apiReq('POST', `/api/notifications/${firstNotifAId}/read`, { token: tokenA });
    assert.equal(singleRead.status, 200);
    assert.equal(singleRead.json.unreadCount, notifA.json.unreadCount - 1);

    const allRead = await apiReq('POST', '/api/notifications/read-all', { token: tokenA });
    assert.equal(allRead.status, 200);
    assert.equal(allRead.json.unreadCount, 0);

    // Soft-delete root comment A (which has replies!) -> softDeleted === true, replies preserved!
    const delA = await apiReq('DELETE', `/api/comments/${rootCommentAId}`, { token: tokenA });
    assert.equal(delA.status, 200);
    assert.equal(delA.json.softDeleted, true);

    const afterSoftDel = await apiReq('GET', `/api/comments?targetType=question&targetId=${qPublicId}`, {
      token: tokenB,
    });
    assert.equal(afterSoftDel.status, 200);
    assert.equal(afterSoftDel.json.items.length, 1);
    assert.equal(afterSoftDel.json.items[0].status, 'deleted');
    assert.equal(afterSoftDel.json.items[0].content, '');
    assert.ok(afterSoftDel.json.items[0].replyCount >= 3);
    assert.ok(afterSoftDel.json.items[0].replies.length >= 2);

    // Replies endpoint returns all replies cleanly
    const repliesRes = await apiReq('GET', `/api/comments/${rootCommentAId}/replies`, { token: tokenB });
    assert.equal(repliesRes.status, 200);
    assert.ok(repliesRes.json.items.some((r: any) => r.id === replyBId));
    assert.ok(repliesRes.json.items.some((r: any) => r.id === replyCId));
  });

  test('5. Admin moderation: report -> hide comment -> pin -> mute/unmute user & permission boundaries', async () => {
    // Non-admin cannot access admin moderation endpoints
    const nonAdminMod = await apiReq('GET', '/api/comments/admin/reports', { token: tokenA });
    assert.equal(nonAdminMod.status, 403);

    // Student B reports Student C's reply
    const rep = await apiReq('POST', `/api/comments/${replyCId}/report`, {
      token: tokenB,
      body: { reason: 'spam', detail: '测试举报流程' },
    });
    assert.equal(rep.status, 201);
    const reportId = rep.json.reportId;

    // Admin lists open reports & handles with hide_comment
    const openReports = await apiReq('GET', '/api/comments/admin/reports?status=open', { token: adminToken });
    assert.equal(openReports.status, 200);
    assert.ok(openReports.json.items.some((r: any) => r.id === reportId));

    const handleRes = await apiReq('POST', `/api/comments/admin/reports/${reportId}/handle`, {
      token: adminToken,
      body: { decision: 'hide_comment', note: '确认为违规内容，已隐藏' },
    });
    assert.equal(handleRes.status, 200);

    // Reporter B receives report_handled notification
    const notifB = await apiReq('GET', '/api/notifications?category=system', { token: tokenB });
    assert.equal(notifB.status, 200);
    assert.ok(notifB.json.items.some((n: any) => n.type === 'report_handled'));

    // Admin mutes Student C for 24h -> C gets 403 on posting
    const muteRes = await apiReq('POST', `/api/comments/admin/users/${userCId}/mute`, {
      token: adminToken,
      body: { muteHours: 24, reason: '刷屏测试' },
    });
    assert.equal(muteRes.status, 200);

    const mutedPost = await apiReq('POST', '/api/comments', {
      token: tokenC,
      body: { targetType: 'question', targetId: qPublicId, content: '禁言期间发言' },
    });
    assert.equal(mutedPost.status, 403);
    assert.equal(mutedPost.json.code, 'COMMENT_MUTED');

    // Admin unmutes Student C -> C can post again
    const unmuteRes = await apiReq('POST', `/api/comments/admin/users/${userCId}/mute`, {
      token: adminToken,
      body: { muteHours: 0 },
    });
    assert.equal(unmuteRes.status, 200);

    const postAfterUnmute = await apiReq('POST', '/api/comments', {
      token: tokenC,
      body: { targetType: 'question', targetId: qPublicId, content: '解禁后的正常解题补充' },
    });
    assert.equal(postAfterUnmute.status, 201);

    // Admin pins C's new comment
    const pinRes = await apiReq('PATCH', `/api/comments/admin/${postAfterUnmute.json.comment.id}/moderate`, {
      token: adminToken,
      body: { action: 'pin' },
    });
    assert.equal(pinRes.status, 200);
    assert.equal(pinRes.json.isPinned, true);

    const listPinned = await apiReq('GET', `/api/comments?targetType=question&targetId=${qPublicId}`, {
      token: tokenA,
    });
    assert.equal(listPinned.json.items[0].id, postAfterUnmute.json.comment.id);
    assert.equal(listPinned.json.items[0].isPinned, true);
  });
});
