import { db, uid, nowIso } from '../db.ts';
import { computeStemHash } from './bankHealth.ts';
import { inspectChoiceQuestion } from './choiceOptionQuality.ts';
import { autoLinkQuestion } from './kpMatcher.ts';
import { detectCourseProfile, type CourseProfileKey } from './courseProfiles.ts';

export interface SpecialtyGuideModule {
  id: string;
  courseProfile: CourseProfileKey;
  group: string;
  title: string;
  badge: string;
  scopeStatus: 'must_exam' | 'high_freq' | 'normal' | 'objective_only';
  allowedTypes: string[];
  coreFormulas?: string;
  applicabilityConditions?: string;
  solvingSteps: string[];
  workedExample?: {
    problem: string;
    derivation: string;
    answer: string;
  };
  unitReminders?: string[];
  commonMistakes: string[];
  matchKeywords: string[];
  referenceDiagram?: string;
}

export interface CuratedQuestionSeed {
  type: string;
  difficulty: 'easy' | 'medium' | 'hard';
  stem: string;
  options?: string[];
  answer: string;
  conciseAnswer?: string;
  keywords?: string[];
  memoryTip?: string;
  rubric?: string[];
  explanation: string;
  knowledgePoints: string[];
  sourceBasis: string;
  commonMistake: string;
  specialtyTag: string;
  referenceDiagramCode?: string;
  codeVerificationStatus?: string;
  textbookRef?: string;
  subQuestions?: Array<{
    id: string;
    prompt: string;
    score: number;
    answer: string;
    rubric: string[];
    keywords?: string[];
  }>;
}

export const NETWORK_CALC_SPECIALTIES: SpecialtyGuideModule[] = [
  {
    id: 'cn_calc_1',
    courseProfile: 'network',
    group: '七大计算专项',
    title: '1. 发送时延、传播时延与吞吐率',
    badge: '必考计算',
    scopeStatus: 'must_exam',
    allowedTypes: ['calculation', 'fill_blank', 'single_choice'],
    coreFormulas: `$$t_{发送} = \\frac{L\\ (\\text{bit})}{R\\ (\\text{bit/s})}, \\quad t_{传播} = \\frac{d\\ (\\text{m})}{v\\ (\\text{m/s})}$$
$$\\text{总时延} = t_{发送} + t_{传播} + t_{处理} + t_{排队}, \\quad \\text{时延带宽积} = t_{传播} \\times B$$
$$\\text{端到端吞吐率} = \\min(R_1, R_2, \\dots, R_k)$$`,
    applicabilityConditions: '串联链路看瓶颈速率；分组交换多跳需注意流水线重叠（首分组总时延 + 后续每分组仅加最大单跳发送时延）。',
    solvingSteps: [
      '统一单位：数据长度统一转为 bit（1 Byte = 8 bit，注意速率用 10^3/10^6，存储常用 2^10，题干未说明通信速率均按 10^3）。',
      '分别计算发送时延 L/R 与传播时延 d/v（铜线/光纤典型传播速率 2×10^8 m/s，卫星/真空 3×10^8 m/s）。',
      '若为分组交换经过 n 段链路，画时空图：总时间 = 首分组经历各段发送与传播之和 + (分组数-1) × max(发送时延)。',
    ],
    workedExample: {
      problem: '长度 100 MB 的文件通过 100 Mb/s 链路发送，链路长 1000 km，电磁波传播速率 $2\\times 10^8$ m/s。求发送时延、传播时延及信道上的最大比特数（时延带宽积）。',
      derivation: '1. 数据长度 $L = 100 \\text{ MB} = 100 \\times 8 \\times 10^6\\text{ bit} = 8\\times 10^8\\text{ bit}$（若按 $2^{20}$ 需写明）。\n2. 发送时延 $t_{发送} = \\frac{8\\times 10^8}{100\\times 10^6} = 8\\text{ s}$。\n3. 传播时延 $t_{传播} = \\frac{1000\\times 10^3}{2\\times 10^8} = 0.005\\text{ s} = 5\\text{ ms}$。\n4. 时延带宽积 $= 0.005 \\times 100\\times 10^6 = 5\\times 10^5\\text{ bit}$。',
      answer: '发送时延 8 s，传播时延 5 ms，时延带宽积 $5\\times 10^5$ bit。',
    },
    unitReminders: ['1 Byte = 8 bit（大写 B 是字节，小写 b 是比特！）', '通信速率 1 Mb/s = 10^6 bit/s，1 kb/s = 10^3 bit/s', '1 km = 10^3 m，1 s = 10^3 ms = 10^6 μs'],
    commonMistakes: ['忘记将字节(B)乘以 8 转为比特(b)', '混淆发送时延（取决于带宽）和传播时延（取决于距离与介质速度）', '误以为提高带宽能降低传播时延'],
    matchKeywords: ['发送时延', '传播时延', '时延带宽积', '吞吐率', '吞吐量', '往返时间', 'RTT'],
  },
  {
    id: 'cn_calc_2',
    courseProfile: 'network',
    group: '七大计算专项',
    title: '2. 奈氏准则与香农公式',
    badge: '必考计算',
    scopeStatus: 'must_exam',
    allowedTypes: ['calculation', 'fill_blank', 'single_choice'],
    coreFormulas: `$$\\text{奈氏准则：} C = 2W \\log_2 V\\ (\\text{bit/s}) \\quad (\\text{理想低通信道最高码元速率 } 2W\\text{ Baud})$$
$$\\text{香农公式：} C = W \\log_2\\left(1 + \\frac{S}{N}\\right)\\ (\\text{bit/s}), \\quad \\text{SNR(dB)} = 10\\log_{10}\\left(\\frac{S}{N}\\right)$$`,
    applicabilityConditions: '无噪声/已知离散电平数 V 用奈氏准则；有高斯白噪声/已知信噪比 S/N 或 dB 用香农公式；两者同时给出时取较小值 $\\min(C_{奈氏}, C_{香农})$！',
    solvingSteps: [
      '判断已知条件：若给信噪比分贝值 dB，先反算比值 $S/N = 10^{\\text{dB}/10}$（如 30 dB → 1000，20 dB → 100）。',
      '代入香农公式算极限信息速率 $C_{香农}$；若同时给出码元状态数 $V$，再算 $C_{奈氏}=2W\\log_2 V$。',
      '若求最大可支持电平数 $V$，令 $2W\\log_2 V \\le C_{香农}$ 求解。',
    ],
    workedExample: {
      problem: '某信道带宽 $W = 3\\text{ kHz}$，信噪比为 $30\\text{ dB}$，求极限信息传输速率；若采用 16 进制码元，实际最高速率受何限制？',
      derivation: '1. 信噪比换算：$30 = 10\\log_{10}(S/N) \\Rightarrow S/N = 10^3 = 1000$。\n2. 香农极限：$C_{香农} = 3000 \\times \\log_2(1 + 1000) \\approx 3000 \\times 9.967 \\approx 29.9\\text{ kb/s}$。\n3. 奈氏极限（16电平）：$C_{奈氏} = 2 \\times 3000 \\times \\log_2 16 = 24\\text{ kb/s}$。\n4. 取较小值：实际最高速率受奈氏准则限制为 24 kb/s。',
      answer: '香农极限约 29.9 kb/s；16 电平下最高速率为 24 kb/s。',
    },
    unitReminders: ['带宽 W 单位必须是 Hz（1 kHz = 10^3 Hz，1 MHz = 10^6 Hz）', '30 dB → S/N = 1000；20 dB → 100；10 dB → 10；3 dB ≈ 2'],
    commonMistakes: ['直接把 30 dB 当成 S/N=30 代入香农公式（最常见致命错！）', '忘记奈氏准则公式里的系数 2', '题目同时给噪声和电平数时忘记取 min'],
    matchKeywords: ['奈氏', '奈奎斯特', '香农', '信噪比', '波特', '码元', 'dB'],
  },
  {
    id: 'cn_calc_3',
    courseProfile: 'network',
    group: '七大计算专项',
    title: '3. 零比特填充与字节填充',
    badge: '必考计算',
    scopeStatus: 'must_exam',
    allowedTypes: ['calculation', 'fill_blank', 'single_choice'],
    coreFormulas: `$$\\text{零比特填充（同步/HDLC/PPP）：遇连续 } 5 \\text{ 个 } 1 \\text{ 立即在其后插 } 1 \\text{ 个 } 0$$
$$\\text{PPP 字节填充（异步）：}\\texttt{7E} \\to \\texttt{7D 5E}, \\quad \\texttt{7D} \\to \\texttt{7D 5D}, \\quad (<\\texttt{20}) \\to \\texttt{7D (字节}\\oplus\\texttt{20)}$$`,
    applicabilityConditions: '同步比特流用零比特填充（防止数据中出现 01111110 伪帧界）；异步字符流用 PPP 字节填充。',
    solvingSteps: [
      '【发送端零比特填充】从左到右扫描比特串，每数满 5 个连续的 1，立刻在后面插入一个 0，然后计数器清零继续。',
      '【接收端去零】每发现 5 个连续的 1，若紧跟其后的是 0 则删除该 0；若紧跟的是 1（即 01111110）则是帧边界标志。',
      '【PPP 字节填充还原】逐字节扫描十六进制串：遇到 7D 5E 还原为 7E；遇到 7D 5D 还原为 7D（切忌把还原出的 7D 再与后面字节二次合并！）。',
    ],
    workedExample: {
      problem: '（课本 3-09 & 3-10）(1) 比特串 `0110111111111100` 经零比特填充后是什么？(2) PPP 收到十六进制数据 `7D 5E FE 27 7D 5D 7D 5D 65 7D 5E`，还原后真实数据是什么？',
      derivation: '(1) 拆解：`0110` + `11111`[插0] + `11111`[插0] + `00` → `011011111011111000`。\n(2) 成对替换：`7D 5E`→`7E`，`FE`，`27`，`7D 5D`→`7D`，`7D 5D`→`7D`，`65`，`7D 5E`→`7E` → `7E FE 27 7D 7D 65 7E`。',
      answer: '(1) `011011111011111000`；(2) `7E FE 27 7D 7D 65 7E`。',
    },
    unitReminders: ['十六进制 7E = 01111110（帧标志），7D = 01111101（转义字符）'],
    commonMistakes: ['连续 10 个 1 时只插了 1 个 0（应在每 5 个 1 后都插 0）', '字节填充还原 `7D 5D 7D 5E` 时误把前一组还原出的 7D 当作下一个转义符'],
    matchKeywords: ['零比特填充', '比特填充', '字节填充', '字符填充', '7D', '7E', 'PPP', '透明传输'],
  },
  {
    id: 'cn_calc_4',
    courseProfile: 'network',
    group: '七大计算专项',
    title: '4. CRC 校验与 FCS 计算',
    badge: '必考计算',
    scopeStatus: 'must_exam',
    allowedTypes: ['calculation', 'fill_blank', 'single_choice'],
    coreFormulas: `$$\\text{生成多项式 } G(x) \\text{ 最高次幂为 } r \\Rightarrow \\text{数据 } M \\text{ 后补 } r \\text{ 个 } 0 \\text{，做模2除法（异或）得 } r \\text{ 位余数 FCS}$$
$$\\text{发送帧} = M \\parallel \\text{FCS}$$`,
    applicabilityConditions: '数据链路层比特差错检测；注意 CRC 只能实现无比特差错接受，不能保证帧不丢失/不重复/不失序，因此**不是可靠传输**！',
    solvingSteps: [
      '把生成多项式 $G(x)$ 写成 $r+1$ 位二进制除数（缺项补 0，例如 $x^4+x+1 \\to 10011$，$r=4$）。',
      '在待发数据 $M$ 末尾追加 $r$ 个 0。',
      '执行模 2 除法：每步只要当前最高位为 1 就商 1 并与除数按位异或（XOR），最高位为 0 就商 0。',
      '最终得到恰好 $r$ 位余数（不足 $r$ 位前面补 0），即 FCS；最终发送序列为 $M + \\text{FCS}$。',
    ],
    workedExample: {
      problem: '（课本 3-07）待发数据 `1101011011`，生成多项式 $P(x)=x^4+x+1$，求余数 FCS 与发送帧。',
      derivation: '1. $P(x)=x^4+x+1 \\Rightarrow$ 除数 `10011`，$r=4$。\n2. 被除数末尾补 4 个 0：`11010110110000`。\n3. 逐位异或做模 2 除法，最终 4 位余数为 `1110`。\n4. 实际发送帧：`11010110111110`。',
      answer: 'FCS = `1110`，发送帧 = `11010110111110`。',
    },
    unitReminders: ['余数位数必须严格等于生成多项式最高次数 r（例如 x^4+x+1 必为 4 位余数，高位为 0 也必须保留！）'],
    commonMistakes: ['把模 2 减法当成十进制借位减法（模 2 运算就是异或 XOR，无借位！）', '忘记多项式缺项补 0（如 x^3+1 是 1001，不是 11）', '认为加上 CRC 后链路层就变成可靠传输（错！）'],
    matchKeywords: ['CRC', 'FCS', '循环冗余', '生成多项式', '模2除法', '帧检验序列'],
  },
  {
    id: 'cn_calc_5',
    courseProfile: 'network',
    group: '七大计算专项',
    title: '5. 子网划分、CIDR 聚合、网络地址与广播地址',
    badge: '核心大题',
    scopeStatus: 'must_exam',
    allowedTypes: ['calculation', 'fill_blank', 'single_choice'],
    coreFormulas: `$$\\text{网络地址} = \\text{IP} \\land \\text{Mask}, \\quad \\text{广播地址} = \\text{网络地址主机位全置 } 1$$
$$\\text{可用主机数} = 2^{32-n}-2, \\quad \\text{划分 } k \\text{ 个等长子网需借位 } s = \\lceil \\log_2 k \\rceil$$`,
    applicabilityConditions: 'VLSM 变长子网划分必须按主机需求**从大到小**分配；CIDR 聚合找多个前缀的最长公共二进制前缀。',
    solvingSteps: [
      '【定长划分子网】需要 $k$ 个子网 → 借位 $s=\\lceil\\log_2 k\\rceil$，新前缀 $n\'=n+s$，每子网块大小 $=2^{32-n\'}$。',
      '【求四要素】网络地址（主机位全0）、最小可分配主机（网络地址+1）、最大可分配主机（广播地址-1）、广播地址（主机位全1）。',
      '【CIDR 聚合】把所有待聚合网段有差异的那一字节展开成 8 位二进制，找从左到右完全相同的比特数即聚合前缀长度。',
    ],
    workedExample: {
      problem: '（课本 4-33）地址块 `136.23.12.64/26` 均分为 4 个等大子网，求每个子网前缀、地址数、地址块与可用主机范围。',
      derivation: '1. 划 4 个子网借 2 位：新前缀 $26+2=28$。\n2. 每个子网地址总数 $2^{32-28}=16$ 个（可用主机 14 个）。\n3. 4 个地址块：\n- 子网1：`136.23.12.64/28`（可用 .65 ~ .78，广播 .79）\n- 子网2：`136.23.12.80/28`（可用 .81 ~ .94，广播 .95）\n- 子网3：`136.23.12.96/28`（可用 .97 ~ .110，广播 .111）\n- 子网4：`136.23.12.112/28`（可用 .113 ~ .126，广播 .127）。',
      answer: '新前缀 /28，每子网 16 地址（14 可用主机），步长 16，从 .64 到 .127 均分 4 段。',
    },
    unitReminders: ['IPv4 共 32 位，4 个字节每字节 8 位；块大小在最后一字节为 2^(32-n)'],
    commonMistakes: ['忘记减 2（网络地址和广播地址不能分给主机）', 'VLSM 分配时没有按地址块大小对齐（起始地址必须是块大小的整数倍！）', 'CIDR 聚合时误把不能连续覆盖的网段强行合并'],
    matchKeywords: ['子网划分', 'CIDR', '子网掩码', '网络地址', '广播地址', '聚合', '地址块', '超网'],
  },
  {
    id: 'cn_calc_6',
    courseProfile: 'network',
    group: '七大计算专项',
    title: '6. 路由表转发与最长前缀匹配',
    badge: '核心大题',
    scopeStatus: 'must_exam',
    allowedTypes: ['calculation', 'fill_blank', 'single_choice'],
    coreFormulas: `$$\\text{逐行计算 } D \\land \\text{Mask}_i \\stackrel{?}{=} \\text{DestNet}_i \\Rightarrow \\text{多行命中取前缀长度 } n_i \\text{ 最大者！}$$`,
    applicabilityConditions: '先检查特定主机路由(/32)与直连网络，再按掩码长度从长到短匹配；均不匹配则走默认路由 `0.0.0.0/0`；无默认路由则丢弃并回 ICMP 不可达。',
    solvingSteps: [
      '把路由表各行按子网掩码前缀长度（1 的个数）从长到短排序。',
      '将目的 IP 与每一行的子网掩码逐位做按位与（AND），只需重点算掩码既非 255 也非 0 的那个字节！',
      '比较结果是否等于该行目的网络；第一条命中（即前缀最长）的对应下一跳/接口即为答案。',
    ],
    workedExample: {
      problem: '路由表含 `128.96.39.0/25 → 接口0`、`128.96.39.128/25 → 接口1`、`128.96.40.0/25 → R2`、`192.4.153.0/26 → R3`、`默认 → R4`。目的地址 `128.96.39.10` 和 `128.96.40.151` 如何转发？',
      derivation: '1. `128.96.39.10` 与 `/25`(255.255.255.128) 相与得 `128.96.39.0` → 匹配接口0（直接交付）。\n2. `128.96.40.151`（151 = 128+23）与 `/25` 相与得 `128.96.40.128` ≠ `128.96.40.0`，不匹配前三行 → 转发给默认路由 R4。',
      answer: '128.96.39.10 → 接口0；128.96.40.151 → R4。',
    },
    unitReminders: ['掩码速查：/25=.128, /26=.192, /27=.224, /28=.240, /29=.248, /30=.252'],
    commonMistakes: ['命中一条短前缀就停下来，漏看下面更长的前缀（必须选最长前缀！）', '相与运算算错临界值（如 127 与 128 相与是 0，128 与 128 相与是 128）'],
    matchKeywords: ['路由表', '最长前缀匹配', '下一跳', '默认路由', '转发表', '分组转发'],
  },
  {
    id: 'cn_calc_7',
    courseProfile: 'network',
    group: '七大计算专项',
    title: '7. TCP 序号、确认号、滑动窗口与拥塞控制',
    badge: '核心大题',
    scopeStatus: 'must_exam',
    allowedTypes: ['calculation', 'fill_blank', 'single_choice'],
    coreFormulas: `$$\\text{确认号 } ack = \\text{已连续收到最大字节序号} + 1, \\quad W_{send} = \\min(\\text{rwnd}, \\text{cwnd})$$
$$\\text{超时：}\\text{ssthresh}=\\lfloor\\text{cwnd}/2\\rfloor,\\ \\text{cwnd}=1; \\quad \\text{3个重复ACK（快恢复）：}\\text{ssthresh}=\\lfloor\\text{cwnd}/2\\rfloor,\\ \\text{cwnd}=\\text{ssthresh}$$`,
    applicabilityConditions: '慢开始阶段每 RTT 翻倍（cwnd < ssthresh）；达到 ssthresh 后进入拥塞避免每 RTT +1；注意超时与 3 个重复 ACK 的核心区别！',
    solvingSteps: [
      '【序号与确认号】每段数据占字节数 = len，发送序号 seq = 首字节号，接收端期望下一字节 = seq + len（SYN/FIN 各消耗 1 个序号，纯 ACK 不消耗序号！）。',
      '【拥塞控制轮次表】列出轮次 t、cwnd、ssthresh、所处阶段（慢开始/拥塞避免/快重传与快恢复）。',
      '当 cwnd 将跨越 ssthresh 时，下一轮直接截断到 ssthresh 并转入拥塞避免（如 cwnd=16, ssthresh=24 → 下一轮 cwnd=24，不是 32！）。',
    ],
    workedExample: {
      problem: 'TCP 初始 ssthresh = 16 MSS，cwnd = 1 MSS。在第 6 轮发生超时，之后在第 13 轮收到 3 个重复 ACK。列出前 15 轮 cwnd 变化。',
      derivation: '轮次1~5（慢开始）：1 → 2 → 4 → 8 → 16（达ssthresh）。\n轮次6（拥塞避免）：17 → 超时！ssthresh = floor(17/2)=8，cwnd=1。\n轮次7~10（慢开始）：1 → 2 → 4 → 8。\n轮次11~13（拥塞避免）：9 → 10 → 11 → 收到3重复ACK！ssthresh=floor(11/2)=5，快恢复 cwnd=5。\n轮次14~15（拥塞避免）：6 → 7。',
      answer: '轮1~15：1, 2, 4, 8, 16, 17(超时), 1, 2, 4, 8, 9, 10, 11(3ACK), 5, 6, 7。',
    },
    unitReminders: ['区分 MSS（报文段为单位）与字节（Byte）单位，若 1 MSS = 1 KB 则注意换算'],
    commonMistakes: ['把超时和 3 个重复 ACK 搞混（超时 cwnd 归 1，3 重复 ACK 快恢复 cwnd 降为 ssthresh）', '慢开始翻倍时越过 ssthresh 未截断', '忘记 SYN/FIN 消耗 1 个序号而纯 ACK 不消耗序号'],
    matchKeywords: ['TCP', '序号', '确认号', '滑动窗口', '拥塞控制', 'cwnd', 'ssthresh', '慢开始', '快恢复', 'rwnd'],
  },
];

export const NETWORK_CHOICE_SPECIALTIES: SpecialtyGuideModule[] = [
  { id: 'cn_choice_1', courseProfile: 'network', group: '八大选择题专项', title: '专项1：体系结构、交换方式与网络性能', badge: '第1章', scopeStatus: 'must_exam', allowedTypes: ['single_choice', 'true_false'], solvingSteps: ['区分电路/报文/分组交换', '熟记OSI 7层与TCP/IP 4层对应关系与PDU名称', '协议三要素：语法、语义、同步'], commonMistakes: ['把各层PDU名称（帧/分组/报文段）混用'], matchKeywords: ['交换', 'OSI', 'TCP/IP', '体系结构', '协议三要素', '吞吐', '时延'] },
  { id: 'cn_choice_2', courseProfile: 'network', group: '八大选择题专项', title: '专项2：物理层特性、编码调制与复用', badge: '第2章', scopeStatus: 'must_exam', allowedTypes: ['single_choice', 'true_false'], solvingSteps: ['机械/电气/功能/过程四大特性', '曼彻斯特编码自带时钟同步但频带加倍', 'FDM/TDM/WDM/CDMA区别与单模/多模光纤'], commonMistakes: ['混淆基带调制与带通调制'], matchKeywords: ['物理层', '曼彻斯特', '双绞线', '光纤', '复用', 'CDMA', 'ADSL'] },
  { id: 'cn_choice_3', courseProfile: 'network', group: '八大选择题专项', title: '专项3：数据链路层、PPP与CSMA/CD', badge: '第3章', scopeStatus: 'must_exam', allowedTypes: ['single_choice', 'true_false'], solvingSteps: ['封装成帧、透明传输、差错检测三大基本问题', 'CSMA/CD争用期2τ与最短帧长64B', 'PPP面向字节、无编号无确认'], commonMistakes: ['认为CRC提供可靠传输或PPP支持多点广播'], matchKeywords: ['CSMA/CD', 'PPP', 'CRC', '争用期', '最小帧长', 'MAC', '以太网'] },
  { id: 'cn_choice_4', courseProfile: 'network', group: '八大选择题专项', title: '专项4：交换机自学习、冲突域广播域与VLAN', badge: '第3章', scopeStatus: 'must_exam', allowedTypes: ['single_choice', 'true_false'], solvingSteps: ['集线器不隔离冲突域/广播域；交换机隔离冲突域不隔离广播域；VLAN和路由器双隔离', '交换机学源MAC、查目的MAC转发'], commonMistakes: ['误认为交换机隔离广播域'], matchKeywords: ['交换机', '集线器', '冲突域', '广播域', 'VLAN', '自学习', '网桥'] },
  { id: 'cn_choice_5', courseProfile: 'network', group: '八大选择题专项', title: '专项5：IP编址、分片与ARP/ICMP/NAT', badge: '第4章', scopeStatus: 'must_exam', allowedTypes: ['single_choice', 'true_false'], solvingSteps: ['熟记私有IP段：10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16', '分片可在源主机和路由器，重组仅在目的主机', 'ARP解析IP→MAC（广播请求单播响应）'], commonMistakes: ['误以为路由器会对IP分片进行重组'], matchKeywords: ['IP地址', '私有地址', '分片', 'ARP', 'ICMP', 'NAT', 'MTU'] },
  { id: 'cn_choice_6', courseProfile: 'network', group: '八大选择题专项', title: '专项6：路由协议RIP、OSPF与BGP对比', badge: '第4章', scopeStatus: 'must_exam', allowedTypes: ['single_choice', 'true_false'], solvingSteps: ['RIP：距离向量/UDP/15跳/相邻周期全表', 'OSPF：链路状态/IP/洪泛/变化时发相邻状态', 'BGP：路径向量/TCP/AS间'], commonMistakes: ['记错三者承载协议（RIP-UDP, OSPF-IP, BGP-TCP）'], matchKeywords: ['RIP', 'OSPF', 'BGP', '自治系统', '路由协议', '洪泛'] },
  { id: 'cn_choice_7', courseProfile: 'network', group: '八大选择题专项', title: '专项7：UDP/TCP对比、三次握手与流量拥塞控制', badge: '第5章', scopeStatus: 'must_exam', allowedTypes: ['single_choice', 'true_false'], solvingSteps: ['TCP 20B首部面向连接可靠字节流；UDP 8B首部无连接尽最大努力交付', '熟记三次握手SYN/ACK标志位与TIME-WAIT 2MSL意义'], commonMistakes: ['混淆流量控制(rwnd端到端)与拥塞控制(cwnd全局)'], matchKeywords: ['TCP', 'UDP', '三次握手', '四次挥手', '端口', '滑动窗口', '拥塞'] },
  { id: 'cn_choice_8', courseProfile: 'network', group: '八大选择题专项', title: '专项8：应用层协议（DNS/HTTP/FTP/SMTP/DHCP）', badge: '第6章', scopeStatus: 'high_freq', allowedTypes: ['single_choice', 'true_false'], solvingSteps: ['TCP协议：HTTP(80)/FTP(20,21)/SMTP(25)/POP3(110)/TELNET(23)', 'UDP协议：DNS(53)/DHCP(67,68)', 'FTP双连接（控制连接持久，数据连接按需建立）'], commonMistakes: ['记错FTP控制端口21与数据端口20，或误以为SMTP能直接发二进制图片'], matchKeywords: ['DNS', 'HTTP', 'FTP', 'SMTP', 'POP3', 'IMAP', 'DHCP', 'URL', 'TELNET'] },
];

export const UML_SPECIALTIES: SpecialtyGuideModule[] = [
  {
    id: 'uml_usecase',
    courseProfile: 'uml',
    group: '核心建模专项（第1-7章）',
    title: '用例图（Use Case Diagram）',
    badge: '必考画图',
    scopeStatus: 'must_exam',
    allowedTypes: ['single_choice', 'true_false', 'short_answer', 'modeling'],
    solvingSteps: [
      '确定系统边界（实线矩形框，框外为执行者 Actor，框内为用例椭圆）。',
      '识别外部执行者（人执行者与外部系统/时间执行者），排除系统内部模块。',
      '识别核心用例（动宾短语，如“借阅图书”“支付订单”）。',
      '标明关系与箭头方向：<<include>> 基用例 → 被包含用例（必执行）；<<extend>> 扩展用例 → 基用例（可选条件触发）；泛化 子 → 父（实线空心三角）。',
    ],
    commonMistakes: ['把 <<extend>> 箭头画反（记住：扩展指向基用例！）', '把数据库/系统内部类画成 Actor', '用例粒度过细画成具体函数步骤'],
    matchKeywords: ['用例图', '执行者', '参与者', 'include', 'extend', '系统边界'],
    referenceDiagram: `flowchart LR
  Customer(["顾客"]) --> UC1(["浏览商品"])
  Customer --> UC2(["提交订单"])
  UC2 -. "«include»" .-> UC3(["用户登录验证"])
  UC4(["使用优惠券"]) -. "«extend»" .-> UC2
  UC2 -. "«include»" .-> UC5(["在线支付"])
  PaySys(["第三方支付系统"]) --- UC5`,
  },
  {
    id: 'uml_class',
    courseProfile: 'uml',
    group: '核心建模专项（第1-7章）',
    title: '类图（Class Diagram）',
    badge: '必考画图',
    scopeStatus: 'must_exam',
    allowedTypes: ['single_choice', 'true_false', 'short_answer', 'modeling'],
    solvingSteps: [
      '提取名词作为候选类，三格表示：类名 / 属性(-私有 #保护 +公有) / 操作。',
      '区分六大关系：泛化(实线空三角)、实现(虚线空三角)、依赖(虚线箭头)、关联(实线)、聚合(空心菱形指向整体，部分可独立存在)、组合(实心菱形指向整体，同生共死)。',
      '两端标注精确多重性：1, 0..1, 1..*, 0..*(*)。',
    ],
    commonMistakes: ['把空心/实心菱形画在部分端（菱形永远画在整体端！）', '混淆聚合与组合的生命周期强弱', '漏标多重性或可见性符号'],
    matchKeywords: ['类图', '泛化', '实现', '聚合', '组合', '多重性', '依赖', '关联'],
    referenceDiagram: `classDiagram
  class Library {
    -name: String
    +addBook(b: Book)
  }
  class Book {
    -isbn: String
    -title: String
    -status: String
  }
  class Reader {
    -readerId: String
    -name: String
    +borrowBook(b: Book)
  }
  class BorrowRecord {
    -borrowDate: Date
    -dueDate: Date
  }
  Library "1" o-- "0..*" Book : 馆藏
  Reader "1" -- "0..*" BorrowRecord : 产生
  Book "1" -- "0..*" BorrowRecord : 被借阅`,
  },
  {
    id: 'uml_object',
    courseProfile: 'uml',
    group: '核心建模专项（第1-7章）',
    title: '对象图（Object Diagram）',
    badge: '常考辨析',
    scopeStatus: 'normal',
    allowedTypes: ['single_choice', 'true_false', 'short_answer', 'modeling'],
    solvingSteps: ['对象名格式 `对象名:类名` 且必须加下划线', '属性填写具体运行时刻的取值', '对象间连线为链(Link)，不标多重性'],
    commonMistakes: ['忘记给对象名加下划线或写出多重性'],
    matchKeywords: ['对象图', '实例', '下划线', '链', '快照'],
  },
  {
    id: 'uml_sequence',
    courseProfile: 'uml',
    group: '核心建模专项（第1-7章）',
    title: '顺序图（Sequence Diagram）',
    badge: '必考画图',
    scopeStatus: 'must_exam',
    allowedTypes: ['single_choice', 'true_false', 'short_answer', 'modeling'],
    solvingSteps: ['顶部横向排列参与交互的 Actor 与对象（边界/控制/实体类）', '垂直虚线为生命线，矩形条为激活期（控制焦点）', '按时间从上到下绘制同步消息（实线实心三角）、返回消息（虚线开放箭头）、异步消息，必要时加 alt/opt/loop 组合片段'],
    commonMistakes: ['返回消息画成实线', '对象交互顺序违背时间先后'],
    matchKeywords: ['顺序图', '序列图', '生命线', '激活条', '同步消息', '异步消息', '返回消息'],
    referenceDiagram: `sequenceDiagram
  actor U as 读者
  participant UI as 借书界面
  participant Ctrl as 借阅控制
  participant DB as 图书数据
  U->>UI: 输入图书编号
  UI->>Ctrl: requestBorrow(readerId, bookId)
  Ctrl->>DB: checkAvailable(bookId)
  DB-->>Ctrl: available=true
  Ctrl->>DB: createBorrowRecord()
  Ctrl-->>UI: 借阅成功
  UI-->>U: 显示借阅凭证`,
  },
  {
    id: 'uml_comm',
    courseProfile: 'uml',
    group: '核心建模专项（第1-7章）',
    title: '通信图 / 协作图（Communication Diagram）',
    badge: '高频对比',
    scopeStatus: 'high_freq',
    allowedTypes: ['single_choice', 'true_false', 'short_answer'],
    solvingSteps: ['与顺序图语义等价可互相转换', '强调对象间的空间链接结构，通过层级编号（1, 1.1, 1.2, 2）表示时间顺序'],
    commonMistakes: ['混淆顺序图（强调时间）与通信图（强调结构链接）的侧重点'],
    matchKeywords: ['通信图', '协作图', '合作图', '消息编号'],
  },
  {
    id: 'uml_state',
    courseProfile: 'uml',
    group: '核心建模专项（第1-7章）',
    title: '状态图（State Machine Diagram）',
    badge: '必考画图',
    scopeStatus: 'must_exam',
    allowedTypes: ['single_choice', 'true_false', 'short_answer', 'modeling'],
    solvingSteps: [
      '聚焦**单个核心业务对象**（如订单、图书、电梯、ATM卡）的完整生命周期。',
      '标出初态（实心黑圆）与终态（同心圆）及各离散状态（圆角矩形，可含 entry/do/exit 动作）。',
      '转换箭头标注格式：`触发事件 [监护条件] / 执行动作`。',
    ],
    commonMistakes: ['把多个对象的流程混画进一张状态图（多对象跨角色流程应该画活动图或顺序图！）', '忘记标初态/终态或漏写监护条件'],
    matchKeywords: ['状态图', '状态机', '迁移', '监护条件', 'entry', 'exit', '复合状态'],
    referenceDiagram: `stateDiagram-v2
  [*] --> 待支付 : 创建订单
  待支付 --> 已取消 : 超时未付 / 释放库存
  待支付 --> 待发货 : 支付成功[金额校验通过] / 扣减库存
  待发货 --> 已发货 : 商家发货 / 生成运单号
  已发货 --> 已完成 : 确认收货
  已完成 --> [*]
  已取消 --> [*]`,
  },
  {
    id: 'uml_activity',
    courseProfile: 'uml',
    group: '核心建模专项（第1-7章）',
    title: '活动图（Activity Diagram）',
    badge: '必考画图',
    scopeStatus: 'must_exam',
    allowedTypes: ['single_choice', 'true_false', 'short_answer', 'modeling'],
    solvingSteps: [
      '需要区分多部门/多角色职责时必须画**泳道（Swimlane）**。',
      '明确初态、终态、菱形判断分支（写清互斥条件）与合并。',
      '并行执行的动作必须用粗黑条（分叉 Fork / 汇合 Join）包裹！',
    ],
    commonMistakes: ['误认为活动图靠外部事件触发（活动图是动作完成后自动流转！）', '混淆分支菱形（互斥走一条）与并发分叉条（同时走多条）'],
    matchKeywords: ['活动图', '泳道', '分叉', '汇合', '并发', '对象流', '分支'],
    referenceDiagram: `flowchart TD
  S(("开始")) --> A["提交请假申请"]
  A --> D{"天数 > 3天?"}
  D -- "是" --> B1["部门经理审批"]
  B1 --> B2["总经理审批"]
  D -- "否" --> B3["直属主管审批"]
  B2 --> M{"审批通过?"}
  B3 --> M
  M -- "通过" --> F["人事归档并通知员工"]
  M -- "驳回" --> R["退回修改"]
  F --> E((("结束")))
  R --> E`,
  },
  {
    id: 'uml_component',
    courseProfile: 'uml',
    group: '仅客观题范围（第8-10章）',
    title: '组件图 / 构件图【仅单选/判断】',
    badge: '仅客观题',
    scopeStatus: 'objective_only',
    allowedTypes: ['single_choice', 'true_false'],
    solvingSteps: ['仅考概念选择/判断，禁止进入问答和建模题！', '构件分为源代码构件、二进制构件、可执行代码构件；构件图展示静态依赖与提供/需求接口'],
    commonMistakes: ['认为构件图描述硬件节点（那是部署图！）'],
    matchKeywords: ['组件图', '构件图', '构件', '接口'],
  },
  {
    id: 'uml_deployment',
    courseProfile: 'uml',
    group: '仅客观题范围（第8-10章）',
    title: '部署图 / 配置图【仅单选/判断】',
    badge: '仅客观题',
    scopeStatus: 'objective_only',
    allowedTypes: ['single_choice', 'true_false'],
    solvingSteps: ['仅考概念选择/判断，禁止进入问答和建模题！', '由三维立方体结点(Node)和通信连接组成，描述运行时硬件拓扑与构件部署分布'],
    commonMistakes: ['混淆部署图与组件图的作用范围'],
    matchKeywords: ['部署图', '配置图', '结点', '节点', '硬件'],
  },
  {
    id: 'uml_package',
    courseProfile: 'uml',
    group: '仅客观题范围（第8-10章）',
    title: '包图（Package Diagram）【仅单选/判断】',
    badge: '仅客观题',
    scopeStatus: 'objective_only',
    allowedTypes: ['single_choice', 'true_false'],
    solvingSteps: ['仅考概念选择/判断，禁止进入问答和建模题！', '包是逻辑分组机制（无实例），包间主要是依赖/import/access关系，设计原则是避免循环依赖'],
    commonMistakes: ['误认为包有运行时实例（类有实例，包没有实例！）'],
    matchKeywords: ['包图', '分组机制', '循环依赖', '命名空间'],
  },
];

export const STL_SPECIALTIES: SpecialtyGuideModule[] = [
  { id: 'stl_read', courseProfile: 'stl', group: '核心得分专项', title: '1. 程序阅读写结果（40分大头）', badge: '核心40分', scopeStatus: 'must_exam', allowedTypes: ['code_reading'], solvingSteps: ['先看类模板/函数模板特化匹配哪一个版本', '追踪迭代器指向位置、容器元素有序性（set/map自动按键升序！）', '注意 map[k] 访问不存在键时自动插入 0 / 默认值', '注意 cout 空格、换行符与流迭代器的分隔符'], commonMistakes: ['忽略 set/map 的红黑树自动排序与去重', '看漏 traits 特化或静态变量状态累加', '混淆 ++it 与 it++ 或 substr(pos, len) 第二个参数'], matchKeywords: ['运行结果', '输出结果', '程序阅读', 'cout'] },
  { id: 'stl_fill', courseProfile: 'stl', group: '核心得分专项', title: '2. 程序填空题', badge: '高频必考', scopeStatus: 'must_exam', allowedTypes: ['code_fill'], solvingSteps: ['检查模板声明 `template<typename T>` 与依赖类型前缀 `typename`', '检查迭代器区间左闭右开 `[begin(), end())`', '检查仿函数适配器（bind2nd/not1）所需基类及 `const` 修饰'], commonMistakes: ['漏写 `typename` 导致依赖类型编译错误', '仿函数 `operator()` 漏写 `const`'], matchKeywords: ['填空', '补全', 'traits', 'typename'] },
  { id: 'stl_debug', courseProfile: 'stl', group: '核心得分专项', title: '3. 代码纠错与陷阱辨析', badge: '防丢分', scopeStatus: 'high_freq', allowedTypes: ['single_choice', 'code_reading', 'code_fill'], solvingSteps: ['检查迭代器失效：vector erase/push_back 后旧迭代器失效，正确写法 `it = v.erase(it)`', '检查非随机访问迭代器（list/set/map）误用 `it + 2` 或 `it1 - it2`', '检查 set 迭代器只读不可写 `*it = x`'], commonMistakes: ['在 for 循环中直接 `v.erase(it); ++it;` 导致跳删或未定义行为'], matchKeywords: ['迭代器失效', 'erase', '只读', '错误', '下标'] },
  { id: 'stl_container', courseProfile: 'stl', group: '知识专题', title: '4. 容器选型与综合对比', badge: '选择题重点', scopeStatus: 'must_exam', allowedTypes: ['single_choice'], solvingSteps: ['随机访问+尾部增删→vector；头尾增删→deque；任意位置频繁插删→list', '去重有序→set；键值对/通讯录→map；优先极值→priority_queue', '区分集合相等（无序）与序列相等（有序）'], commonMistakes: ['把电话通讯录选成 vector 而非 map/multimap'], matchKeywords: ['vector', 'deque', 'list', 'set', 'map', '容器', 'assign'] },
  { id: 'stl_algo', courseProfile: 'stl', group: '知识专题', title: '5. 非变异算法与 copy 应用', badge: '第8-9章', scopeStatus: 'must_exam', allowedTypes: ['single_choice', 'code_reading', 'code_fill'], solvingSteps: ['掌握 for_each, find, find_if, find_end, count, count_if, search, equal, mismatch', '明确 find_end 找子序列最后一次出现，search 找第一次出现', '掌握 `copy(v.begin(), v.end(), ostream_iterator<int>(cout, " "))`'], commonMistakes: ['混淆 find_end 与 search 返回位置'], matchKeywords: ['find_end', 'find_if', 'count_if', 'search', 'copy', 'for_each', 'equal'] },
  { id: 'stl_traits', courseProfile: 'stl', group: '知识专题', title: '6. 模板特化与 Traits 类型萃取', badge: '第2章核心', scopeStatus: 'must_exam', allowedTypes: ['single_choice', 'code_reading', 'code_fill'], solvingSteps: ['三步法：① 空基本模板 `template<class T> struct Traits{};` ② 对具体类型显式特化 `template<> struct Traits<A>{ typedef ...; };` ③ 统一模板接口中使用 `typename Traits<T>::type`'], commonMistakes: ['全特化漏写 `template<>` 或外部漏写 `typename`'], matchKeywords: ['traits', '萃取', '特化', 'template', '运算符重载'] },
  { id: 'stl_iter', courseProfile: 'stl', group: '知识专题', title: '7. 迭代器与输入输出流 / string', badge: '第3-5章', scopeStatus: 'must_exam', allowedTypes: ['single_choice', 'code_reading', 'code_fill'], solvingSteps: ['get 保留换行符，getline 丢弃换行符；fail 后需 clear() 恢复', 'stringstream 拆分/拼接不同类型数据', 'string 的 insert / replace / substr(pos, len) / find / find_first_of'], commonMistakes: ['把 `substr(pos, len)` 误当成 `[start, end)`'], matchKeywords: ['getline', 'get', 'stringstream', 'istream_iterator', 'ostream_iterator', 'substr', 'replace', 'insert'] },
  { id: 'stl_prog', courseProfile: 'stl', group: '核心得分专项', title: '8. 综合编程题（30分大头）', badge: '核心30分', scopeStatus: 'must_exam', allowedTypes: ['programming'], solvingSteps: ['集合子集/补集：利用 set 有序性结合 `includes`、`set_difference` 或双指针遍历', 'gcd 欧几里得算法：`int gcd(int a,int b){ return b==0?a:gcd(b,a%b); }`', '善用自定义仿函数 + STL 容器/算法写出整洁可验证代码'], commonMistakes: ['忘记 `#include <algorithm>` / `<iterator>` / `<sstream>` 或集合输出顺序未考虑'], matchKeywords: ['编程', '补集', '子集', 'gcd', '集合'] },
];

export const XI_SPECIALTIES: SpecialtyGuideModule[] = [
  {
    id: 'xi_short',
    courseProfile: 'xisixiang',
    group: '核心提分专项',
    title: '1. 高频简答题背诵（30分）',
    badge: '必背30分',
    scopeStatus: 'must_exam',
    allowedTypes: ['short_answer'],
    solvingSteps: ['严格聚焦导论及第1～12章（第13～17章不出大题！）', '每道题先背“骨架关键词（一二三四）”，再展开成考场精简句', '答满采分点：总起定位句 + 分点编号（1. 2. 3.）+ 简短收束'],
    commonMistakes: ['要点漏项（如中国式现代化 5 个中国特色少写一条直接扣分）', '张冠李戴（把“十个明确”的定位写成“十四个坚持”）'],
    matchKeywords: ['简答', '两个结合', '十个明确', '五位一体', '中国式现代化', '新发展理念', '全过程人民民主', '依法治国'],
  },
  {
    id: 'xi_material',
    courseProfile: 'xisixiang',
    group: '核心提分专项',
    title: '2. 材料分析专项（30分·1题2问）',
    badge: '必考30分',
    scopeStatus: 'must_exam',
    allowedTypes: ['material_analysis'],
    solvingSteps: [
      '【第一步：审设问定章节】先看第(1)(2)问的关键词，精准锁定课本对应章节（如高质量发展/科教兴国/中国式现代化/全过程人民民主/生态文明）。',
      '【第二步：提取材料线索】划出材料中的事实、数据、政策举措，与课本理论点一一连线。',
      '【第三步：理论+材料双结合】采用“总论点 +（课本核心表述 + 结合材料具体体现）× 3~4 点 + 青年/实践总结”四段式作答！',
    ],
    commonMistakes: ['只抄材料不写课本理论（得分不及格）', '只默写课本理论完全不结合材料（扣掉 30%~40% 材料分析分）'],
    matchKeywords: ['材料分析', '结合材料', '谈谈你对'],
  },
  {
    id: 'xi_keywords',
    courseProfile: 'xisixiang',
    group: '记忆强化工具',
    title: '3. 高频“最/核心/首要/根本”精准表述对照',
    badge: '单选40分',
    scopeStatus: 'must_exam',
    allowedTypes: ['single_choice'],
    solvingSteps: [
      '最本质特征 / 最大优势：中国共产党领导',
      '首要任务（全面建设社会主义现代化国家）：高质量发展',
      '根本政治立场：人民立场；发展的根本目的：增进民生福祉',
      '育人根本：立德；基础性、战略性支撑：教育、科技、人才',
      '决定当代中国前途命运的关键一招：改革开放',
      '跳出历史周期率第二个答案：勇于自我革命',
      '更基础、更广泛、更深厚的自信：文化自信',
      '最广泛、最真实、最管用：全过程人民民主',
    ],
    commonMistakes: ['单选题最爱把“首要任务/根本目的/本质要求/最大优势”互相调换设陷阱！'],
    matchKeywords: ['最本质', '最大优势', '首要任务', '根本', '关键一招', '第二'],
  },
  {
    id: 'xi_compare',
    courseProfile: 'xisixiang',
    group: '记忆强化工具',
    title: '4. 易混淆概念对比与答题模板',
    badge: '防丢分',
    scopeStatus: 'high_freq',
    allowedTypes: ['single_choice', 'short_answer'],
    solvingSteps: [
      '十个明确（主体内容/四梁八柱） vs 十四个坚持（基本方略/实践要求） vs 六个必须坚持（世界观方法论）',
      '总体国家安全观：人民安全为宗旨、政治安全为根本、经济安全为基础',
      '第一生产力（科技） vs 第一资源（人才） vs 第一动力（创新）',
      '五位一体（经济/政治/文化/社会/生态总体布局） vs 四个全面（1个战略目标 + 3个战略举措）',
    ],
    commonMistakes: ['把“四个全面”中的“全面建成小康社会”写错（现已更新为“全面建设社会主义现代化国家”！）'],
    matchKeywords: ['对比', '混淆', '十个明确', '十四个坚持', '四个全面', '总体国家安全观'],
  },
];

export const OPTIMIZATION_SPECIALTIES: SpecialtyGuideModule[] = [
  {
    id: 'opt_convex',
    courseProfile: 'optimization',
    group: '五大核心专题',
    title: '1. 凸性、最优性条件与次梯度',
    badge: '模块01·必考',
    scopeStatus: 'must_exam',
    allowedTypes: ['short_answer', 'calculation', 'proof'],
    coreFormulas: `$$f(tx+(1-t)y) \\le tf(x)+(1-t)f(y),\\quad f(y)\\ge f(x)+\\nabla f(x)^\\top(y-x),\\quad \\nabla^2 f(x)\\succeq 0$$
$$\\text{约束最优性：}\\nabla f(x^*)^\\top(x-x^*)\\ge 0\\ (\\forall x\\in\\mathcal{X}),\\quad \\text{不可微最优性：}0\\in\\partial f(x^*)$$`,
    applicabilityConditions: '一阶/二阶判据要求定义域为开凸集且二阶连续可微；约束一阶充要条件要求目标函数可微且凸、可行域 X 非空凸集。',
    solvingSteps: [
      '定义法证凸性：任取 x, y 与 t∈[0,1]，令 z=tx+(1-t)y，利用三角不等式、配方法或半正定二次型比较 f(z) 与 tf(x)+(1-t)f(y)。',
      '反证法证局部极小=全局极小：假设存在 y 使 f(y)<f(x*)，取连线 z=(1-t)x*+ty 并令 t 足够小落入局部 ε-球内导矛盾。',
      '求次微分 ∂f(x)：可微点直接唯一等于梯度；不可微折点用全局仿射下界 f(y)≥f(x)+gᵀ(y-x) 分左右两侧限定 g 的区间。',
    ],
    commonMistakes: [
      '证明 Jensen 不等式归纳法时漏掉讨论 s=1-α=0 的边界情形',
      '忘记“可微函数梯度为零”在非凸时未必是全局极小（反例 f(x)=-x² 在 0 处是极大点）',
      '约束边界最优点误以为必须满足 ∇f(x*)=0',
    ],
    matchKeywords: ['凸集', '凸函数', 'Jensen', '局部极小', '一阶判据', '二阶判据', '最优性条件', '次梯度', '次微分', '一范数', '下水平集'],
  },
  {
    id: 'opt_gd',
    courseProfile: 'optimization',
    group: '五大核心专题',
    title: '2. 梯度下降、L-光滑性与收敛分析',
    badge: '模块02·必考',
    scopeStatus: 'must_exam',
    allowedTypes: ['short_answer', 'calculation', 'proof'],
    coreFormulas: `$$f(y)\\le f(x)+\\nabla f(x)^\\top(y-x)+\\frac{L}{2}\\|y-x\\|^2 \\iff \\|\\nabla f(y)-\\nabla f(x)\\|\\le L\\|y-x\\|\\ (\\text{凸可微})$$
$$x_{k+1}=(I-\\gamma Q)x_k \\implies \\text{稳定收敛步长 } 0<\\gamma<\\frac{2}{\\lambda_{\\max}(Q)}$$
$$\\text{充分下降（步长 }1/L\\text{）：}f(x_{k+1})\\le f(x_k)-\\frac{1}{2L}\\|\\nabla f(x_k)\\|^2$$`,
    applicabilityConditions: '充分下降引理只要求 L-光滑（不要求凸函数！）；正定二次型收敛域取决于最大特征值 λ_max。',
    solvingSteps: [
      '二次型步长稳定性：在 Q 的特征基下分解误差 c_i^+ = (1-γλ_i)c_i，要求对所有 i 有 |1-γλ_i|<1，解得 0<γ<2/λ_max。',
      '充分下降与望远镜求和：把 d=-g/L 代入 L-光滑二次上界，再从 k=0 到 T-1 累加消去中间项 f(x_k)。',
      '具体函数梯度下降计算：先求梯度，写出坐标递推式并整理成到最优点误差的等比收缩形式以便检验。',
    ],
    commonMistakes: [
      '误以为步长取到边界 γ=2/λ_max 时也收敛（实际在最大特征值方向等幅振荡不收敛）',
      '误以为充分下降引理需要凸性假设',
      '望远镜求和下标写成 k=1..T 导致常数或端点错位',
    ],
    matchKeywords: ['梯度下降', '光滑', 'Lipschitz', '最大特征值', '充分下降', '发散', '步长', '二次上界'],
  },
  {
    id: 'opt_constrained',
    courseProfile: 'optimization',
    group: '五大核心专题',
    title: '3. 约束与复合优化（投影 / 近端 / Frank-Wolfe）',
    badge: '模块03·必考',
    scopeStatus: 'must_exam',
    allowedTypes: ['short_answer', 'calculation', 'proof'],
    coreFormulas: `$$\\Pi_{\\mathcal{X}}(y)=\\arg\\min_{z\\in\\mathcal{X}}\\frac{1}{2}\\|z-y\\|^2,\\quad (x-p)^\\top(y-p)\\le 0,\\quad \\|x-p\\|^2+\\|y-p\\|^2\\le\\|x-y\\|^2$$
$$\\operatorname{prox}_{\\gamma h}(z)=\\arg\\min_u\\left\\{h(u)+\\frac{1}{2\\gamma}\\|u-z\\|^2\\right\\}$$
$$\\text{FW: } s_k\\in\\arg\\min_{u\\in\\mathcal{X}}\\nabla f(x_k)^\\top u,\\quad x_{k+1}=(1-\\gamma_k)x_k+\\gamma_k s_k$$`,
    applicabilityConditions: '欧氏投影与钝角不等式要求 X 非空闭凸集；Frank-Wolfe 要求 X 非空紧凸集且 0≤γ_k≤1 保证凸组合可行。',
    solvingSteps: [
      '证投影钝角与平方不等式：对 φ(z)=½‖z-y‖² 在投影点 p 写约束一阶最优性条件，再展开 ‖(x-p)-(y-p)‖²。',
      '区间投影轨迹判别：以无约束极小点为中心作平移 z=x-x*，写成 z^+=clip(az)，利用 |a|<1 时不触发截断呈等比、反推初值是否越界来判定不可达轨迹！',
      'L1 单位球 LMO：由 Hölder 不等式 gᵀs ≥ -‖g‖_∞ ‖s‖_1 ≥ -‖g‖_∞，取绝对值最大坐标 j 置 s*=-sign(g_j)e_j。',
    ],
    commonMistakes: [
      '把强投影平方不等式误当普通三角不等式（注意每一项都有平方！）',
      '轨迹题只看后几步成等比而忘记反推 x_0 是否落在可行域 [1,3] 内',
      '混淆示性函数在集合外取 +∞ 而非 1',
    ],
    matchKeywords: ['投影', '钝角不等式', '近端', 'prox', '示性函数', 'Frank-Wolfe', 'LMO', '复合优化'],
  },
  {
    id: 'opt_sgd',
    courseProfile: 'optimization',
    group: '五大核心专题',
    title: '4. 随机梯度下降（无偏性与小批量方差）',
    badge: '模块04·必考',
    scopeStatus: 'must_exam',
    allowedTypes: ['short_answer', 'proof', 'calculation'],
    coreFormulas: `$$f(x)=\\frac{1}{n}\\sum_{i=1}^n f_i(x),\\quad \\mathbb{E}[\\nabla f_i(x)\\mid x]=\\nabla f(x)$$
$$G=\\frac{1}{m}\\sum_{j=1}^m g_j \\implies \\mathbb{E}\\|G-\\mu\\|^2 = \\frac{1}{m}\\mathbb{E}\\|g_1-\\mu\\|^2 = \\frac{\\mathbb{E}\\|g_1\\|^2-\\|\\mu\\|^2}{m}\\le \\frac{B^2}{m}$$`,
    applicabilityConditions: '小批量方差按 1/m 缩小的关键前提是 m 个随机梯度独立同分布（i.i.d.）且无偏。',
    solvingSteps: [
      '证无偏性：固定当前点 x，写出条件期望按等概率 1/n 求和等于全梯度 ∇f(x)。',
      '证小批量均方误差上界：记中心化误差 e_j=g_j-μ，展开 ‖∑e_j‖² 时由独立性与零均值消去所有 j≠k 交叉项，再用 𝔼‖g_1-μ‖²=𝔼‖g_1‖²-‖μ‖²≤B²。',
      '反例题：若 m 个样本只是复制同一次抽样（完全相关），G=g_1，均方误差完全不随 m 缩小。',
    ],
    commonMistakes: [
      '误以为随机梯度无偏就意味着每一步目标函数值都严格下降',
      '展开方差上界时漏写交叉项为零的理由（独立性 + 零均值）',
    ],
    matchKeywords: ['随机梯度', 'SGD', '无偏', '小批量', '方差', '均方误差', '独立同分布', '二阶矩'],
  },
  {
    id: 'opt_second_order',
    courseProfile: 'optimization',
    group: '五大核心专题',
    title: '5. 牛顿法、拟牛顿法与预条件梯度下降',
    badge: '模块05·必考',
    scopeStatus: 'must_exam',
    allowedTypes: ['short_answer', 'calculation', 'proof'],
    coreFormulas: `$$\\text{牛顿法：}H_k d_k=-g_k,\\ x_{k+1}=x_k-H_k^{-1}g_k;\\quad \\text{割线条件：}H_k s_k=y_k\\ (\\text{或 } B_k y_k=s_k)$$
$$\\text{变量替换 }x=Ry:\\ \\nabla g(y)=R^\\top\\nabla f(Ry) \\implies x_{k+1}=x_k-\\eta (RR^\\top)\\nabla f(x_k),\\ P=RR^\\top$$`,
    applicabilityConditions: '牛顿法要求局部二次模型 Hessian 正定才能保证求解的是模型极小点；可逆但不定/负定时可能一步跳到鞍点或极大点。',
    solvingSteps: [
      '二次型牛顿一步到位：对 f(x)=½xᵀMx-qᵀx+c 算出 ∇f=Mx-q, ∇²f=M，代入 x^+=x-M⁻¹(Mx-q)=M⁻¹q 与初值无关。',
      '一维牛顿法分析（如 x³/3-rx）：写出 x^+=½(x+r/x)，依次证明保号性、第一步后由 AM-GM 得 |x_k|≥√r、单调不增且有下界故极限满足 2a=a+r/a 得 a=√r。',
      '变量替换推导预条件：先链式法则求 ∇g(y)=Rᵀ∇f(Ry)，在 y 空间走梯度步，再两边左乘 R 还原到 x 空间得 P=RRᵀ。',
    ],
    commonMistakes: [
      '拟牛顿法混淆近似 Hessian（Hs=y, Hd=-g）与近似逆 Hessian（By=s, d=-Bg）的两组公式',
      '忽略非正定二次型（如 f(x)=-x²）牛顿法一步跳到极大点',
      '变量替换链式法则漏掉转置 Rᵀ 导致把预条件矩阵误写成 R² 或 RᵀR',
    ],
    matchKeywords: ['牛顿法', '拟牛顿', '割线条件', '预条件', '变量替换', '三次函数', 'AM-GM'],
  },
];

export function getSpecialtiesForProfile(profile: CourseProfileKey): SpecialtyGuideModule[] {
  switch (profile) {
    case 'network':
      return [...NETWORK_CALC_SPECIALTIES, ...NETWORK_CHOICE_SPECIALTIES];
    case 'uml':
      return UML_SPECIALTIES;
    case 'stl':
      return STL_SPECIALTIES;
    case 'xisixiang':
      return XI_SPECIALTIES;
    case 'optimization':
      return OPTIMIZATION_SPECIALTIES;
    default:
      return [];
  }
}

/**
 * Curated, verified starter question packs grounded strictly in the teacher materials (`整理好的资料/`).
 * These can be imported idempotently (by stem_hash dedupe) without spending any AI quota!
 */
export const CURATED_PACKS: Record<Exclude<CourseProfileKey, 'generic'>, CuratedQuestionSeed[]> = {
  network: [
    {
      type: 'calculation',
      difficulty: 'medium',
      stem: '某主机向另一主机发送长度为 $10^7\\text{ bit}$ 的数据块，链路带宽为 $100\\text{ Mb/s}$，两主机间链路长度为 $2000\\text{ km}$，信号传播速率为 $2\\times 10^8\\text{ m/s}$。忽略处理和排队时延，求：(1) 发送时延；(2) 传播时延；(3) 该链路的时延带宽积。',
      answer: '(1) 发送时延 $0.1\\text{ s}$ ($100\\text{ ms}$)；(2) 传播时延 $0.01\\text{ s}$ ($10\\text{ ms}$)；(3) 时延带宽积 $10^6\\text{ bit}$。',
      rubric: ['发送时延公式与计算正确 (2.5分)', '传播时延单位换算与计算正确 (2.5分)', '时延带宽积公式与结果正确 (2.5分)'],
      explanation: '1. $t_{发送}=\\frac{10^7}{100\\times 10^6}=0.1\\text{ s}=100\\text{ ms}$。\n2. $t_{传播}=\\frac{2000\\times 10^3}{2\\times 10^8}=0.01\\text{ s}=10\\text{ ms}$。\n3. $\\text{时延带宽积}=0.01\\times 100\\times 10^6=10^6\\text{ bit}$。',
      knowledgePoints: ['计算机网络性能指标与时延计算'],
      sourceBasis: '计网第1章课本重点 1.6 与计网复习.docx',
      commonMistake: 'km 忘记乘 1000 或 Mb/s 换算错位',
      specialtyTag: 'cn_calc_1',
      textbookRef: '第1章 1.6',
    },
    {
      type: 'calculation',
      difficulty: 'medium',
      stem: '某有噪通信信道带宽 $W = 4\\text{ kHz}$，信噪比为 $30\\text{ dB}$。(1) 求该信道的极限信息传输速率；(2) 若采用 8 种不同幅度的离散码元传输，问实际最高数据传输速率为多少？',
      answer: '(1) 约 $39.87\\text{ kb/s}$；(2) $24\\text{ kb/s}$。',
      rubric: ['正确将 30 dB 换算为 S/N = 1000 (2分)', '香农公式计算约 39.87 kb/s (3分)', '奈氏准则算得 24 kb/s 并取 min 得出结论 (2.5分)'],
      explanation: '1. $30 = 10\\log_{10}(S/N) \\Rightarrow S/N = 1000$。\n2. 香农极限：$C_1 = 4000\\log_2(1+1000) \\approx 4000\\times 9.967 \\approx 39.87\\text{ kb/s}$。\n3. 奈氏极限：$C_2 = 2\\times 4000\\log_2 8 = 24000\\text{ bit/s} = 24\\text{ kb/s}$。\n4. 实际最高速率 $\\min(39.87, 24) = 24\\text{ kb/s}$。',
      knowledgePoints: ['奈氏准则与香农公式'],
      sourceBasis: '计网第2章 2.2.3 重点',
      commonMistake: '把 30 dB 直接代入 S/N=30',
      specialtyTag: 'cn_calc_2',
      textbookRef: '第2章 2.2.3',
    },
    {
      type: 'calculation',
      difficulty: 'medium',
      stem: '（1）PPP 协议采用同步传输传送比特串 `0110111111111100`，经零比特填充后变成什么比特串？\n（2）若异步传输收到 PPP 数据字段十六进制序列为 `7D 5E FE 27 7D 5D 7D 5D 65 7D 5E`，还原后的原始数据是什么？',
      answer: '（1）`011011111011111000`；（2）`7E FE 27 7D 7D 65 7E`。',
      rubric: ['每连续5个1后插0，第1问全对 (4分)', '正确还原7D 5E→7E与7D 5D→7D且不二次转义 (3.5分)'],
      explanation: '（1）遇到前 5 个 1 插 0，再遇后 5 个 1 再插 0：`0110` + `111110` + `111110` + `00`。\n（2）按转义对逐一还原：`7D 5E`→`7E`，`7D 5D`→`7D`，其余原样保留。',
      knowledgePoints: ['数据链路层封装成帧与透明传输'],
      sourceBasis: '课本习题 3-09 / 3-10（老师复习文档原题）',
      commonMistake: '连续10个1只插了一个0，或还原7D 5D后误二次转义',
      specialtyTag: 'cn_calc_3',
      textbookRef: '第3章 3.1-3.2',
    },
    {
      type: 'calculation',
      difficulty: 'medium',
      stem: '要发送的数据为 `1101011011`，采用 CRC 生成多项式 $P(x)=x^4+x+1$。(1) 求应添加到数据后面的余数 FCS 及最终发送帧；(2) 若传输中最后一位变成 0（变为 `1101011010`），接收端能否发现？(3) 使用 CRC 后链路层是否就是可靠传输？',
      answer: '(1) 余数 FCS = `1110`，发送帧 = `11010110111110`；(2) 能发现（模2除余数非0）；(3) 否，CRC 只保证无比特差错接受，不能防止帧丢失、重复和失序。',
      rubric: ['除数10011与补4个0正确 (2分)', '模2除法余数1110与发送帧正确 (3.5分)', '差错判断与可靠传输结论正确 (2分)'],
      explanation: '$P(x)=x^4+x+1$ 对应 `10011` ($r=4$)。被除数 `11010110110000` 模 2 除以 `10011` 得 4 位余数 `1110`。任何单比特错因 $x^k$ 不能被含 2 项以上的 $P(x)$ 整除而必被检出。',
      knowledgePoints: ['差错检测与CRC循环冗余检验'],
      sourceBasis: '课本习题 3-07（老师复习文档原题）',
      commonMistake: '把模2除法做成普通借位减法',
      specialtyTag: 'cn_calc_4',
      textbookRef: '第3章 3.1.3',
    },
    {
      type: 'calculation',
      difficulty: 'medium',
      stem: '某单位分配到地址块 `136.23.12.64/26`，需均分为 4 个一样大的子网。试求：(1) 每个子网网络前缀长度；(2) 每个子网地址总数及可用主机数；(3) 4 个子网各自的地址块；(4) 第 1 个和第 4 个子网可分配的最小与最大主机 IP。',
      answer: '(1) /28；(2) 16 个地址，14 个可用主机；(3) `136.23.12.64/28`、`.80/28`、`.96/28`、`.112/28`；(4) 第1子网 `.65 ~ .78`，第4子网 `.113 ~ .126`。',
      rubric: ['借2位得/28与地址数正确 (2分)', '4个子网地址块正确 (3分)', '最小/最大可用主机排除网络与广播地址正确 (2.5分)'],
      explanation: '分 4 个子网借 $\\log_2 4=2$ 位，前缀 $26+2=28$，步长 $2^{32-28}=16$。每段首地址为网络地址、末地址为广播地址，中间 14 个分配给主机。',
      knowledgePoints: ['IP地址、子网划分与CIDR聚合'],
      sourceBasis: '课本习题 4-33（老师复习文档原题）',
      commonMistake: '把网络地址或广播地址算作可用主机地址',
      specialtyTag: 'cn_calc_5',
      textbookRef: '第4章 4.2',
    },
    {
      type: 'calculation',
      difficulty: 'medium',
      stem: '某路由器路由表如下：\n| 目的网络 | 子网掩码 | 下一跳 |\n|---|---|---|\n| 128.96.39.0 | 255.255.255.128 | 接口 0 |\n| 128.96.39.128 | 255.255.255.128 | 接口 1 |\n| 128.96.40.0 | 255.255.255.128 | R2 |\n| 192.4.153.0 | 255.255.255.192 | R3 |\n| 默认 | 0.0.0.0 | R4 |\n\n现有 4 个分组目的地址分别为：(1) `128.96.39.10` (2) `128.96.40.12` (3) `128.96.40.151` (4) `192.4.153.90`，分别求它们的下一跳。',
      answer: '(1) 接口 0；(2) R2；(3) R4；(4) R4。',
      rubric: ['(1) 与 .128 相与得 .0 → 接口 0 (1.5分)', '(2) 与 .128 相与得 .0 → R2 (2分)', '(3) 与 .128 相与得 .128 不匹配 → 默认 R4 (2分)', '(4) 90 与 192(11000000) 相与得 64 ≠ 0 → 默认 R4 (2分)'],
      explanation: '按位与检验：90 = `01011010`，192 = `11000000`，相与为 `01000000` = 64 ≠ 0，故 `192.4.153.90` 不属于 `192.4.153.0/26`，走默认路由 R4。',
      knowledgePoints: ['路由表分组转发与最长前缀匹配'],
      sourceBasis: '课本习题 4-18（老师复习文档原题）',
      commonMistake: '第(4)问误以为 90 在 192.4.153.0/26 内（/26 仅覆盖 0~63！）',
      specialtyTag: 'cn_calc_6',
      textbookRef: '第4章 4.2.5',
    },
    {
      type: 'calculation',
      difficulty: 'hard',
      stem: '某 TCP 连接以 MSS 为单位计数，初始慢开始门限 `ssthresh = 8`，初始 `cwnd = 1`。假设在第 5 轮传输时收到 3 个重复 ACK（启用快重传与快恢复），在第 9 轮传输时发生超时。请写出第 1 轮到第 12 轮每一轮的 `cwnd` 数值及所处拥塞控制阶段。',
      answer: '轮1:1(慢开始), 轮2:2(慢开始), 轮3:4(慢开始), 轮4:8(拥塞避免), 轮5:9(收到3ACK→ssthresh=4,快恢复cwnd=4), 轮6:5(拥塞避免), 轮7:6, 轮8:7, 轮9:8(超时→ssthresh=4,cwnd=1), 轮10:2(慢开始), 轮11:4(达ssthresh转拥塞避免), 轮12:5。',
      rubric: ['轮1~5慢开始转拥塞避免准确 (2.5分)', '轮5快恢复 ssthresh=4, cwnd=4 准确 (2.5分)', '轮9超时 ssthresh=4, cwnd=1 及后续恢复准确 (2.5分)'],
      explanation: '3 个重复 ACK 触发快恢复：`ssthresh = floor(9/2) = 4`, `cwnd = 4` 并直接进入拥塞避免每次 +1；超时则 `ssthresh = floor(8/2) = 4`, `cwnd = 1` 重新慢开始。',
      knowledgePoints: ['TCP拥塞控制（慢开始、拥塞避免、快重传、快恢复）'],
      sourceBasis: '计网第5章 5.8 核心必考题型',
      commonMistake: '3个重复ACK误把cwnd降为1，或超时误把cwnd降为ssthresh',
      specialtyTag: 'cn_calc_7',
      textbookRef: '第5章 5.8',
    },
    {
      type: 'single_choice',
      difficulty: 'easy',
      stem: '以下关于路由选择协议 RIP、OSPF 和 BGP 所使用的传输层/网络层封装协议对应正确的是（ ）。',
      options: ['A. RIP-TCP, OSPF-UDP, BGP-IP', 'B. RIP-UDP, OSPF-IP, BGP-TCP', 'C. RIP-IP, OSPF-TCP, BGP-UDP', 'D. RIP-UDP, OSPF-TCP, BGP-IP'],
      answer: 'B',
      explanation: 'RIP 使用 UDP（端口520），OSPF 直接封装在 IP 数据报中（协议号89），BGP 使用 TCP（端口179）保证可靠传输。',
      knowledgePoints: ['路由选择协议RIP、OSPF与BGP'],
      sourceBasis: '计网对比＆总结.docx',
      commonMistake: '混淆 OSPF（直接用 IP）和 BGP（用 TCP）',
      specialtyTag: 'cn_choice_6',
      textbookRef: '第4章 4.5',
    },
    {
      type: 'true_false',
      difficulty: 'easy',
      stem: '以太网交换机可以隔离冲突域，也可以隔离广播域。',
      options: ['正确', '错误'],
      answer: '错误',
      explanation: '普通以太网交换机每个端口是一个独立冲突域，但所有端口默认同属一个广播域；只有 VLAN 或路由器才能隔离广播域。',
      knowledgePoints: ['以太网交换机、冲突域广播域与VLAN'],
      sourceBasis: '计网对比＆总结.docx',
      commonMistake: '把交换机和路由器的广播域隔离能力记混',
      specialtyTag: 'cn_choice_4',
      textbookRef: '第3章 3.4',
    },
    {
      type: 'fill_blank',
      difficulty: 'easy',
      stem: 'TCP 固定首部长度为 ______ 字节，UDP 首部长度为 ______ 字节；HTTP 默认使用 TCP 的 ______ 端口，DNS 主要使用 UDP 的 ______ 端口。',
      answer: '20; 8; 80; 53',
      explanation: 'TCP 固定首部 20 字节，UDP 首部 8 字节，HTTP 默认端口 80，DNS 默认端口 53。',
      knowledgePoints: ['运输层概述、端口与UDP协议', '应用层核心协议（DNS、HTTP、FTP、SMTP、DHCP）'],
      sourceBasis: '计网对比＆总结.docx',
      commonMistake: '记混首部字节数或端口号',
      specialtyTag: 'cn_choice_7',
      textbookRef: '第5-6章',
    },
  ],

  uml: [
    {
      type: 'single_choice',
      difficulty: 'easy',
      stem: '在 UML 用例图中，若用例 A 的执行总是必须包含用例 B 的行为，则 A 与 B 之间的关系和箭头方向应为（ ）。',
      options: ['A. <<include>>，虚线箭头从 B 指向 A', 'B. <<include>>，虚线箭头从 A 指向 B', 'C. <<extend>>，虚线箭头从 A 指向 B', 'D. <<extend>>，虚线箭头从 B 指向 A'],
      answer: 'B',
      explanation: '包含关系 `<<include>>` 表示基用例(A)必须执行被包含用例(B)，虚线箭头从基用例指向被包含用例；扩展关系 `<<extend>>` 箭头则从扩展用例指向基用例。',
      knowledgePoints: ['用例图（执行者、用例与关系）'],
      sourceBasis: 'UML第3章重点汇总',
      commonMistake: '把 include 与 extend 的箭头方向记反',
      specialtyTag: 'uml_usecase',
      textbookRef: '第3章',
    },
    {
      type: 'single_choice',
      difficulty: 'easy',
      stem: '在 UML 类图中，表示“部分对象不能脱离整体对象独立存在，整体销毁时部分也随之销毁”的强整体-部分关系是（ ）。',
      options: ['A. 依赖（虚线箭头）', 'B. 关联（实线）', 'C. 聚合（空心菱形指向整体）', 'D. 组合（实心菱形指向整体）'],
      answer: 'D',
      explanation: '组合（组合聚集）用带实心菱形的实线表示，菱形指向整体端，整体端多重性为 1，部分与整体同生共死。',
      knowledgePoints: ['类图与六大类间关系'],
      sourceBasis: 'UML第4章重点汇总',
      commonMistake: '混淆空心菱形（聚合）与实心菱形（组合）',
      specialtyTag: 'uml_class',
      textbookRef: '第4章',
    },
    {
      type: 'single_choice',
      difficulty: 'easy',
      stem: '以下哪一组 UML 图形全部属于动态模型图？（ ）',
      options: ['A. 类图、对象图、包图、构件图', 'B. 状态图、活动图、顺序图、通信图（合作图）', 'C. 用例图、类图、顺序图、部署图', 'D. 构件图、部署图、状态图、活动图'],
      answer: 'B',
      explanation: 'UML 静态图包括类图、对象图、包图、组件图、部署图；动态图包括状态图、活动图、顺序图、通信图（合作图）。',
      knowledgePoints: ['面向对象基础与UML视图体系'],
      sourceBasis: 'UML第2章重点汇总',
      commonMistake: '把用例图误归类为动态图（三大类为用例模型、静态模型、动态模型）',
      specialtyTag: 'uml_usecase',
      textbookRef: '第2章',
    },
    {
      type: 'single_choice',
      difficulty: 'medium',
      stem: '【仅客观题考点】关于 UML 中的组件图（构件图）、部署图（配置图）和包图，下列说法错误的是（ ）。',
      options: ['A. 组件图描述软件源代码、二进制及可执行构件之间的依赖与接口关系', 'B. 部署图中的结点（Node）表示运行时的物理硬件或执行环境', 'C. 包图中的包是一种逻辑分组机制，包在运行时拥有自己的实例', 'D. 包之间的依赖关系设计应尽量避免循环依赖'],
      answer: 'C',
      explanation: '类有实例（对象），但包仅是组织模型元素的逻辑分组机制，**包没有实例**！',
      knowledgePoints: ['包图与命名空间管理【仅客观题】', '组件图（构件图）【仅客观题】', '部署图（配置图）【仅客观题】'],
      sourceBasis: 'UML第4/7/8-10章重点汇总',
      commonMistake: '误以为包和类一样可以实例化',
      specialtyTag: 'uml_package',
      textbookRef: '第8-10章',
    },
    {
      type: 'true_false',
      difficulty: 'easy',
      stem: '在 UML 活动图中，动作状态之间的迁移必须由外部事件触发，与状态图完全相同。',
      options: ['正确', '错误'],
      answer: '错误',
      explanation: '状态图的迁移由外部事件触发，而活动图中一个动作/活动执行完毕后会自动流转到下一个动作状态，不依赖外部事件触发。',
      knowledgePoints: ['活动图（泳道与并发控制流）', '状态图（状态机图）'],
      sourceBasis: 'UML第6章期末重点原文',
      commonMistake: '混淆状态图（事件驱动）和活动图（动作完成自动流转）',
      specialtyTag: 'uml_activity',
      textbookRef: '第6-7章',
    },
    {
      type: 'true_false',
      difficulty: 'easy',
      stem: '顺序图与通信图（合作图）在语义上是等价的，前者强调消息传递的时间顺序，后者强调对象之间的静态连接结构。',
      options: ['正确', '错误'],
      answer: '正确',
      explanation: '两者同属交互图，表达的对象动态交互语义等价且可相互转换，侧重点分别为时间顺序与结构链接。',
      knowledgePoints: ['顺序图（序列图）', '通信图（协作图/合作图）'],
      sourceBasis: 'UML第5章期末重点原文',
      commonMistake: '认为顺序图和通信图表达完全不同的建模语义',
      specialtyTag: 'uml_comm',
      textbookRef: '第5章',
    },
    {
      type: 'short_answer',
      difficulty: 'medium',
      stem: '简述 UML 中聚集（聚合）与组合（组合聚集）的区别，并各举一个典型实例说明其多重性特征。',
      answer: '1. 概念与生命周期：聚合（共享聚集）表示较弱的整体-部分关系，部分可脱离整体独立存在且可被多个整体共享；组合（组合聚集）表示强烈的拥有关系，部分完全依赖整体生命周期，随整体创建或消亡。\n2. 图形表示：聚合用空心菱形指向整体，组合用实心菱形指向整体。\n3. 多重性：聚合整体端可为 0..*（n），组合整体端必须为 1（不可共享）。\n4. 实例：聚合如“社团与学生”（社团解散学生仍存在）；组合如“订单与订单明细项”（订单删除则明细一并销毁）。',
      conciseAnswer: '聚合=弱整体部分/空心菱形/部分可独立可共享(整体端可为*)；组合=强拥有同生共死/实心菱形/整体端必为1。例：社团-学生 vs 订单-订单项。',
      keywords: ['空心菱形', '实心菱形', '生命周期', '独立存在', '整体端为1', '共享'],
      memoryTip: '空心聚合能分手（共享），实心组合共生死（整体唯一1）',
      rubric: ['阐明生命周期与强弱关系区别 (2分)', '准确写出空心菱形与实心菱形及方向 (1分)', '说明整体端多重性区别 (1分)', '给出恰当实例 (1分)'],
      explanation: 'UML 第4章高频简答题，答题必须涵盖图形、生命周期、多重性、实例四个维度。',
      knowledgePoints: ['类图与六大类间关系'],
      sourceBasis: 'UML第4章期末重点',
      commonMistake: '只写“实心/空心菱形”而漏写生命周期与整体端多重性',
      specialtyTag: 'uml_class',
      textbookRef: '第4章',
    },
    {
      type: 'modeling',
      difficulty: 'medium',
      stem: '【高校图书借阅系统 · 用例图建模】\n某高校图书馆管理系统满足以下需求：\n1. 读者可查询图书、借阅图书、归还图书、预约图书；其中“借阅图书”和“预约图书”之前必须先完成“身份验证”；若读者归还图书时已超期，则会触发“缴纳逾期罚款”扩展流程。\n2. 图书管理员负责录入新书、注销旧书，并可查看逾期记录；图书管理员也具有普通读者的全部功能。\n3. 缴纳罚款需要调用外部“校园一卡通支付系统”。\n请分析系统边界、执行者、用例及关系，绘制完整用例图。',
      answer: '1. 执行者：读者、图书管理员（泛化继承自读者）、校园一卡通支付系统（外部系统执行者）。\n2. 核心用例：查询图书、借阅图书、归还图书、预约图书、身份验证、缴纳逾期罚款、录入新书、注销旧书、查看逾期记录。\n3. 关键关系：\n- 借阅图书 --<<include>>--> 身份验证\n- 预约图书 --<<include>>--> 身份验证\n- 缴纳逾期罚款 --<<extend>>--> 归还图书（扩展点：超期）\n- 图书管理员 ──▷ 读者（泛化）\n- 缴纳逾期罚款 ─── 校园一卡通支付系统',
      rubric: ['正确画出系统边界并识别3个执行者及管理员→读者泛化关系 (2.5分)', '完整识别全部核心用例无遗漏 (2.5分)', '<<include>>关系与箭头方向（借阅/预约→身份验证）正确 (2.5分)', '<<extend>>关系与箭头方向（缴纳罚款→归还图书）及外部系统关联正确 (2.5分)'],
      explanation: '建模关键得分点在于：\n1) 管理员继承读者，避免重复连线；\n2) `<<include>>` 箭头由基用例指向必执行子用例，`<<extend>>` 箭头由可选扩展用例指向基用例；\n3) 第三方支付系统作为外部执行者画在系统边界之外。',
      knowledgePoints: ['用例图（执行者、用例与关系）'],
      sourceBasis: 'UML分析建模核心必考题型（第3章）',
      commonMistake: '把 <<extend>> 箭头画成 归还图书→缴纳罚款，或忘记管理员与读者的泛化关系',
      specialtyTag: 'uml_usecase',
      referenceDiagramCode: `flowchart LR
  subgraph LibrarySys["高校图书馆管理系统"]
    UC1(["查询图书"])
    UC2(["借阅图书"])
    UC3(["归还图书"])
    UC4(["预约图书"])
    UC5(["身份验证"])
    UC6(["缴纳逾期罚款"])
    UC7(["录入新书"])
    UC8(["注销旧书"])
    UC9(["查看逾期记录"])
    UC2 -. "«include»" .-> UC5
    UC4 -. "«include»" .-> UC5
    UC6 -. "«extend»" .-> UC3
  end
  Reader(["读者"]) --> UC1
  Reader --> UC2
  Reader --> UC3
  Reader --> UC4
  Admin(["图书管理员"]) -- "泛化" --> Reader
  Admin --> UC7
  Admin --> UC8
  Admin --> UC9
  UC6 --- Pay(["校园一卡通支付系统"])`,
      textbookRef: '第3章',
    },
    {
      type: 'modeling',
      difficulty: 'hard',
      stem: '【在线商城订单系统 · 类图建模】\n请为在线商城订单核心模块设计 UML 类图：\n1. 顾客(Customer)可以下多个订单(Order)，每个订单唯一属于一位顾客；VIP顾客(VIPCustomer)是顾客的子类，拥有折扣率属性。\n2. 每个订单由 1 到多个订单项(OrderItem)组成，订单删除后其订单项随之销毁；每个订单项对应 1 种商品(Product)，一种商品可出现在多个订单项中。\n3. 订单支持支付接口(Payable)，由支付宝(Alipay)和微信支付(WechatPay)实现。\n请给出完整类图（含关键属性、方法、六大关系与多重性）。',
      answer: '1. 类与继承：VIPCustomer ──▷ Customer（泛化）。\n2. 关联：Customer (1) ─── (0..*) Order。\n3. 组合：Order (1) ◆─── (1..*) OrderItem（实心菱形在 Order 端）。\n4. 关联：OrderItem (0..*) ─── (1) Product。\n5. 实现与依赖：Alipay、WechatPay 虚线空三角实现 Payable 接口；Order 虚线箭头依赖 Payable。',
      rubric: ['类与属性/操作规范完整，VIPCustomer泛化继承Customer (2.5分)', 'Order 与 OrderItem 正确使用组合(实心菱形在Order端)且多重性 1 : 1..* (3分)', 'Customer-Order(1:0..*) 与 OrderItem-Product(0..*:1) 多重性准确 (2.5分)', 'Payable接口及Alipay/WechatPay实现关系(虚线空三角)与Order依赖正确 (2分)'],
      explanation: '组合关系（订单-订单项）和多重性是类图阅卷最高频扣分点，务必检查菱形在整体端、空心/实心区别与两端数字。',
      knowledgePoints: ['类图与六大类间关系'],
      sourceBasis: 'UML分析建模核心必考题型（第4章）',
      commonMistake: '把订单与订单项画成聚合而非组合，或将实现关系画成实线',
      specialtyTag: 'uml_class',
      referenceDiagramCode: `classDiagram
  class Customer {
    -id: String
    -name: String
    +placeOrder()
  }
  class VIPCustomer {
    -discountRate: double
  }
  class Order {
    -orderId: String
    -createTime: Date
    -totalAmount: double
    +pay(p: Payable)
  }
  class OrderItem {
    -quantity: int
    -unitPrice: double
  }
  class Product {
    -productId: String
    -title: String
    -stock: int
  }
  class Payable {
    <<interface>>
    +processPay(amount: double)
  }
  class Alipay {
    +processPay(amount: double)
  }
  class WechatPay {
    +processPay(amount: double)
  }
  Customer <|-- VIPCustomer
  Customer "1" -- "0..*" Order : 下单
  Order "1" *-- "1..*" OrderItem : 包含
  OrderItem "0..*" -- "1" Product : 对应
  Order ..> Payable : 使用
  Payable <|.. Alipay
  Payable <|.. WechatPay`,
      textbookRef: '第4章',
    },
    {
      type: 'modeling',
      difficulty: 'medium',
      stem: '【图书馆图书生命周期 · 状态图建模】\n一册馆藏图书具有以下状态变化规则：\n1. 新书编目入库后进入“在架可借”状态。\n2. 读者借阅时转为“已借出”；若在架时被预约则转为“已预约”（若 3 天内预约人未取书则超时自动回到“在架可借”，若预约人取书则转为“已借出”）。\n3. “已借出”的图书归还时，若检查完好则返回“在架可借”，若破损则进入“维修中”，修好后返回“在架可借”；若严重损毁无法修复则转为“已报废”终态。\n请绘制该图书对象的状态图。',
      answer: '初态 → 在架可借；在架可借 --[读者借阅]--> 已借出；在架可借 --[读者预约]--> 已预约；已预约 --[预约人取书]--> 已借出；已预约 --[超过3天未取]--> 在架可借；已借出 --[归还[完好]]--> 在架可借；已借出 --[归还[破损]]--> 维修中；维修中 --[修复完成]--> 在架可借；维修中 --[无法修复]--> 已报废 → 终态。',
      rubric: ['初态、终态与5个状态节点完整 (3分)', '转换箭头标注“事件[监护条件]”规范准确 (3.5分)', '预约超时回退与归还完好/破损分支逻辑无遗漏 (3.5分)'],
      explanation: '状态图始终围绕“单个图书对象”，每个分支须标清触发事件与互斥监护条件 `[完好]` / `[破损]`。',
      knowledgePoints: ['状态图（状态机图）'],
      sourceBasis: 'UML分析建模核心必考题型（第6章）',
      commonMistake: '漏画初态/终态，或归还分支未写互斥监护条件',
      specialtyTag: 'uml_state',
      referenceDiagramCode: `stateDiagram-v2
  [*] --> 在架可借 : 编目入库
  在架可借 --> 已借出 : 读者借阅
  在架可借 --> 已预约 : 读者预约
  已预约 --> 已借出 : 预约人取书
  已预约 --> 在架可借 : 超时3天未取
  已借出 --> 在架可借 : 归还[完好]
  已借出 --> 维修中 : 归还[破损]
  维修中 --> 在架可借 : 修复完成
  维修中 --> 已报废 : 无法修复
  已报废 --> [*]`,
      textbookRef: '第6章',
    },
  ],

  stl: [
    {
      type: 'single_choice',
      difficulty: 'easy',
      stem: '若要将“姓名 → 电话号码”的电话通讯录存入 STL 容器以支持按姓名快速查找（不允许重名键），最恰当的容器是（ ）。',
      options: ['A. vector<string>', 'B. list<string>', 'C. map<string, string>', 'D. stack<string>'],
      answer: 'C',
      explanation: '通讯录属于典型的键值对映射，且按姓名快速检索复杂度 $O(\\log n)$，`map<string, string>` 最契合（允许重名则选 `multimap`）。',
      knowledgePoints: ['关联式容器（set / multiset / map / multimap）'],
      sourceBasis: '0STL考试重点.png（老师原话举例）',
      commonMistake: '选 vector 导致按姓名查找需 O(n) 遍历',
      specialtyTag: 'stl_container',
      textbookRef: '第7章',
    },
    {
      type: 'single_choice',
      difficulty: 'medium',
      stem: '关于 C++ `set<int>` 容器，以下说法正确的是（ ）。',
      options: [
        'A. 可以通过 `s[0]` 下标访问第一个元素',
        'B. 可以通过 `*s.begin() = 10` 直接修改首元素的值',
        'C. 两个 `set<int>` 分别依次插入 `{1,2,3}` 和 `{3,1,2}` 后，两者相等（`s1 == s2` 为 true）',
        'D. `set` 的迭代器支持随机访问运算 `it + 2`',
      ],
      answer: 'C',
      explanation: 'set 底层为红黑树，自动按序存储且去重，集合无序性决定 `{1,2,3}` 与 `{3,1,2}` 构造出的 set 内容完全一致；set 无下标、元素只读、仅支持双向迭代器。',
      knowledgePoints: ['关联式容器（set / multiset / map / multimap）', 'STL五类迭代器与流/插入迭代器'],
      sourceBasis: 'STL 22级24年重点第8条',
      commonMistake: '误认为不同插入顺序会导致 set 不相等',
      specialtyTag: 'stl_container',
      textbookRef: '第7章',
    },
    {
      type: 'single_choice',
      difficulty: 'medium',
      stem: '在 C++ 中，关于标准输入流成员函数 `cin.get(buf, n)` 与 `cin.getline(buf, n)` 的异同，下列说法正确的是（ ）。',
      options: [
        'A. 两者都会将终止符 `\\n` 从输入流缓冲区中提取并丢弃',
        'B. `getline` 会提取并丢弃终止符 `\\n`，而 `get` 会将 `\\n` 留在输入缓冲区中',
        'C. 两者都不能读取包含空格的字符串',
        'D. `get` 不会在缓冲区末尾自动补 `\\0`',
      ],
      answer: 'B',
      explanation: '这是 STL 第4章必考辨析：`getline` 读取后丢弃换行符 `\\n`，而 `get` 把 `\\n` 留在缓冲区，若紧接下一次 `get` 不清理会直接读到空行。',
      knowledgePoints: ['标准输入输出流与流错误处理'],
      sourceBasis: 'STL 22级24年重点第4条',
      commonMistake: '把 get 和 getline 对换行符的处理记反',
      specialtyTag: 'stl_iter',
      textbookRef: '第4章',
    },
    {
      type: 'code_reading',
      difficulty: 'medium',
      stem: '阅读下面 C++ 程序，写出其准确运行输出结果：\n```cpp\n#include <iostream>\nusing namespace std;\n\ntemplate <typename T>\nstruct TypeTraits {\n    static const char* name() { return "general"; }\n    static T scale(T x) { return x * 2; }\n};\n\ntemplate <>\nstruct TypeTraits<int> {\n    static const char* name() { return "int"; }\n    static int scale(int x) { return x + 10; }\n};\n\ntemplate <typename T>\nvoid show(T v) {\n    cout << TypeTraits<T>::name() << ":" << TypeTraits<T>::scale(v) << endl;\n}\n\nint main() {\n    show(5);\n    show(2.5);\n    return 0;\n}\n```',
      answer: 'int:15\ngeneral:5',
      rubric: ['第1行 int:15 正确，识别出 int 显式特化 (4分)', '第2行 general:5 正确，识别出 double 走通用模板 (4分)'],
      explanation: '**逐行追踪**：\n1. `show(5)` 推导 `T = int`，命中显式特化 `TypeTraits<int>`，`name()` 返回 `"int"`，`scale(5) = 5 + 10 = 15`，输出 `int:15`。\n2. `show(2.5)` 推导 `T = double`，无 `double` 特化，走主模板，`name()` 返回 `"general"`，`scale(2.5) = 2.5 * 2 = 5`，`cout` 默认输出 `5`，输出 `general:5`。',
      knowledgePoints: ['模板特化与Traits类型萃取技术'],
      sourceBasis: '综合复习总笔记 第2章 traits 技术（标准C++验证）',
      commonMistake: '把 double 2.5 * 2 写成 5.0（默认 cout 不输出多余 .0）或忽略 int 特化',
      specialtyTag: 'stl_read',
      codeVerificationStatus: 'verified',
      textbookRef: '第2章',
    },
    {
      type: 'code_reading',
      difficulty: 'medium',
      stem: '阅读下面 C++ 程序，写出其准确运行输出结果：\n```cpp\n#include <iostream>\n#include <map>\n#include <string>\nusing namespace std;\n\nint main() {\n    map<string, int> mp;\n    mp["b"] = 2;\n    mp["a"] = 5;\n    cout << mp.size() << " ";\n    int v = mp["c"];\n    cout << v << " " << mp.size() << endl;\n    for (map<string, int>::iterator it = mp.begin(); it != mp.end(); ++it) {\n        cout << it->first << "=" << it->second << " ";\n    }\n    return 0;\n}\n```',
      answer: '2 0 3\na=5 b=2 c=0 ',
      rubric: ['第1行 2 0 3 准确（理解 mp["c"] 自动插入默认值0）(4分)', '第2行按字典序 a=5 b=2 c=0 准确 (4分)'],
      explanation: '**变量与容器状态追踪**：\n1. 插入 `"b":2`、`"a":5` 后，map 按键字典序排列：`{("a",5), ("b",2)}`，`mp.size()` 为 `2`。\n2. `int v = mp["c"];` 访问不存在的键 `"c"`，map 会自动插入 `("c", 0)`，因此 `v=0`，`mp.size()` 变为 `3`。\n3. 迭代输出按键有序：`a=5 b=2 c=0 `。',
      knowledgePoints: ['关联式容器（set / multiset / map / multimap）'],
      sourceBasis: '常用 C++ STL 用法.pdf map 陷阱',
      commonMistake: '忘记 `mp["c"]` 会副作用插入键并使 size 变成 3，或忘记 map 按键升序输出',
      specialtyTag: 'stl_read',
      codeVerificationStatus: 'verified',
      textbookRef: '第7章',
    },
    {
      type: 'code_reading',
      difficulty: 'medium',
      stem: '阅读下面 C++ 程序，写出其准确运行输出结果：\n```cpp\n#include <iostream>\n#include <string>\n#include <sstream>\nusing namespace std;\n\nint main() {\n    string s = "Hello STL World";\n    s.replace(6, 3, "C++");\n    s.insert(0, "[");\n    s.append("]");\n    cout << s << endl;\n    cout << s.substr(1, 5) << endl;\n    istringstream iss("10 20 30");\n    int x, sum = 0;\n    while (iss >> x) sum += x;\n    cout << sum << endl;\n    return 0;\n}\n```',
      answer: '[Hello C++ World]\nHello\n60',
      rubric: ['第1行 [Hello C++ World] 正确 (3分)', '第2行 Hello 正确（substr(1,5)为起始下标1长度5）(3分)', '第3行 60 正确 (2分)'],
      explanation: '**逐行追踪**：\n1. 原串 `"Hello STL World"` 下标 6 起 3 个字符是 `"STL"`，替换为 `"C++"` 得 `"Hello C++ World"`。\n2. 首插 `[` 尾加 `]` 得 `"[Hello C++ World]"`。\n3. `s.substr(1, 5)` 从下标 1 开始取**长度 5** → `"Hello"`。\n4. `istringstream` 依次读出 `10, 20, 30`，累加得 `60`。',
      knowledgePoints: ['string 字符串构造与常用成员函数', '文件流与字符串流（fstream / stringstream）'],
      sourceBasis: 'STL 22级24年重点第3条 & 第4章字符串流',
      commonMistake: '把 `substr(1, 5)` 当成闭区间/半开区间下标 [1,5) 而少写字母 o',
      specialtyTag: 'stl_read',
      codeVerificationStatus: 'verified',
      textbookRef: '第4-5章',
    },
    {
      type: 'code_reading',
      difficulty: 'hard',
      stem: '阅读下面 C++ 程序，写出其准确运行输出结果：\n```cpp\n#include <iostream>\n#include <vector>\n#include <algorithm>\nusing namespace std;\n\nstruct GreaterThan {\n    int limit;\n    GreaterThan(int l) : limit(l) {}\n    bool operator()(int x) const { return x > limit; }\n};\n\nint main() {\n    int a[] = {1, 2, 3, 2, 3, 4};\n    vector<int> v(a, a + 6);\n    int sub[] = {2, 3};\n    vector<int>::iterator it1 = search(v.begin(), v.end(), sub, sub + 2);\n    vector<int>::iterator it2 = find_end(v.begin(), v.end(), sub, sub + 2);\n    cout << (it1 - v.begin()) << " " << (it2 - v.begin()) << endl;\n    cout << count_if(v.begin(), v.end(), GreaterThan(2)) << endl;\n    return 0;\n}\n```',
      answer: '1 3\n3',
      rubric: ['区分 search(返回首匹配下标1) 与 find_end(返回末匹配下标3) (5分)', 'count_if 搭配仿函数 GreaterThan(2) 统计 >2 的元素个数为 3 (3分)'],
      explanation: '**逐行追踪**：\n1. `v = {1, 2, 3, 2, 3, 4}`，子序列 `{2, 3}` 出现在下标 1 和下标 3。\n2. `search` 返回**第一次**出现的位置（下标 1）；`find_end` 返回**最后一次**出现的位置（下标 3）。\n3. `GreaterThan(2)` 判定 `x > 2`，满足元素为 `3, 3, 4`，共 3 个。',
      knowledgePoints: ['非变异算法（查找、计数、比较、遍历）', '函数对象（仿函数）与函数适配器'],
      sourceBasis: 'STL 22级24年重点第6条 & 第8章非变异算法',
      commonMistake: '混淆 find_end 与 search，或把 >2 误算成 >=2',
      specialtyTag: 'stl_read',
      codeVerificationStatus: 'verified',
      textbookRef: '第6、8章',
    },
    {
      type: 'code_fill',
      difficulty: 'medium',
      stem: '补全下面使用 traits 萃取技术统一求整型与浮点型包装类结果的代码中 3 处空白：\n```cpp\n#include <iostream>\nusing namespace std;\n\nclass CInt { public: int calc(int k) { return 10 * k; } };\nclass CFloat { public: float calc(float k) { return 1.5f * k; } };\n\ntemplate <typename T>\nstruct NumTraits {};\n\n/* ___(1)___ */\nstruct NumTraits<CInt> {\n    typedef int input;\n    typedef int result;\n};\n\ntemplate <>\nstruct NumTraits<CFloat> {\n    typedef float input;\n    typedef float result;\n};\n\ntemplate <typename T>\n/* ___(2)___ */ applyCalc(T& obj, /* ___(3)___ */ k) {\n    return obj.calc(k);\n}\n```',
      answer: '(1) template <>\n(2) typename NumTraits<T>::result\n(3) typename NumTraits<T>::input',
      rubric: ['(1) 显式特化声明 template <> 正确 (3分)', '(2) 内嵌依赖返回类型带 typename (3.5分)', '(3) 内嵌依赖参数类型带 typename (3.5分)'],
      explanation: 'traits 三步法标准写法：全特化必须写 `template <>`；模板函数外部引用依赖类型名 `NumTraits<T>::result` 时必须加 `typename` 告知编译器它是类型而非静态成员。',
      knowledgePoints: ['模板特化与Traits类型萃取技术'],
      sourceBasis: '综合复习总笔记 第2章 traits 技术原例',
      commonMistake: '漏写 `typename` 关键字',
      specialtyTag: 'stl_fill',
      codeVerificationStatus: 'verified',
      textbookRef: '第2章',
    },
    {
      type: 'programming',
      difficulty: 'hard',
      stem: '编写 C++ STL 程序：\n1. 实现模板函数 `isSubset(const set<T>& A, const set<T>& B)` 判断集合 A 是否为集合 B 的子集（提示：可直接使用 `includes` 或迭代器遍历）。\n2. 实现模板函数 `complement(const set<T>& U, const set<T>& A)` 返回全集 U 中 A 的补集 `U - A`（提示：可使用 `set_difference` 与 `inserter`）。\n3. 编写函数 `int myGcd(int a, int b)` 计算两正整数最大公约数，并在 `main()` 中给出简明测试输出。',
      answer: '```cpp\n#include <iostream>\n#include <set>\n#include <algorithm>\n#include <iterator>\nusing namespace std;\n\ntemplate <typename T>\nbool isSubset(const set<T>& A, const set<T>& B) {\n    return includes(B.begin(), B.end(), A.begin(), A.end());\n}\n\ntemplate <typename T>\nset<T> complement(const set<T>& U, const set<T>& A) {\n    set<T> res;\n    set_difference(U.begin(), U.end(), A.begin(), A.end(), inserter(res, res.begin()));\n    return res;\n}\n\nint myGcd(int a, int b) {\n    return b == 0 ? a : myGcd(b, a % b);\n}\n\nint main() {\n    set<int> U = {1, 2, 3, 4, 5}, A = {2, 4};\n    cout << "isSubset: " << isSubset(A, U) << endl;\n    set<int> C = complement(U, A);\n    copy(C.begin(), C.end(), ostream_iterator<int>(cout, " "));\n    cout << endl << "gcd(24, 18)=" << myGcd(24, 18) << endl;\n    return 0;\n}\n```',
      rubric: ['isSubset 正确（注意 includes 参数顺序是 B 在前 A 在后！）(5分)', 'complement 正确使用 set_difference + inserter(res, res.begin()) (6分)', 'myGcd 欧几里得算法正确且 main 调用无语法/逻辑错 (4分)'],
      explanation: '高频陷阱：`std::includes(first1, last1, first2, last2)` 判断的是区间 1 是否包含区间 2，因此判断 A⊆B 必须把 B 放在前两个参数！`set` 不能用 `back_inserter`，必须用 `inserter(res, res.begin())`。',
      knowledgePoints: ['基础变异算法（copy）与集合编程综合', '关联式容器（set / multiset / map / multimap）'],
      sourceBasis: 'STL 22级24年考试通知第1、2条（集合子集补集 + gcd）',
      commonMistake: '对 set 误用 back_inserter（编译报错，set 无 push_back！）或把 includes 两个区间顺序写反',
      specialtyTag: 'stl_prog',
      codeVerificationStatus: 'verified',
      textbookRef: '第7-9章',
    },
  ],

  xisixiang: [
    {
      type: 'single_choice',
      difficulty: 'easy',
      stem: '中国特色社会主义最本质的特征和中国特色社会主义制度的最大优势是（ ）。',
      options: ['A. 共同富裕', 'B. 中国共产党领导', 'C. 人民当家作主', 'D. 改革开放'],
      answer: 'B',
      explanation: '“十个明确”第一条明确指出：中国特色社会主义最本质的特征是中国共产党领导，中国特色社会主义制度的最大优势是中国共产党领导。',
      knowledgePoints: ['坚持党的全面领导', '十个明确、十四个坚持、十三个方面成就与六个必须坚持'],
      sourceBasis: '习思想_要点.docx 导论 & 第3章',
      commonMistake: '与“社会主义本质要求（共同富裕）”混淆',
      specialtyTag: 'xi_keywords',
      textbookRef: '导论 / 第3章 P57',
    },
    {
      type: 'single_choice',
      difficulty: 'easy',
      stem: '全面建设社会主义现代化国家的首要任务是（ ）。',
      options: ['A. 共同富裕', 'B. 高质量发展', 'C. 科技创新', 'D. 生态文明建设'],
      answer: 'B',
      explanation: '党的二十大报告与教材第6章明确指出：高质量发展是全面建设社会主义现代化国家的首要任务。',
      knowledgePoints: ['新发展理念、基本经济制度与新发展格局'],
      sourceBasis: '习思想复习总框架 第6讲',
      commonMistake: '与“基础性、战略性支撑（教育、科技、人才）”混淆',
      specialtyTag: 'xi_keywords',
      textbookRef: '第6章',
    },
    {
      type: 'single_choice',
      difficulty: 'easy',
      stem: '在习近平新时代中国特色社会主义思想科学体系中，构成这一思想体系“四梁八柱”、发挥统摄作用的主体内容是（ ）。',
      options: ['A. “十个明确”', 'B. “十四个坚持”', 'C. “十三个方面成就”', 'D. “六个必须坚持”'],
      answer: 'A',
      explanation: '“十个明确”是主体内容、四梁八柱；“十四个坚持”是基本方略；“十三个方面成就”全景展示理论与实践成果；“六个必须坚持”是世界观和方法论。',
      knowledgePoints: ['十个明确、十四个坚持、十三个方面成就与六个必须坚持'],
      sourceBasis: '习思想_要点.docx 导论',
      commonMistake: '混淆“十个明确”（主体内容）和“十四个坚持”（基本方略）',
      specialtyTag: 'xi_compare',
      textbookRef: '导论 P6-P8',
    },
    {
      type: 'single_choice',
      difficulty: 'easy',
      stem: '【第13-17章客观题要点】习近平总书记指出，我们党找到跳出治乱兴衰历史周期率的第二个答案是（ ）。',
      options: ['A. 人民监督政府', 'B. 勇于自我革命', 'C. 全面依法治国', 'D. 坚持改革开放'],
      answer: 'B',
      explanation: '第一个答案是“让人民来监督政府”（毛泽东在延安窑洞提出），第二个答案是“勇于自我革命”（习近平总书记提出）。',
      knowledgePoints: ['总体国家安全观、国防军队、一国两制、人类命运共同体与全面从严治党【仅客观题】'],
      sourceBasis: '习思想复习总框架 第17讲',
      commonMistake: '把第一个答案和第二个答案混淆',
      specialtyTag: 'xi_keywords',
      textbookRef: '第17章',
    },
    {
      type: 'short_answer',
      difficulty: 'medium',
      stem: '简述中国式现代化的五个中国特色。',
      answer: '1. 中国式现代化是人口规模巨大的现代化。\n2. 中国式现代化是全体人民共同富裕的现代化。\n3. 中国式现代化是物质文明和精神文明相协调的现代化。\n4. 中国式现代化是人与自然和谐共生的现代化。\n5. 中国式现代化是走和平发展道路的现代化。',
      conciseAnswer: '五大特色：①人口规模巨大；②全体人民共同富裕；③物质文明和精神文明相协调；④人与自然和谐共生；⑤走和平发展道路。',
      keywords: ['人口规模巨大', '全体人民共同富裕', '物质文明和精神文明相协调', '人与自然和谐共生', '走和平发展道路'],
      memoryTip: '口诀：“人富双文自然和平”（人口、共富、双文明、人与自然、和平发展）',
      rubric: ['人口规模巨大 (2分)', '全体人民共同富裕 (2分)', '物质文明和精神文明相协调 (2分)', '人与自然和谐共生 (2分)', '走和平发展道路 (2分)'],
      explanation: '第2章特级必背高频简答题，同时也是材料分析题最常考查的理论骨架，五条缺一不可。',
      knowledgePoints: ['中国式现代化的中国特色、本质要求与重大原则'],
      sourceBasis: '习概重点2023.jpg 第2章 P44-P46',
      commonMistake: '把“物质文明和精神文明相协调”简写成“两个文明”，或漏掉“全体人民”',
      specialtyTag: 'xi_short',
      textbookRef: '第2章 P44-P46',
    },
    {
      type: 'short_answer',
      difficulty: 'medium',
      stem: '简述“两个结合”的内容、地位和伟大意义。',
      answer: '1. 内容：把马克思主义基本原理同中国具体实际相结合、同中华优秀传统文化相结合。\n2. 地位：“两个结合”是我们党在探索中国特色社会主义道路中得出的规律性认识，是我们取得成功的最大法宝，是对坚持和发展马克思主义作出的重大理论贡献，是又一次的思想解放。\n3. 伟大意义：让中国特色社会主义道路有了更加宏阔深远的历史纵深，拓展了文化根基，开辟了广阔的理论和实践创新空间；表明我们党对中国道路、理论、制度的认识达到了新高度，历史自信、文化自信达到了新高度，在传承中华优秀传统文化中推进理论创新的自觉性达到了新高度。',
      conciseAnswer: '内容：同中国具体实际结合 + 同中华优秀传统文化结合。地位：规律性认识、最大法宝、又一次思想解放。意义：宏阔历史纵深、拓展文化根基、开辟创新空间、三个“新高度”。',
      keywords: ['中国具体实际', '中华优秀传统文化', '规律性认识', '最大法宝', '思想解放', '历史纵深', '文化根基', '新高度'],
      memoryTip: '2个结合 + 最大法宝思想解放 + 纵深/根基/创新/三新高度',
      rubric: ['准确写出两个结合具体内容 (3分)', '写出规律性认识/最大法宝/思想解放地位 (3分)', '写出历史纵深、文化根基、创新空间及新高度意义 (4分)'],
      explanation: '导论开篇必考大题，重点突出“马克思主义魂脉”与“中华优秀传统文化根脉”的贯通。',
      knowledgePoints: ['两个结合与三大时代课题'],
      sourceBasis: '习概重点2023.jpg P4 & 习思想_要点.docx',
      commonMistake: '漏写“同中华优秀传统文化相结合”或只答内容不答地位与意义',
      specialtyTag: 'xi_short',
      textbookRef: '导论 P4',
    },
    {
      type: 'short_answer',
      difficulty: 'medium',
      stem: '简述新发展理念的科学内涵以及它们各自着重解决什么问题。',
      answer: '新发展理念包括创新、协调、绿色、开放、共享五个方面：\n1. 创新是引领发展的第一动力，注重解决发展动力问题。\n2. 协调是持续健康发展的内在要求，注重解决发展不平衡问题。\n3. 绿色是永续发展的必要条件和人民对美好生活追求的重要体现，注重解决人与自然和谐共生问题。\n4. 开放是国家繁荣发展的必由之路，注重解决发展内外联动问题。\n5. 共享是中国特色社会主义的本质要求，注重解决社会公平正义问题。',
      conciseAnswer: '创新-第一动力(动力问题)；协调-内在要求(不平衡)；绿色-必要条件(人与自然)；开放-必由之路(内外联动)；共享-本质要求(公平正义)。',
      keywords: ['创新', '第一动力', '协调', '不平衡', '绿色', '人与自然', '开放', '内外联动', '共享', '社会公平正义'],
      memoryTip: '“创动、协衡、绿自然、开内外、享公平”',
      rubric: ['创新及动力问题 (2分)', '协调及不平衡问题 (2分)', '绿色及人与自然问题 (2分)', '开放及内外联动问题 (2分)', '共享及公平正义问题 (2分)'],
      explanation: '第6章老师明确划出的 P115 简答重点，必须做到“理念名称 + 定位 + 解决的问题”一一对应。',
      knowledgePoints: ['新发展理念、基本经济制度与新发展格局'],
      sourceBasis: '习概重点2023.jpg 第6章 P115',
      commonMistake: '只默写五个词而未写每个理念对应解决的问题',
      specialtyTag: 'xi_short',
      textbookRef: '第6章 P115',
    },
    {
      type: 'material_analysis',
      difficulty: 'hard',
      stem: '【公共材料】\n党的二十大报告强调，高质量发展是全面建设社会主义现代化国家的首要任务。近年来，我国新能源汽车、光伏锂电、人工智能、高端装备制造等战略性新兴产业集群加速崛起，研发经费投入强度持续提升，一批“卡脖子”关键核心技术实现突破；与此同时，各地加快绿色低碳转型，推进山水林田湖草沙一体化保护和系统治理，积极稳妥推进碳达峰碳中和；在区域与城乡发展方面，通过东西部协作、乡村振兴与基本公共服务均等化，让发展成果更多更公平惠及全体人民。\n\n请结合材料与《习近平新时代中国特色社会主义思想概论》所学知识，回答以下两问：',
      subQuestions: [
        {
          id: 'sub1',
          prompt: '结合材料，运用“新发展理念”与“教育、科技、人才战略”相关理论，分析我国如何以科技创新引领高质量发展。（15分）',
          score: 15,
          answer: '1. 理论定位：高质量发展是全面建设社会主义现代化国家的首要任务，创新是引领发展的第一动力；教育、科技、人才是全面建设社会主义现代化国家的基础性、战略性支撑（科技是第一生产力、人才是第一资源、创新是第一动力）。\n2. 结合材料分析：材料中我国新能源汽车、人工智能等新兴产业崛起与研发投入提升，体现了贯彻创新发展理念、打赢关键核心技术攻坚战、发挥新型举国体制优势；通过科教兴国、人才强国、创新驱动发展三大战略协同发力，为产业升级提供持续动能。\n3. 制度与格局支撑：加快构建以国内大循环为主体、国内国际双循环相互促进的新发展格局，推动现代化经济体系建设。',
          rubric: ['指出高质量发展首要任务及创新第一动力 (4分)', '阐述教育科技人才基础性战略性支撑与三大战略 (5分)', '紧密结合材料中研发投入、核心技术突破等事例分析 (4分)', '结合新发展格局/现代化经济体系收束 (2分)'],
          keywords: ['高质量发展', '首要任务', '第一动力', '基础性战略性支撑', '科教兴国', '关键核心技术', '新发展格局'],
        },
        {
          id: 'sub2',
          prompt: '结合材料，谈谈你对“中国式现代化是全体人民共同富裕、人与自然和谐共生的现代化”的理解。（15分）',
          score: 15,
          answer: '1. 理论阐述：中国式现代化既具有各国现代化的共同特征，更有基于自己国情的五个中国特色，其中全体人民共同富裕是中国特色社会主义的本质要求，人与自然和谐共生体现了“绿水青山就是金山银山”的生态文明理念。\n2. 结合材料（生态维度）：材料中推进绿色低碳转型、山水林田湖草沙系统治理和双碳目标，表明我国摒弃了先污染后治理的老路，把良好生态环境作为最普惠的民生福祉。\n3. 结合材料（共富维度）：材料中通过东西部协作、乡村振兴与基本公共服务均等化，体现了坚持以人民为中心的发展思想和协调、共享发展理念，着力解决发展不平衡不充分问题。\n4. 总结：两者统一于推进中国式现代化的伟大实践，推动人的全面发展和全体人民共同富裕。',
          rubric: ['准确阐明中国式现代化的中国特色（共富+人与自然和谐共生）(4分)', '结合材料生态举措分析绿水青山就是金山银山与绿色发展理念 (4分)', '结合材料乡村振兴与均等化分析以人民为中心与共享协调理念 (5分)', '逻辑清晰、结构完整并作简要总结 (2分)'],
          keywords: ['中国式现代化', '全体人民共同富裕', '人与自然和谐共生', '绿水青山就是金山银山', '以人民为中心', '共享'],
        },
      ],
      answer: '见上述第(1)问与第(2)问分点采分标准（满分30分，每问15分）。答题必须坚持“核心理论表述 + 结合材料分析 + 简明总结”结构。',
      rubric: ['第(1)问：高质量发展 + 创新第一动力 + 科教人才支撑 + 结合材料 (15分)', '第(2)问：中国式现代化特征 + 绿水青山两山论 + 共同富裕与以人民为中心 + 结合材料 (15分)'],
      explanation: '材料分析题满分 30 分（2 问各 15 分），切记每问都要做到“亮明教材原话观点 → 引用材料具体事实佐证 → 落脚新时代意义”。',
      knowledgePoints: ['新发展理念、基本经济制度与新发展格局', '教育、科技、人才战略（科教兴国）', '中国式现代化的中国特色、本质要求与重大原则', '社会主义生态文明与绿水青山就是金山银山'],
      sourceBasis: '习思想 22级2024题型说明 & 习概第2/6/7/12章核心重点',
      commonMistake: '只默写课本理论不结合材料，或两问内容混淆重复',
      specialtyTag: 'xi_material',
      textbookRef: '第2、6、7、12章',
    },
    {
      type: 'material_analysis',
      difficulty: 'hard',
      stem: '【公共材料】\n近年来，基层立法联系点成为人民群众有序参与国家立法的“直通车”，从社区居民、乡村教师到一线快递员的意见建议，都能直达全国人大常委会；同时，各地依托党建引领构建“网格化管理+议事协商”机制，坚持科学立法、严格执法、公正司法、全民守法一体推进，在法治轨道上有效化解基层矛盾，不断增强人民群众的获得感、幸福感、安全感。\n\n请结合材料与课程所学知识，回答以下两问：',
      subQuestions: [
        {
          id: 'sub1',
          prompt: '结合材料，分析全过程人民民主为什么是“最广泛、最真实、最管用”的社会主义民主。（15分）',
          score: 15,
          answer: '1. 理论内涵：人民民主是社会主义的生命，全过程人民民主是全链条、全方位、全覆盖的民主，实现了过程民主和成果民主、程序民主和实质民主、直接民主和间接民主、人民民主和国家意志相统一。\n2. 结合材料分析：\n- 最广泛：社区居民、乡村教师、快递员等各群体广泛参与立法意见征集，体现民主主体和内容的广泛性。\n- 最真实：基层立法联系点有完整制度程序和参与实践，群众诉求能真实直达国家最高立法机关。\n- 最管用：通过议事协商与制度安排切实化解基层矛盾，把党的主张、国家意志和人民意愿紧密融合，提升国家治理效能。',
          rubric: ['写出全过程人民民主“三全”“四相统一”核心内涵 (5分)', '结合材料分点阐释最广泛、最真实、最管用 (8分)', '联系人民当家作主制度保障总结 (2分)'],
          keywords: ['全过程人民民主', '全链条', '全方位', '全覆盖', '最广泛', '最真实', '最管用', '人民当家作主'],
        },
        {
          id: 'sub2',
          prompt: '结合材料，阐述在新时代如何坚持全面依法治国、加快建设法治中国。（15分）',
          score: 15,
          answer: '1. 总目标与道路：全面推进依法治国总目标是建设中国特色社会主义法治体系、建设社会主义法治国家，必须坚持党的领导、人民当家作主、依法治国有机统一。\n2. 结合材料分析建设法治中国路径：\n- 坚持科学立法、民主立法、依法立法，完善以宪法为核心的中国特色社会主义法律体系（材料中的基层立法联系点）。\n- 推进严格执法、公正司法、全民守法，加快建设法治政府与法治社会。\n- 坚持党建引领，健全自治、法治、德治相结合的城乡基层社会治理体系（共建共治共享），在法治轨道上推进国家治理体系和治理能力现代化。',
          rubric: ['写明全面依法治国总目标与核心要义 (5分)', '结合材料阐述科学立法/严格执法/公正司法/全民守法 (6分)', '联系共建共治共享基层治理与法治轨道现代化总结 (4分)'],
          keywords: ['全面依法治国', '中国特色社会主义法治体系', '科学立法', '严格执法', '公正司法', '全民守法', '共建共治共享'],
        },
      ],
      answer: '见第(1)问与第(2)问分点标准答案（共30分）。',
      rubric: ['第(1)问：全过程人民民主内涵 + 结合材料分点论三最 (15分)', '第(2)问：全面依法治国总目标 + 法治中国建设 + 基层治理 (15分)'],
      explanation: '聚焦第8章（全过程人民民主）、第9章（全面依法治国）与第11章（社会治理）的高频组合材料题。',
      knowledgePoints: ['全过程人民民主与人民当家作主制度', '全面依法治国与法治中国建设', '民生建设与社会治理体系'],
      sourceBasis: '习概重点2023.jpg 第8/9/11章（大纲明确重点看7、9章与依法治国）',
      commonMistake: '漏写“三全”和“全面依法治国总目标”原文表述',
      specialtyTag: 'xi_material',
      textbookRef: '第8、9、11章',
    },
  ],

  optimization: [
    // ==================== 一、简答题（10 题，每题 6 分） ====================
    {
      type: 'short_answer',
      difficulty: 'easy',
      stem: '设函数 $f$ 在开凸集 $D\\subseteq\\mathbb{R}^d$ 上二阶连续可微，请写出 $f$ 为凸函数的**一阶判定条件**与**二阶判定条件**，并简述一阶判据的几何意义。',
      answer: '1. **一阶判定条件**：对任意 $\\mathbf{x}, \\mathbf{y}\\in D$，均有\n$$f(\\mathbf{y}) \\ge f(\\mathbf{x}) + \\nabla f(\\mathbf{x})^\\top(\\mathbf{y}-\\mathbf{x}).$$\n几何意义：函数在任意一点 $\\mathbf{x}$ 处的切平面（一阶泰勒展开）都是函数 $f$ 的全局下界，即图像始终位于其切平面的上方。\n2. **二阶判定条件**：对任意 $\\mathbf{x}\\in D$，Hessian 矩阵 $\\nabla^2 f(\\mathbf{x})$ 均半正定，即对任意方向 $\\mathbf{v}\\in\\mathbb{R}^d$ 有\n$$\\mathbf{v}^\\top \\nabla^2 f(\\mathbf{x}) \\mathbf{v} \\ge 0.$$',
      conciseAnswer: '一阶：$f(y)\\ge f(x)+\\nabla f(x)^\\top(y-x)$（切平面是全局下界）；二阶：$\\nabla^2 f(x)\\succeq 0$（每点 Hessian 半正定，即 $v^\\top\\nabla^2 f(x)v\\ge 0$）。',
      keywords: ['一阶判据', '切平面', '全局下界', '二阶判据', 'Hessian', '半正定'],
      rubric: ['准确写出凸函数一阶判定不等式 (2分)', '准确说明切平面为全局下界的几何意义 (1.5分)', '准确写出二阶判定条件及半正定矩阵定义 (2.5分)'],
      explanation: '可微凸函数的一阶判据由切线全局下界刻画；当二阶连续可微时，沿任意方向 $\\mathbf{v}$ 将 $f$ 限制到直线上得到一元函数，其二阶导数 $\\mathbf{v}^\\top\\nabla^2 f(\\mathbf{x})\\mathbf{v}\\ge 0$ 等价于原函数凸。',
      knowledgePoints: ['凸函数的一阶与二阶判定条件'],
      sourceBasis: '最优化复习课件 P3 & 老师逐页讲解稿模块01',
      commonMistake: '漏写“定义域为开凸集/二阶连续可微”前提，或将半正定误写为严格正定',
      specialtyTag: 'opt_convex',
      textbookRef: 'Lecture 01 / 复习PPT P3',
    },
    {
      type: 'short_answer',
      difficulty: 'easy',
      stem: '对于可微凸函数 $f$，请分别写出**无约束优化**和**凸集 $\\mathcal{X}$ 约束优化**下点 $\\mathbf{x}^*$ 取得全局最小值的充要条件，并解释为什么当最优点位于约束边界上时梯度可以非零？',
      answer: '1. **无约束情形**（$\\mathcal{X}=\\mathbb{R}^d$）：$\\mathbf{x}^*$ 是全局极小点的充要条件为 $\\nabla f(\\mathbf{x}^*)=\\mathbf{0}$。\n2. **约束情形**（$\\mathcal{X}$ 为非空凸集，$\\mathbf{x}^*\\in\\mathcal{X}$）：$\\mathbf{x}^*$ 是全局极小点的充要条件为\n$$\\nabla f(\\mathbf{x}^*)^\\top(\\mathbf{x}-\\mathbf{x}^*)\\ge 0,\\quad \\forall \\mathbf{x}\\in\\mathcal{X}.$$\n3. **边界梯度可非零的原因**：沿着负梯度 $-\\nabla f(\\mathbf{x}^*)$ 虽能使函数值下降，但在边界点 $\\mathbf{x}^*$ 处，所有指向可行域内部的可行位移 $\\mathbf{x}-\\mathbf{x}^*$ 与梯度 $\\nabla f(\\mathbf{x}^*)$ 的夹角均不超过 $90^\\circ$（即与负梯度夹角 $\\ge 90^\\circ$），不存在落在可行域内的下降方向，因此即便 $\\nabla f(\\mathbf{x}^*)\\neq\\mathbf{0}$ 也无法在 $\\mathcal{X}$ 内进一步降低函数值。',
      conciseAnswer: '无约束：$\\nabla f(x^*)=0$；约束：$\\nabla f(x^*)^\\top(x-x^*)\\ge 0\\ (\\forall x\\in\\mathcal{X})$。边界上负梯度方向指向可行域外部，可行位移与梯度夹角 $\\le 90^\\circ$，不存在可行下降方向。',
      keywords: ['无约束最优性', '约束一阶最优性条件', '可行位移', '夹角不超过90度', '下降方向'],
      rubric: ['写出无约束条件 ∇f(x*)=0 (1.5分)', '准确写出约束一阶充要条件 ∇f(x*)ᵀ(x-x*)≥0 (2.5分)', '从夹角/可行下降方向解释边界梯度可非零 (2分)'],
      explanation: '负梯度方向是下降最快的方向，与负梯度夹角为锐角的方向都是下降方向。约束最优性条件要求可行域中不存在任何下降方向，等价于所有可行位移与梯度内积非负。',
      knowledgePoints: ['无约束与凸集约束一阶最优性条件'],
      sourceBasis: '最优化复习课件 P4 & 老师逐页讲解稿',
      commonMistake: '将不等号方向写反，或误认为约束问题也一定满足 ∇f(x*)=0',
      specialtyTag: 'opt_convex',
      textbookRef: 'Lecture 01 / 复习PPT P4',
    },
    {
      type: 'short_answer',
      difficulty: 'easy',
      stem: '什么是函数 $f$ 在点 $\\mathbf{x}$ 处的**次梯度（Subgradient）**与**次微分（Subdifferential）**？如何利用次微分给出不可微凸函数的全局最优性充要条件？',
      answer: '1. **次梯度**：若向量 $\\mathbf{g}\\in\\mathbb{R}^d$ 满足对定义域内任意 $\\mathbf{y}$ 都有\n$$f(\\mathbf{y}) \\ge f(\\mathbf{x}) + \\mathbf{g}^\\top(\\mathbf{y}-\\mathbf{x}),$$\n则称 $\\mathbf{g}$ 为 $f$ 在点 $\\mathbf{x}$ 处的一个次梯度（它给出了经过 $(\\mathbf{x}, f(\\mathbf{x}))$ 的全局仿射下界）。\n2. **次微分**：$f$ 在点 $\\mathbf{x}$ 处全体次梯度构成的集合称为次微分，记作 $\\partial f(\\mathbf{x})$。在可微点处 $\\partial f(\\mathbf{x})=\\{\\nabla f(\\mathbf{x})\\}$，在不可微折点处可以包含多个次梯度。\n3. **全局最优性充要条件**：$\\mathbf{x}^*$ 是无约束凸函数 $f$ 的全局极小点，当且仅当\n$$\\mathbf{0} \\in \\partial f(\\mathbf{x}^*).$$\n（因为 $\\mathbf{0}\\in\\partial f(\\mathbf{x}^*)$ 直接推出 $f(\\mathbf{y})\\ge f(\\mathbf{x}^*)+\\mathbf{0}^\\top(\\mathbf{y}-\\mathbf{x}^*)=f(\\mathbf{x}^*)$ 对一切 $\\mathbf{y}$ 成立。）',
      conciseAnswer: '次梯度满足 $f(y)\\ge f(x)+g^\\top(y-x)$（全局仿射下界）；次微分 $\\partial f(x)$ 是全体次梯度的集合；全局最优性充要条件为 $0\\in\\partial f(x^*)$。',
      keywords: ['次梯度', '次微分', '全局仿射下界', '集合', '0∈∂f(x*)'],
      rubric: ['写出次梯度的全局仿射下界不等式定义 (2分)', '准确区分次梯度（向量）与次微分（集合） (2分)', '写出全局最优性充要条件 0∈∂f(x*) 并简述理由 (2分)'],
      explanation: '次微分把可微凸函数的“梯度等于零 $\\nabla f(\\mathbf{x}^*)=0$”自然推广为集合包含关系 $\\mathbf{0}\\in\\partial f(\\mathbf{x}^*)$。',
      knowledgePoints: ['次梯度、次微分与不可微最优性条件'],
      sourceBasis: '最优化复习课件 P7 & 老师逐页讲解稿',
      commonMistake: '把 $0\\in\\partial f(x^*)$ 错写成 $0=\\partial f(x^*)$，忽略次微分是集合而非单个向量',
      specialtyTag: 'opt_convex',
      textbookRef: 'Lecture 04 / 复习PPT P7',
    },
    {
      type: 'short_answer',
      difficulty: 'medium',
      stem: '什么是 **$L$-光滑函数**？对于定义在整个 $\\mathbb{R}^d$ 上的可微凸函数，二次上界与梯度 $L$-Lipschitz 连续之间是什么关系？请简述光滑上界与凸性下界的几何直觉及其对步长选择的作用。',
      answer: '1. **$L$-光滑定义（二次上界）**：可微函数 $f$ 称为 $L$-光滑的（$L>0$），若对任意 $\\mathbf{x},\\mathbf{y}\\in\\mathbb{R}^d$ 满足\n$$f(\\mathbf{y}) \\le f(\\mathbf{x}) + \\nabla f(\\mathbf{x})^\\top(\\mathbf{y}-\\mathbf{x}) + \\frac{L}{2}\\|\\mathbf{y}-\\mathbf{x}\\|^2.$$\n2. **与梯度 Lipschitz 连续的关系**：梯度 $L$-Lipschitz 连续指 $\\|\\nabla f(\\mathbf{y})-\\nabla f(\\mathbf{x})\\|\\le L\\|\\mathbf{y}-\\mathbf{x}\\|$。对任意可微函数，梯度 $L$-Lipschitz 连续可推出二次上界；对定义在 $\\mathbb{R}^d$ 上的**可微凸函数**，两者完全等价。\n3. **几何直觉与步长作用**：切平面给出函数的全局下界，曲率为 $L$ 的二次抛物线给出函数的全局上界，曲线被夹在二者之间，说明梯度变化不会过于剧烈。极小化该二次代理上界直接给出安全步长 $\\gamma=1/L$，保证每步至少下降 $\\frac{1}{2L}\\|\\nabla f(\\mathbf{x})\\|^2$。',
      conciseAnswer: '$L$-光滑：$f(y)\\le f(x)+\\nabla f(x)^\\top(y-x)+\\frac{L}{2}\\|y-x\\|^2$；在 $\\mathbb{R}^d$ 可微凸函数上与 $\\|\\nabla f(y)-\\nabla f(x)\\|\\le L\\|y-x\\|$ 等价；二次抛物线从上方压住原函数，极小化该上界即得安全步长 $\\gamma=1/L$。',
      keywords: ['L-光滑', '二次上界', 'Lipschitz连续', '等价', '代理上界', '步长1/L'],
      rubric: ['写出 L-光滑二次上界不等式 (2分)', '写出梯度 L-Lipschitz 连续式并说明凸可微下二者等价 (2分)', '说明几何夹逼直觉及极小化二次上界导出步长 1/L (2分)'],
      explanation: '老师在课堂反复强调：优化算法的核心套路就是用一阶/二阶泰勒展开构造原函数的“代理上界”，把代理上界往下压就能压着原函数一起下降。',
      knowledgePoints: ['L-光滑性、二次上界与梯度 Lipschitz 连续'],
      sourceBasis: '最优化复习课件 P8 & 老师逐页讲解稿',
      commonMistake: '将二次上界不等号方向写反（与凸性一阶下界混淆），或漏写系数 1/2',
      specialtyTag: 'opt_gd',
      textbookRef: 'Lecture 02 / 复习PPT P8',
    },
    {
      type: 'short_answer',
      difficulty: 'medium',
      stem: '考虑复合优化问题 $\\min_{\\mathbf{x}} f(\\mathbf{x}) = g(\\mathbf{x}) + h(\\mathbf{x})$，其中 $g$ 可微凸、$h$ 为闭真凸函数（可能不可微）。请写出**近端算子** $\\operatorname{prox}_{\\gamma h}(\\mathbf{z})$ 的定义和**近端梯度下降**的两步更新公式，并说明当 $h(\\mathbf{x})\\equiv 0$ 以及 $h(\\mathbf{x})=I_{\\mathcal{X}}(\\mathbf{x})$（示性函数）时算法分别退化为什么？',
      answer: '1. **近端算子定义**（步长 $\\gamma>0$）：\n$$\\operatorname{prox}_{\\gamma h}(\\mathbf{z}) = \\arg\\min_{\\mathbf{u}} \\left\\{ h(\\mathbf{u}) + \\frac{1}{2\\gamma}\\|\\mathbf{u}-\\mathbf{z}\\|^2 \\right\\}.$$\n2. **近端梯度下降两步公式**：先对光滑项 $g$ 做梯度步，再对非光滑项 $h$ 做近端映射：\n$$\\mathbf{z}_k = \\mathbf{x}_k - \\gamma\\nabla g(\\mathbf{x}_k),\\qquad \\mathbf{x}_{k+1} = \\operatorname{prox}_{\\gamma h}(\\mathbf{z}_k).$$\n3. **两种重要特例**：\n- 当 $h(\\mathbf{x})\\equiv 0$ 时，$\\operatorname{prox}_{\\gamma h}(\\mathbf{z})=\\mathbf{z}$，算法退化为**普通梯度下降** $\\mathbf{x}_{k+1}=\\mathbf{x}_k-\\gamma\\nabla g(\\mathbf{x}_k)$。\n- 当 $h(\\mathbf{x})=I_{\\mathcal{X}}(\\mathbf{x})$（$\\mathbf{x}\\in\\mathcal{X}$ 时取 $0$，否则取 $+\\infty$）时，近端映射等价于欧氏投影 $\\Pi_{\\mathcal{X}}(\\mathbf{z})$，算法退化为**投影梯度下降** $\\mathbf{x}_{k+1}=\\Pi_{\\mathcal{X}}(\\mathbf{x}_k-\\gamma\\nabla g(\\mathbf{x}_k))$。',
      conciseAnswer: '$\\operatorname{prox}_{\\gamma h}(z)=\\arg\\min_u\\{h(u)+\\frac{1}{2\\gamma}\\|u-z\\|^2\\}$；先梯度步 $z=x-\\gamma\\nabla g(x)$ 再近端步；$h\\equiv 0$ 退化为普通 GD，$h=I_{\\mathcal{X}}$ 退化为投影 GD。',
      keywords: ['复合优化', '近端算子', '近端梯度下降', '示性函数', '投影梯度下降'],
      rubric: ['准确写出近端算子定义（含 1/(2γ) 系数） (2分)', '写出两步更新公式 (2分)', '准确说明 h≡0 与示性函数 I_X 两个退化特例 (2分)'],
      explanation: '近端梯度下降本质上是对光滑部分 $g$ 做二次上界近似并配方，保留不可微项 $h$ 原样求解，把无约束 GD、投影 GD 与 Lasso 软阈值统一到一个框架下。',
      knowledgePoints: ['复合优化与近端梯度下降（近端算子）'],
      sourceBasis: '最优化复习课件 P13 & 老师逐页讲解稿',
      commonMistake: '漏写近端算子距离项前的系数 1/(2γ)，或把示性函数在集合外的值错写成 1',
      specialtyTag: 'opt_constrained',
      textbookRef: 'Lecture 04 / 复习PPT P13',
    },
    {
      type: 'short_answer',
      difficulty: 'medium',
      stem: '简述约束优化中 **Frank–Wolfe（条件梯度）算法**的两步迭代过程、为什么它能省去欧氏投影仍保持每一步迭代可行，以及在 $\\ell_1$ 单位球上求解线性最小化子问题（LMO）的基本思路（含 $\\mathbf{g}=\\mathbf{0}$ 或多个坐标并列最大时的处理）。',
      answer: '1. **两步迭代过程**（可行域 $\\mathcal{X}$ 为非空紧凸集）：\n- 第 1 步（线性最小化子问题 LMO）：给定当前梯度 $\\mathbf{g}=\\nabla f(\\mathbf{x}_k)$，最小化一阶线性近似\n$$\\mathbf{s}_k \\in \\arg\\min_{\\mathbf{u}\\in\\mathcal{X}} \\mathbf{g}^\\top \\mathbf{u}.$$\n- 第 2 步（线段凸组合更新）：选取步长 $0\\le\\gamma_k\\le 1$，沿连接 $\\mathbf{x}_k$ 与 $\\mathbf{s}_k$ 的线段移动：\n$$\\mathbf{x}_{k+1} = (1-\\gamma_k)\\mathbf{x}_k + \\gamma_k \\mathbf{s}_k.$$\n2. **为何免投影仍保可行**：$\\mathbf{x}_k\\in\\mathcal{X}$ 且 $\\mathbf{s}_k\\in\\mathcal{X}$，因为 $\\mathcal{X}$ 是凸集，只要 $0\\le\\gamma_k\\le 1$，两点连线上的任意凸组合都必然落在 $\\mathcal{X}$ 内，因此每一步都可省去欧氏投影。\n3. **$\\ell_1$ 单位球上 LMO 思路**：对 $\\|\\mathbf{s}\\|_1\\le 1$，先放缩得下界 $\\mathbf{g}^\\top\\mathbf{s}\\ge -\\|\\mathbf{g}\\|_\\infty$；当 $\\mathbf{g}\\neq\\mathbf{0}$ 时，取绝对值最大的坐标 $j$ 并在该坐标取反号 $\\mathbf{s}^*=-\\operatorname{sign}(g_j)\\mathbf{e}_j$ 达到下界；若多个坐标并列最大，任选其一即可；若 $\\mathbf{g}=\\mathbf{0}$，则所有可行点都是最优解。',
      conciseAnswer: '两步：求线性子问题 $s\\in\\arg\\min_{u\\in\\mathcal{X}} g^\\top u$，再凸组合 $x^+=(1-\\gamma)x+\\gamma s$ ($0\\le\\gamma\\le 1$)；由凸集性质保可行故免投影；$\\ell_1$ 球取最大绝对值坐标反号 $-\\operatorname{sign}(g_j)e_j$。',
      keywords: ['Frank-Wolfe', 'LMO', '凸组合', '免投影', '一范数单位球'],
      rubric: ['写出线性子问题与凸组合两步更新公式 (2分)', '说明两个端点在凸集内且 0≤γ≤1 保证整条线段可行故免投影 (2分)', '说明 L1 单位球构造 s*=-sign(g_j)e_j 及并列最大/零梯度情形 (2分)'],
      explanation: '严格紧扣复习 PPT 第 16–17 页：核心是“线性子问题 + 凸组合免投影”以及 $\\ell_1$ 单位球 LMO 的下界与构造。',
      knowledgePoints: ['Frank-Wolfe 算法（保可行性）与 L1 单位球 LMO'],
      sourceBasis: '最优化复习课件 P16–17 & 老师逐页讲解稿',
      commonMistake: '步长忘记限制在 [0,1] 内，或漏答 g=0 / 多坐标并列最大时的处理',
      specialtyTag: 'opt_constrained',
      textbookRef: 'Lecture 07 / 复习PPT P16-17',
    },
    {
      type: 'short_answer',
      difficulty: 'medium',
      stem: '简述**牛顿法**与**拟牛顿法**的核心思想差异，写出拟牛顿法中分别近似 Hessian 矩阵 $H_k$ 与近似逆 Hessian 矩阵 $B_k$ 时的**割线条件**和更新方向公式，并说明当真实 Hessian 可逆但不正定时牛顿法可能出现什么问题？',
      answer: '1. **核心差异**：牛顿法每步需计算精确的二阶 Hessian 矩阵 $\\nabla^2 f(\\mathbf{x}_k)$ 并求解线性方程组 $\\nabla^2 f(\\mathbf{x}_k)\\mathbf{d}_k=-\\nabla f(\\mathbf{x}_k)$，高维下计算与求逆代价高昂；拟牛顿法仅利用相邻两步的位移 $\\mathbf{s}_k=\\mathbf{x}_k-\\mathbf{x}_{k-1}$ 与梯度差 $\\mathbf{y}_k=\\nabla f(\\mathbf{x}_k)-\\nabla f(\\mathbf{x}_{k-1})$（用差分代替微分）来递推构造曲率近似矩阵。\n2. **两组割线条件与方向公式**：\n- 近似 Hessian 矩阵 $H_k\\approx\\nabla^2 f(\\mathbf{x}_k)$：割线条件为 $H_k \\mathbf{s}_k = \\mathbf{y}_k$，解 $H_k\\mathbf{d}_k=-\\nabla f(\\mathbf{x}_k)$ 得方向。\n- 近似逆 Hessian 矩阵 $B_k\\approx[\\nabla^2 f(\\mathbf{x}_k)]^{-1}$：割线条件为 $B_k \\mathbf{y}_k = \\mathbf{s}_k$，直接算 $\\mathbf{d}_k=-B_k\\nabla f(\\mathbf{x}_k)$（无需矩阵求逆）。\n3. **Hessian 可逆但不正定的问题**：此时局部二次模型不再严格凸，解出的牛顿步指向的是模型的驻点而非极小点，迭代可能走向**局部极大点或鞍点**（如 $f(x)=-x^2$ 一步跳到极大点 $0$）。',
      conciseAnswer: '牛顿法用精确二阶导；拟牛顿用相邻位移 $s_k$ 与梯度差 $y_k$ 近似曲率。$H_k s_k=y_k, H_k d_k=-g_k$；$B_k y_k=s_k, d_k=-B_k g_k$。Hessian 不正定时可能收敛到极大点或鞍点。',
      keywords: ['牛顿法', '拟牛顿法', '割线条件', 'Hs=y', 'By=s', '非正定Hessian', '极大点/鞍点'],
      rubric: ['讲清牛顿法与拟牛顿法计算曲率方式的差异 (2分)', '准确写出 H_k 与 B_k 两组割线条件及方向公式 (2.5分)', '指出 Hessian 可逆但不正定时会解出驻点/走向极大点或鞍点 (1.5分)'],
      explanation: '复习 PPT P20、P21、P23 专门强调：记住 $H_k$ 与 $B_k$ 的互逆关系就不会写混两组公式，一维时 $H_k=y_k/s_k$ 就是经典割线斜率。',
      knowledgePoints: ['牛顿法局部二次模型与二次函数一步到达驻点', '拟牛顿法与割线条件'],
      sourceBasis: '最优化复习课件 P20, P21, P23 & 老师逐页讲解稿',
      commonMistake: '把近似逆 Hessian 的割线条件错写成 B_k s_k = y_k',
      specialtyTag: 'opt_second_order',
      textbookRef: 'Lecture 06 / 复习PPT P20, P23',
    },
    {
      type: 'short_answer',
      difficulty: 'easy',
      stem: '【复习PPT P18–19】在有限和优化 $f(\\mathbf{x})=\\frac{1}{n}\\sum_{i=1}^n f_i(\\mathbf{x})$ 中：（1）为什么随机梯度下降（SGD）在均匀抽样下仍能有效优化，它能否保证每一步目标函数值都严格下降？（2）小批量平均（Mini-batch）降低均方误差的关键概率假设是什么？若破坏该假设会出现什么现象？',
      answer: '1. **无偏性与单步行为**：固定当前点 $\\mathbf{x}$ 时，每个样本下标被等概率 $1/n$ 抽中，随机梯度 $\\mathbf{g}=\\nabla f_i(\\mathbf{x})$ 的条件期望严格等于全梯度 $\\mathbb{E}[\\mathbf{g}\\mid\\mathbf{x}]=\\nabla f(\\mathbf{x})$，因此**在平均意义下**沿负梯度方向下降；但无偏性只描述平均效果，**单次随机更新仍可能使目标函数值升高**。\n2. **小批量降方差的关键前提**：要求批量中的 $m$ 个随机梯度**独立同分布（i.i.d.）且无偏**（从而展开均方误差时不同样本间的交叉项 $\\mathbb{E}[\\mathbf{e}_j^\\top\\mathbf{e}_k]=0$ 消失），此时均方误差按 $1/m$ 缩小，满足 $\\mathbb{E}\\|G-\\mu\\|^2\\le B^2/m$。\n3. **反例**：若批量中的 $m$ 个样本只是重复复制同一次抽样（完全不独立），平均后 $G=g_1$，均方误差完全不随 $m$ 减小。',
      conciseAnswer: '均匀抽样使 $\\mathbb{E}[g\\mid x]=\\nabla f(x)$（平均下降，但单步可能升高）；小批量按 $1/m$ 降均方误差依赖 $m$ 个样本独立同分布且无偏，若重复同一抽样则误差不降。',
      keywords: ['随机梯度', '无偏性', '单步可能升高', '独立同分布', '均方误差', '1/m'],
      rubric: ['说明均匀抽样给出条件无偏估计但单步仍可能升高 (2.5分)', '指出小批量降方差依赖 i.i.d. 与无偏使交叉项为零 (2分)', '给出重复同一次抽样导致误差不变的反例 (1.5分)'],
      explanation: '严格紧扣复习 PPT 第 18–19 页的核心概念辨析要点。',
      knowledgePoints: ['SGD 均匀抽样无偏性与小批量方差缩减'],
      sourceBasis: '最优化复习课件 P18–19 & 老师逐页讲解稿',
      commonMistake: '误把无偏性理解成每一步目标函数值必单调下降',
      specialtyTag: 'opt_sgd',
      textbookRef: 'Lecture 05 / 复习PPT P18-19',
    },
    {
      type: 'short_answer',
      difficulty: 'medium',
      stem: '【复习PPT P24】简述**预条件梯度下降**如何通过线性变量替换 $\\mathbf{x}=R\\mathbf{y}$ 产生预条件矩阵 $P=RR^\\top$，并从等高线几何角度（如 $x_1^2+x_2^2$ 与 $x_1^2+3x_2^2$）解释预条件为什么能加速梯度下降的收敛？',
      answer: '1. **变量替换产生预条件矩阵**：令 $\\mathbf{x}=R\\mathbf{y}$ 并定义 $g(\\mathbf{y})=f(R\\mathbf{y})$。在 $\\mathbf{y}$ 空间运行普通梯度下降 $\\mathbf{y}_{k+1}=\\mathbf{y}_k-\\eta\\nabla g(\\mathbf{y}_k)$，由链式法则 $\\nabla g(\\mathbf{y})=R^\\top\\nabla f(R\\mathbf{y})$；再两边左乘 $R$ 映回原空间，即得\n$$\\mathbf{x}_{k+1} = \\mathbf{x}_k - \\eta (RR^\\top)\\nabla f(\\mathbf{x}_k),$$\n其中对称正定矩阵 $P=RR^\\top$ 称为预条件矩阵。\n2. **等高线几何解释**：当目标函数各方向曲率差异较大时（如 $x_1^2+3x_2^2$ 的扁椭圆等高线），负梯度方向并不指向圆心（最优点），迭代易呈“之字形”震荡、收敛变慢；通过合适的线性变换 $R$ 对坐标尺度重新缩放，将病态椭圆拉成近似同心圆（如 $y_1^2+y_2^2$），此时任意点的负梯度都直指最优点，从而显著加快收敛。',
      conciseAnswer: '令 $x=Ry, g(y)=f(Ry)$，在 $y$ 空间做 GD 经 $\\nabla g(y)=R^\\top\\nabla f(x)$ 与左乘 $R$ 得 $x^+=x-\\eta(RR^\\top)\\nabla f(x)$，预条件矩阵 $P=RR^\\top$ 通过缩放各方向尺度把扁椭圆等高线拉近圆形，消除之字形震荡。',
      keywords: ['变量替换', '链式法则', '预条件矩阵P=RRᵀ', '椭圆等高线', '尺度缩放'],
      rubric: ['写出 x=Ry、链式法则 ∇g(y)=Rᵀ∇f(Ry) 与左乘 R 导出 P=RRᵀ (3.5分)', '从圆形 vs 椭圆等高线（负梯度是否指向最优点）解释加速原因 (2.5分)'],
      explanation: '对应复习 PPT 第 24 页与逐页讲解稿核心强调：“预条件梯度下降大家是一定要知道的”。',
      knowledgePoints: ['变量替换与预条件梯度下降'],
      sourceBasis: '最优化复习课件 P24 & 老师逐页讲解稿',
      commonMistake: '漏掉链式法则的转置写成 P=R² 或只背公式不讲椭圆等高线的几何原因',
      specialtyTag: 'opt_second_order',
      textbookRef: 'Lecture 08 / 复习PPT P24',
    },
    {
      type: 'short_answer',
      difficulty: 'medium',
      stem: '【复习课件第26页·假设检验与反例综合题】请逐一判断以下三个结论是否必然成立，并分别给出**成立所需的关键假设**以及**去掉假设时的具体公式或反例**：\n(1) 可微函数在某点梯度为零，能否断定它取得全局最小值？\n(2) 固定步长等于 $2/\\lambda_{\\max}$ 时，正定二次函数的梯度下降一定收敛吗？\n(3) 增加小批量（Mini-batch）大小 $m$，随机梯度均方误差一定按 $1/m$ 缩小吗？',
      answer: '(1) **不一定成立**。\n- 关键假设：函数须为**凸函数**（且无约束）。\n- 反例：$f(x)=-x^2$ 在 $x=0$ 处 $f\'(0)=0$，但 $x=0$ 是**全局极大点**而非极小点（或 $f(x)=x^3$ 在 $x=0$ 处是鞍点/拐点）。\n(2) **不一定收敛**。\n- 关键假设：须严格满足 $0<\\gamma<2/\\lambda_{\\max}$。\n- 反例分析：对 $f(\\mathbf{x})=\\frac{1}{2}\\mathbf{x}^\\top Q\\mathbf{x}$，当 $\\gamma=2/\\lambda_{\\max}$ 时，最大特征值方向上的放大因子为 $1-\\gamma\\lambda_{\\max}=-1$。只要初始点在该特征向量方向上有非零分量 $c_1\\neq 0$，则 $c_1^{(k)}=(-1)^k c_1$ 会持续正负变号等幅振荡，永不收敛到 $0$。\n(3) **不一定按 $1/m$ 缩小**。\n- 关键假设：$m$ 个随机梯度必须**独立同分布（i.i.d.）且无偏**（使交叉项期望为零）。\n- 反例：若这 $m$ 个样本都只是重复复制同一次抽样 $g_1=g_2=\\cdots=g_m$，则平均后 $G=g_1$，均方误差 $\\mathbb{E}\\|G-\\mu\\|^2=\\mathbb{E}\\|g_1-\\mu\\|^2$ 完全不会随 $m$ 减小。',
      conciseAnswer: '(1) 否，需凸性；反例 $f(x)=-x^2$ 在 0 处极大。(2) 否，需严格 $\\gamma<2/\\lambda_{\\max}$；边界处最大特征值方向放大因子 $-1$ 持续变号振荡。(3) 否，需 i.i.d. 且无偏；若重复同一次抽样则误差不变。',
      keywords: ['凸性', '反例-x²', '边界步长2/λmax', '振荡变号', '独立同分布', '重复抽样'],
      rubric: ['第(1)问：判断+凸性假设+有效反例 (2分)', '第(2)问：判断+放大因子为-1持续变号振荡说明 (2分)', '第(3)问：判断+i.i.d.无偏前提+重复抽样反例 (2分)'],
      explanation: '这道题直接来自老师 26 页复习课件的压轴总结页（第 26 页），横跨模块 01、02、04 三大核心假设，极易以简答辨析题形式出现在期末试卷中！',
      knowledgePoints: ['无约束与凸集约束一阶最优性条件', '梯度下降迭代计算与正定二次型步长稳定域', 'SGD 均匀抽样无偏性与小批量方差缩减'],
      sourceBasis: '最优化复习课件 P26（原页压轴思考题）',
      commonMistake: '只答“不一定”而不给出明确数学反例或核心前提',
      specialtyTag: 'opt_convex',
      textbookRef: '复习PPT P26',
    },

    // ==================== 二、计算题（9 题，每题 10 分） ====================
    {
      type: 'calculation',
      difficulty: 'medium',
      stem: '【第2次作业第1题 / 复习PPT P10】设二次函数 $f(\\mathbf{x})=\\frac{1}{2}\\mathbf{x}^\\top Q\\mathbf{x}$，其中 $Q\\in\\mathbb{R}^{d\\times d}$ 为对称正定矩阵，其特征值满足 $\\lambda_1>\\lambda_2>\\cdots>\\lambda_d>0$。考虑以固定步长 $\\gamma>0$ 运行梯度下降 $\\mathbf{x}_{k+1}=\\mathbf{x}_k-\\gamma\\nabla f(\\mathbf{x}_k)$。\n(1) 推导迭代矩阵及各特征向量方向上分量的递推关系；\n(2) 求保证对任意初始点 $\\mathbf{x}_0$ 都收敛到全局极小点 $\\mathbf{0}$ 的步长范围；\n(3) 求最小临界阈值 $\\tilde{\\gamma}>0$，使得对任意 $\\gamma>\\tilde{\\gamma}$，算法在某些初始点下必然发散，并说明 $\\gamma=\\tilde{\\gamma}$ 时的行为。',
      answer: '(1) 梯度 $\\nabla f(\\mathbf{x})=Q\\mathbf{x}$，故 $\\mathbf{x}_{k+1}=(I-\\gamma Q)\\mathbf{x}_k$。将 $Q$ 正交对角化为 $Q=U\\Lambda U^\\top$（$U=[\\mathbf{u}_1,\\dots,\\mathbf{u}_d]$），令 $\\mathbf{c}_k=U^\\top\\mathbf{x}_k$，则各特征方向解耦为\n$$c_{i,k+1} = (1-\\gamma\\lambda_i) c_{i,k} = (1-\\gamma\\lambda_i)^{k+1} c_{i,0}\\quad (i=1,\\dots,d).$$\n(2) 要对任意初值 $\\mathbf{x}_0$ 均有 $\\mathbf{x}_k\\to\\mathbf{0}$，充要条件是所有特征方向的放大因子满足 $|1-\\gamma\\lambda_i|<1$，即 $0<\\gamma\\lambda_i<2$ 对所有 $i$ 成立，解得\n$$0 < \\gamma < \\frac{2}{\\lambda_1} = \\frac{2}{\\lambda_{\\max}}.$$\n(3) 满足条件的最小阈值为 $\\tilde{\\gamma}=\\frac{2}{\\lambda_1}$。\n- 当 $\\gamma>\\frac{2}{\\lambda_1}$ 时，$|1-\\gamma\\lambda_1|>1$，取初始点 $\\mathbf{x}_0=\\mathbf{u}_1$（最大特征值对应特征向量），则 $\\|\\mathbf{x}_k\\|=|1-\\gamma\\lambda_1|^k\\|\\mathbf{u}_1\\|\\to+\\infty$，必然发散。\n- 当 $\\gamma=\\frac{2}{\\lambda_1}$ 时，$1-\\gamma\\lambda_1=-1$，若 $c_{1,0}\\neq 0$，则该分量 $c_{1,k}=(-1)^k c_{1,0}$ 持续变号等幅振荡，不收敛（但不趋于无穷）。',
      rubric: ['正确计算梯度并写出迭代矩阵 x_{k+1}=(I-γQ)x_k (2分)', '特征分解得到各方向分量递推 c_{i,k+1}=(1-γλ_i)c_{i,k} (3分)', '由 |1-γλ_i|<1 推出稳定范围 0<γ<2/λ_1 与阈值 2/λ_1 (3分)', '明确构造发散初值 u_1 并分析边界 γ=2/λ_1 的变号振荡行为 (2分)'],
      explanation: '本题考查梯度下降学习率上限的本质来源：最大特征值（最大曲率）决定最严格的上界 $2/\\lambda_{\\max}$。',
      knowledgePoints: ['梯度下降迭代计算与正定二次型步长稳定域'],
      sourceBasis: 'Homework2 第1题 & 最优化复习课件 P10',
      commonMistake: '错用最小特征值 λ_d 写界，或忽略说明 γ>2/λ_1 时需要取在 u_1 方向有非零分量的初值',
      specialtyTag: 'opt_gd',
      textbookRef: 'Lecture 02 / 复习PPT P10 / 作业2(1)',
    },
    {
      type: 'calculation',
      difficulty: 'easy',
      stem: '【复习PPT P9 讲义例题】考虑二元二次函数 $f(u,v) = 2(u-4)^2 + 3(v-3)^2$，从初始点 $(u_0,v_0)^\\top=(0,0)^\\top$ 出发，使用固定步长 $\\gamma=0.1$ 进行梯度下降。\n(1) 写出梯度 $\\nabla f(u,v)$ 与单步坐标迭代公式；\n(2) 计算前两步迭代点 $(u_1,v_1)^\\top$ 和 $(u_2,v_2)^\\top$；\n(3) 写出第 $k$ 步到最优点 $(4,3)^\\top$ 的坐标误差公式，并求使梯度下降收敛的最大允许步长上限。',
      answer: '(1) 梯度为\n$$\\nabla f(u,v) = \\begin{pmatrix} 4(u-4) \\\\ 6(v-3) \\end{pmatrix}.$$\n代入步长 $\\gamma=0.1$ 得坐标递推式：\n$$u_{k+1} = u_k - 0.4(u_k-4) = 0.6 u_k + 1.6,\\qquad v_{k+1} = v_k - 0.6(v_k-3) = 0.4 v_k + 1.8.$$\n(2) 从 $(0,0)^\\top$ 出发：\n- 第 1 步：$u_1 = 1.6,\\ v_1 = 1.8$，即 $(1.6, 1.8)^\\top$；\n- 第 2 步：$u_2 = 0.6\\times 1.6+1.6 = 2.56,\\ v_2 = 0.4\\times 1.8+1.8 = 2.52$，即 $(2.56, 2.52)^\\top$。\n(3) 坐标误差满足 $u_{k+1}-4 = 0.6(u_k-4),\\ v_{k+1}-3 = 0.4(v_k-3)$，故\n$$u_k - 4 = -4\\cdot(0.6)^k,\\qquad v_k - 3 = -3\\cdot(0.4)^k.$$\nHessian 矩阵为 $\\operatorname{diag}(4, 6)$，最大特征值 $\\lambda_{\\max}=6$，故收敛步长范围为 $0<\\gamma<\\frac{2}{6}=\\frac{1}{3}$。',
      rubric: ['正确求得梯度 (2分)', '正确化简坐标迭代式 (2分)', '准确算出第 1、2 步坐标 (2.5分)', '正确给出误差通项及最大收敛步长上限 1/3 (3.5分)'],
      explanation: '将 $f$ 写成二次型形式可见两个坐标相互独立，误差分别按 $0.6^k$ 和 $0.4^k$ 指数衰减，非常方便考场快速验算。',
      knowledgePoints: ['梯度下降迭代计算与正定二次型步长稳定域'],
      sourceBasis: '最优化复习课件 P9 & 讲义例题',
      commonMistake: '求偏导时漏掉复合系数（错写成 2(u-4) 而非 4(u-4)），或把 Hessian 对角元错写成 2 和 3（正确为 4 和 6）',
      specialtyTag: 'opt_gd',
      textbookRef: 'Lecture 02 / 复习PPT P9',
    },
    {
      type: 'calculation',
      difficulty: 'medium',
      stem: '【复习PPT P25 综合计算题】考虑二次函数 $f(u,v) = u^2 + 4v^2$，从初始点 $\\mathbf{x}_0=(1,1)^\\top$ 出发，请分别计算以下三种方法的第一步迭代结果 $\\mathbf{x}_1$，并比较三者特点：\n(1) 普通梯度下降（步长 $\\gamma=1/4$）；\n(2) 增加非负约束 $\\mathcal{X}=\\{(u,v):u\\ge 0, v\\ge 0\\}$ 的投影梯度下降（步长 $\\gamma=1/4$）；\n(3) 无约束牛顿法（单位步长）。',
      answer: '首先计算梯度与 Hessian：\n$$\\nabla f(u,v)=\\begin{pmatrix} 2u \\\\ 8v \\end{pmatrix},\\quad \\nabla f(\\mathbf{x}_0)=\\begin{pmatrix} 2 \\\\ 8 \\end{pmatrix},\\quad \\nabla^2 f(u,v)=\\begin{pmatrix} 2 & 0 \\\\ 0 & 8 \\end{pmatrix}.$$\n(1) **普通梯度下降**（$\\gamma=1/4$）：\n$$\\mathbf{x}_1^{\\text{GD}} = \\begin{pmatrix} 1 \\\\ 1 \\end{pmatrix} - \\frac{1}{4}\\begin{pmatrix} 2 \\\\ 8 \\end{pmatrix} = \\begin{pmatrix} 1/2 \\\\ -1 \\end{pmatrix}.$$\n（注意 $\\gamma=1/4=2/\\lambda_{\\max}=2/8$，第二个分量乘以 $-1$ 恰好处于边界振荡状态！）\n(2) **投影梯度下降**（$\\mathcal{X}=\\mathbb{R}_+^2,\\ \\gamma=1/4$）：\n先走梯度步得 $(1/2,-1)^\\top$，再投影到非负象限 $\\Pi_{\\mathbb{R}_+^2}(a,b)=(\\max(0,a),\\max(0,b))$，得\n$$\\mathbf{x}_1^{\\text{PGD}} = \\begin{pmatrix} 1/2 \\\\ 0 \\end{pmatrix}.$$\n(3) **无约束牛顿法**：\n牛顿方向 $\\mathbf{d}_0 = -H^{-1}\\nabla f(\\mathbf{x}_0) = -\\begin{pmatrix} 1/2 & 0 \\\\ 0 & 1/8 \\end{pmatrix}\\begin{pmatrix} 2 \\\\ 8 \\end{pmatrix} = \\begin{pmatrix} -1 \\\\ -1 \\end{pmatrix}$，故\n$$\\mathbf{x}_1^{\\text{Newton}} = \\mathbf{x}_0 + \\mathbf{d}_0 = \\begin{pmatrix} 0 \\\\ 0 \\end{pmatrix}.$$\n**比较**：普通 GD 在大曲率方向步长过大越过 $0$ 发生反向振荡；非负投影把越界的第二分量截断到了最优点 $0$；牛顿法利用二阶曲率缩放各方向，对正定二次型一步直达全局极小点 $(0,0)^\\top$。',
      rubric: ['正确计算梯度 (2,8)ᵀ 与 Hessian diag(2,8) (2分)', '普通梯度下降结果 (1/2, -1)ᵀ 正确 (2.5分)', '投影梯度下降结果 (1/2, 0)ᵀ 正确 (2.5分)', '牛顿方向 (-1,-1)ᵀ 与一步到达 (0,0)ᵀ 正确及简短对比 (3分)'],
      explanation: '这道题来自复习 PPT 第 25 页，是把梯度下降、投影梯度下降、牛顿法三大算法串联对比的绝佳考场综合计算题！',
      knowledgePoints: ['梯度下降迭代计算与正定二次型步长稳定域', '欧氏投影、钝角不等式与区间投影轨迹', '牛顿法局部二次模型与二次函数一步到达驻点'],
      sourceBasis: '最优化复习课件 P25（综合练习）',
      commonMistake: '将 Hessian 误写为 diag(1, 4) 而非 diag(2, 8)，导致牛顿步和步长分析全部算错',
      specialtyTag: 'opt_second_order',
      textbookRef: '复习PPT P25',
    },
    {
      type: 'calculation',
      difficulty: 'hard',
      stem: '【第2次作业第2题 / 复习PPT P14–15】考虑函数 $f:[1,3]\\to\\mathbb{R}$，$f(x)=x^2-4x+3$，约束集 $\\mathcal{X}=[1,3]$。采用固定步长 $\\gamma>0$ 的投影梯度下降 $x_{k+1}=P_{\\mathcal{X}}(x_k-\\gamma\\nabla f(x_k))$，其中初始点 $x_0\\in[1,3]$ 和步长 $\\gamma>0$ 可任意选取。\n(1) 令 $z_k=x_k-2$，推导 $z_{k+1}$ 的递推式，并分类讨论 $|1-2\\gamma|<1$ 与 $|1-2\\gamma|\\ge 1$ 时的轨迹特征；\n(2) 判断以下五种情形哪些是**不可能出现**的，并逐一给出严谨计算理由：\n① $x_7=3$ 且 $x_{14}=1$；\n② $x_7=1.2$ 且 $x_{14}=3$ 且 $x_{21}=1$；\n③ $x_7=1.2$ 且 $x_{14}=1.6$ 且 $x_{21}=1.8$；\n④ $x_7=1.5$ 且 $x_{14}=2.5$；\n⑤ $x_7=1.2$ 且 $x_{14}=1.8$ 且 $x_{21}=2.4$。',
      answer: '(1) 因 $f\'(x)=2x-4=2(x-2)$，令 $z_k=x_k-2\\in[-1,1]$，$a=1-2\\gamma<1$，则\n$$z_{k+1} = \\operatorname{clip}_{[-1,1]}(a z_k) = \\min(1,\\max(-1, a z_k)).$$\n- 若 $|a|<1$（即 $0<\\gamma<1$）：每步严格压缩且绝不触发端点截断，满足 $z_k = a^k z_0$，$|z_k|$ 严格单调递减；\n- 若 $a\\le -1$（即 $\\gamma\\ge 1$）：$|z_k|$ 单调不减，一旦达到端点 $|z|=1$ 就永久停留在端点（$a\\le -1$ 时在 $1$ 和 $3$ 之间每步交替变号）。\n(2) 逐一判别（以 7 步为间隔，缩放因子为 $a^7$）：\n- **① 可能出现**：取 $x_0=1$（$z_0=-1$）、$a=-1$（$\\gamma=1$），则 $z_k=(-1)^{k+1}$，奇数步 $z_7=1\\Rightarrow x_7=3$，偶数步 $z_{14}=-1\\Rightarrow x_{14}=1$。\n- **② 可能出现**：取 $a\\le -1$ 使 $|z_k|$ 放大并反号，适当选 $z_0$ 和 $a<-1$ 使 $z_7=-0.8$（$x_7=1.2$），再经过 7 步放大至 $|a^7(-0.8)|\\ge 1$ 且反号被投影截断至 $z_{14}=1$（$x_{14}=3$），再过 7 步（奇数步变号）到 $z_{21}=-1$（$x_{21}=1$）。例如取 $a=-1.1$，则 $z_0=-0.8/(-1.1)^7\\approx 0.41\\in[-1,1]$ 完全可行！\n- **③ 不可能出现**：偏差 $z_7=-0.8, z_{14}=-0.4, z_{21}=-0.2$，绝对值严格减小故必有 $|a|<1$ 且未触发投影，于是 $a^7=z_{14}/z_7=0.5$。向前反推 7 步得初始偏差 $z_0 = z_7 / a^7 = -0.8 / 0.5 = -1.6$，即 $x_0 = 0.4 \\notin [1,3]$，超出可行域矛盾！\n- **④ 可能出现**：偏差 $z_7=-0.5, z_{14}=+0.5$，只需 $|z_{14}|=|z_7|$ 且反号，取 $a=-1$（$\\gamma=1$）、$z_0=+0.5$（$x_0=2.5\\in[1,3]$），则 $z_7=-0.5\\Rightarrow x_7=1.5$，$z_{14}=+0.5\\Rightarrow x_{14}=2.5$。\n- **⑤ 不可能出现**：偏差 $z_7=-0.8, z_{14}=-0.2, z_{21}=+0.4$。前两步 $|z|$ 减小（$0.8\\to 0.2$）要求 $|a|<1$，但后两步 $|z|$ 增大（$0.2\\to 0.4$）又要求 $|a|>1$，互相矛盾！\n\n**结论**：不可能出现的情形是 **③ 和 ⑤**。',
      rubric: ['正确做中心平移 z=x-2 并给出投影递推 z^+=clip(az), a=1-2γ (2.5分)', '正确分析 |a|<1 与 a≤-1 的轨迹单调性/端点特征 (2分)', '准确反推 ③ 的初值 x_0=0.4 越界证其不可能 (2.5分)', '准确指出 ⑤ 绝对值先减后增矛盾证其不可能，并验证 ①②④ 可实现 (3分)'],
      explanation: '这道作业原题极富技巧性，复习 PPT 专门用了 P14 和 P15 两整页剖析它！核心抓手有两条：① $|z_k|$ 必具单调性（不能先降后升）；② $|a|<1$ 时一定反推 $z_0=z_k/a^k$ 检查初值是否落在 $[-1,1]$ 内！',
      knowledgePoints: ['欧氏投影、钝角不等式与区间投影轨迹'],
      sourceBasis: 'Homework2 第2题 & 最优化复习课件 P14-15',
      commonMistake: '漏看 ③ 虽然满足等比递减，但反推初始点 x_0=0.4 已超出区间 [1,3]；或误判 ② 不可达（其实 a<-1 放大后截断可以实现）',
      specialtyTag: 'opt_constrained',
      textbookRef: 'Lecture 03 / 复习PPT P14-15 / 作业2(2)',
    },
    {
      type: 'calculation',
      difficulty: 'medium',
      stem: '【复习PPT P14–15 变式】在闭区间 $\\mathcal{X}=[1,3]$ 上最小化 $f(x)=x^2-4x+3$：\n(1) 从 $x_0=1$ 出发，分别取步长 $\\gamma=0.25$ 与 $\\gamma=1.5$，计算投影梯度下降的前 3 步迭代点 $x_1, x_2, x_3$；\n(2) 若固定步长运行该算法，第 2、4、6 步能否依次取到 $1.4,\\ 1.7,\\ 1.85$？请给出严格计算判断。',
      answer: '由 $f\'(x)=2(x-2)$，令 $z_k=x_k-2,\\ a=1-2\\gamma$，则 $z_{k+1}=\\min(1,\\max(-1, a z_k))$，$x_k=2+z_k$。\n(1) $x_0=1\\Rightarrow z_0=-1$：\n- 当 $\\gamma=0.25$ 时，$a=1-0.5=0.5$，无截断：$z_1=-0.5, z_2=-0.25, z_3=-0.125$，故\n$$x_1 = 1.5,\\quad x_2 = 1.75,\\quad x_3 = 1.875.$$\n- 当 $\\gamma=1.5$ 时，$a=1-3=-2$：$z_1=\\operatorname{clip}((-2)(-1))=1\\Rightarrow x_1=3$；$z_2=\\operatorname{clip}(-2)=-1\\Rightarrow x_2=1$；$z_3=1\\Rightarrow x_3=3$。迭代点在两个端点 $1$ 与 $3$ 之间交替。\n(2) **不能**。减去中心 $2$ 得三次偏差：$z_2=-0.6,\\ z_4=-0.3,\\ z_6=-0.15$。绝对值严格递减，必有 $|a|<1$，不触发投影，故每两步缩放因子为\n$$a^2 = \\frac{z_4}{z_2} = \\frac{-0.3}{-0.6} = 0.5.$$\n向前反推两步得初始偏差 $z_0 = \\frac{z_2}{a^2} = \\frac{-0.6}{0.5} = -1.2$，对应 $x_0 = 2 - 1.2 = 0.8 \\notin [1,3]$，初始点越界，故不存在这样的轨迹。',
      rubric: ['γ=0.25 时准确算出 1.5, 1.75, 1.875 (3分)', 'γ=1.5 时准确算出端点交替 3, 1, 3 (2.5分)', '正确计算 a²=0.5 并反推 z_0=-1.2 (x_0=0.8) 越界得出否定结论 (4.5分)'],
      explanation: '直接取材于复习 PPT 第 14、15 页的完整例题，是作业2第2题的精简数值版，非常适合 10 分计算题考查。',
      knowledgePoints: ['欧氏投影、钝角不等式与区间投影轨迹'],
      sourceBasis: '最优化复习课件 P14, P15',
      commonMistake: '第(2)问看到 -0.6, -0.3, -0.15 恰好成公比 1/2 的等比数列就直接答“可以”，忘了反推第 0 步 x_0',
      specialtyTag: 'opt_constrained',
      textbookRef: '复习PPT P14-15',
    },
    {
      type: 'calculation',
      difficulty: 'easy',
      stem: '【复习PPT P7】求以下两个不可微凸函数的次微分，并利用最优性条件 $0\\in\\partial f(x^*)$ 验证它们的全局极小点：\n(1) 一元函数 $f(x)=|x|$ 在任意 $x\\in\\mathbb{R}$ 处的次微分 $\\partial f(x)$；\n(2) 多元 $\\ell_1$ 范数 $F(\\mathbf{x})=\\|\\mathbf{x}\\|_1=\\sum_{i=1}^d |x_i|$ 在任意 $\\mathbf{x}\\in\\mathbb{R}^d$ 处的次微分 $\\partial F(\\mathbf{x})$。',
      answer: '(1) 对 $f(x)=|x|$ 分三种情况：\n- 当 $x>0$ 时，$f$ 可微且 $f\'(x)=1$，故 $\\partial f(x)=\\{1\\}$；\n- 当 $x<0$ 时，$f$ 可微且 $f\'(x)=-1$，故 $\\partial f(x)=\\{-1\\}$；\n- 当 $x=0$ 时，由次梯度定义要求对一切 $y\\in\\mathbb{R}$ 有 $|y|\\ge 0 + g(y-0)=gy$。取 $y>0$ 得 $g\\le 1$；取 $y<0$ 得 $g\\ge -1$；反之 $|g|\\le 1$ 必有 $gy\\le |g||y|\\le |y|$。故 $\\partial f(0)=[-1,1]$。\n综上：\n$$\\partial |x| = \\begin{cases} \\{1\\}, & x>0, \\\\ [-1,1], & x=0, \\\\ \\{-1\\}, & x<0. \\end{cases}$$\n显然仅在 $x^*=0$ 处有 $0\\in[-1,1]=\\partial f(0)$，故 $x^*=0$ 是唯一全局极小点。\n(2) 由于 $F(\\mathbf{x})=\\sum_{i=1}^d |x_i|$ 坐标可分，次微分按分量独立给出：$\\mathbf{g}=(g_1,\\dots,g_d)^\\top\\in\\partial\\|\\mathbf{x}\\|_1$ 当且仅当对每个 $i=1,\\dots,d$ 满足\n$$g_i \\begin{cases} = 1, & x_i > 0, \\\\ \\in [-1,1], & x_i = 0, \\\\ = -1, & x_i < 0. \\end{cases}$$\n由 $\\mathbf{0}\\in\\partial F(\\mathbf{x}^*)$ 要求每个分量满足 $0\\in\\partial|x_i^*|$，即 $x_i^*=0$ 对全部 $i$ 成立，故 $\\mathbf{x}^*=\\mathbf{0}$ 为唯一全局极小点。',
      rubric: ['准确给出 x>0 与 x<0 处的单元素次微分集合 (2分)', '严格由 |y|≥gy 分正负两侧推导 ∂f(0)=[-1,1] (3.5分)', '正确推广至多维 l1 范数的分量次微分表达式 (2.5分)', '用 0∈∂f(x*) 验证唯一全局极小点 (2分)'],
      explanation: '注意在可微点次微分写作集合 $\\{1\\},\\{-1\\}$，在不可微原点写作闭区间 $[-1,1]$。',
      knowledgePoints: ['次梯度、次微分与不可微最优性条件'],
      sourceBasis: '最优化复习课件 P7 & 老师逐页讲解稿',
      commonMistake: '原点处只给出结论 [-1,1] 未写正负两侧取 y 的推导过程，或漏写可微点是集合形式',
      specialtyTag: 'opt_convex',
      textbookRef: 'Lecture 04 / 复习PPT P7',
    },
    {
      type: 'calculation',
      difficulty: 'medium',
      stem: '【复习PPT P17】考虑 $\\ell_1$ 单位球约束集 $\\mathcal{X}=\\{\\mathbf{s}\\in\\mathbb{R}^d:\\|\\mathbf{s}\\|_1\\le 1\\}$ 上的 Frank–Wolfe 线性最小化子问题（LMO）：$\\min_{\\mathbf{s}\\in\\mathcal{X}} \\mathbf{g}^\\top\\mathbf{s}$。\n(1) 对任意非零向量 $\\mathbf{g}\\in\\mathbb{R}^d$，推导该线性最小化子问题的下界与最优解 $\\mathbf{s}^*$ 的构造公式（并说明多坐标并列最大及 $\\mathbf{g}=\\mathbf{0}$ 的情形）；\n(2) 给定梯度 $\\mathbf{g}=(-2, 5, 3)^\\top$，求 $\\mathbf{s}^*$ 与最优值 $\\mathbf{g}^\\top\\mathbf{s}^*$；\n(3) 接第(2)问，若当前迭代点 $\\mathbf{x}_0=(0, 1, 0)^\\top$、步长 $\\gamma_0=0.5$，计算 Frank–Wolfe 的下一步 $\\mathbf{x}_1$ 并验证 $\\mathbf{x}_1\\in\\mathcal{X}$。',
      answer: '(1) 对任意满足 $\\|\\mathbf{s}\\|_1\\le 1$ 的可行点 $\\mathbf{s}$，有\n$$\\mathbf{g}^\\top\\mathbf{s} = \\sum_{i=1}^d g_i s_i \\ge -\\sum_{i=1}^d |g_i||s_i| \\ge -\\|\\mathbf{g}\\|_\\infty \\sum_{i=1}^d |s_i| = -\\|\\mathbf{g}\\|_\\infty \\|\\mathbf{s}\\|_1 \\ge -\\|\\mathbf{g}\\|_\\infty.$$\n选取使 $|g_i|$ 达到最大的下标 $j\\in\\arg\\max_i |g_i|$，令 $\\mathbf{s}^* = -\\operatorname{sign}(g_j)\\mathbf{e}_j$（第 $j$ 个标准基向量取反号）。显然 $\\|\\mathbf{s}^*\\|_1=1\\le 1$ 可行，且 $\\mathbf{g}^\\top\\mathbf{s}^* = -|g_j| = -\\|\\mathbf{g}\\|_\\infty$ 达到下界，故 $\\mathbf{s}^*$ 为最优解。若多个坐标并列最大，任选其一即可；若 $\\mathbf{g}=\\mathbf{0}$，则全体可行点均最优。\n(2) 对 $\\mathbf{g}=(-2, 5, 3)^\\top$，绝对值最大的分量为第 2 个坐标 $|g_2|=5$ 且 $g_2>0$，故\n$$\\mathbf{s}^* = (0, -1, 0)^\\top,\\qquad \\mathbf{g}^\\top\\mathbf{s}^* = -5.$$\n(3) 下一步迭代点为\n$$\\mathbf{x}_1 = (1-0.5)\\mathbf{x}_0 + 0.5\\mathbf{s}^* = 0.5(0,1,0)^\\top + 0.5(0,-1,0)^\\top = (0, 0, 0)^\\top.$$\n验证：$\\|\\mathbf{x}_1\\|_1=0\\le 1$，满足 $\\mathbf{x}_1\\in\\mathcal{X}$（由 $\\ell_1$ 单位球凸性及 $0\\le\\gamma_0\\le 1$ 必然保可行）。',
      rubric: ['利用绝对值与无穷范数放缩给出下界 -‖g‖_∞ (3分)', '构造最优解 s*=-sign(g_j)e_j 并说明并列最大与 g=0 情形 (3分)', '对 (-2,5,3)ᵀ 准确算出 s*=(0,-1,0)ᵀ 与最优值 -5 (2分)', '准确计算下一步 x_1=(0,0,0)ᵀ 并验证可行性 (2分)'],
      explanation: '一范数单位球上的 LMO 解极为稀疏（每次只在最大梯度坐标方向取一个顶点），且沿线段凸组合更新天然免去欧氏投影。',
      knowledgePoints: ['Frank-Wolfe 算法（保可行性）与 L1 单位球 LMO'],
      sourceBasis: '最优化复习课件 P16–17 & 老师逐页讲解稿',
      commonMistake: '忘记取负号导致求成最大化，或遗漏说明 g=0 / 多坐标并列最大情形',
      specialtyTag: 'opt_constrained',
      textbookRef: 'Lecture 07 / 复习PPT P17',
    },
    {
      type: 'calculation',
      difficulty: 'hard',
      stem: '【第2次作业第3题 / 复习PPT P22】考虑一元三次函数 $f(x)=\\frac{x^3}{3}-x$（$x\\in\\mathbb{R}$），从非零初值 $x_0\\neq 0$ 出发分别运行固定步长 $\\gamma>0$ 的梯度下降与单位步长牛顿法。\n(1) 写出牛顿法迭代公式，并用算术-几何平均不等式（AM-GM）严格分析当 $x_0\\neq 0$ 时牛顿序列的保号性、极限值以及落在开区间 $(-1,1)$ 内的迭代点数目；\n(2) 逐一判断以下四个说法的正误并说明原因：\nA) 若 $x_0\\gg 0$，梯度下降收敛到 $f$ 的一个局部极小值点；\nB) 无论初始点 $x_0$ 如何，只要步长 $\\gamma$ 足够大，梯度下降的迭代点都会发散；\nC) 对任意初始点 $x_0\\neq 0$，牛顿法都收敛到 $f$ 的一个临界点；\nD) 对任意初始点 $x_0\\neq 0$，牛顿法至多只有一个迭代点落在区间 $(-1,1)$ 内。',
      answer: '(1) 计算导数 $f\'(x)=x^2-1,\\ f\'\'(x)=2x$。牛顿法迭代公式为\n$$x_{k+1} = x_k - \\frac{x_k^2-1}{2x_k} = \\frac{1}{2}\\left(x_k + \\frac{1}{x_k}\\right).$$\n- **保号性**：若 $x_0>0$，由递推式归纳知一切 $x_k>0$；若 $x_0<0$，一切 $x_k<0$。\n- **下界与单调性**：记 $a_k=|x_k|>0$，则 $a_{k+1}=\\frac{1}{2}(a_k+\\frac{1}{a_k})$。由 AM-GM 不等式，对任意 $k\\ge 0$ 有 $a_{k+1}=\\frac{1}{2}(a_k+\\frac{1}{a_k})\\ge\\sqrt{a_k\\cdot\\frac{1}{a_k}}=1$！故从第 1 步起恒有 $a_k\\ge 1$，因此仅有初始点 $x_0$ 可能落在 $(-1,1)$ 内（至多 1 个点）。\n- **极限**：对 $k\\ge 1$，由 $a_k\\ge 1$ 得 $1/a_k\\le a_k$，于是 $a_{k+1}=\\frac{1}{2}(a_k+1/a_k)\\le a_k$。数列 $\\{a_k\\}_{k\\ge 1}$ 单调不增且有下界 $1$，必收敛到极限 $a\\ge 1$；取极限得 $2a=a+1/a\\Rightarrow a=1$。故 $x_0>0$ 时收敛到 $+1$（局部极小点），$x_0<0$ 时收敛到 $-1$（局部极大点），二者均为临界点 $f\'(\\pm 1)=0$。\n(2) 逐项判别：\n- **A 错误**：梯度下降为 $x_{k+1}=x_k-\\gamma(x_k^2-1)$。当 $x_0\\gg 0$ 且固定 $\\gamma>0$ 时，$x_1\\approx -\\gamma x_0^2\\ll -1$，此后 $f\'(x)>0$ 使 $x_k\\to -\\infty$ 发散！\n- **B 错误**：若初始点恰好取在驻点 $x_0=1$ 或 $x_0=-1$，则 $f\'(x_0)=0$，无论步长 $\\gamma$ 多大，均有 $x_k\\equiv x_0$ 恒定不变，不会发散！\n- **C 正确**：由(1)知对任意 $x_0\\neq 0$，牛顿法必收敛到 $+1$ 或 $-1$，都是 $f\'(x)=0$ 的临界点。\n- **D 正确**：由(1)知对所有 $k\\ge 1$ 都有 $|x_k|\\ge 1$，故至多只有 $x_0$ 一个点落在 $(-1,1)$ 内。\n\n**最终正确答案**：**C) 和 D)**。',
      rubric: ['写出牛顿迭代式 x_{k+1}=(x_k+1/x_k)/2 (2分)', '用 AM-GM 证明 k≥1 时 |x_k|≥1、单调有界收敛到 ±1 (3.5分)', '准确反驳 A（x_0 过大步长导致冲到负无穷发散）与 B（初值取驻点 ±1 不发散） (3分)', '得出正确结论 C、D 正确 (1.5分)'],
      explanation: '这是作业2最经典、陷阱最深的题目，老师专门在复习 PPT 第 22 页做了全页推导！注意选项 B 的坑是“无论初始点如何”——驻点初值永远不动！',
      knowledgePoints: ['一维牛顿迭代极限分析（三次函数与开平方）'],
      sourceBasis: 'Homework2 第3题 & 最优化复习课件 P22',
      commonMistake: '漏看选项 B 中“无论初始点如何”的陷阱（误以为大步长必发散），或忘记讨论 x_0<0 时牛顿法收敛到局部极大点 -1（它依然是临界点！）',
      specialtyTag: 'opt_second_order',
      textbookRef: 'Lecture 06 / 复习PPT P22 / 作业2(3)',
    },
    {
      type: 'calculation',
      difficulty: 'medium',
      stem: '【复习PPT P24】设可逆矩阵 $R\\in\\mathbb{R}^{d\\times d}$，作线性变量替换 $\\mathbf{x}=R\\mathbf{y}$，定义新目标函数 $g(\\mathbf{y})=f(R\\mathbf{y})$。\n(1) 在 $\\mathbf{y}$ 空间执行步长为 $\\eta$ 的普通梯度下降，推导将其映射回原变量 $\\mathbf{x}$ 空间后的更新公式，并写出对应的**预条件矩阵** $P$；\n(2) 对病态二次函数 $f(x_1,x_2)=x_1^2+3x_2^2$，请构造一个对角变换矩阵 $R$ 使 $g(y_1,y_2)=f(R\\mathbf{y})$ 的等高线变为同心圆，写出对应的预条件矩阵 $P$ 及从 $\\mathbf{x}_0=(1,1)^\\top$ 出发取 $\\eta=1/2$ 的一步预条件梯度下降结果。',
      answer: '(1) 由多元函数链式法则：\n$$\\nabla g(\\mathbf{y}) = R^\\top \\nabla f(R\\mathbf{y}) = R^\\top \\nabla f(\\mathbf{x}).$$\n在 $\\mathbf{y}$ 空间执行普通梯度下降：\n$$\\mathbf{y}_{k+1} = \\mathbf{y}_k - \\eta \\nabla g(\\mathbf{y}_k) = \\mathbf{y}_k - \\eta R^\\top \\nabla f(\\mathbf{x}_k).$$\n两边同时左乘 $R$，利用 $\\mathbf{x}_k=R\\mathbf{y}_k$ 得原空间更新公式：\n$$\\mathbf{x}_{k+1} = \\mathbf{x}_k - \\eta (R R^\\top) \\nabla f(\\mathbf{x}_k).$$\n因此产生的预条件矩阵为对称正定矩阵 $P = R R^\\top$。\n(2) 要使 $g(y_1,y_2)=(r_1 y_1)^2+3(r_2 y_2)^2 = y_1^2+y_2^2$（等高线为同心圆），可取\n$$R = \\begin{pmatrix} 1 & 0 \\\\ 0 & 1/\\sqrt{3} \\end{pmatrix} \\implies P = R R^\\top = \\begin{pmatrix} 1 & 0 \\\\ 0 & 1/3 \\end{pmatrix}.$$\n又 $\\nabla f(x_1,x_2)=(2x_1, 6x_2)^\\top$，在 $\\mathbf{x}_0=(1,1)^\\top$ 处 $\\nabla f(\\mathbf{x}_0)=(2,6)^\\top$，取 $\\eta=1/2$ 得\n$$\\mathbf{x}_1 = \\begin{pmatrix} 1 \\\\ 1 \\end{pmatrix} - \\frac{1}{2}\\begin{pmatrix} 1 & 0 \\\\ 0 & 1/3 \\end{pmatrix}\\begin{pmatrix} 2 \\\\ 6 \\end{pmatrix} = \\begin{pmatrix} 1 \\\\ 1 \\end{pmatrix} - \\begin{pmatrix} 1 \\\\ 1 \\end{pmatrix} = \\begin{pmatrix} 0 \\\\ 0 \\end{pmatrix}.$$\n预条件把椭圆拉成圆后一步直达最优点！',
      rubric: ['链式法则正确写出 ∇g(y)=Rᵀ∇f(Ry) (2.5分)', '左乘 R 正确导出 x_{k+1}=x_k-ηRRᵀ∇f(x_k) 与 P=RRᵀ (3分)', '正确构造 R=diag(1, 1/√3) 与 P=diag(1, 1/3)（等价缩放常数倍亦可） (2.5分)', '正确算出一步结果 (0,0)ᵀ (2分)'],
      explanation: '预条件矩阵 $P=RR^\\top$ 统一了牛顿法（$P=H^{-1}$）和自适应对角方法（AdaGrad/RMSProp/Adam），是老师在复习稿中反复点名必须掌握的推导！',
      knowledgePoints: ['变量替换与预条件梯度下降'],
      sourceBasis: '最优化复习课件 P24 & 老师逐页讲解稿',
      commonMistake: '链式法则漏掉转置把 ∇g(y) 错写成 R∇f(Ry)，从而把预条件矩阵错写成 R² 或 RᵀR',
      specialtyTag: 'opt_second_order',
      textbookRef: 'Lecture 08 / 复习PPT P24',
    },
    {
      type: 'calculation',
      difficulty: 'medium',
      stem: '【复习PPT P23】考虑拟牛顿法利用位移 $\\mathbf{s}_k=\\mathbf{x}_k-\\mathbf{x}_{k-1}$ 与梯度差 $\\mathbf{y}_k=\\nabla f(\\mathbf{x}_k)-\\nabla f(\\mathbf{x}_{k-1})$ 构造曲率近似：\n(1) 对一元函数 $f(x)=\\frac{1}{4}x^4 - x^2 + 2x$，已知前两步迭代点为 $x_0=1,\\ x_1=2$。计算位移 $s_1$、梯度差 $y_1$、由割线条件 $H_1 s_1=y_1$ 给出的一维近似 Hessian $H_1$（以及逆近似 $B_1$），并求出拟牛顿法的下一步迭代点 $x_2$；\n(2) 在二维情形中，设 $\\mathbf{s}_1=(1,0)^\\top,\\ \\mathbf{y}_1=(2,1)^\\top$，当前梯度 $\\nabla f(\\mathbf{x}_1)=(4,2)^\\top$。检验对称矩阵 $H_1=\\begin{pmatrix}2&1\\\\1&2\\end{pmatrix}$ 是否满足割线条件 $H_1\\mathbf{s}_1=\\mathbf{y}_1$，并据此求解拟牛顿步 $\\mathbf{d}_1$。',
      answer: '(1) 导数 $f\'(x)=x^3-2x+2$。\n- 计算两步梯度：$f\'(1)=1-2+2=1$，$f\'(2)=8-4+2=6$。\n- 位移与梯度差：$s_1 = x_1 - x_0 = 2 - 1 = 1$，$y_1 = f\'(2) - f\'(1) = 6 - 1 = 5$。\n- 由一维割线条件：$H_1 = y_1 / s_1 = 5/1 = 5$，逆近似 $B_1 = s_1 / y_1 = 1/5$。\n- 拟牛顿更新步：$d_1 = -f\'(x_1)/H_1 = -B_1 f\'(x_1) = -6/5 = -1.2$，故\n$$x_2 = x_1 + d_1 = 2 - 1.2 = 0.8.$$\n(2) 验证割线条件：\n$$H_1\\mathbf{s}_1 = \\begin{pmatrix}2&1\\\\1&2\\end{pmatrix}\\begin{pmatrix}1\\\\0\\end{pmatrix} = \\begin{pmatrix}2\\\\1\\end{pmatrix} = \\mathbf{y}_1,$$\n满足割线条件（且 $H_1$ 对称正定，特征值为 $3,1>0$）。\n求解 $H_1\\mathbf{d}_1=-\\nabla f(\\mathbf{x}_1)=(-4,-2)^\\top$：\n$$\\begin{cases} 2d_{11}+d_{12}=-4 \\\\ d_{11}+2d_{12}=-2 \\end{cases} \\implies d_{11}=-2,\\ d_{12}=0,$$\n即拟牛顿步 $\\mathbf{d}_1=(-2, 0)^\\top$。',
      rubric: ['(1) 正确求出 f\'(1)=1, f\'(2)=6 及 s_1=1, y_1=5 (2.5分)', '(1) 正确应用一维割线条件 H_1=y_1/s_1=5（B_1=1/5）并算出 x_2=0.8 (3分)', '(2) 正确验证 H_1 s_1 = y_1 成立 (2分)', '(2) 正确解线性方程组 H_1 d_1 = -∇f(x_1) 得 d_1=(-2,0)ᵀ (2.5分)'],
      explanation: '紧扣复习 PPT 第 23 页：一维时割线条件唯一确定 $H=y/s$（即割线法），高维时割线条件 $H\\mathbf{s}=\\mathbf{y}$ 与线性方程 $H\\mathbf{d}=-\\nabla f(\\mathbf{x}_k)$ 共同决定更新方向。',
      knowledgePoints: ['拟牛顿法与割线条件'],
      sourceBasis: '最优化复习课件 P23 & 老师逐页讲解稿',
      commonMistake: '一维割线更新时错用 x_0 的梯度而非当前点 x_1 的梯度，或解 H_1 d_1 = +∇f(x_1) 漏掉负号',
      specialtyTag: 'opt_second_order',
      textbookRef: 'Lecture 06 / 复习PPT P23',
    },

    // ==================== 三、证明题（9 题，每题 10 分） ====================
    {
      type: 'proof',
      difficulty: 'easy',
      stem: '【复习PPT P2】设 $f$ 是定义在凸集 $D\\subseteq\\mathbb{R}^d$ 上的凸函数。请严格写出局部极小点与全局极小点的定义，并用**反证法**证明：$f$ 的任意局部极小点必为全局极小点。',
      answer: '**证明：**\n1. **定义**：\n- $\\mathbf{x}^*\\in D$ 是局部极小点，指存在 $\\varepsilon>0$，使得对任意满足 $\\mathbf{x}\\in D$ 且 $\\|\\mathbf{x}-\\mathbf{x}^*\\|<\\varepsilon$ 的点 $\\mathbf{x}$，均有 $f(\\mathbf{x})\\ge f(\\mathbf{x}^*)$。\n- $\\mathbf{x}^*\\in D$ 是全局极小点，指对任意 $\\mathbf{x}\\in D$，均有 $f(\\mathbf{x})\\ge f(\\mathbf{x}^*)$。\n2. **反证法**：\n假设 $\\mathbf{x}^*\\in D$ 是局部极小点但不是全局极小点，则必存在一点 $\\mathbf{y}\\in D$ 满足 $f(\\mathbf{y}) < f(\\mathbf{x}^*)$（显然 $\\mathbf{y}\\neq\\mathbf{x}^*$）。\n对任意 $t\\in(0,1)$，构造两点连线上的点\n$$\\mathbf{z}_t = (1-t)\\mathbf{x}^* + t\\mathbf{y}.$$\n因为 $D$ 是凸集，故 $\\mathbf{z}_t\\in D$。由 $f$ 的凸性得\n$$f(\\mathbf{z}_t) \\le (1-t)f(\\mathbf{x}^*) + t f(\\mathbf{y}) < (1-t)f(\\mathbf{x}^*) + t f(\\mathbf{x}^*) = f(\\mathbf{x}^*).$$\n另一方面，计算距离：\n$$\\|\\mathbf{z}_t - \\mathbf{x}^*\\| = t\\|\\mathbf{y}-\\mathbf{x}^*\\|.$$\n取足够小的 $t\\in\\left(0,\\min\\left(1, \\frac{\\varepsilon}{\\|\\mathbf{y}-\\mathbf{x}^*\\|}\\right)\\right)$，即可使 $\\|\\mathbf{z}_t-\\mathbf{x}^*\\|<\\varepsilon$，即 $\\mathbf{z}_t$ 落入 $\\mathbf{x}^*$ 的局部 $\\varepsilon$-邻域内且满足 $f(\\mathbf{z}_t)<f(\\mathbf{x}^*)$，这与 $\\mathbf{x}^*$ 是局部极小点矛盾！\n因此假设不成立，$\\mathbf{x}^*$ 必为全局极小点。 $\\blacksquare$',
      rubric: ['准确写出局部极小点（∃ε>0 邻域）与全局极小点定义 (2.5分)', '假设存在 y∈D 使 f(y)<f(x*) 并构造连线点 z_t=(1-t)x*+ty∈D (2.5分)', '利用凸性推出严格不等式 f(z_t)<f(x*) (2.5分)', '明确选取足够小的 t 使 ‖z_t-x*‖<ε 导出矛盾完成证明 (2.5分)'],
      explanation: '这是凸优化最经典的第一定理，注意说明 $\\mathbf{z}_t\\in D$ 依赖定义域 $D$ 的凸性，以及显式给出 $t$ 的取值范围。',
      knowledgePoints: ['凸函数的局部极小即全局极小（反证法）'],
      sourceBasis: '最优化复习课件 P2 & 老师逐页讲解稿',
      commonMistake: '忘记说明定义域 D 是凸集所以 z_t∈D，或未写清如何选取 t 使 z_t 落入 ε-球内',
      specialtyTag: 'opt_convex',
      textbookRef: 'Lecture 01 / 复习PPT P2',
    },
    {
      type: 'proof',
      difficulty: 'easy',
      stem: '【第1次作业第1题 / 复习PPT P5】证明 **Jensen 不等式**：设 $f$ 是凸集 $D$ 上的凸函数，对任意正整数 $m\\ge 2$，任意点 $\\mathbf{x}_1,\\dots,\\mathbf{x}_m\\in D$ 以及非负权重 $\\lambda_1,\\dots,\\lambda_m\\ge 0$ 满足 $\\sum_{i=1}^m \\lambda_i = 1$，证明：\n$$f\\!\\left(\\sum_{i=1}^m \\lambda_i \\mathbf{x}_i\\right) \\le \\sum_{i=1}^m \\lambda_i f(\\mathbf{x}_i).$$',
      answer: '**证明（对 $m$ 施数学归纳法）：**\n1. **归纳奠基（$m=2$）**：当 $m=2$ 时，$\\lambda_1,\\lambda_2\\ge 0$ 且 $\\lambda_1+\\lambda_2=1$，不等式 $f(\\lambda_1\\mathbf{x}_1+\\lambda_2\\mathbf{x}_2)\\le\\lambda_1 f(\\mathbf{x}_1)+\\lambda_2 f(\\mathbf{x}_2)$ 即为凸函数的定义，成立。\n2. **归纳假设**：假设命题对 $m-1$（$m\\ge 3$）个点成立。\n3. **归纳递推（$m$ 个点）**：记 $\\alpha=\\lambda_m\\in[0,1]$，前 $m-1$ 个权重之和为 $s=1-\\alpha=\\sum_{i=1}^{m-1}\\lambda_i\\ge 0$。\n- **边界情形 $s=0$**：此时 $\\lambda_m=1$ 且 $\\lambda_1=\\cdots=\\lambda_{m-1}=0$，不等式两边均为 $f(\\mathbf{x}_m)$，等号显然成立。\n- **一般情形 $s>0$**：定义归一化凸组合点\n$$\\mathbf{z} = \\sum_{i=1}^{m-1}\\frac{\\lambda_i}{s}\\mathbf{x}_i.$$\n由于 $\\frac{\\lambda_i}{s}\\ge 0$ 且 $\\sum_{i=1}^{m-1}\\frac{\\lambda_i}{s}=1$，由凸集性质知 $\\mathbf{z}\\in D$，且 $\\sum_{i=1}^m\\lambda_i\\mathbf{x}_i = s\\mathbf{z} + \\alpha\\mathbf{x}_m$。\n先对两点 $\\mathbf{z},\\mathbf{x}_m$ 应用 $m=2$ 的凸性，再对 $f(\\mathbf{z})$ 应用 $m-1$ 点的归纳假设：\n$$f\\!\\left(\\sum_{i=1}^m \\lambda_i\\mathbf{x}_i\\right) = f(s\\mathbf{z}+\\alpha\\mathbf{x}_m) \\le s f(\\mathbf{z}) + \\alpha f(\\mathbf{x}_m) \\le s\\sum_{i=1}^{m-1}\\frac{\\lambda_i}{s}f(\\mathbf{x}_i) + \\lambda_m f(\\mathbf{x}_m) = \\sum_{i=1}^m \\lambda_i f(\\mathbf{x}_i).$$\n由数学归纳法，命题对一切 $m\\ge 2$ 成立。 $\\blacksquare$',
      rubric: ['m=2 奠基步骤明确对应凸函数定义 (1.5分)', '正确写出 m-1 点归纳假设 (1.5分)', '显式讨论边界情形 s=1-λ_m=0 避免除以零 (2.5分)', 's>0 时构造归一化点 z 并连续应用两点凸性与归纳假设消去 s (4.5分)'],
      explanation: '老师在复习 PPT 第 5 页特意标红了“若 $s=0$，等号成立”——直接除以 $1-\\lambda_m$ 而不讨论 $s=0$ 是考场证明 Jensen 不等式最常见的扣分点！',
      knowledgePoints: ['Jensen 不等式及其数学归纳法证明'],
      sourceBasis: 'Homework1 第1题 & 最优化复习课件 P5',
      commonMistake: '直接除以 s=1-λ_m 而遗漏讨论 s=0（即 λ_m=1）的除零边界情形',
      specialtyTag: 'opt_convex',
      textbookRef: 'Lecture 01 / 复习PPT P5 / 作业1(1)',
    },
    {
      type: 'proof',
      difficulty: 'easy',
      stem: '【第1次作业第2题 / 复习PPT P6】用凸函数的定义证明：$\\ell_1$ 范数函数\n$$f(\\mathbf{x})=\\|\\mathbf{x}\\|_1=\\sum_{i=1}^d |x_i|,\\quad \\mathbf{x}\\in\\mathbb{R}^d$$\n是 $\\mathbb{R}^d$ 上的凸函数。',
      answer: '**证明：**\n1. **验证定义域为凸集**：函数 $f$ 的定义域为 $\\mathbb{R}^d$，显然是凸集。\n2. **验证凸不等式**：任取 $\\mathbf{x},\\mathbf{y}\\in\\mathbb{R}^d$ 与任意 $t\\in[0,1]$，令 $\\mathbf{z}=t\\mathbf{x}+(1-t)\\mathbf{y}$。由实数绝对值的三角不等式与正齐次性（$t\\ge 0, 1-t\\ge 0$）得：\n$$f(t\\mathbf{x}+(1-t)\\mathbf{y}) = \\sum_{i=1}^d |t x_i + (1-t) y_i| \\le \\sum_{i=1}^d \\big(|t x_i| + |(1-t) y_i|\\big) = t\\sum_{i=1}^d |x_i| + (1-t)\\sum_{i=1}^d |y_i| = t f(\\mathbf{x}) + (1-t) f(\\mathbf{y}).$$\n（也可直接由范数的三角不等式与绝对齐次性写为 $\\|t\\mathbf{x}+(1-t)\\mathbf{y}\\|_1\\le\\|t\\mathbf{x}\\|_1+\\|(1-t)\\mathbf{y}\\|_1=t\\|\\mathbf{x}\\|_1+(1-t)\\|\\mathbf{y}\\|_1$。）\n故 $f(\\mathbf{x})=\\|\\mathbf{x}\\|_1$ 是 $\\mathbb{R}^d$ 上的凸函数。 $\\blacksquare$',
      rubric: ['说明定义域 ℝ^d 为凸集并任取 x,y∈ℝ^d, t∈[0,1] (2分)', '正确应用三角不等式拆分和式 (4分)', '利用 t≥0, 1-t≥0 的正齐次性提出系数得出凸不等式 (4分)'],
      explanation: '注意此证法实际上对任意范数都成立；关键在于一步用三角不等式、一步用非负标量的齐次性。',
      knowledgePoints: ['凸集与凸函数定义及典型证明（一范数与二次型）'],
      sourceBasis: 'Homework1 第2题 & 最优化复习课件 P6',
      commonMistake: '忽略强调 t≥0 与 1-t≥0 才能把它们从绝对值号中直接提出来',
      specialtyTag: 'opt_convex',
      textbookRef: 'Lecture 01 / 复习PPT P6 / 作业1(2)',
    },
    {
      type: 'proof',
      difficulty: 'hard',
      stem: '【第1次作业第3题 / 复习PPT P6】考虑二次不等式 $\\mathbf{x}^\\top A\\mathbf{x} + \\mathbf{b}^\\top\\mathbf{x} + c \\le 0$，其中 $A\\in\\mathbb{R}^{n\\times n}$ 为对称矩阵，设 $\\mathcal{C}$ 为该不等式的解集。\n(a) 证明：当 $A$ 正定（甚至半正定）时，$\\mathcal{C}$ 为凸集；\n(b) 设 $\\mathcal{C}\'$ 是 $\\mathcal{C}$ 与超平面 $H=\\{\\mathbf{x}\\in\\mathbb{R}^n:\\mathbf{g}^\\top\\mathbf{x}+h=0\\}$（$\\mathbf{g}\\neq\\mathbf{0}$）的交集。若存在 $\\lambda\\in\\mathbb{R}$ 使得 $A+\\lambda\\mathbf{g}\\mathbf{g}^\\top$ 半正定，证明：$\\mathcal{C}\'$ 为凸集。',
      answer: '**证明：**\n**(a)** 记 $f(\\mathbf{x})=\\mathbf{x}^\\top A\\mathbf{x}+\\mathbf{b}^\\top\\mathbf{x}+c$。任取 $\\mathbf{x},\\mathbf{y}\\in\\mathcal{C}$ 及 $t\\in[0,1]$，令 $\\mathbf{z}=t\\mathbf{x}+(1-t)\\mathbf{y}$。直接计算差值（利用 $A^\\top=A$）：\n$$t f(\\mathbf{x})+(1-t)f(\\mathbf{y})-f(\\mathbf{z}) = t\\mathbf{x}^\\top A\\mathbf{x}+(1-t)\\mathbf{y}^\\top A\\mathbf{y}-(t\\mathbf{x}+(1-t)\\mathbf{y})^\\top A(t\\mathbf{x}+(1-t)\\mathbf{y})$$\n$$= t(1-t)(\\mathbf{x}^\\top A\\mathbf{x} - 2\\mathbf{x}^\\top A\\mathbf{y} + \\mathbf{y}^\\top A\\mathbf{y}) = t(1-t)(\\mathbf{x}-\\mathbf{y})^\\top A(\\mathbf{x}-\\mathbf{y}).$$\n由于 $A$ 正定（半正定即可）且 $t(1-t)\\ge 0$，上式 $\\ge 0$，故 $f$ 是凸函数。又因 $\\mathbf{x},\\mathbf{y}\\in\\mathcal{C}$ 有 $f(\\mathbf{x})\\le 0,\\ f(\\mathbf{y})\\le 0$，从而\n$$f(\\mathbf{z})\\le t f(\\mathbf{x})+(1-t)f(\\mathbf{y})\\le 0 \\implies \\mathbf{z}\\in\\mathcal{C}.$$\n因此 $\\mathcal{C}$ 是凸集。\n\n**(b)** 对任意落在超平面 $H$ 上的点 $\\mathbf{x}$，有 $\\mathbf{g}^\\top\\mathbf{x}+h=0$，因此 $(\\mathbf{g}^\\top\\mathbf{x}+h)^2 = \\mathbf{x}^\\top(\\mathbf{g}\\mathbf{g}^\\top)\\mathbf{x} + 2h\\mathbf{g}^\\top\\mathbf{x} + h^2 = 0$。将其乘以 $\\lambda$ 加到原二次不等式左侧，不改变解集 $\\mathcal{C}\'$：\n$$\\mathbf{x}^\\top(A+\\lambda\\mathbf{g}\\mathbf{g}^\\top)\\mathbf{x} + (\\mathbf{b}+2\\lambda h\\mathbf{g})^\\top\\mathbf{x} + (c+\\lambda h^2) \\le 0.$$\n记该新二次不等式的解集为 $\\widetilde{\\mathcal{C}}$，则 $\\mathcal{C}\' = \\widetilde{\\mathcal{C}} \\cap H$。\n因为 $A+\\lambda\\mathbf{g}\\mathbf{g}^\\top$ 对称半正定，由 (a) 的结论（仅需半正定）知 $\\widetilde{\\mathcal{C}}$ 为凸集；又超平面 $H$ 是凸集，两个凸集的交集仍为凸集，故 $\\mathcal{C}\'=\\widetilde{\\mathcal{C}}\\cap H$ 是凸集。 $\\blacksquare$',
      rubric: ['(a) 正确展开差值得到 t(1-t)(x-y)ᵀA(x-y)≥0（或证 ∇²f=2A⪰0） (3.5分)', '(a) 由下水平集性质推出 f(z)≤0 即 z∈C (1.5分)', '(b) 巧妙构造零项 λ(gᵀx+h)²=0 加入原二次型，改写为 A+λggᵀ 的二次不等式 (3.5分)', '(b) 利用半正定情形与“凸集的交仍是凸集”完成证明 (1.5分)'],
      explanation: '(b) 问的灵魂技巧是在超平面 $\\mathbf{g}^\\top\\mathbf{x}+h=0$ 上加上恒等于零的项 $\\lambda(\\mathbf{g}^\\top\\mathbf{x}+h)^2$，从而把原不定矩阵 $A$ 修正为半正定矩阵 $A+\\lambda\\mathbf{g}\\mathbf{g}^\\top$！',
      knowledgePoints: ['凸集与凸函数定义及典型证明（一范数与二次型）'],
      sourceBasis: 'Homework1 第3题 & 最优化复习课件 P6',
      commonMistake: '(b) 问不知道构造 λ(gᵀx+h)²=0，或者在 (a) 中强依赖严格正定导致 (b) 遇到半正定卡壳',
      specialtyTag: 'opt_convex',
      textbookRef: 'Lecture 01 / 复习PPT P6 / 作业1(3)',
    },
    {
      type: 'proof',
      difficulty: 'medium',
      stem: '【复习PPT P11】设 $f:\\mathbb{R}^d\\to\\mathbb{R}$ 是 $L$-光滑函数（$L>0$，**不要求 $f$ 为凸函数**），且存在全局最小值 $f(\\mathbf{x}^*)$。采用固定步长 $\\gamma=\\frac{1}{L}$ 的梯度下降 $\\mathbf{x}_{k+1}=\\mathbf{x}_k-\\frac{1}{L}\\nabla f(\\mathbf{x}_k)$。\n(1) 证明**充分下降引理**：$f(\\mathbf{x}_{k+1})\\le f(\\mathbf{x}_k)-\\frac{1}{2L}\\|\\nabla f(\\mathbf{x}_k)\\|^2$；\n(2) 证明前 $T$ 步迭代满足\n$$\\sum_{k=0}^{T-1}\\|\\nabla f(\\mathbf{x}_k)\\|^2 \\le 2L\\big(f(\\mathbf{x}_0)-f(\\mathbf{x}^*)\\big),\\qquad \\min_{0\\le k<T}\\|\\nabla f(\\mathbf{x}_k)\\|^2 \\le \\frac{2L\\big(f(\\mathbf{x}_0)-f(\\mathbf{x}^*)\\big)}{T}.$$',
      answer: '**证明：**\n**(1)** 记 $\\mathbf{g}_k=\\nabla f(\\mathbf{x}_k)$，更新增量 $\\mathbf{d}_k=\\mathbf{x}_{k+1}-\\mathbf{x}_k=-\\frac{1}{L}\\mathbf{g}_k$。将 $\\mathbf{y}=\\mathbf{x}_k+\\mathbf{d}_k$ 代入 $L$-光滑二次上界：\n$$f(\\mathbf{x}_{k+1}) \\le f(\\mathbf{x}_k) + \\mathbf{g}_k^\\top\\mathbf{d}_k + \\frac{L}{2}\\|\\mathbf{d}_k\\|^2 = f(\\mathbf{x}_k) - \\frac{1}{L}\\|\\mathbf{g}_k\\|^2 + \\frac{L}{2}\\cdot\\frac{1}{L^2}\\|\\mathbf{g}_k\\|^2 = f(\\mathbf{x}_k) - \\frac{1}{2L}\\|\\mathbf{g}_k\\|^2.$$\n全程仅用到 $L$-光滑上界，不需要凸性假设。\n\n**(2)** 移项得 $\\frac{1}{2L}\\|\\nabla f(\\mathbf{x}_k)\\|^2 \\le f(\\mathbf{x}_k) - f(\\mathbf{x}_{k+1})$。对 $k=0,1,\\dots,T-1$ 累加，右端望远镜相消：\n$$\\frac{1}{2L}\\sum_{k=0}^{T-1}\\|\\nabla f(\\mathbf{x}_k)\\|^2 \\le \\sum_{k=0}^{T-1}\\big(f(\\mathbf{x}_k)-f(\\mathbf{x}_{k+1})\\big) = f(\\mathbf{x}_0) - f(\\mathbf{x}_T) \\le f(\\mathbf{x}_0) - f(\\mathbf{x}^*),$$\n其中最后一步用了 $f(\\mathbf{x}_T)\\ge f(\\mathbf{x}^*)$。两边同乘 $2L$ 即得\n$$\\sum_{k=0}^{T-1}\\|\\nabla f(\\mathbf{x}_k)\\|^2 \\le 2L\\big(f(\\mathbf{x}_0)-f(\\mathbf{x}^*)\\big).$$\n又因 $T\\cdot\\min_{0\\le k<T}\\|\\nabla f(\\mathbf{x}_k)\\|^2 \\le \\sum_{k=0}^{T-1}\\|\\nabla f(\\mathbf{x}_k)\\|^2$，两边同除以 $T$ 即得\n$$\\min_{0\\le k<T}\\|\\nabla f(\\mathbf{x}_k)\\|^2 \\le \\frac{2L\\big(f(\\mathbf{x}_0)-f(\\mathbf{x}^*)\\big)}{T}. \\quad\\blacksquare$$',
      rubric: ['写出 L-光滑二次上界并代入 d_k=-g_k/L (3分)', '化简系数得每步下降 ‖g_k‖²/(2L) (2分)', '从 k=0 到 T-1 望远镜求和消去中间项并利用 f(x_T)≥f(x*) (3分)', '由最小值不超过平均值导出 1/T 上界 (2分)'],
      explanation: '老师在逐页讲解稿中多次强调：充分下降引理**不需要凸性**，且望远镜求和是优化收敛性分析最常用的核心技巧！',
      knowledgePoints: ['充分下降引理与梯度下降收敛界分析'],
      sourceBasis: '最优化复习课件 P11 & 老师逐页讲解稿',
      commonMistake: '望远镜求和漏掉 f(x_T)≥f(x*) 这一放缩步，或把求和范围错写成 k=1 到 T',
      specialtyTag: 'opt_gd',
      textbookRef: 'Lecture 02 / 复习PPT P11',
    },
    {
      type: 'proof',
      difficulty: 'medium',
      stem: '【复习PPT P12】设 $\\mathcal{X}\\subseteq\\mathbb{R}^d$ 为非空闭凸集，点 $\\mathbf{p}=\\Pi_{\\mathcal{X}}(\\mathbf{y})=\\arg\\min_{\\mathbf{z}\\in\\mathcal{X}}\\frac{1}{2}\\|\\mathbf{z}-\\mathbf{y}\\|^2$ 为 $\\mathbf{y}\\in\\mathbb{R}^d$ 在 $\\mathcal{X}$ 上的欧氏投影。证明对任意 $\\mathbf{x}\\in\\mathcal{X}$：\n(1) 钝角不等式：$\\langle \\mathbf{x}-\\mathbf{p},\\ \\mathbf{y}-\\mathbf{p}\\rangle \\le 0$；\n(2) 强投影平方不等式：$\\|\\mathbf{x}-\\mathbf{p}\\|^2 + \\|\\mathbf{y}-\\mathbf{p}\\|^2 \\le \\|\\mathbf{x}-\\mathbf{y}\\|^2$。',
      answer: '**证明：**\n**(1)** 定义目标函数 $\\phi(\\mathbf{z})=\\frac{1}{2}\\|\\mathbf{z}-\\mathbf{y}\\|^2$。易知 $\\phi$ 是可微严格凸函数，且 $\\nabla\\phi(\\mathbf{z})=\\mathbf{z}-\\mathbf{y}$。\n由于 $\\mathbf{p}\\in\\mathcal{X}$ 是 $\\phi$ 在非空凸集 $\\mathcal{X}$ 上的极小点，由凸集约束一阶最优性条件，对任意 $\\mathbf{x}\\in\\mathcal{X}$ 有\n$$\\nabla\\phi(\\mathbf{p})^\\top(\\mathbf{x}-\\mathbf{p}) = (\\mathbf{p}-\\mathbf{y})^\\top(\\mathbf{x}-\\mathbf{p}) \\ge 0.$$\n两边同乘 $-1$ 即得钝角不等式：\n$$(\\mathbf{x}-\\mathbf{p})^\\top(\\mathbf{y}-\\mathbf{p}) \\le 0,\\quad \\forall \\mathbf{x}\\in\\mathcal{X}.$$\n（几何上表示向量 $\\mathbf{x}-\\mathbf{p}$ 与 $\\mathbf{y}-\\mathbf{p}$ 非零时夹角为直角或钝角。）\n\n**(2)** 将 $\\mathbf{x}-\\mathbf{y}$ 拆写成 $(\\mathbf{x}-\\mathbf{p})-(\\mathbf{y}-\\mathbf{p})$ 并展开欧氏范数平方：\n$$\\|\\mathbf{x}-\\mathbf{y}\\|^2 = \\|(\\mathbf{x}-\\mathbf{p})-(\\mathbf{y}-\\mathbf{p})\\|^2 = \\|\\mathbf{x}-\\mathbf{p}\\|^2 + \\|\\mathbf{y}-\\mathbf{p}\\|^2 - 2(\\mathbf{x}-\\mathbf{p})^\\top(\\mathbf{y}-\\mathbf{p}).$$\n由(1)知 $(\\mathbf{x}-\\mathbf{p})^\\top(\\mathbf{y}-\\mathbf{p})\\le 0$，故 $-2(\\mathbf{x}-\\mathbf{p})^\\top(\\mathbf{y}-\\mathbf{p})\\ge 0$，从而\n$$\\|\\mathbf{x}-\\mathbf{p}\\|^2 + \\|\\mathbf{y}-\\mathbf{p}\\|^2 \\le \\|\\mathbf{x}-\\mathbf{y}\\|^2.\\quad\\blacksquare$$',
      rubric: ['写出投影等价优化问题 φ(z)=½‖z-y‖² 及梯度 ∇φ(p)=p-y (2.5分)', '应用约束一阶最优性条件得出钝角不等式 (x-p)ᵀ(y-p)≤0 (3分)', '构造拆分 x-y=(x-p)-(y-p) 并展开平方项 (2.5分)', '利用交叉项非正推出强投影平方不等式 (2分)'],
      explanation: '老师特别提醒：第(2)问不是三角不等式（三角不等式没有平方！），这是勾股定理在钝角三角形上的推广，也是投影算子非扩张性的核心基础。',
      knowledgePoints: ['欧氏投影、钝角不等式与区间投影轨迹'],
      sourceBasis: '最优化复习课件 P12 & 老师逐页讲解稿',
      commonMistake: '漏写 φ(z) 是凸函数从而可以用约束一阶最优性条件，或把内积符号写反',
      specialtyTag: 'opt_constrained',
      textbookRef: 'Lecture 03 / 复习PPT P12',
    },
    {
      type: 'proof',
      difficulty: 'medium',
      stem: '【复习PPT P18–19】设有限和优化目标为 $f(\\mathbf{x})=\\frac{1}{n}\\sum_{i=1}^n f_i(\\mathbf{x})$。\n(1) 固定当前点 $\\mathbf{x}$，独立均匀随机抽取下标 $i\\in\\{1,\\dots,n\\}$，令随机梯度 $\\mathbf{g}=\\nabla f_i(\\mathbf{x})$，证明 $\\mathbf{g}$ 是全梯度 $\\nabla f(\\mathbf{x})$ 的无偏估计；\n(2) 固定当前点，设 $m$ 个随机梯度 $\\mathbf{g}_1,\\dots,\\mathbf{g}_m$ 独立同分布，均值为 $\\boldsymbol{\\mu}=\\mathbb{E}[\\mathbf{g}_1]$，二阶矩满足 $\\mathbb{E}\\|\\mathbf{g}_1\\|^2\\le B^2$。令小批量平均梯度 $\\mathbf{G}=\\frac{1}{m}\\sum_{j=1}^m\\mathbf{g}_j$，证明：\n$$\\mathbb{E}\\|\\mathbf{G}-\\boldsymbol{\\mu}\\|^2 = \\frac{\\mathbb{E}\\|\\mathbf{g}_1\\|^2 - \\|\\boldsymbol{\\mu}\\|^2}{m} \\le \\frac{B^2}{m}.$$',
      answer: '**证明：**\n**(1)** 固定 $\\mathbf{x}$ 时，每个下标 $i\\in\\{1,\\dots,n\\}$ 被抽中的概率均为 $\\mathbb{P}(I=i)=\\frac{1}{n}$，故条件期望为\n$$\\mathbb{E}[\\mathbf{g}\\mid\\mathbf{x}] = \\sum_{i=1}^n \\frac{1}{n}\\nabla f_i(\\mathbf{x}) = \\nabla\\!\\left(\\frac{1}{n}\\sum_{i=1}^n f_i(\\mathbf{x})\\right) = \\nabla f(\\mathbf{x}),$$\n即 $\\mathbf{g}$ 是全梯度的无偏估计。\n\n**(2)** 记零均值误差向量 $\\mathbf{e}_j = \\mathbf{g}_j - \\boldsymbol{\\mu}$（$j=1,\\dots,m$），则 $\\mathbb{E}[\\mathbf{e}_j]=\\mathbf{0}$，且 $\\mathbf{G}-\\boldsymbol{\\mu}=\\frac{1}{m}\\sum_{j=1}^m\\mathbf{e}_j$。展开均方误差：\n$$\\mathbb{E}\\|\\mathbf{G}-\\boldsymbol{\\mu}\\|^2 = \\frac{1}{m^2}\\mathbb{E}\\left\\|\\sum_{j=1}^m \\mathbf{e}_j\\right\\|^2 = \\frac{1}{m^2}\\sum_{j=1}^m \\mathbb{E}\\|\\mathbf{e}_j\\|^2 + \\frac{1}{m^2}\\sum_{j\\neq k}\\mathbb{E}[\\mathbf{e}_j^\\top\\mathbf{e}_k].$$\n由于 $\\mathbf{g}_j$ 与 $\\mathbf{g}_k$（$j\\neq k$）相互独立，故交叉项满足 $\\mathbb{E}[\\mathbf{e}_j^\\top\\mathbf{e}_k]=\\mathbb{E}[\\mathbf{e}_j]^\\top\\mathbb{E}[\\mathbf{e}_k]=\\mathbf{0}^\\top\\mathbf{0}=0$。又由同分布知 $\\mathbb{E}\\|\\mathbf{e}_j\\|^2=\\mathbb{E}\\|\\mathbf{g}_1-\\boldsymbol{\\mu}\\|^2$，于是\n$$\\mathbb{E}\\|\\mathbf{G}-\\boldsymbol{\\mu}\\|^2 = \\frac{m\\cdot\\mathbb{E}\\|\\mathbf{g}_1-\\boldsymbol{\\mu}\\|^2}{m^2} = \\frac{1}{m}\\mathbb{E}\\|\\mathbf{g}_1-\\boldsymbol{\\mu}\\|^2.$$\n最后展开方差恒等式：\n$$\\mathbb{E}\\|\\mathbf{g}_1-\\boldsymbol{\\mu}\\|^2 = \\mathbb{E}\\|\\mathbf{g}_1\\|^2 - 2\\boldsymbol{\\mu}^\\top\\mathbb{E}[\\mathbf{g}_1] + \\|\\boldsymbol{\\mu}\\|^2 = \\mathbb{E}\\|\\mathbf{g}_1\\|^2 - \\|\\boldsymbol{\\mu}\\|^2 \\le \\mathbb{E}\\|\\mathbf{g}_1\\|^2 \\le B^2.$$\n代入上式即得 $\\mathbb{E}\\|\\mathbf{G}-\\boldsymbol{\\mu}\\|^2 = \\frac{\\mathbb{E}\\|\\mathbf{g}_1\\|^2-\\|\\boldsymbol{\\mu}\\|^2}{m}\\le\\frac{B^2}{m}$。 $\\blacksquare$',
      rubric: ['(1) 利用等概率 1/n 与求导线性性证出条件期望等于 ∇f(x) (2.5分)', '(2) 引入中心化误差 e_j=g_j-μ 并展开范数平方 (2.5分)', '(2) 明确利用独立性与零均值消去所有 j≠k 交叉项，并用同分布化简出 1/m (3分)', '(2) 展开方差恒等式 E‖g_1-μ‖²=E‖g_1‖²-‖μ‖²≤B² 完成证明 (2分)'],
      explanation: '这道证明题把复习 PPT 第 18、19 页完整打包，步骤干净利落、每一步都有极清晰的采分点，是期末证明题头号热门！',
      knowledgePoints: ['SGD 均匀抽样无偏性与小批量方差缩减'],
      sourceBasis: '最优化复习课件 P18, P19 & 老师逐页讲解稿',
      commonMistake: '直接跳过交叉项而不说明“独立性+零均值”，或漏证 E‖g_1-μ‖²=E‖g_1‖²-‖μ‖²',
      specialtyTag: 'opt_sgd',
      textbookRef: 'Lecture 05 / 复习PPT P18-19',
    },
    {
      type: 'proof',
      difficulty: 'easy',
      stem: '【复习PPT P21】设二次函数 $f(\\mathbf{x})=\\frac{1}{2}\\mathbf{x}^\\top M\\mathbf{x} - \\mathbf{q}^\\top\\mathbf{x} + c$，其中 $M\\in\\mathbb{R}^{d\\times d}$ 为可逆对称矩阵。\n(1) 证明：从任意初始点 $\\mathbf{x}_0\\in\\mathbb{R}^d$ 出发，单位步长牛顿法只需一步即到达唯一驻点 $\\mathbf{x}^*=M^{-1}\\mathbf{q}$；\n(2) 说明当 $M$ 正定时该点的性质，并给出一个 $M$ 可逆但不正定时牛顿法一步跳到**极大点**的反例。',
      answer: '**证明：**\n**(1)** 计算梯度与 Hessian 矩阵（利用 $M^\\top=M$）：\n$$\\nabla f(\\mathbf{x}) = M\\mathbf{x} - \\mathbf{q},\\qquad \\nabla^2 f(\\mathbf{x}) = M.$$\n令 $\\nabla f(\\mathbf{x})=\\mathbf{0}$，因 $M$ 可逆，故 $f$ 有唯一驻点 $\\mathbf{x}^*=M^{-1}\\mathbf{q}$。\n对任意初始点 $\\mathbf{x}_0\\in\\mathbb{R}^d$，执行一步单位步长牛顿法：\n$$\\mathbf{x}_1 = \\mathbf{x}_0 - [\\nabla^2 f(\\mathbf{x}_0)]^{-1}\\nabla f(\\mathbf{x}_0) = \\mathbf{x}_0 - M^{-1}(M\\mathbf{x}_0 - \\mathbf{q}) = \\mathbf{x}_0 - \\mathbf{x}_0 + M^{-1}\\mathbf{q} = M^{-1}\\mathbf{q} = \\mathbf{x}^*.$$\n因此无论初值 $\\mathbf{x}_0$ 如何选取，牛顿法都在一步后精确到达唯一驻点。\n\n**(2)** 当 $M$ 正定时，$\\nabla^2 f(\\mathbf{x})=M\\succ 0$，函数严格凸，唯一驻点 $\\mathbf{x}^*=M^{-1}\\mathbf{q}$ 是唯一的**全局极小点**。\n反例：取一元函数 $f(x)=-x^2$（对应 $M=-2$ 可逆但负定，$q=0$）。对任意初值 $x_0$，牛顿迭代 $x_1 = x_0 - \\frac{-2x_0}{-2}=0$ 一步到达 $0$，但 $x=0$ 是 $f(x)=-x^2$ 的**全局极大点**而非极小点。 $\\blacksquare$',
      rubric: ['正确计算梯度 ∇f(x)=Mx-q 与 Hessian ∇²f(x)=M (2.5分)', '说明 M 可逆保证唯一驻点 x*=M⁻¹q (1.5分)', '代入牛顿更新式消去 x_0 证明一步到达 M⁻¹q (3.5分)', '说明 M 正定为全局极小点，并给出有效反例（如 f(x)=-x²） (2.5分)'],
      explanation: '本质原因是二次函数的二阶泰勒近似与原函数本身完全重合，没有任何高阶截断误差。',
      knowledgePoints: ['牛顿法局部二次模型与二次函数一步到达驻点'],
      sourceBasis: '最优化复习课件 P21 & 老师逐页讲解稿',
      commonMistake: '漏写对称条件 Mᵀ=M，或未给出负定/不定矩阵的具体反例',
      specialtyTag: 'opt_second_order',
      textbookRef: 'Lecture 06 / 复习PPT P21',
    },
    {
      type: 'proof',
      difficulty: 'medium',
      stem: '【复习PPT P13】考虑复合优化问题 $\\min_{\\mathbf{x}\\in\\mathbb{R}^d} g(\\mathbf{x})+h(\\mathbf{x})$（$g$ 可微凸，$h$ 闭真凸，步长 $\\gamma>0$），近端梯度下降更新为 $\\mathbf{z}_k=\\mathbf{x}_k-\\gamma\\nabla g(\\mathbf{x}_k),\\ \\mathbf{x}_{k+1}=\\operatorname{prox}_{\\gamma h}(\\mathbf{z}_k)$。\n(1) 设 $\\mathcal{X}\\subseteq\\mathbb{R}^d$ 为非空闭凸集，$h(\\mathbf{x})=I_{\\mathcal{X}}(\\mathbf{x})$ 为其示性函数（$\\mathbf{x}\\in\\mathcal{X}$ 时取 $0$，否则取 $+\\infty$）。证明：近端映射 $\\operatorname{prox}_{\\gamma I_{\\mathcal{X}}}(\\mathbf{z}_k)$ 严格等于欧氏投影 $\\Pi_{\\mathcal{X}}(\\mathbf{z}_k)$，从而算法退化为投影梯度下降；\n(2) 证明：当 $h(\\mathbf{x})\\equiv 0$ 时，近端映射返回输入本身 $\\operatorname{prox}_{\\gamma h}(\\mathbf{z}_k)=\\mathbf{z}_k$，算法退化为普通梯度下降。',
      answer: '**证明：**\n**(1)** 由近端算子定义（$\\gamma>0$）：\n$$\\operatorname{prox}_{\\gamma I_{\\mathcal{X}}}(\\mathbf{z}_k) = \\arg\\min_{\\mathbf{u}\\in\\mathbb{R}^d}\\left\\{I_{\\mathcal{X}}(\\mathbf{u}) + \\frac{1}{2\\gamma}\\|\\mathbf{u}-\\mathbf{z}_k\\|^2\\right\\}.$$\n当 $\\mathbf{u}\\notin\\mathcal{X}$ 时，$I_{\\mathcal{X}}(\\mathbf{u})=+\\infty$，目标函数值为 $+\\infty$；由于 $\\mathcal{X}$ 非空，极小值点必落在 $\\mathcal{X}$ 内。在 $\\mathbf{u}\\in\\mathcal{X}$ 上 $I_{\\mathcal{X}}(\\mathbf{u})=0$，且正因子 $\\frac{1}{\\gamma}>0$ 不改变 $\\arg\\min$ 的解集，故\n$$\\operatorname{prox}_{\\gamma I_{\\mathcal{X}}}(\\mathbf{z}_k) = \\arg\\min_{\\mathbf{u}\\in\\mathcal{X}} \\frac{1}{2\\gamma}\\|\\mathbf{u}-\\mathbf{z}_k\\|^2 = \\arg\\min_{\\mathbf{u}\\in\\mathcal{X}} \\frac{1}{2}\\|\\mathbf{u}-\\mathbf{z}_k\\|^2 = \\Pi_{\\mathcal{X}}(\\mathbf{z}_k).$$\n代入 $\\mathbf{z}_k=\\mathbf{x}_k-\\gamma\\nabla g(\\mathbf{x}_k)$ 即得投影梯度下降 $\\mathbf{x}_{k+1}=\\Pi_{\\mathcal{X}}(\\mathbf{x}_k-\\gamma\\nabla g(\\mathbf{x}_k))$。\n\n**(2)** 当 $h(\\mathbf{u})\\equiv 0$ 时，近端算子化为\n$$\\operatorname{prox}_{\\gamma\\cdot 0}(\\mathbf{z}_k) = \\arg\\min_{\\mathbf{u}\\in\\mathbb{R}^d} \\frac{1}{2\\gamma}\\|\\mathbf{u}-\\mathbf{z}_k\\|^2.$$\n因为 $\\frac{1}{2\\gamma}\\|\\mathbf{u}-\\mathbf{z}_k\\|^2\\ge 0$ 且当且仅当 $\\mathbf{u}=\\mathbf{z}_k$ 时取得唯一最小值 $0$，故 $\\operatorname{prox}_{\\gamma\\cdot 0}(\\mathbf{z}_k)=\\mathbf{z}_k=\\mathbf{x}_k-\\gamma\\nabla g(\\mathbf{x}_k)$，严格退化为普通梯度下降。 $\\blacksquare$',
      rubric: ['(1) 写出近端算子定义并利用集合外取 +∞ 将可行域收缩至 X (3分)', '(1) 指出集合内示性函数为 0 且正因子 1/γ 不影响 argmin，推出严格等于 Π_X(z_k) (3.5分)', '(2) 写出 h≡0 时二次距离项非负且唯一在 u=z_k 处取 0，退化为普通 GD (3.5分)'],
      explanation: '严格紧扣复习 PPT 第 13 页与逐页讲解稿：近端梯度下降统一了无约束普通梯度下降（$h\\equiv 0$）和凸集约束投影梯度下降（$h=I_{\\mathcal{X}}$）两大核心算法。',
      knowledgePoints: ['复合优化与近端梯度下降（近端算子）'],
      sourceBasis: '最优化复习课件 P13 & 老师逐页讲解稿',
      commonMistake: '漏写“X 非空保证有限值存在”或“γ>0 不改变极小点位置”的严谨说明',
      specialtyTag: 'opt_constrained',
      textbookRef: 'Lecture 04 / 复习PPT P13',
    },
  ],
};

/**
 * Idempotently import the curated verified starter pack for a course (skips duplicates by stem_hash).
 */
export function importCuratedPackForCourse(courseId: string): {
  profile: CourseProfileKey;
  inserted: number;
  skipped: number;
} {
  const course = db.prepare('SELECT id, name FROM courses WHERE id = ?').get(courseId) as
    | { id: string; name: string }
    | undefined;
  if (!course) throw new Error('课程不存在');

  const profileKey = detectCourseProfile(course.name);
  if (profileKey === 'generic') return { profile: 'generic', inserted: 0, skipped: 0 };

  const seeds = CURATED_PACKS[profileKey];
  const existingHashes = new Set(
    (db.prepare('SELECT stem, stem_hash FROM questions WHERE course_id = ?').all(courseId) as Array<{ stem: string; stem_hash: string }>).map(
      (r) => r.stem_hash || computeStemHash(r.stem)
    )
  );

  const insertQ = db.prepare(`
    INSERT INTO questions (
      id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json,
      explanation, knowledge_points_json, tags_json, verified_status, verify_note,
      scope_status, is_ai_generated, source_basis, common_mistake, sub_questions_json,
      reference_diagram_code, code_verification_status, specialty_tag, concise_answer,
      keywords_json, memory_tip, textbook_ref, stem_hash, created_at
    )
    VALUES (?, ?, NULL, 'extracted_past_exam', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'human_verified', '依据老师考纲与课程资料校核', 'in_scope', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const now = nowIso();
  let inserted = 0;
  let skipped = 0;

  for (const s of seeds) {
    const h = computeStemHash(s.stem);
    if (existingHashes.has(h)) {
      skipped += 1;
      continue;
    }
    const seedOpts = s.options || (s.type === 'true_false' ? ['正确', '错误'] : []);
    if (s.type === 'single_choice' || s.type === 'multiple_choice') {
      const check = inspectChoiceQuestion({ type: s.type, stem: s.stem, options: seedOpts, answer: s.answer });
      if (!check.valid) {
        skipped += 1;
        continue;
      }
    }
    const qId = uid();
    insertQ.run(
      qId,
      courseId,
      s.type,
      s.difficulty,
      s.stem,
      JSON.stringify(seedOpts),
      s.answer,
      JSON.stringify(s.rubric || []),
      s.explanation,
      JSON.stringify(s.knowledgePoints),
      JSON.stringify(['考纲精选', s.specialtyTag]),
      s.sourceBasis,
      s.commonMistake,
      JSON.stringify(s.subQuestions || []),
      s.referenceDiagramCode || '',
      s.codeVerificationStatus || 'not_applicable',
      s.specialtyTag,
      s.conciseAnswer || '',
      JSON.stringify(s.keywords || []),
      s.memoryTip || '',
      s.textbookRef || '',
      h,
      now
    );
    autoLinkQuestion(courseId, qId);
    existingHashes.add(h);
    inserted += 1;
  }

  return { profile: profileKey, inserted, skipped };
}
