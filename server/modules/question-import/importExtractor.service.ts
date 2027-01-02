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
  kpHints: string[];
  aiModel: string;
  issues: string[];
  extractionMeta?: ImportExtractionMeta;
}

export interface ContinuityReport {
  expectedMaxNumber: number;
  extractedNumericCount: number;
  missingNumbers: string[];
}

/**
 * Checks question-number continuity (e.g. 1..100) and reports any missing sequence numbers
 * so large exam imports NEVER silently drop questions!
 */
export function checkQuestionNumberContinuity(items: Array<{ rawNumber: string; sectionTitle?: string }>): ContinuityReport {
  const bySection = new Map<string, number[]>();
  let globalMax = 0;
  let numericCount = 0;

  for (const it of items) {
    const m = String(it.rawNumber || '').trim().match(/^(\d{1,3})$/);
    if (!m) continue;
    const num = Number(m[1]);
    if (num <= 0 || num > 300) continue;
    numericCount += 1;
    if (num > globalMax) globalMax = num;
    const secKey = (it.sectionTitle || '__all__').trim();
    const list = bySection.get(secKey) || [];
    list.push(num);
    bySection.set(secKey, list);
  }

  const missing: string[] = [];
  for (const [sec, nums] of bySection.entries()) {
    if (nums.length < 3) continue;
    const set = new Set(nums);
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    if (max - min > 180) continue;
    for (let k = Math.max(1, min); k <= max; k++) {
      if (!set.has(k)) {
        missing.push(sec === '__all__' ? String(k) : `${sec}#${k}`);
        if (missing.length >= 40) break;
      }
    }
  }

  return {
    expectedMaxNumber: globalMax,
    extractedNumericCount: numericCount,
    missingNumbers: missing,
  };
}

function detectSectionTypeFromHeader(header: string): QuestionType | null {
  if (/多选|不定项/.test(header)) return 'multiple_choice';
  if (/单选|选择/.test(header)) return 'single_choice';
  if (/判断|是非/.test(header)) return 'true_false';
  if (/程序填空|代码填空/.test(header)) return 'code_fill';
  if (/程序阅读|读程序|写结果/.test(header)) return 'code_reading';
  if (/填空/.test(header)) return 'fill_blank';
  if (/材料分析|案例分析/.test(header)) return 'material_analysis';
  if (/建模|UML|画图/i.test(header)) return 'modeling';
  if (/计算|综合应用/.test(header)) return 'calculation';
  if (/证明/.test(header)) return 'proof';
  if (/编程|算法/.test(header)) return 'programming';
  if (/简答|问答|名词解释/.test(header)) return 'short_answer';
  if (/论述|分析/.test(header)) return 'analysis';
  return null;
}

function extractOptionsFromBlock(body: string): { stem: string; options: string[] } {
  // Handle both multi-line options and side-by-side multi-column options (A. xxx   B. yyy)
  const lines = body.split('\n');
  const stemLines: string[] = [];
  const options: string[] = [];
  let inOptions = false;
  let inCodeFence = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inCodeFence = !inCodeFence;
      if (inOptions && options.length > 0) options[options.length - 1] += `\n${rawLine}`;
      else stemLines.push(rawLine);
      continue;
    }
    if (inCodeFence) {
      if (inOptions && options.length > 0) options[options.length - 1] += `\n${rawLine}`;
      else stemLines.push(rawLine);
      continue;
    }

    // Check if line starts with option marker A./B./C./D./E./F.
    if (/^[A-F]\s*[.、:：\)]\s+\S/.test(trimmed)) {
      inOptions = true;
      // Split side-by-side columns like "A. TCP   B. UDP   C. IP   D. ARP"
      const parts = trimmed.split(/(?=(?:^|\s{2,})[A-F]\s*[.、:：\)]\s+)/).map((p) => p.trim()).filter(Boolean);
      for (const p of parts) {
        if (/^[A-F]\s*[.、:：\)]/.test(p)) {
          options.push(p.replace(/^([A-F])\s*[.、:：\)]\s*/, '$1. '));
        } else if (options.length > 0) {
          options[options.length - 1] += ` ${p}`;
        }
      }
      continue;
    }

    if (inOptions && options.length > 0) {
      options[options.length - 1] += `\n${rawLine}`;
    } else {
      stemLines.push(rawLine);
    }
  }

  return {
    stem: stemLines.join('\n').trim(),
    options: options.map((o) => o.trim()).filter(Boolean),
  };
}

function extractSubQuestions(body: string): ImportSubQuestionItem[] {
  const subs: ImportSubQuestionItem[] = [];
  const matches = Array.from(body.matchAll(/(?:^|\n)\s*(?:[（(](\d+)[)）]|第\s*(\d+)\s*问)\s*[：:.\s]*([^\n]+(?:\n(?!\s*(?:[（(]\d+[)）]|第\s*\d+\s*问))[^\n]+)*)/g));
  if (matches.length < 2) return [];
  for (const m of matches) {
    const label = `(${m[1] || m[2]})`;
    const prompt = String(m[3] || '').trim();
    const scoreM = prompt.match(/[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[)）]/);
    subs.push({
      label,
      prompt,
      score: scoreM ? Number(scoreM[1]) : undefined,
    });
  }
  return subs;
}

/**
 * Deterministic, zero-token, unlimited-count exam paper segmenter!
 * Handles 100+ questions cleanly, preserves STL C++ code blocks & LaTeX formulas,
 * splits end-of-paper answer keys, pairs separate answer sheets, and tracks page numbers!
 */
export function segmentExamTextDeterministically(params: {
  rawText: string;
  separateAnswerText?: string;
  defaultSourcePage?: number | null;
}): ExtractedRawQuestion[] {
  const full = cleanText(params.rawText || '');
  if (!full) return [];

  // Split off trailing concentrated answer section ("参考答案" / "答案与解析") if present in the same document
  let bodyText = full;
  let embeddedAnswerText = '';
  const tailAnsMatch = full.match(/\n\s*(?:#{1,3}\s*)?(?:参考答案|标准答案|试卷答案|答案与解析|答案汇总)\s*\n([\s\S]+)$/);
  if (tailAnsMatch && tailAnsMatch.index && tailAnsMatch.index > full.length * 0.35) {
    bodyText = full.slice(0, tailAnsMatch.index).trim();
    embeddedAnswerText = tailAnsMatch[1].trim();
  }

  const answerKeyMap = new Map<string, { answer: string; explanation: string }>();
  for (const [k, v] of parseAnswerKeyMap(embeddedAnswerText).entries()) answerKeyMap.set(k, v);
  for (const [k, v] of parseAnswerKeyMap(params.separateAnswerText || '').entries()) answerKeyMap.set(k, v);

  const lines = bodyText.split('\n');
  let currentPage: number | null = params.defaultSourcePage ?? 1;
  let currentSection = '';
  let sectionType: QuestionType | null = null;
  let sectionPerScore: number | null = null;
  let pendingSharedMaterial = '';

  interface RawBlock {
    rawNumber: string;
    sectionTitle: string;
    sectionType: QuestionType | null;
    sectionPerScore: number | null;
    sharedMaterial: string;
    sourcePage: number | null;
    lines: string[];
  }

  const blocks: RawBlock[] = [];
  let activeBlock: RawBlock | null = null;
  let inCodeFence = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Track `<!-- PAGE N -->` markers emitted by multi-page PDF/PPTX parser
    const pageM = trimmed.match(/^<!--\s*PAGE\s+(\d+)\s*-->$/i);
    if (pageM) {
      currentPage = Number(pageM[1]);
      continue;
    }
    if (/^<!--\s*FILE:/i.test(trimmed)) continue;

    if (trimmed.startsWith('```')) {
      inCodeFence = !inCodeFence;
      if (activeBlock) activeBlock.lines.push(line);
      continue;
    }
    if (inCodeFence) {
      if (activeBlock) activeBlock.lines.push(line);
      continue;
    }

    // Section heading: "一、单选题（每题2分，共40分）"
    const secM = trimmed.match(/^(?:#{1,3}\s*)?([一二三四五六七八九十]+)\s*[、.．]\s*([^\n]{2,60})$/);
    if (secM && /(题|选|判断|填空|计算|简答|分析|建模|编程|阅读|材料|证明)/.test(secM[2])) {
      currentSection = `${secM[1]}、${secM[2].replace(/[（(].*?[)）]/g, '').trim()}`;
      sectionType = detectSectionTypeFromHeader(secM[2]);
      const perM = secM[2].match(/每[题空]\s*(\d+(?:\.\d+)?)\s*分/);
      sectionPerScore = perM ? Number(perM[1]) : null;
      pendingSharedMaterial = '';
      continue;
    }

    // Shared material intro: "【材料】..." or "阅读下列材料..."
    if (/^(?:【?材料\s*\d*】?|阅读下[列面]材料|公共材料)[:：\s]/.test(trimmed)) {
      pendingSharedMaterial = trimmed.replace(/^(?:【?材料\s*\d*】?|公共材料)[:：\s]*/, '').trim();
      if (activeBlock && activeBlock.sectionType === 'material_analysis' && !activeBlock.sharedMaterial) {
        activeBlock.sharedMaterial = pendingSharedMaterial;
      }
      continue;
    }

    // New numbered question start: "1. ..." / "12、..." / "第3题 ..."
    const qStartM = trimmed.match(/^(?:第\s*)?(\d{1,3})(?:\s*题)?\s*[.、．]\s+(.+)$/);
    if (qStartM) {
      // Avoid breaking inside an answer/explanation numbered sub-step like "1. 第一步..."
      const prevJoined = activeBlock ? activeBlock.lines.join('\n') : '';
      const insideExplanation = /(?:【?解析】?|【?参考答案】?|答案[:：])/.test(prevJoined) && Number(qStartM[1]) <= 6 && Number(activeBlock?.rawNumber || 0) > Number(qStartM[1]);
      if (!insideExplanation) {
        if (activeBlock) blocks.push(activeBlock);
        activeBlock = {
          rawNumber: qStartM[1],
          sectionTitle: currentSection,
          sectionType,
          sectionPerScore,
          sharedMaterial: pendingSharedMaterial,
          sourcePage: currentPage,
          lines: [qStartM[2]],
        };
        continue;
      }
    }

    if (activeBlock) {
      activeBlock.lines.push(line);
    } else if (pendingSharedMaterial && trimmed) {
      pendingSharedMaterial += `\n${trimmed}`;
    }
  }
  if (activeBlock) blocks.push(activeBlock);

  // Fallback: single pasted question with no leading number
  if (blocks.length === 0 && bodyText.length >= 8) {
    blocks.push({
      rawNumber: '1',
      sectionTitle: currentSection,
      sectionType,
      sectionPerScore,
      sharedMaterial: pendingSharedMaterial,
      sourcePage: currentPage,
      lines: bodyText.split('\n'),
    });
  }

  const results: ExtractedRawQuestion[] = [];

  for (const blk of blocks) {
    const rawBody = blk.lines.join('\n').trim();
    if (!rawBody) continue;

    // Extract inline explanation & inline answer cleanly without mutating the stem
    let working = rawBody;
    let explanation = '';
    let inlineAnswer = '';

    const expM = working.match(/(?:\n|^)\s*(?:【?解析】?|【?答案解析】?|详解|解析)[:：\s]+([\s\S]+)$/);
    if (expM && expM.index !== undefined) {
      explanation = expM[1].trim();
      working = working.slice(0, expM.index).trim();
    }

    const ansM = working.match(/(?:\n|^)\s*(?:【?(?:参考|标准)?答案】?)[:：\s]+([\s\S]+)$/);
    if (ansM && ansM.index !== undefined) {
      inlineAnswer = ansM[1].trim();
      working = working.slice(0, ansM.index).trim();
    }

    // Score tag e.g. "(15分)" / "（2分）"
    const scoreM = working.match(/[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[)）]/);
    const paperScore = scoreM ? Number(scoreM[1]) : blk.sectionPerScore;

    const { stem, options } = extractOptionsFromBlock(working);
    const subQuestions = extractSubQuestions(stem);

    // Pair with separate/trailing answer key if inline answer is absent
    const keyed = answerKeyMap.get(blk.rawNumber);
    const finalAnswer = inlineAnswer || keyed?.answer || '';
    const finalExplanation = explanation || keyed?.explanation || '';
    const answerSource: ImportAnswerSource = finalAnswer ? 'original_paper' : 'missing';

    // Determine exact QuestionType (separate original paper section label from actual answering type!)
    const paperSectionLabel = blk.sectionTitle || '';
    const blankMarkers = extractNumberedBlankMarkers(stem);
    const isTableFillCue = TABLE_REFERENCE_RE.test(stem) && blankMarkers.length >= 2;
    let qType: QuestionType = blk.sectionType || 'short_answer';
    if (isTableFillCue && (qType === 'calculation' || qType === 'analysis' || qType === 'short_answer')) {
      // Table fill-in-the-blank placed inside a "综合题/计算题" section on the original exam
      // MUST keep paperSectionLabel for paper structure while using fill_blank as actual answering type!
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
    }

    const flatCheck = detectFlattenedTableAnomaly({
      stem,
      type: qType,
      subQuestions,
      structuredTables: [],
      mediaItems: [],
    });

    const issues: string[] = [];
    if (!finalAnswer) issues.push('缺少标准答案');
    if ((qType === 'single_choice' || qType === 'multiple_choice') && options.length < 2) {
      issues.push('选择题选项不完整');
    }
    if (flatCheck.isFlattened) {
      issues.push(...flatCheck.reasons);
    }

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
      sourcePage: blk.sourcePage,
      kpHints: [],
      aiModel: 'local_deterministic',
      issues,
      extractionMeta: flatCheck.isFlattened
        ? {
            engine: 'local_deterministic',
            hasComplexTable: true,
            tableFlattenedSuspected: true,
            suspectedRecognitionError: true,
            qualityFlags: flatCheck.reasons,
          }
        : undefined,
    });
  }

  return results;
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

function chooseVisionThinkingMode(params: {
  ocrAuxText?: string;
  stage?: 1 | 2;
}): ProviderThinkingOptions {
  if (params.stage === 2) {
    return { mode: 'high', budgetTokens: 4096 };
  }
  const aux = String(params.ocrAuxText || '');
  const isComplex =
    aux.length > 260 ||
    /\\(?:frac|sum|int|sqrt|vec|le|ge)|∑|∫|√|≤|≥|```|#include|std::|def\s+|UML|拓扑|电路|子网|第\s*[2-9]\s*题|（[2-4]）|\([2-4]\)/i.test(
      aux
    );
  return isComplex ? { mode: 'high', budgetTokens: 3072 } : { mode: 'medium', budgetTokens: 2048 };
}

export interface AiExtractionBatchResult {
  items: ExtractedRawQuestion[];
  providerId: string;
  modelUsed: string;
  thinkingMode: ProviderThinkingOptions['mode'];
  durationMs: number;
  usage: RecordedUsageSummary | null;
}

/**
 * Stage-1 Multimodal Vision & Structured AI extraction via the unified provider router
 * (`invokeUnifiedChat` -> native Gemini `generateContent` + `inlineData` + `thinkingConfig`,
 * or OpenAI-compatible vision/text adapter).
 *
 * Performs semantic lecture-screenshot cleaning, multi-question & multi-column splitting,
 * candidate-answer evidence separation, normalized bounding-box localization, and type confidence scoring.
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
  signal?: AbortSignal;
}): Promise<AiExtractionBatchResult> {
  const useVision = Boolean(params.imageBase64);
  const feature = useVision ? 'import_vision_ocr' : 'import_structure_extract';
  const thinking = params.thinking || (useVision ? chooseVisionThinkingMode({ ocrAuxText: params.chunkText, stage: 1 }) : undefined);

  const systemPrompt = `${STEM_SYSTEM_PROMPT}
你是一名顶尖的大学期末智能录题与网课截图语义清洗专家。必须严格遵守以下规则：
1. 【完整拆题】完整识别图片/文本中的【全部】题目（支持上下排列、左右双栏、混合题型），绝不遗漏任何一题；同一大题下的 (1)(2)(3) 小问必须归属到该题的 subQuestions，严禁拆成无关独立题。
2. 【网课截图语义清洗】若输入是网课/PPT/老师讲题截图，先理解版面语义，严格区分：
   - 原始题干与原始选项：正式 stem / options 中必须清除无关的教学批注（对勾 ✓/√、叉号 ×、手绘圈选、下划线、荧光高亮、指向箭头）以及 PPT 页眉页脚、视频进度条、播放器按钮、时间戳、弹幕、水印。
   - 候选答案证据（candidateAnswerEvidence）：若老师在选项 B 旁打了对勾或手写了答案，options 中只保留纯选项文字（如 "B. 流量控制"），将老师对勾/手写线索记录到 candidateAnswerEvidence，并设置 answerFromTeacherAnnotation=true（严禁把教师手写批注直接伪装成原卷印刷标准答案！只有印刷明确标明「答案：B」时才设 answerFromOfficialPrint=true）。
   - 教师讲解文字：可整理进 explanation 或 cleaningNotes，不得混入题干。
   - 科学符号保护：绝对保留数学公式中的负号、根号、向量箭头、不等号、逻辑符号、代码缩进、以及电路图/UML/拓扑图中的有效标注，严禁粗暴删符号！
3. 【精准题型识别】依据题干指令、选项结构和作答要求，准确归类为 13 种题型之一：
   single_choice / multiple_choice / true_false / fill_blank / short_answer / analysis / calculation / programming / modeling / material_analysis / code_reading / code_fill / proof。
   - 含 A/B/C/D 选项的选择题绝不能误标为 short_answer；
   - 无选项的简答/计算/证明题绝不能默认标为 single_choice；
   - 代码块中的变量/语句绝不能拆成选项；
   - 若确实难以判断，将 typeUncertain 设为 true 并降低 typeConfidence。
4. 【区域定位、多图与复杂表格】针对图片/PDF 渲染页输入：
   - 为每道题输出 0..1000 归一化坐标 sourceBbox=[x,y,width,height]。
   - 若题目包含一个或多个图表（拓扑图/电路图/UML/函数图/复杂表格/选项图/公共材料图/答案图，支持跨页），输出 visualRegions 数组，每项包含 role（stem/option/sub_question/shared_material/explanation/reference_answer）、bbox=[x,y,width,height]、caption、pageNumber、optionKey（选项图必填 A/B/C/D）、isTable（是否为表格裁剪）。严禁把参考答案或解析区域标成 stem！
   - 若题目包含合并单元格（rowSpan/colSpan）或表格填空（如 OSI/RM 与 TCP/IP 对照表、状态转换表），必须优先输出 structuredTables（严格还原表头、每行单元格、rowSpan、colSpan 和填空编号 blankId/blankLabel），并同时给出该表格在原页上的 visualRegions（isTable=true）以便必要时高清裁剪保底。
   - 若已输出 structuredTables 或表格原图裁剪，stem 中仅保留简洁引导题干（如「根据 OSI/RM 和 TCP/IP，填写下面的表格。」），严禁再把被压平的表格零散文字重复堆进 stem！
   - 独立区分原卷大题类别（paperSectionLabel，如「五、综合题」）与实际作答类型（type，如表格填空应填 fill_blank）。
   - 若图形上覆盖了无法可靠去除的教师手写批注，设 figureHasUnremovableAnnotations=true。`;

  const auxOcrSection = useVision
    ? params.chunkText.trim()
      ? `\n辅助参考 OCR（可能存在错字、批注干扰或表格被压平，请以图片实际视觉版面与表格边框为准）：\n${params.chunkText.slice(0, 2200)}`
      : '\n（无辅助 OCR，请完全依据图片视觉内容精准提取）'
    : `\n待提取内容：\n${params.chunkText.slice(0, 7500)}`;

  const userPrompt = `课程：《${params.courseName}》（第 ${params.pageNo || 1} 页）
请输出严格 JSON（不得包含额外说明）：
{
  "ignoredUiElements": ["PPT页眉/视频进度条/弹幕等已过滤界面元素"],
  "questions": [
    {
      "rawNumber": "原始题号（无则按顺序 1, 2...）",
      "sectionTitle": "大题分组名称（如 五、综合题）",
      "paperSectionLabel": "原卷大题原始标题（与实际作答 type 独立保存）",
      "type": "single_choice|multiple_choice|true_false|fill_blank|short_answer|analysis|calculation|programming|modeling|material_analysis|code_reading|code_fill|proof",
      "typeConfidence": 0.95,
      "typeUncertain": false,
      "confidence": 0.94,
      "stem": "清洗后的干净题干（若有 structuredTables 或表格原图，不要把压平的表格文字重复拼进 stem）",
      "options": ["A. 干净选项文本", "B. 干净选项文本"],
      "answer": "原卷印刷标准答案（若仅为教师手写/打勾猜测可留空或填候选值并设 answerFromTeacherAnnotation=true）",
      "answerFromOfficialPrint": false,
      "answerFromTeacherAnnotation": false,
      "candidateAnswerEvidence": "例如：选项B旁有教师红色对勾，疑似答案为B（无则空串）",
      "explanation": "原卷解析或整理后的教师讲解要点（无则空串）",
      "removedAnnotations": ["选项B旁的红色对勾", "题干下划线"],
      "cleaningNotes": "清洗说明（可选）",
      "sharedMaterial": "公共材料（如有）",
      "subQuestions": [{"label": "(1)", "prompt": "小问内容", "score": 10, "answer": ""}],
      "structuredTables": [
        {
          "id": "tbl_1",
          "title": "表格标题（可选）",
          "headers": [{"cells": [{"content": "列1", "isHeader": true}, {"content": "列2", "colSpan": 2, "isHeader": true}]}],
          "rows": [{"cells": [{"content": "应用层"}, {"content": "应用层", "rowSpan": 3}, {"content": "FTP、HTTP", "rowSpan": 3}]}, {"cells": [{"content": "（1）", "blankId": "1", "blankLabel": "（1）"}]}],
          "blanks": [{"id": "1", "label": "（1）", "answer": "会话层"}]
        }
      ],
      "paperScore": 2,
      "difficulty": "easy|medium|hard",
      "kpHints": ["考点关键词"],
      "sourceBbox": [40, 120, 920, 380],
      "needsDiagram": false,
      "figureBbox": null,
      "visualRegions": [
        {"role": "stem", "bbox": [60, 220, 880, 420], "caption": "原卷表格/图示", "pageNumber": 1, "isTable": true}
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
    maxTokens: 6000,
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

  const parsed = extractJsonFromLLM<{
    ignoredUiElements?: string[];
    questions?: Array<Record<string, unknown>>;
  }>(invoked.content);

  const arr = Array.isArray(parsed?.questions) ? parsed.questions : [];
  const ignoredUi = Array.isArray(parsed?.ignoredUiElements) ? parsed.ignoredUiElements.map(String).filter(Boolean) : [];
  const engineLabel = invoked.providerId === 'gemini' ? 'gemini_vision' : useVision ? 'openai_vision' : 'ai_structure';

  const items: ExtractedRawQuestion[] = [];
  for (let i = 0; i < arr.length; i++) {
    const q = arr[i];
    const stem = String(q.stem || '').trim();
    if (!stem) continue;

    const rawAns = String(q.answer || '').trim();
    const fromTeacherAnn = Boolean(q.answerFromTeacherAnnotation);
    const fromOfficialPrint = Boolean(q.answerFromOfficialPrint) && !fromTeacherAnn;
    const candidateEvidence = String(q.candidateAnswerEvidence || '').trim();
    const opts = Array.isArray(q.options) ? q.options.map((o) => String(o || '').trim()).filter(Boolean) : [];

    // Do NOT silently default unknown types to single_choice!
    const rawTypeStr = String(q.type || '').trim();
    const qType: QuestionType = rawTypeStr
      ? normalizeQuestionTypeFromText(rawTypeStr)
      : looksLikeValidChoiceOptions(opts)
        ? 'single_choice'
        : 'short_answer';

    const subs = Array.isArray(q.subQuestions)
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

    // CRITICAL SAFETY RULE: Teacher handwritten annotation / checkmark is NEVER treated as official original_paper answer!
    let finalAnswer = rawAns;
    let answerSource: ImportAnswerSource = 'missing';
    let originalAnswer = '';
    if (fromOfficialPrint && rawAns) {
      answerSource = 'original_paper';
      originalAnswer = rawAns;
    } else if (fromTeacherAnn || (candidateEvidence && !fromOfficialPrint)) {
      // Keep teacher's handwritten/ticked guess as ai_completed candidate requiring human review (never original_paper)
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
      candidateAnswerEvidence: candidateEvidence || undefined,
      removedAnnotations: removedAnnotations.length > 0 ? Array.from(new Set(removedAnnotations)) : undefined,
      cleaningNotes: String(q.cleaningNotes || '').trim() || undefined,
      suspectedRecognitionError: confidence < 0.72 || typeConfidence < 0.72 || flatCheck.isFlattened,
      qualityFlags: flatCheck.reasons.length > 0 ? flatCheck.reasons : undefined,
    };

    const issues: string[] = [];
    if (!finalAnswer) issues.push('缺少标准答案');
    if (fromTeacherAnn || candidateEvidence) {
      issues.push('含教师手写/勾画候选答案线索（需人工确认为标准答案）');
    }
    if (typeUncertain) issues.push('题型待人工确认');
    if (figureHasUnremovableAnnotations) issues.push('配图含难以清除的教师批注，需人工核对');
    if (flatCheck.isFlattened) issues.push(...flatCheck.reasons);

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
    thinkingMode: thinking?.mode || 'medium',
    durationMs,
    usage: invoked.usage,
  };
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
