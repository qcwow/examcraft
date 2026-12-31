import type { KpGraphCommunity, KpGraphEdge, KpGraphNode } from '../../../shared/types';
import { buildCleanClusterLabel, cleanChapterTopic, cleanKnowledgeTitle, deduplicateClusterLabels } from './clusterNaming';

export interface CommunityDetectionResult {
  method: 'louvain' | 'chapter_fallback';
  resolution: number;
  modularity: number;
  communities: KpGraphCommunity[];
  communityByNodeId: Map<string, KpGraphCommunity>;
  bridgeNodeIds: Set<string>;
}

/**
 * Deterministic Weighted Louvain Community Detection (Blondel et al.) with configurable resolution γ.
 * - Uses real weighted knowledge relations (prerequisite, confusable, Association Strength co-occurrence,
 *   verified terminology overlap, and soft intra-chapter affinity).
 * - Automatically falls back to chapter grouping when edge data is too sparse, labeling the mode honestly.
 * - Extracts concise CiteSpace-style `#0/#1/...` theme labels from core/central KPs and respects admin renames.
 */
export function detectKnowledgeCommunities(
  nodes: KpGraphNode[],
  edges: KpGraphEdge[],
  options?: {
    resolution?: number;
    minEdgeStrength?: number;
    customLabels?: Record<string, string>;
  }
): CommunityDetectionResult {
  const resolution = Math.max(0.4, Math.min(2.4, options?.resolution ?? 1.05));
  const minEdgeStrength = Math.max(0, Math.min(0.95, options?.minEdgeStrength ?? 0));
  const customLabels = options?.customLabels || {};

  if (nodes.length === 0) {
    return {
      method: 'chapter_fallback',
      resolution,
      modularity: 0,
      communities: [],
      communityByNodeId: new Map(),
      bridgeNodeIds: new Set(),
    };
  }

  // Stable node ordering for 100% deterministic clustering
  const sortedNodes = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const nodeIdxById = new Map<string, number>();
  sortedNodes.forEach((n, idx) => nodeIdxById.set(n.id, idx));

  const nCount = sortedNodes.length;
  const adj: Array<Map<number, number>> = Array.from({ length: nCount }, () => new Map());
  const rawAdj: Array<Map<number, number>> = Array.from({ length: nCount }, () => new Map());

  const addUndirectedWeight = (mapArr: Array<Map<number, number>>, u: number, v: number, w: number) => {
    if (u === v || w <= 0) return;
    mapArr[u].set(v, (mapArr[u].get(v) || 0) + w);
    mapArr[v].set(u, (mapArr[v].get(u) || 0) + w);
  };

  let semanticEdgeCount = 0;
  for (const e of edges) {
    if (e.strength < minEdgeStrength) continue;
    const u = nodeIdxById.get(e.sourceKpId);
    const v = nodeIdxById.get(e.targetKpId);
    if (u === undefined || v === undefined || u === v) continue;
    // Strong prerequisite / confusable / co-occurrence edges carry high clustering weight
    const typeBoost =
      e.relationType === 'prerequisite' || e.relationType === 'followup'
        ? 1.35
        : e.relationType === 'confusable'
          ? 1.25
          : e.sourceBasis === 'cooccurrence'
            ? 1.2
            : e.relationType === 'cross_chapter'
              ? 0.85
              : 1.0;
    const w = Math.max(0.05, e.strength * typeBoost);
    addUndirectedWeight(adj, u, v, w);
    addUndirectedWeight(rawAdj, u, v, e.strength);
    if (e.sourceBasis !== 'textbook_order') semanticEdgeCount += 1;
  }

  // Decide whether we have enough real relational signal for Louvain or should fall back to chapter grouping
  const totalRealEdges = edges.filter((e) => e.strength >= minEdgeStrength && nodeIdxById.has(e.sourceKpId) && nodeIdxById.has(e.targetKpId)).length;
  const useLouvain = nCount >= 4 && (semanticEdgeCount >= 2 || totalRealEdges >= Math.max(3, Math.floor(nCount * 0.45)));

  let communityOf: number[];
  let method: 'louvain' | 'chapter_fallback' = useLouvain ? 'louvain' : 'chapter_fallback';
  let modularity = 0;

  if (!useLouvain) {
    // Graceful chapter fallback when a new course has very few relations
    const chapMap = new Map<string, number>();
    communityOf = sortedNodes.map((n) => {
      const key = n.clusterId || 'unassigned';
      if (!chapMap.has(key)) chapMap.set(key, chapMap.size);
      return chapMap.get(key)!;
    });
  } else {
    // Add gentle intra-chapter affinity ONLY so disconnected/sparse chapter siblings stay coherent
    // without overriding stronger cross-chapter semantic communities
    const byChapter = new Map<string, number[]>();
    sortedNodes.forEach((n, idx) => {
      if (n.clusterId && n.clusterId !== 'unassigned') {
        const arr = byChapter.get(n.clusterId) || [];
        arr.push(idx);
        byChapter.set(n.clusterId, arr);
      }
    });
    for (const members of byChapter.values()) {
      if (members.length < 2 || members.length > 24) continue;
      for (let i = 0; i < members.length - 1; i++) {
        const u = members[i];
        const v = members[i + 1];
        if (!adj[u].has(v)) {
          addUndirectedWeight(adj, u, v, 0.14);
        }
      }
    }

    const louvain = runLouvainModularity(nCount, adj, resolution);
    communityOf = louvain.communityOf;
    modularity = louvain.modularity;

    // If Louvain collapsed everything into 1 single mega-community while multiple chapters exist,
    // retry with a slightly higher resolution to reveal sub-themes naturally
    const distinctCount = new Set(communityOf).size;
    if (distinctCount === 1 && nCount >= 8 && byChapter.size >= 2) {
      const retry = runLouvainModularity(nCount, adj, Math.min(2.4, resolution * 1.45));
      if (new Set(retry.communityOf).size > 1) {
        communityOf = retry.communityOf;
        modularity = retry.modularity;
      }
    }
  }

  // Group nodes by community ID and sort communities deterministically (largest / highest exam weight first)
  const grouped = new Map<number, KpGraphNode[]>();
  sortedNodes.forEach((n, idx) => {
    const cid = communityOf[idx];
    const arr = grouped.get(cid) || [];
    arr.push(n);
    grouped.set(cid, arr);
  });

  // Merge tiny 1-node isolated fragments into their strongest related community (edge > shared chapter > keyword overlap)
  // while keeping all underlying KP IDs, edges, and personal mastery data completely intact.
  const extractTokens = (node: KpGraphNode): Set<string> => {
    const clean = cleanKnowledgeTitle(node.name).toLowerCase();
    const tokens = new Set<string>();
    const ascii = clean.match(/[a-z0-9]{2,}/g) || [];
    for (const t of ascii) tokens.add(t);
    const zhChunks = clean.match(/[\u4e00-\u9fff]{2,}/g) || [];
    for (const chunk of zhChunks) {
      if (chunk.length <= 4) tokens.add(chunk);
      else {
        for (let k = 0; k <= chunk.length - 2; k += 2) {
          tokens.add(chunk.slice(k, k + 2));
        }
      }
    }
    return tokens;
  };

  const singleNodeEntries = Array.from(grouped.entries()).filter(([, m]) => m.length === 1);
  if (singleNodeEntries.length > 0 && grouped.size > 4) {
    for (const [cid, members] of singleNodeEntries) {
      if (!grouped.has(cid) || grouped.size <= 4) break;
      const lone = members[0];
      const u = nodeIdxById.get(lone.id)!;
      let bestTargetCid: number | null = null;
      let bestScore = 0;

      // 1) Strongest graph edge to another community
      for (const [v, w] of adj[u].entries()) {
        const tCid = communityOf[v];
        if (tCid !== cid && grouped.has(tCid) && w > bestScore) {
          bestScore = w;
          bestTargetCid = tCid;
        }
      }

      // 2) If disconnected, check shared chapter or keyword affinity so visual map isn't fragmented into tiny 1-node islands
      if (bestTargetCid === null) {
        const loneCh = cleanChapterTopic(lone.chapterTitle);
        const loneTokens = extractTokens(lone);
        for (const [candCid, candMembers] of grouped.entries()) {
          if (candCid === cid || candMembers.length === 0) continue;
          let score = 0;
          if (loneCh) {
            const sameCh = candMembers.filter((m) => cleanChapterTopic(m.chapterTitle) === loneCh).length;
            if (sameCh > 0) score += 2 + sameCh / candMembers.length;
          }
          if (loneTokens.size > 0) {
            let overlap = 0;
            for (const m of candMembers) {
              const mt = extractTokens(m);
              for (const t of loneTokens) {
                if (mt.has(t)) overlap += 1;
              }
            }
            score += overlap * 0.45;
          }
          if (score > bestScore && score >= 0.45) {
            bestScore = score;
            bestTargetCid = candCid;
          }
        }
      }

      if (bestTargetCid !== null && grouped.has(bestTargetCid)) {
        grouped.get(bestTargetCid)!.push(lone);
        grouped.delete(cid);
        communityOf[u] = bestTargetCid;
      }
    }
  }

  const orderedGroups = Array.from(grouped.values()).sort((a, b) => {
    const scoreA = a.length * 2 + a.filter((x) => x.isMustExam).length;
    const scoreB = b.length * 2 + b.filter((x) => x.isMustExam).length;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a[0].id.localeCompare(b[0].id);
  });

  // Build KpGraphCommunity objects with CiteSpace-style auto-extracted labels
  const communities: KpGraphCommunity[] = [];
  const communityByNodeId = new Map<string, KpGraphCommunity>();

  orderedGroups.forEach((members, index) => {
    // Compute stable anchor key from the highest-importance core KP so custom admin labels stay attached!
    const rankedMembers = [...members].sort(
      (a, b) =>
        (b.importanceWeight || 0) - (a.importanceWeight || 0) ||
        (b.weightedDegree || 0) - (a.weightedDegree || 0) ||
        b.linkedQuestionCount - a.linkedQuestionCount ||
        a.id.localeCompare(b.id)
    );
    const coreAnchor = rankedMembers[0];
    const communityId = `comm:${coreAnchor.id}`;
    const customLabel = customLabels[communityId] || customLabels[`comm-idx-${index}`] || null;
    const autoLabel = buildCleanClusterLabel(rankedMembers, null);
    const topKeywords = rankedMembers.slice(0, 4).map((m) => cleanKnowledgeTitle(m.name));

    const totalKps = members.length;
    const litKps = members.filter((m) => m.isLit).length;
    const practicedKps = members.filter((m) => m.distinctQuestionsPracticed > 0).length;
    const masteredKps = members.filter((m) => m.lightingStage === 'basic_mastery' || m.lightingStage === 'proficient').length;
    const mustExamCount = members.filter((m) => m.isMustExam).length;
    const weakCount = members.filter((m) => m.isWeak).length;
    const avgMastery = totalKps > 0 ? Math.round(members.reduce((s, m) => s + m.masteryLevel, 0) / totalKps) : 0;

    const comm: KpGraphCommunity = {
      communityId,
      index,
      label: customLabel || autoLabel,
      customLabel,
      isAutoLabel: !customLabel,
      colorIndex: index,
      memberKpIds: rankedMembers.map((m) => m.id),
      totalKps,
      litKps,
      practicedKps,
      masteredKps,
      mustExamCount,
      weakCount,
      avgMastery,
      topKeywords,
    };
    communities.push(comm);
    for (const m of members) {
      communityByNodeId.set(m.id, comm);
    }
  });

  deduplicateClusterLabels(communities, new Map(sortedNodes.map((n) => [n.id, n])));

  // Detect bridge nodes (high cross-community connectivity linking >= 2 communities)
  const bridgeNodeIds = new Set<string>();
  for (let u = 0; u < nCount; u++) {
    const node = sortedNodes[u];
    const ownComm = communityByNodeId.get(node.id);
    if (!ownComm) continue;
    let totalW = 0;
    let crossW = 0;
    const neighborComms = new Set<string>();
    for (const [v, w] of rawAdj[u].entries()) {
      totalW += w;
      const nbComm = communityByNodeId.get(sortedNodes[v].id);
      if (nbComm && nbComm.communityId !== ownComm.communityId) {
        crossW += w;
        neighborComms.add(nbComm.communityId);
      }
    }
    if (neighborComms.size >= 1 && totalW > 0 && crossW / totalW >= 0.34 && (rawAdj[u].size >= 2 || neighborComms.size >= 2)) {
      bridgeNodeIds.add(node.id);
    }
  }

  return {
    method,
    resolution,
    modularity: Math.round(modularity * 1000) / 1000,
    communities,
    communityByNodeId,
    bridgeNodeIds,
  };
}

/**
 * Core weighted Multi-Level Louvain (Phase 1 local moving + Phase 2 community coarsening).
 * Deterministic, fast O(E * passes), produces true macro-level semantic communities instead of tiny chains.
 */
function runLouvainModularity(
  n: number,
  adj: Array<Map<number, number>>,
  resolution: number
): { communityOf: number[]; modularity: number } {
  const origDeg = new Float64Array(n);
  let origTwoM = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (const w of adj[i].values()) s += w;
    origDeg[i] = s;
    origTwoM += s;
  }
  if (origTwoM <= 1e-9) {
    return { communityOf: Array.from({ length: n }, (_, i) => i), modularity: 0 };
  }

  // Track mapping from each original node -> current supernode
  let nodeToSuper = Array.from({ length: n }, (_, i) => i);
  let curN = n;
  let curAdj = adj;
  let curSelfLoop = new Float64Array(n);

  for (let level = 0; level < 4; level++) {
    const deg = new Float64Array(curN);
    let twoM = 0;
    for (let i = 0; i < curN; i++) {
      let s = curSelfLoop[i];
      for (const w of curAdj[i].values()) s += w;
      deg[i] = s;
      twoM += s;
    }
    if (twoM <= 1e-9) break;

    const comm = Array.from({ length: curN }, (_, i) => i);
    const totWeight = new Float64Array(curN);
    for (let i = 0; i < curN; i++) totWeight[i] = deg[i];

    let totalMovedThisLevel = 0;
    for (let pass = 0; pass < 16; pass++) {
      let moved = 0;
      for (let u = 0; u < curN; u++) {
        const curC = comm[u];
        const ku = deg[u];
        if (ku === 0) continue;

        const neighCommW = new Map<number, number>();
        for (const [v, w] of curAdj[u].entries()) {
          if (v === u) continue;
          const cv = comm[v];
          neighCommW.set(cv, (neighCommW.get(cv) || 0) + w);
        }

        totWeight[curC] -= ku;
        const curIn = neighCommW.get(curC) || 0;
        let bestC = curC;
        let bestGain = curIn - (resolution * totWeight[curC] * ku) / twoM;

        for (const [candC, kIn] of neighCommW.entries()) {
          if (candC === curC) continue;
          const gain = kIn - (resolution * totWeight[candC] * ku) / twoM;
          if (gain > bestGain + 1e-9) {
            bestGain = gain;
            bestC = candC;
          }
        }

        comm[u] = bestC;
        totWeight[bestC] += ku;
        if (bestC !== curC) {
          moved += 1;
          totalMovedThisLevel += 1;
        }
      }
      if (moved === 0) break;
    }

    // Compact community IDs at this level
    const remap = new Map<number, number>();
    const compacted = comm.map((c) => {
      if (!remap.has(c)) remap.set(c, remap.size);
      return remap.get(c)!;
    });
    const nextN = remap.size;

    // Update original node -> supernode mapping
    nodeToSuper = nodeToSuper.map((s) => compacted[s]);

    if (totalMovedThisLevel === 0 || nextN >= curN || nextN <= 1) break;

    // Phase 2: Coarsen graph into supernodes for next hierarchy pass
    const nextAdj: Array<Map<number, number>> = Array.from({ length: nextN }, () => new Map());
    const nextSelfLoop = new Float64Array(nextN);
    for (let u = 0; u < curN; u++) {
      const cu = compacted[u];
      nextSelfLoop[cu] += curSelfLoop[u];
      for (const [v, w] of curAdj[u].entries()) {
        const cv = compacted[v];
        if (cu === cv) {
          nextSelfLoop[cu] += w;
        } else {
          nextAdj[cu].set(cv, (nextAdj[cu].get(cv) || 0) + w);
        }
      }
    }

    curN = nextN;
    curAdj = nextAdj;
    curSelfLoop = nextSelfLoop;
  }

  // Compute true modularity Q on the original graph
  let q = 0;
  for (let u = 0; u < n; u++) {
    for (const [v, w] of adj[u].entries()) {
      if (nodeToSuper[u] === nodeToSuper[v]) {
        q += w - (resolution * origDeg[u] * origDeg[v]) / origTwoM;
      }
    }
  }
  const modularity = q / origTwoM;

  return { communityOf: nodeToSuper, modularity };
}
