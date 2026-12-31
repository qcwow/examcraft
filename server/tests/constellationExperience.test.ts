import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { KpGraphEdge, KpGraphNode } from '../../shared/contracts/mastery.ts';
import {
  buildCleanClusterLabel,
  cleanKnowledgeTitle,
  deduplicateClusterLabels,
  formatNodeMapLabel,
} from '../../src/features/mastery/graph/clusterNaming.ts';
import { detectKnowledgeCommunities } from '../../src/features/mastery/graph/communityDetection.ts';
import {
  computeClusterOverviewLayout,
  computeExpandedClusterLayout,
} from '../../src/features/mastery/graph/overviewLayout.ts';
import {
  CANVAS_MAX_EDGE_PX,
  CANVAS_MAX_TOTAL_PIXELS,
  clientToLogicalCanvasPoint,
  computeCanvasBackingMetrics,
  computeCenteredViewport,
  isViewportCompatibleWithBounds,
} from '../../src/features/mastery/graph/viewportManager.ts';
import {
  createGestureState,
  gesturePointerCancel,
  gesturePointerDown,
  gesturePointerMove,
  gesturePointerUp,
} from '../../src/features/mastery/graph/gestureMachine.ts';

function makeNode(id: string, name: string, chapterTitle = '待归类知识点', extra?: Partial<KpGraphNode>): KpGraphNode {
  return {
    id,
    courseId: 'c1',
    kpCode: id,
    name,
    aliases: [],
    chapterId: chapterTitle === '待归类知识点' ? null : `ch:${chapterTitle}`,
    chapterTitle,
    clusterId: chapterTitle === '待归类知识点' ? 'unassigned' : `ch:${chapterTitle}`,
    importance: 'high',
    scopeStatus: 'must_exam',
    scopeSource: 'syllabus',
    allowedTypes: [],
    category: '',
    summary: '',
    formulas: '',
    textbookRef: '',
    linkedQuestionCount: 3,
    pastExamCount: 1,
    activeMistakeCount: 0,
    skimmedCount: 0,
    readCount: 0,
    memorizeCount: 0,
    lastPracticedAt: '',
    lastTouchedAt: '',
    nextReviewAt: '',
    lightingStage: 'unlearned',
    isLit: false,
    isNewlyLit: false,
    needsReview: false,
    isWeak: false,
    isMustExam: true,
    isHighFreq: false,
    isOutOfScope: false,
    masteryLevel: 0,
    masteryStatus: 'unlearned',
    coverageRate: 0,
    accuracyRate: 0,
    distinctQuestionsPracticed: 0,
    rawAttempts: 0,
    wrongCount: 0,
    masteryExplanation: '',
    suggestedAction: '',
    importanceWeight: 0.7,
    ...extra,
  };
}

describe('Knowledge Constellation Progressive UX, Theme & Layout Regression', () => {
  it('1. Theme CSS explicitly binds Tailwind dark variant to [data-theme="dark"] (immune to OS dark mode)', () => {
    const css = fs.readFileSync(path.join(process.cwd(), 'src/index.css'), 'utf8');
    assert.ok(
      css.includes('@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));'),
      'src/index.css must override Tailwind v4 dark variant to depend strictly on data-theme="dark"'
    );
    assert.ok(css.includes('html[data-theme="eyecare"]'), 'eyecare theme styles must remain defined');
  });

  it('2. Cluster naming strips exam prefixes, chapter numbers, and avoids mid-word truncation', () => {
    assert.equal(cleanKnowledgeTitle('【计算7】TCP 序号、确认号、窗口与拥塞窗口'), 'TCP 序号、确认号、窗口与拥塞窗口');
    assert.equal(cleanKnowledgeTitle('【选择6】ARP、ICMP、DHCP 的作用与报文'), 'ARP、ICMP、DHCP 的作用与报文');
    assert.equal(cleanKnowledgeTitle('第2章：用例描述与绘制用例图（AB卷必考大题）'), '用例描述与绘制用例图');
    assert.equal(cleanKnowledgeTitle('#6 【计算4】CRC 校验与 FCS 计算'), 'CRC 校验与 FCS 计算');

    const tcpMembers = [
      makeNode('k1', '【计算7】TCP 序号、确认号、窗口与拥塞窗口', '待归类知识点'),
      makeNode('k2', 'TCP首部与连接管理（三次握手与四次挥手）', '第5章 传输层 · 第 1 部分'),
      makeNode('k3', 'TCP拥塞控制（慢开始、拥塞避免、快重传、快恢复）', '第5章 传输层 · 第 1 部分'),
    ];
    const tcpLabel = buildCleanClusterLabel(tcpMembers);
    assert.ok(!/【计算|【选择|^#\d+/.test(tcpLabel), `cluster label should be clean, got: ${tcpLabel}`);
    assert.ok(tcpLabel.length >= 3 && tcpLabel.length <= 15);

    const arpMembers = [
      makeNode('a1', '【选择6】ARP、ICMP、DHCP 的作用与报文', '待归类知识点'),
      makeNode('a2', 'ARP、ICMP、NAT与VPN', '第4章 网络层 · 第 1 部分'),
      makeNode('a3', '地址解析协议 ARP', '待归类知识点'),
    ];
    const arpLabel = buildCleanClusterLabel(arpMembers);
    assert.ok(!/【选择|ARP、ICMP、N$/.test(arpLabel), `must not truncate mid-word, got: ${arpLabel}`);

    // Custom admin labels are respected (stripped of any legacy #N prefix)
    assert.equal(buildCleanClusterLabel(arpMembers, '#3 网络层协议'), '网络层协议');

    // Node map label formatting removes exam-number noise
    assert.ok(!formatNodeMapLabel('【计算4】CRC 校验与 FCS 计算', 14).includes('【计算4】'));
  });

  it('3. Overview layout fills desktop landscape width symmetrically and adapts to mobile portrait', () => {
    const nodes: KpGraphNode[] = [];
    const edges: KpGraphEdge[] = [];
    const themes = [
      '网络体系结构',
      '物理层与信道',
      '数据链路层与CRC',
      'IP地址与子网划分',
      '路由协议与转发',
      'ARP与ICMP协议',
      'TCP与UDP传输层',
      '应用层核心协议',
    ];
    themes.forEach((t, ci) => {
      for (let k = 0; k < 8; k++) {
        nodes.push(makeNode(`n_${ci}_${k}`, `${t}要点${k + 1}`, `第${ci + 1}章 ${t}`, { isLit: k < 4, lightingStage: k < 2 ? 'proficient' : k < 4 ? 'practiced' : 'unlearned' }));
      }
      for (let k = 0; k < 7; k++) {
        edges.push({
          id: `e_${ci}_${k}`,
          courseId: 'c1',
          sourceKpId: `n_${ci}_${k}`,
          targetKpId: `n_${ci}_${k + 1}`,
          relationType: 'related',
          strength: 0.8,
          sourceBasis: 'cooccurrence',
          confidence: 0.9,
          reviewStatus: 'confirmed',
          description: '',
          isCrossChapter: false,
          createdAt: '',
        });
      }
    });
    // Cross-cluster links
    for (let ci = 0; ci < themes.length - 1; ci++) {
      edges.push({
        id: `ce_${ci}`,
        courseId: 'c1',
        sourceKpId: `n_${ci}_0`,
        targetKpId: `n_${ci + 1}_0`,
        relationType: 'prerequisite',
        strength: 0.6,
        sourceBasis: 'cooccurrence',
        confidence: 0.9,
        reviewStatus: 'confirmed',
        description: '',
        isCrossChapter: true,
        createdAt: '',
      });
    }

    const commRes = detectKnowledgeCommunities(nodes, edges);
    assert.ok(commRes.communities.length >= 4);

    // Desktop landscape 1200x640 -> horizontal layout width > height, centered around x=0
    const desk = computeClusterOverviewLayout(
      commRes.communities,
      nodes,
      edges,
      commRes.communityByNodeId,
      1200,
      640
    );
    assert.ok(desk.bounds.width > desk.bounds.height, 'desktop landscape overview should spread horizontally');
    const deskCenterX = (desk.bounds.minX + desk.bounds.maxX) * 0.5;
    assert.ok(Math.abs(deskCenterX) < 10, `overview bounds should be centered around x=0, got ${deskCenterX}`);

    // Verify no overlapping overview clusters
    for (let i = 0; i < desk.clusters.length; i++) {
      for (let j = i + 1; j < desk.clusters.length; j++) {
        const a = desk.clusters[i];
        const b = desk.clusters[j];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        assert.ok(dist >= a.radius + b.radius, `clusters ${i} and ${j} must not overlap`);
      }
    }

    // Mobile portrait 360x560 -> adapts to taller layout
    const mob = computeClusterOverviewLayout(
      commRes.communities,
      nodes,
      edges,
      commRes.communityByNodeId,
      360,
      560
    );
    assert.ok(mob.bounds.height > mob.bounds.width * 0.9, 'mobile layout should adapt vertically');

    // Level 2 Expanded Cluster layout
    const firstComm = commRes.communities[0];
    const members = nodes.filter((n) => firstComm.memberKpIds.includes(n.id));
    const expanded = computeExpandedClusterLayout(firstComm, members, edges, commRes.bridgeNodeIds, 1200, 640);
    assert.equal(expanded.nodes.length, members.length);
    for (const pn of expanded.nodes) {
      assert.ok(Number.isFinite(pn.x) && Number.isFinite(pn.y));
    }
  });

  it('4. Viewport manager rejects stale 44% shrunk / left-shifted prefs and centers cleanly', () => {
    const bounds = { minX: -480, maxX: 480, minY: -260, maxY: 260, width: 960, height: 520 };
    const ideal = computeCenteredViewport(bounds, 1100, 640);
    assert.ok(ideal.scale >= 0.85 && ideal.scale <= 1.18, `expected readable scale ~0.9-1.1, got ${ideal.scale}`);
    assert.ok(Math.abs(ideal.x - 550) < 2, 'centered viewport X must align with canvas center');

    // Stale legacy 44% shrunk viewport must be rejected
    const staleSmall = { x: 260, y: 280, scale: 0.44 };
    assert.equal(isViewportCompatibleWithBounds(staleSmall, bounds, 1100, 640), false);

    // Off-screen left-shifted viewport must be rejected
    const shiftedLeft = { x: 100, y: 320, scale: ideal.scale };
    assert.equal(isViewportCompatibleWithBounds(shiftedLeft, bounds, 1100, 640), false);

    // Slight user pan around center must be accepted
    const slightPan = { x: ideal.x + 40, y: ideal.y - 25, scale: ideal.scale * 1.15 };
    assert.equal(isViewportCompatibleWithBounds(slightPan, bounds, 1100, 640), true);
  });

  it('5. Student header omits technical metrics & admin tools; renderer enforces >=12px screen-space typography', () => {
    const root = process.cwd();
    const headerSrc = fs.readFileSync(path.join(root, 'src/features/mastery/components/ConstellationHeader.tsx'), 'utf8');
    const rendererSrc = fs.readFileSync(path.join(root, 'src/features/mastery/graph/constellationRenderer.ts'), 'utf8');

    assert.ok(!headerSrc.includes('Louvain'), 'student header must not expose Louvain');
    assert.ok(!headerSrc.includes('modularity'), 'student header must not expose modularity Q');
    assert.ok(!headerSrc.includes('显示超纲'), 'student header must not expose out-of-scope toggle');
    assert.ok(!headerSrc.includes('AI 补充关系'), 'student header must not expose AI extraction');
    assert.ok(rendererSrc.includes('Math.max(14, Math.min(16'), 'cluster overview title must stay 14-16px');
    assert.ok(rendererSrc.includes('Math.max(12, Math.min(15'), 'KP node labels must never drop below 12px');

    // Deduplication check
    const dupComms = [
      {
        communityId: 'c1',
        index: 0,
        label: '网络层',
        customLabel: null,
        isAutoLabel: true,
        colorIndex: 0,
        memberKpIds: ['a'],
        totalKps: 1,
        litKps: 0,
        practicedKps: 0,
        masteredKps: 0,
        mustExamCount: 1,
        weakCount: 0,
        avgMastery: 0,
        topKeywords: [],
      },
      {
        communityId: 'c2',
        index: 1,
        label: '网络层',
        customLabel: null,
        isAutoLabel: true,
        colorIndex: 1,
        memberKpIds: ['b'],
        totalKps: 1,
        litKps: 0,
        practicedKps: 0,
        masteredKps: 0,
        mustExamCount: 1,
        weakCount: 0,
        avgMastery: 0,
        topKeywords: [],
      },
    ];
    deduplicateClusterLabels(
      dupComms,
      new Map([
        ['a', makeNode('a', '子网划分')],
        ['b', makeNode('b', '路由协议')],
      ])
    );
    assert.notEqual(dupComms[0].label, dupComms[1].label);
  });

  it('6. Large-screen 1080P / 2K / 4K / Retina canvas metrics remove 1100px cap while respecting GPU pixel budget & exact coordinate mapping', () => {
    const cases = [
      { label: '1080P 1x', w: 1920, h: 1000, dpr: 1 },
      { label: '2K 1x fullscreen', w: 2560, h: 1360, dpr: 1 },
      { label: '2K 2x Retina fullscreen', w: 2560, h: 1360, dpr: 2 },
      { label: '4K 1.5x browser zoom fullscreen', w: 3840, h: 2060, dpr: 1.5 },
      { label: '4K 2x Retina fullscreen', w: 3840, h: 2060, dpr: 2 },
      { label: 'Mobile 3x Retina', w: 390, h: 680, dpr: 3 },
    ];

    for (const c of cases) {
      const m = computeCanvasBackingMetrics(c.w, c.h, c.dpr);
      assert.equal(m.width, c.w, `${c.label}: logical CSS width must match exact container width`);
      assert.equal(m.height, c.h, `${c.label}: logical CSS height must NOT be clamped at 1100px`);
      assert.ok(m.pixelWidth <= CANVAS_MAX_EDGE_PX, `${c.label}: pixelWidth within GPU edge budget`);
      assert.ok(m.pixelHeight <= CANVAS_MAX_EDGE_PX, `${c.label}: pixelHeight within GPU edge budget`);
      assert.ok(
        m.pixelWidth * m.pixelHeight <= CANVAS_MAX_TOTAL_PIXELS * 1.01,
        `${c.label}: total pixels within GPU memory budget`
      );
      assert.ok(Math.abs(m.scaleX - m.pixelWidth / m.width) < 1e-6);
      assert.ok(Math.abs(m.scaleY - m.pixelHeight / m.height) < 1e-6);
    }

    // Exact client -> logical coordinate conversion under 4K fullscreen & CSS scaling
    const pt4k = clientToLogicalCanvasPoint(
      { left: 12, top: 76, width: 3816, height: 2060 },
      1920,
      1800,
      3816,
      2060
    );
    assert.equal(pt4k.x, 1908);
    assert.equal(pt4k.y, 1724);

    // Fractional browser zoom CSS rect vs rounded logical dimensions still maps accurately
    const ptZoomed = clientToLogicalCanvasPoint(
      { left: 10, top: 20, width: 1000.5, height: 500.25 },
      510.25,
      270.125,
      1001,
      500
    );
    assert.ok(Math.abs(ptZoomed.x - 500.5) < 0.5);
    assert.ok(Math.abs(ptZoomed.y - 250) < 0.5);
  });

  it('7. Unified Pointer Events gesture machine prevents pinch/pan conflicts, accidental clicks, and stuck states on cancel', () => {
    const vp0 = { x: 400, y: 300, scale: 1.0 };

    // A) Single tap emits click
    const stTap = createGestureState();
    gesturePointerDown(stTap, 1, { x: 200, y: 150 }, vp0);
    const tapMove = gesturePointerMove(stTap, 1, { x: 202, y: 151 }, vp0);
    assert.equal(tapMove.kind, 'none');
    const tapUp = gesturePointerUp(stTap, 1, { x: 202, y: 151 });
    assert.equal(tapUp.shouldEmitClick, true);
    assert.equal(stTap.mode, 'idle');

    // B) Single-finger pan moves viewport & does NOT emit click
    const stPan = createGestureState();
    gesturePointerDown(stPan, 1, { x: 200, y: 150 }, vp0);
    const panMove = gesturePointerMove(stPan, 1, { x: 260, y: 180 }, vp0);
    assert.equal(panMove.kind, 'viewport');
    if (panMove.kind === 'viewport') {
      assert.equal(panMove.viewport.x, 460);
      assert.equal(panMove.viewport.y, 330);
    }
    const panUp = gesturePointerUp(stPan, 1, { x: 260, y: 180 });
    assert.equal(panUp.shouldEmitClick, false);
    assert.equal(panUp.shouldPersistViewport, true);
    assert.equal(stPan.mode, 'idle');

    // C) Two-finger pinch suspends single drag, scales smoothly, enters cooldown when 1 finger lifts, and NEVER emits accidental cluster click!
    const stPinch = createGestureState();
    gesturePointerDown(stPinch, 10, { x: 150, y: 200 }, vp0, { nodeId: 'kp1', x: 0, y: 0 });
    assert.equal(stPinch.mode, 'single_node');
    const secondDown = gesturePointerDown(stPinch, 11, { x: 250, y: 200 }, vp0);
    assert.equal(secondDown.enteredPinch, true);
    assert.equal(stPinch.mode, 'pinch');
    assert.equal(stPinch.nodeId, null, '2nd finger must suspend node drag immediately');

    // Spread fingers from 100px apart to 160px apart -> scale 1.0 -> 1.6
    const pinchMove = gesturePointerMove(stPinch, 11, { x: 310, y: 200 }, vp0);
    assert.equal(pinchMove.kind, 'viewport');
    if (pinchMove.kind === 'viewport') {
      assert.ok(Math.abs(pinchMove.viewport.scale - 1.6) < 0.01);
    }

    // Lift finger 11 while finger 10 still down -> pinch_cooldown, zero click, zero jump on move
    const up1 = gesturePointerUp(stPinch, 11, { x: 310, y: 200 });
    assert.equal(up1.shouldEmitClick, false);
    assert.equal(stPinch.mode, 'pinch_cooldown');
    const strayMove = gesturePointerMove(stPinch, 10, { x: 155, y: 205 }, vp0);
    assert.equal(strayMove.kind, 'none', 'remaining finger during pinch_cooldown must not pan or jump');

    // Lift final finger 10 -> resets cleanly to idle, persists viewport, NO accidental click!
    const up2 = gesturePointerUp(stPinch, 10, { x: 155, y: 205 });
    assert.equal(up2.shouldEmitClick, false);
    assert.equal(up2.shouldPersistViewport, true);
    assert.equal(stPinch.mode, 'idle');

    // Subsequent single tap after pinch works normally
    gesturePointerDown(stPinch, 12, { x: 180, y: 180 }, vp0);
    const tapAfterPinch = gesturePointerUp(stPinch, 12, { x: 180, y: 180 });
    assert.equal(tapAfterPinch.shouldEmitClick, true);

    // D) pointercancel / lostpointercapture clears stuck state without accidental click
    const stCancel = createGestureState();
    gesturePointerDown(stCancel, 20, { x: 100, y: 100 }, vp0);
    gesturePointerMove(stCancel, 20, { x: 140, y: 120 }, vp0);
    const cancelRes = gesturePointerCancel(stCancel, 20);
    assert.equal(cancelRes.shouldPersistViewport, true);
    assert.equal(stCancel.mode, 'idle');
    assert.equal(stCancel.activePointers.size, 0);
  });

  it('8. Code structure & hygiene: no 1100px cap, no Touch/Pointer mixing, and KnowledgeConstellationView cleanly decomposed', () => {
    const root = process.cwd();
    const viewSrc = fs.readFileSync(
      path.join(root, 'src/features/mastery/components/KnowledgeConstellationView.tsx'),
      'utf8'
    );
    const stageSrc = fs.readFileSync(
      path.join(root, 'src/features/mastery/components/ConstellationCanvasStage.tsx'),
      'utf8'
    );
    const sizeHookSrc = fs.readFileSync(
      path.join(root, 'src/features/mastery/hooks/useCanvasViewportSize.ts'),
      'utf8'
    );
    const gestureHookSrc = fs.readFileSync(
      path.join(root, 'src/features/mastery/hooks/useGraphGestures.ts'),
      'utf8'
    );
    const dataHookSrc = fs.readFileSync(
      path.join(root, 'src/features/mastery/hooks/useConstellationData.ts'),
      'utf8'
    );

    assert.ok(!viewSrc.includes('Math.min(1100'), 'must not clamp logical canvas height at 1100px');
    assert.ok(!sizeHookSrc.includes('1100'), 'size hook must not impose 1100px cap');
    assert.ok(!stageSrc.includes('onTouchStart') && !viewSrc.includes('onTouchStart'), 'must use unified Pointer Events without TouchEvent conflict');
    assert.ok(gestureHookSrc.includes('onPointerCancel') && gestureHookSrc.includes('onLostPointerCapture'), 'must handle pointercancel and lostpointercapture');
    assert.ok(dataHookSrc.includes("'unmeasured'"), 'aspectBucket must distinguish unmeasured canvasMetrics so initial mount computes layout immediately');
    assert.ok(stageSrc.includes('lg:flex-1') && stageSrc.includes('dvh'), 'non-fullscreen stage must not use flex-1 in mobile flex-col and must cap height by dvh for mobile landscape');
    assert.ok(viewSrc.split('\n').length < 750, `KnowledgeConstellationView should stay modular (<750 lines, got ${viewSrc.split('\n').length})`);
  });
});
