import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import express from 'express';

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'examcraft-kp-graph-'));
process.env.EXAMCRAFT_DATA_DIR = TEST_DATA_DIR;
process.env.ADMIN_PASSWORD = 'AdminGraphTest123!';

const { db, nowIso, uid } = await import('../db.ts');
const { HttpError } = await import('../services/permissions.ts');
const { authMiddleware } = await import('../shared/authContext.ts');
const authRoutes = (await import('../routes/auth.ts')).default;
const coursesRoutes = (await import('../routes/courses.ts')).default;
const kpEngineRoutes = (await import('../routes/kpEngine.ts')).default;
const { getKnowledgeGraphContextForAgent } = await import('../services/knowledgeGraph.service.ts');
const { detectKnowledgeCommunities } = await import('../../src/features/mastery/graph/communityDetection.ts');
const { computeOrganicNetworkLayout } = await import('../../src/features/mastery/graph/organicLayout.ts');
const { computeGaussianDensityField } = await import('../../src/features/mastery/graph/densityHeatmap.ts');
import type { KpGraphEdge, KpGraphNode, KpGraphPayload } from '../../shared/contracts/mastery.ts';
import type { AuthUser } from '../../shared/contracts/auth.ts';

let server: http.Server;
let baseUrl = '';

let adminToken = '';
let stuAToken = '';
let stuBToken = '';
let stuAUser!: AuthUser;
let stuBId = '';

let netCourseId = '';
let osCourseId = '';
let ch4Part1Id = '';
let ch4Part2Id = '';
let ch5Id = '';

let kpIpId = '';
let kpMaskId = '';
let kpSubnetId = '';
let kpCidrId = '';
let kpRipId = '';
let kpOspfId = '';
let kpTcpId = '';
let kpUnassignedId = '';
let kpOutOfScopeId = '';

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
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/auth', authRoutes);
  app.use('/api/courses', authMiddleware, coursesRoutes);
  app.use('/api/kp-engine', authMiddleware, kpEngineRoutes);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: (err as Error)?.message || 'Internal error' });
  });

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });

  // Login admin & create two students
  const loginAdmin = await apiReq('POST', '/api/auth/login', {
    body: { username: 'admin', password: process.env.ADMIN_PASSWORD },
  });
  assert.equal(loginAdmin.status, 200);
  adminToken = String(loginAdmin.json.token);

  const createA = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'graph_stu_a', displayName: '学生甲', password: 'PasswordA123!', role: 'user' },
  });
  assert.equal(createA.status, 201);
  const createB = await apiReq('POST', '/api/auth/users', {
    token: adminToken,
    body: { username: 'graph_stu_b', displayName: '学生乙', password: 'PasswordB123!', role: 'user' },
  });
  assert.equal(createB.status, 201);

  const loginA = await apiReq('POST', '/api/auth/login', {
    body: { username: 'graph_stu_a', password: 'PasswordA123!' },
  });
  stuAToken = String(loginA.json.token);
  stuAUser = loginA.json.user as AuthUser;

  const loginB = await apiReq('POST', '/api/auth/login', {
    body: { username: 'graph_stu_b', password: 'PasswordB123!' },
  });
  stuBToken = String(loginB.json.token);
  stuBId = String((loginB.json.user as AuthUser).id);

  // Create courses via real API & join shelves
  const now = nowIso();
  netCourseId = String(
    (await apiReq('POST', '/api/courses', { token: adminToken, body: { name: '网络及其计算', examDate: '2027-01-06', visibility: 'public' } })).json.id
  );
  osCourseId = String(
    (await apiReq('POST', '/api/courses', { token: adminToken, body: { name: '操作系统原理（任意新课程）', examDate: '2027-01-12', visibility: 'public' } })).json.id
  );
  for (const cid of [netCourseId, osCourseId]) {
    await apiReq('POST', `/api/courses/${cid}/shelf/join`, { token: stuAToken });
    await apiReq('POST', `/api/courses/${cid}/shelf/join`, { token: stuBToken });
  }

  ch4Part1Id = uid();
  ch4Part2Id = uid();
  ch5Id = uid();
  db.prepare(`INSERT INTO chapters (id, course_id, idx, title, content, updated_at) VALUES (?, ?, 1, '第4章 4.1 IP地址与子网划分', 'IP', ?)`).run(ch4Part1Id, netCourseId, now);
  db.prepare(`INSERT INTO chapters (id, course_id, idx, title, content, updated_at) VALUES (?, ?, 2, '第4章 4.2 路由协议', 'Routing', ?)`).run(ch4Part2Id, netCourseId, now);
  db.prepare(`INSERT INTO chapters (id, course_id, idx, title, content, updated_at) VALUES (?, ?, 3, '第5章 运输层', 'TCP', ?)`).run(ch5Id, netCourseId, now);

  const insertKp = (courseId: string, chapterId: string | null, code: string, name: string, imp: string, scope: string) => {
    const id = uid();
    db.prepare(
      `INSERT INTO knowledge_points (id, course_id, chapter_id, kp_code, name, importance, scope_status, summary, formulas, textbook_ref, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, courseId, chapterId, code, name, imp, scope, `${name}核心摘要`, '', '', now);
    return id;
  };

  kpIpId = insertKp(netCourseId, ch4Part1Id, 'NET-4-1', 'IP地址', 'high', 'must_exam');
  kpMaskId = insertKp(netCourseId, ch4Part1Id, 'NET-4-2', '子网掩码', 'high', 'must_exam');
  kpSubnetId = insertKp(netCourseId, ch4Part1Id, 'NET-4-3', '子网划分', 'high', 'must_exam');
  kpCidrId = insertKp(netCourseId, ch4Part1Id, 'NET-4-4', 'CIDR与路由聚合', 'high', 'must_exam');
  kpRipId = insertKp(netCourseId, ch4Part2Id, 'NET-4-5', 'RIP协议', 'medium', 'high_freq');
  kpOspfId = insertKp(netCourseId, ch4Part2Id, 'NET-4-6', 'OSPF协议', 'medium', 'high_freq');
  kpTcpId = insertKp(netCourseId, ch5Id, 'NET-5-1', 'TCP滑动窗口', 'high', 'must_exam');
  kpUnassignedId = insertKp(netCourseId, null, 'NET-0-1', '综合协议分析（未归章）', 'medium', 'normal');
  kpOutOfScopeId = insertKp(netCourseId, ch5Id, 'NET-9-9', '超纲多媒体协议', 'low', 'excluded');

  // Seed arbitrary 5th course KPs
  const osCh1 = uid();
  db.prepare(`INSERT INTO chapters (id, course_id, idx, title, content, updated_at) VALUES (?, ?, 1, '第1章 进程与线程', 'OS', ?)`).run(osCh1, osCourseId, now);
  insertKp(osCourseId, osCh1, 'OS-1-1', '进程调度算法', 'high', 'must_exam');
  insertKp(osCourseId, osCh1, 'OS-1-2', '死锁与银行家算法', 'high', 'must_exam');

  // Seed confirmed questions & links (including a cross-chapter co-occurrence between RIP and TCP)
  const insertQ = (stem: string, kpIds: string[]) => {
    const qid = uid();
    db.prepare(
      `INSERT INTO questions (id, course_id, chapter_id, type, difficulty, stem, answer, explanation, source, visibility, scope_status, created_at)
       VALUES (?, ?, ?, 'single_choice', 'medium', ?, 'A', '解析', 'local', 'course_public', 'must_exam', ?)`
    ).run(qid, netCourseId, ch4Part1Id, stem, now);
    for (const kid of kpIds) {
      db.prepare(
        `INSERT INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, created_at, updated_at)
         VALUES (?, ?, 0.95, 'exact', 'confirmed', ?, ?)`
      ).run(qid, kid, now, now);
    }
    return qid;
  };

  const qIp = insertQ('关于IP地址分类的说法正确的是？', [kpIpId]);
  const qMask = insertQ('子网掩码 255.255.255.192 可划分几个子网？', [kpMaskId]);
  const qCooccur = insertQ('比较 RIP 路由跳数与 TCP 滑动窗口的综合题', [kpRipId, kpTcpId]);
  const qPending = insertQ('关于 CIDR 聚合的一道待AI批改主观题', [kpCidrId]);

  // Seed historical data for Student A ONLY:
  // 1) Proficient mastery on IP地址 (user_kp_mastery)
  db.prepare(
    `INSERT INTO user_kp_mastery (user_id, kp_id, course_id, mastery_level, mastery_status, coverage_rate, accuracy_rate, distinct_questions_practiced, practiced_count, wrong_count, updated_at)
     VALUES (?, ?, ?, 92, 'proficient', 100, 95, 4, 5, 0, ?)`
  ).run(stuAUser.id, kpIpId, netCourseId, now);

  // 2) Skim record on 子网掩码 (NO formal attempts!)
  const skimRoundId = uid();
  db.prepare(
    `INSERT INTO skim_rounds (id, user_id, course_id, round_no, status, started_at, updated_at)
     VALUES (?, ?, ?, 1, 'active', ?, ?)`
  ).run(skimRoundId, stuAUser.id, netCourseId, now, now);
  db.prepare(
    `INSERT INTO skim_records (id, round_id, user_id, course_id, question_id, viewed, max_hint_level, answer_revealed, has_idea, is_important, view_count, thinking_seconds, last_viewed_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, 1, 0, 1, 0, 1, 12, ?, ?)`
  ).run(uid(), skimRoundId, stuAUser.id, netCourseId, qMask, now, now);

  // 3) Pending-grade attempt on CIDR (MUST NOT light CIDR or count as practiced!)
  db.prepare(
    `INSERT INTO question_attempts (id, user_id, course_id, question_id, source_mode, is_correct, score_ratio, earned_score, max_score, grading_status, attempted_at)
     VALUES (?, ?, ?, ?, 'drill', 0, 0, 0, 10, 'pending_grade', ?)`
  ).run(uid(), stuAUser.id, netCourseId, qPending, now);

  // 4) Active mistake on TCP滑动窗口 + graded wrong attempt
  db.prepare(
    `INSERT INTO question_attempts (id, user_id, course_id, question_id, source_mode, is_correct, score_ratio, earned_score, max_score, grading_status, attempted_at)
     VALUES (?, ?, ?, ?, 'drill', 0, 0, 0, 2, 'graded', ?)`
  ).run(uid(), stuAUser.id, netCourseId, qCooccur, now);
  db.prepare(
    `INSERT INTO mistake_records (id, user_id, course_id, question_id, first_wrong_at, last_wrong_at, last_attempt_at, wrong_count, status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 2, 'active', ?)`
  ).run(uid(), stuAUser.id, netCourseId, qCooccur, now, now, now, now);

  assert.ok(qIp);
});

after(() => {
  server?.close();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('Knowledge Constellation Graph & Auto-Lighting Suite', () => {
  test('1. Merges split chapter fragments, places unassigned KPs in 待归类知识点, excludes out-of-scope by default, and builds deterministic edges with 0 AI calls', async () => {
    const res = await apiReq('GET', `/api/kp-engine/course/${netCourseId}/graph`, { token: stuAToken });
    assert.equal(res.status, 200);
    const graph = res.json as unknown as KpGraphPayload;

    // Split fragments `第4章 4.1 ...` and `第4章 4.2 ...` MUST merge into 1 canonical 第4章 cluster
    const ch4Clusters = graph.clusters.filter((c) => c.clusterId === 'ch_num_4' || c.title.includes('第4章'));
    assert.equal(ch4Clusters.length, 1, 'Split chapter 4 fragments must merge into a single cluster');
    assert.equal(ch4Clusters[0].totalKps, 6, 'Merged Chapter 4 should contain all 6 KPs from 4.1 and 4.2');
    assert.equal(ch4Clusters[0].chapterIds.length, 2, 'Merged Chapter 4 should retain both underlying chapter IDs');

    // Unassigned KP MUST appear in `待归类知识点`
    const unassigned = graph.clusters.find((c) => c.clusterId === 'unassigned');
    assert.ok(unassigned, 'Unassigned cluster should exist');
    assert.equal(unassigned.totalKps, 1);
    assert.ok(graph.nodes.some((n) => n.id === kpUnassignedId));

    // Out-of-scope KP excluded by default, included when includeOutOfScope=1
    assert.ok(!graph.nodes.some((n) => n.id === kpOutOfScopeId), 'Out-of-scope KP should be excluded by default');
    const allRes = await apiReq('GET', `/api/kp-engine/course/${netCourseId}/graph?includeOutOfScope=1`, { token: stuAToken });
    const allGraph = allRes.json as unknown as KpGraphPayload;
    assert.ok(allGraph.nodes.some((n) => n.id === kpOutOfScopeId), 'Out-of-scope KP should appear when requested');

    // Deterministic prerequisite chain: IP地址 -> 子网掩码 -> 子网划分 -> CIDR
    const hasPrereqIpMask = graph.edges.some(
      (e) => e.sourceKpId === kpIpId && e.targetKpId === kpMaskId && e.relationType === 'prerequisite'
    );
    assert.ok(hasPrereqIpMask, 'Deterministic domain rule should create IP地址 -> 子网掩码 prerequisite edge');

    // Confusable edge: RIP <-> OSPF
    const hasConfusableRipOspf = graph.edges.some(
      (e) =>
        e.relationType === 'confusable' &&
        ((e.sourceKpId === kpRipId && e.targetKpId === kpOspfId) || (e.sourceKpId === kpOspfId && e.targetKpId === kpRipId))
    );
    assert.ok(hasConfusableRipOspf, 'Deterministic rule should create RIP <-> OSPF confusable edge');

    // Co-occurrence between RIP and TCP MUST be cross_chapter/related, NEVER prerequisite!
    const cooccurEdges = graph.edges.filter(
      (e) =>
        (e.sourceKpId === kpRipId && e.targetKpId === kpTcpId) ||
        (e.sourceKpId === kpTcpId && e.targetKpId === kpRipId)
    );
    assert.ok(cooccurEdges.length >= 1, 'Question co-occurrence should create a real cross-chapter edge');
    assert.ok(
      cooccurEdges.every((e) => e.relationType !== 'prerequisite'),
      'Co-occurrence must NEVER be inferred as a prerequisite edge'
    );

    // Zero AI usage logged when opening the graph!
    const aiRows = db.prepare(`SELECT COUNT(*) AS cnt FROM ai_usage_logs`).get() as { cnt: number };
    assert.equal(aiRows.cnt, 0, 'Opening the knowledge graph must trigger ZERO AI calls');
  });

  test('2. Authentic per-user auto-lighting: historical recovery, skim never inflates mastery, pending_grade ignored, monotonic preservation, single-KP read lighting', async () => {
    const resA = await apiReq('GET', `/api/kp-engine/course/${netCourseId}/graph`, { token: stuAToken });
    assert.equal(resA.status, 200);
    const graphA = resA.json as unknown as KpGraphPayload;

    const nodeIp = graphA.nodes.find((n) => n.id === kpIpId)!;
    const nodeMask = graphA.nodes.find((n) => n.id === kpMaskId)!;
    const nodeCidr = graphA.nodes.find((n) => n.id === kpCidrId)!;
    const nodeTcp = graphA.nodes.find((n) => n.id === kpTcpId)!;
    const nodeSubnet = graphA.nodes.find((n) => n.id === kpSubnetId)!;

    assert.equal(nodeIp.lightingStage, 'proficient', 'Historical proficient KP must auto-light as proficient');
    assert.equal(nodeMask.lightingStage, 'skimmed', 'Historical skim record must auto-light as skimmed');
    assert.equal(nodeMask.masteryLevel, 0, 'Skimming must NEVER inflate formal mastery level');
    assert.equal(nodeCidr.lightingStage, 'unlearned', 'pending_grade attempt must NEVER light a KP');
    assert.equal(nodeTcp.lightingStage, 'practiced', 'Graded formal attempt lights TCP as practiced');
    assert.equal(nodeTcp.isWeak, true, 'Active mistakes must flag TCP as weak');
    assert.equal(nodeSubnet.lightingStage, 'unlearned');

    // Three strictly independent metrics: learningCoverage > formalPracticeCoverage because 子网掩码 is skimmed-only!
    assert.ok(
      graphA.progress.learningCoverageRate > graphA.progress.formalPracticeCoverageRate,
      'Learning coverage must be strictly independent from formal practice coverage'
    );

    // Explicit single-KP guide_read on 子网划分 lights ONLY 子网划分, NOT OSPF or CIDR!
    const evSubnet = await apiReq('POST', `/api/kp-engine/kps/${kpSubnetId}/learning-event`, {
      token: stuAToken,
      body: { eventType: 'guide_read', sourceRefId: ch4Part1Id },
    });
    assert.equal(evSubnet.status, 201);

    // Re-reading guide on already-proficient IP地址 must NOT regress it to 'read'!
    const evIp = await apiReq('POST', `/api/kp-engine/kps/${kpIpId}/learning-event`, {
      token: stuAToken,
      body: { eventType: 'guide_read', sourceRefId: ch4Part1Id },
    });
    assert.equal(evIp.status, 201);

    const resA2 = await apiReq('GET', `/api/kp-engine/course/${netCourseId}/graph`, { token: stuAToken });
    const graphA2 = resA2.json as unknown as KpGraphPayload;
    assert.equal(graphA2.nodes.find((n) => n.id === kpSubnetId)!.lightingStage, 'read', 'Explicitly read KP lights as read');
    assert.equal(graphA2.nodes.find((n) => n.id === kpOspfId)!.lightingStage, 'unlearned', 'Other KPs in same chapter stay unlearned');
    assert.equal(graphA2.nodes.find((n) => n.id === kpIpId)!.lightingStage, 'proficient', 'Monotonic rule: proficient KP never regresses to read');

    // Review path should include unmastered must_exam KPs in prerequisite order (子网掩码 before 子网划分 before CIDR)
    const pathIds = graphA2.reviewPath.map((s) => s.kpId);
    const idxMask = pathIds.indexOf(kpMaskId);
    const idxSubnet = pathIds.indexOf(kpSubnetId);
    const idxCidr = pathIds.indexOf(kpCidrId);
    assert.ok(idxMask !== -1 && idxSubnet !== -1 && idxCidr !== -1, 'Review path should include unmastered must_exam chain');
    assert.ok(idxMask < idxSubnet && idxSubnet < idxCidr, 'Review path must respect prerequisite ordering');
  });

  test('3. Multi-user isolation & arbitrary non-hardcoded courses', async () => {
    // Student B has zero learning history on 网络及其计算
    const resB = await apiReq('GET', `/api/kp-engine/course/${netCourseId}/graph`, { token: stuBToken });
    assert.equal(resB.status, 200);
    const graphB = resB.json as unknown as KpGraphPayload;
    assert.equal(graphB.progress.litKps, 0, 'Student B must NOT see Student A lit nodes');
    assert.equal(graphB.progress.practicedKps, 0);

    // Preferences isolation
    await apiReq('PUT', `/api/kp-engine/course/${netCourseId}/graph/prefs`, {
      token: stuAToken,
      body: { graphMode: 'weak', preferredSubTab: 'constellation', collapsedClusters: ['ch_num_4'] },
    });
    const resB2 = await apiReq('GET', `/api/kp-engine/course/${netCourseId}/graph`, { token: stuBToken });
    const graphB2 = resB2.json as unknown as KpGraphPayload;
    assert.equal(graphB2.prefs.graphMode, 'all', 'User A graph prefs must not leak to User B');
    assert.deepEqual(graphB2.prefs.collapsedClusters, []);

    // Arbitrary new course (操作系统原理) works without any hardcoded 4-course assumptions
    const osRes = await apiReq('GET', `/api/kp-engine/course/${osCourseId}/graph`, { token: stuBToken });
    assert.equal(osRes.status, 200);
    const osGraph = osRes.json as unknown as KpGraphPayload;
    assert.equal(osGraph.nodes.length, 2);
    assert.equal(osGraph.clusters.length, 1);
    assert.ok(osGraph.edges.length >= 1, 'Arbitrary new course automatically gets textbook-order edges');
  });

  test('4. Admin-only relation CRUD & AI Agent get_knowledge_graph_context tool', async () => {
    // Student cannot create relations
    const forbidden = await apiReq('POST', `/api/kp-engine/course/${netCourseId}/relations`, {
      token: stuAToken,
      body: { sourceKpId: kpSubnetId, targetKpId: kpTcpId, relationType: 'related' },
    });
    assert.equal(forbidden.status, 403);

    // Admin creates, updates, and deletes a relation
    const created = await apiReq('POST', `/api/kp-engine/course/${netCourseId}/relations`, {
      token: adminToken,
      body: { sourceKpId: kpSubnetId, targetKpId: kpTcpId, relationType: 'cross_chapter', strength: 0.75, description: '手动教研标注' },
    });
    assert.equal(created.status, 201);
    const relId = String(created.json.id);

    const updated = await apiReq('PUT', `/api/kp-engine/relations/${relId}`, {
      token: adminToken,
      body: { relationType: 'related', strength: 0.85, reviewStatus: 'confirmed' },
    });
    assert.equal(updated.status, 200);

    // AI Agent context tool reflects Student A's exact lighting & relations
    const agentCtx = getKnowledgeGraphContextForAgent(stuAUser, netCourseId, kpSubnetId);
    assert.ok(agentCtx.selectedNode, 'Agent context should include selectedNode');
    assert.equal(agentCtx.selectedNode.lightingStage, 'read');
    assert.ok(
      agentCtx.selectedNode.relations?.prerequisites.some((p) => p.id === kpMaskId),
      'Agent context should surface prerequisites'
    );
    assert.ok(agentCtx.recommendedReviewPath.length > 0);

    const deleted = await apiReq('DELETE', `/api/kp-engine/relations/${relId}`, { token: adminToken });
    assert.equal(deleted.status, 200);

    // Admin custom cluster label persistence & non-admin 403 check
    const stuRename = await apiReq('PUT', `/api/kp-engine/course/${netCourseId}/graph/cluster-label`, {
      token: stuAToken,
      body: { clusterKey: `comm:${kpIpId}`, label: '学生越权改名' },
    });
    assert.equal(stuRename.status, 403);

    const adminRename = await apiReq('PUT', `/api/kp-engine/course/${netCourseId}/graph/cluster-label`, {
      token: adminToken,
      body: { clusterKey: `comm:${kpIpId}`, label: 'IP编址与子网核心群落' },
    });
    assert.equal(adminRename.status, 200);
    const graphAfterRename = (await apiReq('GET', `/api/kp-engine/course/${netCourseId}/graph`, { token: stuAToken }))
      .json as unknown as KpGraphPayload;
    assert.equal(graphAfterRename.customClusterLabels?.[`comm:${kpIpId}`], 'IP编址与子网核心群落');
    assert.ok(graphAfterRename.timelineBounds && graphAfterRename.timelineBounds.totalEvents > 0, 'Real timeline events should be tracked');
  });

  test('5. Louvain community detection, local-density-normalized KDE heatmap, and 50 / 200 / 500 / 1000-node organic layout benchmark', () => {
    // 5a. Verify local-density-normalized weakness KDE: dense mastered cluster must NOT out-heat sparse weak cluster!
    const mkNode = (id: string, commId: string, mastered: boolean, weak: boolean): KpGraphNode => ({
      id,
      courseId: 'kde_test',
      clusterId: commId,
      chapterId: commId,
      chapterTitle: commId,
      kpCode: id,
      name: id,
      aliases: [],
      importance: 'high',
      scopeStatus: 'must_exam',
      scopeSource: '考纲',
      allowedTypes: [],
      category: 'core',
      summary: '',
      formulas: '',
      textbookRef: '',
      linkedQuestionCount: 5,
      pastExamCount: 1,
      activeMistakeCount: weak ? 3 : 0,
      skimmedCount: 0,
      readCount: 0,
      memorizeCount: 0,
      lastPracticedAt: '',
      lastTouchedAt: '',
      nextReviewAt: '',
      lightingStage: mastered ? 'proficient' : 'practiced',
      isLit: true,
      isNewlyLit: false,
      needsReview: weak,
      isWeak: weak,
      isMustExam: true,
      isHighFreq: false,
      isOutOfScope: false,
      masteryLevel: mastered ? 95 : 20,
      masteryStatus: mastered ? 'proficient' : 'weak_focus',
      coverageRate: 100,
      accuracyRate: mastered ? 95 : 20,
      distinctQuestionsPracticed: mastered ? 4 : 1,
      rawAttempts: 4,
      wrongCount: weak ? 3 : 0,
      masteryExplanation: '',
      suggestedAction: '',
      importanceWeight: 0.75,
    });
    const fakeNodes = [
      ...Array.from({ length: 8 }, (_, i) => mkNode(`m_${i}`, 'c_mastered', true, false)),
      mkNode('w_0', 'c_weak', false, true),
      mkNode('w_1', 'c_weak', false, true),
    ];
    const fakeComms = [
      {
        communityId: 'c_mastered',
        index: 0,
        label: '熟练区',
        customLabel: null,
        isAutoLabel: true,
        colorIndex: 0,
        memberKpIds: fakeNodes.slice(0, 8).map((n) => n.id),
        totalKps: 8,
        litKps: 8,
        practicedKps: 8,
        masteredKps: 8,
        mustExamCount: 8,
        weakCount: 0,
        avgMastery: 95,
        topKeywords: [],
      },
      {
        communityId: 'c_weak',
        index: 1,
        label: '薄弱区',
        customLabel: null,
        isAutoLabel: true,
        colorIndex: 1,
        memberKpIds: ['w_0', 'w_1'],
        totalKps: 2,
        litKps: 2,
        practicedKps: 2,
        masteredKps: 0,
        mustExamCount: 2,
        weakCount: 2,
        avgMastery: 20,
        topKeywords: [],
      },
    ];
    const positionedFake = [
      ...fakeNodes.slice(0, 8).map((node, i) => ({
        node,
        community: fakeComms[0],
        x: -240 + (i % 4) * 14,
        y: (Math.floor(i / 4) - 0.5) * 14,
        radius: 14,
        isBridge: false,
      })),
      { node: fakeNodes[8], community: fakeComms[1], x: 240, y: -10, radius: 14, isBridge: false },
      { node: fakeNodes[9], community: fakeComms[1], x: 255, y: 10, radius: 14, isBridge: false },
    ];
    const field = computeGaussianDensityField(
      positionedFake,
      { minX: -300, maxX: 300, minY: -100, maxY: 100 },
      'weakness',
      { gridWidth: 120, gridHeight: 60 }
    );
    const sampleCell = (wx: number, wy: number) => {
      const gx = Math.min(field.gridWidth - 1, Math.max(0, Math.floor(((wx - field.worldMinX) / field.worldWidth) * field.gridWidth)));
      const gy = Math.min(field.gridHeight - 1, Math.max(0, Math.floor(((wy - field.worldMinY) / field.worldHeight) * field.gridHeight)));
      return field.values[gy * field.gridWidth + gx];
    };
    assert.ok(
      sampleCell(245, 0) > sampleCell(-220, 0) * 3,
      'Normalized weakness KDE must highlight sparse weak region far more than dense mastered region'
    );

    // 5b. Full pipeline (Louvain + Seeded ForceAtlas2 Organic Layout + Smooth Hulls) at 50 / 200 / 500 / 1000 nodes
    const sizes = [50, 200, 500, 1000];
    const timings: Record<number, { louvainMs: number; layoutMs: number; communities: number }> = {};

    for (const totalNodes of sizes) {
      const groupCount = Math.max(4, Math.min(12, Math.ceil(totalNodes / 35)));
      const nodes: KpGraphNode[] = Array.from({ length: totalNodes }, (_, idx) => {
        const gIdx = idx % groupCount;
        return {
          ...mkNode(`kp_${String(idx).padStart(4, '0')}`, `ch_num_${gIdx + 1}`, idx % 3 === 0, idx % 9 === 0),
          importanceWeight: idx % 5 === 0 ? 0.85 : 0.35,
        };
      });
      const edges: KpGraphEdge[] = [];
      for (let i = 0; i < totalNodes; i++) {
        // Intra-group strong edges + sparse cross-group bridges
        const nextSame = i + groupCount;
        if (nextSame < totalNodes) {
          edges.push({
            id: `e_in_${i}`,
            courseId: 'bench_course',
            sourceKpId: nodes[i].id,
            targetKpId: nodes[nextSame].id,
            relationType: 'related',
            strength: 0.78,
            sourceBasis: 'cooccurrence',
            confidence: 0.9,
            reviewStatus: 'confirmed',
            description: '',
            isCrossChapter: false,
            createdAt: '',
          });
        }
        if (i % 11 === 0 && i + 1 < totalNodes) {
          edges.push({
            id: `e_br_${i}`,
            courseId: 'bench_course',
            sourceKpId: nodes[i].id,
            targetKpId: nodes[i + 1].id,
            relationType: 'cross_chapter',
            strength: 0.45,
            sourceBasis: 'cooccurrence',
            confidence: 0.8,
            reviewStatus: 'confirmed',
            description: '',
            isCrossChapter: true,
            createdAt: '',
          });
        }
      }

      const t0 = performance.now();
      const commRes = detectKnowledgeCommunities(nodes, edges, { resolution: 1.05 });
      const t1 = performance.now();
      const layout1 = computeOrganicNetworkLayout(
        nodes,
        edges,
        commRes.communities,
        commRes.communityByNodeId,
        commRes.bridgeNodeIds,
        { courseId: 'bench_course' }
      );
      const t2 = performance.now();

      timings[totalNodes] = {
        louvainMs: Math.round((t1 - t0) * 100) / 100,
        layoutMs: Math.round((t2 - t1) * 100) / 100,
        communities: commRes.communities.length,
      };

      assert.equal(commRes.method, 'louvain');
      assert.equal(layout1.nodes.length, totalNodes);
      assert.ok(layout1.hulls.length === commRes.communities.length);
      for (const pn of layout1.nodes) {
        assert.ok(Number.isFinite(pn.x) && Number.isFinite(pn.y), 'Node coordinates must be finite');
      }

      // Spatial determinism check (0px drift between identical runs)
      const layout2 = computeOrganicNetworkLayout(
        nodes,
        edges,
        commRes.communities,
        commRes.communityByNodeId,
        commRes.bridgeNodeIds,
        { courseId: 'bench_course' }
      );
      for (let i = 0; i < Math.min(30, totalNodes); i++) {
        assert.equal(layout1.nodes[i].x, layout2.nodes[i].x, 'Organic layout X must be 100% deterministic');
        assert.equal(layout1.nodes[i].y, layout2.nodes[i].y, 'Organic layout Y must be 100% deterministic');
      }

      assert.ok(t2 - t0 < 800, `Louvain+Layout for ${totalNodes} nodes should complete under 800ms (got ${(t2 - t0).toFixed(2)}ms)`);
    }

    console.log('[VOSviewer/CiteSpace Louvain + Organic Layout Benchmark]', JSON.stringify(timings));
  });
});
