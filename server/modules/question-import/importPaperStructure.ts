import type {
  ImportNormalizedBbox,
  ImportPaperAnomaly,
  ImportPaperOverview,
  ImportSectionOverview,
  ImportSubQuestionItem,
  ImportVisualRegionRef,
  QuestionMediaRole,
  QuestionType,
  StructuredTableSpec,
} from '../../../shared/contracts/index.ts';
import { cleanText } from '../../services/parser.ts';
import { inspectChoiceQuestion } from '../../services/choiceOptionQuality.ts';
import {
  detectFlattenedTableAnomaly,
  extractNumberedBlankMarkers,
  FIGURE_REFERENCE_RE,
  TABLE_REFERENCE_RE,
} from '../../services/questionTableQuality.ts';
import type { PdfEmbeddedImagePlacement, PdfPositionedLine } from './importPdfGeometry.ts';
import type { ParsedPageUnit } from './importParser.service.ts';

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const;

export interface OptionNormalizationResult {
  stem: string;
  options: string[];
  changed: boolean;
  repairedNotes: string[];
  suspectedQuestionMerge: boolean;
}

/**
 * Checks whether index `pos` inside `text` is inside a protected span
 * (code fence, inline backticks, LaTeX $...$, or unclosed parentheses/brackets).
 */
function isProtectedTextPosition(text: string, pos: number): boolean {
  let inCodeFence = false;
  let inBacktick = false;
  let inMath = false;
  let parenDepth = 0;
  let cnParenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < pos && i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (text.startsWith('```', i)) {
      inCodeFence = !inCodeFence;
      i += 2;
      continue;
    }
    if (inCodeFence) continue;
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

  return inCodeFence || inBacktick || inMath || parenDepth > 0 || cnParenDepth > 0 || bracketDepth > 0 || braceDepth > 0;
}

function isFalsePositiveOptionMarker(
  text: string,
  markerStart: number,
  markerEnd: number,
  delim: string,
  allowGluedAfterCjk: boolean
): boolean {
  const before = text.slice(0, markerStart);
  const after = text.slice(markerEnd);

  // Must have meaningful content after the marker
  if (!after.trim()) return true;

  // Protected inside code, math, or parentheses (e.g. "(CRC)", "($A$)")
  if (isProtectedTextPosition(text, markerStart)) return true;

  // Preceded by identifier/path/operator characters
  if (markerStart > 0) {
    const prevCh = text[markerStart - 1];
    if (/[A-Za-z0-9_./:\\-]/.test(prevCh)) return true;
    // Allow start-of-string, whitespace, or CJK punctuation/text (when explicitly permitted for glued options)
    const isWhitespaceOrSep = /[\s\n；;，,。]/.test(prevCh);
    const isCjkOrClose = /[\u4e00-\u9fff）)》」】"”']/.test(prevCh);
    if (!isWhitespaceOrSep && !(allowGluedAfterCjk && isCjkOrClose)) {
      return true;
    }
  }

  // Reject abbreviations like "U.S.A.", "A.D.", "Ph.D.", "e.g."
  if (delim === '.' && /(?:^|[^A-Za-z])[A-Za-z]\.$/.test(before.trimEnd())) return true;
  if (delim === '.' && /^[A-Za-z]\./.test(after)) return true;

  // Reject code member access or file extensions: "A.size()", "B.cpp", "C.com"
  if (
    delim === '.' &&
    /^(?:size|length|push|pop|begin|end|get|set|find|insert|erase|com|cn|org|net|edu|io|cpp|hpp|py|js|ts|java|txt|pdf|json|xml|html)\b/i.test(
      after
    )
  ) {
    return true;
  }

  // Reject IPv6 / MAC address colons (e.g. "AB:CD:EF", "FE80::1")
  if (delim === ':' && (/^:?[0-9A-Fa-f]{1,4}\b/.test(after) || after.startsWith(':'))) {
    return true;
  }

  // Reject closing parenthesis of an unclosed '(' earlier in the segment
  if ((delim === ')' || delim === '）') && /[（(][^）)]*$/.test(before)) {
    return true;
  }

  // Reject arrows right after letter without real delimiter (e.g. "A->B", "A→B")
  if (/^(?:->|-->|→|)/.test(after.trimStart())) {
    return true;
  }

  return false;
}

interface MarkerMatch {
  letter: string;
  start: number;
  end: number;
  delim: string;
}

/**
 * Find the next valid option marker for exact target letter `targetLetter` starting at `fromIndex`.
 * Strictly enforces sequential order (A -> B -> C -> D ...) so plain letters like "主机A", "路由器A",
 * "CSMA/CD", "A->B", "IPv4" inside option text NEVER falsely start a new option!
 */
function findNextOptionMarker(
  text: string,
  targetLetter: string,
  fromIndex: number,
  allowGluedAfterCjk: boolean
): MarkerMatch | null {
  // Matches:
  //   (A) / （A） (optional trailing punctuation)
  //   A. / A． / A。 / A、 / A) / A） / A: / A： (with optional whitespace before delimiter, NO space required after!)
  const re = new RegExp(
    `(?:[（(]\\s*(${targetLetter})\\s*[)）]\\s*[.．。、:：]?|(${targetLetter})\\s*([.．。、)）:：]))`,
    'g'
  );
  re.lastIndex = Math.max(0, fromIndex);

  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    const delim = m[3] || ')';

    // When searching for 'A', require start-of-string or whitespace/newline before 'A'
    // (don't trigger 'A.' glued mid-word unless it starts a line or follows whitespace)
    const allowCjk = targetLetter === 'A' ? false : allowGluedAfterCjk;
    if (isFalsePositiveOptionMarker(text, start, end, delim, allowCjk)) {
      continue;
    }

    // For 'A' with ':' or '：', require newline/start-of-line so "路由器A：..." doesn't trigger
    if ((delim === ':' || delim === '：') && start > 0 && text[start - 1] !== '\n') {
      continue;
    }

    return { letter: targetLetter, start, end, delim };
  }

  return null;
}

/**
 * Sequential state-machine parser for a single text block containing inline, multi-column,
 * or multi-line options (e.g. `A. 8 B.4 C.6 D.12`, `A．1 B. 2 C. 3 D. 4`, `A、甲 B、乙`).
 */
export function splitSequentialOptionsFromText(rawText: string): {
  prefix: string;
  options: Array<{ label: string; body: string }>;
  suspectedSecondSequence: boolean;
} {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  if (!text.trim()) return { prefix: '', options: [], suspectedSecondSequence: false };

  // Find candidate 'A' start positions; pick the first one that yields a valid sequential >= 2 options chain
  const aRe = /(?:[（(]\s*(A)\s*[)）]\s*[.．。、:：]?|(A)\s*([.．。、)）:：]))/g;
  let aMatch: RegExpExecArray | null;

  while ((aMatch = aRe.exec(text)) !== null) {
    const aStart = aMatch.index;
    const aEnd = aStart + aMatch[0].length;
    const aDelim = aMatch[3] || ')';

    // 'A' marker must be at start of string, after newline, or after whitespace/closing-paren/question-mark
    if (aStart > 0 && !/[\s\n？?。：:）)]/.test(text[aStart - 1])) continue;
    if (isFalsePositiveOptionMarker(text, aStart, aEnd, aDelim, false)) continue;
    if ((aDelim === ':' || aDelim === '：') && aStart > 0 && text[aStart - 1] !== '\n') continue;

    // Scan strictly sequentially: B, C, D, E, F, G, H
    const markers: MarkerMatch[] = [{ letter: 'A', start: aStart, end: aEnd, delim: aDelim }];
    let cursor = aEnd;
    for (let li = 1; li < LETTERS.length; li++) {
      const nextM = findNextOptionMarker(text, LETTERS[li], cursor, true);
      if (!nextM) break;
      // Ensure previous option has non-empty content
      const prevBody = text.slice(markers[markers.length - 1].end, nextM.start).trim();
      if (!prevBody) break;
      markers.push(nextM);
      cursor = nextM.end;
    }

    if (markers.length >= 2) {
      const prefix = text.slice(0, markers[0].start).trim();
      const options: Array<{ label: string; body: string }> = [];
      for (let i = 0; i < markers.length; i++) {
        const segStart = markers[i].end;
        const segEnd = i + 1 < markers.length ? markers[i + 1].start : text.length;
        const body = text.slice(segStart, segEnd).trim();
        options.push({ label: markers[i].letter, body });
      }

      // Check whether the final option accidentally contains a SECOND A..B sequence (strong 串题 signal!)
      let suspectedSecondSequence = false;
      const lastBody = options[options.length - 1]?.body || '';
      if (lastBody.length > 15) {
        const nestedA = findNextOptionMarker(lastBody, 'A', 0, false);
        if (nestedA) {
          const nestedB = findNextOptionMarker(lastBody, 'B', nestedA.end, true);
          if (nestedB) suspectedSecondSequence = true;
        }
      }

      return { prefix, options, suspectedSecondSequence };
    }
  }

  return { prefix: text.trim(), options: [], suspectedSecondSequence: false };
}

/**
 * Rewritten deterministic option extractor supporting:
 * - Full-width & half-width delimiters (`.`, `．`, `。`, `、`, `)`, `）`, `(A)`, `（A）`)
 * - Zero spaces, single space, or multi-space between options (`A.8 B.4 C.6 D.12`, `A. 8 B.4 C.6 D.12`)
 * - Single-line, 2x2 grid, one-per-line, and multi-line wrapped options
 * - Code blocks, LaTeX formulas, IP addresses, and plain letters (`主机A`, `CSMA/CD`) preserved safely!
 */
export function extractOptionsFromBlock(body: string): {
  stem: string;
  options: string[];
  suspectedQuestionMerge: boolean;
} {
  const cleaned = String(body || '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) return { stem: '', options: [], suspectedQuestionMerge: false };

  const parsed = splitSequentialOptionsFromText(cleaned);
  if (parsed.options.length >= 2) {
    return {
      stem: parsed.prefix,
      options: parsed.options.map((o) => `${o.label}. ${o.body.replace(/\s*\n\s*/g, ' ').trim()}`),
      suspectedQuestionMerge: parsed.suspectedSecondSequence,
    };
  }

  return { stem: cleaned, options: [], suspectedQuestionMerge: false };
}

/**
 * Universal deterministic choice option normalizer — MUST run on ALL choice questions
 * whether produced by local deterministic extraction OR by AI/vision models!
 * - Splits glued single-element arrays like `["A. 8 B.4 C.6 D.12"]` -> `["A. 8", "B. 4", "C. 6", "D. 12"]`
 * - Splits glued multi-option elements like `["A. foo B. bar", "C. baz D. qux"]` -> 4 options
 * - Extracts options embedded in `stem` when `options` is empty or incomplete, cleaning `stem`
 * - Preserves actual option count (2, 3, 4, 5, 6+); NEVER fabricates missing options!
 */
export function normalizeChoiceQuestionOptions(params: {
  type: QuestionType;
  stem: string;
  options: string[];
}): OptionNormalizationResult {
  const origStem = String(params.stem || '').trim();
  const origOpts = Array.isArray(params.options)
    ? params.options.map((o) => String(o || '').trim()).filter(Boolean)
    : [];

  const isChoice = params.type === 'single_choice' || params.type === 'multiple_choice';
  const repairedNotes: string[] = [];
  let suspectedQuestionMerge = false;

  // Case 1: Options array is non-empty -> join/re-verify sequential boundaries if glued or malformed
  if (origOpts.length > 0) {
    // Check if any option contains glued subsequent labels or inconsistent prefix formatting
    const joined = origOpts.join('\n');
    const seq = splitSequentialOptionsFromText(joined);
    if (seq.suspectedSecondSequence) suspectedQuestionMerge = true;

    if (seq.options.length >= 2) {
      const normalized = seq.options.map((o) => `${o.label}. ${o.body.replace(/[ \t]+/g, ' ').trim()}`);
      const changed =
        normalized.length !== origOpts.length ||
        normalized.some((o, i) => o !== origOpts[i]);
      if (normalized.length > origOpts.length) {
        repairedNotes.push(`自动拆分粘连选项（${origOpts.length} 项 → ${normalized.length} 项）`);
      }

      // Also check if stem STILL has duplicated options tailing at the end
      let cleanStem = origStem;
      const stemSplit = splitSequentialOptionsFromText(origStem);
      if (stemSplit.options.length >= 2 && stemSplit.prefix.length >= 4) {
        cleanStem = stemSplit.prefix;
        repairedNotes.push('自动清理题干末尾残留的重复选项文本');
      }

      return {
        stem: cleanStem,
        options: normalized,
        changed: changed || cleanStem !== origStem,
        repairedNotes,
        suspectedQuestionMerge,
      };
    }

    // If options were partial (e.g. stem had A/B and options had C/D — just like Q9 in old 2023计网A!)
    const combined = `${origStem}\n${joined}`;
    const combinedSeq = splitSequentialOptionsFromText(combined);
    if (combinedSeq.suspectedSecondSequence) suspectedQuestionMerge = true;
    if (combinedSeq.options.length > origOpts.length && combinedSeq.options.length >= 2 && combinedSeq.prefix.length >= 4) {
      repairedNotes.push(
        `合并题干残留选项并规范拆分（${origOpts.length} 项 → ${combinedSeq.options.length} 项）`
      );
      return {
        stem: combinedSeq.prefix,
        options: combinedSeq.options.map((o) => `${o.label}. ${o.body.replace(/[ \t]+/g, ' ').trim()}`),
        changed: true,
        repairedNotes,
        suspectedQuestionMerge,
      };
    }
  }

  // Case 2: Options array is empty (or < 2), check if stem contains a credible sequential option block!
  if (isChoice || origOpts.length === 0) {
    const fromStem = splitSequentialOptionsFromText(origStem);
    if (fromStem.suspectedSecondSequence) suspectedQuestionMerge = true;
    if (fromStem.options.length >= 2 && fromStem.prefix.length >= 4) {
      // Ensure this isn't a code snippet falsely parsed as options
      const normalized = fromStem.options.map((o) => `${o.label}. ${o.body.replace(/[ \t]+/g, ' ').trim()}`);
      const codeFalsePos = normalized.filter((o) =>
        /^[A-H]\.\s*(?:#include|int\s+|void\s+|return\s+|for\s*\(|while\s*\(|std::|def\s+)/.test(o)
      ).length;
      if (codeFalsePos < Math.ceil(normalized.length * 0.5)) {
        repairedNotes.push(`自动从题干中分离出 ${normalized.length} 个独立选项`);
        return {
          stem: fromStem.prefix,
          options: normalized,
          changed: true,
          repairedNotes,
          suspectedQuestionMerge,
        };
      }
    }
  }

  return {
    stem: origStem,
    options: origOpts,
    changed: false,
    repairedNotes,
    suspectedQuestionMerge,
  };
}

/**
 * Detect whether a question stem or options accidentally swallowed another top-level question,
 * a new section heading, or a second set of A..D options (串题 detection).
 */
export function detectQuestionMergeAnomaly(params: {
  type: QuestionType;
  rawNumber: string;
  sectionTitle?: string;
  stem: string;
  options: string[];
}): { suspected: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const fullText = [params.stem, ...params.options].join('\n');

  // 1. Embedded major section heading inside question body (e.g. "二、综合题（共70分）")
  const embeddedSectionM = fullText.match(
    /\n\s*[一二三四五六七八九十]+\s*[、.．。]\s*[^\n]{0,20}(?:选择题|单选题|多选题|判断题|填空题|简答题|计算题|综合题|分析题|论述题|编程题|证明题|材料分析)/
  );
  if (embeddedSectionM) {
    reasons.push(`疑似串题：题干或选项中包含下一大题章节标题「${embeddedSectionM[0].trim().slice(0, 20)}」`);
  }

  // 2. Choice question containing a second A..B option sequence
  if (params.type === 'single_choice' || params.type === 'multiple_choice') {
    const joinedOpts = params.options.join('\n');
    const split = splitSequentialOptionsFromText(joinedOpts);
    if (split.suspectedSecondSequence) {
      reasons.push('疑似串题：选项区内检测到第二套连续选项序列（A/B...）');
    }
    // Check if an option body contains a new numbered question line like "\n7. 已知..." or "\n13.FTP..."
    for (const opt of params.options) {
      const m = opt.match(/\n\s*(\d{1,3})\s*[.．、]\s*[^\d\s]/);
      if (m) {
        const embeddedNum = Number(m[1]);
        const curNum = Number(params.rawNumber);
        if (Number.isFinite(curNum) && embeddedNum === curNum + 1) {
          reasons.push(`疑似串题：选项中混入了下一题题号「${embeddedNum}.」`);
          break;
        }
      }
    }
    // Choice question stem excessively long and containing multiple scored comprehensive prompts
    if (params.stem.length > 350 && /\n\s*\d{1,2}\s*[.．、]?\s*[（(]\s*\d+\s*分\s*[)）]/.test(params.stem)) {
      reasons.push('疑似串题：选择题题干中混入了带分值的后续大题');
    }
  }

  return {
    suspected: reasons.length > 0,
    reasons,
  };
}

/**
 * Extract sub-questions cleanly from subjective/comprehensive questions.
 * Supports: `(1)`, `（1）`, `1)`, `1）`, `1).`, `第1问`, `①②③`.
 */
export function extractSubQuestionsEnhanced(body: string): ImportSubQuestionItem[] {
  const subs: ImportSubQuestionItem[] = [];
  const text = String(body || '').replace(/\r\n/g, '\n');
  const pattern =
    /(?:^|\n)\s*(?:([（(]\d{1,2}[)）])|(\d{1,2}[)）]\.?)|第\s*(\d{1,2})\s*问)\s*[：:、\s]*([^\n]+(?:\n(?!\s*(?:[（(]\d{1,2}[)）]|\d{1,2}[)）]\.?|第\s*\d{1,2}\s*问))[^\n]+)*)/g;

  const matches = Array.from(text.matchAll(pattern));
  if (matches.length < 2) return [];

  // Verify sequential numbering starting from 1 so arbitrary parenthesized numbers aren't mistaken for sub-questions
  const extractedNums = matches.map((m) => {
    const raw = m[1] || m[2] || m[3] || '';
    const d = raw.match(/\d+/);
    return d ? Number(d[0]) : 0;
  });
  if (extractedNums[0] !== 1) return [];

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const num = extractedNums[i];
    const prompt = String(m[4] || '').trim();
    if (!prompt) continue;
    const scoreM = prompt.match(/[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[)）]/);
    subs.push({
      label: `(${num})`,
      prompt,
      score: scoreM ? Number(scoreM[1]) : undefined,
    });
  }
  return subs.length >= 2 ? subs : [];
}

/**
 * Detect section header lines like "一．选择题（共30分）", "二、综合题（共 70 分）", "三. 计算题（每题10分，共30分）".
 */
export function parseSectionHeadingLine(trimmed: string): {
  sectionTitle: string;
  sectionNumeral: string;
  sectionType: QuestionType | null;
  perScore: number | null;
  totalScore: number | null;
  expectedCount: number | null;
} | null {
  const secM = trimmed.match(/^(?:#{1,3}\s*)?([一二三四五六七八九十]+)\s*[、.．。:：]\s*([^\n]{2,64})$/);
  if (!secM) return null;
  const headingBody = secM[2].trim();
  if (!/(题|选|判断|填空|计算|简答|分析|论述|综合|建模|编程|阅读|材料|证明|问答|名词解释)/.test(headingBody)) {
    return null;
  }

  let sectionType: QuestionType | null = null;
  if (/多选|不定项/.test(headingBody)) sectionType = 'multiple_choice';
  else if (/单选|选择/.test(headingBody)) sectionType = 'single_choice';
  else if (/判断|是非/.test(headingBody)) sectionType = 'true_false';
  else if (/程序填空|代码填空/.test(headingBody)) sectionType = 'code_fill';
  else if (/程序阅读|读程序|写结果/.test(headingBody)) sectionType = 'code_reading';
  else if (/填空/.test(headingBody)) sectionType = 'fill_blank';
  else if (/材料分析|案例分析/.test(headingBody)) sectionType = 'material_analysis';
  else if (/建模|UML|画图/i.test(headingBody)) sectionType = 'modeling';
  else if (/计算|综合/.test(headingBody)) sectionType = 'calculation';
  else if (/证明/.test(headingBody)) sectionType = 'proof';
  else if (/编程|算法/.test(headingBody)) sectionType = 'programming';
  else if (/简答|问答|名词解释/.test(headingBody)) sectionType = 'short_answer';
  else if (/论述|分析/.test(headingBody)) sectionType = 'analysis';

  const perM = headingBody.match(/每[小]?[题空]\s*(\d+(?:\.\d+)?)\s*分/);
  const totalM = headingBody.match(/共\s*(\d+(?:\.\d+)?)\s*分/);
  const countM = headingBody.match(/共\s*(\d{1,3})\s*[小]?题/);
  const perScore = perM ? Number(perM[1]) : null;
  const totalScore = totalM ? Number(totalM[1]) : null;
  let expectedCount = countM ? Number(countM[1]) : null;
  if (!expectedCount && perScore && totalScore && perScore > 0) {
    const ratio = totalScore / perScore;
    if (Number.isInteger(ratio) && ratio >= 1 && ratio <= 150) {
      expectedCount = ratio;
    }
  }

  const cleanTitle = `${secM[1]}、${headingBody.replace(/[（(].*?[)）]/g, '').trim()}`;
  return {
    sectionTitle: cleanTitle,
    sectionNumeral: secM[1],
    sectionType,
    perScore,
    totalScore,
    expectedCount,
  };
}

/**
 * Detect whether a line starts a NEW top-level numbered question.
 * Supports:
 * - `1. 题干` / `7.已知...` / `8．（）...` / `13.FTP...` / `14.（）...` (optional space after `.`/`．`/`、`)
 * - `6（10 分）设发送端...` / `6 (10分)...` (number directly followed by score tag without dot!)
 * - `第3题 ...`
 * Strictly rejects:
 * - Sub-questions (`1) ...`, `1）...`, `1). ...`, `(1) ...`, `（1）...`)
 * - Decimals & IP addresses (`3.14`, `10.0.0.4`, `211.82.1.2`)
 * - Years (`2023.`) and numbers > 200
 */
export function matchTopLevelQuestionStart(
  trimmed: string,
  context?: {
    activeRawNumber?: number | null;
    inChoiceSection?: boolean;
    justStartedSection?: boolean;
    prevLine?: string;
  }
): { rawNumber: string; rest: string } | null {
  if (!trimmed) return null;

  // Reject explicit sub-question markers: "(1)", "（1）", "1)", "1）", "1)."
  if (/^(?:[（(]\d{1,2}[)）]|\d{1,2}\s*[)）])/.test(trimmed)) {
    return null;
  }

  // Pattern A: "第 3 题 ..." / "1. ..." / "7.已知..." / "8．（）..." / "12、..."
  // CRITICAL: `(?!\d)` after `.` prevents decimals (3.14) and IP addresses (10.0.0.4)!
  let m = trimmed.match(/^(?:第\s*)?(\d{1,3})(?:\s*题)?\s*(?:[.．](?!\d)|[、])\s*(.+)$/);
  if (!m) {
    // Pattern B: Number directly followed by score parenthetical without dot: "6（10 分）设发送端..." or "6 (10分)..."
    m = trimmed.match(/^(\d{1,2})\s*([（(]\s*(?:共\s*)?\d+(?:\.\d+)?\s*分\s*[)）][\s\S]*)$/);
  }
  if (!m) return null;

  const num = Number(m[1]);
  const rest = m[2].trim();
  if (!Number.isFinite(num) || num <= 0 || num > 200) return null;
  if (!rest) return null;

  // Reject IP-like or bare version strings (e.g. "2.0/24")
  if (/^\d+\.\d+\.\d+/.test(trimmed)) return null;

  // Reject lines that are clearly an option line ("1.5 Gbps") or table data
  if (/^[0-9.]+(?:\s*(?:Mbps|Gbps|Kbps|Hz|kHz|MHz|ms|us|ns|B|KB|MB|GB|位|字节))$/i.test(rest)) {
    return null;
  }

  // If we are inside an active question (not immediately after a section heading),
  // prevent numbered sub-steps (like "1. 第一步..." inside an answer/explanation or numbered list)
  // from breaking a higher-numbered question when num is out of monotonic order.
  if (
    context &&
    !context.justStartedSection &&
    context.activeRawNumber &&
    context.activeRawNumber > 1 &&
    num < context.activeRawNumber
  ) {
    // Allow resetting to 1 ONLY if this looks like a genuine new question (e.g. has score tag "(10分)" or choice prompt)
    const hasScoreTag = /^[（(]\s*(?:共\s*)?\d+(?:\.\d+)?\s*分\s*[)）]/.test(rest);
    if (!(num === 1 && hasScoreTag)) {
      return null;
    }
  }

  return { rawNumber: String(num), rest };
}

export interface PaperQuestionIndexEntry {
  indexKey: string;
  sectionIndex: number;
  sectionTitle: string;
  sectionType: QuestionType | null;
  sectionPerScore: number | null;
  rawNumber: string;
  startPage: number;
  endPage: number;
  sourcePages: number[];
  columnIndex: number;
  crossPage: boolean;
  startLineIdx: number;
  endLineIdx: number;
  sourceBbox: ImportNormalizedBbox | null;
  hasFigureCue: boolean;
  hasTableCue: boolean;
  matchedEmbeddedImages: PdfEmbeddedImagePlacement[];
  rawLines: string[];
  sharedMaterial: string;
}

export interface PaperQuestionIndex {
  sections: Array<{
    sectionIndex: number;
    sectionTitle: string;
    sectionType: QuestionType | null;
    perScore: number | null;
    totalScore: number | null;
    expectedCount: number | null;
    questionNumbers: string[];
  }>;
  entries: PaperQuestionIndexEntry[];
  embeddedAnswerText: string;
}

function unionBboxes(bboxes: ImportNormalizedBbox[]): ImportNormalizedBbox | null {
  if (bboxes.length === 0) return null;
  let minX = 1000;
  let minY = 1000;
  let maxX = 0;
  let maxY = 0;
  for (const [x, y, w, h] of bboxes) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w);
    maxY = Math.max(maxY, y + h);
  }
  return [
    Math.max(0, Math.min(990, Math.round(minX))),
    Math.max(0, Math.min(990, Math.round(minY))),
    Math.max(20, Math.min(1000 - Math.round(minX), Math.round(maxX - minX))),
    Math.max(16, Math.min(1000 - Math.round(minY), Math.round(maxY - minY))),
  ];
}

/**
 * Stage-2 Whole-Paper Question Index Builder!
 * Operates across ALL pages simultaneously (using coordinate-ordered lines when available,
 * or `<!-- PAGE N -->` segmented text), so:
 * - Multi-section numbering resets (`一、选择题 1..15`, `二、综合题 1..7`) are uniquely indexed by `(sectionIndex, rawNumber)`
 * - Cross-page continuations (like Page 1 Q4 -> Page 2 continuation) stay bound to the SAME index entry (`sourcePages: [1, 2]`)
 * - Embedded PDF images are geometrically matched to the exact question in the same `(pageNo, columnIndex)` vertical slot!
 */
export function buildWholePaperQuestionIndex(params: {
  pages?: ParsedPageUnit[];
  rawText?: string;
  defaultSourcePage?: number | null;
}): PaperQuestionIndex {
  interface UnifiedLine {
    text: string;
    pageNo: number;
    columnIndex: number;
    bbox: ImportNormalizedBbox | null;
  }

  const allLines: UnifiedLine[] = [];
  const imagesByPage = new Map<number, PdfEmbeddedImagePlacement[]>();

  if (params.pages && params.pages.length > 0) {
    for (const pg of params.pages) {
      if (pg.embeddedImages && pg.embeddedImages.length > 0) {
        imagesByPage.set(pg.pageNo, [...pg.embeddedImages]);
      }
      if (pg.positionedLines && pg.positionedLines.length > 0) {
        for (const pl of pg.positionedLines) {
          allLines.push({
            text: pl.text,
            pageNo: pl.pageNo,
            columnIndex: pl.columnIndex,
            bbox: pl.bbox,
          });
        }
      } else {
        const cleaned = cleanText(pg.text || '');
        for (const ln of cleaned.split('\n')) {
          allLines.push({
            text: ln,
            pageNo: pg.pageNo,
            columnIndex: 0,
            bbox: null,
          });
        }
      }
    }
  } else {
    const full = cleanText(params.rawText || '');
    let curPage = params.defaultSourcePage ?? 1;
    for (const ln of full.split('\n')) {
      const pageM = ln.trim().match(/^<!--\s*PAGE\s+(\d+)\s*-->$/i);
      if (pageM) {
        curPage = Number(pageM[1]);
        continue;
      }
      if (/^<!--\s*FILE:/i.test(ln.trim())) continue;
      allLines.push({
        text: ln,
        pageNo: curPage,
        columnIndex: 0,
        bbox: null,
      });
    }
  }

  // Split off trailing concentrated answer section (e.g. "参考答案", "《计算机网络》试卷 10 参考答案和试题分析",
  // "标准答案及评分标准", "答案与解析") if present in the latter 70% of the document!
  let bodyLineLimit = allLines.length;
  let embeddedAnswerText = '';
  for (let i = Math.floor(allLines.length * 0.25); i < allLines.length; i++) {
    const t = allLines[i].text.trim();
    if (
      t.length <= 56 &&
      !t.includes('：') &&
      !t.includes(':') &&
      /^(?:#{1,3}\s*)?(?:[^\n]{0,32})?(?:参考答案|标准答案|试卷答案|试题答案|答案与解析|答案汇总|答案及评分标准)(?:(?:与|和|及)?(?:试题分析|解析|评分标准|评分细则|详解))?\s*$/.test(
        t
      )
    ) {
      bodyLineLimit = i;
      embeddedAnswerText = allLines
        .slice(i + 1)
        .map((l) => l.text)
        .join('\n')
        .trim();
      break;
    }
  }

  const sections: PaperQuestionIndex['sections'] = [];
  const entries: PaperQuestionIndexEntry[] = [];

  let currentSectionIndex = 0;
  let currentSectionTitle = '';
  let currentSectionType: QuestionType | null = null;
  let currentSectionPerScore: number | null = null;
  let justStartedSection = true;
  let pendingSharedMaterial = '';
  let inCodeFence = false;
  let inStandaloneAnswerHeader = false;

  interface ActiveBuild {
    sectionIndex: number;
    sectionTitle: string;
    sectionType: QuestionType | null;
    sectionPerScore: number | null;
    rawNumber: string;
    startPage: number;
    endPage: number;
    sourcePages: Set<number>;
    columnIndex: number;
    startLineIdx: number;
    endLineIdx: number;
    bboxesOnStartPage: ImportNormalizedBbox[];
    linesByPageCol: Array<{ pageNo: number; columnIndex: number; bbox: ImportNormalizedBbox | null }>;
    rawLines: string[];
    sharedMaterial: string;
  }

  let active: ActiveBuild | null = null;
  const activeBuilds: ActiveBuild[] = [];
  const getActive = (): ActiveBuild | null => active;

  const flushActive = () => {
    if (!active) return;
    activeBuilds.push(active);
    active = null;
    inStandaloneAnswerHeader = false;
  };

  for (let i = 0; i < bodyLineLimit; i++) {
    const lineObj = allLines[i];
    const rawLine = lineObj.text;
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (active && !inCodeFence) {
        // Keep paragraph break inside long subjective questions if helpful
      }
      continue;
    }

    if (trimmed.startsWith('```')) {
      inCodeFence = !inCodeFence;
      if (active) {
        active.rawLines.push(rawLine);
        active.endLineIdx = i;
      }
      continue;
    }
    if (inCodeFence) {
      if (active) {
        active.rawLines.push(rawLine);
        active.endLineIdx = i;
      }
      continue;
    }

    // Check section heading FIRST — ALWAYS flushes active question so previous section NEVER swallows next section!
    const sec = parseSectionHeadingLine(trimmed);
    if (sec) {
      flushActive();
      currentSectionIndex += 1;
      currentSectionTitle = sec.sectionTitle;
      currentSectionType = sec.sectionType;
      currentSectionPerScore = sec.perScore;
      justStartedSection = true;
      pendingSharedMaterial = '';
      sections.push({
        sectionIndex: currentSectionIndex,
        sectionTitle: sec.sectionTitle,
        sectionType: sec.sectionType,
        perScore: sec.perScore,
        totalScore: sec.totalScore,
        expectedCount: sec.expectedCount,
        questionNumbers: [],
      });
      continue;
    }

    // Track explicit standalone answer/explanation headers (NEVER triggers on "B.解析域名"!)
    if (/^(?:【?(?:参考答案|标准答案|解析|答案解析|详解)】?[:：]?)\s*$/.test(trimmed)) {
      inStandaloneAnswerHeader = true;
      if (active) {
        active.rawLines.push(rawLine);
        active.endLineIdx = i;
      }
      continue;
    }

    // Shared material intro
    if (/^(?:【?材料\s*\d*】?|阅读下[列面]材料|公共材料)[:：\s]/.test(trimmed)) {
      pendingSharedMaterial = trimmed.replace(/^(?:【?材料\s*\d*】?|公共材料)[:：\s]*/, '').trim();
      if (active && active.sectionType === 'material_analysis' && !active.sharedMaterial) {
        active.sharedMaterial = pendingSharedMaterial;
      }
      continue;
    }

    // Check top-level question start
    const curActive = getActive();
    const activeNum: number | null = curActive ? Number(curActive.rawNumber) : null;
    const prevLine = i > 0 ? allLines[i - 1].text.trim() : '';
    const qStart: { rawNumber: string; rest: string } | null = !inStandaloneAnswerHeader
      ? matchTopLevelQuestionStart(trimmed, {
          activeRawNumber: activeNum !== null && Number.isFinite(activeNum) ? activeNum : null,
          inChoiceSection: currentSectionType === 'single_choice' || currentSectionType === 'multiple_choice',
          justStartedSection,
          prevLine,
        })
      : null;

    if (qStart) {
      flushActive();
      justStartedSection = false;
      active = {
        sectionIndex: currentSectionIndex,
        sectionTitle: currentSectionTitle,
        sectionType: currentSectionType,
        sectionPerScore: currentSectionPerScore,
        rawNumber: qStart.rawNumber,
        startPage: lineObj.pageNo,
        endPage: lineObj.pageNo,
        sourcePages: new Set([lineObj.pageNo]),
        columnIndex: lineObj.columnIndex,
        startLineIdx: i,
        endLineIdx: i,
        bboxesOnStartPage: lineObj.bbox ? [lineObj.bbox] : [],
        linesByPageCol: [{ pageNo: lineObj.pageNo, columnIndex: lineObj.columnIndex, bbox: lineObj.bbox }],
        rawLines: [qStart.rest],
        sharedMaterial: pendingSharedMaterial,
      };
      const secRec = sections.find((s) => s.sectionIndex === currentSectionIndex);
      if (secRec) secRec.questionNumbers.push(qStart.rawNumber);
      continue;
    }

    if (active) {
      active.rawLines.push(rawLine);
      active.endPage = lineObj.pageNo;
      active.sourcePages.add(lineObj.pageNo);
      active.endLineIdx = i;
      if (lineObj.bbox && lineObj.pageNo === active.startPage && lineObj.columnIndex === active.columnIndex) {
        active.bboxesOnStartPage.push(lineObj.bbox);
      }
      active.linesByPageCol.push({
        pageNo: lineObj.pageNo,
        columnIndex: lineObj.columnIndex,
        bbox: lineObj.bbox,
      });
    } else if (pendingSharedMaterial) {
      pendingSharedMaterial += `\n${trimmed}`;
    }
  }
  flushActive();

  // Build final index entries + geometrically bind embedded PDF images to the exact enclosing question!
  for (let idx = 0; idx < activeBuilds.length; idx++) {
    const b = activeBuilds[idx];
    const joined = b.rawLines.join('\n').trim();
    const pagesArr = Array.from(b.sourcePages).sort((a, c) => a - c);
    entries.push({
      indexKey: `s${b.sectionIndex}_q${b.rawNumber}_${idx}`,
      sectionIndex: b.sectionIndex,
      sectionTitle: b.sectionTitle,
      sectionType: b.sectionType,
      sectionPerScore: b.sectionPerScore,
      rawNumber: b.rawNumber,
      startPage: b.startPage,
      endPage: b.endPage,
      sourcePages: pagesArr,
      columnIndex: b.columnIndex,
      crossPage: pagesArr.length > 1,
      startLineIdx: b.startLineIdx,
      endLineIdx: b.endLineIdx,
      sourceBbox: unionBboxes(b.bboxesOnStartPage),
      hasFigureCue: FIGURE_REFERENCE_RE.test(joined),
      hasTableCue: TABLE_REFERENCE_RE.test(joined),
      matchedEmbeddedImages: [],
      rawLines: b.rawLines,
      sharedMaterial: b.sharedMaterial,
    });
  }

  // Geometric image-to-question matching per (pageNo, columnIndex)
  for (const [pageNo, imgs] of imagesByPage.entries()) {
    if (imgs.length === 0) continue;
    for (const img of imgs) {
      const imgCenterY = img.bbox[1] + img.bbox[3] * 0.5;
      const imgCol = img.columnIndex;

      // Find all entries that have text lines on this (pageNo, imgCol)
      const colCandidates: Array<{ entry: PaperQuestionIndexEntry; minY: number; maxY: number }> = [];
      for (let ei = 0; ei < activeBuilds.length; ei++) {
        const b = activeBuilds[ei];
        const colBoxes = b.linesByPageCol
          .filter((l) => l.pageNo === pageNo && l.columnIndex === imgCol && l.bbox)
          .map((l) => l.bbox!);
        if (colBoxes.length === 0) continue;
        const minY = Math.min(...colBoxes.map((bb) => bb[1]));
        const maxY = Math.max(...colBoxes.map((bb) => bb[1] + bb[3]));
        colCandidates.push({ entry: entries[ei], minY, maxY });
      }
      if (colCandidates.length === 0) continue;
      colCandidates.sort((a, b) => a.minY - b.minY);

      // An image belongs to the question whose vertical territory [minY, nextQuestion.minY] contains imgCenterY!
      let bestMatch: PaperQuestionIndexEntry | null = null;
      for (let ci = 0; ci < colCandidates.length; ci++) {
        const cur = colCandidates[ci];
        const nextMinY = ci + 1 < colCandidates.length ? colCandidates[ci + 1].minY : 1000;
        if (imgCenterY >= cur.minY - 15 && imgCenterY <= nextMinY + 12) {
          bestMatch = cur.entry;
          break;
        }
      }
      // Fallback: nearest preceding question in the same column (preferring one with figure cue)
      if (!bestMatch) {
        const preceding = colCandidates.filter((c) => c.minY <= imgCenterY + 25);
        if (preceding.length > 0) {
          const withCue = preceding.filter((c) => c.entry.hasFigureCue || c.entry.hasTableCue);
          bestMatch = (withCue.length > 0 ? withCue[withCue.length - 1] : preceding[preceding.length - 1]).entry;
        } else {
          bestMatch = colCandidates[0].entry;
        }
      }
      if (bestMatch) {
        bestMatch.matchedEmbeddedImages.push(img);
        // Expand entry sourceBbox if image is on startPage and same column
        if (pageNo === bestMatch.startPage && imgCol === bestMatch.columnIndex && bestMatch.sourceBbox) {
          bestMatch.sourceBbox = unionBboxes([bestMatch.sourceBbox, img.bbox]);
        }
      }
    }
  }

  return {
    sections,
    entries,
    embeddedAnswerText,
  };
}

/**
 * Automatically format aligned plain-text routing/data tables (e.g. RIP routing tables)
 * into readable Markdown pipe tables while keeping original prose intact!
 */
export function enhanceInlineRoutingOrKeyValueTables(stem: string): string {
  const lines = stem.split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    // Check if current line (or current + next wrapped line) hints column headers like （这三列分别表示“目的网络”、“距离”和“下一跳路由器”）
    const cur = lines[i];
    const twoLine = i + 1 < lines.length ? `${cur}${lines[i + 1].trim()}` : cur;
    const hintRe =
      /这[两二三四五]列分别表示[“"]([^”"]+)[”"](?:[、，,和与\s]*[“"]([^”"]+)[”"])(?:[、，,和与\s]*[“"]([^”"]+)[”"])?(?:[、，,和与\s]*[“"]([^”"]+)[”"])?/;
    const singleM = cur.match(hintRe);
    const wrappedM = !singleM && /这[两二三四五]列/.test(cur) ? twoLine.match(hintRe) : null;
    const colHintM = singleM || wrappedM;
    if (colHintM) {
      const headers = [colHintM[1], colHintM[2], colHintM[3], colHintM[4]].filter(Boolean);
      out.push(cur);
      if (wrappedM) {
        out.push(lines[i + 1]);
        i += 2;
      } else {
        i += 1;
      }

      // Collect immediately following compact tabular data rows matching `headers.length` whitespace-separated tokens
      const tableRows: string[][] = [];
      let j = i;
      while (j < lines.length) {
        const t = lines[j].trim();
        if (!t) {
          j += 1;
          continue;
        }
        const tokens = t.split(/\s+/).filter(Boolean);
        if (
          tokens.length === headers.length &&
          tokens.every((tok) => tok.length <= 24 && !/[。？！?]$/.test(tok)) &&
          /^[A-Za-z0-9.\-_/]+$/.test(tokens[0])
        ) {
          tableRows.push(tokens);
          j += 1;
        } else {
          break;
        }
      }

      if (tableRows.length >= 2) {
        out.push('');
        out.push(`| ${headers.join(' | ')} |`);
        out.push(`| ${headers.map(() => '---').join(' | ')} |`);
        for (const row of tableRows) {
          out.push(`| ${row.join(' | ')} |`);
        }
        out.push('');
        i = j;
        continue;
      }
      continue;
    }

    out.push(cur);
    i += 1;
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export interface EnhancedContinuityItem {
  id?: string;
  rawNumber: string;
  sectionTitle?: string;
  type: QuestionType;
  stem: string;
  options: string[];
  needsImage?: boolean;
  mediaCount?: number;
  sourcePage?: number | null;
  sourcePages?: number[];
  sourceBbox?: ImportNormalizedBbox | null;
  crossPageMerged?: boolean;
  suspectedQuestionMerge?: boolean;
}

/**
 * Enhanced section-aware continuity & whole-paper recognition overview builder.
 * Checks:
 * - Missing numbers at section START (e.g. starts at 2 -> missing 1), MIDDLE (gaps), and END (when expectedCount known)
 * - Duplicate numbers within the same section
 * - Choice option anomalies (glued, missing, < 2 options)
 * - Missing required images
 * - Cross-page orphan continuations (e.g. `4（续）`) & cross-page merged spans
 * - Suspected merged questions (串题)
 */
export function buildWholePaperRecognitionOverview(
  items: EnhancedContinuityItem[],
  expectedSections?: Array<{ sectionTitle: string; expectedCount?: number | null }>
): ImportPaperOverview {
  const sectionOrder: string[] = [];
  const bySection = new Map<string, EnhancedContinuityItem[]>();
  const expectedBySection = new Map<string, number>();

  for (const es of expectedSections || []) {
    if (es.sectionTitle && es.expectedCount && es.expectedCount > 0) {
      expectedBySection.set(es.sectionTitle.trim(), es.expectedCount);
    }
  }

  for (const it of items) {
    const secKey = (it.sectionTitle || '').trim() || '未分组大题';
    if (!bySection.has(secKey)) {
      bySection.set(secKey, []);
      sectionOrder.push(secKey);
    }
    bySection.get(secKey)!.push(it);
  }

  const sections: ImportSectionOverview[] = [];
  const anomalies: ImportPaperAnomaly[] = [];
  let totalExpected = 0;

  for (const secTitle of sectionOrder) {
    const list = bySection.get(secTitle) || [];
    const seenCounts = new Map<number, number>();
    const numericList: number[] = [];
    let optionAnomalyCount = 0;
    let missingImageCount = 0;
    let crossPageCount = 0;
    let suspectedMergeCount = 0;
    let completeCount = 0;

    for (const it of list) {
      const rawTrim = String(it.rawNumber || '').trim();
      const isContinuationOrphan = /[（(]?续[)）]?/.test(rawTrim);
      if (isContinuationOrphan) {
        crossPageCount += 1;
        anomalies.push({
          kind: 'cross_page',
          sectionTitle: secTitle,
          rawNumber: rawTrim,
          itemId: it.id,
          pageNo: it.sourcePage ?? null,
          bbox: it.sourceBbox ?? null,
          message: `${secTitle} 第 ${rawTrim} 题为跨页未合并续题，建议与上一页对应题目合并`,
        });
      } else if (it.crossPageMerged || (it.sourcePages && it.sourcePages.length > 1)) {
        crossPageCount += 1;
      }

      const numM = rawTrim.match(/^(\d{1,3})$/);
      if (numM) {
        const n = Number(numM[1]);
        if (n >= 1 && n <= 300) {
          numericList.push(n);
          seenCounts.set(n, (seenCounts.get(n) || 0) + 1);
        }
      }

      let hasItemIssue = false;

      // Option structural integrity check for choice questions
      if (it.type === 'single_choice' || it.type === 'multiple_choice') {
        const check = inspectChoiceQuestion({
          type: it.type,
          stem: it.stem,
          options: it.options,
          answer: 'A', // Structural-only check for options
        });
        const nonAnswerAnomalies = check.anomalies.filter(
          (a) => a.code !== 'answer_not_in_options' && a.code !== 'single_choice_multi_answer' && a.code !== 'multiple_choice_invalid_answer'
        );
        if (nonAnswerAnomalies.length > 0 || it.options.length < 2) {
          optionAnomalyCount += 1;
          hasItemIssue = true;
          anomalies.push({
            kind: 'option_anomaly',
            sectionTitle: secTitle,
            rawNumber: rawTrim,
            itemId: it.id,
            pageNo: it.sourcePage ?? null,
            bbox: it.sourceBbox ?? null,
            message: `${secTitle} 第 ${rawTrim || '#'} 题选项异常：${nonAnswerAnomalies[0]?.message || '选项不完整'}`,
          });
        }
      }

      // Missing required image check
      if (it.needsImage && (it.mediaCount ?? 0) === 0) {
        missingImageCount += 1;
        hasItemIssue = true;
        anomalies.push({
          kind: 'missing_image',
          sectionTitle: secTitle,
          rawNumber: rawTrim,
          itemId: it.id,
          pageNo: it.sourcePage ?? null,
          bbox: it.sourceBbox ?? null,
          message: `${secTitle} 第 ${rawTrim || '#'} 题缺少必要配图或表格截图`,
        });
      }

      // Suspected merged question (串题) check
      const mergeCheck = detectQuestionMergeAnomaly({
        type: it.type,
        rawNumber: rawTrim,
        sectionTitle: secTitle,
        stem: it.stem,
        options: it.options,
      });
      if (it.suspectedQuestionMerge || mergeCheck.suspected) {
        suspectedMergeCount += 1;
        hasItemIssue = true;
        anomalies.push({
          kind: 'suspected_merge',
          sectionTitle: secTitle,
          rawNumber: rawTrim,
          itemId: it.id,
          pageNo: it.sourcePage ?? null,
          bbox: it.sourceBbox ?? null,
          message: mergeCheck.reasons[0] || `${secTitle} 第 ${rawTrim || '#'} 题疑似串题`,
        });
      }

      if (!hasItemIssue && !isContinuationOrphan) {
        completeCount += 1;
      }
    }

    // Duplicate numbers within section
    const duplicateNumbers: string[] = [];
    for (const [n, cnt] of seenCounts.entries()) {
      if (cnt > 1) {
        duplicateNumbers.push(String(n));
        anomalies.push({
          kind: 'duplicate_number',
          sectionTitle: secTitle,
          rawNumber: String(n),
          pageNo: list.find((x) => x.rawNumber === String(n))?.sourcePage ?? null,
          message: `${secTitle} 检测到重复题号 #${n}（出现 ${cnt} 次）`,
        });
      }
    }

    // Missing numbers: check from 1..max(maxNum, expectedFromHeader)
    const missingNumbers: string[] = [];
    const maxNum = numericList.length > 0 ? Math.max(...numericList) : 0;
    const minNum = numericList.length > 0 ? Math.min(...numericList) : 0;
    const headerExpected = expectedBySection.get(secTitle) || 0;
    const upperBound = Math.max(maxNum, headerExpected);
    // Start checking from 1 whenever section starts at <= 4 (catches missing Q1!) or header specifies count
    const checkFrom = minNum > 0 && (minNum <= 4 || headerExpected > 0) ? 1 : Math.max(1, minNum);

    if (upperBound > 0 && upperBound - checkFrom <= 180 && (numericList.length >= 2 || headerExpected > 0)) {
      const seenSet = new Set(numericList);
      for (let k = checkFrom; k <= upperBound; k++) {
        if (!seenSet.has(k)) {
          missingNumbers.push(String(k));
          // Estimate page from nearest neighbor question in the same section
          const neighbor = list.find((x) => Number(x.rawNumber) === k - 1 || Number(x.rawNumber) === k + 1);
          anomalies.push({
            kind: 'missing_number',
            sectionTitle: secTitle,
            rawNumber: String(k),
            pageNo: neighbor?.sourcePage ?? list[0]?.sourcePage ?? null,
            bbox: neighbor?.sourceBbox ?? null,
            message: `${secTitle} 疑似遗漏第 ${k} 题`,
          });
          if (missingNumbers.length >= 40) break;
        }
      }
    }

    const expectedCount = Math.max(list.length, upperBound);
    totalExpected += expectedCount;

    sections.push({
      sectionTitle: secTitle,
      expectedCount,
      extractedCount: list.length,
      completeCount,
      missingNumbers,
      duplicateNumbers,
      optionAnomalyCount,
      missingImageCount,
      crossPageCount,
      suspectedMergeCount,
    });
  }

  return {
    totalExpected,
    totalExtracted: items.length,
    sections,
    anomalies,
  };
}

/**
 * Multi-dimensional quality scorer for comparing two extraction candidates
 * (e.g. local deterministic vs AI extraction) — NEVER relies solely on item count!
 */
export function scoreExtractionCandidateQuality(
  items: Array<{
    rawNumber: string;
    sectionTitle?: string;
    type: QuestionType;
    stem: string;
    options: string[];
    needsImage?: boolean;
    mediaCount?: number;
    suspectedQuestionMerge?: boolean;
  }>,
  referenceExpectedCount?: number
): {
  totalScore: number;
  validOptionRate: number;
  mergeAnomalyCount: number;
  missingNumberCount: number;
} {
  if (items.length === 0) {
    return { totalScore: 0, validOptionRate: 0, mergeAnomalyCount: 0, missingNumberCount: referenceExpectedCount || 0 };
  }

  const overview = buildWholePaperRecognitionOverview(items);
  const choiceItems = items.filter((i) => i.type === 'single_choice' || i.type === 'multiple_choice');
  let validChoices = 0;
  for (const c of choiceItems) {
    const check = inspectChoiceQuestion({ type: c.type, stem: c.stem, options: c.options, answer: 'A' });
    const structuralErrs = check.anomalies.filter(
      (a) => a.code !== 'answer_not_in_options' && a.code !== 'single_choice_multi_answer' && a.code !== 'multiple_choice_invalid_answer'
    );
    if (structuralErrs.length === 0 && c.options.length >= 2) validChoices += 1;
  }

  const validOptionRate = choiceItems.length > 0 ? validChoices / choiceItems.length : 1;
  const mergeAnomalyCount = overview.sections.reduce((s, sec) => s + sec.suspectedMergeCount, 0);
  const missingNumberCount = overview.sections.reduce((s, sec) => s + sec.missingNumbers.length, 0);
  const duplicateCount = overview.sections.reduce((s, sec) => s + sec.duplicateNumbers.length, 0);
  const orphanCrossPage = overview.anomalies.filter((a) => a.kind === 'cross_page').length;
  const mediaAttached = items.filter((i) => (i.mediaCount ?? 0) > 0).length;

  let score = items.length * 10;
  score += validOptionRate * 40;
  score += mediaAttached * 6;
  score -= missingNumberCount * 14;
  score -= mergeAnomalyCount * 25;
  score -= duplicateCount * 12;
  score -= orphanCrossPage * 15;
  if (referenceExpectedCount && items.length < referenceExpectedCount) {
    score -= (referenceExpectedCount - items.length) * 10;
  }

  return {
    totalScore: Math.round(score * 10) / 10,
    validOptionRate,
    mergeAnomalyCount,
    missingNumberCount,
  };
}
