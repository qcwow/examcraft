import type {
  ConfirmedNormalSkip,
  ExamCompletenessStatus,
  ExamPaperKind,
  ExamTemplateQuestionEntry,
  ExpectedCountSource,
  PaperSourceCategory,
  PastPaperAuditReport,
  PastPaperCompletenessDimension,
  PastPaperEdition,
  PastPaperReviewStatus,
  QuestionScoreSource,
} from '../../../shared/contracts/index.ts';

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function defaultScoreForQuestionType(type: string): number {
  switch (type) {
    case 'single_choice':
    case 'multiple_choice':
      return 2;
    case 'true_false':
    case 'fill_blank':
      return 1;
    case 'short_answer':
      return 5;
    case 'calculation':
    case 'code_reading':
    case 'code_fill':
      return 8;
    case 'modeling':
    case 'programming':
    case 'analysis':
    case 'proof':
      return 10;
    case 'material_analysis':
      return 15;
    default:
      return 5;
  }
}

export function normalizeReviewStatus(raw: unknown): PastPaperReviewStatus {
  const s = String(raw || '').trim();
  if (
    s === 'pending_review' ||
    s === 'ai_prereviewed' ||
    s === 'in_review' ||
    s === 'partially_verified' ||
    s === 'human_verified'
  ) {
    return s;
  }
  return 'pending_review';
}

export function normalizePaperEdition(raw: unknown): PastPaperEdition {
  const s = String(raw || '').trim();
  if (
    s === 'full_original' ||
    s === 'recall_edition' ||
    s === 'excerpt' ||
    s === 'teacher_selected' ||
    s === 'partial_original'
  ) {
    return s;
  }
  return 'full_original';
}

export function normalizeExpectedCountSource(raw: unknown): ExpectedCountSource {
  const s = String(raw || '').trim();
  if (
    s === 'original_paper' ||
    s === 'manual_confirmed' ||
    s === 'ai_detected' ||
    s === 'inferred' ||
    s === 'unknown'
  ) {
    return s;
  }
  return 'unknown';
}

export function normalizePaperSourceCategory(
  raw: unknown,
  paperMeta?: Record<string, unknown>
): PaperSourceCategory {
  const candidate = String(raw || paperMeta?.paperSourceCategory || '').trim();
  if (
    candidate === 'past_exam' ||
    candidate === 'textbook_paper' ||
    candidate === 'teacher_paper' ||
    candidate === 'practice_set'
  ) {
    return candidate;
  }
  return 'past_exam';
}

export function normalizeQuestionScoreSource(raw: unknown): QuestionScoreSource | null {
  if (
    raw === 'original_paper' ||
    raw === 'manual_confirmed' ||
    raw === 'estimated_by_type' ||
    raw === 'none'
  ) {
    return raw;
  }
  return null;
}

export function classifyTemplatePaperKind(row: Record<string, unknown>): ExamPaperKind {
  const rawKind = String(row.paper_kind || '').trim();
  if (
    rawKind === 'past_exam' ||
    rawKind === 'ai_fresh' ||
    rawKind === 'bank_only' ||
    rawKind === 'hybrid' ||
    rawKind === 'user_shared'
  ) {
    if (rawKind !== 'hybrid') return rawKind;
  }

  const cov = safeJsonParse<Record<string, unknown>>(String(row.scope_coverage_json || '{}'), {});
  const srcMode = String(row.source_mode || '').trim();
  const hasPastProvenance =
    Boolean(row.import_job_id) ||
    Boolean(row.source_material_id) ||
    Boolean(row.exam_year) ||
    Boolean(row.paper_variant) ||
    Boolean(cov.importJobId) ||
    Boolean(cov.sourceMaterialId) ||
    Boolean(cov.examYear) ||
    Boolean(cov.paperVariant) ||
    srcMode === 'past_exam' ||
    srcMode === 'past_exam_import';

  if (hasPastProvenance) return 'past_exam';
  if (srcMode === 'ai_fresh') return 'ai_fresh';
  if (srcMode === 'bank_only') return 'bank_only';
  if (srcMode === 'shared_bank' || srcMode === 'user_shared') return 'user_shared';
  return 'hybrid';
}

export function parseConfirmedNormalSkips(rawJson: unknown): ConfirmedNormalSkip[] {
  const arr = safeJsonParse<Array<Record<string, unknown>>>(String(rawJson || '[]'), []);
  return arr
    .filter((it) => it && typeof it.rawNumber === 'string' && it.rawNumber.trim())
    .map((it) => ({
      rawNumber: String(it.rawNumber).trim(),
      sectionTitle: String(it.sectionTitle || '').trim(),
      reason: String(it.reason || '原卷本身跳号').trim(),
      confirmedBy: String(it.confirmedBy || ''),
      confirmedAt: String(it.confirmedAt || ''),
      status: it.status === 'unconfirmed' ? 'unconfirmed' : 'normal_skip',
    }));
}

export function parseTemplateQuestionEntries(rawJson: unknown): ExamTemplateQuestionEntry[] {
  const arr = safeJsonParse<Array<Record<string, unknown>>>(String(rawJson || '[]'), []);
  return arr
    .filter((it) => it && typeof it.questionId === 'string' && it.questionId.trim())
    .map((it, idx) => {
      const qType = typeof it.type === 'string' && it.type.trim() ? it.type : 'short_answer';
      const explicitSource = normalizeQuestionScoreSource(it.scoreSource);
      const rawScore = it.score !== undefined && it.score !== null ? Number(it.score) : NaN;
      const rawOriginal = it.originalScore !== undefined && it.originalScore !== null ? Number(it.originalScore) : NaN;
      const rawMax = it.maxScore !== undefined && it.maxScore !== null ? Number(it.maxScore) : NaN;

      let scoreSource: QuestionScoreSource;
      let originalScore: number | null = null;
      let maxScore: number;
      let score: number | undefined;

      if (explicitSource) {
        scoreSource = explicitSource;
        if (explicitSource === 'original_paper' || explicitSource === 'manual_confirmed') {
          const val =
            Number.isFinite(rawOriginal) && rawOriginal > 0
              ? rawOriginal
              : Number.isFinite(rawScore) && rawScore > 0
                ? rawScore
                : Number.isFinite(rawMax) && rawMax > 0
                  ? rawMax
                  : 0;
          if (val > 0) {
            originalScore = val;
            score = val;
            maxScore = val;
          } else {
            scoreSource = 'none';
            originalScore = null;
            score = undefined;
            maxScore = 0;
          }
        } else if (explicitSource === 'none') {
          originalScore = null;
          score = undefined;
          maxScore = 0;
        } else {
          originalScore = null;
          score = undefined;
          maxScore = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : defaultScoreForQuestionType(qType);
        }
      } else if (Number.isFinite(rawScore) && rawScore > 0) {
        scoreSource = 'original_paper';
        originalScore = rawScore;
        score = rawScore;
        maxScore = rawScore;
      } else if (Number.isFinite(rawMax) && rawMax > 0) {
        scoreSource = 'estimated_by_type';
        originalScore = null;
        score = undefined;
        maxScore = rawMax;
      } else {
        scoreSource = 'none';
        originalScore = null;
        score = undefined;
        maxScore = 0;
      }

      const rawBbox = it.bbox;
      const bbox =
        Array.isArray(rawBbox) &&
        rawBbox.length === 4 &&
        rawBbox.every((v) => typeof v === 'number' && Number.isFinite(v))
          ? (rawBbox as [number, number, number, number])
          : null;

      const itemReviewStatus =
        it.itemReviewStatus === 'pending' ||
        it.itemReviewStatus === 'ai_checked' ||
        it.itemReviewStatus === 'verified' ||
        it.itemReviewStatus === 'flagged'
          ? it.itemReviewStatus
          : undefined;

      return {
        questionId: String(it.questionId),
        maxScore,
        score,
        scoreSource,
        originalScore,
        order: typeof it.order === 'number' ? it.order : idx + 1,
        rawNumber: typeof it.rawNumber === 'string' && it.rawNumber.trim() ? it.rawNumber.trim() : String(idx + 1),
        sectionTitle: typeof it.sectionTitle === 'string' ? it.sectionTitle.trim() : '',
        type: typeof it.type === 'string' ? it.type : undefined,
        outOfScope: Boolean(it.outOfScope),
        matchConfidence:
          typeof it.matchConfidence === 'number' && Number.isFinite(it.matchConfidence)
            ? it.matchConfidence
            : null,
        sourcePage:
          typeof it.sourcePage === 'number' && Number.isFinite(it.sourcePage) ? Math.round(it.sourcePage) : null,
        bbox,
        itemReviewStatus,
        reviewNote: typeof it.reviewNote === 'string' ? it.reviewNote : undefined,
      };
    });
}

// ===== CHINESE / NESTED / PER-SECTION QUESTION NUMBER PARSER =====

const CN_DIGIT_MAP: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

export function parseChineseNumeral(text: string): number | null {
  const s = text.trim();
  if (!s) return null;
  if (/^[零一二两三四五六七八九十百]+$/.test(s)) {
    if (s === '十') return 10;
    let total = 0;
    let current = 0;
    for (const ch of s) {
      if (ch === '百') {
        total += (current || 1) * 100;
        current = 0;
      } else if (ch === '十') {
        total += (current || 1) * 10;
        current = 0;
      } else if (CN_DIGIT_MAP[ch] !== undefined) {
        current = CN_DIGIT_MAP[ch];
      } else {
        return null;
      }
    }
    total += current;
    return total > 0 && total <= 300 ? total : null;
  }
  return null;
}

export interface ParsedRawNumber {
  major: number | null;
  sub: string | null;
  isNested: boolean;
  isChinese: boolean;
  normalizedLabel: string;
}

/**
 * Parses Arabic, nested (`1(1)`, `1.2`, `1-a`), and Chinese (`第一题`, `三`, `（二）`) raw question numbers.
 */
export function parseRawQuestionNumber(raw: string): ParsedRawNumber {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    return { major: null, sub: null, isNested: false, isChinese: false, normalizedLabel: '' };
  }

  // Nested Arabic forms: "1(2)", "1（2）", "1.2", "1-a", "3-(1)"
  const nestedM = trimmed.match(/^第?\s*(\d{1,3})\s*(?:[-.]|[（(])\s*([0-9a-zA-Z一二三四五六七八九十]+)\s*[)）]?$/);
  if (nestedM) {
    const major = Number(nestedM[1]);
    if (major > 0 && major <= 300) {
      return {
        major,
        sub: nestedM[2],
        isNested: true,
        isChinese: false,
        normalizedLabel: `${major}(${nestedM[2]})`,
      };
    }
  }

  // Plain Arabic: "1", "第12题", "12.", "(12)", "Q12"
  const arabicM = trimmed.match(/^(?:第|Q|#)?\s*[（(]?\s*(\d{1,3})\s*[)）.]?\s*题?$/i);
  if (arabicM) {
    const major = Number(arabicM[1]);
    if (major > 0 && major <= 300) {
      return {
        major,
        sub: null,
        isNested: false,
        isChinese: false,
        normalizedLabel: String(major),
      };
    }
  }

  // Chinese numeral: "一", "第三题", "（四）", "十二、"
  const cnM = trimmed.match(/^第?\s*[（(]?\s*([一二两三四五六七八九十百]+)\s*[)）\.、]?\s*题?$/);
  if (cnM) {
    const val = parseChineseNumeral(cnM[1]);
    if (val !== null) {
      return {
        major: val,
        sub: null,
        isNested: false,
        isChinese: true,
        normalizedLabel: String(val),
      };
    }
  }

  // Fallback: extract leading integer if present
  const leadM = trimmed.match(/(\d{1,3})/);
  if (leadM) {
    const major = Number(leadM[1]);
    if (major > 0 && major <= 300) {
      return {
        major,
        sub: null,
        isNested: /[（(.-]/.test(trimmed),
        isChinese: false,
        normalizedLabel: String(major),
      };
    }
  }

  return { major: null, sub: null, isNested: false, isChinese: false, normalizedLabel: trimmed };
}

export function buildSkipMatchKey(sectionTitle: string, rawNumber: string): string {
  const sec = String(sectionTitle || '').trim();
  const parsed = parseRawQuestionNumber(rawNumber);
  const numPart = parsed.major !== null ? String(parsed.major) : String(rawNumber || '').trim();
  return `${sec}::${numPart}`;
}

export interface NumberingAnalysisResult {
  numberingStyle: PastPaperAuditReport['numberingStyle'];
  suspectedMissingNumbers: string[];
  suspectedGapEntries: Array<{ sectionTitle: string; rawNumber: string; displayLabel: string }>;
}

/**
 * Smart numbering analyzer:
 * - Recognizes per-section independent numbering (each section restarting from 1)
 * - Recognizes whole-paper continuous numbering across sections
 * - Recognizes nested sub-questions (`1(1)`, `1(2)`) without treating siblings as missing major numbers
 * - Recognizes Chinese numerals (`一、二、三`)
 * - Respects `confirmedNormalSkips` and special editions (`excerpt`, `teacher_selected`, `recall_edition`)
 */
export function analyzeNumberingContinuity(
  entries: ExamTemplateQuestionEntry[],
  confirmedSkips: ConfirmedNormalSkip[] = [],
  paperEdition: PastPaperEdition = 'full_original'
): NumberingAnalysisResult {
  if (entries.length === 0) {
    return { numberingStyle: 'continuous', suspectedMissingNumbers: [], suspectedGapEntries: [] };
  }

  // Build skip lookup sets (match both exact section+number and display label)
  const confirmedKeySet = new Set<string>();
  const confirmedLabelSet = new Set<string>();
  for (const s of confirmedSkips) {
    confirmedKeySet.add(buildSkipMatchKey(s.sectionTitle, s.rawNumber));
    confirmedKeySet.add(buildSkipMatchKey('', s.rawNumber));
    confirmedLabelSet.add(s.rawNumber.trim());
    if (s.sectionTitle) {
      confirmedLabelSet.add(`${s.sectionTitle}第${s.rawNumber}题`);
    }
    confirmedLabelSet.add(`第${s.rawNumber}题`);
  }

  const parsedEntries = entries.map((e) => ({
    entry: e,
    sec: (e.sectionTitle || '').trim(),
    parsed: parseRawQuestionNumber(e.rawNumber || ''),
  }));

  const hasNested = parsedEntries.some((p) => p.parsed.isNested);
  const distinctSections = Array.from(new Set(parsedEntries.map((p) => p.sec).filter(Boolean)));

  // Determine whether sections restart numbering independently (e.g. multiple sections start at 1)
  const sectionGroups = new Map<string, number[]>();
  for (const item of parsedEntries) {
    if (item.parsed.major === null) continue;
    const key = item.sec || '__all__';
    const arr = sectionGroups.get(key) || [];
    arr.push(item.parsed.major);
    sectionGroups.set(key, arr);
  }

  let sectionsRestartingAtOne = 0;
  for (const nums of sectionGroups.values()) {
    if (nums.length > 0 && Math.min(...nums) <= 2) {
      sectionsRestartingAtOne += 1;
    }
  }

  const isPerSection = distinctSections.length >= 2 && sectionsRestartingAtOne >= 2;
  let numberingStyle: PastPaperAuditReport['numberingStyle'] = 'continuous';
  if (hasNested && isPerSection) numberingStyle = 'mixed';
  else if (hasNested) numberingStyle = 'nested';
  else if (isPerSection) numberingStyle = 'per_section';

  // For excerpt / teacher_selected papers, non-continuous numbering is intentional by definition!
  if (paperEdition === 'excerpt' || paperEdition === 'teacher_selected') {
    return {
      numberingStyle: 'non_continuous',
      suspectedMissingNumbers: [],
      suspectedGapEntries: [],
    };
  }

  const suspectedGapEntries: Array<{ sectionTitle: string; rawNumber: string; displayLabel: string }> = [];

  if (isPerSection || distinctSections.length <= 1) {
    // Check each section independently (handles single-section & per-section restart from 1!)
    for (const [secKey, nums] of sectionGroups.entries()) {
      const uniqueNums = Array.from(new Set(nums)).sort((a, b) => a - b);
      if (uniqueNums.length < 2) continue;
      const min = uniqueNums[0];
      const max = uniqueNums[uniqueNums.length - 1];
      if (max - min > 150) {
        numberingStyle = 'non_continuous';
        continue;
      }
      const set = new Set(uniqueNums);
      const start = min <= 3 ? 1 : min;
      const sectionLabel = secKey === '__all__' ? '' : secKey;
      for (let k = start; k <= max; k++) {
        if (!set.has(k)) {
          const displayLabel = sectionLabel ? `${sectionLabel}第${k}题` : `第${k}题`;
          const key = buildSkipMatchKey(sectionLabel, String(k));
          if (confirmedKeySet.has(key) || confirmedLabelSet.has(displayLabel) || confirmedLabelSet.has(String(k))) {
            continue;
          }
          suspectedGapEntries.push({
            sectionTitle: sectionLabel,
            rawNumber: String(k),
            displayLabel,
          });
          if (suspectedGapEntries.length >= 40) break;
        }
      }
      if (suspectedGapEntries.length >= 40) break;
    }
  } else {
    // Continuous numbering across multiple sections (e.g. Section 1: 1..10, Section 2: 11..15)
    const allNums = parsedEntries
      .map((p) => p.parsed.major)
      .filter((n): n is number => n !== null);
    const uniqueNums = Array.from(new Set(allNums)).sort((a, b) => a - b);
    if (uniqueNums.length >= 2) {
      const min = uniqueNums[0];
      const max = uniqueNums[uniqueNums.length - 1];
      if (max - min <= 150) {
        const set = new Set(uniqueNums);
        const start = min <= 3 ? 1 : min;
        for (let k = start; k <= max; k++) {
          if (!set.has(k)) {
            const displayLabel = `第${k}题`;
            const key = buildSkipMatchKey('', String(k));
            if (confirmedKeySet.has(key) || confirmedLabelSet.has(displayLabel) || confirmedLabelSet.has(String(k))) {
              continue;
            }
            // Infer nearest section title for this gap
            const nearest = parsedEntries.find((p) => p.parsed.major !== null && p.parsed.major > k);
            suspectedGapEntries.push({
              sectionTitle: nearest?.sec || '',
              rawNumber: String(k),
              displayLabel,
            });
            if (suspectedGapEntries.length >= 40) break;
          }
        }
      } else {
        numberingStyle = 'non_continuous';
      }
    }
  }

  return {
    numberingStyle,
    suspectedMissingNumbers: suspectedGapEntries.map((g) => g.displayLabel),
    suspectedGapEntries,
  };
}

export interface QuestionAuditRowInput {
  id: string;
  type: string;
  answer: string;
  needs_image: number | null;
  scope_status: string | null;
  verified_status: string | null;
  quality_status: string | null;
  source_question_no?: string | null;
}

/**
 * Pure, zero-DB completeness & audit calculator.
 * Consumes pre-fetched question & media maps so BOTH single-paper views AND batch cache builders share one single source of truth!
 */
export function computePastPaperAuditFromData(params: {
  row: Record<string, unknown>;
  questionMap: Map<string, QuestionAuditRowInput>;
  mediaCountMap: Map<string, number>;
}): {
  audit: PastPaperAuditReport;
  enrichedEntries: ExamTemplateQuestionEntry[];
} {
  const { row, questionMap, mediaCountMap } = params;
  const entries = parseTemplateQuestionEntries(row.question_items_json);
  const cov = safeJsonParse<Record<string, unknown>>(String(row.scope_coverage_json || '{}'), {});
  const paperMeta = safeJsonParse<Record<string, unknown>>(String(row.paper_meta_json || '{}'), {});
  const paperEdition = normalizePaperEdition(row.paper_edition || paperMeta.paperEdition);
  const confirmedNormalSkips = parseConfirmedNormalSkips(
    row.confirmed_normal_skips_json || JSON.stringify(paperMeta.confirmedNormalSkips || [])
  );

  const seenIds = new Set<string>();
  const duplicateQuestionIds: string[] = [];
  const missingSlotNumbers: string[] = [];
  const missingImageNumbers: string[] = [];
  const missingAnswerNumbers: string[] = [];
  let missingSlotCount = 0;
  let missingImageCount = 0;
  let missingAnswerCount = 0;
  let outOfScopeCount = 0;
  let originalScoreItemCount = 0;
  let manualConfirmedScoreItemCount = 0;
  let estimatedScoreItemCount = 0;
  let noScoreItemCount = 0;
  let confirmedScoreSum = 0;
  let estimatedScoreSum = 0;

  const enrichedEntries = entries.map((e, idx) => {
    if (seenIds.has(e.questionId)) duplicateQuestionIds.push(e.questionId);
    seenIds.add(e.questionId);

    const q = questionMap.get(e.questionId);
    const isAvailable = Boolean(q && String(q.quality_status || 'unverified') !== 'disabled');
    const displayNo = e.rawNumber ? `第${e.rawNumber}题` : `第${idx + 1}题`;
    const scoreSource: QuestionScoreSource = e.scoreSource || 'estimated_by_type';

    if (!isAvailable) {
      missingSlotCount += 1;
      missingSlotNumbers.push(displayNo);
    } else if (q) {
      const hasMedia = (mediaCountMap.get(e.questionId) || 0) > 0;
      const isMissingImg = Number(q.needs_image || 0) === 1 && !hasMedia;
      const isMissingAns = !String(q.answer || '').trim();
      const isOutOfScope = String(q.scope_status || 'in_scope') === 'out_of_scope';

      if (isMissingImg) {
        missingImageCount += 1;
        missingImageNumbers.push(displayNo);
      }
      if (isMissingAns) {
        missingAnswerCount += 1;
        missingAnswerNumbers.push(displayNo);
      }
      if (isOutOfScope) outOfScopeCount += 1;

      if (scoreSource === 'original_paper') {
        originalScoreItemCount += 1;
        confirmedScoreSum += e.maxScore;
      } else if (scoreSource === 'manual_confirmed') {
        manualConfirmedScoreItemCount += 1;
        confirmedScoreSum += e.maxScore;
      } else if (scoreSource === 'estimated_by_type') {
        estimatedScoreItemCount += 1;
        estimatedScoreSum += e.maxScore;
      } else {
        noScoreItemCount += 1;
      }
    }

    return {
      ...e,
      scoreSource,
      type: e.type || (q ? String(q.type || '') : undefined),
      outOfScope: q ? String(q.scope_status || 'in_scope') === 'out_of_scope' : Boolean(e.outOfScope),
    };
  });

  confirmedScoreSum = Math.round(confirmedScoreSum * 10) / 10;
  estimatedScoreSum = Math.round(estimatedScoreSum * 10) / 10;
  const actualTotalScore = Math.round((confirmedScoreSum + estimatedScoreSum) * 10) / 10;
  const availableCount = Math.max(0, enrichedEntries.length - missingSlotCount);
  const confirmedItemCount = originalScoreItemCount + manualConfirmedScoreItemCount;

  // Smart numbering continuity analysis (respects per-section numbering, nested sub-questions, Chinese numerals, and confirmed normal skips!)
  const numberingAnalysis = analyzeNumberingContinuity(enrichedEntries, confirmedNormalSkips, paperEdition);
  const suspectedMissingNumbers = numberingAnalysis.suspectedMissingNumbers;

  // CRITICAL P0 FIX: Distinguish reliable expectedCount from inferred/unknown!
  // NEVER invent `availableCount + suspectedMissingNumbers.length` as a real expectedCount!
  const storedExpectedRaw =
    row.expected_question_count !== null && row.expected_question_count !== undefined
      ? Number(row.expected_question_count)
      : typeof cov.expectedCount === 'number' && cov.expectedCount > 0
        ? cov.expectedCount
        : null;

  let expectedCountSource: ExpectedCountSource = normalizeExpectedCountSource(
    row.expected_count_source || paperMeta.expectedCountSource
  );
  if (storedExpectedRaw === null && expectedCountSource !== 'unknown') {
    expectedCountSource = 'unknown';
  } else if (storedExpectedRaw !== null && expectedCountSource === 'unknown') {
    expectedCountSource = row.import_job_id ? 'original_paper' : 'inferred';
  }

  const isReliableExpectedSource =
    expectedCountSource === 'original_paper' ||
    expectedCountSource === 'manual_confirmed' ||
    expectedCountSource === 'ai_detected';

  // Admin manual_confirmed count is NEVER overwritten by automatic inference!
  const expectedCount: number | null =
    storedExpectedRaw !== null && storedExpectedRaw > 0
      ? expectedCountSource === 'manual_confirmed'
        ? storedExpectedRaw
        : Math.max(storedExpectedRaw, enrichedEntries.length)
      : missingSlotCount > 0
        ? enrichedEntries.length
        : null;

  const hasReliableCompleteness =
    (isReliableExpectedSource && expectedCount !== null && expectedCount > 0) ||
    (missingSlotCount > 0 && enrichedEntries.length > 0 && expectedCount !== null);

  const origTotalScore =
    row.original_total_score !== null && row.original_total_score !== undefined
      ? Number(row.original_total_score)
      : null;
  const origDuration =
    row.original_duration_minutes !== null && row.original_duration_minutes !== undefined
      ? Number(row.original_duration_minutes)
      : null;

  const durationSource: PastPaperAuditReport['durationSource'] =
    origDuration !== null
      ? paperMeta.durationSource === 'manual_confirmed'
        ? 'manual_confirmed'
        : 'original_paper'
      : 'unverified';
  const totalScoreSource: PastPaperAuditReport['totalScoreSource'] =
    origTotalScore !== null
      ? paperMeta.totalScoreSource === 'manual_confirmed'
        ? 'manual_confirmed'
        : 'original_paper'
      : availableCount > 0 && confirmedItemCount === availableCount
        ? 'sum_of_items'
        : estimatedScoreItemCount > 0
          ? 'estimated'
          : 'unverified';

  const isEditionPartial =
    paperEdition === 'partial_original' ||
    paperEdition === 'recall_edition' ||
    paperEdition === 'excerpt' ||
    paperEdition === 'teacher_selected';

  const isPartialPaper =
    isEditionPartial ||
    missingSlotCount > 0 ||
    suspectedMissingNumbers.length > 0 ||
    (isReliableExpectedSource && expectedCount !== null && availableCount < expectedCount);

  const warnings: string[] = [];
  if (missingSlotCount > 0) {
    warnings.push(
      `原卷清单缺失 ${missingSlotCount} 道题（${missingSlotNumbers.slice(0, 8).join('、')}${
        missingSlotNumbers.length > 8 ? ` 等共 ${missingSlotCount} 题` : ''
      }），已保留原题号占位，不会静默跳题或用 AI 补题`
    );
  }
  if (suspectedMissingNumbers.length > 0) {
    warnings.push(
      `题号连续性检测到 ${suspectedMissingNumbers.length} 处疑似缺题（${suspectedMissingNumbers.slice(0, 8).join('、')}${
        suspectedMissingNumbers.length > 8 ? ` 等共 ${suspectedMissingNumbers.length} 处` : ''
      }），尚未确认原卷总题数，请超管核对或标记正常跳号`
    );
  }
  if (isReliableExpectedSource && expectedCount !== null && availableCount < expectedCount) {
    warnings.push(`当前可作答 ${availableCount}/${expectedCount} 题，成绩仅代表已收录题目得分，不代表完整原卷成绩`);
  }
  if (duplicateQuestionIds.length > 0) {
    warnings.push(`试卷内存在 ${duplicateQuestionIds.length} 道重复题目引用，建议管理员核对去重`);
  }
  if (missingImageCount > 0) {
    warnings.push(
      `有 ${missingImageCount} 道题缺少原卷配图（${missingImageNumbers.slice(0, 6).join('、')}${
        missingImageNumbers.length > 6 ? ' 等' : ''
      }）`
    );
  }
  if (missingAnswerCount > 0) {
    warnings.push(
      `有 ${missingAnswerCount} 道题缺少标准答案（${missingAnswerNumbers.slice(0, 6).join('、')}${
        missingAnswerNumbers.length > 6 ? ' 等' : ''
      }）`
    );
  }
  if (estimatedScoreItemCount > 0) {
    warnings.push(`有 ${estimatedScoreItemCount} 道题原卷未标分值，当前含系统按题型估算分值 ${estimatedScoreSum} 分（待人工核验）`);
  }
  if (noScoreItemCount > 0) {
    warnings.push(`有 ${noScoreItemCount} 道题暂无分值`);
  }
  if (origTotalScore !== null && Math.abs(actualTotalScore - origTotalScore) > 0.1) {
    warnings.push(`当前可得分 ${actualTotalScore} 分，与原卷满分 ${origTotalScore} 分存在差异`);
  }
  if (durationSource === 'unverified') {
    warnings.push('原卷未标注考试时长，开考计时将使用系统参考时长，亦可切换不限时练习');
  }
  if (outOfScopeCount > 0) {
    warnings.push(`原卷保留了 ${outOfScopeCount} 道当前考纲之外的真题（已标示超纲，原卷模式绝不删题）`);
  }

  let completenessStatus: ExamCompletenessStatus = 'complete';
  const storedStatus = String(row.completeness_status || '');
  if (missingImageCount > 0) {
    completenessStatus = 'missing_image';
  } else if (missingAnswerCount > 0) {
    completenessStatus = 'missing_answer';
  } else if (storedStatus === 'needs_manual_confirm' || duplicateQuestionIds.length > 0) {
    completenessStatus = 'needs_manual_confirm';
  } else if (isPartialPaper || storedStatus === 'partial') {
    completenessStatus = 'partial';
  } else {
    completenessStatus = 'complete';
  }

  // Deterministic completenessPercent ONLY when backed by a reliable expected count!
  const completenessPercent: number | null =
    hasReliableCompleteness && expectedCount && expectedCount > 0
      ? Math.min(100, Math.round((availableCount / expectedCount) * 100))
      : null;

  // 4 separate completeness dimensions
  const questionCompleteness: PastPaperCompletenessDimension = {
    available: availableCount,
    total: hasReliableCompleteness ? expectedCount : null,
    percent: completenessPercent,
    reliable: hasReliableCompleteness,
    label: hasReliableCompleteness
      ? `${availableCount}/${expectedCount} 题`
      : `已收录 ${availableCount} 题${suspectedMissingNumbers.length > 0 ? `（疑似缺 ${suspectedMissingNumbers.length} 处）` : '（总题数待确认）'}`,
  };

  const withAnswerCount = Math.max(0, availableCount - missingAnswerCount);
  const answerCompleteness: PastPaperCompletenessDimension = {
    available: withAnswerCount,
    total: availableCount,
    percent: availableCount > 0 ? Math.round((withAnswerCount / availableCount) * 100) : null,
    reliable: availableCount > 0,
    label: availableCount > 0 ? `${withAnswerCount}/${availableCount} 题有答案` : '暂无题目',
  };

  const withImageOkCount = Math.max(0, availableCount - missingImageCount);
  const imageCompleteness: PastPaperCompletenessDimension = {
    available: withImageOkCount,
    total: availableCount,
    percent: availableCount > 0 ? Math.round((withImageOkCount / availableCount) * 100) : null,
    reliable: availableCount > 0,
    label: missingImageCount === 0 ? '配图完整' : `缺图 ${missingImageCount} 题`,
  };

  const scoreCompleteness: PastPaperCompletenessDimension = {
    available: confirmedItemCount,
    total: availableCount,
    percent: availableCount > 0 ? Math.round((confirmedItemCount / availableCount) * 100) : null,
    reliable: availableCount > 0,
    label:
      availableCount === 0
        ? '暂无题目'
        : confirmedItemCount === availableCount
          ? '分值已确认'
          : `${confirmedItemCount}/${availableCount} 题已确认分值`,
  };

  return {
    audit: {
      expectedCount: hasReliableCompleteness ? expectedCount : null,
      expectedCountSource,
      paperEdition,
      restoredCount: availableCount,
      completenessStatus,
      completenessPercent,
      hasReliableCompleteness,
      numberingStyle: numberingAnalysis.numberingStyle,
      missingNumbers: suspectedMissingNumbers,
      suspectedMissingNumbers,
      confirmedNormalSkips,
      missingSlotCount,
      missingSlotNumbers,
      duplicateQuestionIds,
      missingImageCount,
      missingImageNumbers,
      missingAnswerCount,
      missingAnswerNumbers,
      outOfScopeCount,
      hasScorePerItem: availableCount > 0 && confirmedItemCount === availableCount,
      actualTotalScore,
      confirmedScoreSum,
      estimatedScoreSum,
      originalScoreItemCount,
      manualConfirmedScoreItemCount,
      estimatedScoreItemCount,
      noScoreItemCount,
      originalTotalScore: origTotalScore,
      originalDurationMinutes: origDuration,
      durationSource,
      totalScoreSource,
      isPartialPaper,
      questionCompleteness,
      answerCompleteness,
      imageCompleteness,
      scoreCompleteness,
      warnings,
    },
    enrichedEntries,
  };
}
