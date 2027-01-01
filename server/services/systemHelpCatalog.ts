import type { ControlledUiAction } from '../../shared/contracts/ai.ts';

export interface SystemPageDoc {
  id: string;
  label: string;
  group: '学习' | '练习' | '冲刺' | '管理';
  requiresCourse: boolean;
  purpose: string;
  keyFeatures: string[];
  commonActions: string[];
  permissions: string;
  targetElements: Array<{ id: string; label: string; description: string }>;
}

export const ALLOWED_NAV_TABS = new Set([
  'command',
  'library',
  'question_bank',
  'textbook',
  'kpmap',
  'drill',
  'specialty',
  'mock',
  'memorize',
  'mistakes',
  'sprint',
  'materials',
  'ai_usage',
  'admin_hub',
]);

export const ALLOWED_MODALS = new Set(['settings', 'account_manage']);

export const ALLOWED_HIGHLIGHT_TARGETS: Record<string, { tab: string; label: string; hint: string }> = {
  'upload-material-btn': {
    tab: 'materials',
    label: '上传课程资料',
    hint: '在这里上传 PDF/Word/Markdown 教材、考纲或历年真题',
  },
  'import-past-exam-btn': {
    tab: 'materials',
    label: '导入历年真题',
    hint: '支持上传历年试卷并由 AI 抽取为结构化真题入库',
  },
  'drill-filter-bar': {
    tab: 'drill',
    label: '刷题筛选与 AI 出题配置',
    hint: '可按题型、章节、难度、来源筛选，或点击 AI 补题',
  },
  'drill-upload-image-btn': {
    tab: 'drill',
    label: '上传手写答案 / UML 截图',
    hint: '主观题、计算题、UML 建模题支持在此上传手写照片或截图',
  },
  'mock-generate-btn': {
    tab: 'mock',
    label: '创建模拟考试',
    hint: '按真实考试蓝图与考试范围严格组卷，支持定时/非定时',
  },
  'mistake-retest-btn': {
    tab: 'mistakes',
    label: '开始到期错题复测',
    hint: '集中复测到期未掌握的错题，需多次间隔通过才移出重点列表',
  },
  'daily-plan-section': {
    tab: 'command',
    label: '今日复习计划',
    hint: '输入今日可用小时数与目标分数，自动生成可执行任务',
  },
  'teacher-switcher-btn': {
    tab: 'command',
    label: '切换 AI 老师（DeepSeek / Gemini）',
    hint: '点击全局 AI 私人教师窗口顶部的老师下拉菜单即可随时切换 DeepSeek 或 Gemini',
  },
  'ai-usage-nav': {
    tab: 'ai_usage',
    label: 'AI 用量与费用',
    hint: '在此查看个人今日/本月 Token 与分服务商消耗；管理员可看全站统计、价格与额度',
  },
  'settings-btn': {
    tab: 'command',
    label: '系统设置（管理员 API Key）',
    hint: '管理员在左侧底部进入系统设置，可分别配置 DeepSeek 与 Gemini API Key、模型与路由',
  },
};

export const SYSTEM_PAGE_DOCS: SystemPageDoc[] = [
  {
    id: 'command',
    label: '期末作战中心',
    group: '学习',
    requiresCourse: false,
    purpose: '全局首页，总览个人书架中全部复习课程的考试倒计时、考纲覆盖率、知识点掌握率、薄弱预警与今日可执行复习计划。',
    keyFeatures: [
      '顶部深色作战横幅：展示最近考试倒计时、上次学习入口、今日任务完成度',
      '今日复习计划：输入今日可用时长与优先科目，自动生成可点击直达的复习任务',
      '必考知识点遗漏预警：默认精简 3 条，可展开全部',
      '个人复习科目卡片：直观查看掌握进度、待复测错题、自定义考试日期与目标分，快捷进入精讲/刷题/模考',
      '近 7 天学习趋势与模拟成绩统计',
    ],
    commonActions: ['生成/重排今日计划', '点击继续上次学习', '从课程卡片进入对应专项'],
    permissions: '所有登录用户可见，仅展示当前登录用户自己的个人学习数据。',
    targetElements: [{ id: 'daily-plan-section', label: '今日复习计划', description: '规划今日复习任务' }],
  },
  {
    id: 'textbook',
    label: '课本全面精讲',
    group: '学习',
    requiresCourse: true,
    purpose: '按章节阅读 AI 生成的共享教材精讲，支持划词追问、收藏章节、记个人笔记与向全局 AI 老师提问。',
    keyFeatures: [
      '左侧章节目录与掌握/阅读状态',
      'Markdown + LaTeX 公式 + 代码高亮 + 表格渲染',
      '选中任意段落或公式即可弹出划词工具栏向 AI 老师追问或加入个人笔记',
      '章节助教与全局 AI 私人教师联动，自动感知当前正在阅读的章节',
    ],
    commonActions: ['切换章节阅读', '划词解释公式', '记录个人章节笔记'],
    permissions: '章节精讲全员共享；个人笔记与 AI 聊天记录严格按账号隔离。',
    targetElements: [],
  },
  {
    id: 'kpmap',
    label: '考点地图与体检',
    group: '学习',
    requiresCourse: true,
    purpose: '按课程、章节、知识点展示考纲重要程度、题量、覆盖率、掌握率（7 种状态）及题库健康体检。',
    keyFeatures: [
      '支持筛选：必考点、尚未复习、无练习题、正确率<60%、即将遗忘、已掌握',
      '掌握率算法综合最近正确率、有效练习次数、不同题量、难度、间隔复测与时间衰减',
      '点击任意知识点可直达章节精讲、专项刷题、错题或询问 AI 老师',
      '管理员可执行题库体检、知识点自动关联修复与考试范围管理',
    ],
    commonActions: ['筛选未复习必考点', '一键进入该知识点专项练习', '查看掌握率计算依据'],
    permissions: '所有用户可看个人掌握地图；修改公共考试范围/批量修复题库需管理员权限。',
    targetElements: [],
  },
  {
    id: 'drill',
    label: '专项题型刷题',
    group: '练习',
    requiresCourse: true,
    purpose: '核心刷题工作台，支持按题型、章节、难度、关键词和来源筛选题目，提供提交判卷、AI 独立复核、手写图上传与题目追问。',
    keyFeatures: [
      '顶部可折叠配置区：筛选题型/章节/难度/来源、偏好设置与按需 AI 出题',
      '作答区支持客观题、计算题、代码阅读/填空、UML 建模（手绘/StarUML 截图上传）和材料分析多问',
      '右侧双标签工作区：题目导航、个人笔记，支持宽度拖拽与沉浸式刷题模式',
      '保留 AI 独立复核；提问、讲解、划词追问与加入笔记统一通过右下角全局悬浮 AI 私人老师完成',
    ],
    commonActions: ['上传手写计算/UML 照片', '点击 AI 独立复核', '点击向 AI 提问或划词追问'],
    permissions: '公共题库全员共享；作答记录、笔记和 AI 对话严格隔离。',
    targetElements: [
      { id: 'drill-filter-bar', label: '筛选与 AI 出题栏', description: '配置刷题范围或 AI 补题' },
      { id: 'drill-upload-image-btn', label: '上传手写/建模图', description: '主观题/建模题上传图片作答' },
    ],
  },
  {
    id: 'specialty',
    label: '课程提分专项',
    group: '练习',
    requiresCourse: true,
    purpose: '按课程特点与考试蓝图提供针对性提分专项：保留计网/UML/STL/习思想专属训练包，并为任意新课程动态生成章节、高频考点、题型、易错题专项及支持创建者自定义专项。',
    keyFeatures: [
      '支持任意数量与任意学校的课程，不再局限于固定四门课',
      '计网七大计算专项、UML 建模专项、STL 程序阅读专项、习思想材料分析专项完整保留',
      '新课程自动根据教材章节、高频知识点、题型蓝图和个人错题生成专项模块',
      '课程创建者与管理员可自定义专项名称、知识点、题型与解题指南',
    ],
    commonActions: ['选择专项模块', '查看公式与典型例题', '开始限时/专项训练', '新建自定义专项'],
    permissions: '所有有课程访问权限的用户可用；新建/删除自定义专项需课程创建者或管理员权限。',
    targetElements: [],
  },
  {
    id: 'library',
    label: '课程图书馆',
    group: '学习',
    requiresCourse: false,
    purpose: '多学校、多教材、多考纲版本的课程资源广场，支持按学校/专业/学期/教材筛选、查看目录预览、一键加入个人复习书架、复制为个人课程、通过邀请码加入或创建自己的私人课程。',
    keyFeatures: [
      '多维搜索与筛选：关键词、学校、专业、学期、教材版本、课程分类与可见范围',
      '支持同名课程存在不同学校/教材/考纲版本',
      '加入书架复用公共资源，移出书架保留历史学习进度，重新加入立即恢复',
      '普通用户可创建私人/邀请课程并申请发布至图书馆',
    ],
    commonActions: ['搜索课程', '加入我的复习书架', '输入邀请码加课', '复制为个人课程', '创建我的课程'],
    permissions: '所有登录用户可用；仅展示用户有权限访问的公共/同校/受邀/自建课程。',
    targetElements: [],
  },
  {
    id: 'question_bank',
    label: '我的题库',
    group: '练习',
    requiresCourse: false,
    purpose: '独立题库中心，统一检索与管理课程公共题库、个人 AI 生成题、模拟考 AI 补题、同类变式题、历年真题、个人收藏、待核验题和共享贡献记录。',
    keyFeatures: [
      '八大分类视图与多维筛选（课程、来源、生成模型、难度、核验状态、关键词）',
      '清晰追溯每道题的来源、创建者、模型、关联模考、知识点与使用次数',
      '支持收藏、重新练习、申请共享至课程公共题库（绝不共享个人作答与笔记）及删除个人题',
    ],
    commonActions: ['筛选我的模拟考 AI 补题', '申请共享优质题目', '一键重练题目'],
    permissions: '仅展示当前用户有权限访问的公共题与自己创建的私有题。',
    targetElements: [],
  },
  {
    id: 'admin_hub',
    label: '管理后台',
    group: '管理',
    requiresCourse: false,
    purpose: '管理员多校运营与审核中心，管理全站课程、学校分类、课程发布审核、共享题目审核、课程成员以及各课程/各账号的 AI Token 与费用统计。',
    keyFeatures: ['全部课程与学校分类总览', '课程发布审核队列', '共享题目去重质量审核', '课程成员管理与 AI 消耗统计'],
    commonActions: ['审核待发布课程', '审核用户共享题目', '管理课程成员'],
    permissions: '仅管理员可见与操作。',
    targetElements: [],
  },
  {
    id: 'mock',
    label: '整套模拟考试',
    group: '练习',
    requiresCourse: true,
    purpose: '严格按照各科考试蓝图、题型分值与考试范围生成完整模拟试卷，支持定时/非定时考试、草稿自动保存与交卷后智能阅卷解析。',
    keyFeatures: [
      '组卷前校验考试范围与蓝图总分，优先抽取已核验真题与未做题',
      '正式考试进行期间自动关闭 AI 解题剧透，防止泄露参考答案（仍可咨询系统操作帮助）',
      'AI 批改失败进入「待批改」状态而非直接判零分，支持重批和人工自评',
      '交卷后可逐题查看解析、得分分布，并向 AI 老师深入分析失分原因',
    ],
    commonActions: ['创建模拟考试', '继续未交卷草稿', '交卷后使用 AI 分析错题'],
    permissions: '每个用户的试卷、草稿、成绩完全独立互不影响。',
    targetElements: [{ id: 'mock-generate-btn', label: '创建模拟考试按钮', description: '按蓝图生成整套模拟卷' }],
  },
  {
    id: 'memorize',
    label: '背诵与记忆中心',
    group: '冲刺',
    requiresCourse: true,
    purpose: '面向习思想高频简答、UML 概念、计网定义与 STL 考点的间隔记忆卡片中心。',
    keyFeatures: [
      '正反面记忆卡片、逐条显示、关键词挖空、全文遮挡与手动默写',
      'AI 默写关键词遗漏检查与自评掌握程度',
      '结合考试日期动态安排间隔复习日期，支持考前快速过一遍模式',
    ],
    commonActions: ['切换只背不会的', '手动默写并让 AI 检查关键词', '标记自评掌握度'],
    permissions: '背诵进度与收藏严格按个人账号持久化保存。',
    targetElements: [],
  },
  {
    id: 'mistakes',
    label: '错题与间隔复测',
    group: '冲刺',
    requiresCourse: true,
    purpose: '记录个人历次做错题目，支持错因分类、错题变式与多次间隔复测后移出重点列表。',
    keyFeatures: [
      '错因分类：概念不清、公式遗忘、计算错误、审题错误、代码理解错误等',
      '记录首次出错时间、错误次数、下次复测时间与完整历史',
      '支持直接重新作答、生成同类变式题、向 AI 老师追问为何总错',
    ],
    commonActions: ['筛选到期复测错题', '标注错因与复测时间', '让 AI 总结高频错因'],
    permissions: '完全个人私有，无法查看或修改他人错题。',
    targetElements: [{ id: 'mistake-retest-btn', label: '到期复测入口', description: '集中复测到期错题' }],
  },
  {
    id: 'sprint',
    label: '考前冲刺中心',
    group: '冲刺',
    requiresCourse: true,
    purpose: '按剩余时间提供考前 7 天 / 3 天 / 1 天 / 2 小时冲刺包，聚合必背清单、必会公式、高频错题与打印速记版。',
    keyFeatures: [
      '根据真实考试日期与个人薄弱点自动聚焦高收益提分内容',
      '支持一页纸速记版、详细版与打印模式',
      '区分老师重点/真实作答数据与 AI 推断建议',
    ],
    commonActions: ['切换冲刺阶段', '打印考前速记页', '查漏补缺未掌握必考点'],
    permissions: '基于共享资料 + 个人真实薄弱数据动态生成。',
    targetElements: [],
  },
  {
    id: 'materials',
    label: '资料与题型蓝图',
    group: '管理',
    requiresCourse: true,
    purpose: '管理课程共享资料（教材、考纲、重点、历年真题）、查看解析文本以及核对各科考试题型分值蓝图。',
    keyFeatures: [
      '上传 PDF/Word/TXT/Markdown 资料（支持 OCR 解析与文本抽取）',
      '导入历年真题并自动解析入库',
      '配置与查看最新考试题型、题量与分值蓝图',
    ],
    commonActions: ['查看已上传资料与考纲', '（管理员）上传资料与导入真题', '（管理员）修改考试蓝图'],
    permissions: '普通用户可查看资料与蓝图；上传/删除公共资料与修改蓝图仅管理员可操作。',
    targetElements: [
      { id: 'upload-material-btn', label: '上传课程资料', description: '上传教材、考纲或重点资料（管理员）' },
      { id: 'import-past-exam-btn', label: '导入历年真题', description: '上传并解析历年真题（管理员）' },
    ],
  },
  {
    id: 'ai_usage',
    label: 'AI 用量与费用',
    group: '管理',
    requiresCourse: false,
    purpose: '查看 DeepSeek 与 Gemini 双服务商的真实 Token 消耗、缓存命中率、分币种预估费用与个人额度。',
    keyFeatures: [
      '普通用户可查看自己的今日/本月 DeepSeek 与 Gemini 消耗、剩余额度及近期调用明细',
      '管理员可查看全站所有用户的分服务商统计、每日趋势、功能分布、导出 CSV',
      '管理员可自定义每个 (服务商, 模型) 的单价与币种（CNY/USD 分开展示不混加），并配置个人额度与可用模型',
    ],
    commonActions: ['按服务商/日期/功能筛选', '查看个人剩余额度', '（管理员）配置模型单价与用户额度'],
    permissions: '普通用户仅可见个人记录；全站总览、定价与额度配置仅管理员可用。',
    targetElements: [{ id: 'ai-usage-nav', label: 'AI 用量与费用', description: '查看 Token 消耗与预估费用' }],
  },
];

export const SYSTEM_FAQ: Array<{ q: string; a: string; actions?: ControlledUiAction[] }> = [
  {
    q: '如何切换 DeepSeek 老师和 Gemini 老师？',
    a: '点击右下角悬浮球打开「AI 私人教师」面板后，在面板顶部点击老师切换下拉菜单即可随时在 DeepSeek 老师与 Gemini 老师之间切换，且系统会记住你的个人默认老师。每条 AI 回答下方也支持点击「让另一位老师解答」或「对比两位老师」。',
  },
  {
    q: '怎么导入往年真题或上传教材？',
    a: '进入左侧导航「管理 -> 资料与题型蓝图」页面即可查看课程资料；如果是管理员账号，可点击页面中的上传资料或导入历年真题按钮进行解析入库。普通用户不可修改公共资料。',
    actions: [
      {
        id: 'go-materials-upload',
        type: 'highlight',
        label: '带我过去（资料管理）',
        tab: 'materials',
        targetElementId: 'upload-material-btn',
        hint: '管理员可在此上传教材、考纲或历年真题',
      },
    ],
  },
  {
    q: '手写答案或 UML 画图在哪里上传？',
    a: '在「专项题型刷题」或「模拟考试」中遇到计算题、简答题或 UML 分析建模题时，作答框下方有图片上传/粘贴区域，可直接上传手写照片或 StarUML 截图；也可以直接在全局 AI 私人教师输入框粘贴或上传图片提问（建议选择支持视觉能力的 Gemini 老师）。',
    actions: [
      {
        id: 'go-drill-upload',
        type: 'highlight',
        label: '前往刷题页查看上传入口',
        tab: 'drill',
        targetElementId: 'drill-upload-image-btn',
        hint: '主观题/计算题/UML 建模题支持直接上传手写照片或截图',
      },
    ],
  },
  {
    q: '在哪里查看 Token 消耗和预估费用？',
    a: '点击左侧导航「管理 -> AI 用量与费用」即可查看你自己的今日/本月 DeepSeek 与 Gemini Token 消耗和分币种预估费用；每条 AI 回复下方也可以展开查看本次请求的详细 Token 与耗时。管理员还可以查看全站各账号明细、修改模型价格和用户额度。',
    actions: [
      {
        id: 'go-ai-usage',
        type: 'navigate',
        label: '打开 AI 用量与费用',
        tab: 'ai_usage',
      },
    ],
  },
  {
    q: '错题怎么重新练习和复测？',
    a: '进入「冲刺 -> 错题与间隔复测」页面，可按到期复测、错因分类筛选个人错题并重新作答。系统不会因为做对一次就移出重点错题，需要经过多次间隔复测通过后才标记为已掌握。',
    actions: [
      {
        id: 'go-mistakes',
        type: 'navigate',
        label: '打开错题本',
        tab: 'mistakes',
      },
    ],
  },
  {
    q: '如何创建模拟考试？正式考试期间能用 AI 吗？',
    a: '进入「练习 -> 整套模拟考试」，选择来源模式（优先免费本地题库）与定时模式即可按蓝图生成整套试卷。正式模考进行期间，后端会自动关闭 AI 解题提示与标准答案查询以保证模考真实性（仍可问系统操作问题），交卷后立即开放逐题解析与 AI 失分分析。',
    actions: [
      {
        id: 'go-mock',
        type: 'highlight',
        label: '前往创建模拟考试',
        tab: 'mock',
        targetElementId: 'mock-generate-btn',
        hint: '按真实考试蓝图与考试范围严格组卷',
      },
    ],
  },
  {
    q: '管理员在哪里配置 DeepSeek 和 Gemini API Key？',
    a: '使用管理员账号登录，点击左侧导航栏底部的「系统设置」，在「AI 老师与双模型配置」标签页中分别配置 DeepSeek 和 Google Gemini 的启用状态、API Key、默认模型、学生可用模型及场景默认路由，并可测试连接、视觉与工具调用能力。API Key 仅保存在后端受保护存储中，普通用户无法读取。',
    actions: [
      {
        id: 'open-settings',
        type: 'open_modal',
        label: '打开系统设置（管理员）',
        targetElementId: 'settings',
      },
    ],
  },
];

export function searchSystemHelp(query?: string, pageId?: string, role: 'admin' | 'student' = 'student') {
  const q = String(query || '').trim().toLowerCase();
  const currentPage = pageId ? SYSTEM_PAGE_DOCS.find((p) => p.id === pageId) || null : null;

  const matchedPages = q
    ? SYSTEM_PAGE_DOCS.filter((p) => {
        const hay = `${p.id} ${p.label} ${p.group} ${p.purpose} ${p.keyFeatures.join(' ')} ${p.commonActions.join(' ')}`.toLowerCase();
        return hay.includes(q) || q.split(/\s+/).some((tok) => tok.length >= 2 && hay.includes(tok));
      })
    : SYSTEM_PAGE_DOCS;

  const matchedFaq = q
    ? SYSTEM_FAQ.filter((f) => {
        const hay = `${f.q} ${f.a}`.toLowerCase();
        return hay.includes(q) || q.split(/\s+/).some((tok) => tok.length >= 2 && hay.includes(tok));
      })
    : SYSTEM_FAQ;

  return {
    userRole: role,
    currentPage,
    matchedPages: matchedPages.slice(0, 6),
    matchedFaq: matchedFaq.slice(0, 5),
    allTabs: SYSTEM_PAGE_DOCS.map((p) => ({
      id: p.id,
      label: p.label,
      group: p.group,
      requiresCourse: p.requiresCourse,
    })),
    highlightTargets: Object.entries(ALLOWED_HIGHLIGHT_TARGETS).map(([id, meta]) => ({
      id,
      ...meta,
    })),
  };
}

/**
 * Validates and sanitizes any UI action before sending it to the client.
 * Guarantees ZERO arbitrary JS, ZERO arbitrary DOM selectors, ZERO external URLs.
 */
export function sanitizeControlledUiAction(
  raw: Partial<ControlledUiAction> & { label: string },
  role: 'admin' | 'student'
): ControlledUiAction | null {
  const label = String(raw.label || '').trim().slice(0, 60);
  if (!label) return null;

  const type = raw.type;
  if (type === 'open_modal') {
    const modalId = String(raw.targetElementId || '').trim();
    if (!ALLOWED_MODALS.has(modalId)) return null;
    if ((modalId === 'settings' || modalId === 'account_manage') && role !== 'admin') return null;
    return {
      id: raw.id || `modal:${modalId}`,
      type: 'open_modal',
      label,
      targetElementId: modalId,
      hint: raw.hint ? String(raw.hint).slice(0, 120) : undefined,
    };
  }

  if (type === 'highlight') {
    const targetId = String(raw.targetElementId || '').trim();
    const reg = ALLOWED_HIGHLIGHT_TARGETS[targetId];
    if (!reg) return null;
    if (targetId === 'settings-btn' && role !== 'admin') return null;
    const tab = raw.tab && ALLOWED_NAV_TABS.has(raw.tab) ? raw.tab : reg.tab;
    return {
      id: raw.id || `highlight:${targetId}`,
      type: 'highlight',
      label,
      tab,
      courseId: raw.courseId ? String(raw.courseId).slice(0, 80) : undefined,
      targetElementId: targetId,
      hint: raw.hint ? String(raw.hint).slice(0, 120) : reg.hint,
    };
  }

  if (type === 'navigate') {
    const tab = String(raw.tab || '').trim();
    if (!ALLOWED_NAV_TABS.has(tab)) return null;
    return {
      id: raw.id || `nav:${tab}:${raw.courseId || ''}:${raw.kpId || ''}`,
      type: 'navigate',
      label,
      tab,
      courseId: raw.courseId ? String(raw.courseId).slice(0, 80) : undefined,
      chapterId: raw.chapterId ? String(raw.chapterId).slice(0, 80) : undefined,
      kpId: raw.kpId ? String(raw.kpId).slice(0, 80) : undefined,
      examId: raw.examId ? String(raw.examId).slice(0, 80) : undefined,
      specialtyId: raw.specialtyId ? String(raw.specialtyId).slice(0, 80) : undefined,
      hint: raw.hint ? String(raw.hint).slice(0, 120) : undefined,
    };
  }

  return null;
}
