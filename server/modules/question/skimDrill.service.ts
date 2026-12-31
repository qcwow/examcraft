import crypto from 'node:crypto';
import type {
  AuthUser,
  SkimFilterMode,
  SkimHintLevel,
  SkimHintPayload,
  SkimQuestionRecord,
  SkimStateResponse,
} from '../../../shared/contracts/index.ts';
import { getAISettings, nowIso } from '../../db.ts';
import { assertCourseAccess } from '../../services/coursePermissions.ts';
import { detectCourseProfile, type CourseProfileKey } from '../../services/courseProfiles.ts';
import { chatJSON } from '../../services/llm.ts';
import { listAuthorizedTeachersForUser } from '../../infrastructure/ai/providerConfig.ts';
import { assertQuestionVisible, HttpError } from '../../services/permissions.ts';
import { recordStudyTimePing } from '../study-time/index.ts';
import { serializeQuestion } from './question.repository.ts';
import {
  archiveAndStartNewSkimRound,
  findCachedQuestionHint,
  getOrCreateActiveSkimRound,
  getSkimQuestionContextData,
  listArchivedSkimRounds,
  listSkimRecordsForRound,
  normalizeSkimFilterMode,
  saveCachedQuestionHint,
  updateSkimRoundMeta,
  upsertSkimQuestionRecordTransaction,
} from './skimDrill.repository.ts';

function sha16(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * Strip direct option/answer spoilers from hint text so Level 1 & Level 2 NEVER leak final answers.
 */
export function sanitizeSpoilerText(text: string, answer: string, questionType: string): string {
  let out = String(text || '').trim();
  if (!out) return '';

  // Remove explicit "答案是 X / 选 X / 正确选项为 X" phrases
  out = out.replace(/(?:标准答案|正确答案|最终答案|本题答案|答案(?:为|是|应选)|正确选项(?:为|是)|应选|故选)\s*[:：]?\s*[A-F对错正确错误\d][^，。；;\n]*/gi, '（请结合思路自行判断结论）');

  // For objective single/multi choice, strip standalone option letter declarations like "(选B)"
  if (questionType === 'single_choice' || questionType === 'multiple_choice') {
    const cleanAns = answer.trim().toUpperCase().replace(/[^A-F]/g, '');
    if (cleanAns) {
      const re = new RegExp(`(?:选|为|是)\\s*${cleanAns}(?![A-Za-z0-9])`, 'g');
      out = out.replace(re, '自行比对选项');
    }
  } else if (questionType === 'true_false') {
    out = out.replace(/(?:本题(?:表述)?|该说法|结论)(?:是|为)?(?:正确|错误|对|错)的?/g, '请据此判断该表述正误');
  } else {
    const trimmedAns = answer.trim();
    // If the exact short numerical/code final answer (>= 3 chars) appears verbatim, mask it
    if (trimmedAns.length >= 3 && trimmedAns.length <= 40 && !/[\n]/.test(trimmedAns)) {
      const escaped = trimmedAns.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(escaped, 'g'), '[待自行计算得出]');
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

function detectNetworkFormulaNames(text: string): string[] {
  const names: string[] = [];
  if (/时延|吞吐|带宽积|RTT|利用率|发送|传播/.test(text)) names.push('发送时延公式、传播时延公式与总时延构成');
  if (/奈氏|奈奎斯特|香农|信噪比|dB|波特|码元/.test(text)) names.push('奈氏准则、香农公式与 dB↔S/N 换算');
  if (/比特填充|字节填充|PPP|7E|7D|透明传输/.test(text)) names.push('零比特填充（5连1插0）或 PPP 字节转义规则');
  if (/CRC|循环冗余|FCS|生成多项式|模2/.test(text)) names.push('CRC 模 2 除法求 FCS 余数规则');
  if (/子网|掩码|CIDR|聚合|广播地址|网络地址|主机数/.test(text)) names.push('CIDR 前缀长度、可用主机数公式与子网位运算');
  if (/路由表|最长前缀|下一跳|转发/.test(text)) names.push('IP 与掩码逐行按位与 + 最长前缀匹配原则');
  if (/TCP|序号|确认号|滑动窗口|拥塞|cwnd|ssthresh|慢开始|快恢复/.test(text)) {
    names.push('TCP 窗口关系与拥塞控制四阶段状态转移');
  }
  if (/分片|MTU|片偏移|MF|DF/.test(text)) names.push('IP 分片 8 字节对齐规则与片偏移公式');
  if (/CDMA|码片|内积/.test(text)) names.push('CDMA 码片序列规格化内积公式');
  if (/CSMA\/CD|争用期|最短帧长|最小帧长/.test(text)) names.push('以太网争用期 2τ 与最小帧长公式');
  return names;
}

function detectStlConcepts(text: string): string[] {
  const items: string[] = [];
  if (/\bvector\b/.test(text)) items.push('std::vector 连续内存与扩容/迭代器失效特性');
  if (/\blist\b|\bforward_list\b/.test(text)) items.push('std::list 双向链表与 splice/erase 特性');
  if (/\bdeque\b/.test(text)) items.push('std::deque 双端队列分段连续存储');
  if (/\bmap\b|\bset\b|\bmultimap\b|\bmultiset\b/.test(text)) items.push('关联容器红黑树有序性与 key 去重/排序规则');
  if (/\bunordered_/.test(text)) items.push('无序哈希容器桶结构与哈希冲突');
  if (/\bstack\b|\bqueue\b|\bpriority_queue\b/.test(text)) items.push('容器适配器接口限制与默认底层容器');
  if (/\biterator\b|begin\(|end\(|rbegin|advance|distance|inserter/.test(text)) items.push('迭代器分类（随机/双向/前向/输入/输出）与操作能力');
  if (/template\s*<|typename|traits|特化/.test(text)) items.push('类模板/函数模板特化、偏特化与类型萃取 traits');
  if (/sort|find|count|transform|copy|remove|unique|accumulate|for_each|lower_bound|upper_bound/.test(text)) {
    items.push('STL 泛型算法前闭后开区间 [first, last) 与 erase-remove 惯用法');
  }
  if (/bind|function|greater|less|plus|not1|仿函数|函数对象|operator\(\)/.test(text)) {
    items.push('函数对象（仿函数）与函数适配器调用机制');
  }
  if (/\bstring\b|substr|find_first_of|c_str/.test(text)) items.push('std::string 常用成员函数与边界位置 npos');
  if (/iostream|fstream|stringstream|cin|cout|iomanip/.test(text)) items.push('C++ IO 流状态标志与格式化操纵符');
  return items;
}

function detectUmlDiagramHint(text: string): { diagram: string; concepts: string[]; method: string } {
  if (/用例图|执行者|参与者|include|extend/.test(text)) {
    return {
      diagram: '用例图（Use Case Diagram）',
      concepts: ['参与者（Actor）识别', '系统边界划分', '关联 / 包含 <<include>> / 扩展 <<extend>> / 泛化关系'],
      method: '先找系统外部人或外部系统作为参与者，再提炼核心业务目标作为用例，最后区分必做公共步骤（include，基→被包含）与可选条件分支（extend，扩展→基）。',
    };
  }
  if (/类图|泛化|聚合|组合|多重性|关联类|依赖/.test(text)) {
    return {
      diagram: '类图（Class Diagram）',
      concepts: ['实体类与属性/操作抽象', '六大类间关系（泛化/实现/组合/聚合/关联/依赖）', '多重性（1, 0..*, 1..*）与导航方向'],
      method: '从题干名词筛选核心业务类，区分“整体-部分是否共生死”（组合实心菱形 vs 聚合空心菱形），再逐条核对两端多重性。',
    };
  }
  if (/顺序图|时序图|生命线|激活|同步消息|异步消息|alt|loop|opt/.test(text)) {
    return {
      diagram: '顺序图（Sequence Diagram）',
      concepts: ['对象生命线与控制焦点（激活条）', '同步/异步/返回/自调用消息', '组合片段（alt / opt / loop）'],
      method: '按时间从上到下梳理一次完整场景的交互顺序：明确触发者、依次接收消息的边界/控制/实体对象，标注消息方向与返回箭头。',
    };
  }
  if (/状态图|状态机|初态|终态|监护条件|迁移/.test(text)) {
    return {
      diagram: '状态图（State Machine Diagram）',
      concepts: ['单个核心对象的生命周期状态', '事件 [监护条件] / 动作', '初态、终态与复合状态'],
      method: '锁定发生状态变化的唯一主体对象，列出从创建到结束的离散状态节点，用“触发事件 [条件] / 动作”连接每次状态迁移。',
    };
  }
  if (/活动图|泳道|分叉|汇合|决策|合并/.test(text)) {
    return {
      diagram: '活动图（Activity Diagram）',
      concepts: ['动作节点与控制流', '决策/合并菱形', '并发分叉/汇合同步条', '泳道（角色分工）'],
      method: '按业务流程步骤串联动作节点，涉及多角色协作时先划泳道，有分支用菱形并标清互斥条件，有并行步骤用粗黑同步条。',
    };
  }
  return {
    diagram: 'UML 建模图与核心概念',
    concepts: ['静态结构图 vs 动态行为图区分', '图元符号与关系语义', '模型元素约束与多重性'],
    method: '先明确题目考察的是静态结构还是动态交互，再按“核心元素 → 关系类型 → 箭头方向与约束”三步核对。',
  };
}

function buildLocalLevel1Hint(params: {
  courseProfile: CourseProfileKey;
  q: ReturnType<typeof serializeQuestion>;
  ctx: ReturnType<typeof getSkimQuestionContextData>;
}): SkimHintPayload {
  const { courseProfile, q, ctx } = params;
  const combined = `${q.stem} ${(q.options || []).join(' ')} ${(q.knowledgePoints || []).join(' ')}`;
  const kpNames = Array.from(
    new Set([
      ...ctx.kps.map((k) => k.name),
      ...(q.knowledgePoints || []),
    ].filter(Boolean))
  );
  const coreConcepts: string[] = [];
  for (const kp of ctx.kps.slice(0, 3)) {
    if (kp.summary) {
      coreConcepts.push(`${kp.name}：${sanitizeSpoilerText(kp.summary, q.answer || '', q.type)}`);
    }
  }

  let formulaNames: string[] = [];
  let direction = '';
  let courseSpecificTip = '';

  if (courseProfile === 'network') {
    formulaNames = detectNetworkFormulaNames(combined);
    if (q.type === 'calculation' || q.type === 'analysis') {
      direction = '先识别题目所处的网络层次与协议机制，列出已知物理量（注意 bit/Byte 与 k/M 进制），再选定对应核心计算公式。';
      courseSpecificTip = '计网计算题思路：协议/层次定位 → 列出已知量与单位 → 回忆适用公式名称（暂不代入算最终数）。';
    } else {
      direction = '先定位题干所属 OSI/五层模型层次，回忆该层协议的核心功能、报文特征与边界条件，逐一辨析概念差异。';
      courseSpecificTip = '计网概念题：紧扣“层次职责 + 协议特征 + 典型数值/端口”三要素。';
    }
  } else if (courseProfile === 'uml') {
    const uml = detectUmlDiagramHint(combined);
    if (coreConcepts.length === 0) coreConcepts.push(...uml.concepts);
    formulaNames = [uml.diagram];
    direction = `明确本题核心考察「${uml.diagram}」，先在脑中回想其核心图元、关系语义与易混淆符号。`;
    courseSpecificTip = 'UML 建模题一级引导：先定图类 → 再回忆该图的核心建模要素与关系规则。';
  } else if (courseProfile === 'stl') {
    const stlItems = detectStlConcepts(combined);
    if (coreConcepts.length === 0) coreConcepts.push(...stlItems);
    formulaNames = stlItems.slice(0, 3);
    direction = '先快速扫一遍代码头部的容器类型、迭代器种类和调用的算法/模板特性，回忆它们的时间复杂度、元素顺序和边界行为。';
    courseSpecificTip = 'STL 程序题一级引导：定位涉及的容器、算法、迭代器与模板特化规则。';
  } else if (courseProfile === 'xisixiang') {
    direction = '先定位该题归属的教材章节与重大理论板块，回忆核心提法、根本定位与关键历史脉络。';
    courseSpecificTip = '习思想一级引导：先锁定章节主题与核心理论范畴，避免跨章混淆表述。';
    if (q.textbookRef) coreConcepts.push(`教材对应位置：${q.textbookRef}`);
  } else {
    direction = '先明确本题所属章节与核心考点，在脑中回忆相关定义、定理或解题框架，再判断题目给出了哪些约束条件。';
    courseSpecificTip = '通用思路：先定考点与章节 → 回忆核心概念/定理名称 → 明确破题方向。';
  }

  if (formulaNames.length === 0) {
    for (const kp of ctx.kps) {
      if (kp.formulas) formulaNames.push(`${kp.name}相关核心公式`);
    }
  }

  return {
    questionId: q.id,
    level: 1,
    courseProfile,
    source: 'local',
    cacheHit: false,
    knowledgePoints: kpNames.slice(0, 6),
    chapterTitle: ctx.chapterTitle || q.textbookRef || '综合考点',
    coreConcepts: coreConcepts.slice(0, 4),
    formulaNames: Array.from(new Set(formulaNames)).slice(0, 4),
    direction: sanitizeSpoilerText(direction, q.answer || '', q.type),
    keyFormulas: [],
    breakthrough: '',
    recommendedMethod: '',
    firstStep: '',
    easyToMiss: [],
    commonPitfalls: [],
    courseSpecificTip,
    generatedAt: nowIso(),
  };
}

function buildLocalLevel2Fallback(params: {
  courseProfile: CourseProfileKey;
  q: ReturnType<typeof serializeQuestion>;
  ctx: ReturnType<typeof getSkimQuestionContextData>;
}): SkimHintPayload {
  const { courseProfile, q, ctx } = params;
  const combined = `${q.stem} ${(q.options || []).join(' ')} ${(q.knowledgePoints || []).join(' ')}`;
  const keyFormulas = ctx.kps
    .map((k) => k.formulas)
    .filter(Boolean)
    .slice(0, 3);
  const easyToMiss: string[] = [];
  const commonPitfalls: string[] = [];

  if (q.commonMistake) {
    commonPitfalls.push(sanitizeSpoilerText(q.commonMistake, q.answer || '', q.type));
  }

  let breakthrough = '';
  let recommendedMethod = '';
  let firstStep = '';
  let courseSpecificTip = '';

  if (courseProfile === 'network') {
    recommendedMethod = '先统一单位（Byte→bit 乘 8，传输速率用 $10^3$、存储容量区分 $2^{10}$），再按协议工作顺序分步列式。';
    breakthrough = '抓住题干中的关键物理量或协议事件（如 RTT、带宽、前缀长度、超时/3个重复ACK），对应套用标准状态转移或计算式。';
    firstStep = '先把题干中每个数值标注成标准符号（$L, R, d, v, W, S/N, \\text{cwnd}, \\text{ssthresh}$ 等），检查单位是否一致。';
    easyToMiss.push('注意比特(b)与字节(B)换算，以及网络速率 $1\\text{ kbps}=10^3\\text{ b/s}$ 与数据大小 $1\\text{ KB}=2^{10}\\text{ B}$ 的区别。');
    courseSpecificTip = '计网二级提示：公式原型 + 单位换算提醒 + 分步计算顺序（不直接给出最终数值）。';
  } else if (courseProfile === 'uml') {
    const uml = detectUmlDiagramHint(combined);
    recommendedMethod = uml.method;
    breakthrough = '围绕业务场景中的“角色/对象—核心交互/职责—结构或时序约束”三层展开拆解。';
    firstStep = '第一步先用列表写出核心实体/参与者与主要动词事件，再逐一映射为图元与连线。';
    easyToMiss.push('注意箭头指向（如 include 由基用例指向被包含用例，extend 由扩展用例指向基用例；泛化空心三角指向父类）与多重性边界。');
    courseSpecificTip = 'UML 二级提示：参与者/对象/关系识别方法与箭头方向自检。';
  } else if (courseProfile === 'stl') {
    recommendedMethod = '拿草稿纸或心算画一张“变量 + 容器元素序列”状态表，按代码执行流逐行模拟每次插入、删除、排序或迭代器移动。';
    breakthrough = '盯紧容器的底层结构特性（是否有序、是否允许重复、修改后迭代器是否失效）以及算法返回值/前闭后开边界。';
    firstStep = '先确定初始容器内容与各迭代器初始指向位置，再跟踪循环或算法调用后的元素变化方向。';
    easyToMiss.push('注意 `remove`/`unique` 只移动元素不改变容器 `size()`，以及 `map::operator[]` 访问不存在键时会自动默认插入。');
    courseSpecificTip = 'STL 二级提示：关键语句作用 + 变量与容器演化方向（不直接公布最终打印输出）。';
  } else if (courseProfile === 'xisixiang') {
    const kwHint = (q.keywords || []).slice(0, 6);
    if (kwHint.length > 0) {
      easyToMiss.push(`可优先围绕这些核心关键词组织回忆：${kwHint.join('、')}`);
    }
    if (q.memoryTip) {
      recommendedMethod = sanitizeSpoilerText(q.memoryTip, q.answer || '', q.type);
    } else {
      recommendedMethod = '采用“核心定位/总论点 → 分条展开（3~4个要点）→ 实践意义/总结”三段式答题框架回忆。';
    }
    breakthrough = '区分“根本保证 / 根本遵循 / 第一动力 / 战略支撑 / 鲜明特征”等固定政策修饰词，结合题干限定语精准定位。';
    firstStep = '先在脑中默念该理论模块的总标题，再顺着逻辑层次（是什么→为什么→怎么做）依次回想分论点。';
    courseSpecificTip = '习思想二级提示：核心关键词、答题框架与记忆钩子。';
  } else {
    recommendedMethod = '将题干拆解为“已知条件 → 目标结论 → 中间桥梁定理/方法”，排除不符合边界条件的思路。';
    breakthrough = '识别题干中的隐含限制条件与关键词，匹配该章节最常用的典型解题模板。';
    firstStep = '第一步先写出与本题考点直接相关的定义或基本关系式，再对照题干逐项代换。';
    courseSpecificTip = '二级提示：破题切入点、第一步动作与高频避坑清单。';
  }

  if (q.rubric && q.rubric.length > 0 && easyToMiss.length < 3) {
    easyToMiss.push(`本题通常分 ${q.rubric.length} 个核心步骤/采分维度，思考时注意保持步骤完整，不要遗漏关键前提或结论。`);
  }
  if (commonPitfalls.length === 0) {
    commonPitfalls.push('切忌只凭印象跳步，务必核对边界条件、符号定义和题目问法（如“不正确/不属于”等否定词）。');
  }

  return {
    questionId: q.id,
    level: 2,
    courseProfile,
    source: 'local',
    cacheHit: false,
    knowledgePoints: Array.from(new Set([...ctx.kps.map((k) => k.name), ...(q.knowledgePoints || [])])).slice(0, 6),
    chapterTitle: ctx.chapterTitle || q.textbookRef || '综合考点',
    coreConcepts: [],
    formulaNames: [],
    direction: '',
    keyFormulas,
    breakthrough: sanitizeSpoilerText(breakthrough, q.answer || '', q.type),
    recommendedMethod: sanitizeSpoilerText(recommendedMethod, q.answer || '', q.type),
    firstStep: sanitizeSpoilerText(firstStep, q.answer || '', q.type),
    easyToMiss: easyToMiss.map((s) => sanitizeSpoilerText(s, q.answer || '', q.type)).filter(Boolean).slice(0, 4),
    commonPitfalls: commonPitfalls.map((s) => sanitizeSpoilerText(s, q.answer || '', q.type)).filter(Boolean).slice(0, 4),
    courseSpecificTip,
    generatedAt: nowIso(),
  };
}

export function getSkimStateForUser(user: AuthUser, courseId: string): SkimStateResponse {
  assertCourseAccess(user, courseId);
  const round = getOrCreateActiveSkimRound(user.id, courseId);
  const records = listSkimRecordsForRound(round.id, user.id);
  const pastRounds = listArchivedSkimRounds(user.id, courseId);

  return {
    roundId: round.id,
    roundNo: round.roundNo,
    userId: user.id,
    courseId,
    currentQuestionId: round.currentQuestionId,
    filterMode: round.filterMode,
    startedAt: round.startedAt,
    updatedAt: round.updatedAt,
    records,
    pastRounds,
  };
}

export function recordSkimInteractionForUser(
  user: AuthUser,
  courseId: string,
  payload: {
    questionId?: string;
    viewed?: boolean;
    hintLevel?: number;
    answerRevealed?: boolean;
    hasIdea?: boolean;
    isImportant?: boolean;
    incrementViewCount?: boolean;
    thinkingDeltaSeconds?: number;
    currentQuestionId?: string | null;
    filterMode?: string;
  }
): { ok: true; roundId: string; roundNo: number; record: SkimQuestionRecord } {
  assertCourseAccess(user, courseId);
  const questionId = String(payload.questionId || '').trim();
  if (!questionId) {
    throw new HttpError(400, '缺少 questionId', 'BAD_REQUEST');
  }
  const qRow = assertQuestionVisible(questionId, user);
  if (String(qRow.course_id) !== courseId) {
    throw new HttpError(400, '题目不属于当前课程', 'BAD_REQUEST');
  }

  const round = getOrCreateActiveSkimRound(user.id, courseId);
  const safeHint = Math.max(0, Math.min(2, Math.round(Number(payload.hintLevel) || 0))) as 0 | 1 | 2;
  const safeDelta = Math.max(0, Math.min(180, Math.round(Number(payload.thinkingDeltaSeconds) || 0)));

  const record = upsertSkimQuestionRecordTransaction({
    roundId: round.id,
    userId: user.id,
    courseId,
    questionId,
    viewed: payload.viewed,
    hintLevel: safeHint,
    answerRevealed: payload.answerRevealed,
    hasIdea: payload.hasIdea,
    isImportant: payload.isImportant,
    incrementViewCount: payload.incrementViewCount,
    thinkingDeltaSeconds: safeDelta,
    currentQuestionId: payload.currentQuestionId !== undefined ? payload.currentQuestionId : undefined,
    filterMode: payload.filterMode !== undefined ? normalizeSkimFilterMode(payload.filterMode) : undefined,
  });

  // Section 9: Skim thinking time MAY count toward study time, NEVER toward mastery, mistakes, or exam accuracy!
  if (safeDelta >= 5) {
    try {
      recordStudyTimePing(user.id, courseId, safeDelta);
    } catch {
      // non-fatal
    }
  }

  return {
    ok: true,
    roundId: round.id,
    roundNo: round.roundNo,
    record,
  };
}

export function saveSkimMetaForUser(
  user: AuthUser,
  courseId: string,
  payload: { currentQuestionId?: string | null; filterMode?: string }
): { ok: true; roundId: string; updatedAt: string } {
  assertCourseAccess(user, courseId);
  const round = getOrCreateActiveSkimRound(user.id, courseId);
  const updatedAt = updateSkimRoundMeta(round.id, user.id, {
    currentQuestionId: payload.currentQuestionId !== undefined ? payload.currentQuestionId : undefined,
    filterMode: payload.filterMode !== undefined ? normalizeSkimFilterMode(payload.filterMode) : undefined,
  });
  return { ok: true, roundId: round.id, updatedAt };
}

export function resetSkimRoundForUser(
  user: AuthUser,
  courseId: string,
  payload?: { filterMode?: string }
): SkimStateResponse {
  assertCourseAccess(user, courseId);
  const keepFilter: SkimFilterMode = normalizeSkimFilterMode(payload?.filterMode || 'all');
  const nextRound = archiveAndStartNewSkimRound(user.id, courseId, keepFilter);
  const pastRounds = listArchivedSkimRounds(user.id, courseId);
  return {
    roundId: nextRound.id,
    roundNo: nextRound.roundNo,
    userId: user.id,
    courseId,
    currentQuestionId: nextRound.currentQuestionId,
    filterMode: nextRound.filterMode,
    startedAt: nextRound.startedAt,
    updatedAt: nextRound.updatedAt,
    records: {},
    pastRounds,
  };
}

export async function getOrGenerateSkimHintForUser(
  user: AuthUser,
  questionId: string,
  rawLevel: unknown
): Promise<SkimHintPayload> {
  const level: SkimHintLevel = Number(rawLevel) === 2 ? 2 : 1;
  const row = assertQuestionVisible(questionId, user);
  const courseId = String(row.course_id);
  assertCourseAccess(user, courseId);

  const q = serializeQuestion(row);
  const ctx = getSkimQuestionContextData(courseId, q.chapterId, q.id);
  const courseProfile = detectCourseProfile(ctx.courseName);

  // Version + context + privacy scope key (private questions NEVER share cache across users!)
  const questionVersion = sha16(
    `${q.stem}|${(q.options || []).join('||')}|${q.answer || ''}|${q.explanation || ''}|${q.chapterId || ''}`
  );
  const contextHash = sha16(`${courseProfile}|${ctx.kps.map((k) => k.id).join(',')}`);
  const scopeOwnerKey = row.owner_user_id ? String(row.owner_user_id) : 'public';

  // 1. Check cache first (0 Token!)
  const cached = findCachedQuestionHint({
    questionId: q.id,
    level,
    questionVersion,
    contextHash,
    scopeOwnerKey,
  });
  if (cached) {
    return {
      ...cached.payload,
      source: 'cache',
      cacheHit: true,
    };
  }

  // 2. Level 1 is strictly local-first (0 AI Tokens!)
  if (level === 1) {
    const localL1 = buildLocalLevel1Hint({ courseProfile, q, ctx });
    saveCachedQuestionHint({
      questionId: q.id,
      courseId,
      level: 1,
      questionVersion,
      contextHash,
      scopeOwnerKey,
      payload: localL1,
      source: 'local',
    });
    return localL1;
  }

  // 3. Level 2: On-demand AI generation (when configured) with strict anti-spoiler rules + graceful local fallback
  const hasReadyTeacher =
    Boolean(getAISettings().apiKey) ||
    listAuthorizedTeachersForUser(user).some((t) => t.ready && t.enabled);
  if (!hasReadyTeacher) {
    return buildLocalLevel2Fallback({ courseProfile, q, ctx });
  }

  const profileGuidance: Record<CourseProfileKey, string> = {
    network: '重点给出相关公式原型（LaTeX）、单位换算注意事项与分步计算顺序，严禁代入得出最终数值！',
    uml: '重点给出如何识别参与者/对象/状态/关系的切入方法、箭头方向与多重性判断技巧，严禁直接画完整答案！',
    stl: '重点指出代码关键行作用、容器特性与变量/元素变化方向，严禁直接给出程序最终输出结果！',
    xisixiang: '重点给出核心关键词、分点答题框架与记忆提示，严禁直接输出完整标准答案！',
    optimization: '重点指出目标函数/约束结构特征、适用判定条件（如凸性/KKT/对偶）与第一步推导动作，严禁直接给最终结论！',
    generic: '重点给出关键公式/方法、解题突破口、第一步如何下手、容易忽略的条件与常见误区，严禁直接泄露最终答案！',
  };

  try {
    const aiResp = await chatJSON<{
      keyFormulas?: string[];
      breakthrough?: string;
      recommendedMethod?: string;
      firstStep?: string;
      easyToMiss?: string[];
      commonPitfalls?: string[];
      courseSpecificTip?: string;
    }>(
      [
        {
          role: 'system',
          content: `你是大学期末冲刺辅导专家，正在为「看刷模式」生成【第二级：进一步提示】。
铁律：
1. 绝对禁止直接泄露正确答案、正确选项字母（如 A/B/C/D）、对错结论、程序最终输出或最终计算结果！
2. 只能提供方法论、公式原型、第一步破题动作、易忽略条件与常见误区，帮助学生在脑中自己想通。
3. ${profileGuidance[courseProfile]}
4. 严格返回 JSON 对象。`,
        },
        {
          role: 'user',
          content: `课程：《${ctx.courseName}》（章节：${ctx.chapterTitle || '综合'}）
题型：${q.type}
关联知识点：${Array.from(new Set([...ctx.kps.map((k) => k.name), ...(q.knowledgePoints || [])])).join('、') || '未标注'}
已知公式参考：${ctx.kps.map((k) => k.formulas).filter(Boolean).join(' ; ') || '无'}

【题干】
${q.stem}

【选项】
${(q.options || []).join('\n') || '无'}

【内部参考解析（仅供你提炼提示方向，绝不可照抄最终答案与选项）】
${(q.explanation || q.commonMistake || '').slice(0, 800)}

请严格返回以下 JSON：
{
  "keyFormulas": ["关键公式或核心规则（不含最终计算结果）"],
  "breakthrough": "本题最核心的解题突破口（1-2句，不泄答案）",
  "recommendedMethod": "推荐使用的解题方法/框架（1-2句）",
  "firstStep": "第一步应该如何下手（具体动作，不给结论）",
  "easyToMiss": ["容易忽略的条件或细节1", "容易忽略的条件或细节2"],
  "commonPitfalls": ["常见误区1", "常见误区2"],
  "courseSpecificTip": "一句针对本学科题型的精炼提示"
}`,
        },
      ],
      {
        temperature: 0.25,
        maxTokens: 900,
        usageContext: {
          userId: user.id,
          feature: 'skim_hint',
          courseId,
          questionId: q.id,
        },
      }
    );

    const fallback = buildLocalLevel2Fallback({ courseProfile, q, ctx });
    const model = getAISettings().modelName || '';
    const payload: SkimHintPayload = {
      questionId: q.id,
      level: 2,
      courseProfile,
      source: 'ai',
      cacheHit: false,
      knowledgePoints: fallback.knowledgePoints,
      chapterTitle: fallback.chapterTitle,
      coreConcepts: [],
      formulaNames: [],
      direction: '',
      keyFormulas: (Array.isArray(aiResp.keyFormulas) && aiResp.keyFormulas.length > 0 ? aiResp.keyFormulas : fallback.keyFormulas)
        .map((s) => sanitizeSpoilerText(String(s), q.answer || '', q.type))
        .filter(Boolean)
        .slice(0, 4),
      breakthrough: sanitizeSpoilerText(aiResp.breakthrough || fallback.breakthrough, q.answer || '', q.type),
      recommendedMethod: sanitizeSpoilerText(aiResp.recommendedMethod || fallback.recommendedMethod, q.answer || '', q.type),
      firstStep: sanitizeSpoilerText(aiResp.firstStep || fallback.firstStep, q.answer || '', q.type),
      easyToMiss: (Array.isArray(aiResp.easyToMiss) && aiResp.easyToMiss.length > 0 ? aiResp.easyToMiss : fallback.easyToMiss)
        .map((s) => sanitizeSpoilerText(String(s), q.answer || '', q.type))
        .filter(Boolean)
        .slice(0, 4),
      commonPitfalls: (
        Array.isArray(aiResp.commonPitfalls) && aiResp.commonPitfalls.length > 0 ? aiResp.commonPitfalls : fallback.commonPitfalls
      )
        .map((s) => sanitizeSpoilerText(String(s), q.answer || '', q.type))
        .filter(Boolean)
        .slice(0, 4),
      courseSpecificTip: sanitizeSpoilerText(aiResp.courseSpecificTip || fallback.courseSpecificTip, q.answer || '', q.type),
      model,
      generatedAt: nowIso(),
    };

    saveCachedQuestionHint({
      questionId: q.id,
      courseId,
      level: 2,
      questionVersion,
      contextHash,
      scopeOwnerKey,
      payload,
      source: 'ai',
      model,
    });

    return payload;
  } catch {
    // Graceful fallback if upstream AI fails or user hits quota
    return buildLocalLevel2Fallback({ courseProfile, q, ctx });
  }
}
