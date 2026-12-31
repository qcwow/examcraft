import type {
  AuthUser,
  KpGraphChapterCluster,
  KpGraphEdge,
  KpGraphMode,
  KpGraphNode,
  KpGraphPayload,
  KpGraphProgressSummary,
  KpGraphUserPrefs,
  KpLearningEventType,
  KpLightingStage,
  KpRelationReviewStatus,
  KpRelationType,
  KpReviewPathStep,
  KpTimelineMilestone,
} from '../../shared/contracts/index.ts';
import { db, nowIso, runInTransaction, safeJsonParse, uid, withDbRetry } from '../db.ts';
import { assertCourseAccess, getEffectiveExamDateForUser } from './coursePermissions.ts';
import { detectCourseProfile, type CourseProfileKey } from './courseProfiles.ts';
import { chatJSON } from './llm.ts';
import { getMasteryDetailFromRow } from './mastery.ts';
import { HttpError } from './permissions.ts';
import { computeDaysUntilShanghai, getShanghaiDate } from './time.ts';

const STAGE_RANK: Record<KpLightingStage, number> = {
  unlearned: 0,
  read: 1,
  skimmed: 2,
  practiced: 3,
  basic_mastery: 4,
  proficient: 5,
};

function promoteStage(current: KpLightingStage, candidate: KpLightingStage): KpLightingStage {
  return STAGE_RANK[candidate] > STAGE_RANK[current] ? candidate : current;
}

const CN_NUM_MAP: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15, 十六: 16, 十七: 17, 十八: 18, 十九: 19, 二十: 20,
};

function parseChapterNumberFromTitle(title: string): { num: number | null; baseTitle: string } {
  const clean = String(title || '').trim();
  if (!clean) return { num: null, baseTitle: '' };

  // Match "第3章 3.2 xxx", "第3章 数据链路层（上）", "Chapter 3.1 xxx", "第十二讲 xxx"
  const mCn = clean.match(/^第\s*(\d+|[一二三四五六七八九十]+)\s*[章讲单元篇]\s*(.*)$/i);
  if (mCn) {
    const rawNum = mCn[1];
    const num = /^\d+$/.test(rawNum) ? Number(rawNum) : CN_NUM_MAP[rawNum] ?? null;
    const rest = (mCn[2] || '')
      .replace(/^\d+(?:\.\d+)+\s*/, '')
      .replace(/[（(][上中下\d一二三]+[）)]$/g, '')
      .trim();
    const label = num !== null ? `第${num}章${rest ? ` ${rest}` : ''}` : clean;
    return { num, baseTitle: label };
  }

  const mEn = clean.match(/^(?:chapter|ch|unit|lesson)\.?\s*(\d+)\b\s*[:\-.\s]*(.*)$/i);
  if (mEn) {
    const num = Number(mEn[1]);
    const rest = (mEn[2] || '').replace(/^\d+(?:\.\d+)*\s*/, '').trim();
    return { num, baseTitle: `第${num}章${rest ? ` ${rest}` : ''}` };
  }

  const mLead = clean.match(/^(\d+)(?:\.\d+)+\s+(.*)$/);
  if (mLead) {
    const num = Number(mLead[1]);
    return { num, baseTitle: `第${num}章` };
  }

  return { num: null, baseTitle: clean };
}

function resolveClusterIdentity(
  chapterId: string | null,
  chapterTitle: string,
  chapterIdx: number
): { clusterId: string; title: string; order: number } {
  if (!chapterId && !chapterTitle) {
    return { clusterId: 'unassigned', title: '待归类知识点', order: 9999 };
  }
  const parsed = parseChapterNumberFromTitle(chapterTitle);
  if (parsed.num !== null) {
    return {
      clusterId: `ch-num-${parsed.num}`,
      title: parsed.baseTitle,
      order: parsed.num,
    };
  }
  if (chapterId) {
    return {
      clusterId: `ch-id-${chapterId}`,
      title: chapterTitle || `章节 ${chapterIdx + 1}`,
      order: Number.isFinite(chapterIdx) ? chapterIdx : 500,
    };
  }
  return { clusterId: 'unassigned', title: '待归类知识点', order: 9999 };
}

interface CanonicalRelationRule {
  fromPattern: RegExp;
  toPattern: RegExp;
  relationType: KpRelationType;
  strength: number;
  description: string;
}

const CANONICAL_RELATIONS_BY_PROFILE: Partial<Record<CourseProfileKey, CanonicalRelationRule[]>> = {
  network: [
    { fromPattern: /体系结构|协议三要素|概述/, toPattern: /物理层|时延|交换/, relationType: 'prerequisite', strength: 0.85, description: '理解网络分层体系结构是学习各层协议与性能指标的基础' },
    { fromPattern: /物理层|数据通信/, toPattern: /奈氏|香农/, relationType: 'prerequisite', strength: 0.9, description: '信道带宽与编码概念是理解奈氏准则与香农公式的前置知识' },
    { fromPattern: /奈氏/, toPattern: /香农/, relationType: 'confusable', strength: 0.85, description: '易混淆：奈氏准则针对理想无噪信道，香农公式针对高斯白噪声信道' },
    { fromPattern: /封装成帧|透明传输/, toPattern: /CRC|循环冗余|CSMA/, relationType: 'prerequisite', strength: 0.82, description: '数据链路层先成帧与透明传输，再进行帧差错检测与介质访问控制' },
    { fromPattern: /CSMA\/CD|MAC/, toPattern: /交换机|VLAN|冲突域/, relationType: 'prerequisite', strength: 0.85, description: '以太网碰撞域机制引出网桥/交换机隔离冲突域与 VLAN 隔离广播域' },
    { fromPattern: /^IP地址|IP编址|分类IP/, toPattern: /子网掩码/, relationType: 'prerequisite', strength: 0.94, description: '理解 IP 地址网络号与主机号结构是掌握子网掩码的前提' },
    { fromPattern: /子网掩码/, toPattern: /子网划分/, relationType: 'prerequisite', strength: 0.95, description: '子网掩码按位与运算是完成定长/变长子网划分的直接前置' },
    { fromPattern: /子网划分/, toPattern: /CIDR|路由聚合|超网/, relationType: 'prerequisite', strength: 0.95, description: '在子网划分基础上引入无分类域间路由 CIDR 与最长前缀聚合' },
    { fromPattern: /IP地址|子网划分|CIDR/, toPattern: /路由表|最长前缀匹配/, relationType: 'prerequisite', strength: 0.95, description: '掌握子网掩码与 CIDR 前缀是完成路由表最长前缀匹配转发的直接前置' },
    { fromPattern: /IP地址|子网划分/, toPattern: /IP数据报|分片/, relationType: 'related', strength: 0.78, description: '同属网络层 IP 编址与数据报转发核心考点' },
    { fromPattern: /路由表|最长前缀匹配/, toPattern: /RIP|OSPF|BGP|路由选择/, relationType: 'prerequisite', strength: 0.88, description: '路由表转发表项由 RIP/OSPF/BGP 等路由选择协议动态计算生成' },
    { fromPattern: /RIP/, toPattern: /OSPF/, relationType: 'confusable', strength: 0.86, description: '易混淆：RIP 基于距离向量（跳数≤15，UDP 520），OSPF 基于链路状态 Dijkstra（IP 协议号 89）' },
    { fromPattern: /ARP|NAT|ICMP/, toPattern: /IP地址|子网划分/, relationType: 'related', strength: 0.76, description: 'ARP 依赖 IP 映射 MAC，NAT 对私有 IP 地址进行地址端口转换' },
    { fromPattern: /运输层|UDP/, toPattern: /TCP首部|三次握手/, relationType: 'prerequisite', strength: 0.88, description: '对比无连接 UDP 与面向连接 TCP 的首部与端口复用机制' },
    { fromPattern: /TCP首部|三次握手/, toPattern: /滑动窗口|流量控制|可靠传输/, relationType: 'prerequisite', strength: 0.94, description: 'TCP 序号与确认号机制是滑动窗口可靠传输与流量控制的基础' },
    { fromPattern: /滑动窗口|流量控制/, toPattern: /拥塞控制|慢开始|cwnd/, relationType: 'prerequisite', strength: 0.95, description: '发送窗口由接收窗口 rwnd（流量控制）与拥塞窗口 cwnd（拥塞控制）共同决定' },
    { fromPattern: /运输层|UDP|TCP/, toPattern: /应用层|DNS|HTTP/, relationType: 'cross_chapter', strength: 0.82, description: '跨章关联：应用层各协议（HTTP/DNS/FTP/SMTP）分别依赖 TCP 或 UDP 端口承载' },
  ],
  uml: [
    { fromPattern: /面向对象|建模基础|4\+1/, toPattern: /用例图/, relationType: 'prerequisite', strength: 0.85, description: '理解面向对象与 UML 视图分类是开展需求用例建模的基础' },
    { fromPattern: /用例图/, toPattern: /类图|顺序图/, relationType: 'prerequisite', strength: 0.92, description: '用例图定义系统功能边界，驱动后续类图静态结构与顺序图动态交互建模' },
    { fromPattern: /类图/, toPattern: /对象图|顺序图/, relationType: 'prerequisite', strength: 0.88, description: '对象图是类图某一时刻的实例快照，顺序图消息调用对应类图中的操作' },
    { fromPattern: /顺序图/, toPattern: /通信图|协作图/, relationType: 'confusable', strength: 0.88, description: '易混淆：顺序图强调时间顺序，通信图强调对象拓扑结构，二者语义等价可互转' },
    { fromPattern: /状态图/, toPattern: /活动图/, relationType: 'confusable', strength: 0.86, description: '易混淆：状态图描述单个对象生命周期状态迁移，活动图描述业务工作流与并发动作' },
    { fromPattern: /类图/, toPattern: /组件图|部署图|包图/, relationType: 'cross_chapter', strength: 0.72, description: '跨章关联：逻辑类图最终组织为包并打包部署到物理构件与节点' },
  ],
  stl: [
    { fromPattern: /模板|特化|traits/, toPattern: /迭代器|容器/, relationType: 'prerequisite', strength: 0.94, description: 'C++ 模板特化与 traits 类型萃取是 STL 迭代器与泛型容器的实现基石' },
    { fromPattern: /迭代器/, toPattern: /容器|算法/, relationType: 'prerequisite', strength: 0.95, description: '迭代器是连接 STL 容器与泛型算法的桥梁，决定算法可操作的容器类型' },
    { fromPattern: /函数对象|仿函数|适配器/, toPattern: /算法|非变异/, relationType: 'prerequisite', strength: 0.88, description: '函数对象与适配器作为谓词/回调注入泛型算法以定制行为' },
    { fromPattern: /容器/, toPattern: /算法|非变异/, relationType: 'related', strength: 0.85, description: '不同容器的迭代器类别与失效规则直接影响泛型算法调用结果' },
    { fromPattern: /流|iostream/, toPattern: /字符串|string/, relationType: 'related', strength: 0.72, description: '字符串流与标准 IO 流共用 C++ 流状态与格式化体系' },
  ],
};

/**
 * Deterministically build and store baseline verified KP relations for a course (ZERO AI calls!).
 * Safe & idempotent: uses INSERT OR IGNORE so manual/admin edits are never overwritten.
 */
export function ensureDeterministicCourseRelations(courseId: string, forceRefresh = false): number {
  const existingCount = Number(
    (db.prepare('SELECT COUNT(*) AS c FROM kp_relations WHERE course_id = ?').get(courseId) as { c: number }).c
  );
  if (existingCount > 0 && !forceRefresh) return existingCount;

  const course = db.prepare('SELECT name FROM courses WHERE id = ?').get(courseId) as { name?: string } | undefined;
  const profileKey = detectCourseProfile(String(course?.name || ''));

  const kps = db
    .prepare(`
      SELECT kp.id, kp.chapter_id, kp.kp_code, kp.name, kp.aliases_json, COALESCE(c.idx, 999) AS ch_idx, COALESCE(c.title, '') AS ch_title
      FROM knowledge_points kp
      LEFT JOIN chapters c ON kp.chapter_id = c.id
      WHERE kp.course_id = ?
      ORDER BY COALESCE(c.idx, 999) ASC, kp.kp_code ASC, kp.created_at ASC
    `)
    .all(courseId) as Array<{
      id: string;
      chapter_id: string | null;
      kp_code: string;
      name: string;
      aliases_json: string;
      ch_idx: number;
      ch_title: string;
    }>;

  if (kps.length < 2) return existingCount;

  const clusterByKp = new Map<string, string>();
  const kpSearchText = new Map<string, string>();
  for (const kp of kps) {
    const cl = resolveClusterIdentity(kp.chapter_id, kp.ch_title, kp.ch_idx);
    clusterByKp.set(kp.id, cl.clusterId);
    const aliases = safeJsonParse<string[]>(kp.aliases_json || '[]', []);
    kpSearchText.set(kp.id, `${kp.name} ${aliases.join(' ')}`);
  }

  const now = nowIso();
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO kp_relations (
      id, course_id, source_kp_id, target_kp_id, relation_type, strength,
      source_basis, confidence, review_status, description, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?)
  `);

  let inserted = 0;

  runInTransaction(() => {
    // 1. Canonical curated prerequisite / confusable / cross-chapter rules matched against real KPs
    const rules = CANONICAL_RELATIONS_BY_PROFILE[profileKey] || [];
    for (const rule of rules) {
      const fromMatches = kps.filter((k) => rule.fromPattern.test(kpSearchText.get(k.id) || ''));
      const toMatches = kps.filter((k) => rule.toPattern.test(kpSearchText.get(k.id) || ''));
      for (const f of fromMatches.slice(0, 2)) {
        for (const t of toMatches.slice(0, 2)) {
          if (f.id === t.id) continue;
          const r = insertStmt.run(
            uid(),
            courseId,
            f.id,
            t.id,
            rule.relationType,
            rule.strength,
            'taxonomy',
            0.92,
            rule.description,
            now,
            now
          );
          if (Number(r.changes || 0) > 0) inserted += 1;
        }
      }
    }

    // 2. Intra-cluster sequential textbook structure links (strictly 'related', NOT fake 'prerequisite')
    const byCluster = new Map<string, typeof kps>();
    for (const kp of kps) {
      const cid = clusterByKp.get(kp.id) || 'unassigned';
      if (cid === 'unassigned') continue;
      const arr = byCluster.get(cid) || [];
      arr.push(kp);
      byCluster.set(cid, arr);
    }
    for (const [, list] of byCluster.entries()) {
      for (let i = 0; i < list.length - 1; i++) {
        const a = list[i];
        const b = list[i + 1];
        // Skip if a stronger prerequisite/confusable edge already exists between a and b
        const dup = db
          .prepare(
            `SELECT 1 FROM kp_relations WHERE course_id = ? AND ((source_kp_id = ? AND target_kp_id = ?) OR (source_kp_id = ? AND target_kp_id = ?)) LIMIT 1`
          )
          .get(courseId, a.id, b.id, b.id, a.id);
        if (dup) continue;
        const r = insertStmt.run(
          uid(),
          courseId,
          a.id,
          b.id,
          'related',
          0.55,
          'textbook_order',
          0.75,
          '同章节相邻核心知识点',
          now,
          now
        );
        if (Number(r.changes || 0) > 0) inserted += 1;
      }
    }

    // 3. Confirmed question co-occurrence links with VOSviewer Association Strength normalization!
    // (Strictly 'related' or 'cross_chapter', NEVER 'prerequisite'!)
    const kpWeightRows = db
      .prepare(`
        SELECT qkp.kp_id,
               SUM(
                 CASE WHEN q.source = 'extracted_past_exam' THEN 1.5 ELSE 1.0 END *
                 CASE WHEN q.type IN ('calculation', 'modeling', 'material_analysis', 'analysis', 'programming', 'proof') THEN 1.35 ELSE 1.0 END
               ) AS w
        FROM question_knowledge_points qkp
        JOIN questions q ON q.id = qkp.question_id
        WHERE q.course_id = ? AND qkp.status = 'confirmed'
        GROUP BY qkp.kp_id
      `)
      .all(courseId) as Array<{ kp_id: string; w: number }>;
    const kpWeightMap = new Map<string, number>();
    let totalCoWeight = 0;
    for (const r of kpWeightRows) {
      const w = Math.max(1, Number(r.w || 1));
      kpWeightMap.set(r.kp_id, w);
      totalCoWeight += w;
    }

    const coRows = db
      .prepare(`
        SELECT a.kp_id AS kp_a, b.kp_id AS kp_b,
               COUNT(*) AS co_cnt,
               SUM(
                 CASE WHEN q.source = 'extracted_past_exam' THEN 1.5 ELSE 1.0 END *
                 CASE WHEN q.type IN ('calculation', 'modeling', 'material_analysis', 'analysis', 'programming', 'proof') THEN 1.35 ELSE 1.0 END
               ) AS weighted_co
        FROM question_knowledge_points a
        JOIN question_knowledge_points b ON a.question_id = b.question_id AND a.kp_id < b.kp_id
        JOIN questions q ON q.id = a.question_id
        WHERE q.course_id = ? AND a.status = 'confirmed' AND b.status = 'confirmed'
        GROUP BY a.kp_id, b.kp_id
        HAVING co_cnt >= 1
        ORDER BY weighted_co DESC
        LIMIT 120
      `)
      .all(courseId) as Array<{ kp_a: string; kp_b: string; co_cnt: number; weighted_co: number }>;

    for (const row of coRows) {
      if (!clusterByKp.has(row.kp_a) || !clusterByKp.has(row.kp_b)) continue;
      const isCross = clusterByKp.get(row.kp_a) !== clusterByKp.get(row.kp_b);
      const relType: KpRelationType = isCross ? 'cross_chapter' : 'related';
      // VOSviewer Association Strength: AS_ij = (c_ij * W_total) / (w_i * w_j), normalized gently into [0.42, 0.94]
      const wa = kpWeightMap.get(row.kp_a) || 1;
      const wb = kpWeightMap.get(row.kp_b) || 1;
      const assocRaw = (Number(row.weighted_co || row.co_cnt) * Math.max(1, totalCoWeight * 0.25)) / (wa * wb);
      const strength = Math.min(0.94, Math.max(0.42, 0.44 + Math.tanh(assocRaw * 0.42) * 0.5));
      const conf = Math.min(0.92, 0.62 + row.co_cnt * 0.06);
      const r = insertStmt.run(
        uid(),
        courseId,
        row.kp_a,
        row.kp_b,
        relType,
        Math.round(strength * 100) / 100,
        'cooccurrence',
        Math.round(conf * 100) / 100,
        `在 ${row.co_cnt} 道已确认考题中联合考查（Association Strength 归一化关联）`,
        now,
        now
      );
      if (Number(r.changes || 0) > 0) inserted += 1;
    }

    // 4. Verified domain-term & formula overlap (deterministic Jaccard on name+aliases+formulas; strictly capped!)
    const STOP_TERMS = new Set([
      '基本', '概念', '原理', '方法', '应用', '概述', '分析', '设计', '系统', '问题',
      '计算', '核心', '重点', '主要', '特点', '作用', '过程', '结构', '类型', '关系',
      '知识', '考点', '章节', '内容', '综合', '基础', '实现', '机制', '模型', '标准',
    ]);
    const extractDomainTokens = (text: string): Set<string> => {
      const tokens = new Set<string>();
      const cleaned = text.toLowerCase();
      // English technical acronyms / terms (length >= 2)
      const eng = cleaned.match(/[a-z][a-z0-9_/-]{1,18}/g) || [];
      for (const w of eng) {
        if (!['the', 'and', 'for', 'with', 'from', 'into'].includes(w)) tokens.add(w);
      }
      // Meaningful 2-4 char CJK terms split by punctuation/spaces
      const cjkSegs = cleaned.match(/[\u4e00-\u9fa5]{2,8}/g) || [];
      for (const seg of cjkSegs) {
        if (seg.length <= 4 && !STOP_TERMS.has(seg)) {
          tokens.add(seg);
        } else {
          for (let i = 0; i <= seg.length - 2; i++) {
            const bg = seg.slice(i, i + 2);
            if (!STOP_TERMS.has(bg)) tokens.add(bg);
          }
        }
      }
      return tokens;
    };

    const tokenByKp = new Map<string, Set<string>>();
    for (const kp of kps) {
      tokenByKp.set(kp.id, extractDomainTokens(kpSearchText.get(kp.id) || kp.name));
    }
    const perNodeSemanticCount = new Map<string, number>();
    const semanticCandidates: Array<{ a: string; b: string; jaccard: number; shared: string[] }> = [];
    for (let i = 0; i < kps.length; i++) {
      const ta = tokenByKp.get(kps[i].id)!;
      if (ta.size < 2) continue;
      for (let j = i + 1; j < kps.length; j++) {
        const tb = tokenByKp.get(kps[j].id)!;
        if (tb.size < 2) continue;
        const shared: string[] = [];
        for (const t of ta) {
          if (tb.has(t)) shared.push(t);
        }
        if (shared.length < 2) continue;
        const union = ta.size + tb.size - shared.length;
        const jaccard = union > 0 ? shared.length / union : 0;
        if (jaccard >= 0.24) {
          semanticCandidates.push({ a: kps[i].id, b: kps[j].id, jaccard, shared });
        }
      }
    }
    semanticCandidates.sort((x, y) => y.jaccard - x.jaccard);
    for (const cand of semanticCandidates.slice(0, 80)) {
      if ((perNodeSemanticCount.get(cand.a) || 0) >= 2 || (perNodeSemanticCount.get(cand.b) || 0) >= 2) continue;
      const dup = db
        .prepare(
          `SELECT 1 FROM kp_relations WHERE course_id = ? AND ((source_kp_id = ? AND target_kp_id = ?) OR (source_kp_id = ? AND target_kp_id = ?)) LIMIT 1`
        )
        .get(courseId, cand.a, cand.b, cand.b, cand.a);
      if (dup) continue;
      const isCross = clusterByKp.get(cand.a) !== clusterByKp.get(cand.b);
      const relType: KpRelationType = isCross ? 'cross_chapter' : 'related';
      const strength = Math.min(0.82, Math.max(0.42, 0.38 + cand.jaccard * 0.72));
      const r = insertStmt.run(
        uid(),
        courseId,
        cand.a,
        cand.b,
        relType,
        Math.round(strength * 100) / 100,
        'semantic_overlap',
        Math.round(Math.min(0.85, 0.55 + cand.jaccard * 0.5) * 100) / 100,
        `共享核心术语：${cand.shared.slice(0, 3).join('、')}`,
        now,
        now
      );
      if (Number(r.changes || 0) > 0) {
        inserted += 1;
        perNodeSemanticCount.set(cand.a, (perNodeSemanticCount.get(cand.a) || 0) + 1);
        perNodeSemanticCount.set(cand.b, (perNodeSemanticCount.get(cand.b) || 0) + 1);
      }
    }
  });

  return existingCount + inserted;
}

export function getUserKpGraphPrefs(userId: string, courseId: string): KpGraphUserPrefs {
  const row = db
    .prepare('SELECT * FROM user_kp_graph_prefs WHERE user_id = ? AND course_id = ?')
    .get(userId, courseId) as Record<string, unknown> | undefined;

  if (!row) {
    return {
      preferredSubTab: 'constellation',
      graphMode: 'all',
      viewport: null,
      collapsedClusters: [],
      nodePositions: {},
      lastSeenLitIds: [],
    };
  }

  const rawViewport = safeJsonParse<Record<string, unknown>>(String(row.viewport_json || '{}'), {});
  const viewport =
    typeof rawViewport.x === 'number' && typeof rawViewport.y === 'number' && typeof rawViewport.scale === 'number'
      ? { x: rawViewport.x, y: rawViewport.y, scale: rawViewport.scale }
      : null;

  const sub = String(row.preferred_subtab || 'constellation');
  const preferredSubTab = (
    ['constellation', 'matrix', 'links', 'scope', 'health'].includes(sub) ? sub : 'constellation'
  ) as KpGraphUserPrefs['preferredSubTab'];

  const gm = String(row.graph_mode || 'all');
  const graphMode = (['all', 'must_exam', 'weak', 'path'].includes(gm) ? gm : 'all') as KpGraphMode;

  return {
    preferredSubTab,
    graphMode,
    viewport,
    collapsedClusters: safeJsonParse<string[]>(String(row.collapsed_chapters_json || '[]'), []),
    nodePositions: safeJsonParse<Record<string, { x: number; y: number }>>(String(row.node_positions_json || '{}'), {}),
    lastSeenLitIds: safeJsonParse<string[]>(String(row.last_seen_lit_json || '[]'), []),
  };
}

export function saveUserKpGraphPrefs(
  userId: string,
  courseId: string,
  patch: Partial<KpGraphUserPrefs>
): KpGraphUserPrefs {
  const cur = getUserKpGraphPrefs(userId, courseId);
  const next: KpGraphUserPrefs = {
    preferredSubTab: patch.preferredSubTab ?? cur.preferredSubTab,
    graphMode: patch.graphMode ?? cur.graphMode,
    viewport: patch.viewport !== undefined ? patch.viewport : cur.viewport,
    collapsedClusters: patch.collapsedClusters ?? cur.collapsedClusters,
    nodePositions: patch.nodePositions ?? cur.nodePositions,
    lastSeenLitIds: patch.lastSeenLitIds ?? cur.lastSeenLitIds,
  };
  const now = nowIso();
  withDbRetry(() => {
    db.prepare(`
      INSERT INTO user_kp_graph_prefs (
        user_id, course_id, preferred_subtab, graph_mode, viewport_json,
        collapsed_chapters_json, node_positions_json, last_seen_lit_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, course_id) DO UPDATE SET
        preferred_subtab = excluded.preferred_subtab,
        graph_mode = excluded.graph_mode,
        viewport_json = excluded.viewport_json,
        collapsed_chapters_json = excluded.collapsed_chapters_json,
        node_positions_json = excluded.node_positions_json,
        last_seen_lit_json = excluded.last_seen_lit_json,
        updated_at = excluded.updated_at
    `).run(
      userId,
      courseId,
      next.preferredSubTab,
      next.graphMode,
      JSON.stringify(next.viewport || {}),
      JSON.stringify(next.collapsedClusters),
      JSON.stringify(next.nodePositions),
      JSON.stringify(next.lastSeenLitIds),
      now
    );
  });
  return next;
}

/**
 * Record an explicit per-user KP learning event (e.g., reading a specific KP guide or completing memorization).
 * NEVER inflates mastery_level or creates fake exam attempts!
 */
export function recordKpLearningEventForUser(
  user: AuthUser,
  kpId: string,
  eventType: KpLearningEventType,
  sourceRefId = ''
): { ok: true; kpId: string; courseId: string; eventType: KpLearningEventType } {
  const kp = db
    .prepare('SELECT id, course_id FROM knowledge_points WHERE id = ?')
    .get(kpId) as { id: string; course_id: string } | undefined;
  if (!kp) {
    throw new HttpError(404, '知识点不存在', 'NOT_FOUND');
  }
  assertCourseAccess(user, kp.course_id);

  const now = nowIso();
  const shanghaiDate = getShanghaiDate(now);

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO user_kp_learning_events (id, user_id, course_id, kp_id, event_type, source_ref_id, shanghai_date, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(uid(), user.id, kp.course_id, kp.id, eventType, sourceRefId, shanghaiDate, now);

    // If user explicitly read guide / memorized and has no mastery record yet, keep mastery_level = 0 and set learned_unpracticed (never regress higher mastery!)
    if (eventType === 'guide_read' || eventType === 'memorize_review') {
      db.prepare(`
        INSERT INTO user_kp_mastery (user_id, kp_id, course_id, mastery_level, mastery_status, updated_at)
        VALUES (?, ?, ?, 0, 'learned_unpracticed', ?)
        ON CONFLICT(user_id, kp_id) DO UPDATE SET
          mastery_status = CASE WHEN user_kp_mastery.mastery_status = 'unlearned' THEN 'learned_unpracticed' ELSE user_kp_mastery.mastery_status END,
          updated_at = excluded.updated_at
      `).run(user.id, kp.id, kp.course_id, now);
    }
  });

  return { ok: true, kpId: kp.id, courseId: kp.course_id, eventType };
}

function buildRecommendedReviewPath(
  nodes: KpGraphNode[],
  edges: KpGraphEdge[],
  daysLeft: number | null
): KpReviewPathStep[] {
  // Focus on in-scope nodes that are not yet proficient (or need review)
  const candidates = nodes.filter(
    (n) => !n.isOutOfScope && (n.lightingStage !== 'proficient' || n.needsReview || n.isWeak)
  );
  if (candidates.length === 0) return [];

  const candById = new Map(candidates.map((n) => [n.id, n]));
  const prereqOf = new Map<string, string[]>();
  for (const e of edges) {
    if (e.reviewStatus !== 'confirmed') continue;
    if (e.relationType === 'prerequisite' && candById.has(e.sourceKpId) && candById.has(e.targetKpId)) {
      const arr = prereqOf.get(e.targetKpId) || [];
      arr.push(e.sourceKpId);
      prereqOf.set(e.targetKpId, arr);
    }
  }

  const urgent = daysLeft !== null && daysLeft <= 7;
  const priorityScore = (n: KpGraphNode): number => {
    let s = 0;
    if (n.isMustExam) s += urgent ? 120 : 90;
    else if (n.isHighFreq) s += 55;
    if (n.isWeak) s += 50;
    if (n.needsReview) s += 45;
    if (!n.isLit) s += 30;
    else if (n.lightingStage === 'read' || n.lightingStage === 'skimmed') s += 25;
    s += Math.max(0, 100 - n.masteryLevel) * 0.4;
    s += Math.min(20, n.activeMistakeCount * 8);
    return s;
  };

  // Pick top 10 highest-priority targets + pull in their unmastered prerequisites first (topological sort!)
  const topTargets = [...candidates].sort((a, b) => priorityScore(b) - priorityScore(a)).slice(0, 10);
  const selectedIds = new Set<string>(topTargets.map((t) => t.id));
  for (const t of topTargets) {
    for (const preId of prereqOf.get(t.id) || []) {
      const preNode = candById.get(preId);
      if (preNode && preNode.masteryLevel < 75) {
        selectedIds.add(preId);
      }
    }
  }

  // Kahn's topological ordering with priority tie-breaker
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const id of selectedIds) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }
  for (const id of selectedIds) {
    for (const preId of prereqOf.get(id) || []) {
      if (selectedIds.has(preId)) {
        adj.get(preId)!.push(id);
        inDegree.set(id, (inDegree.get(id) || 0) + 1);
      }
    }
  }

  const ordered: KpGraphNode[] = [];
  const visited = new Set<string>();
  while (ordered.length < selectedIds.size && ordered.length < 12) {
    const ready = Array.from(selectedIds)
      .filter((id) => !visited.has(id) && (inDegree.get(id) || 0) === 0)
      .map((id) => candById.get(id)!)
      .sort((a, b) => priorityScore(b) - priorityScore(a));

    const pick =
      ready[0] ||
      Array.from(selectedIds)
        .filter((id) => !visited.has(id))
        .map((id) => candById.get(id)!)
        .sort((a, b) => priorityScore(b) - priorityScore(a))[0];

    if (!pick) break;
    visited.add(pick.id);
    ordered.push(pick);
    for (const nxt of adj.get(pick.id) || []) {
      inDegree.set(nxt, Math.max(0, (inDegree.get(nxt) || 0) - 1));
    }
  }

  return ordered.map((n, idx) => {
    let reason = '考纲重点巩固';
    let suggestedMode: KpReviewPathStep['suggestedMode'] = 'drill';
    if (n.activeMistakeCount > 0 || n.isWeak) {
      reason = `薄弱考点（${n.activeMistakeCount} 道活跃错题，掌握度 ${n.masteryLevel}%）`;
      suggestedMode = n.activeMistakeCount > 0 ? 'mistakes' : 'drill';
    } else if (n.needsReview) {
      reason = '已到间隔复测时间，巩固防遗忘';
      suggestedMode = 'drill';
    } else if (!n.isLit) {
      reason = n.isMustExam ? '必考点尚未学习，建议先精讲或看刷入门' : '尚未接触，快速建立框架';
      suggestedMode = n.chapterId ? 'guide' : 'skim';
    } else if (n.lightingStage === 'read' || n.lightingStage === 'skimmed') {
      reason = '已看讲义/看刷但未正式做题检验';
      suggestedMode = 'drill';
    } else {
      reason = `继续提升熟练度（当前 ${n.masteryLevel}%）`;
      suggestedMode = 'drill';
    }
    return {
      step: idx + 1,
      kpId: n.id,
      kpName: n.name,
      clusterId: n.clusterId,
      chapterTitle: n.chapterTitle,
      lightingStage: n.lightingStage,
      masteryLevel: n.masteryLevel,
      isMustExam: n.isMustExam,
      reason,
      suggestedMode,
    };
  });
}

/**
 * Full Knowledge Constellation payload for a course (strictly per-user lighting & mastery, ZERO AI calls!).
 */
export function buildKnowledgeGraphForUser(
  user: AuthUser,
  courseId: string,
  options?: { includeOutOfScope?: boolean }
): KpGraphPayload {
  assertCourseAccess(user, courseId);
  const userId = user.id;
  const includeOutOfScope = Boolean(options?.includeOutOfScope);

  const courseRow = db.prepare('SELECT id, name, exam_date FROM courses WHERE id = ?').get(courseId) as
    | { id: string; name: string; exam_date?: string }
    | undefined;
  if (!courseRow) {
    throw new HttpError(404, '课程不存在', 'NOT_FOUND');
  }

  // Ensure deterministic relations exist (0 AI tokens!)
  ensureDeterministicCourseRelations(courseId, false);

  const examDate = getEffectiveExamDateForUser(userId, courseId) || String(courseRow.exam_date || '');
  const daysLeft = computeDaysUntilShanghai(examDate);
  const todayShanghai = getShanghaiDate();
  const now = nowIso();

  // 1. Load all KPs with per-user mastery, question counts, and active mistakes
  const rows = db
    .prepare(`
      SELECT kp.id, kp.course_id, kp.chapter_id, kp.kp_code, kp.name, kp.aliases_json, kp.importance,
             kp.scope_status, kp.scope_source, kp.allowed_types_json, kp.category, kp.summary, kp.formulas, kp.textbook_ref,
             c.title AS chapter_title, COALESCE(c.idx, 999) AS chapter_idx, COALESCE(c.scope_status, 'normal') AS chapter_scope_status,
             ukm.kp_id AS ukm_kp_id, ukm.user_id,
             COALESCE(ukm.mastery_level, 0) AS mastery_level,
             COALESCE(ukm.mastery_status, 'unlearned') AS mastery_status,
             COALESCE(ukm.mastery_detail_json, '{}') AS mastery_detail_json,
             COALESCE(ukm.coverage_rate, 0) AS coverage_rate,
             COALESCE(ukm.accuracy_rate, 0) AS accuracy_rate,
             COALESCE(ukm.practiced_count, 0) AS practiced_count,
             COALESCE(ukm.wrong_count, 0) AS wrong_count,
             COALESCE(ukm.consecutive_correct, 0) AS consecutive_correct,
             COALESCE(ukm.distinct_questions_practiced, 0) AS distinct_questions_practiced,
             COALESCE(ukm.total_effective_attempts, 0) AS total_effective_attempts,
             COALESCE(ukm.last_practiced_at, '') AS last_practiced_at,
             COALESCE(ukm.next_review_at, '') AS next_review_at,
             COUNT(DISTINCT CASE WHEN qkp.status = 'confirmed' AND q.scope_status != 'out_of_scope' AND COALESCE(q.quality_status, 'unverified') != 'disabled' THEN qkp.question_id END) AS linked_question_count,
             COUNT(DISTINCT CASE WHEN qkp.status = 'confirmed' AND q.source = 'extracted_past_exam' AND COALESCE(q.quality_status, 'unverified') != 'disabled' THEN qkp.question_id END) AS past_exam_count,
             (SELECT COUNT(*) FROM mistake_records mr
              JOIN question_knowledge_points mqkp ON mr.question_id = mqkp.question_id
              WHERE mqkp.kp_id = kp.id AND mqkp.status = 'confirmed' AND mr.user_id = ? AND mr.status != 'graduated') AS active_mistake_count,
             (SELECT COUNT(*) FROM mistake_records mr
              JOIN question_knowledge_points mqkp ON mr.question_id = mqkp.question_id
              WHERE mqkp.kp_id = kp.id AND mqkp.status = 'confirmed' AND mr.user_id = ? AND mr.status != 'graduated'
                AND mr.next_retest_at IS NOT NULL AND mr.next_retest_at <= ?) AS due_mistake_count
      FROM knowledge_points kp
      LEFT JOIN user_kp_mastery ukm ON kp.id = ukm.kp_id AND ukm.user_id = ?
      LEFT JOIN chapters c ON kp.chapter_id = c.id
      LEFT JOIN question_knowledge_points qkp ON kp.id = qkp.kp_id
      LEFT JOIN questions q ON qkp.question_id = q.id
      WHERE kp.course_id = ?
      GROUP BY kp.id
      ORDER BY COALESCE(c.idx, 999) ASC, CASE kp.scope_status WHEN 'must_exam' THEN 1 WHEN 'high_freq' THEN 2 ELSE 3 END, kp.kp_code ASC
    `)
    .all(userId, userId, now, userId, courseId) as Array<Record<string, unknown>>;

  // 2. Load per-user skim counts per KP (from skim_records joined with confirmed question_knowledge_points!)
  const skimByKp = new Map<string, { count: number; firstAt: string; lastAt: string }>();
  const skimRows = db
    .prepare(`
      SELECT qkp.kp_id, COUNT(DISTINCT sr.question_id) AS cnt,
             MIN(sr.last_viewed_at) AS first_at, MAX(sr.last_viewed_at) AS last_at
      FROM skim_records sr
      JOIN question_knowledge_points qkp ON sr.question_id = qkp.question_id
      WHERE sr.user_id = ? AND sr.course_id = ? AND sr.viewed = 1 AND qkp.status = 'confirmed'
      GROUP BY qkp.kp_id
    `)
    .all(userId, courseId) as Array<{ kp_id: string; cnt: number; first_at: string; last_at: string }>;
  for (const r of skimRows) {
    skimByKp.set(r.kp_id, { count: Number(r.cnt || 0), firstAt: r.first_at || '', lastAt: r.last_at || '' });
  }

  // 3. Load per-user explicit KP learning events (guide_read, memorize_review, etc.)
  const eventByKp = new Map<string, { readCount: number; memorizeCount: number; firstAt: string; lastAt: string }>();
  const eventRows = db
    .prepare(`
      SELECT kp_id,
             SUM(CASE WHEN event_type = 'guide_read' THEN 1 ELSE 0 END) AS read_cnt,
             SUM(CASE WHEN event_type = 'memorize_review' THEN 1 ELSE 0 END) AS mem_cnt,
             MIN(created_at) AS first_at,
             MAX(created_at) AS last_at
      FROM user_kp_learning_events
      WHERE user_id = ? AND course_id = ?
      GROUP BY kp_id
    `)
    .all(userId, courseId) as Array<{ kp_id: string; read_cnt: number; mem_cnt: number; first_at: string; last_at: string }>;
  for (const r of eventRows) {
    eventByKp.set(r.kp_id, {
      readCount: Number(r.read_cnt || 0),
      memorizeCount: Number(r.mem_cnt || 0),
      firstAt: r.first_at || '',
      lastAt: r.last_at || '',
    });
  }

  // 4. Historical graded attempts per KP (ONLY graded / manual_graded — NEVER pending_grade!)
  const attemptByKp = new Map<string, { gradedCount: number; firstAt: string; lastAt: string }>();
  const attRows = db
    .prepare(`
      SELECT qkp.kp_id, COUNT(DISTINCT qa.question_id) AS graded_cnt,
             MIN(qa.attempted_at) AS first_at, MAX(qa.attempted_at) AS last_at
      FROM question_attempts qa
      JOIN question_knowledge_points qkp ON qa.question_id = qkp.question_id
      WHERE qa.user_id = ? AND qa.course_id = ?
        AND qa.grading_status IN ('graded', 'manual_graded')
        AND qa.is_correct IS NOT NULL
        AND qkp.status = 'confirmed'
      GROUP BY qkp.kp_id
    `)
    .all(userId, courseId) as Array<{ kp_id: string; graded_cnt: number; first_at: string; last_at: string }>;
  for (const r of attRows) {
    attemptByKp.set(r.kp_id, {
      gradedCount: Number(r.graded_cnt || 0),
      firstAt: r.first_at || '',
      lastAt: r.last_at || '',
    });
  }

  // 5. Historical reviewed flashcards linked to KPs (per-user memorize review recovery!)
  const flashcardByKp = new Map<string, { count: number; lastAt: string }>();
  const fcRows = db
    .prepare(`
      SELECT kp_id, COUNT(*) AS cnt, MAX(last_reviewed_at) AS last_at
      FROM flashcards
      WHERE user_id = ? AND course_id = ? AND kp_id IS NOT NULL
        AND (repetitions > 0 OR last_reviewed_at IS NOT NULL)
      GROUP BY kp_id
    `)
    .all(userId, courseId) as Array<{ kp_id: string; cnt: number; last_at: string }>;
  for (const r of fcRows) {
    flashcardByKp.set(r.kp_id, { count: Number(r.cnt || 0), lastAt: r.last_at || '' });
  }

  // 6. Real chronological per-user learning milestones for CiteSpace Timeline View (ZERO fabricated dates!)
  const rawMilestonesByKp = new Map<string, KpTimelineMilestone[]>();
  const pushMilestone = (kpId: string, ts: string, stage: KpLightingStage, masteryLevel: number, eventType: string) => {
    if (!ts) return;
    const date = getShanghaiDate(ts);
    const list = rawMilestonesByKp.get(kpId) || [];
    list.push({ date, timestamp: ts, stage, masteryLevel, eventType });
    rawMilestonesByKp.set(kpId, list);
  };

  const rawEvTimeline = db
    .prepare(`
      SELECT kp_id, event_type, created_at
      FROM user_kp_learning_events
      WHERE user_id = ? AND course_id = ?
      ORDER BY created_at ASC
    `)
    .all(userId, courseId) as Array<{ kp_id: string; event_type: string; created_at: string }>;
  for (const r of rawEvTimeline) {
    const st: KpLightingStage =
      r.event_type === 'skim_view' || r.event_type === 'skim_hint'
        ? 'skimmed'
        : r.event_type === 'drill_attempt' || r.event_type === 'mistake_retest' || r.event_type === 'mock_graded'
          ? 'practiced'
          : 'read';
    pushMilestone(r.kp_id, r.created_at, st, 0, r.event_type);
  }

  const rawSkimTimeline = db
    .prepare(`
      SELECT qkp.kp_id, sr.last_viewed_at
      FROM skim_records sr
      JOIN question_knowledge_points qkp ON sr.question_id = qkp.question_id
      WHERE sr.user_id = ? AND sr.course_id = ? AND sr.viewed = 1 AND qkp.status = 'confirmed' AND sr.last_viewed_at IS NOT NULL
      ORDER BY sr.last_viewed_at ASC
    `)
    .all(userId, courseId) as Array<{ kp_id: string; last_viewed_at: string }>;
  for (const r of rawSkimTimeline) {
    pushMilestone(r.kp_id, r.last_viewed_at, 'skimmed', 0, 'skim_view');
  }

  const rawFcTimeline = db
    .prepare(`
      SELECT kp_id, last_reviewed_at
      FROM flashcards
      WHERE user_id = ? AND course_id = ? AND kp_id IS NOT NULL AND last_reviewed_at IS NOT NULL
      ORDER BY last_reviewed_at ASC
    `)
    .all(userId, courseId) as Array<{ kp_id: string; last_reviewed_at: string }>;
  for (const r of rawFcTimeline) {
    pushMilestone(r.kp_id, r.last_reviewed_at, 'read', 0, 'memorize_review');
  }

  const rawAttTimeline = db
    .prepare(`
      SELECT qkp.kp_id, qa.question_id, qa.is_correct, qa.score_ratio, qa.attempted_at
      FROM question_attempts qa
      JOIN question_knowledge_points qkp ON qa.question_id = qkp.question_id
      WHERE qa.user_id = ? AND qa.course_id = ?
        AND qa.grading_status IN ('graded', 'manual_graded')
        AND qa.is_correct IS NOT NULL
        AND qkp.status = 'confirmed'
      ORDER BY qa.attempted_at ASC
    `)
    .all(userId, courseId) as Array<{ kp_id: string; question_id: string; is_correct: number; score_ratio: number; attempted_at: string }>;
  const attRunning = new Map<string, { qSet: Set<string>; totalScore: number; count: number }>();
  for (const r of rawAttTimeline) {
    const acc = attRunning.get(r.kp_id) || { qSet: new Set<string>(), totalScore: 0, count: 0 };
    acc.qSet.add(r.question_id);
    acc.count += 1;
    acc.totalScore += Number.isFinite(Number(r.score_ratio)) ? Number(r.score_ratio) : r.is_correct ? 1 : 0;
    attRunning.set(r.kp_id, acc);
    const estMastery = Math.round((acc.totalScore / acc.count) * 100);
    let st: KpLightingStage = 'practiced';
    if (estMastery >= 82 && acc.qSet.size >= 3) st = 'proficient';
    else if (estMastery >= 65 && acc.qSet.size >= 2) st = 'basic_mastery';
    pushMilestone(r.kp_id, r.attempted_at, st, estMastery, 'drill_attempt');
  }

  // Collapse per-KP milestones into clean monotonic daily snapshots
  const compactTimelineByKp = new Map<string, KpTimelineMilestone[]>();
  const allActiveDatesSet = new Set<string>();
  let totalTimelineEvents = 0;

  for (const [kpId, events] of rawMilestonesByKp.entries()) {
    events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const byDate = new Map<string, KpTimelineMilestone>();
    let runningStage: KpLightingStage = 'unlearned';
    let runningMastery = 0;
    for (const ev of events) {
      runningStage = promoteStage(runningStage, ev.stage);
      if (ev.masteryLevel > 0) runningMastery = ev.masteryLevel;
      byDate.set(ev.date, {
        date: ev.date,
        timestamp: ev.timestamp,
        stage: runningStage,
        masteryLevel: runningMastery,
        eventType: ev.eventType,
      });
      allActiveDatesSet.add(ev.date);
      totalTimelineEvents += 1;
    }
    compactTimelineByKp.set(kpId, Array.from(byDate.values()));
  }

  // Load admin custom cluster labels
  const customClusterLabels: Record<string, string> = {};
  const labelRows = db
    .prepare('SELECT cluster_key, custom_label FROM kp_cluster_labels WHERE course_id = ?')
    .all(courseId) as Array<{ cluster_key: string; custom_label: string }>;
  for (const lr of labelRows) {
    if (lr.cluster_key && lr.custom_label) customClusterLabels[lr.cluster_key] = lr.custom_label;
  }

  const prefs = getUserKpGraphPrefs(userId, courseId);
  const lastSeenLitSet = new Set(prefs.lastSeenLitIds || []);

  // Build nodes & chapter clusters
  const clusterAcc = new Map<
    string,
    {
      clusterId: string;
      chapterIds: Set<string>;
      primaryChapterId: string | null;
      title: string;
      chapterOrder: number;
      scopeStatus: string;
      nodes: KpGraphNode[];
    }
  >();

  const nodes: KpGraphNode[] = [];
  let todayNewlyLitCount = 0;

  for (const r of rows) {
    const id = String(r.id);
    const scopeStatus = String(r.scope_status || 'normal');
    const chapterScopeStatus = String(r.chapter_scope_status || 'normal');
    const isOutOfScope = scopeStatus === 'excluded' || chapterScopeStatus === 'excluded';
    if (isOutOfScope && !includeOutOfScope) continue;

    const chapterId = r.chapter_id ? String(r.chapter_id) : null;
    const chapterTitle = String(r.chapter_title || '');
    const chapterIdx = Number(r.chapter_idx ?? 999);
    const clusterInfo = resolveClusterIdentity(chapterId, chapterTitle, chapterIdx);

    const detail = getMasteryDetailFromRow(r);
    const linkedCount = Number(r.linked_question_count || 0);
    const activeMistakes = Number(r.active_mistake_count || 0);
    const dueMistakes = Number(r.due_mistake_count || 0);
    const skimInfo = skimByKp.get(id);
    const evInfo = eventByKp.get(id);
    const attInfo = attemptByKp.get(id);
    const fcInfo = flashcardByKp.get(id);

    const skimmedCount = skimInfo?.count || 0;
    const readCount = evInfo?.readCount || 0;
    const memorizeCount = (evInfo?.memorizeCount || 0) + (fcInfo?.count || 0);
    const gradedDistinct = Math.max(detail.distinctQuestionsPracticed, attInfo?.gradedCount || 0);

    // Monotonic lighting stage computation (Section 5):
    // unlearned < read < skimmed < practiced < basic_mastery < proficient
    let stage: KpLightingStage = 'unlearned';
    if (readCount > 0 || memorizeCount > 0 || detail.masteryStatus === 'learned_unpracticed') {
      stage = promoteStage(stage, 'read');
    }
    if (skimmedCount > 0) {
      stage = promoteStage(stage, 'skimmed');
    }
    if (gradedDistinct > 0) {
      stage = promoteStage(stage, 'practiced');
      if (detail.masteryStatus === 'proficient' || (detail.masteryLevel >= 82 && gradedDistinct >= 3)) {
        stage = promoteStage(stage, 'proficient');
      } else if (detail.masteryStatus === 'basic_mastery' || (detail.masteryLevel >= 65 && gradedDistinct >= 2)) {
        stage = promoteStage(stage, 'basic_mastery');
      }
    }

    const isLit = stage !== 'unlearned';
    const nextReviewAt = String(r.next_review_at || '');
    const needsReview =
      detail.masteryStatus === 'needs_review' ||
      dueMistakes > 0 ||
      Boolean(nextReviewAt && nextReviewAt <= now && gradedDistinct > 0);

    const isWeak =
      detail.masteryStatus === 'weak_focus' ||
      activeMistakes > 0 ||
      (gradedDistinct > 0 && detail.accuracyRate < 60);

    const isMustExam = scopeStatus === 'must_exam' || String(r.importance || '') === 'high';
    const isHighFreq = scopeStatus === 'high_freq';

    // Earliest touch timestamp determines if newly lit today (Asia/Shanghai)
    const firstTouchCandidates = [attInfo?.firstAt, skimInfo?.firstAt, evInfo?.firstAt, fcInfo?.lastAt].filter(
      (x): x is string => Boolean(x)
    );
    const earliestTouch = firstTouchCandidates.length > 0 ? firstTouchCandidates.sort()[0] : '';
    if (isLit && earliestTouch && getShanghaiDate(earliestTouch) === todayShanghai) {
      todayNewlyLitCount += 1;
    }

    const lastTouchCandidates = [
      String(r.last_practiced_at || ''),
      attInfo?.lastAt,
      skimInfo?.lastAt,
      evInfo?.lastAt,
      fcInfo?.lastAt,
    ].filter((x): x is string => Boolean(x));
    const lastTouchedAt = lastTouchCandidates.length > 0 ? lastTouchCandidates.sort().reverse()[0] : '';

    let suggestedAction = '专项刷题巩固';
    if (linkedCount === 0) suggestedAction = '先看章节精讲或补充考题';
    else if (!isLit) suggestedAction = '先看精讲或快速看刷点亮';
    else if (stage === 'read' || stage === 'skimmed') suggestedAction = '立即正式刷题检验';
    else if (isWeak) suggestedAction = '重点攻坚错题与同类变式';
    else if (needsReview) suggestedAction = '安排一次间隔复测';
    else if (stage === 'proficient') suggestedAction = '考前速览保持手感';

    const node: KpGraphNode = {
      id,
      courseId,
      clusterId: clusterInfo.clusterId,
      chapterId,
      chapterTitle: clusterInfo.title,
      kpCode: String(r.kp_code || ''),
      name: String(r.name),
      aliases: safeJsonParse<string[]>(String(r.aliases_json || '[]'), []),
      importance: (r.importance === 'high' || r.importance === 'low' ? r.importance : 'medium') as 'high' | 'medium' | 'low',
      scopeStatus,
      scopeSource: String(r.scope_source || ''),
      allowedTypes: safeJsonParse<string[]>(String(r.allowed_types_json || '[]'), []),
      category: String(r.category || 'concept'),
      summary: String(r.summary || ''),
      formulas: String(r.formulas || ''),
      textbookRef: String(r.textbook_ref || ''),
      linkedQuestionCount: linkedCount,
      pastExamCount: Number(r.past_exam_count || 0),
      activeMistakeCount: activeMistakes,
      skimmedCount,
      readCount,
      memorizeCount,
      lastPracticedAt: String(r.last_practiced_at || ''),
      lastTouchedAt,
      nextReviewAt,
      lightingStage: stage,
      isLit,
      isNewlyLit: isLit && lastSeenLitSet.size > 0 && !lastSeenLitSet.has(id),
      needsReview,
      isWeak,
      isMustExam,
      isHighFreq,
      isOutOfScope,
      masteryLevel: detail.masteryLevel,
      masteryStatus: detail.masteryStatus,
      coverageRate: detail.coverageRate,
      accuracyRate: detail.accuracyRate,
      distinctQuestionsPracticed: gradedDistinct,
      rawAttempts: detail.rawAttempts,
      wrongCount: detail.wrongCount,
      masteryExplanation:
        detail.explanation && detail.explanation !== '暂无学习与做题记录。'
          ? detail.explanation
          : gradedDistinct > 0
            ? `已完成 ${gradedDistinct} 道不同题目的有效作答（累计 ${Math.max(detail.rawAttempts, gradedDistinct)} 次），正确率 ${detail.accuracyRate}%，综合掌握度 ${detail.masteryLevel}%。`
            : skimmedCount > 0
              ? `已通过看刷模式快速浏览 ${skimmedCount} 道关联题（看刷仅点亮学习足迹，不计入正式掌握度，建议转正式刷题检验）。`
              : readCount > 0 || memorizeCount > 0
                ? `已完成讲义精读/背诵记录（共 ${readCount + memorizeCount} 次），尚未正式做题，建议立即刷 1～2 道题巩固。`
                : '暂无学习与做题记录。',
      suggestedAction,
    };

    nodes.push(node);

    let cAcc = clusterAcc.get(clusterInfo.clusterId);
    if (!cAcc) {
      cAcc = {
        clusterId: clusterInfo.clusterId,
        chapterIds: new Set<string>(),
        primaryChapterId: chapterId,
        title: clusterInfo.title,
        chapterOrder: clusterInfo.order,
        scopeStatus: chapterScopeStatus,
        nodes: [],
      };
      clusterAcc.set(clusterInfo.clusterId, cAcc);
    }
    if (chapterId) {
      cAcc.chapterIds.add(chapterId);
      if (!cAcc.primaryChapterId) cAcc.primaryChapterId = chapterId;
    }
    // Prefer richer descriptive title when merging fragments (e.g. "第3章 数据链路层" over "第3章")
    if (clusterInfo.title.length > cAcc.title.length && cAcc.title !== '待归类知识点') {
      cAcc.title = clusterInfo.title;
    }
    cAcc.nodes.push(node);
  }

  const clusters: KpGraphChapterCluster[] = Array.from(clusterAcc.values())
    .sort((a, b) => a.chapterOrder - b.chapterOrder || a.title.localeCompare(b.title, 'zh-CN'))
    .map((c) => {
      const total = c.nodes.length;
      const lit = c.nodes.filter((n) => n.isLit).length;
      const practiced = c.nodes.filter((n) => n.distinctQuestionsPracticed > 0).length;
      const mastered = c.nodes.filter((n) => n.lightingStage === 'basic_mastery' || n.lightingStage === 'proficient').length;
      const avgMastery = total > 0 ? Math.round(c.nodes.reduce((s, n) => s + n.masteryLevel, 0) / total) : 0;
      return {
        clusterId: c.clusterId,
        chapterIds: Array.from(c.chapterIds),
        primaryChapterId: c.primaryChapterId,
        title: c.title,
        chapterOrder: c.chapterOrder,
        scopeStatus: c.scopeStatus,
        totalKps: total,
        litKps: lit,
        practicedKps: practiced,
        masteredKps: mastered,
        avgMastery,
        isFullyCovered: total > 0 && lit === total,
      };
    });

  // Load relations between visible nodes
  const visibleNodeMap = new Map(nodes.map((n) => [n.id, n]));
  const relRows = db
    .prepare(`
      SELECT * FROM kp_relations
      WHERE course_id = ? AND review_status != 'rejected'
      ORDER BY CASE review_status WHEN 'confirmed' THEN 0 ELSE 1 END, strength DESC
    `)
    .all(courseId) as Array<Record<string, unknown>>;

  const edges: KpGraphEdge[] = [];
  for (const r of relRows) {
    const src = visibleNodeMap.get(String(r.source_kp_id));
    const dst = visibleNodeMap.get(String(r.target_kp_id));
    if (!src || !dst || src.id === dst.id) continue;
    const isCrossChapter = src.clusterId !== dst.clusterId || String(r.relation_type) === 'cross_chapter';
    edges.push({
      id: String(r.id),
      courseId,
      sourceKpId: src.id,
      targetKpId: dst.id,
      relationType: String(r.relation_type) as KpRelationType,
      strength: Number(r.strength || 0.7),
      sourceBasis: String(r.source_basis || 'taxonomy'),
      confidence: Number(r.confidence || 0.8),
      reviewStatus: String(r.review_status || 'confirmed') as KpRelationReviewStatus,
      description: String(r.description || ''),
      isCrossChapter,
      createdAt: String(r.created_at),
    });
  }

  // Enrich nodes with weighted degree, normalized VOSviewer importance weight, and real timeline milestones
  const weightedDegMap = new Map<string, number>();
  for (const e of edges) {
    weightedDegMap.set(e.sourceKpId, (weightedDegMap.get(e.sourceKpId) || 0) + e.strength);
    weightedDegMap.set(e.targetKpId, (weightedDegMap.get(e.targetKpId) || 0) + e.strength);
  }
  const maxDeg = Math.max(1, ...Array.from(weightedDegMap.values()));
  const maxLinked = Math.max(1, ...nodes.map((n) => n.linkedQuestionCount));
  const maxPast = Math.max(1, ...nodes.map((n) => n.pastExamCount));

  for (const n of nodes) {
    const wDeg = Math.round((weightedDegMap.get(n.id) || 0) * 100) / 100;
    const scopeW = n.isMustExam ? 0.36 : n.isHighFreq ? 0.22 : 0.08;
    const pastW = (n.pastExamCount / maxPast) * 0.18;
    const qW = (n.linkedQuestionCount / maxLinked) * 0.20;
    const degW = (wDeg / maxDeg) * 0.26;
    n.weightedDegree = wDeg;
    n.importanceWeight = Math.round(Math.min(1, Math.max(0.08, scopeW + pastW + qW + degW)) * 1000) / 1000;
    const tl = compactTimelineByKp.get(n.id) || [];
    // If user has historical mastery row with lastPracticedAt but no individual attempt rows, reflect that real timestamp too
    if (tl.length === 0 && n.isLit && n.lastTouchedAt) {
      const d = getShanghaiDate(n.lastTouchedAt);
      tl.push({
        date: d,
        timestamp: n.lastTouchedAt,
        stage: n.lightingStage,
        masteryLevel: n.masteryLevel,
        eventType: 'historical_mastery',
      });
      allActiveDatesSet.add(d);
      totalTimelineEvents += 1;
    }
    n.timelineEvents = tl;
  }

  const sortedActiveDates = Array.from(allActiveDatesSet).sort();
  const timelineBounds = {
    minDate: sortedActiveDates[0] || null,
    maxDate: sortedActiveDates[sortedActiveDates.length - 1] || null,
    activeDates: sortedActiveDates,
    totalEvents: totalTimelineEvents,
  };

  // Compute three strictly independent progress metrics (Section 10)
  const totalKps = nodes.length;
  const litKps = nodes.filter((n) => n.isLit).length;
  const practicedKps = nodes.filter((n) => n.distinctQuestionsPracticed > 0).length;
  const masteredKps = nodes.filter((n) => n.lightingStage === 'basic_mastery' || n.lightingStage === 'proficient').length;
  const mustExamNodes = nodes.filter((n) => n.isMustExam);
  const mustExamTotal = mustExamNodes.length;
  const mustExamCovered = mustExamNodes.filter((n) => n.isLit).length;
  const mustExamMastered = mustExamNodes.filter(
    (n) => n.lightingStage === 'basic_mastery' || n.lightingStage === 'proficient'
  ).length;
  const unreviewedMustExamCount = mustExamTotal - mustExamCovered;
  const needsReviewCount = nodes.filter((n) => n.needsReview).length;
  const weakCount = nodes.filter((n) => n.isWeak).length;

  const learningCoverageRate = totalKps > 0 ? Math.round((litKps / totalKps) * 100) : 0;
  const formalPracticeCoverageRate = totalKps > 0 ? Math.round((practicedKps / totalKps) * 100) : 0;
  const masteryRate = totalKps > 0 ? Math.round(nodes.reduce((s, n) => s + n.masteryLevel, 0) / totalKps) : 0;
  const mustExamCoverageRate = mustExamTotal > 0 ? Math.round((mustExamCovered / mustExamTotal) * 100) : 0;

  const progress: KpGraphProgressSummary = {
    totalKps,
    litKps,
    practicedKps,
    masteredKps,
    mustExamTotal,
    mustExamCovered,
    mustExamMastered,
    unreviewedMustExamCount,
    needsReviewCount,
    weakCount,
    todayNewlyLitCount,
    learningCoverageRate,
    formalPracticeCoverageRate,
    masteryRate,
    mustExamCoverageRate,
    allMustExamMastered: mustExamTotal > 0 && mustExamMastered === mustExamTotal,
  };

  const reviewPath = buildRecommendedReviewPath(nodes, edges, daysLeft);

  // Persist current lit set lazily on first open so future newly-lit nodes pulse cleanly
  const currentLitIds = nodes.filter((n) => n.isLit).map((n) => n.id);
  if (prefs.lastSeenLitIds.length === 0 && currentLitIds.length > 0) {
    saveUserKpGraphPrefs(userId, courseId, { lastSeenLitIds: currentLitIds });
  }

  return {
    courseId,
    courseName: courseRow.name,
    examDate,
    daysLeft,
    includeOutOfScope,
    clusters,
    nodes,
    edges,
    reviewPath,
    progress,
    prefs,
    customClusterLabels,
    timelineBounds,
    generatedAt: now,
  };
}

/**
 * Compact per-user lighting summary for Command Center cards (fast, 0 AI calls!).
 */
export function getCourseKpLightingSummaryForUser(
  userId: string,
  courseId: string
): { totalKps: number; litKps: number; practicedKps: number; masteredKps: number; learningCoverageRate: number } {
  const kps = db
    .prepare(`
      SELECT kp.id, COALESCE(ukm.mastery_level, 0) AS mastery_level,
             COALESCE(ukm.mastery_status, 'unlearned') AS mastery_status,
             COALESCE(ukm.distinct_questions_practiced, 0) AS practiced
      FROM knowledge_points kp
      LEFT JOIN user_kp_mastery ukm ON kp.id = ukm.kp_id AND ukm.user_id = ?
      WHERE kp.course_id = ? AND kp.scope_status != 'excluded'
    `)
    .all(userId, courseId) as Array<{ id: string; mastery_level: number; mastery_status: string; practiced: number }>;

  if (kps.length === 0) {
    return { totalKps: 0, litKps: 0, practicedKps: 0, masteredKps: 0, learningCoverageRate: 0 };
  }

  const skimmedSet = new Set(
    (
      db
        .prepare(`
          SELECT DISTINCT qkp.kp_id
          FROM skim_records sr
          JOIN question_knowledge_points qkp ON sr.question_id = qkp.question_id
          WHERE sr.user_id = ? AND sr.course_id = ? AND sr.viewed = 1 AND qkp.status = 'confirmed'
        `)
        .all(userId, courseId) as Array<{ kp_id: string }>
    ).map((r) => r.kp_id)
  );

  const eventSet = new Set(
    (
      db
        .prepare('SELECT DISTINCT kp_id FROM user_kp_learning_events WHERE user_id = ? AND course_id = ?')
        .all(userId, courseId) as Array<{ kp_id: string }>
    ).map((r) => r.kp_id)
  );

  const gradedAttemptSet = new Set(
    (
      db
        .prepare(`
          SELECT DISTINCT qkp.kp_id
          FROM question_attempts qa
          JOIN question_knowledge_points qkp ON qa.question_id = qkp.question_id
          WHERE qa.user_id = ? AND qa.course_id = ?
            AND qa.grading_status IN ('graded', 'manual_graded')
            AND qa.is_correct IS NOT NULL
            AND qkp.status = 'confirmed'
        `)
        .all(userId, courseId) as Array<{ kp_id: string }>
    ).map((r) => r.kp_id)
  );

  const flashcardSet = new Set(
    (
      db
        .prepare(`
          SELECT DISTINCT kp_id
          FROM flashcards
          WHERE user_id = ? AND course_id = ? AND kp_id IS NOT NULL
            AND (repetitions > 0 OR last_reviewed_at IS NOT NULL)
        `)
        .all(userId, courseId) as Array<{ kp_id: string }>
    ).map((r) => r.kp_id)
  );

  let litKps = 0;
  let practicedKps = 0;
  let masteredKps = 0;

  for (const k of kps) {
    const practiced = Number(k.practiced || 0) > 0 || gradedAttemptSet.has(k.id);
    const lit =
      practiced ||
      k.mastery_status !== 'unlearned' ||
      skimmedSet.has(k.id) ||
      eventSet.has(k.id) ||
      flashcardSet.has(k.id);
    if (lit) litKps += 1;
    if (practiced) practicedKps += 1;
    if (k.mastery_status === 'basic_mastery' || k.mastery_status === 'proficient' || (practiced && k.mastery_level >= 65)) {
      masteredKps += 1;
    }
  }

  return {
    totalKps: kps.length,
    litKps,
    practicedKps,
    masteredKps,
    learningCoverageRate: Math.round((litKps / kps.length) * 100),
  };
}

// ===== Admin Relation Management & On-Demand AI Relation Extraction =====

const VALID_REL_TYPES = new Set<KpRelationType>(['prerequisite', 'followup', 'related', 'confusable', 'cross_chapter']);

export function createKpRelationByAdmin(
  admin: AuthUser,
  courseId: string,
  payload: {
    sourceKpId: string;
    targetKpId: string;
    relationType: KpRelationType;
    strength?: number;
    description?: string;
  }
): KpGraphEdge {
  if (admin.role !== 'admin') throw new HttpError(403, '仅管理员可编辑知识图谱关系', 'FORBIDDEN');
  if (!payload.sourceKpId || !payload.targetKpId || payload.sourceKpId === payload.targetKpId) {
    throw new HttpError(400, '请选择两个不同的知识点', 'BAD_REQUEST');
  }
  const relType: KpRelationType = VALID_REL_TYPES.has(payload.relationType) ? payload.relationType : 'related';
  const strength = Math.max(0.1, Math.min(1, Number(payload.strength ?? 0.8)));
  const now = nowIso();
  const id = uid();

  const srcRow = db.prepare('SELECT id, chapter_id FROM knowledge_points WHERE id = ? AND course_id = ?').get(payload.sourceKpId, courseId) as
    | { id: string; chapter_id: string | null }
    | undefined;
  const dstRow = db.prepare('SELECT id, chapter_id FROM knowledge_points WHERE id = ? AND course_id = ?').get(payload.targetKpId, courseId) as
    | { id: string; chapter_id: string | null }
    | undefined;
  if (!srcRow || !dstRow) throw new HttpError(404, '所选知识点不存在于当前课程', 'NOT_FOUND');

  withDbRetry(() => {
    db.prepare(`
      INSERT INTO kp_relations (
        id, course_id, source_kp_id, target_kp_id, relation_type, strength,
        source_basis, confidence, review_status, description, created_by_user_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'manual', 1.0, 'confirmed', ?, ?, ?, ?)
      ON CONFLICT(course_id, source_kp_id, target_kp_id, relation_type) DO UPDATE SET
        strength = excluded.strength,
        description = excluded.description,
        review_status = 'confirmed',
        updated_at = excluded.updated_at
    `).run(id, courseId, srcRow.id, dstRow.id, relType, strength, String(payload.description || '').trim(), admin.id, now, now);
  });

  const saved = db
    .prepare('SELECT * FROM kp_relations WHERE course_id = ? AND source_kp_id = ? AND target_kp_id = ? AND relation_type = ?')
    .get(courseId, srcRow.id, dstRow.id, relType) as Record<string, unknown>;

  return {
    id: String(saved.id),
    courseId,
    sourceKpId: srcRow.id,
    targetKpId: dstRow.id,
    relationType: relType,
    strength: Number(saved.strength),
    sourceBasis: String(saved.source_basis),
    confidence: Number(saved.confidence),
    reviewStatus: String(saved.review_status) as KpRelationReviewStatus,
    description: String(saved.description || ''),
    isCrossChapter: srcRow.chapter_id !== dstRow.chapter_id || relType === 'cross_chapter',
    createdAt: String(saved.created_at),
  };
}

export function updateKpRelationByAdmin(
  admin: AuthUser,
  relationId: string,
  patch: { relationType?: KpRelationType; strength?: number; description?: string; reviewStatus?: KpRelationReviewStatus }
): { ok: true } {
  if (admin.role !== 'admin') throw new HttpError(403, '仅管理员可修改知识图谱关系', 'FORBIDDEN');
  const existing = db.prepare('SELECT * FROM kp_relations WHERE id = ?').get(relationId) as Record<string, unknown> | undefined;
  if (!existing) throw new HttpError(404, '知识关系不存在', 'NOT_FOUND');

  const nextType = patch.relationType && VALID_REL_TYPES.has(patch.relationType) ? patch.relationType : String(existing.relation_type);
  const nextStrength = patch.strength !== undefined ? Math.max(0.1, Math.min(1, Number(patch.strength))) : Number(existing.strength);
  const nextDesc = patch.description !== undefined ? String(patch.description).trim() : String(existing.description || '');
  const nextReview =
    patch.reviewStatus && ['confirmed', 'pending', 'rejected'].includes(patch.reviewStatus)
      ? patch.reviewStatus
      : String(existing.review_status);

  withDbRetry(() => {
    db.prepare(
      `UPDATE kp_relations SET relation_type = ?, strength = ?, description = ?, review_status = ?, updated_at = ? WHERE id = ?`
    ).run(nextType, nextStrength, nextDesc, nextReview, nowIso(), relationId);
  });
  return { ok: true };
}

export function deleteKpRelationByAdmin(admin: AuthUser, relationId: string): { ok: true } {
  if (admin.role !== 'admin') throw new HttpError(403, '仅管理员可删除知识图谱关系', 'FORBIDDEN');
  withDbRetry(() => {
    db.prepare('DELETE FROM kp_relations WHERE id = ?').run(relationId);
  });
  return { ok: true };
}

/**
 * On-demand AI relation extraction (admin-only, metered, saved as 'pending' for human confirmation).
 */
export async function extractKpRelationsWithAiByAdmin(
  admin: AuthUser,
  courseId: string
): Promise<{ inserted: number; totalRelations: number }> {
  if (admin.role !== 'admin') throw new HttpError(403, '仅管理员可触发 AI 知识关系提取', 'FORBIDDEN');
  assertCourseAccess(admin, courseId);

  const course = db.prepare('SELECT name FROM courses WHERE id = ?').get(courseId) as { name?: string } | undefined;
  const kps = db
    .prepare(`
      SELECT kp.id, kp.name, COALESCE(c.title, '') AS ch_title, COALESCE(kp.summary, '') AS summary
      FROM knowledge_points kp
      LEFT JOIN chapters c ON kp.chapter_id = c.id
      WHERE kp.course_id = ? AND kp.scope_status != 'excluded'
      ORDER BY COALESCE(c.idx, 999) ASC, kp.kp_code ASC
      LIMIT 60
    `)
    .all(courseId) as Array<{ id: string; name: string; ch_title: string; summary: string }>;

  if (kps.length < 2) return { inserted: 0, totalRelations: 0 };

  const kpCatalog = kps.map((k) => `- [${k.id}] (${k.ch_title || '综合'}) ${k.name}: ${k.summary.slice(0, 60)}`).join('\n');

  const resp = await chatJSON<{
    relations?: Array<{
      sourceKpId: string;
      targetKpId: string;
      relationType: KpRelationType;
      strength?: number;
      confidence?: number;
      description?: string;
    }>;
  }>(
    [
      {
        role: 'system',
        content: `你是大学课程知识图谱专家。请仅基于给定的知识点列表，提取真实可验证的知识点关联关系。
关系类型仅允许：
- prerequisite：学习 target 之前必须先掌握 source（真实逻辑前置）
- confusable：考试中极易混淆对比的两个知识点
- cross_chapter：跨章节的核心概念关联
- related：高度相关的同类或互补知识
严禁捏造不存在的 ID，严禁把普通并列关系误标为 prerequisite。严格返回 JSON。`,
      },
      {
        role: 'user',
        content: `课程：《${course?.name || ''}》
知识点清单：
${kpCatalog}

请提取 8～20 条最有学习价值的知识关联，严格返回 JSON：
{
  "relations": [
    {
      "sourceKpId": "起始知识点ID",
      "targetKpId": "目标知识点ID",
      "relationType": "prerequisite|confusable|cross_chapter|related",
      "strength": 0.85,
      "confidence": 0.88,
      "description": "一句话说明为什么存在该关系"
    }
  ]
}`,
      },
    ],
    {
      temperature: 0.2,
      maxTokens: 1800,
      usageContext: { userId: admin.id, feature: 'kp_extract', courseId },
    }
  );

  const validIds = new Set(kps.map((k) => k.id));
  const now = nowIso();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO kp_relations (
      id, course_id, source_kp_id, target_kp_id, relation_type, strength,
      source_basis, confidence, review_status, description, created_by_user_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'ai_extracted', ?, 'pending', ?, ?, ?, ?)
  `);

  let inserted = 0;
  runInTransaction(() => {
    for (const rel of resp.relations || []) {
      if (!validIds.has(rel.sourceKpId) || !validIds.has(rel.targetKpId) || rel.sourceKpId === rel.targetKpId) continue;
      if (!VALID_REL_TYPES.has(rel.relationType)) continue;
      const strength = Math.max(0.2, Math.min(1, Number(rel.strength ?? 0.75)));
      const conf = Math.max(0.3, Math.min(0.95, Number(rel.confidence ?? 0.8)));
      const r = stmt.run(
        uid(),
        courseId,
        rel.sourceKpId,
        rel.targetKpId,
        rel.relationType,
        strength,
        conf,
        String(rel.description || '').slice(0, 140),
        admin.id,
        now,
        now
      );
      if (Number(r.changes || 0) > 0) inserted += 1;
    }
  });

  const totalRelations = Number(
    (db.prepare('SELECT COUNT(*) AS c FROM kp_relations WHERE course_id = ?').get(courseId) as { c: number }).c
  );
  return { inserted, totalRelations };
}

/**
 * Structured Knowledge Graph lookup for the AI Agent tool (zero raw SQL in ai-agent module!).
 */
export function getKnowledgeGraphContextForAgent(
  user: AuthUser,
  courseId: string,
  kpId?: string
) {
  const graph = buildKnowledgeGraphForUser(user, courseId, { includeOutOfScope: false });
  const targetNode = kpId ? graph.nodes.find((n) => n.id === kpId) || null : null;

  interface AgentRelEntry {
    id: string;
    name: string;
    lightingStage: string;
    masteryLevel: number;
    description: string;
  }
  let relatedSummary: {
    prerequisites: AgentRelEntry[];
    followups: AgentRelEntry[];
    confusables: AgentRelEntry[];
    related: AgentRelEntry[];
  } | null = null;

  if (targetNode) {
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const prerequisites: AgentRelEntry[] = [];
    const followups: AgentRelEntry[] = [];
    const confusables: AgentRelEntry[] = [];
    const related: AgentRelEntry[] = [];

    for (const e of graph.edges) {
      if (e.targetKpId === targetNode.id && e.relationType === 'prerequisite') {
        const s = nodeById.get(e.sourceKpId);
        if (s) prerequisites.push({ id: s.id, name: s.name, lightingStage: s.lightingStage, masteryLevel: s.masteryLevel, description: e.description });
      } else if (e.sourceKpId === targetNode.id && e.relationType === 'prerequisite') {
        const t = nodeById.get(e.targetKpId);
        if (t) followups.push({ id: t.id, name: t.name, lightingStage: t.lightingStage, masteryLevel: t.masteryLevel, description: e.description });
      } else if (e.sourceKpId === targetNode.id || e.targetKpId === targetNode.id) {
        const otherId = e.sourceKpId === targetNode.id ? e.targetKpId : e.sourceKpId;
        const o = nodeById.get(otherId);
        if (!o) continue;
        const entry = { id: o.id, name: o.name, lightingStage: o.lightingStage, masteryLevel: o.masteryLevel, description: e.description };
        if (e.relationType === 'confusable') confusables.push(entry);
        else related.push(entry);
      }
    }
    relatedSummary = { prerequisites, followups, confusables, related };
  }

  return {
    courseId: graph.courseId,
    courseName: graph.courseName,
    examDate: graph.examDate,
    daysLeft: graph.daysLeft,
    progress: graph.progress,
    unreviewedMustExam: graph.nodes
      .filter((n) => n.isMustExam && !n.isLit)
      .slice(0, 12)
      .map((n) => ({ id: n.id, name: n.name, chapterTitle: n.chapterTitle, linkedQuestionCount: n.linkedQuestionCount })),
    weakPoints: graph.nodes
      .filter((n) => n.isWeak)
      .slice(0, 12)
      .map((n) => ({ id: n.id, name: n.name, masteryLevel: n.masteryLevel, activeMistakeCount: n.activeMistakeCount })),
    recommendedReviewPath: graph.reviewPath.slice(0, 8),
    selectedNode: targetNode
      ? {
          id: targetNode.id,
          name: targetNode.name,
          chapterTitle: targetNode.chapterTitle,
          lightingStage: targetNode.lightingStage,
          masteryLevel: targetNode.masteryLevel,
          masteryStatus: targetNode.masteryStatus,
          masteryExplanation: targetNode.masteryExplanation,
          distinctQuestionsPracticed: targetNode.distinctQuestionsPracticed,
          linkedQuestionCount: targetNode.linkedQuestionCount,
          skimmedCount: targetNode.skimmedCount,
          activeMistakeCount: targetNode.activeMistakeCount,
          needsReview: targetNode.needsReview,
          isWeak: targetNode.isWeak,
          suggestedAction: targetNode.suggestedAction,
          relations: relatedSummary,
        }
      : null,
  };
}

export function saveCustomClusterLabelByAdmin(
  admin: AuthUser,
  courseId: string,
  clusterKey: string,
  label: string
): { ok: true; customClusterLabels: Record<string, string> } {
  if (admin.role !== 'admin') throw new HttpError(403, '仅管理员可修改聚类标签名称', 'FORBIDDEN');
  if (!clusterKey) throw new HttpError(400, '缺少聚类标识 clusterKey', 'BAD_REQUEST');
  const cleanLabel = label.trim().slice(0, 48);
  withDbRetry(() => {
    if (!cleanLabel) {
      db.prepare('DELETE FROM kp_cluster_labels WHERE course_id = ? AND cluster_key = ?').run(courseId, clusterKey);
    } else {
      db.prepare(`
        INSERT INTO kp_cluster_labels (course_id, cluster_key, custom_label, updated_by_user_id, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(course_id, cluster_key) DO UPDATE SET
          custom_label = excluded.custom_label,
          updated_by_user_id = excluded.updated_by_user_id,
          updated_at = excluded.updated_at
      `).run(courseId, clusterKey, cleanLabel, admin.id, nowIso());
    }
  });
  const customClusterLabels: Record<string, string> = {};
  const rows = db
    .prepare('SELECT cluster_key, custom_label FROM kp_cluster_labels WHERE course_id = ?')
    .all(courseId) as Array<{ cluster_key: string; custom_label: string }>;
  for (const r of rows) {
    if (r.cluster_key && r.custom_label) customClusterLabels[r.cluster_key] = r.custom_label;
  }
  return { ok: true, customClusterLabels };
}
