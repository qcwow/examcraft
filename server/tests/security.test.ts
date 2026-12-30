import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { generateTotpCode } from '../services/totp.ts';
import { getInitialAdminPassword } from '../services/password.ts';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');

function extractCookieValue(setCookieHeader: string | null, name = 'examcraft_session'): string {
  if (!setCookieHeader) return '';
  const m = setCookieHeader.match(new RegExp(`${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : '';
}

async function waitForHealth(baseUrl: string, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server did not become healthy at ${baseUrl}`);
}

interface StartedServer {
  baseUrl: string;
  dbPath: string;
  tempDir: string;
  stop: () => Promise<void>;
}

async function startIsolatedServer(extraEnv: Record<string, string> = {}): Promise<StartedServer> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-sec-'));
  const dbPath = path.join(tempDir, 'review.db');
  const uploadsDir = path.join(tempDir, 'uploads');
  fs.mkdirSync(uploadsDir, { recursive: true });

  const port = 33000 + Math.floor(Math.random() * 15000);
  const baseUrl = `http://127.0.0.1:${port}`;
  let stderrBuf = '';

  const tsxBin = path.join(PROJECT_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const child: ChildProcess = spawn(tsxBin, ['server/index.ts'], {
    cwd: PROJECT_ROOT,
    detached: process.platform !== 'win32',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      EXAMCRAFT_DATA_DIR: tempDir,
      EXAMCRAFT_DB_PATH: dbPath,
      EXAMCRAFT_UPLOADS_DIR: uploadsDir,
      ADMIN_PASSWORD: 'AdminStrongPassword!2026',
      TOTP_ENCRYPTION_KEY: 'test-totp-enc-key-2026',
      TRUST_PROXY: '1',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const killChildTree = (signal: NodeJS.Signals) => {
    try {
      if (process.platform !== 'win32' && child.pid) {
        process.kill(-child.pid, signal);
      } else {
        child.kill(signal);
      }
    } catch {
      // process already exited
    }
  };

  child.stderr?.on('data', (chunk) => {
    stderrBuf += String(chunk);
  });

  try {
    await waitForHealth(baseUrl);
  } catch (err) {
    killChildTree('SIGKILL');
    child.stdout?.destroy();
    child.stderr?.destroy();
    throw new Error(`${(err as Error).message}\nstderr:\n${stderrBuf}`);
  }

  return {
    baseUrl,
    dbPath,
    tempDir,
    stop: async () => {
      if (child.exitCode === null) {
        const exited = new Promise<void>((resolve) => {
          child.once('exit', () => resolve());
        });
        killChildTree('SIGTERM');
        await Promise.race([exited, new Promise((r) => setTimeout(r, 500))]);
        if (child.exitCode === null) {
          killChildTree('SIGKILL');
          await Promise.race([exited, new Promise((r) => setTimeout(r, 300))]);
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

async function req(
  baseUrl: string,
  method: string,
  urlPath: string,
  opts?: {
    cookie?: string;
    body?: unknown;
    headers?: Record<string, string>;
  }
) {
  const headers: Record<string, string> = { ...(opts?.headers || {}) };
  if (opts?.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts?.cookie) headers.Cookie = `examcraft_session=${encodeURIComponent(opts.cookie)}`;

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { raw: text };
  }
  return {
    status: res.status,
    headers: res.headers,
    setCookie: res.headers.get('set-cookie'),
    json,
  };
}

test('Security Hardening Suite: Fail-Closed Bootstrap, Headers, Cookie-Only Auth, Hashed Sessions, Lifecycle, TOTP, Step-Up, CSRF, Rate Limit & Isolation', async (t) => {
  // 0. Fail-closed check for initial admin password in production
  await t.test('0. Production bootstrap fails closed when ADMIN_PASSWORD and ACCESS_PASSWORD are missing', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAdmin = process.env.ADMIN_PASSWORD;
    const prevAccess = process.env.ACCESS_PASSWORD;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.ADMIN_PASSWORD;
      delete process.env.ACCESS_PASSWORD;
      assert.throws(() => getInitialAdminPassword(), /Refuse to initialize admin account in production/);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevAdmin === undefined) delete process.env.ADMIN_PASSWORD;
      else process.env.ADMIN_PASSWORD = prevAdmin;
      if (prevAccess === undefined) delete process.env.ACCESS_PASSWORD;
      else process.env.ACCESS_PASSWORD = prevAccess;
    }
  });

  const srv = await startIsolatedServer({
    ADMIN_IDLE_TIMEOUT_MS: '60000',
    STUDENT_IDLE_TIMEOUT_MS: '120000',
    ADMIN_REAUTH_WINDOW_MS: '60000',
    LOGIN_RATE_LIMIT_MAX_ATTEMPTS: '4',
    LOGIN_RATE_LIMIT_BASE_BACKOFF_MS: '1000',
    LOGIN_RATE_LIMIT_LOCKOUT_MS: '15000',
  });

  try {
    // 1. Fresh incognito / new device first visit + anti-cache + security headers
    await t.test('1. Unauthenticated incognito/new device shows logged-out state with strict anti-cache & security headers', async () => {
      const status = await req(srv.baseUrl, 'GET', '/api/auth/status');
      assert.equal(status.status, 200);
      assert.equal(status.json.authenticated, false);
      assert.equal(status.json.user, null);

      // Must prevent proxy/CDN caching of auth state
      const cc = String(status.headers.get('cache-control') || '');
      assert.ok(cc.includes('no-store') && cc.includes('private'), `Expected no-store private Cache-Control, got: ${cc}`);
      assert.ok(String(status.headers.get('vary') || '').toLowerCase().includes('cookie'));

      // Must NOT expose X-Powered-By or wildcard CORS
      assert.equal(status.headers.get('x-powered-by'), null);
      assert.equal(status.headers.get('access-control-allow-origin'), null);

      // Security headers present
      assert.equal(status.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(status.headers.get('x-frame-options'), 'DENY');
      assert.ok(String(status.headers.get('content-security-policy') || '').includes("frame-ancestors 'none'"));

      // Unauthenticated protected endpoints return 401
      const courses = await req(srv.baseUrl, 'GET', '/api/courses');
      assert.equal(courses.status, 401);
      const settings = await req(srv.baseUrl, 'GET', '/api/settings');
      assert.equal(settings.status, 401);
      const users = await req(srv.baseUrl, 'GET', '/api/auth/users');
      assert.equal(users.status, 401);
      const sessions = await req(srv.baseUrl, 'GET', '/api/auth/sessions');
      assert.equal(sessions.status, 401);
    });

    // 2. Production login is Cookie-only (no raw token in JSON), sets Secure over HTTPS proxy, hashes token in DB
    let adminCookie = '';
    await t.test('2. Admin login uses HttpOnly+Secure Cookie behind HTTPS proxy, omits JSON token in prod, stores SHA-256 hash only', async () => {
      const login = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'admin', password: 'AdminStrongPassword!2026' },
        headers: {
          'X-Forwarded-Proto': 'https',
          'User-Agent': 'AdminDevice-1',
        },
      });
      assert.equal(login.status, 200);
      assert.equal(login.json.token, undefined, 'Production login MUST NOT expose raw session token in JSON body');
      assert.ok(login.setCookie, 'Set-Cookie header must be present');
      assert.ok(login.setCookie!.includes('HttpOnly'));
      assert.ok(login.setCookie!.includes('SameSite=Lax'));
      assert.ok(login.setCookie!.includes('Secure'), 'Cookie must be marked Secure when X-Forwarded-Proto=https with TRUST_PROXY=1');
      assert.ok(String(login.headers.get('strict-transport-security') || '').includes('max-age=31536000'));

      adminCookie = extractCookieValue(login.setCookie);
      assert.ok(adminCookie.length >= 32);

      // Inspect SQLite directly: raw cookie MUST NOT be stored in plaintext anywhere in user_sessions!
      const roDb = new DatabaseSync(srv.dbPath, { readOnly: true });
      try {
        const rows = roDb.prepare('SELECT token, token_hash, session_id FROM user_sessions').all() as Array<{
          token: string;
          token_hash: string;
          session_id: string;
        }>;
        assert.ok(rows.length >= 1);
        for (const r of rows) {
          assert.notEqual(r.token, adminCookie, 'Raw session token must NEVER be stored in DB');
          assert.ok(r.token.startsWith('h:'), 'Primary token column must store hashed prefix');
          assert.equal(r.token_hash.length, 64, 'token_hash must be 64-char SHA-256 hex');
          assert.ok(r.session_id.length >= 16);
        }
      } finally {
        roDb.close();
      }
    });

    // 3. Create 2 students + 1 secondary admin, verify 403 for students on admin routes + private course isolation
    let studentACookie = '';
    let studentBCookie = '';
    let studentAId = '';
    let secondAdminId = '';
    let secondAdminCookie = '';

    await t.test('3. Student receives 403 on admin APIs and cannot read another student private course across all routes', async () => {
      const ca = await req(srv.baseUrl, 'POST', '/api/auth/users', {
        cookie: adminCookie,
        body: { username: 'sec_stu_a', displayName: '学生A', password: 'StudentAPass!2026', role: 'student' },
      });
      assert.equal(ca.status, 201);
      studentAId = String(ca.json.id);

      const cb = await req(srv.baseUrl, 'POST', '/api/auth/users', {
        cookie: adminCookie,
        body: { username: 'sec_stu_b', displayName: '学生B', password: 'StudentBPass!2026', role: 'student' },
      });
      assert.equal(cb.status, 201);

      const cAdmin2 = await req(srv.baseUrl, 'POST', '/api/auth/users', {
        cookie: adminCookie,
        body: { username: 'sec_admin_2', displayName: '副管理员', password: 'SecondAdmin!2026', role: 'admin' },
      });
      assert.equal(cAdmin2.status, 201);
      secondAdminId = String(cAdmin2.json.id);

      const la = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'sec_stu_a', password: 'StudentAPass!2026' },
      });
      studentACookie = extractCookieValue(la.setCookie);
      const lb = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'sec_stu_b', password: 'StudentBPass!2026' },
      });
      studentBCookie = extractCookieValue(lb.setCookie);
      const lAdmin2 = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'sec_admin_2', password: 'SecondAdmin!2026' },
      });
      secondAdminCookie = extractCookieValue(lAdmin2.setCookie);

      // Student A cannot hit admin routes -> 403
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/users', { cookie: studentACookie })).status, 403);
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/admin/sessions', { cookie: studentACookie })).status, 403);
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/admin/audit-logs', { cookie: studentACookie })).status, 403);
      assert.equal(
        (await req(srv.baseUrl, 'PUT', '/api/settings', { cookie: studentACookie, body: { modelName: 'hacked' } })).status,
        403
      );

      // Student A creates a private course -> Student B MUST receive 403 on analytics, chapters, kp-engine!
      const privCourse = await req(srv.baseUrl, 'POST', '/api/courses', {
        cookie: studentACookie,
        body: { name: '学生A私人课程', visibility: 'private' },
      });
      assert.equal(privCourse.status, 201);
      const privCourseId = String(privCourse.json.id);

      assert.equal(
        (await req(srv.baseUrl, 'GET', `/api/analytics/course/${privCourseId}/dashboard`, { cookie: studentBCookie })).status,
        403
      );
      assert.equal(
        (await req(srv.baseUrl, 'GET', `/api/chapters/course/${privCourseId}`, { cookie: studentBCookie })).status,
        403
      );
      assert.equal(
        (await req(srv.baseUrl, 'GET', `/api/kp-engine/course/${privCourseId}/matrix`, { cookie: studentBCookie })).status,
        403
      );
      assert.equal(
        (await req(srv.baseUrl, 'GET', `/api/kp-engine/course/${privCourseId}/scope-rules`, { cookie: studentBCookie })).status,
        403
      );

      // Two-role strictness checks (Section 12 mandatory matrix):
      // (a) Student A created a private course -> role MUST remain 'student' and still 403 on admin endpoints!
      const statusAAfterCreate = await req(srv.baseUrl, 'GET', '/api/auth/status', { cookie: studentACookie });
      assert.equal((statusAAfterCreate.json.user as Record<string, unknown>).role, 'student');
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/users', { cookie: studentACookie })).status, 403);

      // (b) Student A attempts privilege escalation via PATCH /api/auth/profile with role='admin' -> 403 ROLE_TAMPER_BLOCKED!
      const tamperProfile = await req(srv.baseUrl, 'PATCH', '/api/auth/profile', {
        cookie: studentACookie,
        body: { displayName: '学生A改名', role: 'admin', isAdmin: true },
      });
      assert.equal(tamperProfile.status, 403);
      assert.equal(tamperProfile.json.code, 'ROLE_TAMPER_BLOCKED');
      const statusAAfterTamper = await req(srv.baseUrl, 'GET', '/api/auth/status', { cookie: studentACookie });
      assert.equal((statusAAfterTamper.json.user as Record<string, unknown>).role, 'student');

      // Legitimate profile edit works and preserves role='student'
      const cleanProfile = await req(srv.baseUrl, 'PATCH', '/api/auth/profile', {
        cookie: studentACookie,
        body: { displayName: '学生A新昵称', school: '清华大学', major: '计算机' },
      });
      assert.equal(cleanProfile.status, 200);
      assert.equal((cleanProfile.json.user as Record<string, unknown>).role, 'student');

      // (c) Student B joins another school's invite course -> role stays 'student'
      const inviteCourse = await req(srv.baseUrl, 'POST', '/api/courses', {
        cookie: studentACookie,
        body: { name: '异校协作课程', school: '北京大学', visibility: 'invite' },
      });
      assert.equal(inviteCourse.status, 201);
      const joinOther = await req(srv.baseUrl, 'POST', '/api/courses/join-by-invite', {
        cookie: studentBCookie,
        body: { inviteCode: String(inviteCourse.json.inviteCode) },
      });
      assert.equal(joinOther.status, 200);
      const statusBAfterJoin = await req(srv.baseUrl, 'GET', '/api/auth/status', { cookie: studentBCookie });
      assert.equal((statusBAfterJoin.json.user as Record<string, unknown>).role, 'student');
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/users', { cookie: studentBCookie })).status, 403);

      // (d) Student B using AI Agent is strictly bounded to own authorized scope (403 on Student A's private course)
      const agentPrivDeny = await req(srv.baseUrl, 'POST', '/api/ai-agent/tools/get_personal_mastery/execute', {
        cookie: studentBCookie,
        body: { args: { courseId: privCourseId } },
      });
      assert.equal(agentPrivDeny.status, 403);
      const agentOwnOk = await req(srv.baseUrl, 'POST', '/api/ai-agent/tools/get_learning_progress/execute', {
        cookie: studentBCookie,
        body: { args: {} },
      });
      assert.equal(agentOwnOk.status, 200);
    });

    // 4. CSRF protection blocks cross-site Origin & Sec-Fetch-Site: cross-site
    await t.test('4. CSRF protection rejects cross-site Origin and Sec-Fetch-Site: cross-site on state-changing requests', async () => {
      const badOrigin = await req(srv.baseUrl, 'POST', '/api/courses', {
        cookie: studentACookie,
        headers: { Origin: 'https://evil-attacker.example' },
        body: { name: 'CSRF Course' },
      });
      assert.equal(badOrigin.status, 403);
      assert.equal(badOrigin.json.code, 'CSRF_BLOCKED');

      const badFetchSite = await req(srv.baseUrl, 'POST', '/api/courses', {
        cookie: studentACookie,
        headers: { 'Sec-Fetch-Site': 'cross-site' },
        body: { name: 'CSRF Course 2' },
      });
      assert.equal(badFetchSite.status, 403);
      assert.equal(badFetchSite.json.code, 'CSRF_BLOCKED');
    });

    // 5. Multi-device login, session visibility & individual / all-device revocation
    await t.test('5. Multi-device sessions can be listed and selectively revoked without exposing tokens', async () => {
      const dev2Login = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'sec_stu_a', password: 'StudentAPass!2026' },
        headers: { 'User-Agent': 'StudentA-Phone' },
      });
      assert.equal(dev2Login.status, 200);
      const dev2Cookie = extractCookieValue(dev2Login.setCookie);

      const list = await req(srv.baseUrl, 'GET', '/api/auth/sessions', { cookie: studentACookie });
      assert.equal(list.status, 200);
      const sessions = list.json as unknown as Array<{ sessionId: string; isCurrent: boolean; token?: string; tokenHash?: string }>;
      assert.ok(Array.isArray(sessions) && sessions.length >= 2);
      const other = sessions.find((s) => !s.isCurrent);
      assert.ok(other, 'Should see second device session');
      assert.equal(other!.token, undefined);
      assert.equal(other!.tokenHash, undefined);

      // Revoke device 2 from device 1
      const rev = await req(srv.baseUrl, 'DELETE', `/api/auth/sessions/${other!.sessionId}`, { cookie: studentACookie });
      assert.equal(rev.status, 200);

      // Device 2 is immediately 401; Device 1 remains valid
      assert.equal((await req(srv.baseUrl, 'GET', '/api/courses', { cookie: dev2Cookie })).status, 401);
      assert.equal((await req(srv.baseUrl, 'GET', '/api/courses', { cookie: studentACookie })).status, 200);
    });

    // 6. Admin logout -> cookie immediately invalidated on refresh
    await t.test('6. Admin logout invalidates session immediately on refresh', async () => {
      const tempLogin = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'sec_admin_2', password: 'SecondAdmin!2026' },
      });
      const tempCookie = extractCookieValue(tempLogin.setCookie);
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/status', { cookie: tempCookie })).json.authenticated, true);

      const out = await req(srv.baseUrl, 'POST', '/api/auth/logout', { cookie: tempCookie });
      assert.equal(out.status, 200);
      assert.ok(String(out.setCookie || '').includes('Max-Age=0'));

      // Refresh with old cookie -> unauthenticated & 401 on protected endpoint
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/status', { cookie: tempCookie })).json.authenticated, false);
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/users', { cookie: tempCookie })).status, 401);
    });

    // 7. Admin demotion immediately invalidates admin access & sessions; deactivation invalidates student sessions
    await t.test('7. Admin demotion immediately revokes admin privilege & sessions; deactivation kills student sessions', async () => {
      // Confirm secondAdmin currently has admin access
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/users', { cookie: secondAdminCookie })).status, 200);

      // Primary admin demotes secondAdmin -> student
      const demote = await req(srv.baseUrl, 'PATCH', `/api/auth/users/${secondAdminId}`, {
        cookie: adminCookie,
        body: { role: 'student' },
      });
      assert.equal(demote.status, 200);

      // secondAdmin's old cookie immediately fails (401)
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/users', { cookie: secondAdminCookie })).status, 401);

      // Re-login as demoted user -> still 403 on admin endpoint
      const relogin = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'sec_admin_2', password: 'SecondAdmin!2026' },
      });
      const demotedCookie = extractCookieValue(relogin.setCookie);
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/users', { cookie: demotedCookie })).status, 403);

      // Deactivate Student A -> existing session immediately becomes 401 and login returns 403
      const deact = await req(srv.baseUrl, 'PATCH', `/api/auth/users/${studentAId}`, {
        cookie: adminCookie,
        body: { isActive: false },
      });
      assert.equal(deact.status, 200);
      assert.equal((await req(srv.baseUrl, 'GET', '/api/courses', { cookie: studentACookie })).status, 401);
      assert.equal(
        (await req(srv.baseUrl, 'POST', '/api/auth/login', { body: { username: 'sec_stu_a', password: 'StudentAPass!2026' } }))
          .status,
        403
      );
    });

    // 8. Admin password change invalidates ALL prior sessions
    await t.test('8. Admin password change immediately invalidates all prior sessions', async () => {
      const otherDevice = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'admin', password: 'AdminStrongPassword!2026' },
        headers: { 'User-Agent': 'AdminOtherDevice' },
      });
      const otherCookie = extractCookieValue(otherDevice.setCookie);
      const oldAdminCookie = adminCookie;

      const change = await req(srv.baseUrl, 'POST', '/api/auth/change-password', {
        cookie: adminCookie,
        body: { oldPassword: 'AdminStrongPassword!2026', newPassword: 'AdminNewStrongPassword!2026' },
      });
      assert.equal(change.status, 200);
      const freshCookie = extractCookieValue(change.setCookie);
      assert.ok(freshCookie && freshCookie !== oldAdminCookie);

      // Both old sessions must immediately return 401
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/users', { cookie: oldAdminCookie })).status, 401);
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/users', { cookie: otherCookie })).status, 401);

      // Fresh session issued on password change works
      assert.equal((await req(srv.baseUrl, 'GET', '/api/auth/users', { cookie: freshCookie })).status, 200);
      adminCookie = freshCookie;
    });

    // 9. Admin TOTP 2FA setup, login enforcement, single-use recovery code, and disable
    await t.test('9. Admin TOTP 2FA enforces dynamic code on login and single-use recovery codes prevent lockout', async () => {
      const setup = await req(srv.baseUrl, 'POST', '/api/auth/totp/setup', { cookie: adminCookie });
      assert.equal(setup.status, 200);
      const secret = String(setup.json.secret);
      assert.ok(secret.length >= 16);
      assert.ok(String(setup.json.otpauthUri).startsWith('otpauth://totp/'));

      const validCode = generateTotpCode(secret);
      const enable = await req(srv.baseUrl, 'POST', '/api/auth/totp/enable', {
        cookie: adminCookie,
        body: { code: validCode, secret },
      });
      assert.equal(enable.status, 200);
      assert.equal(enable.json.totpEnabled, true);
      const recoveryCodes = enable.json.recoveryCodes as string[];
      assert.equal(recoveryCodes.length, 8);

      // Login without TOTP -> 401 TOTP_REQUIRED
      const noTotp = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'admin', password: 'AdminNewStrongPassword!2026' },
      });
      assert.equal(noTotp.status, 401);
      assert.equal(noTotp.json.code, 'TOTP_REQUIRED');

      // Login with wrong TOTP -> 401 INVALID_TOTP
      const badTotp = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'admin', password: 'AdminNewStrongPassword!2026', totpCode: '000000' },
      });
      assert.equal(badTotp.status, 401);

      // Login with valid TOTP -> 200
      const okTotp = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'admin', password: 'AdminNewStrongPassword!2026', totpCode: generateTotpCode(secret) },
      });
      assert.equal(okTotp.status, 200);

      // Login with single-use recovery code -> 200 first time, 401 on replay!
      const okRec = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'admin', password: 'AdminNewStrongPassword!2026', recoveryCode: recoveryCodes[0] },
      });
      assert.equal(okRec.status, 200);

      const replayRec = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'admin', password: 'AdminNewStrongPassword!2026', recoveryCode: recoveryCodes[0] },
      });
      assert.equal(replayRec.status, 401);

      // Disable TOTP cleanly
      const dis = await req(srv.baseUrl, 'POST', '/api/auth/totp/disable', { cookie: adminCookie });
      assert.equal(dis.status, 200);
      assert.equal(dis.json.totpEnabled, false);
    });

    // 10. Step-up re-authentication required when reauthenticated_at is stale
    await t.test('10. Sensitive admin operations require fresh step-up re-authentication', async () => {
      // Backdate reauthenticated_at in DB to simulate >10 minutes since login
      const rwDb = new DatabaseSync(srv.dbPath);
      try {
        rwDb.prepare("UPDATE user_sessions SET reauthenticated_at = '2020-01-01T00:00:00.000Z'").run();
      } finally {
        rwDb.close();
      }

      const blocked = await req(srv.baseUrl, 'PUT', '/api/settings', {
        cookie: adminCookie,
        body: { modelName: 'deepseek-chat', apiKey: 'sk-super-secret-do-not-log-123456' },
      });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.json.code, 'REAUTH_REQUIRED');

      // Re-authenticate
      const reauth = await req(srv.baseUrl, 'POST', '/api/auth/reauth', {
        cookie: adminCookie,
        body: { password: 'AdminNewStrongPassword!2026' },
      });
      assert.equal(reauth.status, 200);

      // Now sensitive operation succeeds
      const allowed = await req(srv.baseUrl, 'PUT', '/api/settings', {
        cookie: adminCookie,
        body: { modelName: 'deepseek-chat', apiKey: 'sk-super-secret-do-not-log-123456' },
      });
      assert.equal(allowed.status, 200);
    });

    // 11. Login rate limiting & security audit log redaction
    await t.test('11. Login brute-force triggers 429 rate limiting and audit logs never leak secrets', async () => {
      for (let i = 0; i < 4; i += 1) {
        const fail = await req(srv.baseUrl, 'POST', '/api/auth/login', {
          body: { username: 'sec_stu_b', password: `WrongPwd${i}!` },
        });
        assert.equal(fail.status, 401);
      }
      const limited = await req(srv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'sec_stu_b', password: 'WrongPwdFinal!' },
      });
      assert.equal(limited.status, 429);
      assert.equal(limited.json.code, 'RATE_LIMITED');

      // Verify security audit logs captured events and contain ZERO secrets
      const audit = await req(srv.baseUrl, 'GET', '/api/auth/admin/audit-logs?limit=200', { cookie: adminCookie });
      assert.equal(audit.status, 200);
      const items = audit.json.items as Array<{ eventType: string; detail: Record<string, unknown> }>;
      const types = new Set(items.map((x) => x.eventType));
      assert.ok(types.has('auth.login.success'));
      assert.ok(types.has('auth.login.failed'));
      assert.ok(types.has('auth.login.rate_limited'));
      assert.ok(types.has('auth.password.changed'));
      assert.ok(types.has('auth.role.changed'));
      assert.ok(types.has('auth.totp.enabled'));
      assert.ok(types.has('settings.ai.updated'));
      assert.ok(types.has('permission.denied'));

      const serialized = JSON.stringify(items);
      assert.ok(!serialized.includes('AdminStrongPassword!2026'), 'Audit log must not contain admin password');
      assert.ok(!serialized.includes('AdminNewStrongPassword!2026'), 'Audit log must not contain new admin password');
      assert.ok(!serialized.includes('sk-super-secret-do-not-log-123456'), 'Audit log must not contain API key');
      assert.ok(!serialized.includes(adminCookie), 'Audit log must not contain raw session cookie');
    });
  } finally {
    await srv.stop();
  }

  // 12. Dedicated short-TTL test for Admin 15-min idle timeout vs Student longer idle window
  await t.test('12. Admin idle timeout expires session independently of student session policy', async () => {
    const shortSrv = await startIsolatedServer({
      ADMIN_IDLE_TIMEOUT_MS: '600',
      STUDENT_IDLE_TIMEOUT_MS: '30000',
      ADMIN_ABSOLUTE_TTL_MS: '30000',
      STUDENT_ABSOLUTE_TTL_MS: '60000',
    });
    try {
      const la = await req(shortSrv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'admin', password: 'AdminStrongPassword!2026' },
      });
      const aCookie = extractCookieValue(la.setCookie);
      await req(shortSrv.baseUrl, 'POST', '/api/auth/users', {
        cookie: aCookie,
        body: { username: 'idle_stu', password: 'IdleStuPass!2026', role: 'student' },
      });
      const ls = await req(shortSrv.baseUrl, 'POST', '/api/auth/login', {
        body: { username: 'idle_stu', password: 'IdleStuPass!2026' },
      });
      const sCookie = extractCookieValue(ls.setCookie);

      // Wait longer than admin idle timeout (600ms) but much less than student idle timeout (30s)
      await new Promise((r) => setTimeout(r, 850));

      assert.equal(
        (await req(shortSrv.baseUrl, 'GET', '/api/auth/status', { cookie: aCookie })).json.authenticated,
        false,
        'Admin session must expire after idle timeout'
      );
      assert.equal(
        (await req(shortSrv.baseUrl, 'GET', '/api/courses', { cookie: aCookie })).status,
        401,
        'Expired admin session must get 401'
      );
      assert.equal(
        (await req(shortSrv.baseUrl, 'GET', '/api/auth/status', { cookie: sCookie })).json.authenticated,
        true,
        'Student session with independent TTL must remain active'
      );
    } finally {
      await shortSrv.stop();
    }
  });
});
