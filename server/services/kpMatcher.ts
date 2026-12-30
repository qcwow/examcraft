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

export interface CourseMatchReport {
  courseId: string;
  courseName: string;
  totalQuestions: number;
  inScopeQuestions: number;
  linkedConfirmedQuestions: number;
  pendingReviewQuestions: number;
  unlinkedQuestions: number;
  associationRate: number; // % of in-scope questions with >= 1 confirmed KP
  overallAssociationRate: number; // % of all questions with >= 1 confirmed KP
  pendingLinks: Array<{
    questionId: string;
    stemPreview: string;
    kpId: string;
    kpName: string;
    confidence: number;
    matchMethod: string;
    matchedTerm: string;
  }>;
  unlinkedSamples: Array<{
    questionId: string;
    type: string;
    stemPreview: string;
    rawKpNames: string[];
  }>;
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

/**
 * Tokenize a Chinese/English string into character bigrams + English words for fallback similarity.
 */
function tokenize(raw: string): Set<string> {
  const clean = (raw || '').normalize('NFKC').toLowerCase();
  const tokens = new Set<string>();
  const eng = clean.match(/[a-z][a-z0-9+#]{1,}/g) || [];
  for (const w of eng) tokens.add(w);
  const zh = clean.replace(/[^\u4e00-\u9fa5]/g, '');
  for (let i = 0; i < zh.length - 1; i++) {
    tokens.add(zh.slice(i, i + 2));
  }
  return tokens;
}

function diceSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return (2 * inter) / (a.size + b.size);
}

interface KPRecord {
  id: string;
  course_id: string;
  chapter_id: string | null;
  kp_code: string;
  name: string;
  aliases: string[];
  normName: string;
  normAliases: Array<{ raw: string; norm: string }>;
  tokens: Set<string>;
}

function loadCourseKPs(courseId: string): KPRecord[] {
  const rows = db
    .prepare('SELECT id, course_id, chapter_id, kp_code, name, aliases_json FROM knowledge_points WHERE course_id = ?')
    .all(courseId) as Array<{
      id: string;
      course_id: string;
      chapter_id: string | null;
      kp_code: string;
      name: string;
      aliases_json: string;
    }>;

  return rows.map((r) => {
    const aliases = safeJsonParse<string[]>(r.aliases_json, []);
    const allTerms = [r.name, ...aliases].filter((t) => t && t.trim().length > 0);
    const normAliases = allTerms
      .map((raw) => ({ raw, norm: normalizeTerm(raw) }))
      .filter((x) => x.norm.length >= 2);
    return {
      id: r.id,
      course_id: r.course_id,
      chapter_id: r.chapter_id,
      kp_code: r.kp_code || '',
      name: r.name,
      aliases,
      normName: normalizeTerm(r.name),
      normAliases,
      tokens: tokenize(allTerms.join(' ')),
    };
  });
}

function findMatchingChapterId(
  chapters: Array<{ id: string; idx: number; title: string }>,
  chapterHint: string
): string | null {
  if (!chapterHint || chapters.length === 0) return null;
  const normHint = normalizeTerm(chapterHint);
  // Direct substring match
  for (const ch of chapters) {
    if (normalizeTerm(ch.title).includes(normHint)) return ch.id;
  }
  // Extract chapter number from hint like "第3章" or "第1-2章"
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

  const byCode = new Map<string, typeof existingRows[0]>();
  const byNormName = new Map<string, typeof existingRows[0]>();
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

  // Also enrich existing non-canonical KPs that have empty aliases with basic self-keywords
  db.prepare(`UPDATE courses SET exam_scope_summary = COALESCE(NULLIF(exam_scope_summary, ''), ?) WHERE id = ?`).run(
    profile.scopeSummary,
    courseId
  );

  const totalKPs = (db.prepare('SELECT COUNT(*) AS c FROM knowledge_points WHERE course_id = ?').get(courseId) as { c: number }).c;
  return { profile: profileKey, inserted, updated, totalKPs };
}

/**
 * Deterministic matching of a single question against a course's KPs.
 * Never forces irrelevant matches — requires clear evidence via KP tag, alias, or strong stem/explanation hit.
 */
export function matchQuestionToKPs(
  question: {
    id: string;
    chapterId?: string | null;
    stem: string;
    options?: string[];
    explanation?: string;
    knowledgePoints?: string[];
    tags?: string[];
    specialtyTag?: string;
  },
  kps: KPRecord[]
): KPMatchResult[] {
  if (kps.length === 0) return [];

  const rawKpLabels = (question.knowledgePoints || []).filter(Boolean);
  const rawTags = (question.tags || []).filter(Boolean);
  const normLabels = rawKpLabels.map((s) => ({ raw: s, norm: normalizeTerm(s), tokens: tokenize(s) }));
  const fullText = [
    question.stem || '',
    (question.options || []).join(' '),
    (question.explanation || '').slice(0, 600),
    rawTags.join(' '),
    question.specialtyTag || '',
  ].join(' ');
  const normFull = normalizeTerm(fullText);
  const stemNorm = normalizeTerm(question.stem || '');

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
        (kp.normName.includes(lbl.norm) || lbl.norm.includes(kp.normName) ||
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

    // 2. Alias keyword hits in stem / options / explanation
    if (bestScore < 0.85) {
      const matchedAliases: string[] = [];
      let stemHits = 0;
      let totalWeight = 0;

      for (const alias of kp.normAliases) {
        // Avoid noisy short 2-char ascii hits unless bounded
        if (/^[a-z0-9]+$/.test(alias.norm) && alias.norm.length <= 2) continue;
        // For short 3-4 char English acronyms (e.g. tcp, udp, crc, rip, arp, set, map), check word boundary on raw text
        let hitInStem = false;
        let hitInFull = false;
        if (/^[a-z0-9+#]+$/.test(alias.norm)) {
          const escaped = alias.raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, 'i');
          hitInStem = re.test(question.stem || '');
          hitInFull = hitInStem || re.test(fullText);
        } else {
          hitInStem = stemNorm.includes(alias.norm);
          hitInFull = hitInStem || normFull.includes(alias.norm);
        }

        if (hitInFull) {
          matchedAliases.push(alias.raw);
          const lenFactor = alias.norm.length >= 4 ? 1.35 : alias.norm.length === 3 ? 1.0 : 0.75;
          totalWeight += hitInStem ? lenFactor * 1.25 : lenFactor * 0.7;
          if (hitInStem) stemHits += 1;
        }
      }

      if (matchedAliases.length > 0) {
        // Same chapter boost
        const chBoost = question.chapterId && kp.chapter_id && question.chapterId === kp.chapter_id ? 0.1 : 0;
        let conf = 0;
        if (totalWeight >= 2.1 || (stemHits >= 2) || (stemHits >= 1 && matchedAliases.some((a) => a.length >= 4))) {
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

    if (bestScore >= 0.5) {
      scored.push({
        kpId: kp.id,
        kpName: kp.name,
        confidence: Number(bestScore.toFixed(2)),
        matchMethod: bestMethod,
        status: bestScore >= 0.72 ? 'confirmed' : 'pending_review',
        matchedTerm: bestTerm,
      });
    }
  }

  // Sort by confidence descending; keep up to 3 relevant KPs per question, avoiding weak tail noise
  scored.sort((a, b) => b.confidence - a.confidence);
  if (scored.length === 0) return [];
  const top = scored[0];
  return scored
    .filter((s, idx) => idx === 0 || (idx < 3 && s.confidence >= Math.max(0.7, top.confidence - 0.15)))
    .slice(0, 3);
}

/**
 * Link a single question to KPs in DB (preserving manual confirmed/rejected links).
 */
export function autoLinkQuestion(courseId: string, questionId: string): KPMatchResult[] {
  const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(questionId) as Record<string, unknown> | undefined;
  if (!row) return [];
  const kps = loadCourseKPs(courseId);
  if (kps.length === 0) return [];

  const matches = matchQuestionToKPs(
    {
      id: questionId,
      chapterId: row.chapter_id ? String(row.chapter_id) : null,
      stem: String(row.stem || ''),
      options: safeJsonParse<string[]>(String(row.options_json || '[]'), []),
      explanation: String(row.explanation || ''),
      knowledgePoints: safeJsonParse<string[]>(String(row.knowledge_points_json || '[]'), []),
      tags: safeJsonParse<string[]>(String(row.tags_json || '[]'), []),
      specialtyTag: String(row.specialty_tag || ''),
    },
    kps
  );

  const now = nowIso();
  const upsert = db.prepare(`
    INSERT INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, matched_term, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(question_id, kp_id) DO UPDATE SET
      confidence = CASE WHEN question_knowledge_points.match_method = 'manual' THEN question_knowledge_points.confidence ELSE excluded.confidence END,
      match_method = CASE WHEN question_knowledge_points.match_method = 'manual' THEN 'manual' ELSE excluded.match_method END,
      status = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status = 'rejected' THEN question_knowledge_points.status ELSE excluded.status END,
      matched_term = CASE WHEN question_knowledge_points.match_method = 'manual' THEN question_knowledge_points.matched_term ELSE excluded.matched_term END,
      updated_at = excluded.updated_at
  `);

  for (const m of matches) {
    upsert.run(questionId, m.kpId, m.confidence, m.matchMethod, m.status, m.matchedTerm, now, now);
  }
  return matches;
}

/**
 * Batch match all questions in a course deterministically (idempotent, preserves manual overrides).
 */
export function batchMatchCourseQuestions(courseId: string): {
  processed: number;
  confirmedLinks: number;
  pendingLinks: number;
  linkedQuestions: number;
  unlinkedQuestions: number;
  associationRate: number;
} {
  const kps = loadCourseKPs(courseId);
  const questions = db
    .prepare('SELECT id, chapter_id, stem, options_json, explanation, knowledge_points_json, tags_json, specialty_tag, scope_status FROM questions WHERE course_id = ?')
    .all(courseId) as Array<Record<string, unknown>>;

  const now = nowIso();
  const upsert = db.prepare(`
    INSERT INTO question_knowledge_points (question_id, kp_id, confidence, match_method, status, matched_term, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(question_id, kp_id) DO UPDATE SET
      confidence = CASE WHEN question_knowledge_points.match_method = 'manual' THEN question_knowledge_points.confidence ELSE excluded.confidence END,
      match_method = CASE WHEN question_knowledge_points.match_method = 'manual' THEN 'manual' ELSE excluded.match_method END,
      status = CASE WHEN question_knowledge_points.match_method = 'manual' OR question_knowledge_points.status = 'rejected' THEN question_knowledge_points.status ELSE excluded.status END,
      matched_term = CASE WHEN question_knowledge_points.match_method = 'manual' THEN question_knowledge_points.matched_term ELSE excluded.matched_term END,
      updated_at = excluded.updated_at
  `);

  let confirmedLinks = 0;
  let pendingLinks = 0;

  db.exec('BEGIN TRANSACTION');
  try {
    for (const row of questions) {
      const matches = matchQuestionToKPs(
        {
          id: String(row.id),
          chapterId: row.chapter_id ? String(row.chapter_id) : null,
          stem: String(row.stem || ''),
          options: safeJsonParse<string[]>(String(row.options_json || '[]'), []),
          explanation: String(row.explanation || ''),
          knowledgePoints: safeJsonParse<string[]>(String(row.knowledge_points_json || '[]'), []),
          tags: safeJsonParse<string[]>(String(row.tags_json || '[]'), []),
          specialtyTag: String(row.specialty_tag || ''),
        },
        kps
      );
      for (const m of matches) {
        upsert.run(String(row.id), m.kpId, m.confidence, m.matchMethod, m.status, m.matchedTerm, now, now);
        if (m.status === 'confirmed') confirmedLinks += 1;
        else pendingLinks += 1;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const report = getCourseMatchReport(courseId);
  return {
    processed: questions.length,
    confirmedLinks,
    pendingLinks,
    linkedQuestions: report.linkedConfirmedQuestions,
    unlinkedQuestions: report.unlinkedQuestions,
    associationRate: report.associationRate,
  };
}

export function getCourseMatchReport(courseId: string): CourseMatchReport {
  const course = db.prepare('SELECT id, name FROM courses WHERE id = ?').get(courseId) as
    | { id: string; name: string }
    | undefined;
  const courseName = course?.name || '';

  const totalQuestions = (db.prepare('SELECT COUNT(*) AS c FROM questions WHERE course_id = ?').get(courseId) as { c: number }).c;
  const inScopeQuestions = (
    db
      .prepare("SELECT COUNT(*) AS c FROM questions WHERE course_id = ? AND scope_status != 'out_of_scope'")
      .get(courseId) as { c: number }
  ).c;

  const linkedAll = (
    db
      .prepare(`
        SELECT COUNT(DISTINCT qkp.question_id) AS c
        FROM question_knowledge_points qkp
        JOIN questions q ON qkp.question_id = q.id
        WHERE q.course_id = ? AND qkp.status = 'confirmed'
      `)
      .get(courseId) as { c: number }
  ).c;

  const linkedInScope = (
    db
      .prepare(`
        SELECT COUNT(DISTINCT qkp.question_id) AS c
        FROM question_knowledge_points qkp
        JOIN questions q ON qkp.question_id = q.id
        WHERE q.course_id = ? AND q.scope_status != 'out_of_scope' AND qkp.status = 'confirmed'
      `)
      .get(courseId) as { c: number }
  ).c;

  const pendingQ = (
    db
      .prepare(`
        SELECT COUNT(DISTINCT qkp.question_id) AS c
        FROM question_knowledge_points qkp
        JOIN questions q ON qkp.question_id = q.id
        WHERE q.course_id = ? AND qkp.status = 'pending_review'
          AND qkp.question_id NOT IN (
            SELECT question_id FROM question_knowledge_points WHERE status = 'confirmed'
          )
      `)
      .get(courseId) as { c: number }
  ).c;

  const pendingRows = db
    .prepare(`
      SELECT qkp.question_id, substr(q.stem, 1, 120) AS stem_preview, qkp.kp_id, kp.name AS kp_name,
             qkp.confidence, qkp.match_method, qkp.matched_term
      FROM question_knowledge_points qkp
      JOIN questions q ON qkp.question_id = q.id
      JOIN knowledge_points kp ON qkp.kp_id = kp.id
      WHERE q.course_id = ? AND qkp.status = 'pending_review'
      ORDER BY qkp.confidence DESC
      LIMIT 60
    `)
    .all(courseId) as Array<Record<string, unknown>>;

  const unlinkedRows = db
    .prepare(`
      SELECT q.id, q.type, substr(q.stem, 1, 120) AS stem_preview, q.knowledge_points_json
      FROM questions q
      WHERE q.course_id = ? AND q.scope_status != 'out_of_scope'
        AND q.id NOT IN (
          SELECT question_id FROM question_knowledge_points WHERE status IN ('confirmed', 'pending_review')
        )
      LIMIT 50
    `)
    .all(courseId) as Array<Record<string, unknown>>;

  const unlinkedCount = Math.max(0, inScopeQuestions - linkedInScope - pendingQ);

  return {
    courseId,
    courseName,
    totalQuestions,
    inScopeQuestions,
    linkedConfirmedQuestions: linkedInScope,
    pendingReviewQuestions: pendingQ,
    unlinkedQuestions: unlinkedCount,
    associationRate: inScopeQuestions > 0 ? Math.round((linkedInScope / inScopeQuestions) * 1000) / 10 : 0,
    overallAssociationRate: totalQuestions > 0 ? Math.round((linkedAll / totalQuestions) * 1000) / 10 : 0,
    pendingLinks: pendingRows.map((r) => ({
      questionId: String(r.question_id),
      stemPreview: String(r.stem_preview || ''),
      kpId: String(r.kp_id),
      kpName: String(r.kp_name),
      confidence: Number(r.confidence),
      matchMethod: String(r.match_method),
      matchedTerm: String(r.matched_term || ''),
    })),
    unlinkedSamples: unlinkedRows.map((r) => ({
      questionId: String(r.id),
      type: String(r.type),
      stemPreview: String(r.stem_preview || ''),
      rawKpNames: safeJsonParse<string[]>(String(r.knowledge_points_json || '[]'), []),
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
