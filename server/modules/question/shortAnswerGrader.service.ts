import type { GradingBasis, RubricPointResult } from '../../../shared/contracts/index.ts';
import { invokeUnifiedChat } from '../../infrastructure/ai/router.ts';
import { extractJsonFromLLM, QUESTION_TYPE_LABELS, STEM_SYSTEM_PROMPT } from '../../services/llm.ts';
import {
  makePendingOutcome,
  validateSubjectiveGradePayload,
  type GradeOutcome,
} from '../../services/grading.ts';
import type { SerializedQuestion } from './question.types.ts';

/**
 * Intelligent Semantic Short-Answer & Fill-Blank Grading Engine.
 *
 * Strictly enforces:
 *  - Tier 1 Local exact normalized match & confirmed domain synonym/abbreviation equivalence
 *    WITH strict negation, polarity, and numeric mismatch guard (NEVER auto-full-score on surface similarity!).
 *  - Tier 2 Lightweight semantic grading (fast model, concise JSON output, rubric-point based,
 *    explicit negation/contradiction detection, no redundant long explanation generation).
 *  - Tier 3 Escalation flag when answer is complex/ambiguous/conflicting.
 */

// Confirmed CS / STEM abbreviation & canonical synonym pairs (bidirectional equivalence)
const CONFIRMED_SYNONYMS: Array<[RegExp, string]> = [
  [/传输控制协议/g, 'tcp'],
  [/用户数据报协议/g, 'udp'],
  [/超文本传输协议/g, 'http'],
  [/域名系统/g, 'dns'],
  [/网络地址转换/g, 'nat'],
  [/地址解析协议/g, 'arp'],
  [/动态主机配置协议/g, 'dhcp'],
  [/载波监听多点接入\/?碰撞检测/g, 'csmacd'],
  [/csma\/cd/gi, 'csmacd'],
  [/先进先出/g, 'fifo'],
  [/后进先出/g, 'lifo'],
  [/最近最少使用/g, 'lru'],
  [/操作系统/g, 'os'],
  [/中央处理器/g, 'cpu'],
  [/随机存取存储器/g, 'ram'],
  [/只读存储器/g, 'rom'],
  [/关系数据库管理系统/g, 'rdbms'],
  [/结构化查询语言/g, 'sql'],
  [/循环冗余校验/g, 'crc'],
  [/开放系统互连/g, 'osi'],
  [/面向对象编程/g, 'oop'],
  [/统一建模语言/g, 'uml'],
];

// Polarity / negation tokens that MUST match between student and reference for any local auto-accept
const NEGATION_RE =
  /(?:不是|不能|不可|不会|没有|无需|不要|禁止|拒绝|否认|错误|不对|并非|无连接|不可靠|非对称|非抢占|非阻塞|异步|无序|无向|单向|静态|被动|不满足|不支持|不存在|不保证|不提供|不具有|不包括|不含|(?<![a-z])(?:not|no|never|cannot|can't|false|without|non|unreliable|connectionless|asynchronous|stateless)(?![a-z]))/gi;

// Opposite concept pairs: if one side contains A and the other contains B, local fast-accept is strictly blocked!
const OPPOSITE_PAIRS: Array<[RegExp, RegExp]> = [
  [/面向连接|建立连接/, /无连接|不建立连接/],
  [/可靠(?:传输|交付|数据)?/, /不可靠|尽最大努力/],
  [/同步/, /异步/],
  [/阻塞/, /非阻塞/],
  [/抢占/, /非抢占|不可抢占/],
  [/对称/, /非对称/],
  [/有向/, /无向/],
  [/有序/, /无序/],
  [/主动/, /被动/],
  [/单工/, /全双工|半双工/],
  [/半双工/, /全双工/],
  [/串联/, /并联/],
  [/上升|增大|增加|提高/, /下降|减小|减少|降低/],
  [/先入先出|fifo/i, /后入先出|lifo/i],
  [/深度优先|dfs/i, /广度优先|bfs/i],
  [/客户端/, /服务端|服务器/],
];

export function normalizeShortText(raw: string): string {
  let s = String(raw || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[，。、；：！？""''（）()【】\[\]《》<>.,;:!?'"`~·—–\-_/\\]/g, '');
  for (const [re, canonical] of CONFIRMED_SYNONYMS) {
    s = s.replace(re, canonical);
  }
  return s;
}

function extractNumbers(raw: string): string[] {
  return (String(raw || '').match(/-?\d+(?:\.\d+)?/g) || []).sort();
}

export function hasPolarityOrNumericConflict(studentText: string, referenceText: string): boolean {
  // 1. Negation count mismatch
  const stuNegs = (studentText.match(NEGATION_RE) || []).length;
  const refNegs = (referenceText.match(NEGATION_RE) || []).length;
  if (stuNegs !== refNegs) return true;

  // 2. Opposite concept pair check
  for (const [reA, reB] of OPPOSITE_PAIRS) {
    const stuA = reA.test(studentText);
    const stuB = reB.test(studentText);
    const refA = reA.test(referenceText);
    const refB = reB.test(referenceText);
    if ((stuA && refB && !refA) || (stuB && refA && !refB)) {
      return true;
    }
  }

  // 3. Key numbers mismatch
  const stuNums = extractNumbers(studentText);
  const refNums = extractNumbers(referenceText);
  if (stuNums.join(',') !== refNums.join(',')) return true;

  return false;
}

/**
 * Tier 1 Local Deterministic Check for Fill-in-the-blank & Short-Answer exact/synonym match.
 * Returns a resolved GradeOutcome ONLY when exact normalized/canonical equivalence holds
 * with ZERO polarity/negation/number conflict. Never guesses on free-form paraphrases!
 */
export function tryLocalTextExactOrMultiBlankGrade(params: {
  question: SerializedQuestion;
  userAnswer: string;
  maxScore: number;
}): GradeOutcome | null {
  const { question, userAnswer, maxScore } = params;
  const safeMax = Number(maxScore) > 0 ? Number(maxScore) : 10;
  const refRaw = String(question.answer || '').trim();
  const stuRaw = String(userAnswer || '').trim();

  if (!refRaw || !stuRaw) return null;

  // Guard: never local-match if polarity/negation/numbers conflict
  if (hasPolarityOrNumericConflict(stuRaw, refRaw)) {
    return null;
  }

  // 1. Exact normalized / confirmed-synonym full match
  const normStu = normalizeShortText(stuRaw);
  const normRef = normalizeShortText(refRaw);
  if (normStu && normRef && normStu === normRef) {
    return {
      gradingStatus: 'graded',
      failureCategory: 'none',
      gradingError: '',
      isCorrect: true,
      earnedScore: safeMax,
      maxScore: safeMax,
      aiFeedbackMarkdown: '**回答完全一致（本地快速核验）**：答案与标准答案在标准化与等价术语校对后完全吻合。',
      rubricBreakdown: [
        {
          point: '标准答案核心匹配',
          earned: safeMax,
          max: safeMax,
          comment: '标准化与同义缩写等价校对完全一致',
        },
      ],
      knowledgeReviewMarkdown: '',
      gradingTier: 'local_exact_text',
      gradingBasis: {
        tier: 'local_exact_text',
        methodLabel: '本地精确/同义速判',
        rationale: '标准化及已确认术语等价完全一致，无否定词或数值冲突',
        usedAi: false,
        usedVision: false,
        canGenerateDetail: true,
      },
    };
  }

  // 2. Multi-blank fill_blank deterministic matching (e.g. "TCP；UDP" or "①... ②...")
  if (question.type === 'fill_blank') {
    const splitBlanks = (s: string) =>
      s
        .split(/(?:\r?\n|[;；|｜]|(?:\(\d+\)|（\d+）|[①②③④⑤⑥]))/)
        .map((p) => p.trim())
        .filter(Boolean);

    const refBlanks = splitBlanks(refRaw);
    const stuBlanks = splitBlanks(stuRaw);

    if (refBlanks.length >= 2 && stuBlanks.length === refBlanks.length) {
      let allMatched = true;
      const breakdown: RubricPointResult[] = [];
      const perBlank = Math.round((safeMax / refBlanks.length) * 2) / 2;

      for (let i = 0; i < refBlanks.length; i++) {
        // Support slash alternatives inside a single blank, e.g. "TCP/传输控制协议"
        const alts = refBlanks[i].split(/[\/／或]/).map((a) => a.trim()).filter(Boolean);
        const matched =
          !hasPolarityOrNumericConflict(stuBlanks[i], refBlanks[i]) &&
          alts.some((alt) => normalizeShortText(stuBlanks[i]) === normalizeShortText(alt));
        const isLast = i === refBlanks.length - 1;
        const blankMax = isLast ? Math.max(0.5, Math.round((safeMax - perBlank * (refBlanks.length - 1)) * 2) / 2) : perBlank;
        if (!matched) {
          allMatched = false;
        }
        breakdown.push({
          point: `第 ${i + 1} 空`,
          earned: matched ? blankMax : 0,
          max: blankMax,
          comment: matched ? '与标准填空一致' : `未精确命中标准填空（需语义核验）`,
        });
      }

      // Only resolve locally when ALL blanks matched deterministically; partial mismatches fall through to semantic AI so valid synonyms aren't wrongly penalized!
      if (allMatched) {
        return {
          gradingStatus: 'graded',
          failureCategory: 'none',
          gradingError: '',
          isCorrect: true,
          earnedScore: safeMax,
          maxScore: safeMax,
          aiFeedbackMarkdown: `**多空填空全部正确（本地速判）**：全部 ${refBlanks.length} 空均与标准答案一致。`,
          rubricBreakdown: breakdown,
          knowledgeReviewMarkdown: '',
          gradingTier: 'local_multi_blank',
          gradingBasis: {
            tier: 'local_multi_blank',
            methodLabel: '多空本地速判',
            rationale: `${refBlanks.length}/${refBlanks.length} 空全部精确/同义命中`,
            usedAi: false,
            usedVision: false,
            canGenerateDetail: true,
          },
        };
      }
    }
  }

  return null;
}

/**
 * Tier 2 Lightweight Semantic Grader.
 * - Uses fast text model with concise JSON output (NO verbose knowledge review).
 * - Semantic equivalence judged by rubric points; strictly penalizes negation reversals,
 *   swapped concepts, and wrong key numbers.
 * - Returns `escalateToDeep: true` when the lightweight model detects complex logic ambiguity.
 */
export async function gradeShortAnswerLightweight(params: {
  question: SerializedQuestion;
  userAnswer: string;
  maxScore: number;
  passThresholdRatio?: number;
  calculationHint?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ outcome: GradeOutcome; escalateToDeep: boolean; provider?: string; model?: string }> {
  const { question, userAnswer, maxScore, signal, timeoutMs, calculationHint } = params;
  const safeMax = Number(maxScore) > 0 ? Number(maxScore) : 10;
  const passThresholdRatio = params.passThresholdRatio ?? 0.6;
  const typeLabel = QUESTION_TYPE_LABELS[question.type] || question.type;

  const rubricBlock =
    question.rubric && question.rubric.length > 0
      ? question.rubric.map((r, i) => `${i + 1}. ${r}`).join('\n')
      : '请依据标准答案拆分 2-4 个核心采分点进行评分。';

  const prompt = `你是高效的大学课程语义阅卷引擎（轻量初评模式）。请严格按采分点进行**语义等价**评分，禁止仅按字面或关键词堆砌给分。

【核心阅卷规则】
1. 语义等价即得分：学生用自己的话正确表达采分点含义，应给予对应分数（如“TCP提供可靠的面向连接传输”与“TCP建立连接后提供可靠数据传输”语义一致）。
2. 严格识别逻辑反转与事实错误：出现**否定词反转**（如把“面向连接”写成“无连接”、“可靠”写成“不可靠”、“不”字颠倒）、**关键数字错误**或**核心概念颠倒**，即使包含大量相同关键词也必须扣分甚至判 0 分！
3. 各采分点 earned 之和必须严格等于 earnedScore，且 0 <= earnedScore <= ${safeMax}。
4. 轻量初评只需输出简洁点评与采分点依据（不要写长篇教材复习，详细讲解由学生按需触发）。
5. 若题目存在复杂推理争议、模糊边界或需深度推导才能裁定，请把 "needsDeepReview" 设为 true。
${calculationHint ? `\n【本地预检提示】\n${calculationHint}\n` : ''}
【题型】${typeLabel}（满分 ${safeMax} 分）
【题干】${question.stem}
【标准答案】${question.answer || '（无）'}
【评分细则】
${rubricBlock}
【学生作答】
${userAnswer}

请严格返回 JSON：
{
  "earnedScore": 0,
  "isCorrect": false,
  "needsDeepReview": false,
  "rubricBreakdown": [
    { "point": "采分点", "earned": 2, "max": 2, "comment": "简短判定依据" }
  ],
  "feedbackMarkdown": "1-3 句简明得分与扣分依据"
}`;

  const startedAt = Date.now();
  const resp = await invokeUnifiedChat(
    [
      { role: 'system', content: STEM_SYSTEM_PROMPT },
      { role: 'user', content: prompt },
    ],
    {
      purpose: 'grading',
      jsonMode: true,
      temperature: 0.05,
      maxTokens: 1024,
      thinking: { mode: 'off' },
      signal,
      timeoutMs,
      usageContext: {
        feature: 'subjective_grade',
        courseId: question.courseId,
        questionId: question.id,
      },
    }
  );

  let parsed: Record<string, unknown>;
  try {
    parsed = extractJsonFromLLM<Record<string, unknown>>(resp.content);
  } catch (err) {
    const pending = makePendingOutcome({
      maxScore: safeMax,
      category: 'model_invalid_output',
      error: `轻量语义评分返回格式异常：${(err as Error)?.message || 'JSON 解析失败'}`,
      fallbackReview: '',
    });
    return {
      outcome: {
        ...pending,
        gradingTier: 'light_semantic',
        gradingDurationMs: Date.now() - startedAt,
      },
      escalateToDeep: true,
      provider: resp.providerId,
      model: resp.model,
    };
  }

  const escalateToDeep = parsed.needsDeepReview === true;
  const validated = validateSubjectiveGradePayload({
    raw: parsed,
    maxScore: safeMax,
    passThresholdRatio,
    fallbackReview: '',
    hasPhoto: false,
  });

  const basis: GradingBasis = {
    tier: 'light_semantic',
    methodLabel: '轻量语义评分',
    rationale: `按采分点语义核对（模型：${resp.model}）`,
    usedAi: true,
    usedVision: false,
    provider: resp.providerId,
    model: resp.model,
    canGenerateDetail: true,
  };

  return {
    outcome: {
      ...validated,
      knowledgeReviewMarkdown: validated.knowledgeReviewMarkdown || '',
      gradingTier: 'light_semantic',
      gradingDurationMs: Date.now() - startedAt,
      gradingBasis: basis,
      canGenerateDetail: true,
    },
    escalateToDeep,
    provider: resp.providerId,
    model: resp.model,
  };
}
