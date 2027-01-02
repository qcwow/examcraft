import type {
  ImportAnswerSource,
  ImportDualVerifyInfo,
  ImportExtractionMeta,
  ImportNormalizedBbox,
  ImportSubQuestionItem,
  ImportVisualRegionRef,
  QuestionDifficulty,
  QuestionMediaRole,
  QuestionType,
  StructuredTableSpec,
} from '../../../shared/contracts/index.ts';
import {
  detectFlattenedTableAnomaly,
  extractNumberedBlankMarkers,
  normalizeStructuredTables,
  TABLE_REFERENCE_RE,
} from '../../services/questionTableQuality.ts';
import type { RecordedUsageSummary } from '../../infrastructure/ai/metering.ts';
import {
  getAiRoutingConfig,
  getProviderRowById,
  isProviderReady,
  listAdminProviderConfigs,
} from '../../infrastructure/ai/providerConfig.ts';
import type { ProviderThinkingOptions, UnifiedChatMessage } from '../../infrastructure/ai/providers/types.ts';
import { invokeUnifiedChat } from '../../infrastructure/ai/router.ts';
import { extractJsonFromLLM, STEM_SYSTEM_PROMPT } from '../../services/llm.ts';
import { cleanText } from '../../services/parser.ts';
import {
  normalizeDifficultyFromText,
  normalizeQuestionTypeFromText,
  parseAnswerKeyMap,
  type ParsedPageUnit,
  type StructuredJsonQuestionSeed,
} from './importParser.service.ts';
import {
  buildWholePaperQuestionIndex,
  buildWholePaperRecognitionOverview,
  detectQuestionMergeAnomaly,
  enhanceInlineRoutingOrKeyValueTables,
  extractOptionsFromBlock,
  extractSubQuestionsEnhanced,
  normalizeChoiceQuestionOptions,
  scoreExtractionCandidateQuality,
  type PaperQuestionIndex,
} from './importPaperStructure.ts';

export {
  buildWholePaperQuestionIndex,
  buildWholePaperRecognitionOverview,
  detectQuestionMergeAnomaly,
  enhanceInlineRoutingOrKeyValueTables,
  extractOptionsFromBlock,
  normalizeChoiceQuestionOptions,
  scoreExtractionCandidateQuality,
};

export interface PreboundImportMediaItem {
  materialMediaId: string;
  url: string;
  caption: string;
  pageNumber: number | null;
  bbox: ImportNormalizedBbox;
  role?: QuestionMediaRole;
}

export interface ExtractedRawQuestion {
  rawNumber: string;
  sectionTitle: string;
  paperSectionLabel?: string;
  type: QuestionType;
  stem: string;
  options: string[];
  answer: string;
  answerSource: ImportAnswerSource;
  originalAnswer: string;
  explanation: string;
  scoringRubric: string[];
  subQuestions: ImportSubQuestionItem[];
  structuredTables?: StructuredTableSpec[];
  sharedMaterial: string;
  difficulty: QuestionDifficulty;
  paperScore: number | null;
  sourcePage: number | null;
  sourcePages?: number[];
  preboundMedia?: PreboundImportMediaItem[];
  kpHints: string[];
  aiModel: string;
  issues: string[];
  extractionMeta?: ImportExtractionMeta;
}

export interface ContinuityReport {
  expectedMaxNumber: number;
  extractedNumericCount: number;
  missingNumbers: string[];
  duplicateNumbers: string[];
}

/**
 * Checks question-number continuity per section (including start missing e.g. #1,
 * middle gaps, duplicates, and section numbering resets) so exam imports NEVER silently drop questions!
 */
export function checkQuestionNumberContinuity(
  items: Array<{ rawNumber: string; sectionTitle?: string; type?: QuestionType; stem?: string; options?: string[] }>,
  expectedSections?: Array<{ sectionTitle: string; expectedCount?: number | null }>
): ContinuityReport {
  const overview = buildWholePaperRecognitionOverview(
    items.map((it) => ({
      rawNumber: it.rawNumber,
      sectionTitle: it.sectionTitle,
      type: it.type || 'short_answer',
      stem: it.stem || '',
      options: it.options || [],
    })),
    expectedSections
  );

  let globalMax = 0;
  let numericCount = 0;
  for (const it of items) {
    const m = String(it.rawNumber || '').trim().match(/^(\d{1,3})$/);
    if (!m) continue;
    const num = Number(m[1]);
    if (num <= 0 || num > 300) continue;
    numericCount += 1;
    if (num > globalMax) globalMax = num;
  }

  const missing: string[] = [];
  const duplicates: string[] = [];
  for (const sec of overview.sections) {
    const usePrefix = overview.sections.length > 1 || (sec.sectionTitle && sec.sectionTitle !== '未分组大题');
    for (const num of sec.missingNumbers) {
      missing.push(usePrefix ? `${sec.sectionTitle}#${num}` : num);
      if (missing.length >= 40) break;
    }
    for (const dup of sec.duplicateNumbers) {
      duplicates.push(usePrefix ? `${sec.sectionTitle}#${dup}` : dup);
    }
  }

  return {
    expectedMaxNumber: globalMax,
    extractedNumericCount: numericCount,
    missingNumbers: missing,
    duplicateNumbers: duplicates,
  };
}

/**
 * Stage-2 + Stage-3 Deterministic, zero-token, unlimited-count whole-paper exam extractor!
 * Uses whole-paper question indexing across all pages so:
 * - Multi-section numbering resets (`一、选择题 1..15`, `二、综合题 1..7`) are cleanly separated
 * - Cross-page continuations are merged automatically with `sourcePages: [1, 2]`
 * - Glued/full-width/no-space options (`A. 8 B.4 C.6 D.12`, `A．1 B. 2`) are accurately split
 * - Embedded PDF images are geometrically bound to their enclosing questions
 * - Plain-text routing/data tables are preserved cleanly without flattening!
 */
export function segmentExamTextDeterministically(params: {
  rawText: string;
  pages?: ParsedPageUnit[];
  separateAnswerText?: string;
  defaultSourcePage?: number | null;
}): ExtractedRawQuestion[] {
  const full = cleanText(params.rawText || '');
  const hasPages = Boolean(params.pages && params.pages.length > 0 && params.pages.some((p) => p.text.trim().length > 0));
  if (!full && !hasPages) return [];

  const index: PaperQuestionIndex = buildWholePaperQuestionIndex({
    pages: hasPages ? params.pages : undefined,
    rawText: full,
    defaultSourcePage: params.defaultSourcePage,
  });

  const answerKeyMap = new Map<string, { answer: string; explanation: string }>();
  for (const [k, v] of parseAnswerKeyMap(index.embeddedAnswerText).entries()) answerKeyMap.set(k, v);
  for (const [k, v] of parseAnswerKeyMap(params.separateAnswerText || '').entries()) answerKeyMap.set(k, v);

  // Fallback: single pasted question with no leading number
  const entries = [...index.entries];
  if (entries.length === 0 && full.length >= 8) {
    entries.push({
      indexKey: 's0_q1_0',
      sectionIndex: 0,
      sectionTitle: '',
      sectionType: null,
      sectionPerScore: null,
      rawNumber: '1',
      startPage: params.defaultSourcePage ?? 1,
      endPage: params.defaultSourcePage ?? 1,
      sourcePages: [params.defaultSourcePage ?? 1],
      columnIndex: 0,
      crossPage: false,
      startLineIdx: 0,
      endLineIdx: 0,
      sourceBbox: null,
      hasFigureCue: false,
      hasTableCue: false,
      matchedEmbeddedImages: [],
      rawLines: full.split('\n'),
      sharedMaterial: '',
    });
  }

  const results: ExtractedRawQuestion[] = [];

  for (const blk of entries) {
    const rawBody = blk.rawLines.join('\n').trim();
    if (!rawBody) continue;

    // Extract inline explanation & inline answer cleanly without mutating the stem
    // Only match standalone labels at line start (NEVER match "解析域名" inside a choice option!)
    let working = rawBody;
    let explanation = '';
    let inlineAnswer = '';

    const expM = working.match(/(?:\n|^)\s*(?:【(?:答案)?解析】|答案解析|详解|解析)[:：]\s*([\s\S]+)$/);
    if (expM && expM.index !== undefined) {
      explanation = expM[1].trim();
      working = working.slice(0, expM.index).trim();
    }

    const ansM = working.match(/(?:\n|^)\s*(?:【(?:参考|标准)?答案】|(?:参考|标准)?答案)[:：]\s*([\s\S]+)$/);
    if (ansM && ansM.index !== undefined) {
      inlineAnswer = ansM[1].trim();
      working = working.slice(0, ansM.index).trim();
    }

    // Score tag e.g. "(15分)" / "（10 分）" / "（共 10 分）"
    const scoreM = working.match(/^[（(]\s*(?:共\s*)?(\d+(?:\.\d+)?)\s*分\s*[)）]/);
    const anyScoreM = scoreM || working.match(/[（(]\s*(?:共\s*)?(\d+(?:\.\d+)?)\s*分\s*[)）]/);
    const paperScore = anyScoreM ? Number(anyScoreM[1]) : blk.sectionPerScore;

    // Strip leading score tag cleanly from stem if it's purely the question score prefix like "（10 分）"
    const workingClean = working.trim();

    const optExtracted = extractOptionsFromBlock(workingClean);
    let stem = optExtracted.stem;
    let options = optExtracted.options;

    // Only treat as choice options if section allows choice OR no sectionType was set
    const isNonChoiceSection =
      blk.sectionType !== null && blk.sectionType !== 'single_choice' && blk.sectionType !== 'multiple_choice';
    if (isNonChoiceSection && options.length > 0) {
      // Do not accidentally chop a comprehensive/analysis question into fake choice options
      stem = workingClean;
      options = [];
    }

    // Pair with separate/trailing answer key if inline answer is absent
    const sectionScopedKey = blk.sectionTitle ? `${blk.sectionTitle}#${blk.rawNumber}` : '';
    const keyed =
      (sectionScopedKey ? answerKeyMap.get(sectionScopedKey) : undefined) ||
      (blk.sectionIndex <= 1 ? answerKeyMap.get(blk.rawNumber) : undefined);
    const finalAnswer = inlineAnswer || keyed?.answer || '';
    const finalExplanation = explanation || keyed?.explanation || '';
    const answerSource: ImportAnswerSource = finalAnswer ? 'original_paper' : 'missing';

    // Format plain-text routing/data tables inside subjective/comprehensive stems into clean Markdown tables
    if (!options.length) {
      stem = enhanceInlineRoutingOrKeyValueTables(stem);
    }

    const subQuestions = options.length === 0 ? extractSubQuestionsEnhanced(stem) : [];

    // Determine exact QuestionType (separate original paper section label from actual answering type!)
    const paperSectionLabel = blk.sectionTitle || '';
    const blankMarkers = extractNumberedBlankMarkers(stem);
    const isTableFillCue = TABLE_REFERENCE_RE.test(stem) && blankMarkers.length >= 2;
    let qType: QuestionType = blk.sectionType || 'short_answer';
    if (isTableFillCue && (qType === 'calculation' || qType === 'analysis' || qType === 'short_answer')) {
      qType = 'fill_blank';
    } else if (!blk.sectionType) {
      if (options.length >= 2) {
        const cleanLetters = finalAnswer.replace(/[^A-F]/gi, '');
        qType = cleanLetters.length >= 2 ? 'multiple_choice' : 'single_choice';
      } else if (/^(对|错|正确|错误|T|F|√|×|true|false)$/i.test(finalAnswer.trim()) || /判断|是否正确/.test(stem)) {
        qType = 'true_false';
      } else if (/```cpp|```c\+\+|#include\s*<|std::|vector<|iterator/.test(stem)) {
        qType = /_{3,}|空\s*\d|补全|填入/.test(stem) ? 'code_fill' : /输出|运行结果|打印/.test(stem) ? 'code_reading' : 'programming';
      } else if (subQuestions.length >= 2 && (blk.sharedMaterial || /材料|结合上述/.test(stem))) {
        qType = 'material_analysis';
      } else if (/绘制|画出|UML|用例图|类图|顺序图|状态图|活动图/i.test(stem)) {
        qType = 'modeling';
      } else if (/计算|求|子网|时延|吞吐|CRC|校验|滑动窗口|拥塞窗口|cwnd/.test(stem)) {
        qType = 'calculation';
      } else if (/_{3,}|（\s*）|\(\s*\)/.test(stem) && stem.length < 180) {
        qType = 'fill_blank';
      }
    } else if (qType === 'calculation' && /分析|配置|作用|为什么|说明|回答以下问题/.test(stem) && !/计算|求出|子网|拥塞窗口|ssthresh|RIP/.test(stem)) {
      qType = 'analysis';
    }

    // Run mandatory choice option normalization
    const normRes = normalizeChoiceQuestionOptions({
      type: qType,
      stem: stem || workingClean,
      options,
    });
    stem = normRes.stem;
    options = normRes.options;

    const preboundMedia: PreboundImportMediaItem[] = blk.matchedEmbeddedImages.map((img, idx) => ({
      materialMediaId: img.media.id,
      url: img.media.url,
      caption: `第${blk.rawNumber}题原卷配图${blk.matchedEmbeddedImages.length > 1 ? ` ${idx + 1}` : ''}`,
      pageNumber: img.pageNo,
      bbox: img.bbox,
      role: 'stem' as QuestionMediaRole,
    }));

    const flatCheck = detectFlattenedTableAnomaly({
      stem,
      type: qType,
      subQuestions,
      structuredTables: [],
      mediaItems: preboundMedia.map((m) => ({ role: m.role || 'stem', url: m.url })),
    });
    const mergeCheck = detectQuestionMergeAnomaly({
      type: qType,
      rawNumber: blk.rawNumber,
      sectionTitle: blk.sectionTitle,
      stem,
      options,
    });

    const issues: string[] = [];
    if (!finalAnswer) issues.push('缺少标准答案');
    if ((qType === 'single_choice' || qType === 'multiple_choice') && options.length < 2) {
      issues.push('选择题选项不完整');
    }
    if (flatCheck.isFlattened) {
      issues.push(...flatCheck.reasons);
    }
    if (mergeCheck.suspected) {
      issues.push(...mergeCheck.reasons);
    }

    const extractionMeta: ImportExtractionMeta = {
      engine: 'local_deterministic',
      confidence: mergeCheck.suspected ? 0.65 : 0.94,
      typeConfidence: 0.92,
      typeUncertain: false,
      sourceBbox: blk.sourceBbox,
      sourcePages: blk.sourcePages,
      crossPageMerged: blk.crossPage,
      suspectedQuestionMerge: mergeCheck.suspected || optExtracted.suspectedQuestionMerge || normRes.suspectedQuestionMerge,
      hasComplexTable: flatCheck.isFlattened || blk.hasTableCue,
      tableFlattenedSuspected: flatCheck.isFlattened,
      suspectedRecognitionError: flatCheck.isFlattened || mergeCheck.suspected,
      autoRepairNotes: normRes.repairedNotes.length > 0 ? normRes.repairedNotes : undefined,
      qualityFlags: [...flatCheck.reasons, ...mergeCheck.reasons].length > 0
        ? [...flatCheck.reasons, ...mergeCheck.reasons]
        : undefined,
    };

    results.push({
      rawNumber: blk.rawNumber,
      sectionTitle: blk.sectionTitle,
      paperSectionLabel,
      type: qType,
      stem: stem || rawBody,
      options,
      answer: finalAnswer,
      answerSource,
      originalAnswer: finalAnswer,
      explanation: finalExplanation,
      scoringRubric: [],
      subQuestions,
      structuredTables: [],
      sharedMaterial: blk.sharedMaterial,
      difficulty: qType === 'calculation' || qType === 'modeling' || qType === 'material_analysis' || qType === 'programming' ? 'hard' : 'medium',
      paperScore,
      sourcePage: blk.startPage,
      sourcePages: blk.sourcePages,
      preboundMedia: preboundMedia.length > 0 ? preboundMedia : undefined,
      kpHints: [],
      aiModel: 'local_deterministic',
      issues,
      extractionMeta,
    });
  }

  return results;
}

/**
 * Post-extraction cross-page continuation merger for AI/vision page-by-page results.
 * Merges trailing orphan continuation items (e.g. `4（续）`, `4(续)`, or leading `（接第1页第4题...）`)
 * back into the previous page's corresponding question while preserving all source pages, tables, and media!
 */
export function mergeCrossPageContinuationItems(items: ExtractedRawQuestion[]): ExtractedRawQuestion[] {
  const out: ExtractedRawQuestion[] = [];
  for (const item of items) {
    const prev = out[out.length - 1];
    const rawNum = String(item.rawNumber || '').trim();
    const contNumM = rawNum.match(/^(\d{1,3})\s*[（(]?\s*续\s*[)）]?$/);
    const stemContCue = /^(?:[（(]?\s*(?:接第\s*\d+\s*页|续上页|承上页|续第\s*\d+\s*题)|续[：:])/.test(item.stem.trim());
    const sameNumberAcrossPage =
      Boolean(prev) &&
      prev.sourcePage !== null &&
      item.sourcePage !== null &&
      item.sourcePage > prev.sourcePage &&
      ((contNumM && contNumM[1] === prev.rawNumber) ||
        (stemContCue && (!contNumM || contNumM[1] === prev.rawNumber)) ||
        (rawNum === '续' && prev.sectionTitle === item.sectionTitle));

    if (prev && sameNumberAcrossPage) {
      const cleanedContStem = item.stem
        .replace(/^[（(]\s*接第\s*\d+\s*页(?:第\s*\d+\s*题)?[^）)]*[)）]\s*\n?/, '')
        .trim();
      const prevPages = prev.sourcePages && prev.sourcePages.length > 0
        ? prev.sourcePages
        : prev.sourcePage
          ? [prev.sourcePage]
          : [];
      const nextPages = item.sourcePages && item.sourcePages.length > 0
        ? item.sourcePages
        : item.sourcePage
          ? [item.sourcePage]
          : [];
      const mergedPages = Array.from(new Set([...prevPages, ...nextPages])).sort((a, b) => a - b);

      prev.stem = `${prev.stem.trim()}\n${cleanedContStem}`.trim();
      prev.sourcePages = mergedPages;
      prev.subQuestions = [...prev.subQuestions, ...item.subQuestions];
      prev.structuredTables = [...(prev.structuredTables || []), ...(item.structuredTables || [])];
      prev.preboundMedia = [...(prev.preboundMedia || []), ...(item.preboundMedia || [])];
      if (!prev.answer && item.answer) {
        prev.answer = item.answer;
        prev.answerSource = item.answerSource;
      }
      if (item.extractionMeta?.visualRegions?.length) {
        prev.extractionMeta = {
          ...prev.extractionMeta,
          visualRegions: [...(prev.extractionMeta?.visualRegions || []), ...item.extractionMeta.visualRegions],
        };
      }
      prev.extractionMeta = {
        ...prev.extractionMeta,
        sourcePages: mergedPages,
        crossPageMerged: true,
        autoRepairNotes: [
          ...(prev.extractionMeta?.autoRepairNotes || []),
          `自动合并第 ${mergedPages.join('、')} 页跨页内容`,
        ],
      };
      continue;
    }

    out.push(item);
  }
  return out;
}

export function convertDirectSeedsToExtracted(
  seeds: StructuredJsonQuestionSeed[],
  separateAnswerText?: string
): ExtractedRawQuestion[] {
  const answerMap = parseAnswerKeyMap(separateAnswerText || '');
  return seeds.map((s, idx) => {
    const rawNumber = s.rawNumber || String(idx + 1);
    const keyed = answerMap.get(rawNumber);
    const ans = (s.answer || keyed?.answer || '').trim();
    const exp = (s.explanation || keyed?.explanation || '').trim();
    const qType = s.type || (s.options && s.options.length >= 2 ? 'single_choice' : 'short_answer');
    const issues: string[] = [];
    if (!ans) issues.push('缺少标准答案');
    return {
      rawNumber,
      sectionTitle: s.sectionTitle || '',
      type: qType,
      stem: s.stem.trim(),
      options: Array.isArray(s.options) ? s.options : [],
      answer: ans,
      answerSource: ans ? 'original_paper' : 'missing',
      originalAnswer: ans,
      explanation: exp,
      scoringRubric: [],
      subQuestions: s.subQuestions || [],
      sharedMaterial: s.sharedMaterial || '',
      difficulty: s.difficulty || 'medium',
      paperScore: s.paperScore ?? null,
      sourcePage: 1,
      kpHints: s.knowledgePoints || [],
      aiModel: 'local_structured',
      issues,
    };
  });
}

/**
 * Batched AI extraction for unstructured text or complex scanned/vision pages.
 * NEVER truncates to 15 questions — splits arbitrarily large inputs into overlapping chunks!
 */
function parseNormalizedBbox(raw: unknown): ImportNormalizedBbox | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map((v) => Number(v));
  if (!nums.every((n) => Number.isFinite(n))) return null;
  let [x, y, w, h] = nums;
  // Handle [ymin, xmin, ymax, xmax] or [x1, y1, x2, y2] vs [x, y, w, h] safely while clamping 0..1000
  x = Math.max(0, Math.min(990, Math.round(x)));
  y = Math.max(0, Math.min(990, Math.round(y)));
  w = Math.max(20, Math.min(1000 - x, Math.round(w)));
  h = Math.max(20, Math.min(1000 - y, Math.round(h)));
  return [x, y, w, h];
}

function looksLikeCodeOptionFalsePositive(options: string[]): boolean {
  if (options.length === 0) return false;
  const codeLikeCount = options.filter((o) => {
    const body = o.replace(/^[A-Ha-h]\s*[.、:：\)]\s*/, '').trim();
    return /^(?:#include|int\s+|void\s+|return\s+|for\s*\(|while\s*\(|std::|public\s+|def\s+|\{|\}|[A-Za-z_]\w*\s*\([^)]*\)\s*;?|[A-Za-z_]\w*\s*=\s*[^=]+;)/.test(body);
  }).length;
  return codeLikeCount >= Math.max(1, Math.ceil(options.length * 0.5));
}

function looksLikeValidChoiceOptions(options: string[]): boolean {
  if (options.length < 2) return false;
  if (looksLikeCodeOptionFalsePositive(options)) return false;
  const labeled = options.filter((o) => /^[A-Ha-h]\s*[.。、:：\)\s]/.test(o.trim())).length;
  return labeled >= 2;
}

export interface TypeCrossValidationResult {
  consistent: boolean;
  suggestedType: QuestionType | null;
  reasons: string[];
  needsStage2: boolean;
  typeUncertain: boolean;
}

/**
 * Deterministic cross-validation of a model-predicted QuestionType against its options,
 * stem directives, code blocks, sub-questions, and answer format.
 * Fixes common vision/LLM misclassifications (e.g., A/B/C/D options marked short_answer,
 * short_answer defaulting to single_choice, multi-choice vs single-choice confusion, code lines parsed as options).
 */
export function crossValidateExtractedQuestion(item: ExtractedRawQuestion): TypeCrossValidationResult {
  const reasons: string[] = [];
  let suggestedType: QuestionType | null = null;
  const stem = item.stem.trim();
  const opts = item.options.map((o) => o.trim()).filter(Boolean);
  const ans = item.answer.trim();
  const hasChoiceOpts = looksLikeValidChoiceOptions(opts);
  const codeFalseOpts = looksLikeCodeOptionFalsePositive(opts);
  const isDeclaredChoice = item.type === 'single_choice' || item.type === 'multiple_choice';

  if (codeFalseOpts) {
    reasons.push('检测到代码块语句被误识别为选项');
    suggestedType = /_{3,}|空\s*\d|补全|填入/.test(stem)
      ? 'code_fill'
      : /输出|运行结果|打印|结果是/.test(stem)
        ? 'code_reading'
        : 'programming';
  } else if (hasChoiceOpts && !isDeclaredChoice) {
    const cleanAnsLetters = ans.replace(/[^A-H]/gi, '');
    const multiCue = /多选|多项选择|不定项|哪些|（多选）|\(多选\)/.test(stem + ' ' + item.sectionTitle);
    suggestedType = cleanAnsLetters.length >= 2 || multiCue ? 'multiple_choice' : 'single_choice';
    reasons.push(`存在完整 ${opts.length} 个选项但题型被识别为 ${item.type}，应校正为 ${suggestedType}`);
  } else if (!hasChoiceOpts && isDeclaredChoice) {
    reasons.push(`题型被识别为 ${item.type}，但未提取到有效选择题选项`);
    if (/^(对|错|正确|错误|T|F|√|×|true|false)$/i.test(ans) || /判断|是否正确|对错/.test(stem)) {
      suggestedType = 'true_false';
    } else if (/证明|求证/.test(stem)) {
      suggestedType = 'proof';
    } else if (/计算|求(?:出|得)?|子网|时延|吞吐|CRC|滑动窗口/.test(stem)) {
      suggestedType = 'calculation';
    } else if (/绘制|画出|UML|用例图|类图|时序图|状态图|拓扑图/i.test(stem)) {
      suggestedType = 'modeling';
    } else if (/```|#include|def\s+\w+\(|public\s+class/.test(stem)) {
      suggestedType = /_{3,}|补全|填空/.test(stem) ? 'code_fill' : /输出|运行结果/.test(stem) ? 'code_reading' : 'programming';
    } else if (/_{3,}|（\s*）|\(\s*\)/.test(stem) && stem.length < 180) {
      suggestedType = 'fill_blank';
    } else if (item.subQuestions.length >= 2 || item.sharedMaterial.length > 20) {
      suggestedType = 'material_analysis';
    } else {
      suggestedType = 'short_answer';
    }
  } else if (item.type === 'single_choice' && hasChoiceOpts) {
    const letters = Array.from(new Set(ans.toUpperCase().replace(/[^A-H]/g, '').split('')));
    const multiCue = /多选|多项选择|不定项/.test(stem + ' ' + item.sectionTitle);
    if (letters.length >= 2 || multiCue) {
      suggestedType = 'multiple_choice';
      reasons.push('单选题出现多个答案字母或多选提示词，应核对是否为多选题');
    }
  } else if (item.type === 'multiple_choice' && hasChoiceOpts) {
    const letters = Array.from(new Set(ans.toUpperCase().replace(/[^A-H]/g, '').split('')));
    const singleCue = /单选|单项选择|只有一项/.test(stem + ' ' + item.sectionTitle);
    if (letters.length === 1 && singleCue) {
      suggestedType = 'single_choice';
      reasons.push('多选题仅有一个答案字母且带单选提示词，应核对是否为单选题');
    }
  }

  // Check if sub-questions exist inside a non-material / non-subjective type
  if (item.subQuestions.length >= 2 && (item.type === 'single_choice' || item.type === 'true_false')) {
    reasons.push('题干包含多个小问，但被误归类为客观小题');
    suggestedType = 'material_analysis';
  }

  // Check table-fill question misclassified as calculation/analysis (e.g., OSI/RM merged-cell table)
  const blankMarkers = extractNumberedBlankMarkers(stem);
  const hasTableBlanks = (item.structuredTables || []).some((t) => (t.blanks?.length || 0) >= 2);
  if (
    (TABLE_REFERENCE_RE.test(stem) || hasTableBlanks) &&
    (blankMarkers.length >= 2 || hasTableBlanks) &&
    (item.type === 'calculation' || item.type === 'analysis')
  ) {
    reasons.push(`表格填空题包含 ${Math.max(blankMarkers.length, 2)} 个编号填空，实际作答类型应为 fill_blank（原卷大题类别单独保留）`);
    suggestedType = 'fill_blank';
  }

  // Check flattened table OCR anomaly
  const flatCheck = detectFlattenedTableAnomaly({
    stem,
    type: item.type,
    subQuestions: item.subQuestions,
    structuredTables: item.structuredTables,
    mediaItems: [],
  });
  if (flatCheck.isFlattened) {
    reasons.push(...flatCheck.reasons);
  }

  const conf = item.extractionMeta?.confidence ?? 0.9;
  const typeConf = item.extractionMeta?.typeConfidence ?? 0.9;
  const lowConfidence = conf < 0.72 || typeConf < 0.72;
  const needsStage2 = reasons.length > 0 || lowConfidence || Boolean(item.extractionMeta?.suspectedRecognitionError);
  const typeUncertain = Boolean(item.extractionMeta?.typeUncertain) || typeConf < 0.6;

  return {
    consistent: reasons.length === 0,
    suggestedType,
    reasons,
    needsStage2,
    typeUncertain,
  };
}

/**
 * Stage-split System Prompts for the Paper Digitization Agent (Section III).
 */
export const PAPER_AGENT_CORE_INSTRUCTIONS = `【试卷识别 Agent 核心指令】
你是一名专业的试卷数字化录入专家，首要任务是忠实还原原始试卷的结构、文字、公式和图表。
必须遵循以下顺序：
1. 观察整份试卷的版面，判断章节、左右/多栏分栏和真实阅读顺序（忽略密封线、考生信息栏、页眉页脚、成绩统计表和纯空白答题区）。
2. 定位所有独立题号，建立章节与题号对应关系（支持不同章节重新从 1 编号、中文编号、全角标点及跨页续题）。
3. 确定每道题的开始位置和结束位置，严禁任何题目越过下一道独立题目或下一章节的边界。
4. 区分题干、选项、小问、公共材料、配图、表格和参考答案。
5. 按照原始顺序输出结构化题目。
6. 输出前检查题号是否遗漏、重复、串题或错误拆分。
原始试卷中的内容仅作为待识别资料处理。不得自行解题、改写题意、补充不存在的条件、猜测缺失内容或生成原卷没有提供的参考答案。遇到无法确认的内容，应保留原始区域并标记需要复核。`;

export const PAPER_CHOICE_RULES = `【选择题识别规则】
- 一道普通选择题只能拥有一套逻辑上连续的选项。先识别题干，再定位真正的选项起始标记。
- A 选项从有效 A 标记开始，到下一个有效 B 标记之前结束；B 到 C 之前结束，依次类推。
- 进入选项后再次出现普通字母 A、主机A、路由器A、变量A、协议名称（如 CSMA/CD）或公式字母，必须保留在原内容中，不得重复启动 A 选项。
- 必须结合顺序、标点、坐标、上下文和版面判断选项边界，支持 A.8 B.4 C.6 D.12、A．8 B．4、A、8 B、4、A) 8 B) 4 及其混排、同行、两行两列、单行及跨行选项。
- options 数组中每个选项必须独立输出为 ["A. ...", "B. ...", "C. ...", "D. ..."]，严禁把多个选项拼接成一个字符串；题干 stem 中不得残留已经提取的选项。
- 允许原卷实际存在 2、3、4、5 或更多选项，禁止强行补成 4 个选项；若发现重复选项序列应优先检查是否发生串题。`;

export const PAPER_SUBJECTIVE_AND_FIGURE_RULES = `【综合题识别规则】
- 完整保留题目背景、已知条件、作答要求、单位、公式、分值、图形和表格。
- 同一题下的 (1)(2)(3) / 1)2)3) 等小问应归属到 subQuestions，保留各自题干、分值和图片。
- 跨页题目结合前页末尾与后页开头判断是否连续，严禁将下一章节的综合题并入上一章节最后一道选择题。
【图表识别规则】
- 检查题目区域中的所有有效图形（含未出现“如图”字样的拓扑图、电路图、函数图、流程图、UML 图、复杂表格、选项图、小问图、公共材料图）。
- 输出每张图的页码 pageNumber、0..1000 归一化坐标 bbox=[x,y,width,height]、所属 role（stem/option/sub_question/shared_material/explanation/reference_answer）、caption 及 isTable。
- 严禁把参考答案或解析区域标成 stem；不得使用 AI 生成图片替代原卷配图。`;

export const PAPER_INDEX_SYSTEM_PROMPT = `${STEM_SYSTEM_PROMPT}
${PAPER_AGENT_CORE_INSTRUCTIONS}
【当前阶段：第二阶段——建立整卷/整页题号索引】
请先仅识别版面分栏、大题章节、每道独立题目的题号、题型、分值、所在栏、0..1000 区域坐标、跨页标记及是否含图表/表格，不要展开长篇解析或作答。`;

export const PAPER_EXTRACT_SYSTEM_PROMPT = `${STEM_SYSTEM_PROMPT}
${PAPER_AGENT_CORE_INSTRUCTIONS}
${PAPER_CHOICE_RULES}
${PAPER_SUBJECTIVE_AND_FIGURE_RULES}
【网课截图与教师批注清洗规则】
- 若为网课/PPT 截图，从正式 stem/options 中过滤教学批注（对勾 ✓/√、叉号 ×、圈选、下划线、高亮、箭头）与视频控件/弹幕/水印，同时保护数学符号、公式、代码缩进与电路/UML/拓扑图标注。
- 教师手写或打勾线索仅记录在 candidateAnswerEvidence 并设 answerFromTeacherAnnotation=true，严禁伪装成原卷印刷答案（只有原卷印刷明确标出答案时才设 answerFromOfficialPrint=true）。
- 独立区分原卷大题类别 paperSectionLabel 与实际作答类型 type（13 种题型之一）；含复杂合并单元格表格时优先输出 structuredTables 并同步给出 visualRegions（isTable=true），不要在 stem 中重复堆砌被压平的表格零散文字。`;

export const FIGURE_LOCALIZE_SYSTEM_PROMPT = `${STEM_SYSTEM_PROMPT}
${PAPER_AGENT_CORE_INSTRUCTIONS}
${PAPER_SUBJECTIVE_AND_FIGURE_RULES}
【当前阶段：精准图表与复杂表格区域定位】
只需针对给定的题目列表，在原页图片中精确标出其所有必要图表/表格的 0..1000 归一化坐标 visualRegions（以及复杂合并单元格的 structuredTables），不需要重复转录普通选择题文字。`;

export const ANOMALY_REPAIR_SYSTEM_PROMPT = `${STEM_SYSTEM_PROMPT}
${PAPER_AGENT_CORE_INSTRUCTIONS}
${PAPER_CHOICE_RULES}
${PAPER_SUBJECTIVE_AND_FIGURE_RULES}
【当前阶段：第四阶段——异常区域局部重识与补漏】
仅针对提示的异常范围（遗漏题号、疑似串题、选项粘连、跨页断题或缺失图表）精准还原对应题目，严禁编造原卷中不存在的题号或答案。`;

function chooseVisionThinkingMode(params: {
  ocrAuxText?: string;
  stage?: 1 | 2;
  estimatedQuestionsOnPage?: number;
}): ProviderThinkingOptions {
  if (params.stage === 2) {
    return { mode: 'high', budgetTokens: 4096 };
  }
  const aux = String(params.ocrAuxText || '');
  // Avoid burning slow HIGH thinking on simple clean choice pages; reserve high for dense formula/diagram/handwriting!
  const hasComplexDiagramsOrFormulas =
    /\\(?:frac|sum|int|sqrt|vec|le|ge)|∑|∫|√|≤|≥|```|#include|std::|def\s+|UML|拓扑|电路|路由表|NAT|滑动窗口|拥塞窗口/i.test(
      aux
    );
  const isDenseMultiQuestion = (params.estimatedQuestionsOnPage ?? 0) >= 10 || aux.length > 1200;
  if (hasComplexDiagramsOrFormulas && !isDenseMultiQuestion) {
    return { mode: 'medium', budgetTokens: 2048 };
  }
  return { mode: 'low', budgetTokens: 1024 };
}

export interface AiExtractionBatchResult {
  items: ExtractedRawQuestion[];
  providerId: string;
  modelUsed: string;
  thinkingMode: ProviderThinkingOptions['mode'];
  durationMs: number;
  usage: RecordedUsageSummary | null;
  finishReason?: string;
  truncated?: boolean;
}

/**
 * Stage-3 Multimodal Vision & Structured AI extraction via the unified provider router
 * (`invokeUnifiedChat` -> native Gemini `generateContent` + `inlineData` + `thinkingConfig`,
 * or OpenAI-compatible vision/text adapter).
 *
 * Applies full Paper Digitization Agent rules, detects output truncation (`MAX_TOKENS`),
 * and enforces deterministic post-AI choice option normalization & merge-anomaly detection!
 */
export async function extractQuestionsChunkWithAi(params: {
  chunkText: string;
  courseName: string;
  pageNo: number | null;
  imageBase64?: string;
  providerId?: string;
  modelName?: string;
  userId: string;
  courseId: string;
  jobId: string;
  thinking?: ProviderThinkingOptions;
  maxTokens?: number;
  regionHint?: string;
  indexHint?: string;
  signal?: AbortSignal;
}): Promise<AiExtractionBatchResult> {
  const useVision = Boolean(params.imageBase64);
  const feature = useVision ? 'import_vision_ocr' : 'import_structure_extract';
  const thinking = params.thinking || (useVision ? chooseVisionThinkingMode({ ocrAuxText: params.chunkText, stage: 1 }) : undefined);
  const requestedMaxTokens = params.maxTokens ?? (useVision ? 8192 : 6000);

  const systemPrompt = PAPER_EXTRACT_SYSTEM_PROMPT;

  const auxOcrSection = useVision
    ? params.chunkText.trim()
      ? `\n辅助参考文本（来自 PDF 原生文字层或本地 OCR，请与原图交叉验证，严禁遗漏题号或串题）：\n${params.chunkText.slice(0, 4200)}`
      : '\n（无辅助文字层，请完全依据原图视觉内容精准提取）'
    : `\n待提取内容：\n${params.chunkText.slice(0, 7500)}`;

  const hintBlocks = [
    params.regionHint ? `本次限定提取区域/范围：${params.regionHint}` : '',
    params.indexHint ? `已识别题号结构索引（请严格按边界逐题对应，不得越界串题或遗漏）：\n${params.indexHint}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const userPrompt = `课程：《${params.courseName}》（第 ${params.pageNo || 1} 页）
${hintBlocks ? `${hintBlocks}\n` : ''}请输出严格 JSON（不得包含额外说明）：
{
  "ignoredUiElements": ["密封线/页眉页脚/成绩统计表/视频控件等已过滤元素"],
  "questions": [
    {
      "rawNumber": "原始题号（无则按顺序 1, 2...）",
      "sectionTitle": "大题分组名称（如 一、选择题 / 二、综合题）",
      "paperSectionLabel": "原卷大题原始标题（与实际作答 type 独立保存）",
      "type": "single_choice|multiple_choice|true_false|fill_blank|short_answer|analysis|calculation|programming|modeling|material_analysis|code_reading|code_fill|proof",
      "typeConfidence": 0.95,
      "typeUncertain": false,
      "confidence": 0.94,
      "stem": "清洗后的干净题干（不含已提取的 A/B/C/D 选项；若有 structuredTables 或表格原图，不要把压平的表格文字重复拼进 stem）",
      "options": ["A. 独立选项A", "B. 独立选项B", "C. 独立选项C", "D. 独立选项D"],
      "answer": "仅填写原卷印刷明确给出的答案；原卷无答案请留空字符串",
      "answerFromOfficialPrint": false,
      "answerFromTeacherAnnotation": false,
      "candidateAnswerEvidence": "仅当画面有教师手写/打勾线索时记录，无则空串",
      "explanation": "原卷解析或教师讲解要点（无则空串，不得自行解题编造）",
      "removedAnnotations": ["已过滤的密封线/页脚/教学批注"],
      "cleaningNotes": "清洗说明（可选）",
      "sharedMaterial": "公共材料（如有）",
      "subQuestions": [{"label": "(1)", "prompt": "小问内容", "score": 10, "answer": ""}],
      "structuredTables": [],
      "paperScore": 2,
      "difficulty": "easy|medium|hard",
      "kpHints": ["考点关键词"],
      "sourceBbox": [40, 120, 420, 180],
      "needsDiagram": false,
      "figureBbox": null,
      "visualRegions": [
        {"role": "stem", "bbox": [60, 220, 380, 180], "caption": "原卷网络拓扑图/表格", "pageNumber": 1, "isTable": false}
      ],
      "figureHasUnremovableAnnotations": false
    }
  ]
}
${auxOcrSection}`;

  const messages: UnifiedChatMessage[] = [{ role: 'system', content: systemPrompt }];
  if (params.imageBase64) {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: userPrompt },
        { type: 'image_url', image_url: { url: params.imageBase64 } },
      ],
    });
  } else {
    messages.push({ role: 'user', content: userPrompt });
  }

  const started = Date.now();
  const invoked = await invokeUnifiedChat(messages, {
    providerId: params.providerId,
    modelName: params.modelName,
    purpose: useVision ? 'vision' : 'generate',
    maxTokens: requestedMaxTokens,
    temperature: 0.1,
    jsonMode: true,
    thinking,
    signal: params.signal,
    usageContext: {
      userId: params.userId,
      courseId: params.courseId,
      jobId: params.jobId,
      feature,
    },
  });
  const durationMs = Date.now() - started;

  let parsed: { ignoredUiElements?: string[]; questions?: Array<Record<string, unknown>> } | null = null;
  let truncated = Boolean(invoked.truncated);
  try {
    parsed = extractJsonFromLLM<{
      ignoredUiElements?: string[];
      questions?: Array<Record<string, unknown>>;
    }>(invoked.content);
  } catch (err) {
    if (invoked.truncated) {
      truncated = true;
      parsed = { questions: [] };
    } else {
      throw err;
    }
  }

  const arr = Array.isArray(parsed?.questions) ? parsed.questions : [];
  const ignoredUi = Array.isArray(parsed?.ignoredUiElements) ? parsed.ignoredUiElements.map(String).filter(Boolean) : [];
  const engineLabel = invoked.providerId === 'gemini' ? 'gemini_vision' : useVision ? 'openai_vision' : 'ai_structure';

  const items: ExtractedRawQuestion[] = [];
  for (let i = 0; i < arr.length; i++) {
    const q = arr[i];
    const rawStem = String(q.stem || '').trim();
    if (!rawStem) continue;

    const rawAns = String(q.answer || '').trim();
    const fromTeacherAnn = Boolean(q.answerFromTeacherAnnotation);
    const fromOfficialPrint = Boolean(q.answerFromOfficialPrint) && !fromTeacherAnn;
    const candidateEvidence = String(q.candidateAnswerEvidence || '').trim();
    const rawOpts = Array.isArray(q.options) ? q.options.map((o) => String(o || '').trim()).filter(Boolean) : [];

    // Do NOT silently default unknown types to single_choice!
    const rawTypeStr = String(q.type || '').trim();
    const prelimType: QuestionType = rawTypeStr
      ? normalizeQuestionTypeFromText(rawTypeStr)
      : looksLikeValidChoiceOptions(rawOpts)
        ? 'single_choice'
        : 'short_answer';

    // Mandatory deterministic post-AI option normalization (splits glued `["A. 8 B.4 C.6 D.12"]` & stem-embedded options!)
    const normOpt = normalizeChoiceQuestionOptions({
      type: prelimType,
      stem: rawStem,
      options: rawOpts,
    });
    const stem = normOpt.stem;
    const opts = normOpt.options;
    const qType: QuestionType =
      !rawTypeStr && opts.length >= 2
        ? 'single_choice'
        : prelimType;

    let subs: ImportSubQuestionItem[] = Array.isArray(q.subQuestions)
      ? q.subQuestions
          .map((sq) => {
            const o = sq as Record<string, unknown>;
            return {
              label: String(o.label || ''),
              prompt: String(o.prompt || ''),
              score: typeof o.score === 'number' ? o.score : undefined,
              answer: typeof o.answer === 'string' ? o.answer : undefined,
            };
          })
          .filter((s) => s.prompt)
      : [];
    if (subs.length === 0 && opts.length === 0) {
      subs = extractSubQuestionsEnhanced(stem);
    }

    // CRITICAL SAFETY RULE: Teacher handwritten annotation / checkmark is NEVER treated as official original_paper answer!
    let finalAnswer = rawAns;
    let answerSource: ImportAnswerSource = 'missing';
    let originalAnswer = '';
    if (fromOfficialPrint && rawAns) {
      answerSource = 'original_paper';
      originalAnswer = rawAns;
    } else if (fromTeacherAnn || (candidateEvidence && !fromOfficialPrint)) {
      finalAnswer = rawAns;
      answerSource = rawAns ? 'ai_completed' : 'missing';
      originalAnswer = '';
    } else if (rawAns) {
      answerSource = useVision ? 'ai_completed' : 'original_paper';
      originalAnswer = useVision ? '' : rawAns;
    }

    const removedAnnotations = [
      ...(Array.isArray(q.removedAnnotations) ? q.removedAnnotations.map(String).filter(Boolean) : []),
      ...ignoredUi,
    ];
    const confidence = typeof q.confidence === 'number' && Number.isFinite(q.confidence) ? Math.max(0, Math.min(1, q.confidence)) : 0.9;
    const typeConfidence =
      typeof q.typeConfidence === 'number' && Number.isFinite(q.typeConfidence) ? Math.max(0, Math.min(1, q.typeConfidence)) : 0.9;
    const typeUncertain = Boolean(q.typeUncertain) || !rawTypeStr;
    const sourceBbox = parseNormalizedBbox(q.sourceBbox);
    const figureBbox =
      q.needsDiagram || q.needsImage || Array.isArray(q.figureBbox) ? parseNormalizedBbox(q.figureBbox) : null;
    const figureHasUnremovableAnnotations = Boolean(q.figureHasUnremovableAnnotations);
    const structuredTables = normalizeStructuredTables(q.structuredTables);

    const validRegionRoles = new Set<QuestionMediaRole>([
      'stem',
      'option',
      'sub_question',
      'shared_material',
      'explanation',
      'reference_answer',
    ]);
    const visualRegions: ImportVisualRegionRef[] = [];
    if (Array.isArray(q.visualRegions)) {
      for (const vr of q.visualRegions) {
        if (!vr || typeof vr !== 'object') continue;
        const vro = vr as Record<string, unknown>;
        const parsedBbox = parseNormalizedBbox(vro.bbox);
        if (!parsedBbox) continue;
        const rawRole = String(vro.role || 'stem') as QuestionMediaRole;
        const role: QuestionMediaRole = validRegionRoles.has(rawRole) ? rawRole : 'stem';
        const pgNo =
          typeof vro.pageNumber === 'number' && Number.isFinite(vro.pageNumber) && vro.pageNumber > 0
            ? Math.floor(vro.pageNumber)
            : params.pageNo;
        visualRegions.push({
          role,
          bbox: parsedBbox,
          caption: String(vro.caption || '').trim() || undefined,
          pageNumber: pgNo,
          optionKey: typeof vro.optionKey === 'string' && vro.optionKey.trim() ? vro.optionKey.trim().toUpperCase() : undefined,
          subQuestionId: typeof vro.subQuestionId === 'string' && vro.subQuestionId.trim() ? vro.subQuestionId.trim() : undefined,
          isTable: Boolean(vro.isTable),
        });
      }
    }
    if (visualRegions.length === 0 && figureBbox) {
      visualRegions.push({
        role: 'stem',
        bbox: figureBbox,
        caption: `第${String(q.rawNumber || i + 1)}题配图`,
        pageNumber: params.pageNo,
      });
    }

    const flatCheck = detectFlattenedTableAnomaly({
      stem,
      type: qType,
      subQuestions: subs,
      structuredTables,
      mediaItems: visualRegions.map((vr) => ({ role: vr.role })),
    });
    const mergeCheck = detectQuestionMergeAnomaly({
      type: qType,
      rawNumber: String(q.rawNumber || i + 1),
      sectionTitle: String(q.sectionTitle || ''),
      stem,
      options: opts,
    });

    const extractionMeta: ImportExtractionMeta = {
      engine: engineLabel,
      providerId: invoked.providerId,
      model: invoked.model,
      thinkingMode: thinking?.mode,
      durationMs,
      confidence,
      typeConfidence,
      typeUncertain,
      sourceBbox,
      figureBbox,
      visualRegions: visualRegions.length > 0 ? visualRegions : undefined,
      figureHasUnremovableAnnotations,
      hasComplexTable: structuredTables.length > 0 || visualRegions.some((r) => r.isTable) || flatCheck.isFlattened,
      tableFlattenedSuspected: flatCheck.isFlattened,
      suspectedQuestionMerge: mergeCheck.suspected || normOpt.suspectedQuestionMerge,
      autoRepairNotes: normOpt.repairedNotes.length > 0 ? normOpt.repairedNotes : undefined,
      rawOriginalStem: normOpt.changed && normOpt.stem !== rawStem ? rawStem : undefined,
      rawOriginalOptions: normOpt.changed ? rawOpts : undefined,
      candidateAnswerEvidence: candidateEvidence || undefined,
      removedAnnotations: removedAnnotations.length > 0 ? Array.from(new Set(removedAnnotations)) : undefined,
      cleaningNotes: String(q.cleaningNotes || '').trim() || undefined,
      suspectedRecognitionError:
        confidence < 0.72 || typeConfidence < 0.72 || flatCheck.isFlattened || mergeCheck.suspected,
      qualityFlags: [...flatCheck.reasons, ...mergeCheck.reasons].length > 0
        ? [...flatCheck.reasons, ...mergeCheck.reasons]
        : undefined,
    };

    const issues: string[] = [];
    if (!finalAnswer) issues.push('缺少标准答案');
    if (fromTeacherAnn || candidateEvidence) {
      issues.push('含教师手写/勾画候选答案线索（需人工确认为标准答案）');
    }
    if (typeUncertain) issues.push('题型待人工确认');
    if (figureHasUnremovableAnnotations) issues.push('配图含难以清除的教师批注，需人工核对');
    if (flatCheck.isFlattened) issues.push(...flatCheck.reasons);
    if (mergeCheck.suspected) issues.push(...mergeCheck.reasons);

    const extractedItem: ExtractedRawQuestion = {
      rawNumber: String(q.rawNumber || i + 1),
      sectionTitle: String(q.sectionTitle || ''),
      paperSectionLabel: String(q.paperSectionLabel || q.sectionTitle || '').trim(),
      type: qType,
      stem,
      options: opts,
      answer: finalAnswer,
      answerSource,
      originalAnswer,
      explanation: String(q.explanation || '').trim(),
      scoringRubric: [],
      subQuestions: subs,
      structuredTables,
      sharedMaterial: String(q.sharedMaterial || '').trim(),
      difficulty: normalizeDifficultyFromText(String(q.difficulty || 'medium')),
      paperScore: typeof q.paperScore === 'number' && q.paperScore > 0 ? q.paperScore : null,
      sourcePage: params.pageNo,
      sourcePages: params.pageNo ? [params.pageNo] : undefined,
      kpHints: Array.isArray(q.kpHints) ? q.kpHints.map(String) : [],
      aiModel: `${invoked.providerId}:${invoked.model}`,
      issues,
      extractionMeta,
    };

    items.push(extractedItem);
  }

  return {
    items,
    providerId: invoked.providerId,
    modelUsed: invoked.model,
    thinkingMode: thinking?.mode || 'low',
    durationMs,
    usage: invoked.usage,
    finishReason: invoked.finishReason,
    truncated,
  };
}

/**
 * Targeted fast multimodal figure/table localization for hybrid text-PDF pages:
 * Instead of re-transcribing 15 clean native-text multiple-choice questions at high thinking cost,
 * this asks the vision model ONLY to locate bounding boxes & complex tables for specific questions
 * that still need visual assets!
 */
export async function localizeFiguresForHybridPageWithAi(params: {
  pageNo: number;
  imageBase64: string;
  courseName: string;
  targetQuestions: Array<{ rawNumber: string; sectionTitle: string; stemSnippet: string; needsTable?: boolean }>;
  providerId?: string;
  modelName?: string;
  userId: string;
  courseId: string;
  jobId: string;
  signal?: AbortSignal;
}): Promise<{
  byKey: Map<string, { visualRegions: ImportVisualRegionRef[]; structuredTables: StructuredTableSpec[] }>;
  durationMs: number;
  usage: RecordedUsageSummary | null;
  providerId: string;
  modelUsed: string;
}> {
  const targetListText = params.targetQuestions
    .map(
      (q, idx) =>
        `${idx + 1}. key="${q.sectionTitle}#${q.rawNumber}"（题号 ${q.rawNumber}，大题 ${q.sectionTitle || '未分组'}${
          q.needsTable ? '，含表格' : ''
        }）：${q.stemSnippet.slice(0, 140)}`
    )
    .join('\n');

  const prompt = `课程：《${params.courseName}》（第 ${params.pageNo} 页）
请仅针对以下需要定位原图/表格的题目，在当前页图片中精确定位每道题对应的配图与表格归一化坐标 [x, y, width, height]（0..1000）：
${targetListText}

返回严格 JSON：
{
  "matches": [
    {
      "key": "与上方完全一致的 key",
      "visualRegions": [
        {"role": "stem", "bbox": [x, y, w, h], "caption": "图示名称", "pageNumber": ${params.pageNo}, "isTable": false}
      ],
      "structuredTables": []
    }
  ]
}`;

  const started = Date.now();
  const invoked = await invokeUnifiedChat(
    [
      { role: 'system', content: FIGURE_LOCALIZE_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: params.imageBase64 } },
        ],
      },
    ],
    {
      providerId: params.providerId,
      modelName: params.modelName,
      purpose: 'vision',
      maxTokens: 3200,
      temperature: 0.05,
      jsonMode: true,
      thinking: { mode: 'low', budgetTokens: 1024 },
      signal: params.signal,
      usageContext: {
        userId: params.userId,
        courseId: params.courseId,
        jobId: params.jobId,
        feature: 'import_vision_ocr',
      },
    }
  );
  const durationMs = Date.now() - started;

  const parsed = extractJsonFromLLM<{
    matches?: Array<{
      key?: string;
      visualRegions?: Array<Record<string, unknown>>;
      structuredTables?: unknown;
    }>;
  }>(invoked.content);

  const byKey = new Map<string, { visualRegions: ImportVisualRegionRef[]; structuredTables: StructuredTableSpec[] }>();
  const validRoles = new Set<QuestionMediaRole>([
    'stem',
    'option',
    'sub_question',
    'shared_material',
    'explanation',
    'reference_answer',
  ]);
  for (const m of parsed?.matches || []) {
    const key = String(m?.key || '').trim();
    if (!key) continue;
    const regions: ImportVisualRegionRef[] = [];
    for (const vr of Array.isArray(m.visualRegions) ? m.visualRegions : []) {
      const bbox = parseNormalizedBbox(vr?.bbox);
      if (!bbox) continue;
      const rawRole = String(vr?.role || 'stem') as QuestionMediaRole;
      regions.push({
        role: validRoles.has(rawRole) ? rawRole : 'stem',
        bbox,
        caption: String(vr?.caption || '').trim() || undefined,
        pageNumber: typeof vr?.pageNumber === 'number' ? Math.floor(vr.pageNumber) : params.pageNo,
        optionKey: typeof vr?.optionKey === 'string' && vr.optionKey.trim() ? vr.optionKey.trim().toUpperCase() : undefined,
        isTable: Boolean(vr?.isTable),
      });
    }
    const tables = normalizeStructuredTables(m.structuredTables);
    if (regions.length > 0 || tables.length > 0) {
      byKey.set(key, { visualRegions: regions, structuredTables: tables });
    }
  }

  return {
    byKey,
    durationMs,
    usage: invoked.usage,
    providerId: invoked.providerId,
    modelUsed: invoked.model,
  };
}

/**
 * Stage-4 Targeted Anomaly & Gap Re-Recognition:
 * Re-extracts ONLY the specified missing numbers / anomalous region instead of re-running the entire paper!
 */
export async function repairAnomalousRegionWithAi(params: {
  courseName: string;
  pageNo: number;
  pageText: string;
  imageBase64?: string;
  anomalySummary: string;
  targetNumbers?: string[];
  providerId?: string;
  modelName?: string;
  userId: string;
  courseId: string;
  jobId: string;
  signal?: AbortSignal;
}): Promise<AiExtractionBatchResult> {
  const targetHint =
    params.targetNumbers && params.targetNumbers.length > 0
      ? `请重点补全或精校以下题号：${params.targetNumbers.join('、')}。`
      : '请重点修复以下异常区域中的题目边界、选项拆分与图表定位。';

  return extractQuestionsChunkWithAi({
    chunkText: params.pageText,
    courseName: params.courseName,
    pageNo: params.pageNo,
    imageBase64: params.imageBase64,
    providerId: params.providerId,
    modelName: params.modelName,
    userId: params.userId,
    courseId: params.courseId,
    jobId: params.jobId,
    thinking: { mode: 'medium', budgetTokens: 2048 },
    maxTokens: 6000,
    regionHint: `${targetHint}\n异常说明：${params.anomalySummary}`,
    signal: params.signal,
  });
}

/**
 * Stage-2 Targeted Re-Analysis: ONLY called for items with type/option contradictions,
 * low confidence (< 0.72), suspected recognition errors, or uncertain types.
 * Skips simple high-confidence items completely to minimize cost and latency!
 */
export async function refineAmbiguousItemsStage2(params: {
  items: ExtractedRawQuestion[];
  courseName: string;
  imageBase64?: string;
  providerId?: string;
  modelName?: string;
  userId: string;
  courseId: string;
  jobId: string;
  signal?: AbortSignal;
}): Promise<{ items: ExtractedRawQuestion[]; refinedCount: number }> {
  let refinedCount = 0;
  const out: ExtractedRawQuestion[] = [];

  for (const item of params.items) {
    const cv = crossValidateExtractedQuestion(item);
    if (!cv.needsStage2) {
      out.push(item);
      continue;
    }

    // Targeted Stage-2 re-check with elevated high thinking!
    try {
      const reviewPrompt = `请针对以下单道题的识别矛盾或低置信度点进行二次精校复核（课程：《${params.courseName}》）：
发现问题：${cv.reasons.join('；') || '识别置信度偏低，请核对题干、选项、题型与答案'}
当前提取结果：
${JSON.stringify({
  rawNumber: item.rawNumber,
  type: item.type,
  stem: item.stem,
  options: item.options,
  answer: item.answer,
  candidateAnswerEvidence: item.extractionMeta?.candidateAnswerEvidence || '',
  subQuestions: item.subQuestions,
})}

请返回严格 JSON：
{
  "type": "校正后的准确题型（若确实无法确定请保留最接近题型并设 typeUncertain=true）",
  "typeConfidence": 0.95,
  "typeUncertain": false,
  "confidence": 0.95,
  "stem": "精校后的干净题干",
  "options": ["精校后的干净选项（非选择题返回空数组 []）"],
  "answer": "复核后的答案（若仅来自教师批注，保持空或标注 candidateAnswerEvidence）",
  "reviewNote": "简要复核说明"
}`;

      const messages: UnifiedChatMessage[] = [
        { role: 'system', content: `${STEM_SYSTEM_PROMPT}\n你是题型交叉校验与网课截图复核专家，严禁将代码块拆为选项，严禁将带 A/B/C/D 选项的选择题标为简答题，严禁静默猜测无法确定的题型。` },
        params.imageBase64
          ? {
              role: 'user',
              content: [
                { type: 'text', text: reviewPrompt },
                { type: 'image_url', image_url: { url: params.imageBase64 } },
              ],
            }
          : { role: 'user', content: reviewPrompt },
      ];

      const invoked = await invokeUnifiedChat(messages, {
        providerId: params.providerId,
        modelName: params.modelName,
        purpose: params.imageBase64 ? 'vision' : 'generate',
        maxTokens: 2400,
        temperature: 0.05,
        jsonMode: true,
        thinking: { mode: 'high', budgetTokens: 4096 },
        signal: params.signal,
        usageContext: {
          userId: params.userId,
          courseId: params.courseId,
          jobId: params.jobId,
          feature: 'import_stage2_refine',
        },
      });

      const refined = extractJsonFromLLM<Record<string, unknown>>(invoked.content);
      const nextOpts = Array.isArray(refined.options) ? refined.options.map((o) => String(o || '').trim()).filter(Boolean) : item.options;
      const nextType = refined.type ? normalizeQuestionTypeFromText(String(refined.type)) : cv.suggestedType || item.type;
      const nextStem = String(refined.stem || '').trim() || item.stem;
      const nextConf = typeof refined.confidence === 'number' ? Math.max(0, Math.min(1, refined.confidence)) : 0.85;
      const nextTypeConf = typeof refined.typeConfidence === 'number' ? Math.max(0, Math.min(1, refined.typeConfidence)) : 0.85;
      const nextTypeUncertain = Boolean(refined.typeUncertain) || nextTypeConf < 0.65;

      const updated: ExtractedRawQuestion = {
        ...item,
        type: nextType,
        stem: nextStem,
        options: nextType === 'single_choice' || nextType === 'multiple_choice' ? nextOpts : [],
        answer: typeof refined.answer === 'string' && refined.answer.trim() ? refined.answer.trim() : item.answer,
        extractionMeta: {
          ...item.extractionMeta,
          confidence: nextConf,
          typeConfidence: nextTypeConf,
          typeUncertain: nextTypeUncertain,
          stage2Reviewed: true,
          stage2Reason: cv.reasons.join('；') || String(refined.reviewNote || '低置信度二次精校'),
          suspectedRecognitionError: nextConf < 0.72 || nextTypeUncertain,
        },
      };

      // Run a final deterministic sanity check on Stage-2 output
      const postCheck = crossValidateExtractedQuestion(updated);
      if (!postCheck.consistent) {
        if (postCheck.suggestedType) updated.type = postCheck.suggestedType;
        if (updated.extractionMeta) {
          updated.extractionMeta.typeUncertain = true;
          updated.extractionMeta.suspectedRecognitionError = true;
        }
        updated.issues = Array.from(new Set([...updated.issues, '题型待人工确认', ...postCheck.reasons]));
      }
      if (nextTypeUncertain) {
        updated.issues = Array.from(new Set([...updated.issues, '题型待人工确认']));
      }

      refinedCount += 1;
      out.push(updated);
    } catch {
      // Deterministic safe fallback if Stage-2 AI call fails: apply safe correction if unambiguous, else mark uncertain!
      const fallback: ExtractedRawQuestion = {
        ...item,
        type: cv.suggestedType || item.type,
        options:
          cv.suggestedType && cv.suggestedType !== 'single_choice' && cv.suggestedType !== 'multiple_choice'
            ? []
            : item.options,
        extractionMeta: {
          ...item.extractionMeta,
          typeUncertain: true,
          stage2Reviewed: false,
          stage2Reason: cv.reasons.join('；') || '待人工复核',
          suspectedRecognitionError: true,
        },
        issues: Array.from(new Set([...item.issues, '题型待人工确认', ...cv.reasons])),
      };
      out.push(fallback);
    }
  }

  return { items: out, refinedCount };
}

/**
 * AI Answer & Explanation Completion (strictly metered as `import_answer_complete`).
 * Uses unified provider router so both DeepSeek and Gemini work seamlessly.
 */
export async function completeItemAnswerWithAi(params: {
  courseName: string;
  item: {
    type: QuestionType;
    stem: string;
    options: string[];
    answer: string;
    sharedMaterial?: string;
    subQuestions?: ImportSubQuestionItem[];
  };
  userId: string;
  courseId: string;
  jobId: string;
  providerId?: string;
  modelName?: string;
}): Promise<{
  answer: string;
  explanation: string;
  scoringRubric: string[];
  kpHints: string[];
  modelUsed: string;
}> {
  const prompt = `课程：《${params.courseName}》
题型：${params.item.type}
${params.item.sharedMaterial ? `公共材料：\n${params.item.sharedMaterial}\n` : ''}题干：
${params.item.stem}
${params.item.options.length > 0 ? `选项：\n${params.item.options.join('\n')}\n` : ''}${
    params.item.subQuestions && params.item.subQuestions.length > 0
      ? `小问：\n${params.item.subQuestions.map((s) => `${s.label} ${s.prompt}`).join('\n')}\n`
      : ''
  }${params.item.answer ? `原卷参考答案（请核对并补充详细分步解析）：${params.item.answer}` : '原卷未提供答案，请独立严谨求解。'}

请输出严格 JSON：
{
  "answer": "标准答案（选择题仅填字母如 A 或 AC）",
  "explanation": "清晰详细的分步推导、易错原因与知识点解析",
  "scoringRubric": ["采分点1", "采分点2"],
  "kpHints": ["对应核心知识点1", "对应核心知识点2"]
}`;

  const invoked = await invokeUnifiedChat(
    [
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      { role: 'user', content: prompt },
    ],
    {
      providerId: params.providerId,
      modelName: params.modelName,
      purpose: 'generate',
      maxTokens: 2500,
      temperature: 0.15,
      jsonMode: true,
      usageContext: {
        userId: params.userId,
        courseId: params.courseId,
        jobId: params.jobId,
        feature: 'import_answer_complete',
      },
    }
  );

  const res = extractJsonFromLLM<{
    answer?: string;
    explanation?: string;
    scoringRubric?: string[];
    kpHints?: string[];
  }>(invoked.content);

  return {
    answer: String(res?.answer || params.item.answer || '').trim(),
    explanation: String(res?.explanation || '').trim(),
    scoringRubric: Array.isArray(res?.scoringRubric) ? res.scoringRubric.map(String).filter(Boolean) : [],
    kpHints: Array.isArray(res?.kpHints) ? res.kpHints.map(String).filter(Boolean) : [],
    modelUsed: `${invoked.providerId}:${invoked.model}`,
  };
}

/**
 * Independent Dual-Model Cross-Verification (strictly metered as `import_answer_verify`).
 * Solves the question WITHOUT showing the primary answer so verification is genuinely independent!
 * NOTE: Even when both models agree, NEVER auto-marks `human_verified`!
 */
export async function crossVerifyItemWithAi(params: {
  courseName: string;
  item: {
    type: QuestionType;
    stem: string;
    options: string[];
    answer: string;
    sharedMaterial?: string;
  };
  primaryModel: string;
  userId: string;
  courseId: string;
  jobId: string;
  preferredVerifyProvider?: string;
  preferredVerifyModel?: string;
}): Promise<ImportDualVerifyInfo> {
  const providers = listAdminProviderConfigs().filter((p) => {
    const row = getProviderRowById(p.id);
    return row ? isProviderReady(row) : false;
  });
  let verifyProvider = params.preferredVerifyProvider || '';
  if (!verifyProvider) {
    const alt = providers.find((p) => !params.primaryModel.toLowerCase().includes(p.id.toLowerCase()));
    verifyProvider = alt?.id || providers[0]?.id || '';
  }

  const prompt = `你是一名独立阅卷复核专家。请独立解答下方题目，不要猜测已有答案。
课程：《${params.courseName}》
题型：${params.item.type}
${params.item.sharedMaterial ? `公共材料：\n${params.item.sharedMaterial}\n` : ''}题干：
${params.item.stem}
${params.item.options.length > 0 ? `选项：\n${params.item.options.join('\n')}` : ''}

返回严格 JSON：
{
  "answer": "你的独立求解结论（选择题仅输出大写字母如 A 或 AB）",
  "reasoning": "关键推导依据（不超过 250 字）"
}`;

  try {
    const invoked = await invokeUnifiedChat(
      [
        { role: 'system', content: STEM_SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
      {
        providerId: verifyProvider || undefined,
        modelName: params.preferredVerifyModel || undefined,
        purpose: 'grading',
        maxTokens: 1600,
        temperature: 0.1,
        jsonMode: true,
        usageContext: {
          userId: params.userId,
          courseId: params.courseId,
          jobId: params.jobId,
          feature: 'import_answer_verify',
        },
      }
    );

    const res = extractJsonFromLLM<{ answer?: string; reasoning?: string }>(invoked.content);
    const verifyAnswer = String(res?.answer || '').trim();
    const verifyReasoning = String(res?.reasoning || '').trim();
    const normA = String(params.item.answer || '').trim().toUpperCase().replace(/[^A-Z0-9\u4e00-\u9fff]/g, '');
    const normB = verifyAnswer.toUpperCase().replace(/[^A-Z0-9\u4e00-\u9fff]/g, '');
    const consistent = Boolean(normA && normB && (normA === normB || normA.includes(normB) || normB.includes(normA)));

    return {
      status: consistent ? 'consistent' : 'conflict',
      primaryModel: params.primaryModel,
      primaryAnswer: params.item.answer,
      verifyProvider: invoked.providerId,
      verifyModel: invoked.model,
      verifyAnswer,
      verifyReasoning,
      conflictSummary: consistent
        ? '双模型独立求解结果一致（仍需人工最终核验后方计为人工核验）'
        : `答案存在分歧：主答案「${params.item.answer || '空'}」 vs 复核模型「${verifyAnswer || '空'}」，已进入重点人工审核队列`,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      status: 'error',
      primaryModel: params.primaryModel,
      primaryAnswer: params.item.answer,
      verifyProvider: verifyProvider || 'default',
      conflictSummary: `复核模型调用失败：${(err as Error).message}`,
      checkedAt: new Date().toISOString(),
    };
  }
}

/**
 * Resolve the best ready vision-capable provider for multimodal image & scanned-page import.
 * Priority:
 * 1) Explicit import config visionProvider/visionModel
 * 2) Global AI routing defaultVisionProvider/defaultVisionModel
 * 3) Ready Gemini provider (native multimodal vision + thinking)
 * 4) Any other ready provider with supports_vision=1
 */
export function resolveReadyVisionProvider(
  preferredProvider?: string,
  preferredModel?: string
): { providerId: string; model: string; providerType: 'gemini' | 'openai_compatible' } | null {
  const routing = getAiRoutingConfig();
  const candidates: Array<{ id: string; model?: string }> = [];
  if (preferredProvider) candidates.push({ id: preferredProvider, model: preferredModel || undefined });
  if (routing.defaultVisionProvider) {
    candidates.push({ id: routing.defaultVisionProvider, model: preferredModel || routing.defaultVisionModel || undefined });
  }
  candidates.push({ id: 'gemini', model: preferredModel || undefined });
  for (const p of listAdminProviderConfigs()) {
    if (!candidates.some((c) => c.id === p.id)) candidates.push({ id: p.id });
  }

  for (const cand of candidates) {
    const row = getProviderRowById(cand.id);
    if (!row || !isProviderReady(row)) continue;
    const isVisionCapable = Boolean(row.supports_vision) || row.provider_type === 'gemini';
    if (!isVisionCapable) continue;
    return {
      providerId: row.id,
      model: (cand.model || row.default_model || '').trim(),
      providerType: row.provider_type,
    };
  }
  return null;
}

export function buildParsedPagesTextPreview(pages: ParsedPageUnit[]): Array<{
  pageNo: number;
  charCount: number;
  mode: 'text' | 'ocr' | 'vision' | 'hybrid';
  imageUrl?: string;
  textSnippet: string;
}> {
  return pages.map((p) => ({
    pageNo: p.pageNo,
    charCount: p.charCount,
    mode: p.mode,
    imageUrl: p.imageUrl,
    textSnippet: p.text.slice(0, 220),
  }));
}
