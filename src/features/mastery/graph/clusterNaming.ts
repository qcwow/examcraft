import type { KpGraphCommunity, KpGraphNode } from '../../../shared/types';

/**
 * Clean, deterministic topic naming for Knowledge Constellation clusters & KPs.
 * - Strips exam-question prefixes (`【计算7】`, `【选择6】`, `[大题2]`), chapter numbering
 *   (`第4章：`, `4.2-4.3 `), table references (`表3.2`), and parenthetical exam tags.
 * - Never truncates mid-word (e.g. avoids `ARP、ICMP、N` or `路由表分组转发与最长`).
 * - Zero paid AI calls; reuses existing KP names, chapter titles, and admin custom labels.
 */

const EXAM_PREFIX_RE =
  /^(?:[【\[](?:计算|选择|单选|多选|判断|填空|简答|分析|应用|大题|综合|证明|建模|编程|必考|高频|核心|重点|难点|仅客观题)[^】\]]*[】\]]\s*)+/g;

const TRAILING_EXAM_TAG_RE =
  /(?:[【\[](?:仅客观题|必考|高频|重点|AB卷[^】\]]*)[】\]]|[（(][^）)]*(?:必考|高频|大题|客观题|重点|例\s*\d|AB卷|未归章)[^）)]*[）)])\s*$/g;

const CHAPTER_PREFIX_RE =
  /^第\s*[0-9一二三四五六七八九十百]+\s*章[：:\s·\-—]*/;

const SECTION_NUM_RE =
  /^(?:\d+(?:\.\d+)*(?:\s*[-~～]\s*\d+(?:\.\d+)*)?|表\s*\d+(?:\.\d+)?)\s*[：:、.．]?\s*/;

const CHAPTER_PART_SUFFIX_RE =
  /\s*[·•\-—]\s*第\s*[0-9一二三四五六七八九十]+\s*部分\s*$/;

const NOISE_PHRASES = new Set([
  '概述',
  '总论',
  '导论',
  '简介',
  '三个基本问题',
  '基本概念',
  '应用举例',
  '待归类知识点',
  '未归类',
  '其他',
]);

/** Clean a raw KP or chapter title for human-readable display without exam/numbering noise. */
export function cleanKnowledgeTitle(raw: string): string {
  let s = String(raw || '').trim();
  if (!s) return '';

  // Strip leading `#6 ` if ever present in custom or legacy labels
  s = s.replace(/^#\d+\s+/, '');
  // Strip exam type / question-number prefixes like `【计算7】`, `【选择6】`
  s = s.replace(EXAM_PREFIX_RE, '').trim();
  // Strip chapter / section / table prefixes
  s = s.replace(CHAPTER_PREFIX_RE, '').trim();
  s = s.replace(SECTION_NUM_RE, '').trim();
  // Strip trailing exam tags and chapter part suffixes
  s = s.replace(TRAILING_EXAM_TAG_RE, '').trim();
  s = s.replace(CHAPTER_PART_SUFFIX_RE, '').trim();
  // Collapse whitespace
  s = s.replace(/\s+/g, ' ').trim();
  // Remove leading punctuation left over after stripping
  s = s.replace(/^[：:、,，.．\-—·]+/, '').trim();
  // Remove trailing dangling conjunctions/punctuation
  s = s.replace(/[：:、,，.．\-—·与及和]+$/, '').trim();

  return s || String(raw || '').trim();
}

/** Clean a chapter title (e.g. `第4章 网络层 · 第 1 部分` -> `网络层`). */
export function cleanChapterTopic(chapterTitle: string | null | undefined): string {
  const raw = String(chapterTitle || '').trim();
  if (!raw || raw === '待归类知识点' || raw === '无章') return '';
  let s = raw
    .replace(CHAPTER_PREFIX_RE, '')
    .replace(CHAPTER_PART_SUFFIX_RE, '')
    .replace(/本章导读$/g, '')
    .replace(/\*+$/g, '')
    .trim();
  s = s.replace(SECTION_NUM_RE, '').trim();
  return s;
}

/**
 * Split a long cleaned title into semantic clauses and join the first 1-2 complete clauses
 * within `maxLen` characters so we NEVER chop mid-word (e.g. `ARP、ICMP、N`).
 */
export function fitNaturalPhrase(cleaned: string, maxLen = 13): string {
  const noParens = cleaned.replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, ' ').trim();
  const base = noParens.length >= 2 ? noParens : cleaned;
  if (base.length <= maxLen) return base;

  // Split by natural Chinese/English topic separators
  const clauses = base
    .split(/[、，,/]|(?:\s*[与及和]\s*)/)
    .map((c) => c.trim())
    .filter((c) => c.length >= 2);

  if (clauses.length >= 2) {
    const first = clauses[0];
    const second = clauses[1];
    const pair = `${first}与${second}`;
    if (pair.length <= maxLen) return pair;
    if (first.length <= maxLen) return first;
  }

  if (clauses.length >= 1 && clauses[0].length <= maxLen) {
    return clauses[0];
  }

  // Last resort: trim cleanly at word/char boundary without leaving dangling punctuation
  const cut = base.slice(0, maxLen).replace(/[、，,与及和的\s\-—:：/]+$/, '');
  return cut.length >= 2 ? cut : base.slice(0, maxLen);
}

/**
 * Extract a natural, student-friendly knowledge topic name for a cluster.
 * Reuses admin `customLabel` first, then dominant chapter + core KP concepts.
 */
export function buildCleanClusterLabel(
  rankedMembers: KpGraphNode[],
  customLabel?: string | null
): string {
  if (customLabel && customLabel.trim()) {
    return customLabel.trim().replace(/^#\d+\s+/, '');
  }
  if (rankedMembers.length === 0) return '核心知识专题';

  // 1. Evaluate clean chapter consensus across cluster members
  const chapterCounts = new Map<string, number>();
  let chapterMemberCount = 0;
  for (const m of rankedMembers) {
    const ch = cleanChapterTopic(m.chapterTitle);
    if (ch && !NOISE_PHRASES.has(ch)) {
      chapterCounts.set(ch, (chapterCounts.get(ch) || 0) + (m.isMustExam ? 2 : 1));
      chapterMemberCount += 1;
    }
  }
  let dominantChapter = '';
  let dominantWeight = 0;
  let totalWeight = 0;
  for (const [ch, w] of chapterCounts.entries()) {
    totalWeight += w;
    if (w > dominantWeight) {
      dominantWeight = w;
      dominantChapter = ch;
    }
  }
  const hasStrongChapter =
    Boolean(dominantChapter) &&
    chapterMemberCount >= 1 &&
    dominantWeight / Math.max(1, totalWeight) >= 0.6;

  // 2. Collect clean phrases from top members (prefer non-exam-prefixed must-exam titles)
  const prioritized = [...rankedMembers].sort((a, b) => {
    const aHasExamPrefix = EXAM_PREFIX_RE.test(a.name) ? 1 : 0;
    EXAM_PREFIX_RE.lastIndex = 0;
    const bHasExamPrefix = EXAM_PREFIX_RE.test(b.name) ? 1 : 0;
    EXAM_PREFIX_RE.lastIndex = 0;
    const scoreA =
      (a.isMustExam ? 3 : 0) +
      (a.importanceWeight || 0) * 2 +
      (aHasExamPrefix ? -0.45 : 0.35);
    const scoreB =
      (b.isMustExam ? 3 : 0) +
      (b.importanceWeight || 0) * 2 +
      (bHasExamPrefix ? -0.45 : 0.35);
    return scoreB - scoreA;
  });

  const cleanPhrases: string[] = [];
  for (const m of prioritized) {
    const cleaned = cleanKnowledgeTitle(m.name);
    if (cleaned && !NOISE_PHRASES.has(cleaned)) {
      cleanPhrases.push(cleaned);
    }
  }

  // Extract atomic sub-concepts to discover the most representative 1-2 concepts in the cluster
  const conceptScore = new Map<string, number>();
  prioritized.forEach((m, idx) => {
    const cleaned = cleanKnowledgeTitle(m.name);
    const weight = (m.isMustExam ? 2.4 : 1.2) / (1 + idx * 0.25);
    const parts = cleaned
      .replace(/[（(][^）)]*[）)]/g, '')
      .split(/[、，,/]|(?:\s*[与及和]\s*)/)
      .map((p) => p.trim())
      .filter((p) => p.length >= 2 && p.length <= 12 && !NOISE_PHRASES.has(p));
    for (const part of parts) {
      conceptScore.set(part, (conceptScore.get(part) || 0) + weight);
    }
  });

  const topConcepts = Array.from(conceptScore.entries())
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)
    .map(([term]) => term);

  // If this cluster represents a clean single-chapter large topic (e.g. "线性表与链表")
  if (hasStrongChapter && dominantChapter.length >= 4 && dominantChapter.length <= 13) {
    // Check if top concepts belong tightly to a sub-topic inside a broad chapter (like "网络层")
    const isBroadChapter = dominantChapter.length <= 4; // e.g. 物理层, 网络层, 传输层, 应用层
    if (!isBroadChapter) {
      return dominantChapter;
    }
    // For broad chapters like "网络层", pair with top distinguishing concept if concise
    const sub = topConcepts.find(
      (c) => !c.includes(dominantChapter) && !dominantChapter.includes(c) && c.length <= 8
    );
    if (sub) {
      const joined = `${dominantChapter} · ${sub}`;
      if (joined.length <= 14) return joined;
    }
    return dominantChapter;
  }

  // Otherwise pick the cleanest top 1-2 distinct concepts
  if (topConcepts.length >= 2) {
    const c1 = topConcepts[0];
    const c2 = topConcepts.find(
      (c) => c !== c1 && !c.includes(c1) && !c1.includes(c)
    );
    if (c2) {
      const combined = `${c1}与${c2}`;
      if (combined.length <= 13) return combined;
    }
    if (c1.length <= 13) return c1;
  }

  if (cleanPhrases.length > 0) {
    return fitNaturalPhrase(cleanPhrases[0], 13);
  }

  if (dominantChapter) {
    return fitNaturalPhrase(dominantChapter, 13);
  }

  return fitNaturalPhrase(cleanKnowledgeTitle(rankedMembers[0].name), 13) || '核心知识专题';
}

/**
 * Ensure no two auto-labeled communities in the same course share an identical label.
 */
export function deduplicateClusterLabels(
  communities: KpGraphCommunity[],
  nodeById: Map<string, KpGraphNode>
): void {
  const seen = new Map<string, KpGraphCommunity[]>();
  for (const c of communities) {
    const arr = seen.get(c.label) || [];
    arr.push(c);
    seen.set(c.label, arr);
  }

  for (const [baseLabel, group] of seen.entries()) {
    if (group.length <= 1) continue;
    const used = new Set<string>();
    for (const c of group) {
      if (!c.isAutoLabel) {
        used.add(c.label);
        continue;
      }
      // Find a distinguishing concept from this community's members
      let candidate = baseLabel;
      for (const kpId of c.memberKpIds) {
        const kp = nodeById.get(kpId);
        if (!kp) continue;
        const clean = fitNaturalPhrase(cleanKnowledgeTitle(kp.name), 8);
        if (clean && !baseLabel.includes(clean) && !clean.includes(baseLabel)) {
          const next = `${fitNaturalPhrase(baseLabel, 6)} · ${clean}`;
          if (!used.has(next)) {
            candidate = next;
            break;
          }
        }
      }
      if (used.has(candidate)) {
        candidate = `${baseLabel} (${used.size + 1})`;
      }
      c.label = candidate;
      used.add(candidate);
    }
  }
}

/**
 * Clean display name for a KP node on the canvas (preserves full raw name in detail drawer,
 * removes distracting `【计算7】` / `【选择6】` exam-number prefixes on map labels).
 */
export function formatNodeMapLabel(rawName: string, maxChars = 14): string {
  const cleaned = cleanKnowledgeTitle(rawName);
  if (cleaned.length <= maxChars) return cleaned;
  return fitNaturalPhrase(cleaned, maxChars);
}
