import { db, uid, nowIso } from '../db.ts';
import { computeStemHash } from './bankHealth.ts';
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
    const qId = uid();
    insertQ.run(
      qId,
      courseId,
      s.type,
      s.difficulty,
      s.stem,
      JSON.stringify(s.options || (s.type === 'true_false' ? ['正确', '错误'] : [])),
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
