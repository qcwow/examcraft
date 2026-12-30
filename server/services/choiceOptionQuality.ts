import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AuthUser } from '../../shared/contracts/index.ts';
import { BACKUPS_DIR, db, nowIso, runInTransaction, safeJsonParse } from '../db.ts';
import { normalizeTerm } from './kpMatcher.ts';
import { HttpError } from './permissions.ts';
import { logSecurityAudit } from './securityAudit.ts';

function computeLocalStemHash(stem: string): string {
  const norm = normalizeTerm(stem).slice(0, 180);
  return crypto.createHash('md5').update(norm).digest('hex').slice(0, 16);
}

function computeLocalFingerprint(stem: string, options: string[] = []): string {
  const norm = (text: string) =>
    String(text || '')
      .toLowerCase()
      .replace(/^[a-e][\.、:：\)\s]+/i, '')
      .replace(/[\s\p{P}\p{S}]+/gu, '')
      .trim();
  const normStem = norm(stem);
  const normOpts = options.map(norm).filter(Boolean).sort().join('|');
  return crypto.createHash('sha1').update(`${normStem}##${normOpts}`).digest('hex').slice(0, 24);
}

export type ChoiceAnomalyCode =
  | 'option_invalid_json'
  | 'option_too_few'
  | 'option_empty'
  | 'option_unlabeled'
  | 'option_merged'
  | 'option_missing'
  | 'option_duplicate'
  | 'answer_not_in_options'
  | 'single_choice_multi_answer'
  | 'multiple_choice_invalid_answer';

export type ChoiceAnomalyCategory =
  | 'option_merged'
  | 'answer_not_in_options'
  | 'option_missing'
  | 'option_duplicate'
  | 'option_empty'
  | 'option_unlabeled'
  | 'option_too_few'
  | 'choice_answer_invalid';

export interface ChoiceAnomalyDetail {
  code: ChoiceAnomalyCode;
  category: ChoiceAnomalyCategory;
  severity: 'error' | 'warning';
  message: string;
  optionIndex?: number;
  label?: string;
}

export interface ChoiceInspectionResult {
  isChoice: boolean;
  valid: boolean;
  hasBlockingError: boolean;
  anomalies: ChoiceAnomalyDetail[];
  primaryCategory: ChoiceAnomalyCategory | null;
  parsedLabels: string[];
  normalizedAnswerLetters: string[];
  repairability: 'none' | 'auto_high' | 'manual_review';
  repairConfidence: 'high' | 'low' | 'none';
  proposedOptions: string[] | null;
  repairSummary: string;
}

export interface ChoiceQuestionImpactSummary {
  attemptCount: number;
  examItemCount: number;
  mistakeCount: number;
  affectedUserCount: number;
  potentiallyMisgradedAttempts: number;
  unselectableAnswerLetters: string[];
}

export interface ChoiceQualityAuditItem {
  questionId: string;
  courseId: string;
  courseName: string;
  type: 'single_choice' | 'multiple_choice';
  source: string;
  visibility: string;
  ownerUserId: string | null;
  verifiedStatus: string;
  qualityStatus: string;
  stem: string;
  rawOptions: string[];
  answer: string;
  anomalies: ChoiceAnomalyDetail[];
  primaryCategory: ChoiceAnomalyCategory;
  repairability: 'auto_high' | 'manual_review';
  repairConfidence: 'high' | 'low' | 'none';
  proposedOptions: string[] | null;
  repairSummary: string;
  impact: ChoiceQuestionImpactSummary;
}

export interface ChoiceQualityScanReport {
  scannedAt: string;
  scope: 'all' | 'course';
  courseId?: string;
  totalQuestionsScanned: number;
  totalChoiceQuestionsScanned: number;
  anomalyCount: number;
  autoRepairableCount: number;
  manualReviewCount: number;
  breakdownByCategory: Record<ChoiceAnomalyCategory, number>;
  breakdownByScope: {
    public: number;
    private: number;
    pastExam: number;
    aiGenerated: number;
    linkedToExams: number;
  };
  items: ChoiceQualityAuditItem[];
}

export interface AffectedGradePreviewItem {
  questionId: string;
  courseId: string;
  courseName: string;
  type: string;
  answer: string;
  unselectableAnswerLetters: string[];
  attemptId: string;
  userIdMasked: string;
  sourceMode: string;
  examId: string | null;
  examTitle: string | null;
  userAnswer: string | null;
  currentEarnedScore: number;
  maxScore: number;
  currentIsCorrect: boolean;
  hasActiveMistake: boolean;
  reason: string;
  recommendedAction: 'manual_review_only' | 'eligible_for_regrade_after_option_fix';
}

export interface ChoiceGradeImpactPreviewReport {
  generatedAt: string;
  questionCount: number;
  affectedAttemptsCount: number;
  potentiallyMisgradedCount: number;
  affectedExamItemsCount: number;
  affectedMistakesCount: number;
  affectedUsersCount: number;
  note: string;
  items: AffectedGradePreviewItem[];
}

const CHOICE_TYPES = new Set(['single_choice', 'multiple_choice']);

// Standard Chinese/English option prefix: A. / A。 / A、 / A) / A） / A: / A： (optionally spaced)
const PUNCT_LABEL_RE = /^\s*([A-Ha-h])\s*([\.。、\)）:：])\s*([\s\S]*)$/;
// Space-separated prefix without punctuation (e.g. "A 共同富裕") — carefully excludes "A 类", "C 语言" etc.
const SPACE_LABEL_RE = /^\s*([A-H])\s+([\s\S]+)$/;

// Common non-option words immediately following a single uppercase letter A-H
const FALSE_POSITIVE_AFTER_LETTER_RE =
  /^(?:类|级|型|端|盘|段|站|位|语言|(?:和|与|或|及)(?=\s|[A-Za-z0-9])|地址|网络|主机|广播|子网|协议|接口|算法|树|图|表|矩阵|向量|集合|空间|节点|结点|点|边|线|面|角|项|组|区|卷|册|版|层|步|阶段)/;

// Known English abbreviations like A.D., B.C., U.S., C.P.U., Ph.D., e.g., i.e.
const ABBREV_PREFIX_RE = /(?:^|[^A-Za-z])(?:[A-Za-z]\.|Ph\.|Mr\.|Mrs\.|Dr\.|vs\.|etc\.|e\.g\.|i\.e\.)$/i;

interface ParsedOption {
  index: number;
  raw: string;
  label: string | null;
  delimiter: string;
  body: string;
}

function isChoiceType(type: string): type is 'single_choice' | 'multiple_choice' {
  return CHOICE_TYPES.has(type);
}

function isProtectedPosition(text: string, pos: number): boolean {
  let parenDepth = 0;
  let cnParenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let inBacktick = false;
  let inMath = false;

  for (let i = 0; i < pos && i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '`') {
      inBacktick = !inBacktick;
      continue;
    }
    if (inBacktick) continue;
    if (ch === '$') {
      inMath = !inMath;
      continue;
    }
    if (inMath) continue;
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '（') cnParenDepth += 1;
    else if (ch === '）' && cnParenDepth > 0) cnParenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
  }

  return parenDepth > 0 || cnParenDepth > 0 || bracketDepth > 0 || braceDepth > 0 || inBacktick || inMath;
}

function isHexOrAddressColon(text: string, letterIdx: number, delim: string): boolean {
  if (delim !== ':') return false;
  const before = text.slice(Math.max(0, letterIdx - 4), letterIdx + 1);
  const after = text.slice(letterIdx + 2, letterIdx + 7);
  // IPv6 / MAC addresses: e.g. 12AB:0, FF60::601:BC:0, FF:12:DD
  if (/^[0-9A-Fa-f]{1,4}$/.test(before.replace(/^.*[^0-9A-Fa-f]/, '')) && /^:?[0-9A-Fa-f]{1,4}/.test(after)) {
    return true;
  }
  if (text[letterIdx + 2] === ':') return true;
  return false;
}

function isCodeOrAbbreviationSplit(text: string, letterIdx: number, delim: string, afterDelim: string): boolean {
  const before = text.slice(0, letterIdx);
  const trimmedBefore = before.trimEnd();
  if (!trimmedBefore) return true;

  // Code member access or namespace: obj.C.foo, std::C, ptr->C
  if (/(?:\.|::|->)$/.test(trimmedBefore)) return true;

  // Abbreviations like U.S.A., A.D., B.C., C.P.U., Ph.D.
  if (delim === '.' && ABBREV_PREFIX_RE.test(trimmedBefore)) return true;
  if (delim === '.' && /^[A-Za-z]\./.test(afterDelim)) return true;

  // Code method/property invocation immediately after dot without space: C.size(), B.push_back, B.c
  if (delim === '.' && /^[a-z_][A-Za-z0-9_]*(\(|$|\s|;|,|\))/.test(afterDelim)) return true;

  // Domain / file extension: fooC.com, fileB.cpp
  if (delim === '.' && /^(?:com|cn|org|net|edu|gov|io|cpp|hpp|py|js|ts|java|md|txt|pdf|json|xml|html)\b/i.test(afterDelim)) {
    return true;
  }

  // Trailing punctuation like "(CRC)" where C) closes an opening paren
  if ((delim === ')' || delim === '）') && /[（(][^）)]*$/.test(before)) return true;

  return false;
}

function parseLeadingOption(raw: string, index: number, allowSpacePrefix: boolean): ParsedOption {
  const trimmed = String(raw ?? '').trim();
  const pm = trimmed.match(PUNCT_LABEL_RE);
  if (pm) {
    return {
      index,
      raw: trimmed,
      label: pm[1].toUpperCase(),
      delimiter: pm[2],
      body: pm[3].trim(),
    };
  }
  if (allowSpacePrefix) {
    const sm = trimmed.match(SPACE_LABEL_RE);
    if (sm && !FALSE_POSITIVE_AFTER_LETTER_RE.test(sm[2].trim())) {
      return {
        index,
        raw: trimmed,
        label: sm[1].toUpperCase(),
        delimiter: ' ',
        body: sm[2].trim(),
      };
    }
  }
  return {
    index,
    raw: trimmed,
    label: null,
    delimiter: '',
    body: trimmed,
  };
}

function parseOptionList(rawOptions: string[]): ParsedOption[] {
  // First check whether at least one option uses a punctuated label so we know if space-prefix fallback is reasonable
  const punctCount = rawOptions.filter((o) => PUNCT_LABEL_RE.test(String(o ?? '').trim())).length;
  const allowSpace = punctCount > 0 || rawOptions.every((o) => SPACE_LABEL_RE.test(String(o ?? '').trim()));
  return rawOptions.map((o, idx) => parseLeadingOption(o, idx, allowSpace));
}

function extractAnswerLetters(answer: string): { letters: string[]; hasUnexpectedChars: boolean; rawNormalized: string } {
  const raw = String(answer ?? '').trim().toUpperCase();
  // Strip common wrappers/separators: spaces, commas, Chinese commas, semicolons, "选", "答案："
  const cleaned = raw
    .replace(/^(?:标准)?答案[:：\s]*/i, '')
    .replace(/[\s,，、;；/|]+/g, '');
  const letters = cleaned.match(/[A-H]/g) || [];
  const leftover = cleaned.replace(/[A-H]/g, '');
  return {
    letters,
    hasUnexpectedChars: leftover.length > 0,
    rawNormalized: cleaned,
  };
}

interface EmbeddedSplitCandidate {
  letter: string;
  startIndex: number;
  bodyStartIndex: number;
  delimiter: string;
  confidence: 'high' | 'low';
  reason: string;
}

/**
 * Find the best split point for a specific target option label (e.g. 'C') embedded inside `body`.
 */
function findEmbeddedLabelInBody(
  body: string,
  targetLetter: string,
  isExplicitMissingGap: boolean
): EmbeddedSplitCandidate | null {
  const candidates: EmbeddedSplitCandidate[] = [];

  // Strategy 1: Punctuated marker: e.g. "C.人民主体地位", "C. SNMP", "C、xxx", "C）xxx", "C：xxx"
  const punctRe = new RegExp(`(${targetLetter})\\s*([\\.。、\\)）:：])`, 'g');
  for (const m of body.matchAll(punctRe)) {
    const startIndex = m.index ?? -1;
    if (startIndex <= 0) continue; // must have non-empty left segment
    const delim = m[2];
    const bodyStartIndex = startIndex + m[0].length;
    const leftText = body.slice(0, startIndex).trim();
    const rightText = body.slice(bodyStartIndex).trim();
    if (!leftText || !rightText) continue;
    if (isProtectedPosition(body, startIndex)) continue;
    if (isHexOrAddressColon(body, startIndex, delim)) continue;
    if (isCodeOrAbbreviationSplit(body, startIndex, delim, body.slice(bodyStartIndex))) continue;

    const charBefore = body[startIndex - 1] || '';
    const precededByAscii = /[A-Za-z0-9_]/.test(charBefore);
    const rawAfterDelim = body.slice(bodyStartIndex);

    if (precededByAscii) {
      // Allow ASCII-adjacent glued marker ONLY when this exact label is missing from the option sequence
      // (e.g. "POPC. SNMP", "TelnetC. SNMP") AND left segment >= 2 chars AND after delimiter has space or CJK
      if (!isExplicitMissingGap) continue;
      if (leftText.length < 2) continue;
      if (delim === ':') continue;
      if (!/^(?:\s+|[\u4e00-\u9fff“"‘'（(])/.test(rawAfterDelim)) continue;
    }

    // Avoid false splits on non-missing labels like "D. xxx E: yyy" unless strongly structured
    if (!isExplicitMissingGap && (delim === ':' || delim === '：')) continue;

    candidates.push({
      letter: targetLetter,
      startIndex,
      bodyStartIndex,
      delimiter: delim,
      confidence: 'high',
      reason: `在选项正文中检测到粘连编号 "${m[0]}"`,
    });
  }

  // Strategy 2: Space + bare missing letter immediately followed by CJK (no punctuation)
  // e.g. "和平、发展、公平、正义、民主、自由 C和平、发展、合作、开放、民主、自由"
  if (candidates.length === 0 && isExplicitMissingGap) {
    const bareRe = new RegExp(`(?<=\\s)(${targetLetter})(?=[\\u4e00-\\u9fff])`, 'g');
    for (const m of body.matchAll(bareRe)) {
      const startIndex = m.index ?? -1;
      if (startIndex <= 1) continue;
      const bodyStartIndex = startIndex + 1;
      const leftText = body.slice(0, startIndex).trim();
      const rightText = body.slice(bodyStartIndex).trim();
      if (leftText.length < 2 || rightText.length < 2) continue;
      if (isProtectedPosition(body, startIndex)) continue;
      if (FALSE_POSITIVE_AFTER_LETTER_RE.test(rightText)) continue;

      candidates.push({
        letter: targetLetter,
        startIndex,
        bodyStartIndex,
        delimiter: '',
        confidence: 'high',
        reason: `在缺失编号 ${targetLetter} 处检测到无标点粘连 "${targetLetter}${rightText.slice(0, 6)}..."`,
      });
    }
  }

  if (candidates.length === 0) return null;
  // If multiple identical-label matches appear inside one body, ambiguity -> lower confidence so admin reviews
  if (candidates.length > 1) {
    return { ...candidates[0], confidence: 'low', reason: `选项正文中出现多处疑似 ${targetLetter} 编号，需人工确认` };
  }
  return candidates[0];
}

interface SplitAttemptResult {
  mergedIndices: Array<{ optionIndex: number; label: string; embeddedLabels: string[]; reason: string }>;
  proposedOptions: string[] | null;
  confidence: 'high' | 'low' | 'none';
  summary: string;
}

/**
 * Attempt to detect & split glued/merged options safely.
 */
function detectAndSplitMergedOptions(parsed: ParsedOption[], answerLetters: string[]): SplitAttemptResult {
  const mergedIndices: SplitAttemptResult['mergedIndices'] = [];
  const expanded: string[] = [];
  let anySplit = false;
  let anyLowConfidence = false;
  const summaries: string[] = [];

  // Special case: single option containing A... B... C... (all glued into one item)
  if (parsed.length === 1 && parsed[0].label === 'A') {
    const seqResult = splitSequentialFromBody('A', parsed[0].body, ['B', 'C', 'D', 'E', 'F'], true);
    if (seqResult.parts.length > 1) {
      return {
        mergedIndices: [
          {
            optionIndex: 0,
            label: 'A',
            embeddedLabels: seqResult.parts.slice(1).map((p) => p.label),
            reason: `选项 A 内粘连了 ${seqResult.parts.slice(1).map((p) => p.label).join('、')}`,
          },
        ],
        proposedOptions: seqResult.parts.map((p) => `${p.label}. ${p.body}`),
        confidence: seqResult.confidence,
        summary: `将粘连在选项 A 中的 ${seqResult.parts.slice(1).map((p) => p.label).join('、')} 拆分为独立选项`,
      };
    }
  }

  for (let i = 0; i < parsed.length; i++) {
    const cur = parsed[i];
    if (!cur.label) {
      expanded.push(cur.raw);
      continue;
    }

    const curCode = cur.label.charCodeAt(0);
    const nextOpt = parsed[i + 1];
    const nextCode = nextOpt?.label ? nextOpt.label.charCodeAt(0) : null;

    // Case A: Explicit label gap between cur and nextOpt (e.g., B followed by D => missing ['C'])
    if (nextCode !== null && nextCode > curCode + 1 && nextCode - curCode <= 5) {
      const missingLetters: string[] = [];
      for (let c = curCode + 1; c < nextCode; c++) {
        missingLetters.push(String.fromCharCode(c));
      }
      const seqResult = splitSequentialFromBody(cur.label, cur.body, missingLetters, true);
      if (seqResult.parts.length === missingLetters.length + 1) {
        anySplit = true;
        if (seqResult.confidence === 'low') anyLowConfidence = true;
        mergedIndices.push({
          optionIndex: i,
          label: cur.label,
          embeddedLabels: missingLetters,
          reason: `选项 ${cur.label} 内粘连了缺失选项 ${missingLetters.join('、')}`,
        });
        for (const part of seqResult.parts) {
          expanded.push(`${part.label}. ${part.body}`);
        }
        summaries.push(`拆分选项 ${cur.label} 中粘连的 ${missingLetters.join('、')}`);
        continue;
      }
    }

    // Case B: Tail option (last item) may contain a glued subsequent option (e.g. C contains D, or D contains E)
    if (i === parsed.length - 1 && curCode < 'H'.charCodeAt(0)) {
      const nextLetter = String.fromCharCode(curCode + 1);
      const ansNeedsNext = answerLetters.some((a) => a.charCodeAt(0) >= curCode + 1);
      const trailingTargets: string[] = [];
      const maxCode = ansNeedsNext
        ? Math.max(curCode + 1, ...answerLetters.map((a) => a.charCodeAt(0)))
        : curCode + 1;
      for (let c = curCode + 1; c <= Math.min(maxCode, 'H'.charCodeAt(0)); c++) {
        trailingTargets.push(String.fromCharCode(c));
      }
      const seqResult = splitSequentialFromBody(cur.label, cur.body, trailingTargets, ansNeedsNext);
      if (seqResult.parts.length > 1) {
        anySplit = true;
        const foundLabels = seqResult.parts.slice(1).map((p) => p.label);
        const tailConfidence: 'high' | 'low' =
          seqResult.confidence === 'high' && (ansNeedsNext || parsed.length < 4) ? 'high' : 'low';
        if (tailConfidence === 'low') anyLowConfidence = true;
        mergedIndices.push({
          optionIndex: i,
          label: cur.label,
          embeddedLabels: foundLabels,
          reason: `末尾选项 ${cur.label} 内粘连了后续选项 ${foundLabels.join('、')}`,
        });
        for (const part of seqResult.parts) {
          expanded.push(`${part.label}. ${part.body}`);
        }
        summaries.push(`拆分末尾选项 ${cur.label} 中粘连的 ${foundLabels.join('、')}`);
        continue;
      }
      // Keep original nextLetter check quiet if nothing matched
      void nextLetter;
    }

    expanded.push(`${cur.label}. ${cur.body}`);
  }

  if (!anySplit) {
    return { mergedIndices: [], proposedOptions: null, confidence: 'none', summary: '' };
  }

  return {
    mergedIndices,
    proposedOptions: expanded,
    confidence: anyLowConfidence ? 'low' : 'high',
    summary: summaries.join('；'),
  };
}

function splitSequentialFromBody(
  firstLabel: string,
  body: string,
  targetLetters: string[],
  isExplicitMissingGap: boolean
): { parts: Array<{ label: string; body: string }>; confidence: 'high' | 'low' } {
  const parts: Array<{ label: string; body: string }> = [];
  let remaining = body;
  let currentLabel = firstLabel;
  let confidence: 'high' | 'low' = 'high';

  for (const target of targetLetters) {
    const hit = findEmbeddedLabelInBody(remaining, target, isExplicitMissingGap);
    if (!hit) break;
    if (hit.confidence === 'low') confidence = 'low';
    const leftBody = remaining.slice(0, hit.startIndex).trim();
    const rightBody = remaining.slice(hit.bodyStartIndex).trim();
    if (!leftBody || !rightBody) break;
    parts.push({ label: currentLabel, body: leftBody });
    currentLabel = target;
    remaining = rightBody;
  }

  parts.push({ label: currentLabel, body: remaining.trim() });
  return { parts, confidence };
}

function pickPrimaryCategory(anomalies: ChoiceAnomalyDetail[]): ChoiceAnomalyCategory | null {
  if (anomalies.length === 0) return null;
  const priority: ChoiceAnomalyCategory[] = [
    'option_merged',
    'answer_not_in_options',
    'option_duplicate',
    'option_missing',
    'option_empty',
    'option_too_few',
    'option_unlabeled',
    'choice_answer_invalid',
  ];
  for (const cat of priority) {
    if (anomalies.some((a) => a.category === cat)) return cat;
  }
  return anomalies[0].category;
}

/**
 * Core deterministic inspector for single_choice and multiple_choice questions.
 * Checks merged options, missing/non-contiguous labels, duplicates, empty options,
 * missing prefixes, insufficient options, and standard answer validity.
 */
export function inspectChoiceQuestion(
  input: {
    type: string;
    stem?: string;
    options: unknown;
    answer: string;
  },
  isRecheck = false
): ChoiceInspectionResult {
  if (!isChoiceType(input.type)) {
    return {
      isChoice: false,
      valid: true,
      hasBlockingError: false,
      anomalies: [],
      primaryCategory: null,
      parsedLabels: [],
      normalizedAnswerLetters: [],
      repairability: 'none',
      repairConfidence: 'none',
      proposedOptions: null,
      repairSummary: '',
    };
  }

  const anomalies: ChoiceAnomalyDetail[] = [];

  let rawArray: string[] | null = null;
  if (Array.isArray(input.options)) {
    rawArray = input.options.map((o) => String(o ?? ''));
  } else if (typeof input.options === 'string') {
    try {
      const parsedJson = JSON.parse(input.options || '[]');
      if (Array.isArray(parsedJson)) rawArray = parsedJson.map((o) => String(o ?? ''));
    } catch {
      rawArray = null;
    }
  }

  const ansParsed = extractAnswerLetters(input.answer);
  const uniqueAnsLetters = Array.from(new Set(ansParsed.letters));

  if (!rawArray) {
    anomalies.push({
      code: 'option_invalid_json',
      category: 'option_too_few',
      severity: 'error',
      message: '选项字段不是合法的数组格式',
    });
    return {
      isChoice: true,
      valid: false,
      hasBlockingError: true,
      anomalies,
      primaryCategory: 'option_too_few',
      parsedLabels: [],
      normalizedAnswerLetters: uniqueAnsLetters,
      repairability: 'manual_review',
      repairConfidence: 'none',
      proposedOptions: null,
      repairSummary: '选项数据结构损坏，需人工修复',
    };
  }

  if (rawArray.length < 2) {
    anomalies.push({
      code: 'option_too_few',
      category: 'option_too_few',
      severity: 'error',
      message: `选择题选项数量不足（当前仅 ${rawArray.length} 个，至少需要 2 个）`,
    });
  }

  const parsed = parseOptionList(rawArray);
  const labels: string[] = [];
  let unlabeledCount = 0;

  for (const opt of parsed) {
    if (!opt.raw) {
      anomalies.push({
        code: 'option_empty',
        category: 'option_empty',
        severity: 'error',
        optionIndex: opt.index,
        message: `第 ${opt.index + 1} 个选项为空`,
      });
      continue;
    }
    if (!opt.label) {
      unlabeledCount += 1;
      anomalies.push({
        code: 'option_unlabeled',
        category: 'option_unlabeled',
        severity: 'error',
        optionIndex: opt.index,
        message: `第 ${opt.index + 1} 个选项缺少字母编号前缀（如 A. / B.）`,
      });
      continue;
    }
    labels.push(opt.label);
    if (!opt.body) {
      anomalies.push({
        code: 'option_empty',
        category: 'option_empty',
        severity: 'error',
        optionIndex: opt.index,
        label: opt.label,
        message: `选项 ${opt.label} 仅有编号但缺少正文内容`,
      });
    }
  }

  // Check merged/glued options
  const splitAttempt = detectAndSplitMergedOptions(parsed, uniqueAnsLetters);
  for (const merged of splitAttempt.mergedIndices) {
    anomalies.push({
      code: 'option_merged',
      category: 'option_merged',
      severity: 'error',
      optionIndex: merged.optionIndex,
      label: merged.label,
      message: merged.reason,
    });
  }

  // Duplicate labels
  const seenLabels = new Set<string>();
  const duplicateLabels = new Set<string>();
  for (const lbl of labels) {
    if (seenLabels.has(lbl)) duplicateLabels.add(lbl);
    seenLabels.add(lbl);
  }
  if (duplicateLabels.size > 0) {
    anomalies.push({
      code: 'option_duplicate',
      category: 'option_duplicate',
      severity: 'error',
      message: `存在重复的选项编号：${Array.from(duplicateLabels).join('、')}`,
    });
  }

  // Contiguity & missing labels check (only when at least 1 label exists and no duplicates obscure sequence)
  if (labels.length > 0) {
    const expected = labels.map((_, idx) => String.fromCharCode(65 + idx));
    const maxCode = Math.max(...labels.map((l) => l.charCodeAt(0)));
    const missingFromRange: string[] = [];
    for (let c = 65; c <= maxCode; c++) {
      const ch = String.fromCharCode(c);
      if (!seenLabels.has(ch)) missingFromRange.push(ch);
    }
    if (missingFromRange.length > 0) {
      anomalies.push({
        code: 'option_missing',
        category: 'option_missing',
        severity: 'error',
        message: `选项编号缺失：缺少 ${missingFromRange.join('、')}（当前为 ${labels.join('、')}）`,
      });
    } else if (duplicateLabels.size === 0 && labels.join('') !== expected.join('')) {
      anomalies.push({
        code: 'option_missing',
        category: 'option_missing',
        severity: 'error',
        message: `选项编号顺序异常（当前为 ${labels.join('、')}，应从 A 开始连续递增）`,
      });
    }
  }

  // Effective selectable label pool (for answer validation)
  const selectableLabels =
    labels.length > 0
      ? seenLabels
      : new Set<string>();

  // Standard answer validation
  if (input.type === 'single_choice') {
    if (ansParsed.hasUnexpectedChars || ansParsed.letters.length !== 1) {
      anomalies.push({
        code: 'single_choice_multi_answer',
        category: 'choice_answer_invalid',
        severity: 'error',
        message: `单选题标准答案异常（当前为 "${String(input.answer || '').trim()}"，应为单个选项字母）`,
      });
    } else if (selectableLabels.size > 0 && !selectableLabels.has(uniqueAnsLetters[0])) {
      anomalies.push({
        code: 'answer_not_in_options',
        category: 'answer_not_in_options',
        severity: 'error',
        message: `标准答案 ${uniqueAnsLetters[0]} 不在当前选项编号（${Array.from(selectableLabels).join('、')}）中`,
      });
    }
  } else if (input.type === 'multiple_choice') {
    const hasDuplicateAnsLetter = ansParsed.letters.length !== uniqueAnsLetters.length;
    if (ansParsed.hasUnexpectedChars || uniqueAnsLetters.length < 2 || hasDuplicateAnsLetter) {
      anomalies.push({
        code: 'multiple_choice_invalid_answer',
        category: 'choice_answer_invalid',
        severity: 'error',
        message:
          uniqueAnsLetters.length < 2
            ? `多选题标准答案不足 2 个选项（当前为 "${String(input.answer || '').trim()}"），疑似漏录答案或题型误标`
            : `多选题标准答案格式异常（当前为 "${String(input.answer || '').trim()}"）`,
      });
    }
    if (selectableLabels.size > 0) {
      const missingAns = uniqueAnsLetters.filter((a) => !selectableLabels.has(a));
      if (missingAns.length > 0) {
        anomalies.push({
          code: 'answer_not_in_options',
          category: 'answer_not_in_options',
          severity: 'error',
          message: `多选题标准答案包含无法选中的选项：${missingAns.join('、')}（当前选项仅为 ${Array.from(selectableLabels).join('、')}）`,
        });
      }
    }
  }

  const valid = anomalies.length === 0;
  if (valid) {
    return {
      isChoice: true,
      valid: true,
      hasBlockingError: false,
      anomalies: [],
      primaryCategory: null,
      parsedLabels: labels,
      normalizedAnswerLetters: uniqueAnsLetters,
      repairability: 'none',
      repairConfidence: 'none',
      proposedOptions: null,
      repairSummary: '',
    };
  }

  // Evaluate whether a high-confidence automatic repair is available (skip on recursive recheck)
  let repairability: 'none' | 'auto_high' | 'manual_review' = 'manual_review';
  let repairConfidence: 'high' | 'low' | 'none' = 'none';
  let proposedOptions: string[] | null = null;
  let repairSummary = '需人工核对题干、选项与标准答案后确认修复';

  if (!isRecheck) {
    // Auto-repair path 1: High-confidence merged option split
    if (splitAttempt.proposedOptions && splitAttempt.confidence === 'high' && duplicateLabels.size === 0) {
      const recheck = inspectChoiceQuestion(
        {
          type: input.type,
          stem: input.stem,
          options: splitAttempt.proposedOptions,
          answer: input.answer,
        },
        true
      );
      if (recheck.valid) {
        repairability = 'auto_high';
        repairConfidence = 'high';
        proposedOptions = splitAttempt.proposedOptions;
        repairSummary = splitAttempt.summary || '自动拆分粘连选项并补齐连续编号';
      } else {
        repairConfidence = 'low';
        repairSummary = `${splitAttempt.summary}，但拆分后仍存在其他异常（${recheck.anomalies.map((a) => a.message).join('；')}），转人工复核`;
      }
    }
    // Auto-repair path 2: All options cleanly present without A./B./C./D. prefixes
    else if (
      unlabeledCount === rawArray.length &&
      rawArray.length >= 2 &&
      rawArray.length <= 8 &&
      rawArray.every((o) => o.trim().length > 0)
    ) {
      const prefixed = rawArray.map((o, idx) => `${String.fromCharCode(65 + idx)}. ${o.trim()}`);
      const recheck = inspectChoiceQuestion(
        {
          type: input.type,
          stem: input.stem,
          options: prefixed,
          answer: input.answer,
        },
        true
      );
      if (recheck.valid) {
        repairability = 'auto_high';
        repairConfidence = 'high';
        proposedOptions = prefixed;
        repairSummary = `为 ${rawArray.length} 个完整选项自动补齐 A～${String.fromCharCode(64 + rawArray.length)} 标准编号前缀`;
      }
    }
  }

  return {
    isChoice: true,
    valid: false,
    hasBlockingError: true,
    anomalies,
    primaryCategory: pickPrimaryCategory(anomalies),
    parsedLabels: labels,
    normalizedAnswerLetters: uniqueAnsLetters,
    repairability,
    repairConfidence,
    proposedOptions,
    repairSummary,
  };
}

/**
 * Helper used at runtime (drill & mock exam selection) and ingestion/verification gates.
 */
export function isChoiceQuestionStructurallyValid(input: {
  type: string;
  stem?: string;
  options: unknown;
  answer: string;
}): boolean {
  return inspectChoiceQuestion(input).valid;
}

/**
 * Throw HttpError(400) if a choice question fails structural validation (used on manual edits,
 * human verification, and public share approval).
 */
export function assertChoiceQuestionValidForVerification(
  input: { type: string; stem?: string; options: unknown; answer: string },
  contextLabel = '标记人工已核验'
): void {
  const result = inspectChoiceQuestion(input);
  if (!result.valid) {
    const reasons = result.anomalies.map((a) => a.message).join('；');
    throw new HttpError(
      400,
      `选择题存在结构错误，禁止${contextLabel}：${reasons}`,
      'CHOICE_STRUCTURE_INVALID'
    );
  }
}

function getImpactForQuestion(questionId: string, unselectableAnswerLetters: string[]): ChoiceQuestionImpactSummary {
  const attRows = db
    .prepare(`
      SELECT id, user_id, is_correct, grading_status
      FROM question_attempts
      WHERE question_id = ?
    `)
    .all(questionId) as Array<{ id: string; user_id: string; is_correct: number; grading_status: string }>;

  const examItemCount = (
    db.prepare('SELECT COUNT(*) AS c FROM exam_items WHERE question_id = ?').get(questionId) as { c: number }
  ).c;
  const mistakeCount = (
    db.prepare('SELECT COUNT(*) AS c FROM mistake_records WHERE question_id = ?').get(questionId) as { c: number }
  ).c;

  const userIds = new Set(attRows.map((a) => String(a.user_id || '')).filter(Boolean));
  const potentiallyMisgradedAttempts =
    unselectableAnswerLetters.length > 0
      ? attRows.filter((a) => Number(a.is_correct) === 0 && a.grading_status !== 'pending_grade').length
      : 0;

  return {
    attemptCount: attRows.length,
    examItemCount,
    mistakeCount,
    affectedUserCount: userIds.size,
    potentiallyMisgradedAttempts,
    unselectableAnswerLetters,
  };
}

function emptyCategoryCounts(): Record<ChoiceAnomalyCategory, number> {
  return {
    option_merged: 0,
    answer_not_in_options: 0,
    option_missing: 0,
    option_duplicate: 0,
    option_empty: 0,
    option_unlabeled: 0,
    option_too_few: 0,
    choice_answer_invalid: 0,
  };
}

/**
 * Full-scope or per-course scan across ALL public, private, past-exam, AI-generated,
 * and mock-exam-referenced choice questions. Read-only.
 */
export function scanQuestionBankChoiceQuality(options?: {
  courseId?: string;
}): ChoiceQualityScanReport {
  const cond = options?.courseId ? 'WHERE q.course_id = ?' : '';
  const params = options?.courseId ? [options.courseId] : [];

  const totalQuestionsScanned = (
    db.prepare(`SELECT COUNT(*) AS c FROM questions q ${cond}`).get(...params) as { c: number }
  ).c;

  const rows = db
    .prepare(`
      SELECT q.id, q.course_id, COALESCE(c.name, '未知课程') AS course_name,
             q.type, q.source, COALESCE(q.visibility, 'public') AS visibility,
             q.owner_user_id, COALESCE(q.verified_status, 'unverified') AS verified_status,
             COALESCE(q.quality_status, 'unverified') AS quality_status,
             q.stem, q.options_json, q.answer, COALESCE(q.is_ai_generated, 0) AS is_ai_generated
      FROM questions q
      LEFT JOIN courses c ON q.course_id = c.id
      WHERE q.type IN ('single_choice', 'multiple_choice')
        ${options?.courseId ? 'AND q.course_id = ?' : ''}
      ORDER BY q.course_id ASC, q.created_at DESC
    `)
    .all(...params) as Array<Record<string, unknown>>;

  const breakdownByCategory = emptyCategoryCounts();
  const breakdownByScope = {
    public: 0,
    private: 0,
    pastExam: 0,
    aiGenerated: 0,
    linkedToExams: 0,
  };

  const items: ChoiceQualityAuditItem[] = [];
  let autoRepairableCount = 0;
  let manualReviewCount = 0;

  for (const r of rows) {
    const type = String(r.type) as 'single_choice' | 'multiple_choice';
    const rawOptions = safeJsonParse<string[]>(String(r.options_json || '[]'), []);
    const answer = String(r.answer || '');
    const stem = String(r.stem || '');
    const inspection = inspectChoiceQuestion({
      type,
      stem,
      options: r.options_json,
      answer,
    });
    if (inspection.valid) continue;

    const selectable = new Set(inspection.parsedLabels);
    const unselectableAnswerLetters =
      selectable.size > 0
        ? inspection.normalizedAnswerLetters.filter((l) => !selectable.has(l))
        : [];
    const impact = getImpactForQuestion(String(r.id), unselectableAnswerLetters);

    const repairability: 'auto_high' | 'manual_review' =
      inspection.repairability === 'auto_high' ? 'auto_high' : 'manual_review';
    if (repairability === 'auto_high') autoRepairableCount += 1;
    else manualReviewCount += 1;

    const primaryCategory = inspection.primaryCategory || 'choice_answer_invalid';
    const countedCats = new Set(inspection.anomalies.map((a) => a.category));
    for (const cat of countedCats) {
      breakdownByCategory[cat] = (breakdownByCategory[cat] || 0) + 1;
    }

    const isPrivate = Boolean(r.owner_user_id) || String(r.visibility) === 'private';
    if (isPrivate) breakdownByScope.private += 1;
    else breakdownByScope.public += 1;
    if (String(r.source) === 'extracted_past_exam') breakdownByScope.pastExam += 1;
    if (Number(r.is_ai_generated) === 1 || String(r.source) === 'generated' || String(r.source) === 'variant') {
      breakdownByScope.aiGenerated += 1;
    }
    if (impact.examItemCount > 0) breakdownByScope.linkedToExams += 1;

    items.push({
      questionId: String(r.id),
      courseId: String(r.course_id),
      courseName: String(r.course_name),
      type,
      source: String(r.source || ''),
      visibility: String(r.visibility || 'public'),
      ownerUserId: r.owner_user_id ? String(r.owner_user_id) : null,
      verifiedStatus: String(r.verified_status || 'unverified'),
      qualityStatus: String(r.quality_status || 'unverified'),
      stem,
      rawOptions: Array.isArray(rawOptions) ? rawOptions : [],
      answer,
      anomalies: inspection.anomalies,
      primaryCategory,
      repairability,
      repairConfidence: inspection.repairConfidence,
      proposedOptions: inspection.proposedOptions,
      repairSummary: inspection.repairSummary,
      impact,
    });
  }

  // Sort: auto_high merged items first, then manual_review
  items.sort((a, b) => {
    if (a.repairability !== b.repairability) return a.repairability === 'auto_high' ? -1 : 1;
    if (a.primaryCategory === 'option_merged' && b.primaryCategory !== 'option_merged') return -1;
    if (b.primaryCategory === 'option_merged' && a.primaryCategory !== 'option_merged') return 1;
    return b.impact.attemptCount - a.impact.attemptCount;
  });

  return {
    scannedAt: nowIso(),
    scope: options?.courseId ? 'course' : 'all',
    courseId: options?.courseId,
    totalQuestionsScanned,
    totalChoiceQuestionsScanned: rows.length,
    anomalyCount: items.length,
    autoRepairableCount,
    manualReviewCount,
    breakdownByCategory,
    breakdownByScope,
    items,
  };
}

function maskUserId(uidStr: string): string {
  if (!uidStr || uidStr.length <= 6) return 'user_***';
  return `${uidStr.slice(0, 4)}***${uidStr.slice(-3)}`;
}

/**
 * Read-only preview of historical attempts, exam scores, mistakes, and mastery
 * potentially affected by anomalous choice questions. NEVER mutates historical scores.
 */
export function previewChoiceGradeImpact(options?: {
  courseId?: string;
  questionIds?: string[];
}): ChoiceGradeImpactPreviewReport {
  const scan = scanQuestionBankChoiceQuality({ courseId: options?.courseId });
  const targetItems =
    options?.questionIds && options.questionIds.length > 0
      ? scan.items.filter((it) => options.questionIds!.includes(it.questionId))
      : scan.items;

  const previewItems: AffectedGradePreviewItem[] = [];
  const affectedUsers = new Set<string>();
  const affectedExamItems = new Set<string>();
  let affectedMistakesCount = 0;
  let potentiallyMisgradedCount = 0;

  for (const item of targetItems) {
    const attempts = db
      .prepare(`
        SELECT qa.id, qa.user_id, qa.source_mode, qa.exam_id, qa.exam_item_id,
               qa.earned_score, qa.max_score, qa.is_correct, qa.grading_status,
               e.title AS exam_title, ei.user_answer AS exam_user_answer
        FROM question_attempts qa
        LEFT JOIN exams e ON qa.exam_id = e.id
        LEFT JOIN exam_items ei ON qa.exam_item_id = ei.id
        WHERE qa.question_id = ?
        ORDER BY qa.attempted_at DESC
      `)
      .all(item.questionId) as Array<Record<string, unknown>>;

    const activeMistakeUsers = new Set(
      (
        db
          .prepare("SELECT user_id FROM mistake_records WHERE question_id = ? AND status = 'active'")
          .all(item.questionId) as Array<{ user_id: string }>
      ).map((r) => String(r.user_id))
    );
    affectedMistakesCount += activeMistakeUsers.size;

    for (const att of attempts) {
      const uidStr = String(att.user_id || '');
      if (uidStr) affectedUsers.add(uidStr);
      if (att.exam_item_id) affectedExamItems.add(String(att.exam_item_id));

      const isCorrect = Number(att.is_correct) === 1;
      const unselectable = item.impact.unselectableAnswerLetters;
      const likelyMisgraded = !isCorrect && unselectable.length > 0 && String(att.grading_status) !== 'pending_grade';
      if (likelyMisgraded) potentiallyMisgradedCount += 1;

      previewItems.push({
        questionId: item.questionId,
        courseId: item.courseId,
        courseName: item.courseName,
        type: item.type,
        answer: item.answer,
        unselectableAnswerLetters: unselectable,
        attemptId: String(att.id),
        userIdMasked: maskUserId(uidStr),
        sourceMode: String(att.source_mode || ''),
        examId: att.exam_id ? String(att.exam_id) : null,
        examTitle: att.exam_title ? String(att.exam_title) : null,
        userAnswer: att.exam_user_answer !== null && att.exam_user_answer !== undefined ? String(att.exam_user_answer) : null,
        currentEarnedScore: Number(att.earned_score || 0),
        maxScore: Number(att.max_score || 0),
        currentIsCorrect: isCorrect,
        hasActiveMistake: activeMistakeUsers.has(uidStr),
        reason: likelyMisgraded
          ? `标准答案包含缺失选项（${unselectable.join('、')}），作答判错可能由题面选项粘连/缺失引起`
          : isCorrect
            ? '历史作答已判正确，修复选项格式不影响得分'
            : '存在结构异常但标准答案可选，建议人工确认是否受选项显示影响',
        recommendedAction: likelyMisgraded ? 'eligible_for_regrade_after_option_fix' : 'manual_review_only',
      });
    }
  }

  return {
    generatedAt: nowIso(),
    questionCount: targetItems.length,
    affectedAttemptsCount: previewItems.length,
    potentiallyMisgradedCount,
    affectedExamItemsCount: affectedExamItems.size,
    affectedMistakesCount,
    affectedUsersCount: affectedUsers.size,
    note: '本报告为只读预览，未经明确确认绝不修改任何用户的历史成绩、正确率、错题本或知识点掌握度。',
    items: previewItems,
  };
}

export interface ChoiceRepairSnapshotEntry {
  questionId: string;
  courseId: string;
  before: {
    stem: string;
    optionsJson: string;
    answer: string;
    verifiedStatus: string;
    qualityStatus: string;
    verifyNote: string;
    stemHash: string;
    normalizedFingerprint: string;
  };
  after: {
    stem: string;
    optionsJson: string;
    answer: string;
    verifiedStatus: string;
    qualityStatus: string;
    verifyNote: string;
  };
  repairSummary: string;
}

export interface ChoiceRepairResult {
  dryRun: boolean;
  repairedCount: number;
  skippedCount: number;
  backupDbPath: string | null;
  rollbackFileName: string | null;
  repaired: ChoiceRepairSnapshotEntry[];
  skipped: Array<{ questionId: string; reason: string }>;
}

function createPreRepairBackup(tag: string): string {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(BACKUPS_DIR, `choice_repair_${tag}_${ts}.db`);
  const escaped = backupPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  return backupPath;
}

/**
 * Safely repair choice questions (single confirmed or batch high-confidence auto-repair).
 * Always creates a SQLite backup + JSON rollback manifest before writing, runs in a single
 * transaction, preserves original question IDs / relations / historical attempts, and NEVER
 * alters historical user scores.
 */
export function repairChoiceQuestionsByAdmin(
  admin: AuthUser,
  params: {
    courseId?: string;
    mode: 'single' | 'batch_auto';
    questionId?: string;
    questionIds?: string[];
    manualOptions?: string[];
    manualAnswer?: string;
    manualStem?: string;
    markVerified?: boolean;
    dryRun?: boolean;
  }
): ChoiceRepairResult {
  if (admin.role !== 'admin') {
    throw new HttpError(403, '仅超级管理员可执行题库选项修复操作', 'FORBIDDEN');
  }

  const dryRun = Boolean(params.dryRun);
  const repaired: ChoiceRepairSnapshotEntry[] = [];
  const skipped: Array<{ questionId: string; reason: string }> = [];

  if (params.mode === 'single') {
    const qId = String(params.questionId || '').trim();
    if (!qId) throw new HttpError(400, '缺少 questionId', 'VALIDATION_ERROR');
    const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(qId) as Record<string, unknown> | undefined;
    if (!row) throw new HttpError(404, '题目不存在', 'NOT_FOUND');
    if (params.courseId && String(row.course_id) !== params.courseId) {
      throw new HttpError(400, '题目不属于当前课程', 'COURSE_MISMATCH');
    }

    const type = String(row.type);
    const prevStem = String(row.stem || '');
    const prevOptionsJson = String(row.options_json || '[]');
    const prevAnswer = String(row.answer || '');
    const inspection = inspectChoiceQuestion({ type, stem: prevStem, options: prevOptionsJson, answer: prevAnswer });

    const nextStem = params.manualStem !== undefined && params.manualStem.trim() ? params.manualStem.trim() : prevStem;
    const nextAnswer =
      params.manualAnswer !== undefined && params.manualAnswer.trim() ? params.manualAnswer.trim() : prevAnswer;
    const nextOptions = Array.isArray(params.manualOptions)
      ? params.manualOptions.map((o) => String(o || '').trim()).filter(Boolean)
      : inspection.proposedOptions;

    if (!nextOptions) {
      throw new HttpError(400, '该题无法自动修复，请人工编辑修复后的选项再提交确认', 'MANUAL_OPTIONS_REQUIRED');
    }

    const postCheck = inspectChoiceQuestion({ type, stem: nextStem, options: nextOptions, answer: nextAnswer });
    if (!postCheck.valid) {
      throw new HttpError(
        400,
        `修复后的题目仍未通过结构校验：${postCheck.anomalies.map((a) => a.message).join('；')}`,
        'CHOICE_STRUCTURE_INVALID'
      );
    }

    const nextVerified = params.markVerified ? 'human_verified' : String(row.verified_status || 'unverified');
    const nextQuality = params.markVerified ? 'corrected' : String(row.quality_status || 'unverified');
    const prevNote = String(row.verify_note || '');
    const repairSummary = Array.isArray(params.manualOptions)
      ? '管理员人工复核并修复选项结构'
      : inspection.repairSummary || '管理员确认自动拆分粘连选项';

    repaired.push({
      questionId: qId,
      courseId: String(row.course_id),
      before: {
        stem: prevStem,
        optionsJson: prevOptionsJson,
        answer: prevAnswer,
        verifiedStatus: String(row.verified_status || 'unverified'),
        qualityStatus: String(row.quality_status || 'unverified'),
        verifyNote: prevNote,
        stemHash: String(row.stem_hash || ''),
        normalizedFingerprint: String(row.normalized_fingerprint || ''),
      },
      after: {
        stem: nextStem,
        optionsJson: JSON.stringify(nextOptions),
        answer: nextAnswer,
        verifiedStatus: nextVerified,
        qualityStatus: nextQuality,
        verifyNote: prevNote ? `${prevNote} | ${repairSummary}` : repairSummary,
      },
      repairSummary,
    });
  } else {
    const scan = scanQuestionBankChoiceQuality({ courseId: params.courseId });
    const allowSet =
      Array.isArray(params.questionIds) && params.questionIds.length > 0 ? new Set(params.questionIds) : null;

    for (const item of scan.items) {
      if (allowSet && !allowSet.has(item.questionId)) continue;
      if (item.repairability !== 'auto_high' || !item.proposedOptions) {
        skipped.push({
          questionId: item.questionId,
          reason: '非高置信度自动修复项，需管理员逐题人工复核',
        });
        continue;
      }
      const row = db.prepare('SELECT * FROM questions WHERE id = ?').get(item.questionId) as
        | Record<string, unknown>
        | undefined;
      if (!row) continue;

      const postCheck = inspectChoiceQuestion({
        type: item.type,
        stem: item.stem,
        options: item.proposedOptions,
        answer: item.answer,
      });
      if (!postCheck.valid) {
        skipped.push({
          questionId: item.questionId,
          reason: `预检未通过：${postCheck.anomalies.map((a) => a.message).join('；')}`,
        });
        continue;
      }

      const prevNote = String(row.verify_note || '');
      repaired.push({
        questionId: item.questionId,
        courseId: item.courseId,
        before: {
          stem: item.stem,
          optionsJson: String(row.options_json || '[]'),
          answer: item.answer,
          verifiedStatus: String(row.verified_status || 'unverified'),
          qualityStatus: String(row.quality_status || 'unverified'),
          verifyNote: prevNote,
          stemHash: String(row.stem_hash || ''),
          normalizedFingerprint: String(row.normalized_fingerprint || ''),
        },
        after: {
          stem: item.stem,
          optionsJson: JSON.stringify(item.proposedOptions),
          answer: item.answer,
          verifiedStatus: String(row.verified_status || 'unverified'),
          qualityStatus: String(row.quality_status || 'unverified'),
          verifyNote: prevNote ? `${prevNote} | ${item.repairSummary}` : item.repairSummary,
        },
        repairSummary: item.repairSummary,
      });
    }
  }

  if (dryRun || repaired.length === 0) {
    return {
      dryRun,
      repairedCount: repaired.length,
      skippedCount: skipped.length,
      backupDbPath: null,
      rollbackFileName: null,
      repaired,
      skipped,
    };
  }

  const backupDbPath = createPreRepairBackup(params.mode);
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const rollbackFileName = `choice_repair_rollback_${ts}.json`;
  const rollbackPath = path.join(BACKUPS_DIR, rollbackFileName);
  fs.writeFileSync(
    rollbackPath,
    JSON.stringify(
      {
        createdAt: nowIso(),
        adminId: admin.id,
        mode: params.mode,
        courseId: params.courseId || null,
        backupDbPath,
        entries: repaired,
      },
      null,
      2
    ),
    'utf8'
  );

  const upd = db.prepare(`
    UPDATE questions
    SET stem = ?,
        options_json = ?,
        answer = ?,
        verified_status = ?,
        quality_status = ?,
        verify_note = ?,
        stem_hash = ?,
        normalized_fingerprint = ?
    WHERE id = ?
  `);

  runInTransaction(() => {
    for (const entry of repaired) {
      const nextOpts = safeJsonParse<string[]>(entry.after.optionsJson, []);
      upd.run(
        entry.after.stem,
        entry.after.optionsJson,
        entry.after.answer,
        entry.after.verifiedStatus,
        entry.after.qualityStatus,
        entry.after.verifyNote,
        computeLocalStemHash(entry.after.stem),
        computeLocalFingerprint(entry.after.stem, nextOpts),
        entry.questionId
      );
    }
  });

  logSecurityAudit({
    eventType: 'question_choice_options_repaired',
    actorUserId: admin.id,
    actorUsername: admin.username,
    status: 'success',
    detail: {
      courseId: params.courseId || 'global',
      mode: params.mode,
      repairedCount: repaired.length,
      skippedCount: skipped.length,
      rollbackFileName,
    },
  });

  return {
    dryRun: false,
    repairedCount: repaired.length,
    skippedCount: skipped.length,
    backupDbPath,
    rollbackFileName,
    repaired,
    skipped,
  };
}

/**
 * Transactional rollback from a previously saved choice-repair rollback JSON manifest.
 */
export function rollbackChoiceQuestionsByAdmin(
  admin: AuthUser,
  rollbackFileName: string
): { restoredCount: number; rollbackFileName: string } {
  if (admin.role !== 'admin') {
    throw new HttpError(403, '仅超级管理员可执行回滚操作', 'FORBIDDEN');
  }
  const safeName = path.basename(String(rollbackFileName || '').trim());
  if (!/^choice_repair_rollback_[A-Za-z0-9_-]+\.json$/.test(safeName)) {
    throw new HttpError(400, '无效的回滚清单文件名', 'VALIDATION_ERROR');
  }
  const fullPath = path.join(BACKUPS_DIR, safeName);
  if (!fs.existsSync(fullPath)) {
    throw new HttpError(404, '回滚清单文件不存在', 'NOT_FOUND');
  }

  const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as {
    entries?: ChoiceRepairSnapshotEntry[];
  };
  const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
  const upd = db.prepare(`
    UPDATE questions
    SET stem = ?,
        options_json = ?,
        answer = ?,
        verified_status = ?,
        quality_status = ?,
        verify_note = ?,
        stem_hash = ?,
        normalized_fingerprint = ?
    WHERE id = ?
  `);

  runInTransaction(() => {
    for (const entry of entries) {
      upd.run(
        entry.before.stem,
        entry.before.optionsJson,
        entry.before.answer,
        entry.before.verifiedStatus,
        entry.before.qualityStatus,
        entry.before.verifyNote,
        entry.before.stemHash,
        entry.before.normalizedFingerprint,
        entry.questionId
      );
    }
  });

  logSecurityAudit({
    eventType: 'question_choice_options_rollback',
    actorUserId: admin.id,
    actorUsername: admin.username,
    status: 'success',
    detail: {
      rollbackFileName: safeName,
      restoredCount: entries.length,
    },
  });

  return { restoredCount: entries.length, rollbackFileName: safeName };
}
