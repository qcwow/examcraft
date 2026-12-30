import { db, uid, nowIso, safeJsonParse } from '../db.ts';
import { COURSE_PROFILES, detectCourseProfile, type CanonicalKP } from './courseProfiles.ts';

export interface KPMatchResult {
  kpId: string;
  kpName: string;
  confidence: number;
  matchMethod: string;
  status: 'confirmed' | 'pending_review';
  matchedTerm: string;
}

export interface BankLinkStatsBreakdown {
  validQuestions: number;
  confirmedQuestions: number;
  pendingReviewQuestions: number;
  unlinkedQuestions: number;
  noMatchQuestions: number;
  associationRate: number | null; // null when validQuestions === 0 -> "暂无数据"
}

export interface CourseMatchReport {
  courseId: string;
  courseName: string;
  totalQuestions: number;
  inScopeQuestions: number;
  linkedConfirmedQuestions: number;
  pendingReviewQuestions: number;
  noMatchQuestions: number;
  unlinkedQuestions: number;
  associationRate: number | null; // % of valid visible in-scope questions with >= 1 confirmed KP; null if empty
  overallAssociationRate: number | null; // % of all non-disabled visible questions with >= 1 confirmed KP
  kpCoverage: {
    totalKps: number;
    coveredKps: number;
    emptyKps: number;
    coverageRate: number | null;
    emptyKpList: Array<{
      kpId: string;
      name: string;
      scopeStatus: string;
      importance: string;
      chapterTitle: string;
    }>;
  };
  publicStats: BankLinkStatsBreakdown;
  privateStats: BankLinkStatsBreakdown;
  pendingLinks: Array<{
    questionId: string;
    stemPreview: string;
    kpId: string;
    kpName: string;
    confidence: number;
    matchMethod: string;
    matchedTerm: string;
    visibility: 'public' | 'private';
  }>;
  unlinkedSamples: Array<{
    questionId: string;
    type: string;
    stemPreview: string;
    rawKpNames: string[];
    kpLinkState: string;
    suggestedKpName: string;
    visibility: 'public' | 'private';
  }>;
}

/**
 * Unified SQL predicate for valid in-scope questions:
 * excludes out-of-scope and disabled questions everywhere so all modules share one definition.
 */
export function validInScopeQuestionSql(alias = 'q'): string {
  const p = alias ? `${alias}.` : '';
  return `COALESCE(${p}scope_status, 'in_scope') != 'out_of_scope' AND COALESCE(${p}quality_status, 'unverified') != 'disabled'`;
}

/**
 * Normalize text for deterministic matching: lowercase, full-width -> half-width, strip punctuation/spaces.
 */
export function normalizeTerm(raw: string): string {
  return (raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[《》「」【】（）()\[\]{}"'“”‘’、，。；：！？.,;:!?\-—–_/\\\s]+/g, '')
    .trim();
}

const STOP_ZH_BIGRAMS = new Set([
  '下列', '关于', '以下', '正确', '错误', '的是', '说法', '不是', '属于', '不属于',
  '主要', '基本', '重要', '可以', '进行', '问题', '分析', '简述', '说明', '计算',
  '回答', '根据', '材料', '结合', '如何', '为什么', '什么', '哪项', '哪个', '哪些',
  '一个', '一种', '一般', '应该', '必须', '通过', '具有', '我国', '我们', '其中',
]);

/**
 * Tokenize a Chinese/English string into meaningful character bigrams + English words.
 */
export function tokenizeText(raw: string): Set<string> {
  const clean = (raw || '').normalize('NFKC').toLowerCase();
  const tokens = new Set<string>();
  const eng = clean.match(/[a-z][a-z0-9+#.-]{1,}/g) || [];
  for (const w of eng) {
    if (w.length >= 2 && !['the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'not'].includes(w)) {
      tokens.add(w);
    }
  }
  const zh = clean.replace(/[^\u4e00-\u9fa5]/g, '');
  for (let i = 0; i < zh.length - 1; i++) {
    const bg = zh.slice(i, i + 2);
    if (!STOP_ZH_BIGRAMS.has(bg)) tokens.add(bg);
  }
  return tokens;
}

function diceSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const t of smaller) if (larger.has(t)) inter++;
  return (2 * inter) / (a.size + b.size);
}

export interface KPRecord {
  id: string;
  course_id: string;
  chapter_id: string | null;
  chapter_title: string;
  kp_code: string;
  name: string;
  aliases: string[];
  summary: string;
  formulas: string;
  scope_status: string;
  importance: string;
  normName: string;
  normAliases: Array<{ raw: string; norm: string }>;
  summaryKeywords: Array<{ raw: string; norm: string }>;
  tokens: Set<string>;
}

export interface ConfirmedExemplar {
  questionId: string;
  kpIds: string[];
  tokens: Set<string>;
}

export interface CourseMatchContext {
  kps: KPRecord[];
  exemplars: ConfirmedExemplar[];
  scopeFocusTerms: Set<string>;
}

function extractSummaryKeywords(summary: string, formulas: string): Array<{ raw: string; norm: string }> {
  const combined = `${summary || ''} ${formulas || ''}`.trim();
  if (!combined) return [];
  const parts = combined
    .split(/[，,。；;、：:（）()【】\n/]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 3 && s.length <= 18);
  const seen = new Set<string>();
  const out: Array<{ raw: string; norm: string }> = [];
  for (const p of parts) {
    const norm = normalizeTerm(p);
    if (norm.length < 3 || norm.length > 16 || seen.has(norm)) continue;
    seen.add(norm);
    out.push({ raw: p, norm });
    if (out.length >= 12) break;
  }
  return out;
}

export function loadCourseKPs(courseId: string): KPRecord[] {
  const rows = db
    .prepare(`
      SELECT kp.id, kp.course_id, kp.chapter_id, kp.kp_code, kp.name, kp.aliases_json,
             kp.summary, kp.formulas, kp.scope_status, kp.importance,
             COALESCE(c.title, '') AS chapter_title
      FROM knowledge_points kp
      LEFT JOIN chapters c ON c.id = kp.chapter_id
      WHERE kp.course_id = ?
    `)
    .all(courseId) as Array<{
      id: string;
      course_id: string;
      chapter_id: string | null;
      chapter_title: string;
      kp_code: string;
      name: string;
      aliases_json: string;
      summary: string;
      formulas: string;
      scope_status: string;
      importance: string;
    }>;

  return rows.map((r) => {
    const aliases = safeJsonParse<string[]>(r.aliases_json, []);
    const allTerms = [r.name, ...aliases].filter((t) => t && t.trim().length > 0);
    const normAliases = allTerms
      .map((raw) => ({ raw, norm: normalizeTerm(raw) }))
      .filter((x) => x.norm.length >= 2);
    const summaryKeywords = extractSummaryKeywords(r.summary || '', r.formulas || '');
    return {
      id: r.id,
      course_id: r.course_id,
      chapter_id: r.chapter_id,
      chapter_title: r.chapter_title || '',
      kp_code: r.kp_code || '',
      name: r.name,
      aliases,
      summary: r.summary || '',
      formulas: r.formulas || '',
      scope_status: r.scope_status || 'normal',
      importance: r.importance || 'medium',
      normName: normalizeTerm(r.name),
      normAliases,
      summaryKeywords,
      tokens: tokenizeText([r.name, ...aliases, (r.summary || '').slice(0, 140), r.chapter_title].join(' ')),
    };
  });
}

/**
 * Load enriched matching context: KPs + teacher scope focus + historical confirmed question exemplars
 * (strictly scoped to public confirmed links + user's own private confirmed links to guarantee isolation!).
 */
export function loadCourseMatchContext(courseId: string, userId?: string): CourseMatchContext {
  const kps = loadCourseKPs(courseId);

  // Teacher exam scope focus rules
  const scopeFocusTerms = new Set<string>();
  const scopeRows = db
    .prepare(
      "SELECT target_label, notes FROM exam_scope_rules WHERE course_id = ? AND scope_status IN ('must_exam', 'high_freq')"
    )
    .all(courseId) as Array<{ target_label: string; notes: string }>;
  for (const r of scopeRows) {
    const n = normalizeTerm(r.target_label || '');
    if (n.length >= 2) scopeFocusTerms.add(n);
  }

  // Historical confirmed question -> KP exemplars (isolated by visibility!)
  const visSql = userId ? '(q.owner_user_id IS NULL OR q.owner_user_id = ?)' : 'q.owner_user_id IS NULL';
  const visParams = userId ? [courseId, userId] : [courseId];
  const exRows = db
    .prepare(`
      SELECT q.id, q.stem, q.answer, q.concise_answer, q.explanation,
             GROUP_CONCAT(qkp.kp_id) AS kp_ids
      FROM questions q
      JOIN question_knowledge_points qkp ON qkp.question_id = q.id AND qkp.status = 'confirmed'
      WHERE q.course_id = ? AND ${visSql} AND ${validInScopeQuestionSql('q')}
      GROUP BY q.id
      LIMIT 400
    `)
    .all(...visParams) as Array<{
      id: string;
      stem: string;
      answer: string;
      concise_answer: string;
      explanation: string;
      kp_ids: string;
    }>;

  const exemplars: ConfirmedExemplar[] = exRows
    .map((r) => ({
      questionId: r.id,
      kpIds: String(r.kp_ids || '')
        .split(',')
        .filter(Boolean),
      tokens: tokenizeText(`${r.stem || ''} ${r.answer || ''} ${r.concise_answer || ''} ${(r.explanation || '').slice(0, 220)}`),
    }))
    .filter((ex) => ex.kpIds.length > 0 && ex.tokens.size >= 4);

  return { kps, exemplars, scopeFocusTerms };
}

function findMatchingChapterId(
  chapters: Array<{ id: string; idx: number; title: string }>,
  chapterHint: string
): string | null {
  if (!chapterHint || chapters.length === 0) return null;
  const normHint = normalizeTerm(chapterHint);
  for (const ch of chapters) {
    if (normalizeTerm(ch.title).includes(normHint)) return ch.id;
  }
  const numMatch = chapterHint.match(/第(\d+)/);
  if (numMatch) {
    const num = Number(numMatch[1]);
    const zhDigits = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三', '十四', '十五', '十六', '十七'];
    const zh = zhDigits[num] || String(num);
    for (const ch of chapters) {
      if (new RegExp(`第\\s*(?:${num}|${zh})\\s*[章讲]`).test(ch.title)) {
        return ch.id;
      }
    }
  }
  if (chapterHint.includes('导论')) {
    const found = chapters.find((c) => /导论|绪论|前言/.test(c.title));
    if (found) return found.id;
  }
  return null;
}

/**
 * Idempotently sync canonical syllabus KPs for a recognized course (network / uml / stl / xisixiang)
 * without deleting or duplicating user-created KPs.
 */
export function syncCourseCanonicalKPs(courseId: string): {
  profile: string;
  inserted: number;
  updated: number;
  totalKPs: number;
} {
  const course = db.prepare('SELECT id, name FROM courses WHERE id = ?').get(courseId) as
    | { id: string; name: string }
    | undefined;
  if (!course) throw new Error('课程不存在');

  const profileKey = detectCourseProfile(course.name);
  if (profileKey === 'generic') {
    const total = (db.prepare('SELECT COUNT(*) AS c FROM knowledge_points WHERE course_id = ?').get(courseId) as { c: number }).c;
    return { profile: 'generic', inserted: 0, updated: 0, totalKPs: total };
  }

  const profile = COURSE_PROFILES[profileKey];
  const chapters = db
    .prepare('SELECT id, idx, title FROM chapters WHERE course_id = ? ORDER BY idx ASC')
    .all(courseId) as Array<{ id: string; idx: number; title: string }>;

  const existingRows = db
    .prepare('SELECT id, kp_code, name, aliases_json, summary, formulas, textbook_ref FROM knowledge_points WHERE course_id = ?')
    .all(courseId) as Array<{
      id: string;
      kp_code: string;
      name: string;
      aliases_json: string;
      summary: string;
      formulas: string;
      textbook_ref: string;
    }>;

  const byCode = new Map<string, (typeof existingRows)[0]>();
  const byNormName = new Map<string, (typeof existingRows)[0]>();
  for (const r of existingRows) {
    if (r.kp_code) byCode.set(r.kp_code, r);
    byNormName.set(normalizeTerm(r.name), r);
  }

  const insertStmt = db.prepare(`
    INSERT INTO knowledge_points
      (id, course_id, chapter_id, kp_code, name, aliases_json, importance, scope_status, scope_source, allowed_types_json, category, summary, formulas, textbook_ref, mastery_level, mastery_status, practiced_count, wrong_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'unlearned', 0, 0, ?)
  `);

  const updateStmt = db.prepare(`
    UPDATE knowledge_points
    SET kp_code = COALESCE(NULLIF(kp_code, ''), ?),
        aliases_json = ?,
        scope_status = ?,
        scope_source = ?,
        allowed_types_json = ?,
        summary = COALESCE(NULLIF(summary, ''), ?),
        formulas = COALESCE(NULLIF(formulas, ''), ?),
        textbook_ref = COALESCE(NULLIF(textbook_ref, ''), ?),
        chapter_id = COALESCE(chapter_id, ?)
    WHERE id = ?
  `);

  let inserted = 0;
  let updated = 0;
  const now = nowIso();

  for (const kp of profile.canonicalKPs as CanonicalKP[]) {
    const chId = findMatchingChapterId(chapters, kp.chapterHint);
    const matched = byCode.get(kp.code) || byNormName.get(normalizeTerm(kp.name));

    if (matched) {
      const mergedAliases = Array.from(new Set([...safeJsonParse<string[]>(matched.aliases_json, []), ...kp.aliases]));
      updateStmt.run(
        kp.code,
        JSON.stringify(mergedAliases),
        kp.scopeStatus,
        '老师最新明确考纲',
        JSON.stringify(kp.allowedTypes || []),
        kp.summary,
        kp.formulas || '',
        kp.textbookRef || '',
        chId,
        matched.id
      );
      updated += 1;
    } else {
      insertStmt.run(
        uid(),
        courseId,
        chId,
        kp.code,
        kp.name,
        JSON.stringify(kp.aliases),
        kp.importance,
        kp.scopeStatus,
        '老师最新明确考纲',
        JSON.stringify(kp.allowedTypes || []),
        kp.category,
        kp.summary,
        kp.formulas || '',
        kp.textbookRef || '',
        now
      );
      inserted += 1;
    }
  }

  db.prepare(`UPDATE courses SET exam_scope_summary = COALESCE(NULLIF(exam_scope_summary, ''), ?) WHERE id = ?`).run(
    profile.scopeSummary,
    courseId
  );

  const totalKPs = (db.prepare('SELECT COUNT(*) AS c FROM knowledge_points WHERE course_id = ?').get(courseId) as { c: number }).c;
  return { profile: profileKey, inserted, updated, totalKPs };
}

export interface MatchQuestionInput {
  id: string;
  chapterId?: string | null;
  stem: string;
  options?: string[];
  answer?: string;
  conciseAnswer?: string;
  explanation?: string;
  knowledgePoints?: string[];
  tags?: string[];
  specialtyTag?: string;
}

/**
 * Deterministic tiered local matching of a single question against course KPs + historical confirmed exemplars.
 * Evaluates stem, options, reference answer, explanation, chapter, KP aliases/summary, teacher focus, and historical confirmed links.
 * Never forces irrelevant matches — requires clear evidence; medium confidence goes to `pending_review`.
 */
export function matchQuestionToKPs(
  question: MatchQuestionInput,
  kps: KPRecord[],
  options?: {
    exemplars?: ConfirmedExemplar[];
    autoConfirmThreshold?: number;
  }
): KPMatchResult[] {
  if (kps.length === 0) return [];
  const autoThreshold = options?.autoConfirmThreshold ?? 0.78;

  const rawKpLabels = (question.knowledgePoints || []).filter(Boolean);
  const rawTags = (question.tags || []).filter(Boolean);
  const normLabels = rawKpLabels.map((s) => ({ raw: s, norm: normalizeTerm(s), tokens: tokenizeText(s) }));
  const answerText = [question.answer || '', question.conciseAnswer || ''].filter(Boolean).join(' ');
  const fullText = [
    question.stem || '',
    (question.options || []).join(' '),
    answerText.slice(0, 400),
    (question.explanation || '').slice(0, 700),
    rawTags.join(' '),
    question.specialtyTag || '',
  ].join(' ');
  const normFull = normalizeTerm(fullText);
  const stemNorm = normalizeTerm(`${question.stem || ''} ${answerText.slice(0, 200)}`);
  const qTokens = tokenizeText(`${question.stem || ''} ${answerText.slice(0, 250)} ${(question.explanation || '').slice(0, 300)}`);

  // Historical confirmed exemplar voting (zero AI cost!)
  const exemplarVotes = new Map<string, { maxSim: number; count: number }>();
  if (options?.exemplars && options.exemplars.length > 0 && qTokens.size >= 4) {
    for (const ex of options.exemplars) {
      if (ex.questionId === question.id) continue;
      const sim = diceSimilarity(qTokens, ex.tokens);
      if (sim >= 0.34) {
        for (const kpId of ex.kpIds) {
          const prev = exemplarVotes.get(kpId) || { maxSim: 0, count: 0 };
          prev.maxSim = Math.max(prev.maxSim, sim);
          prev.count += 1;
          exemplarVotes.set(kpId, prev);
        }
      }
    }
  }

  const scored: Array<KPMatchResult> = [];

  for (const kp of kps) {
    let bestScore = 0;
    let bestMethod = '';
    let bestTerm = '';

    // 1. Exact or alias match against question's explicit knowledge_points_json
    for (const lbl of normLabels) {
      if (!lbl.norm) continue;
      if (lbl.norm === kp.normName) {
        bestScore = Math.max(bestScore, 1.0);
        bestMethod = 'exact_name';
        bestTerm = lbl.raw;
      } else if (kp.normAliases.some((a) => a.norm === lbl.norm)) {
        bestScore = Math.max(bestScore, 0.96);
        bestMethod = 'exact_alias';
        bestTerm = lbl.raw;
      } else if (
        lbl.norm.length >= 2 &&
        (kp.normName.includes(lbl.norm) ||
          lbl.norm.includes(kp.normName) ||
          kp.normAliases.some((a) => a.norm.length >= 2 && (lbl.norm.includes(a.norm) || a.norm.includes(lbl.norm))))
      ) {
        if (0.88 > bestScore) {
          bestScore = 0.88;
          bestMethod = 'substring_label';
          bestTerm = lbl.raw;
        }
      } else {
        const sim = diceSimilarity(lbl.tokens, kp.tokens);
        if (sim >= 0.42 && sim + 0.3 > bestScore) {
          bestScore = Math.min(0.84, sim + 0.3);
          bestMethod = 'token_label_sim';
          bestTerm = lbl.raw;
        }
      }
    }

    // 2. Alias & summary keyword hits in stem / options / reference answer / explanation
    if (bestScore < 0.85) {
      const matchedAliases: string[] = [];
      let stemHits = 0;
      let totalWeight = 0;

      for (const alias of kp.normAliases) {
        if (/^[a-z0-9]+$/.test(alias.norm) && alias.norm.length <= 2) continue;
        let hitInStem = false;
        let hitInFull = false;
        if (/^[a-z0-9+#]+$/.test(alias.norm)) {
          const escaped = alias.raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, 'i');
          hitInStem = re.test(`${question.stem || ''} ${answerText}`);
          hitInFull = hitInStem || re.test(fullText);
        } else {
          hitInStem = stemNorm.includes(alias.norm);
          hitInFull = hitInStem || normFull.includes(alias.norm);
        }

        if (hitInFull) {
          matchedAliases.push(alias.raw);
          const lenFactor = alias.norm.length >= 4 ? 1.35 : alias.norm.length === 3 ? 1.0 : 0.75;
          totalWeight += hitInStem ? lenFactor * 1.25 : lenFactor * 0.75;
          if (hitInStem) stemHits += 1;
        }
      }

      // Secondary hits from KP summary/formulas keywords (lower weight so they support rather than over-fire)
      for (const sk of kp.summaryKeywords) {
        if (normFull.includes(sk.norm)) {
          if (!matchedAliases.includes(sk.raw)) matchedAliases.push(sk.raw);
          totalWeight += stemNorm.includes(sk.norm) ? 0.65 : 0.4;
        }
      }

      if (matchedAliases.length > 0) {
        const chBoost = question.chapterId && kp.chapter_id && question.chapterId === kp.chapter_id ? 0.1 : 0;
        let conf = 0;
        if (totalWeight >= 2.1 || stemHits >= 2 || (stemHits >= 1 && matchedAliases.some((a) => a.length >= 4))) {
          conf = Math.min(0.92, 0.74 + Math.min(0.16, totalWeight * 0.04) + chBoost);
        } else if (totalWeight >= 1.1 || (stemHits >= 1 && chBoost > 0)) {
          conf = Math.min(0.76, 0.62 + totalWeight * 0.06 + chBoost);
        } else if (totalWeight >= 0.7) {
          conf = Math.min(0.68, 0.48 + totalWeight * 0.1 + chBoost);
        }

        if (conf > bestScore) {
          bestScore = conf;
          bestMethod = stemHits > 0 ? 'stem_alias_rule' : 'explanation_alias_rule';
          bestTerm = matchedAliases.slice(0, 3).join(', ');
        }
      }
    }

    // 3. Historical confirmed exemplar similarity (leverages past verified links in same course)
    const vote = exemplarVotes.get(kp.id);
    if (vote) {
      const chBoost = question.chapterId && kp.chapter_id && question.chapterId === kp.chapter_id ? 0.06 : 0;
      const exConf = Math.min(0.84, vote.maxSim * 1.15 + Math.min(0.12, (vote.count - 1) * 0.04) + chBoost);
      if (exConf >= 0.56 && exConf > bestScore) {
        bestScore = exConf;
        bestMethod = 'historical_confirmed_sim';
        bestTerm = `相似已确认题×${vote.count} (${Math.round(vote.maxSim * 100)}%)`;
      }
    }

    if (bestScore >= 0.5) {
      scored.push({
        kpId: kp.id,
        kpName: kp.name,
        confidence: Number(bestScore.toFixed(2)),
        matchMethod: bestMethod,
        status: bestScore >= autoThreshold ? 'confirmed' : 'pending_review',
        matchedTerm: bestTerm,
      });
    }
  }

  scored.sort((a, b) => b.confidence - a.confidence);
  if (scored.length === 0) return [];
  const top = scored[0];
  return scored
    .filter((s, idx) => idx === 0 || (idx < 3 && s.confidence >= Math.max(0.7, top.confidence - 0.15)))
    .slice(0, 3);
}

/**
 * Keep `questions.kp_link_state` consistent with `question_knowledge_points` rows.
 */
export function syncQuestionKpLinkState(questionId: string, markNoMatchIfEmpty = false, suggestedKpName?: string): string {
  const counts = db
    .prepare(`
      SELECT
        SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END) AS confirmed_cnt,
        SUM(CASE WHEN status = 'pending_review' THEN 1 ELSE 0 END) AS pending_cnt
      FROM question_knowledge_points
      WHERE question_id = ?
    `)
    .get(questionId) as { confirmed_cnt: number | null; pending_cnt: number | null } | undefined;

  const confirmedCnt = Number(counts?.confirmed_cnt || 0);
  const pendingCnt = Number(counts?.pending_cnt || 0);
  let nextState = 'unassessed';
  if (confirmedCnt > 0) nextState = 'linked';
  else if (pendingCnt > 0) nextState = 'pending_review';
  else if (markNoMatchIfEmpty) nextState = 'no_match';

  if (suggestedKpName !== undefined) {
    db.prepare('UPDATE questions SET kp_link_state = ?, suggested_kp_name = ? WHERE id = ?').run(
      nextState,
      nextState === 'linked' ? '' : suggestedKpName.slice(0, 80),
      questionId
    );
  } else {
    db.prepare(
      "UPDATE questions SET kp_link_state = ?, suggested_kp_name = CASE WHEN ? = 'linked' THEN '' ELSE suggested_kp_name END WHERE id = ?"
    ).run(nextState, nextState, questionId);
  }
  return nextState;
}

/**
 * Link a single question to KPs in DB (strictly preserving manual & already-confirmed links!).
 */
export function autoLinkQuestion(courseId: string, questionId: string, options?: { skipIfConfirmed?: boolean }): KPMatchResult[] {
  const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(questionId) as Record<string, unknown> | undefined;
  if (!row) return [];

  if (options?.skipIfConfirmed !== false) {
    const existingConfirmed = db
      .prepare("SELECT 1 FROM question_knowledge_points WHERE question_id = ? AND status = 'confirmed' LIMIT 1")
      .get(questionId);
    if (existingConfirmed) {
      syncQuestionKpLinkState(questionId);
      return [];
    }
  }

  const ownerId = row.owner_user_id ? String(row.owner_user_id) : undefined;
  const ctx = loadCourseMatchContext(courseId, ownerId);
  if (ctx.kps.length === 0) return [];

  const matches = matchQuestionToKPs(
    {
      id: questionId,
      chapterId: row.chapter_id ? String(row.chapter_id) : null,
      stem: String(row.stem || ''),
      options: safeJsonParse<string[]>(String(row.options_json || '[]'), []),
      answer: String(row.answer || ''),
      conciseAnswer: String(row.concise_answer || ''),
      explanation: String(row.explanation || ''),
      knowledgePoints: safeJsonParse<string[]>(String(row.knowledge_points_json || '[]'), []),
      tags: safeJsonParse<string[]>(String(row.tags_json || '[]'), []),
      specialtyTag: String(row.specialty_tag || ''),
    },
    ctx.kps,
    { exemplars: ctx.exemplars }
  );

  const now = nowIso();
  const upsert = db.prepare(`
    INSERT INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, matched_term, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(question_id, kp_id) DO UPDATE SET
      confidence = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status = 'confirmed' THEN question_knowledge_points.confidence ELSE excluded.confidence END,
      match_method = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status = 'confirmed' THEN question_knowledge_points.match_method ELSE excluded.match_method END,
      status = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status IN ('confirmed', 'rejected') THEN question_knowledge_points.status ELSE excluded.status END,
      matched_term = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status = 'confirmed' THEN question_knowledge_points.matched_term ELSE excluded.matched_term END,
      updated_at = excluded.updated_at
  `);

  for (const m of matches) {
    upsert.run(questionId, m.kpId, m.confidence, m.matchMethod, m.status, m.matchedTerm, now, now);
  }
  syncQuestionKpLinkState(questionId);
  return matches;
}

/**
 * Batch match questions in a course deterministically (idempotent, strictly preserves manual & confirmed overrides).
 */
export function batchMatchCourseQuestions(
  courseId: string,
  options?: {
    userId?: string;
    scope?: 'public' | 'private' | 'all';
    questionIds?: string[];
    skipAlreadyConfirmed?: boolean;
    autoConfirmThreshold?: number;
  }
): {
  processed: number;
  skippedConfirmed: number;
  confirmedLinks: number;
  pendingLinks: number;
  linkedQuestions: number;
  unlinkedQuestions: number;
  associationRate: number | null;
} {
  const scope = options?.scope || 'public';
  const ctx = loadCourseMatchContext(courseId, options?.userId);

  const conds: string[] = ['course_id = ?', validInScopeQuestionSql('')];
  const params: Array<string | number> = [courseId];

  if (scope === 'public') {
    conds.push('owner_user_id IS NULL');
  } else if (scope === 'private') {
    if (!options?.userId) throw new Error('私人题库匹配必须提供有效用户身份');
    conds.push('owner_user_id = ?');
    params.push(options.userId);
  } else if (options?.userId) {
    conds.push('(owner_user_id IS NULL OR owner_user_id = ?)');
    params.push(options.userId);
  }

  if (options?.questionIds && options.questionIds.length > 0) {
    const cleanIds = Array.from(new Set(options.questionIds.filter(Boolean)));
    conds.push(`id IN (${cleanIds.map(() => '?').join(',')})`);
    params.push(...cleanIds);
  }

  const questions = db
    .prepare(
      `SELECT id, chapter_id, stem, options_json, answer, concise_answer, explanation, knowledge_points_json, tags_json, specialty_tag, scope_status
       FROM questions WHERE ${conds.join(' AND ')}`
    )
    .all(...params) as Array<Record<string, unknown>>;

  const confirmedSet = new Set(
    (
      db
        .prepare(`
          SELECT DISTINCT qkp.question_id
          FROM question_knowledge_points qkp
          JOIN questions q ON q.id = qkp.question_id
          WHERE q.course_id = ? AND qkp.status = 'confirmed'
        `)
        .all(courseId) as Array<{ question_id: string }>
    ).map((r) => r.question_id)
  );

  const now = nowIso();
  const upsert = db.prepare(`
    INSERT INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, matched_term, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(question_id, kp_id) DO UPDATE SET
      confidence = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status = 'confirmed' THEN question_knowledge_points.confidence ELSE excluded.confidence END,
      match_method = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status = 'confirmed' THEN question_knowledge_points.match_method ELSE excluded.match_method END,
      status = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status IN ('confirmed', 'rejected') THEN question_knowledge_points.status ELSE excluded.status END,
      matched_term = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status = 'confirmed' THEN question_knowledge_points.matched_term ELSE excluded.matched_term END,
      updated_at = excluded.updated_at
  `);

  let confirmedLinks = 0;
  let pendingLinks = 0;
  let skippedConfirmed = 0;

  db.exec('BEGIN TRANSACTION');
  try {
    for (const row of questions) {
      const qId = String(row.id);
      if (options?.skipAlreadyConfirmed !== false && confirmedSet.has(qId)) {
        skippedConfirmed += 1;
        syncQuestionKpLinkState(qId);
        continue;
      }

      const matches = matchQuestionToKPs(
        {
          id: qId,
          chapterId: row.chapter_id ? String(row.chapter_id) : null,
          stem: String(row.stem || ''),
          options: safeJsonParse<string[]>(String(row.options_json || '[]'), []),
          answer: String(row.answer || ''),
          conciseAnswer: String(row.concise_answer || ''),
          explanation: String(row.explanation || ''),
          knowledgePoints: safeJsonParse<string[]>(String(row.knowledge_points_json || '[]'), []),
          tags: safeJsonParse<string[]>(String(row.tags_json || '[]'), []),
          specialtyTag: String(row.specialty_tag || ''),
        },
        ctx.kps,
        { exemplars: ctx.exemplars, autoConfirmThreshold: options?.autoConfirmThreshold }
      );
      for (const m of matches) {
        upsert.run(qId, m.kpId, m.confidence, m.matchMethod, m.status, m.matchedTerm, now, now);
        if (m.status === 'confirmed') confirmedLinks += 1;
        else pendingLinks += 1;
      }
      syncQuestionKpLinkState(qId);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const report = getCourseMatchReport(courseId, { userId: options?.userId });
  return {
    processed: questions.length,
    skippedConfirmed,
    confirmedLinks,
    pendingLinks,
    linkedQuestions: report.linkedConfirmedQuestions,
    unlinkedQuestions: report.unlinkedQuestions,
    associationRate: report.associationRate,
  };
}

function computeStatsBreakdown(courseId: string, ownerClause: string, ownerParams: string[]): BankLinkStatsBreakdown {
  const validWhere = `q.course_id = ? AND ${ownerClause} AND ${validInScopeQuestionSql('q')}`;
  const validQuestions = (
    db.prepare(`SELECT COUNT(*) AS c FROM questions q WHERE ${validWhere}`).get(courseId, ...ownerParams) as { c: number }
  ).c;

  const confirmedQuestions = (
    db
      .prepare(`
        SELECT COUNT(DISTINCT q.id) AS c
        FROM questions q
        JOIN question_knowledge_points qkp ON qkp.question_id = q.id AND qkp.status = 'confirmed'
        WHERE ${validWhere}
      `)
      .get(courseId, ...ownerParams) as { c: number }
  ).c;

  const pendingReviewQuestions = (
    db
      .prepare(`
        SELECT COUNT(DISTINCT q.id) AS c
        FROM questions q
        JOIN question_knowledge_points qkp ON qkp.question_id = q.id AND qkp.status = 'pending_review'
        WHERE ${validWhere}
          AND NOT EXISTS (
            SELECT 1 FROM question_knowledge_points q2 WHERE q2.question_id = q.id AND q2.status = 'confirmed'
          )
      `)
      .get(courseId, ...ownerParams) as { c: number }
  ).c;

  const noMatchQuestions = (
    db
      .prepare(`
        SELECT COUNT(*) AS c
        FROM questions q
        WHERE ${validWhere}
          AND COALESCE(q.kp_link_state, 'unassessed') = 'no_match'
          AND NOT EXISTS (
            SELECT 1 FROM question_knowledge_points q2 WHERE q2.question_id = q.id AND q2.status IN ('confirmed', 'pending_review')
          )
      `)
      .get(courseId, ...ownerParams) as { c: number }
  ).c;

  const unlinkedQuestions = Math.max(0, validQuestions - confirmedQuestions - pendingReviewQuestions - noMatchQuestions);
  const associationRate = validQuestions > 0 ? Math.round((confirmedQuestions / validQuestions) * 1000) / 10 : null;

  return {
    validQuestions,
    confirmedQuestions,
    pendingReviewQuestions,
    unlinkedQuestions,
    noMatchQuestions,
    associationRate,
  };
}

/**
 * Unified, account-isolated Course KP Association Report.
 * Separates public bank and current user's private bank, counts multi-KP questions ONLY ONCE,
 * excludes out-of-scope & disabled questions, and returns `null` associationRate for empty banks.
 */
export function getCourseMatchReport(courseId: string, options?: { userId?: string }): CourseMatchReport {
  const userId = options?.userId;
  const course = db.prepare('SELECT id, name FROM courses WHERE id = ?').get(courseId) as
    | { id: string; name: string }
    | undefined;
  const courseName = course?.name || '';

  const visClause = userId ? '(q.owner_user_id IS NULL OR q.owner_user_id = ?)' : 'q.owner_user_id IS NULL';
  const visParams = userId ? [userId] : [];

  const totalQuestions = (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM questions q WHERE q.course_id = ? AND ${visClause} AND COALESCE(q.quality_status, 'unverified') != 'disabled'`
      )
      .get(courseId, ...visParams) as { c: number }
  ).c;

  const linkedAll = (
    db
      .prepare(`
        SELECT COUNT(DISTINCT qkp.question_id) AS c
        FROM question_knowledge_points qkp
        JOIN questions q ON qkp.question_id = q.id
        WHERE q.course_id = ? AND ${visClause} AND COALESCE(q.quality_status, 'unverified') != 'disabled' AND qkp.status = 'confirmed'
      `)
      .get(courseId, ...visParams) as { c: number }
  ).c;

  const combined = computeStatsBreakdown(courseId, visClause, visParams);
  const publicStats = computeStatsBreakdown(courseId, 'q.owner_user_id IS NULL', []);
  const privateStats: BankLinkStatsBreakdown = userId
    ? computeStatsBreakdown(courseId, 'q.owner_user_id = ?', [userId])
    : {
        validQuestions: 0,
        confirmedQuestions: 0,
        pendingReviewQuestions: 0,
        unlinkedQuestions: 0,
        noMatchQuestions: 0,
        associationRate: null,
      };

  // KP coverage (visible valid questions)
  const kpRows = db
    .prepare(`
      SELECT kp.id, kp.name, kp.scope_status, kp.importance, COALESCE(c.title, '未关联章节') AS chapter_title,
             COUNT(DISTINCT CASE
               WHEN qkp.status = 'confirmed' AND ${visClause} AND ${validInScopeQuestionSql('q')}
               THEN qkp.question_id
             END) AS q_cnt
      FROM knowledge_points kp
      LEFT JOIN chapters c ON c.id = kp.chapter_id
      LEFT JOIN question_knowledge_points qkp ON qkp.kp_id = kp.id
      LEFT JOIN questions q ON q.id = qkp.question_id
      WHERE kp.course_id = ?
      GROUP BY kp.id
      ORDER BY COALESCE(c.idx, 999) ASC, kp.kp_code ASC
    `)
    .all(...visParams, courseId) as Array<{
      id: string;
      name: string;
      scope_status: string;
      importance: string;
      chapter_title: string;
      q_cnt: number;
    }>;

  const totalKps = kpRows.length;
  const emptyKpRows = kpRows.filter((k) => Number(k.q_cnt || 0) === 0);
  const coveredKps = totalKps - emptyKpRows.length;
  const kpCoverageRate = totalKps > 0 ? Math.round((coveredKps / totalKps) * 1000) / 10 : null;

  const pendingRows = db
    .prepare(`
      SELECT qkp.question_id, substr(q.stem, 1, 120) AS stem_preview, qkp.kp_id, kp.name AS kp_name,
             qkp.confidence, qkp.match_method, qkp.matched_term, q.owner_user_id
      FROM question_knowledge_points qkp
      JOIN questions q ON qkp.question_id = q.id
      JOIN knowledge_points kp ON qkp.kp_id = kp.id
      WHERE q.course_id = ? AND ${visClause} AND ${validInScopeQuestionSql('q')} AND qkp.status = 'pending_review'
      ORDER BY qkp.confidence DESC
      LIMIT 60
    `)
    .all(courseId, ...visParams) as Array<Record<string, unknown>>;

  const unlinkedRows = db
    .prepare(`
      SELECT q.id, q.type, substr(q.stem, 1, 120) AS stem_preview, q.knowledge_points_json,
             COALESCE(q.kp_link_state, 'unassessed') AS kp_link_state,
             COALESCE(q.suggested_kp_name, '') AS suggested_kp_name,
             q.owner_user_id
      FROM questions q
      WHERE q.course_id = ? AND ${visClause} AND ${validInScopeQuestionSql('q')}
        AND NOT EXISTS (
          SELECT 1 FROM question_knowledge_points qkp
          WHERE qkp.question_id = q.id AND qkp.status IN ('confirmed', 'pending_review')
        )
      LIMIT 50
    `)
    .all(courseId, ...visParams) as Array<Record<string, unknown>>;

  return {
    courseId,
    courseName,
    totalQuestions,
    inScopeQuestions: combined.validQuestions,
    linkedConfirmedQuestions: combined.confirmedQuestions,
    pendingReviewQuestions: combined.pendingReviewQuestions,
    noMatchQuestions: combined.noMatchQuestions,
    unlinkedQuestions: combined.unlinkedQuestions,
    associationRate: combined.associationRate,
    overallAssociationRate: totalQuestions > 0 ? Math.round((linkedAll / totalQuestions) * 1000) / 10 : null,
    kpCoverage: {
      totalKps,
      coveredKps,
      emptyKps: emptyKpRows.length,
      coverageRate: kpCoverageRate,
      emptyKpList: emptyKpRows.map((k) => ({
        kpId: k.id,
        name: k.name,
        scopeStatus: k.scope_status || 'normal',
        importance: k.importance || 'medium',
        chapterTitle: k.chapter_title || '未关联章节',
      })),
    },
    publicStats,
    privateStats,
    pendingLinks: pendingRows.map((r) => ({
      questionId: String(r.question_id),
      stemPreview: String(r.stem_preview || ''),
      kpId: String(r.kp_id),
      kpName: String(r.kp_name),
      confidence: Number(r.confidence),
      matchMethod: String(r.match_method),
      matchedTerm: String(r.matched_term || ''),
      visibility: r.owner_user_id ? 'private' : 'public',
    })),
    unlinkedSamples: unlinkedRows.map((r) => ({
      questionId: String(r.id),
      type: String(r.type),
      stemPreview: String(r.stem_preview || ''),
      rawKpNames: safeJsonParse<string[]>(String(r.knowledge_points_json || '[]'), []),
      kpLinkState: String(r.kp_link_state || 'unassessed'),
      suggestedKpName: String(r.suggested_kp_name || ''),
      visibility: r.owner_user_id ? 'private' : 'public',
    })),
  };
}

/**
 * Get confirmed KP IDs for a question (used when recording attempts and updating mastery).
 */
export function getConfirmedKpIdsForQuestion(questionId: string): string[] {
  const rows = db
    .prepare("SELECT kp_id FROM question_knowledge_points WHERE question_id = ? AND status = 'confirmed'")
    .all(questionId) as Array<{ kp_id: string }>;
  return rows.map((r) => r.kp_id);
}
