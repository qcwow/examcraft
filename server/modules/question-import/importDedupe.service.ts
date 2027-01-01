import type {
  AuthUser,
  ImportDuplicateInfo,
  ImportDuplicateKind,
  ImportRecommendedKp,
} from '../../../shared/contracts/index.ts';
import { db, safeJsonParse } from '../../db.ts';
import { computeStemHash } from '../../services/bankHealth.ts';
import { computeQuestionFingerprint, computeTextSimilarity } from '../../services/questionQuality.ts';

function normalizeStemLoose(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/^\s*(?:第\s*)?\d+\s*[.、:：\)]\s*/, '')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function normalizeOptionBody(opt: string): string {
  return String(opt || '')
    .trim()
    .replace(/^[A-Ha-h]\s*[.。、\)）:：\s]+/, '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

function parseOptionMap(options: string[]): Map<string, string> {
  const map = new Map<string, string>();
  options.forEach((raw, idx) => {
    const trimmed = String(raw || '').trim();
    const m = trimmed.match(/^([A-Ha-h])\s*[.。、\)）:：\s]+([\s\S]*)$/);
    const letter = m ? m[1].toUpperCase() : String.fromCharCode(65 + idx);
    const body = normalizeOptionBody(m ? m[2] : trimmed);
    if (body) map.set(letter, body);
  });
  return map;
}

function extractAnswerLettersSimple(ans: string): string[] {
  const cleaned = String(ans || '')
    .trim()
    .toUpperCase()
    .replace(/^(?:答案|参考答案|标准答案)[:：\s]*/, '')
    .replace(/[^A-H]/g, '');
  if (!cleaned) return [];
  return Array.from(new Set(cleaned.split(''))).sort();
}

function normalizeAnswerLoose(ans: string): string {
  return String(ans || '')
    .trim()
    .toUpperCase()
    .replace(/^(?:答案|参考答案|标准答案)[:：\s]*/, '')
    .replace(/[\s，,、;；.。]+/g, '');
}

/**
 * Compares two answers semantically, taking choice option order into account!
 * When options are shuffled (e.g. A/B swapped), "A" pointing to "62" and "B" pointing to "62"
 * are semantically EQUAL; whereas "B" pointing to "30" vs "B" pointing to "62" is a CONFLICT!
 */
export function compareAnswersWithOptionMapping(
  candOptions: string[],
  candAnswer: string,
  existOptions: string[],
  existAnswer: string
): { equivalent: boolean; optionOrderChanged: boolean; sameOptionSet: boolean; detail: string } {
  const candNorm = normalizeAnswerLoose(candAnswer);
  const existNorm = normalizeAnswerLoose(existAnswer);

  const hasChoiceOpts = candOptions.length >= 2 && existOptions.length >= 2;
  if (!hasChoiceOpts) {
    const eq = !candNorm || !existNorm ? true : candNorm === existNorm;
    return { equivalent: eq, optionOrderChanged: false, sameOptionSet: false, detail: '' };
  }

  const candBodiesOrdered = candOptions.map(normalizeOptionBody).filter(Boolean);
  const existBodiesOrdered = existOptions.map(normalizeOptionBody).filter(Boolean);
  const sameOptionOrder =
    candBodiesOrdered.length === existBodiesOrdered.length &&
    candBodiesOrdered.every((b, i) => b === existBodiesOrdered[i]);

  const candSorted = [...candBodiesOrdered].sort();
  const existSorted = [...existBodiesOrdered].sort();
  const sameOptionSet =
    candSorted.length === existSorted.length && candSorted.every((b, i) => b === existSorted[i]);

  if (!candNorm || !existNorm) {
    return {
      equivalent: true,
      optionOrderChanged: sameOptionSet && !sameOptionOrder,
      sameOptionSet,
      detail: '',
    };
  }

  const candMap = parseOptionMap(candOptions);
  const existMap = parseOptionMap(existOptions);
  const candLetters = extractAnswerLettersSimple(candAnswer);
  const existLetters = extractAnswerLettersSimple(existAnswer);

  if (candLetters.length > 0 && existLetters.length > 0) {
    const candTexts = candLetters.map((l) => candMap.get(l) || '').filter(Boolean).sort();
    const existTexts = existLetters.map((l) => existMap.get(l) || '').filter(Boolean).sort();

    if (candTexts.length === candLetters.length && existTexts.length === existLetters.length) {
      const sameTexts =
        candTexts.length === existTexts.length && candTexts.every((t, i) => t === existTexts[i]);
      if (sameTexts) {
        return {
          equivalent: true,
          optionOrderChanged: !sameOptionOrder,
          sameOptionSet,
          detail: !sameOptionOrder
            ? `选项顺序变化但对应答案语义一致（本次 ${candLetters.join('')} 对应题库 ${existLetters.join('')}）`
            : '',
        };
      }
      return {
        equivalent: false,
        optionOrderChanged: !sameOptionOrder,
        sameOptionSet,
        detail: !sameOptionOrder
          ? `选项顺序变化且答案指向不同选项内容（题库：${existAnswer} vs 本次：${candAnswer}）`
          : `答案不同（题库：${existAnswer} vs 本次：${candAnswer}）`,
      };
    }
  }

  return {
    equivalent: candNorm === existNorm,
    optionOrderChanged: sameOptionSet && !sameOptionOrder,
    sameOptionSet,
    detail: '',
  };
}

/**
 * Extracts numbers, IP/CIDR blocks, hex constants, and math operands so two problems
 * differing in numerical conditions (e.g. 192.168.1.0/24 vs 10.0.0.0/16) are classified
 * as `numeric_variant` instead of being falsely collapsed as `exact_duplicate`!
 */
function extractNumericSignature(text: string): string[] {
  const matches =
    String(text || '').match(
      /\b(?:\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?|0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g
    ) || [];
  return matches.map((m) => m.toLowerCase());
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function checkFileHashDuplicate(
  courseId: string,
  fileHash: string,
  excludeJobId?: string,
  user?: AuthUser
): { duplicated: boolean; previousJobId?: string; previousPaperName?: string; createdAt?: string } {
  if (!fileHash) return { duplicated: false };
  // Enforce privacy isolation: students only see their own jobs or already-published jobs
  const isAdmin = !user || user.role === 'admin';
  const visibilitySql = isAdmin
    ? ''
    : "AND (j.contributor_user_id = ? OR j.status IN ('published', 'partially_published'))";
  const visParams = isAdmin ? [] : [user.id];

  const row = db
    .prepare(`
      SELECT f.job_id, j.paper_name, j.created_at
      FROM question_import_files f
      JOIN question_import_jobs j ON f.job_id = j.id
      WHERE f.course_id = ? AND f.file_hash = ?
        AND (? = '' OR f.job_id != ?)
        AND j.status NOT IN ('cancelled', 'failed', 'rejected')
        ${visibilitySql}
      ORDER BY j.created_at DESC
      LIMIT 1
    `)
    .get(courseId, fileHash, excludeJobId || '', excludeJobId || '', ...visParams) as
    | { job_id: string; paper_name: string; created_at: string }
    | undefined;
  if (!row) return { duplicated: false };
  return {
    duplicated: true,
    previousJobId: row.job_id,
    previousPaperName: row.paper_name || '历史导入批次',
    createdAt: row.created_at,
  };
}

function classifyCandidateAgainstExisting(params: {
  stem: string;
  options: string[];
  answer: string;
  existStem: string;
  existOptions: string[];
  existAnswer: string;
  similarity: number;
  matchedQuestionId?: string | null;
  matchedDraftItemId?: string | null;
  sourceLabel: string;
}): ImportDuplicateInfo {
  const {
    stem,
    options,
    answer,
    existStem,
    existOptions,
    existAnswer,
    similarity,
    matchedQuestionId = null,
    matchedDraftItemId = null,
    sourceLabel,
  } = params;

  const candNums = extractNumericSignature(stem);
  const existNums = extractNumericSignature(existStem);
  const numsEqual = arraysEqual(candNums, existNums);
  const ansCmp = compareAnswersWithOptionMapping(options, answer, existOptions, existAnswer);
  const roundedSim = Math.round(similarity * 100) / 100;

  if (!numsEqual) {
    return {
      kind: similarity >= 0.88 ? 'numeric_variant' : 'variant',
      matchedQuestionId,
      matchedDraftItemId,
      matchedStemPreview: existStem.slice(0, 120),
      matchedAnswer: existAnswer,
      similarityScore: roundedSim,
      reason: `与${sourceLabel}结构相似（${Math.round(roundedSim * 100)}%），但数值或条件不同，保留为独立变式题`,
      actionOnPublish: 'create_new',
    };
  }

  if (similarity >= 0.88) {
    if (!ansCmp.equivalent) {
      return {
        kind: 'answer_conflict',
        matchedQuestionId,
        matchedDraftItemId,
        matchedStemPreview: existStem.slice(0, 120),
        matchedAnswer: existAnswer,
        similarityScore: roundedSim,
        reason: `与${sourceLabel}题干一致，但${ansCmp.detail || `答案冲突（已有：${existAnswer} vs 本次：${answer}）`}，需人工确认`,
        actionOnPublish: undefined,
        decisionConfirmed: false,
        optionOrderMapped: ansCmp.optionOrderChanged,
      };
    }

    const sameOptionOrder =
      options.length === existOptions.length &&
      options.every((o, i) => normalizeStemLoose(o) === normalizeStemLoose(existOptions[i] || ''));

    const kind: ImportDuplicateKind =
      ansCmp.optionOrderChanged
        ? 'option_order_variant'
        : stem === existStem && sameOptionOrder && similarity >= 0.99
          ? 'exact_duplicate'
          : similarity >= 0.99 && !sameOptionOrder && options.length > 0 && existOptions.length > 0
            ? 'option_order_variant'
            : similarity >= 0.99
              ? 'layout_variant'
              : 'exact_duplicate';

    return {
      kind,
      matchedQuestionId,
      matchedDraftItemId,
      matchedStemPreview: existStem.slice(0, 120),
      matchedAnswer: existAnswer,
      similarityScore: roundedSim,
      reason:
        kind === 'option_order_variant'
          ? `与${sourceLabel}同题但选项顺序不同（${ansCmp.detail || '答案语义一致'}）：发布时可复用原题并记录本卷来源`
          : kind === 'layout_variant'
            ? `与${sourceLabel}同题不同排版：发布时建议复用原题并补充来源`
            : `与${sourceLabel}完全重复：发布时将自动复用已有题目并补充本卷年份/来源记录`,
      actionOnPublish: 'reuse_existing',
      optionOrderMapped: ansCmp.optionOrderChanged,
    };
  }

  return {
    kind: 'similar',
    matchedQuestionId,
    matchedDraftItemId,
    matchedStemPreview: existStem.slice(0, 120),
    matchedAnswer: existAnswer,
    similarityScore: roundedSim,
    reason: `与${sourceLabel}相似（相似度 ${Math.round(roundedSim * 100)}%），建议审核确认是否独立保留`,
    actionOnPublish: 'create_new',
  };
}

/**
 * Multi-layer deduplication against:
 * 1) Existing PUBLIC questions in the target course (strictly excluding private questions & other courses/schools)
 * 2) Optional intra-batch earlier draft items in the SAME import job (`jobId`)
 *
 * Distinguishes: exact_duplicate, layout_variant, option_order_variant (with semantic answer mapping!),
 * numeric_variant, answer_conflict, similar, variant, and none.
 */
export function analyzeQuestionDuplicate(
  courseId: string,
  candidate: {
    stem: string;
    options?: string[];
    answer?: string;
    jobId?: string;
    excludeItemId?: string;
    maxSortOrder?: number;
  }
): ImportDuplicateInfo {
  const stem = String(candidate.stem || '').trim();
  const options = Array.isArray(candidate.options)
    ? candidate.options.map((o) => String(o || '').trim()).filter(Boolean)
    : [];
  const answer = String(candidate.answer || '').trim();

  if (stem.length < 6) {
    return { kind: 'none', similarityScore: 0, reason: '' };
  }

  const stemHash = computeStemHash(stem);
  const fingerprint = computeQuestionFingerprint(stem, options);

  // Layer 1: Exact hash / fingerprint lookup against public course bank ONLY
  const exactRow = db
    .prepare(`
      SELECT id, stem, options_json, answer
      FROM questions
      WHERE course_id = ? AND COALESCE(quality_status, 'unverified') != 'disabled'
        AND (owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public')
        AND (normalized_fingerprint = ? OR stem_hash = ?)
      LIMIT 1
    `)
    .get(courseId, fingerprint, stemHash) as
    | { id: string; stem: string; options_json: string; answer: string }
    | undefined;

  if (exactRow) {
    const existOpts = safeJsonParse<string[]>(exactRow.options_json || '[]', []);
    return classifyCandidateAgainstExisting({
      stem,
      options,
      answer,
      existStem: exactRow.stem,
      existOptions: existOpts,
      existAnswer: exactRow.answer || '',
      similarity: 1,
      matchedQuestionId: exactRow.id,
      sourceLabel: '公共题库已有题目',
    });
  }

  // Layer 2: Similarity scan against course public bank (bounded to latest 600 public questions)
  const pool = db
    .prepare(`
      SELECT id, stem, options_json, answer
      FROM questions
      WHERE course_id = ? AND COALESCE(quality_status, 'unverified') != 'disabled'
        AND (owner_user_id IS NULL AND COALESCE(visibility, 'public') = 'public')
      ORDER BY created_at DESC
      LIMIT 600
    `)
    .all(courseId) as Array<{ id: string; stem: string; options_json: string; answer: string }>;

  let bestPublic: { row: (typeof pool)[number]; sim: number } | null = null;
  for (const row of pool) {
    const sim = computeTextSimilarity(stem, row.stem);
    if (sim >= 0.68 && (!bestPublic || sim > bestPublic.sim)) {
      bestPublic = { row, sim };
    }
  }

  if (bestPublic && bestPublic.sim >= 0.88) {
    return classifyCandidateAgainstExisting({
      stem,
      options,
      answer,
      existStem: bestPublic.row.stem,
      existOptions: safeJsonParse<string[]>(bestPublic.row.options_json || '[]', []),
      existAnswer: bestPublic.row.answer || '',
      similarity: bestPublic.sim,
      matchedQuestionId: bestPublic.row.id,
      sourceLabel: '公共题库已有题目',
    });
  }

  // Layer 3: Intra-batch duplicate check against earlier/other items in the SAME import job
  if (candidate.jobId) {
    const batchItems = db
      .prepare(`
        SELECT id, raw_number, sort_order, stem, options_json, answer, published_question_id
        FROM question_import_items
        WHERE job_id = ? AND status NOT IN ('rejected', 'disabled')
        ORDER BY sort_order ASC, created_at ASC
      `)
      .all(candidate.jobId) as Array<{
      id: string;
      raw_number: string;
      sort_order: number;
      stem: string;
      options_json: string;
      answer: string;
      published_question_id: string | null;
    }>;

    let bestBatch: { row: (typeof batchItems)[number]; sim: number } | null = null;
    for (const item of batchItems) {
      if (candidate.excludeItemId && item.id === candidate.excludeItemId) continue;
      if (candidate.maxSortOrder !== undefined && item.sort_order >= candidate.maxSortOrder) continue;
      const existStem = String(item.stem || '').trim();
      if (existStem.length < 6) continue;
      const existOpts = safeJsonParse<string[]>(item.options_json || '[]', []);
      const sameExact =
        computeStemHash(existStem) === stemHash ||
        computeQuestionFingerprint(existStem, existOpts) === fingerprint;
      const sim = sameExact ? 1 : computeTextSimilarity(stem, existStem);
      if (sim >= 0.88 && (!bestBatch || sim > bestBatch.sim)) {
        bestBatch = { row: item, sim };
      }
    }

    if (bestBatch) {
      const refNum = bestBatch.row.raw_number ? `同批次内第 ${bestBatch.row.raw_number} 题` : '同批次内已有题目';
      return classifyCandidateAgainstExisting({
        stem,
        options,
        answer,
        existStem: bestBatch.row.stem,
        existOptions: safeJsonParse<string[]>(bestBatch.row.options_json || '[]', []),
        existAnswer: bestBatch.row.answer || '',
        similarity: bestBatch.sim,
        matchedQuestionId: bestBatch.row.published_question_id || null,
        matchedDraftItemId: bestBatch.row.id,
        sourceLabel: refNum,
      });
    }
  }

  if (bestPublic) {
    return classifyCandidateAgainstExisting({
      stem,
      options,
      answer,
      existStem: bestPublic.row.stem,
      existOptions: safeJsonParse<string[]>(bestPublic.row.options_json || '[]', []),
      existAnswer: bestPublic.row.answer || '',
      similarity: bestPublic.sim,
      matchedQuestionId: bestPublic.row.id,
      sourceLabel: '公共题库已有题目',
    });
  }

  return { kind: 'none', similarityScore: 0, reason: '' };
}

/**
 * Deterministic multi-KP matcher reusing the course's real knowledge_points & aliases.
 * Distinguishes core vs auxiliary KPs and NEVER force-matches unrelated KPs.
 */
export function matchDraftItemKps(
  courseId: string,
  candidate: {
    stem: string;
    options?: string[];
    answer?: string;
    explanation?: string;
    hintNames?: string[];
    chapterId?: string | null;
  }
): ImportRecommendedKp[] {
  const kps = db
    .prepare(`
      SELECT kp.id, kp.name, kp.aliases_json, kp.formulas, kp.chapter_id, COALESCE(c.title, '未归类章节') AS chapter_title
      FROM knowledge_points kp
      LEFT JOIN chapters c ON kp.chapter_id = c.id
      WHERE kp.course_id = ?
      ORDER BY CASE kp.scope_status WHEN 'must_exam' THEN 0 WHEN 'high_freq' THEN 1 ELSE 2 END, kp.kp_code ASC
    `)
    .all(courseId) as Array<{
    id: string;
    name: string;
    aliases_json: string;
    formulas: string;
    chapter_id: string | null;
    chapter_title: string;
  }>;

  if (kps.length === 0) return [];

  const stemText = `${candidate.stem || ''} ${(candidate.options || []).join(' ')}`.toLowerCase();
  const fullText = `${stemText} ${candidate.answer || ''} ${candidate.explanation || ''}`.toLowerCase();
  const hints = (candidate.hintNames || []).map((h) => h.trim().toLowerCase()).filter(Boolean);

  const scored: Array<{
    kp: (typeof kps)[number];
    score: number;
    reasons: string[];
  }> = [];

  for (const kp of kps) {
    const aliases = safeJsonParse<string[]>(kp.aliases_json || '[]', []);
    const terms = [kp.name, ...aliases].map((t) => t.trim()).filter((t) => t.length >= 2);
    let score = 0;
    const reasons: string[] = [];

    for (const h of hints) {
      if (terms.some((t) => t.toLowerCase() === h || t.toLowerCase().includes(h) || h.includes(t.toLowerCase()))) {
        score += 0.55;
        reasons.push(`表格/提示匹配「${h}」`);
        break;
      }
    }

    for (const term of terms) {
      const low = term.toLowerCase();
      if (stemText.includes(low)) {
        score += low.length >= 4 ? 0.62 : 0.48;
        reasons.push(`题干命中「${term}」`);
        break;
      }
      if (fullText.includes(low)) {
        score += low.length >= 4 ? 0.42 : 0.3;
        reasons.push(`答案/解析命中「${term}」`);
        break;
      }
    }

    if (score < 0.45) {
      const parts = kp.name
        .split(/[、，,与及和\/（）()\s]+/)
        .map((p) => p.trim())
        .filter((p) => p.length >= 2);
      const matchedParts: string[] = [];
      for (const p of parts) {
        if (fullText.includes(p.toLowerCase())) matchedParts.push(p);
      }
      if (matchedParts.length > 0) {
        const partScore = Math.min(0.68, matchedParts.length * 0.32);
        if (partScore > score) {
          score = partScore;
          reasons.push(`命中核心术语：${matchedParts.slice(0, 3).join('、')}`);
        }
      }
    }

    if (score >= 0.3 && candidate.chapterId && kp.chapter_id === candidate.chapterId) {
      score = Math.min(0.98, score + 0.08);
    }

    if (score >= 0.32) {
      scored.push({ kp, score: Math.min(0.98, Math.round(score * 100) / 100), reasons });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 3).map((item, idx) => ({
    kpId: item.kp.id,
    kpName: item.kp.name,
    chapterTitle: item.kp.chapter_title,
    confidence: item.score,
    role: idx === 0 && item.score >= 0.5 ? 'core' : 'auxiliary',
    reason: item.reasons.join('；') || '术语匹配',
    confirmed: item.score >= 0.52,
  }));
}
