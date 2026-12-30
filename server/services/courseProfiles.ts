import type { ExamBlueprint } from '../db.ts';

export type CourseProfileKey = 'network' | 'uml' | 'stl' | 'xisixiang' | 'optimization' | 'generic';

export interface CanonicalKP {
  code: string;
  name: string;
  chapterHint: string; // e.g. "第1章" / "导论"
  importance: 'high' | 'medium' | 'low';
  scopeStatus: 'must_exam' | 'high_freq' | 'normal' | 'objective_only' | 'subjective_only' | 'know_only' | 'excluded' | 'pending_confirm';
  allowedTypes?: string[];
  category: string;
  aliases: string[];
  summary: string;
  formulas?: string;
  textbookRef?: string;
}

export interface DefaultScopeRule {
  targetType: 'chapter' | 'kp' | 'question_type';
  targetLabel: string;
  matchPattern: string;
  scopeStatus: 'must_exam' | 'high_freq' | 'normal' | 'objective_only' | 'subjective_only' | 'know_only' | 'excluded' | 'pending_confirm';
  allowedTypes?: string[];
  excludedTypes?: string[];
  sourcePriority: number; // 1=老师最新明确考纲, 2=老师重点资料, 3=最新题型分值, 4=历年真题, 5=课本讲义, 6=AI推断
  sourceLabel: string;
  notes: string;
}

export interface CourseProfile {
  key: CourseProfileKey;
  displayName: string;
  defaultExamDate: string;
  scopeSummary: string;
  recommendedBlueprint: ExamBlueprint;
  canonicalKPs: CanonicalKP[];
  defaultScopeRules: DefaultScopeRule[];
}

export function detectCourseProfile(courseName: string): CourseProfileKey {
  const n = (courseName || '').toLowerCase();
  if (/网络|计网|computer network|tcp\/ip/.test(n)) return 'network';
  if (/uml|统一建模|面向对象分析|建模/.test(n)) return 'uml';
  if (/stl|c\+\+|面向对象2|模板库/.test(n)) return 'stl';
  if (/习思想|习概|中国特色社会主义|习近平/.test(n)) return 'xisixiang';
  if (/最优化|凸优化|optimization|机器学习优化/.test(n)) return 'optimization';
  return 'generic';
}

export const COURSE_PROFILES: Record<Exclude<CourseProfileKey, 'generic'>, CourseProfile> = {
  network: {
    key: 'network',
    displayName: '网络及其计算',
    defaultExamDate: '2027-01-06',
    scopeSummary: '第1～6章（物理层、数据链路层、网络层、运输层、应用层）；第7章及以后默认不考',
    recommendedBlueprint: {
      durationMinutes: 120,
      sections: [
        { type: 'single_choice', label: '单选题', count: 20, scorePerQuestion: 2, notes: '覆盖第1~6章八大核心概念与协议辨析专项' },
        { type: 'fill_blank', label: '填空题', count: 15, scorePerQuestion: 1, notes: '协议端口、首部字段、标准编号、关键数值' },
        { type: 'true_false', label: '判断题', count: 15, scorePerQuestion: 1, notes: '易错概念、边界条件、协议归属辨析' },
        { type: 'calculation', label: '计算与综合分析题', count: 4, scorePerQuestion: 7.5, notes: '七大计算专项（时延/奈氏香农/比特填充/CRC/子网CIDR/最长前缀匹配/TCP滑动窗口与拥塞控制）' },
      ],
      difficultyDistribution: { easy: 30, medium: 50, hard: 20 },
      extraInstructions: '严格限定在第1～6章，计算综合题覆盖七大计算专项，注重单位换算与分步推导。',
    },
    defaultScopeRules: [
      { targetType: 'chapter', targetLabel: '第1章 概述', matchPattern: '第[一1]章|概述', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '1.2.2/1.3/1.5/1.6/1.7 必考：交换方式、性能指标、时延计算、体系结构' },
      { targetType: 'chapter', targetLabel: '第2章 物理层', matchPattern: '第[二2]章|物理层', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '2.1/2.2.2/2.2.3/2.4：特性、奈氏准则、香农公式、信道复用与CDMA' },
      { targetType: 'chapter', targetLabel: '第3章 数据链路层', matchPattern: '第[三3]章|数据链路', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '3.1/3.3.2/3.4：封装成帧、透明传输、CRC、CSMA/CD、以太网交换机、VLAN' },
      { targetType: 'chapter', targetLabel: '第4章 网络层', matchPattern: '第[四4]章|网络层', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '核心大头：IP地址、CIDR、子网划分、分片、ARP、路由表最长前缀匹配、RIP/OSPF/BGP' },
      { targetType: 'chapter', targetLabel: '第5章 运输层', matchPattern: '第[五5]章|运输层|传输层', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '5.1/表5-1/5.5/5.7/5.8：UDP/TCP对比、TCP首部、三次握手、可靠传输、滑动窗口、拥塞控制' },
      { targetType: 'chapter', targetLabel: '第6章 应用层', matchPattern: '第[六6]章|应用层', scopeStatus: 'high_freq', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '6.1及核心协议：DNS/DHCP/HTTP/FTP/SMTP/POP3/IMAP/TELNET及对应端口与传输层协议' },
      { targetType: 'chapter', targetLabel: '第7章及以后（网络安全/多媒体等）', matchPattern: '第[七八九十789]章|第1[0-9]章|网络安全|无线网络|音频视频|下一代因特网', scopeStatus: 'excluded', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '仅考前6章，第7章及以后超纲，默认不参与期末复习与组卷' },
    ],
    canonicalKPs: [
      { code: 'CN-01', name: '电路交换、报文交换与分组交换', chapterHint: '第1章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['交换方式', '电路交换', '分组交换', '报文交换', '存储转发', '三类交换'], summary: '掌握三种交换方式的特点、时延特性与适用场景对比', textbookRef: '第1章 1.3' },
      { code: 'CN-02', name: '计算机网络性能指标与时延计算', chapterHint: '第1章', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['发送时延', '传播时延', '处理时延', '排队时延', '总时延', '时延带宽积', '往返时间', 'RTT', '吞吐量', '吞吐率', '信道利用率', '带宽', '速率'], summary: '七大计算专项1：发送时延=L/R，传播时延=d/v，注意 bit 与 Byte、10^3 与 2^10 换算', formulas: '$$t_{发送}=\\frac{L}{R},\\quad t_{传播}=\\frac{d}{v},\\quad \\text{时延带宽积}=t_{传播}\\times B$$', textbookRef: '第1章 1.6' },
      { code: 'CN-03', name: '计算机网络体系结构与协议三要素', chapterHint: '第1章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['OSI', 'TCP/IP', '五层体系结构', '协议三要素', '语法语义同步', 'PDU', '封装', '实体', '对等层', 'LAN', 'WAN', 'MAN', 'PAN'], summary: '区分OSI七层、TCP/IP四层与五层体系结构各层功能及数据单元', textbookRef: '第1章 1.7' },
      { code: 'CN-04', name: '物理层特性与数据通信基础', chapterHint: '第2章', importance: 'medium', scopeStatus: 'high_freq', category: 'concept', aliases: ['机械特性', '电气特性', '功能特性', '过程特性', '基带调制', '带通调制', '曼彻斯特编码', '差分曼彻斯特', '单工', '半双工', '全双工', '传输媒体', '双绞线', '光纤', '同轴电缆'], summary: '物理层四大特性、编码方式（曼彻斯特编码含时钟同步）、导引型与非导引型媒体', textbookRef: '第2章 2.1-2.3' },
      { code: 'CN-05', name: '奈氏准则与香农公式', chapterHint: '第2章', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['奈奎斯特定理', '奈氏准则', '香农定理', '香农公式', '信噪比', 'SNR', '极限信息传输速率', '码元传输速率', '波特率', 'dB'], summary: '七大计算专项2：理想低通信道极限速率与有噪信道极限容量，注意 dB 与 S/N 换算', formulas: '$$C_{奈氏}=2W\\log_2 V\\text{ (b/s)},\\quad C_{香农}=W\\log_2(1+S/N)\\text{ (b/s)},\\quad \\text{dB}=10\\log_{10}(S/N)$$', textbookRef: '第2章 2.2.3' },
      { code: 'CN-06', name: '信道复用技术与CDMA码分复用', chapterHint: '第2章', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['频分复用', 'FDM', '时分复用', 'TDM', '统计时分复用', 'STDM', '波分复用', 'WDM', '码分复用', 'CDM', 'CDMA', '码片序列', '规格化内积', 'ADSL'], summary: '掌握FDM/TDM/WDM/CDMA原理，必会CDMA码片规格化内积计算（+1为发1，-1为发0，0为未发）', formulas: '$$S\\cdot T = \\frac{1}{m}\\sum_{i=1}^m S_i T_i \\in \\{+1, -1, 0\\}$$', textbookRef: '第2章 2.4' },
      { code: 'CN-07', name: '数据链路层封装成帧与透明传输', chapterHint: '第3章', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['封装成帧', '透明传输', '零比特填充', '字节填充', '字符填充', 'PPP', 'SOH', 'EOT', 'ESC', '7E', '7D', '帧定界'], summary: '七大计算专项3：同步传输零比特填充（每5个连续1后插0）与异步传输PPP字节填充（7E→7D 5E, 7D→7D 5D）', textbookRef: '第3章 3.1-3.2' },
      { code: 'CN-08', name: '差错检测与CRC循环冗余检验', chapterHint: '第3章', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['CRC', '循环冗余检验', 'FCS', '帧检验序列', '生成多项式', '模2除法', '差错检测', '奇偶校验', '海明码'], summary: '七大计算专项4：模2除法求余数FCS；注意CRC仅实现无比特差错接受，不是可靠传输', formulas: '$$\\text{FCS} = (M(x)\\cdot x^r) \\bmod_2 G(x)$$', textbookRef: '第3章 3.1.3' },
      { code: 'CN-09', name: 'CSMA/CD协议与以太网MAC层', chapterHint: '第3章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['CSMA/CD', '载波监听', '碰撞检测', '争用期', '最小帧长', '二进制指数退避', 'MAC地址', '以太网', 'IEEE 802.3', '适配器', '网卡'], summary: '掌握争用期 2τ、最短有效帧长 64 字节（10Mb/s 以太网）、截断二进制指数退避算法与 MAC 帧格式', formulas: '$$L_{\\min} = 2\\tau \\times R$$', textbookRef: '第3章 3.3' },
      { code: 'CN-10', name: '以太网交换机、冲突域广播域与VLAN', chapterHint: '第3章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['交换机', '自学习', '转发表', '网桥', '集线器', '中继器', '冲突域', '碰撞域', '广播域', 'VLAN', '虚拟局域网', '802.1Q', '生成树'], summary: '交换机自学习算法、隔离冲突域但不隔离广播域，VLAN 与路由器可隔离广播域', textbookRef: '第3章 3.4' },
      { code: 'CN-11', name: 'IP地址、子网划分与CIDR聚合', chapterHint: '第4章', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['IP地址', 'IPv4', '子网划分', '子网掩码', 'CIDR', '无分类编址', '超网', '路由聚合', '网络地址', '广播地址', '主机数', '私有地址', 'A类', 'B类', 'C类'], summary: '七大计算专项5：定长/变长子网划分、地址块最小/最大可分配地址、CIDR路由聚合', formulas: '$$\\text{可用主机数}=2^{32-n}-2,\\quad \\text{网络地址}=\\text{IP} \\land \\text{Mask}$$', textbookRef: '第4章 4.2' },
      { code: 'CN-12', name: 'IP数据报格式与分片计算', chapterHint: '第4章', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['IP数据报', 'IP首部', 'MTU', '分片', '片偏移', 'MF', 'DF', 'TTL', '首部检验和', '标识', '最大传送单元'], summary: 'MTU分片规则：除最后一片外数据长度必须为8字节整数倍，片偏移单位为8字节，仅目的主机重组', formulas: '$$\\text{片偏移}=\\frac{\\text{数据起始字节}}{8}$$', textbookRef: '第4章 4.2.4' },
      { code: 'CN-13', name: '路由表分组转发与最长前缀匹配', chapterHint: '第4章', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['路由表', '分组转发', '最长前缀匹配', '下一跳', '默认路由', '特定主机路由', '直接交付', '间接交付'], summary: '七大计算专项6：目的IP与掩码逐行相与，多条匹配时选择网络前缀最长者，无匹配走默认路由0.0.0.0/0', textbookRef: '第4章 4.2.5 / 4.3' },
      { code: 'CN-14', name: 'ARP、ICMP、NAT与VPN', chapterHint: '第4章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['ARP', '地址解析协议', 'ICMP', 'ping', 'traceroute', 'IGMP', 'NAT', 'NAPT', 'VPN', 'IPv6', '隧道技术'], summary: 'ARP广播请求单播响应（IP→MAC），ICMP差错报告与询问报文，NAT地址端口转换', textbookRef: '第4章 4.2.3 / 4.4 / 4.7' },
      { code: 'CN-15', name: '路由选择协议RIP、OSPF与BGP', chapterHint: '第4章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['RIP', 'OSPF', 'BGP', '距离向量', '链路状态', '洪泛法', '路径向量', '自治系统', 'AS', '跳数', '16不可达', '坏消息传得慢', 'Dijkstra', '路由器配置'], summary: '对比RIP(距离向量/UDP/15跳)、OSPF(链路状态/IP/洪泛)、BGP(路径向量/TCP)，掌握RIP距离向量更新计算', textbookRef: '第4章 4.5' },
      { code: 'CN-16', name: '运输层概述、端口与UDP协议', chapterHint: '第5章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['运输层', '传输层', '端口号', '复用', '分用', 'UDP', '用户数据报', '伪首部', 'UDP检验和', '熟知端口'], summary: '端到端进程通信、熟知端口号（HTTP 80/HTTPS 443/FTP 20,21/SSH 22/Telnet 23/SMTP 25/DNS 53/DHCP 67,68/POP3 110），UDP 8字节首部与伪首部检验和', textbookRef: '第5章 5.1-5.2' },
      { code: 'CN-17', name: 'TCP首部与连接管理（三次握手与四次挥手）', chapterHint: '第5章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['TCP首部', '三次握手', '四次挥手', 'SYN', 'ACK', 'FIN', 'RST', 'TIME-WAIT', 'MSL', '连接建立', '连接释放', '半关闭', '序号', '确认号'], summary: 'TCP 20字节固定首部、三次握手与四次挥手状态及seq/ack编号变化、为什么TIME-WAIT等待2MSL', textbookRef: '第5章 5.5 / 5.9' },
      { code: 'CN-18', name: 'TCP可靠传输、滑动窗口与流量控制', chapterHint: '第5章', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['滑动窗口', '流量控制', 'rwnd', '停止等待', 'ARQ', '后退N帧', 'GBN', '选择重传', 'SR', '累积确认', '超时重传', 'RTO', 'RTTs', '快重传', 'SACK'], summary: '七大计算专项7（上）：发送窗口=min(rwnd, cwnd)，序号与确认号推演，GBN/SR窗口上限对比', formulas: '$$W_{send} = \\min(\\text{rwnd}, \\text{cwnd})$$', textbookRef: '第5章 5.4 / 5.6-5.7' },
      { code: 'CN-19', name: 'TCP拥塞控制（慢开始、拥塞避免、快重传、快恢复）', chapterHint: '第5章', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['拥塞控制', 'cwnd', 'ssthresh', '慢开始', '拥塞避免', '快重传', '快恢复', '超时', '3个重复ACK', 'AIMD', 'MSS'], summary: '七大计算专项7（下）：慢开始指数增长→达ssthresh线性加1；超时ssthresh=cwnd/2, cwnd=1；3重复ACK快恢复ssthresh=cwnd/2, cwnd=ssthresh', textbookRef: '第5章 5.8' },
      { code: 'CN-20', name: '应用层核心协议（DNS、HTTP、FTP、SMTP、DHCP）', chapterHint: '第6章', importance: 'high', scopeStatus: 'high_freq', category: 'concept', aliases: ['应用层', 'DNS', '域名系统', '递归查询', '迭代查询', 'HTTP', 'URL', 'WWW', 'Cookie', '非持续连接', '持续连接', 'FTP', '控制连接', '数据连接', 'SMTP', 'POP3', 'IMAP', 'MIME', 'DHCP', 'TELNET', 'C/S', 'P2P'], summary: '掌握各应用层协议功能、使用的传输层协议(TCP/UDP)与端口号、DNS查询过程与HTTP连接时延', textbookRef: '第6章 6.1-6.5' },
    ],
  },

  uml: {
    key: 'uml',
    displayName: 'UML',
    defaultExamDate: '2027-01-08',
    scopeSummary: '前10章：第1～7章为核心重点（可考所有题型）；第8～10章（组件图、部署图、包图）仅考单选/判断，禁止进入问答和分析建模题',
    recommendedBlueprint: {
      durationMinutes: 120,
      sections: [
        { type: 'single_choice', label: '单选题', count: 15, scorePerQuestion: 2, notes: '覆盖第1～10章基础概念、图元符号与关系辨析' },
        { type: 'true_false', label: '判断题', count: 10, scorePerQuestion: 1, notes: '覆盖第1～10章易错规则、聚集/组合、扩展/包含辨析' },
        { type: 'short_answer', label: '简答/问答题', count: 4, scorePerQuestion: 5, notes: '仅限第1～7章核心重点，禁止出现组件图/部署图/包图' },
        { type: 'modeling', label: '分析与UML建模题', count: 4, scorePerQuestion: 10, notes: '仅限第1～7章（用例图、类图、状态图、活动图、顺序图），分析业务场景画图' },
      ],
      difficultyDistribution: { easy: 30, medium: 50, hard: 20 },
      extraInstructions: '严格执行考试范围：组件图、部署图、包图仅出现在单选和判断题，绝不进入问答题和分析建模题。',
    },
    defaultScopeRules: [
      { targetType: 'chapter', targetLabel: '第1章 系统建模与面向对象基础', matchPattern: '第[一1]章|概述|演变|需求分析', scopeStatus: 'high_freq', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '三要素、面向对象三大特征（封装继承多态）、生命周期、开发模型' },
      { targetType: 'chapter', targetLabel: '第2章 UML基础与4+1视图', matchPattern: '第[二2]章|统一建模语言', scopeStatus: 'high_freq', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '五种视图、三大类模型图、三种扩展机制（构造型/标记值/约束）' },
      { targetType: 'chapter', targetLabel: '第3章 用例图', matchPattern: '第[三3]章|用例', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '核心建模必考：执行者、系统边界、include/extend/泛化关系' },
      { targetType: 'chapter', targetLabel: '第4章 类图与对象图', matchPattern: '第[四4]章|类图|对象', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '核心建模必考：六大关系（泛化/实现/依赖/关联/聚合/组合）、多重性、可见性' },
      { targetType: 'chapter', targetLabel: '第5章 顺序图与通信图', matchPattern: '第[五5]章|顺序图|序列图|通信图|协作图|合作图', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '核心动态交互必考：生命线、激活条、同步/异步/返回消息、组合片段' },
      { targetType: 'chapter', targetLabel: '第6章 状态图', matchPattern: '第[六6]章|状态图|状态模型', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '核心建模必考：初态/终态、状态转换(事件[监护条件]/动作)、entry/do/exit、复合状态' },
      { targetType: 'chapter', targetLabel: '第7章 活动图', matchPattern: '第[七7]章|活动图', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '核心建模必考：泳道、分支合并、分叉汇合(并发)、对象流' },
      { targetType: 'chapter', targetLabel: '第8章 组件图（构件图）', matchPattern: '第[八8]章|组件图|构件图', scopeStatus: 'objective_only', allowedTypes: ['single_choice', 'true_false'], excludedTypes: ['short_answer', 'analysis', 'modeling'], sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '只考选择、判断；禁止进入问答题与分析建模题！' },
      { targetType: 'chapter', targetLabel: '第9章 部署图（配置图）', matchPattern: '第[九9]章|部署图|配置图', scopeStatus: 'objective_only', allowedTypes: ['single_choice', 'true_false'], excludedTypes: ['short_answer', 'analysis', 'modeling'], sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '只考选择、判断；禁止进入问答题与分析建模题！' },
      { targetType: 'chapter', targetLabel: '第10章 包图', matchPattern: '第[十1]0?章|包图', scopeStatus: 'objective_only', allowedTypes: ['single_choice', 'true_false'], excludedTypes: ['short_answer', 'analysis', 'modeling'], sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '只考选择、判断；禁止进入问答题与分析建模题！' },
    ],
    canonicalKPs: [
      { code: 'UML-01', name: '面向对象基础与UML视图体系', chapterHint: '第1-2章', importance: 'high', scopeStatus: 'high_freq', category: 'concept', aliases: ['封装', '继承', '多态', '五种视图', '4+1视图', '静态图', '动态图', '扩展机制', '构造型', '标记值', '约束', 'RUP', '瀑布模型', '螺旋模型', '三要素'], summary: '掌握面向对象三大特征、UML五种视图、静态/动态图分类及三种扩展机制', textbookRef: '第1-2章' },
      { code: 'UML-02', name: '用例图（执行者、用例与关系）', chapterHint: '第3章', importance: 'high', scopeStatus: 'must_exam', category: 'modeling', aliases: ['用例图', 'Use Case', '执行者', '参与者', 'Actor', '包含关系', 'include', '扩展关系', 'extend', '泛化', '系统边界', 'CRC卡'], summary: '区分 include（必执行，基用例→被包含用例）与 extend（可选条件触发，扩展用例→基用例）箭头方向', textbookRef: '第3章' },
      { code: 'UML-03', name: '类图与六大类间关系', chapterHint: '第4章', importance: 'high', scopeStatus: 'must_exam', category: 'modeling', aliases: ['类图', 'Class Diagram', '泛化', '实现', '依赖', '关联', '聚合', '共享聚集', '组合', '组合聚集', '多重性', '重数', '可见性', '抽象类', '接口'], summary: '熟记六大关系线型箭头与强弱顺序（组合>聚合>关联>依赖），精准标注多重性（1, 0..1, 1..*, *）', textbookRef: '第4章' },
      { code: 'UML-04', name: '对象图与类图辨析', chapterHint: '第4章', importance: 'medium', scopeStatus: 'normal', category: 'concept', aliases: ['对象图', 'Object Diagram', '实例', '链', 'link', '快照', '下划线'], summary: '对象图是类图在某一时刻的实例快照，对象名带下划线且属性有具体取值', textbookRef: '第4章' },
      { code: 'UML-05', name: '顺序图（序列图）', chapterHint: '第5章', importance: 'high', scopeStatus: 'must_exam', category: 'modeling', aliases: ['顺序图', '序列图', 'Sequence Diagram', '生命线', '激活条', '控制焦点', '同步消息', '异步消息', '返回消息', '自反消息', 'alt', 'opt', 'loop', '组合片段'], summary: '强调消息的时间先后顺序，掌握四种消息箭头线型与 alt/opt/loop 组合片段', textbookRef: '第5章' },
      { code: 'UML-06', name: '通信图（协作图/合作图）', chapterHint: '第5章', importance: 'medium', scopeStatus: 'high_freq', category: 'concept', aliases: ['通信图', '协作图', '合作图', 'Communication Diagram', 'Collaboration', '消息编号', '交互图', '主动对象', '被动对象'], summary: '与顺序图语义等价可互转，强调对象间的静态结构链接，通过消息编号表达时序', textbookRef: '第5章' },
      { code: 'UML-07', name: '状态图（状态机图）', chapterHint: '第6章', importance: 'high', scopeStatus: 'must_exam', category: 'modeling', aliases: ['状态图', '状态机图', 'State Machine', '状态迁移', '转换', '事件', '监护条件', '动作', 'entry', 'do', 'exit', '初态', '终态', '复合状态', '并发子状态'], summary: '描述单个对象生命周期内的状态转换，掌握“事件[监护条件]/动作”语法与 entry/do/exit', textbookRef: '第6章' },
      { code: 'UML-08', name: '活动图（泳道与并发控制流）', chapterHint: '第7章', importance: 'high', scopeStatus: 'must_exam', category: 'modeling', aliases: ['活动图', 'Activity Diagram', '泳道', '分区', '分叉', '汇合', '分劈', '同步接合', '分支', '合并', '判断节点', '对象流', '动作状态'], summary: '活动间转换自动触发（非事件驱动），掌握泳道划分职责、菱形分支合并与粗黑条分叉汇合', textbookRef: '第7章' },
      { code: 'UML-09', name: '组件图（构件图）【仅客观题】', chapterHint: '第8章', importance: 'low', scopeStatus: 'objective_only', allowedTypes: ['single_choice', 'true_false'], category: 'concept', aliases: ['组件图', '构件图', 'Component Diagram', '源代码构件', '二进制构件', '可执行构件', '提供接口', '需求接口', '棒棒糖'], summary: '【仅考单选/判断】描述软件物理模块化结构与接口依赖，不考问答与建模画图', textbookRef: '第8章' },
      { code: 'UML-10', name: '部署图（配置图）【仅客观题】', chapterHint: '第9章', importance: 'low', scopeStatus: 'objective_only', allowedTypes: ['single_choice', 'true_false'], category: 'concept', aliases: ['部署图', '配置图', 'Deployment Diagram', '节点', '结点', 'Node', '制品', 'Artifact', '通信路径', '硬件拓扑'], summary: '【仅考单选/判断】描述运行时硬件节点及软件构件的物理分布，不考问答与建模画图', textbookRef: '第9章' },
      { code: 'UML-11', name: '包图与命名空间管理【仅客观题】', chapterHint: '第10章', importance: 'low', scopeStatus: 'objective_only', allowedTypes: ['single_choice', 'true_false'], category: 'concept', aliases: ['包图', 'Package Diagram', '包', 'import', 'access', 'merge', '无环依赖', '分组机制'], summary: '【仅考单选/判断】包是无实例的逻辑分组机制，包间依赖应避免循环依赖，不考问答与建模画图', textbookRef: '第10章' },
    ],
  },

  stl: {
    key: 'stl',
    displayName: 'STL',
    defaultExamDate: '2027-01-08',
    scopeSummary: '第2～8章为核心重点（模板/特化/traits、迭代器、输入输出流、字符串、函数对象与适配器、通用容器、非变异算法）；第9章仅 copy 等基础',
    recommendedBlueprint: {
      durationMinutes: 120,
      sections: [
        { type: 'single_choice', label: '选择题', count: 15, scorePerQuestion: 2, notes: '宏观/综合/概念理解题（如容器选型、集合与序列比较差异、迭代器类别）' },
        { type: 'code_reading', label: '程序阅读写结果题', count: 5, scorePerQuestion: 8, notes: '重点考察模板特化、traits、迭代器、流、map/set/vector 与非变异算法运行输出' },
        { type: 'programming', label: '补全代码与编程题', count: 2, scorePerQuestion: 15, notes: '集合操作(补集/子集/gcd)、容器与算法综合编程或程序填空' },
      ],
      difficultyDistribution: { easy: 25, medium: 50, hard: 25 },
      extraInstructions: '以第2～8章为主，严查C++标准合规与无未定义行为，程序阅读题必须给出逐行状态追踪。',
    },
    defaultScopeRules: [
      { targetType: 'chapter', targetLabel: '第2章 模板、重载与traits萃取', matchPattern: '第[二2]章|模板|traits|萃取', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '函数/类模板、全特化/偏特化、运算符重载、traits三步法（程序阅读高频）' },
      { targetType: 'chapter', targetLabel: '第3章 迭代器', matchPattern: '第[三3]章|迭代器', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '五类迭代器能力层次、istream/ostream_iterator、插入迭代器、advance/distance' },
      { targetType: 'chapter', targetLabel: '第4章 输入输出流', matchPattern: '第[四4]章|输入输出流|流', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: 'cin/cout、get vs getline、流状态(good/eof/fail/bad)、文件流、stringstream重点' },
      { targetType: 'chapter', targetLabel: '第5章 字符串 string', matchPattern: '第[五5]章|字符串|string', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '构造、insert/replace/erase/substr/find/find_first_of/npos' },
      { targetType: 'chapter', targetLabel: '第6章 函数对象与适配器', matchPattern: '第[六6]章|函数对象|仿函数|适配器', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: 'operator()重载、unary/binary_function、系统仿函数、bind1st/bind2nd/not1/ptr_fun' },
      { targetType: 'chapter', targetLabel: '第7章 通用容器', matchPattern: '第[七7]章|容器', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: 'vector/deque/list、set/multiset/map/multimap、stack/queue/priority_queue、assign、迭代器失效' },
      { targetType: 'chapter', targetLabel: '第8章 非变异算法', matchPattern: '第[八8]章|非变异算法|算法', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: 'for_each/find/find_if/find_end/count/count_if/search/equal/mismatch' },
      { targetType: 'chapter', targetLabel: '第9章 变异算法（仅copy，其他不考）', matchPattern: '第[九9]章|变异算法', scopeStatus: 'know_only', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '老师明确：第9章仅看 copy，其他不考' },
      { targetType: 'chapter', targetLabel: '第10章及以后', matchPattern: '第1[0-9]章|排序|数值算法', scopeStatus: 'excluded', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '超出第2～8章考试重点范围' },
    ],
    canonicalKPs: [
      { code: 'STL-01', name: '函数模板、类模板与运算符重载', chapterHint: '第2章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['函数模板', '类模板', 'template', 'typename', '运算符重载', 'operator', '友元重载', '成员重载', '隐式实例化', '显式实例化'], summary: '= () [] -> 只能成员重载，<< >> 必须友元重载；类模板使用时必须显式指定类型参数', textbookRef: '第2章' },
      { code: 'STL-02', name: '模板特化与Traits类型萃取技术', chapterHint: '第2章', importance: 'high', scopeStatus: 'must_exam', category: 'code', aliases: ['模板特化', '全特化', '偏特化', '显式特殊化', 'traits', '萃取', '类型萃取', 'iterator_traits', '内嵌依赖类型', 'typedef'], summary: 'traits 三步法：1)定义基本模板类 2)对各类型特化统一typedef别名 3)统一调用类/函数使用 typename Traits<T>::type', textbookRef: '第2章' },
      { code: 'STL-03', name: 'STL五类迭代器与流/插入迭代器', chapterHint: '第3章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['迭代器', 'iterator', '输入迭代器', '输出迭代器', '前向迭代器', '双向迭代器', '随机访问迭代器', 'istream_iterator', 'ostream_iterator', 'back_inserter', 'reverse_iterator', 'advance', 'distance'], summary: '掌握五类迭代器支持的操作（vector/deque随机访问支持+/-，list/set/map仅双向支持++/--）及流迭代器用法', textbookRef: '第3章' },
      { code: 'STL-04', name: '标准输入输出流与流错误处理', chapterHint: '第4章', importance: 'high', scopeStatus: 'must_exam', category: 'code', aliases: ['iostream', 'cin', 'cout', 'get', 'getline', 'rdstate', 'good', 'eof', 'fail', 'bad', 'clear', 'ignore', '格式控制', 'setw'], summary: '重点区分 get() 与 getline() 对换行符的处理（getline丢弃分隔符，get留在缓冲区）以及流错误恢复 clear()', textbookRef: '第4章' },
      { code: 'STL-05', name: '文件流与字符串流（fstream / stringstream）', chapterHint: '第4章', importance: 'high', scopeStatus: 'must_exam', category: 'code', aliases: ['fstream', 'ifstream', 'ofstream', 'sstream', 'istringstream', 'ostringstream', 'stringstream', '二进制文件', 'read', 'write', 'ios::binary'], summary: 'stringstream 是解析/格式化多类型字符串的利器，文件流注意 open 模式与 close()', textbookRef: '第4章' },
      { code: 'STL-06', name: 'string 字符串构造与常用成员函数', chapterHint: '第5章', importance: 'high', scopeStatus: 'must_exam', category: 'code', aliases: ['string', 'insert', 'replace', 'erase', 'substr', 'append', 'find', 'find_first_of', 'find_first_not_of', 'find_last_of', 'npos', 'compare'], summary: '必背：substr(pos, len)第二参数是长度不是终点！insert/replace/find/find_first_of 参数含义与 npos 判断', textbookRef: '第5章' },
      { code: 'STL-07', name: '函数对象（仿函数）与函数适配器', chapterHint: '第6章', importance: 'high', scopeStatus: 'must_exam', category: 'code', aliases: ['函数对象', '仿函数', 'functor', 'operator()', 'unary_function', 'binary_function', 'plus', 'minus', 'greater', 'less', 'negate', 'bind1st', 'bind2nd', 'not1', 'ptr_fun', 'mem_fun', '适配器'], summary: '仿函数重载 operator() 可携带状态；使用老式适配器(bind1st/bind2nd/not1)需继承 unary_function/binary_function 且 const 修饰', textbookRef: '第6章' },
      { code: 'STL-08', name: '序列式容器（vector / deque / list）', chapterHint: '第7章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['vector', 'deque', 'list', '序列容器', '顺序容器', 'assign', 'push_back', 'push_front', 'resize', 'reserve', 'capacity', '迭代器失效', 'splice'], summary: '对比连续内存(vector)、分段连续(deque)、双向链表(list)的增删复杂度与迭代器失效规则；掌握 assign() 用法', textbookRef: '第7章' },
      { code: 'STL-09', name: '关联式容器（set / multiset / map / multimap）', chapterHint: '第7章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['set', 'multiset', 'map', 'multimap', '关联容器', '集合容器', '红黑树', 'pair', 'make_pair', 'operator[]', 'count', 'lower_bound', 'upper_bound', 'equal_range'], summary: '底层红黑树按键有序；set元素只读；map[k]访问不存在的键会自动插入默认值！集合无序相等性概念常考', textbookRef: '第7章' },
      { code: 'STL-10', name: '容器适配器（stack / queue / priority_queue）', chapterHint: '第7章', importance: 'medium', scopeStatus: 'high_freq', category: 'concept', aliases: ['stack', 'queue', 'priority_queue', '容器适配器', '大顶堆', '小顶堆', 'top', 'front', 'pop', 'push'], summary: '不提供迭代器不可遍历；stack/queue默认底层deque，priority_queue默认vector+less(大顶堆)', textbookRef: '第7章' },
      { code: 'STL-11', name: '非变异算法（查找、计数、比较、遍历）', chapterHint: '第8章', importance: 'high', scopeStatus: 'must_exam', category: 'code', aliases: ['非变异算法', 'for_each', 'find', 'find_if', 'find_end', 'find_first_of', 'adjacent_find', 'count', 'count_if', 'search', 'search_n', 'equal', 'mismatch', 'lexicographical_compare'], summary: '重点区分 find 与 find_end（后者找子序列最后一次出现）、count_if/find_if 搭配仿函数与适配器', textbookRef: '第8章' },
      { code: 'STL-12', name: '基础变异算法（copy）与集合编程综合', chapterHint: '第8-9章', importance: 'high', scopeStatus: 'high_freq', category: 'code', aliases: ['copy', '变异算法', '集合', '补集', '子集', '交集', '并集', '差集', 'gcd', '最大公约数', 'set_difference', 'includes'], summary: '掌握 copy 搭配 ostream_iterator/back_inserter 输出与拷贝；掌握集合子集/补集判定及 gcd 编程题思路', textbookRef: '第8-9章' },
    ],
  },

  xisixiang: {
    key: 'xisixiang',
    displayName: '习思想',
    defaultExamDate: '2027-01-04',
    scopeSummary: '围绕教材：导论与第1～12章为核心重点（可考单选、简答、材料分析）；第13～17章不出大题，仅考客观选择题',
    recommendedBlueprint: {
      durationMinutes: 120,
      sections: [
        { type: 'single_choice', label: '单选题', count: 20, scorePerQuestion: 2, notes: '出自课本，重点考察“最核心/最本质/首要任务/根本遵循”等精确表述' },
        { type: 'short_answer', label: '简答题', count: 3, scorePerQuestion: 10, notes: '仅限导论及第1～12章高频核心考点（第13～17章不出大题）' },
        { type: 'material_analysis', label: '材料分析题（1题含2问）', count: 1, scorePerQuestion: 30, notes: '1段公共材料下设2个子问（各15分），结合理论与材料分点阐述' },
      ],
      difficultyDistribution: { easy: 30, medium: 50, hard: 20 },
      extraInstructions: '严格以教材原文与老师考纲为依据，第13～17章仅限单选题，不得编造教材表述与政策出处。',
    },
    defaultScopeRules: [
      { targetType: 'chapter', targetLabel: '导论 马克思主义中国化时代化新的飞跃', matchPattern: '导论', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '核心必考：两个结合、三大时代课题、十个明确/十四个坚持/十三个方面成就/六个必须坚持、两个确立' },
      { targetType: 'chapter', targetLabel: '第1章 新时代坚持和发展中国特色社会主义', matchPattern: '第[一1]章|第1讲|第一讲', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '重中之重：四个自信、新时代内涵、社会主要矛盾变化、五位一体与四个全面' },
      { targetType: 'chapter', targetLabel: '第2章 以中国式现代化全面推进中华民族伟大复兴', matchPattern: '第[二2]章|第2讲|第二讲', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '重中之重：中国梦本质、两步走战略安排、中国式现代化五个中国特色、本质要求、重大原则' },
      { targetType: 'chapter', targetLabel: '第3章 坚持党的全面领导', matchPattern: '第[三3]章|第3讲|第三讲', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '最本质特征、最大优势、最高政治领导力量、四个意识、两个维护' },
      { targetType: 'chapter', targetLabel: '第4章 坚持以人民为中心', matchPattern: '第[四4]章|第4讲|第四讲', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '江山就是人民、根本政治立场、共同富裕四个原则与实践举措' },
      { targetType: 'chapter', targetLabel: '第5章 全面深化改革开放', matchPattern: '第[五5]章|第5讲|第五讲', scopeStatus: 'high_freq', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '全面深化改革总目标、方法论、高水平对外开放' },
      { targetType: 'chapter', targetLabel: '第6章 推动高质量发展', matchPattern: '第[六6]章|第6讲|第六讲', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '新发展理念科学内涵、社会主义基本经济制度、新发展格局、现代化经济体系' },
      { targetType: 'chapter', targetLabel: '第7章 社会主义现代化建设的教育、科技、人才战略', matchPattern: '第[七7]章|第7讲|第七讲', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '科教兴国/人才强国/创新驱动三战略、教育强国育人根本在立德' },
      { targetType: 'chapter', targetLabel: '第8章 发展全过程人民民主', matchPattern: '第[八8]章|第8讲|第八讲', scopeStatus: 'high_freq', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '三全（全链条/全方位/全覆盖）、三最（最广泛/最真实/最管用）、四相统一、三制度' },
      { targetType: 'chapter', targetLabel: '第9章 全面依法治国', matchPattern: '第[九9]章|第9讲|第九讲', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '全面依法治国总目标与核心要义、法治中国建设目标时间节点' },
      { targetType: 'chapter', targetLabel: '第10章 建设社会主义文化强国', matchPattern: '第[十1]0?章|第10讲|第十讲', scopeStatus: 'high_freq', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '文化自信三大来源与现实基础、意识形态、社会主义核心价值观、双创（创造性转化创新性发展）' },
      { targetType: 'chapter', targetLabel: '第11章 以保障和改善民生为重点加强社会建设', matchPattern: '第十一章|第11章|第11讲|第十一讲', scopeStatus: 'high_freq', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '民生与发展的关系、完善社会治理体系（共建共治共享）' },
      { targetType: 'chapter', targetLabel: '第12章 建设社会主义生态文明', matchPattern: '第十二章|第12章|第12讲|第十二讲', scopeStatus: 'high_freq', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '绿水青山就是金山银山、人与自然和谐共生、双碳目标' },
      { targetType: 'chapter', targetLabel: '第13～17章（国家安全/国防/一国两制/外交/从严治党）', matchPattern: '第十[三四五六七]章|第1[3-7]章|第1[3-7]讲|第十[三四五六七]讲', scopeStatus: 'objective_only', allowedTypes: ['single_choice', 'multiple_choice', 'true_false'], excludedTypes: ['short_answer', 'material_analysis', 'analysis'], sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '考纲明确：13-17章不出大题，仅掌握选择题核心要点（总体国家安全观、人类命运共同体与三大倡议等）' },
    ],
    canonicalKPs: [
      { code: 'XI-00', name: '两个结合与三大时代课题', chapterHint: '导论', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['两个结合', '马克思主义基本原理同中国具体实际相结合', '同中华优秀传统文化相结合', '时代课题', '魂脉', '根脉', '最大法宝'], summary: '掌握“两个结合”的内容、地位、伟大意义及三大重大时代课题', textbookRef: '导论 P4-P6' },
      { code: 'XI-01', name: '十个明确、十四个坚持、十三个方面成就与六个必须坚持', chapterHint: '导论', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['十个明确', '十四个坚持', '十三个方面成就', '六个必须坚持', '四梁八柱', '基本方略', '世界观和方法论', '人民至上', '自信自立', '守正创新', '问题导向', '系统观念', '胸怀天下'], summary: '严格区分四者定位：十个明确=主体内容/四梁八柱；十四个坚持=基本方略；十三个方面成就=实践成果全景展示；六个必须坚持=世界观方法论', textbookRef: '导论 P6-P8' },
      { code: 'XI-02', name: '历史地位与“两个确立”的决定性意义', chapterHint: '导论', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['两个确立', '十九届六中全会', '历史地位', '当代中国马克思主义', '二十一世纪马克思主义', '时代精华', '新的飞跃', '最大确定性', '最大底气', '最大保证'], summary: '背诵“两个确立”的内容与决定性意义，以及习思想历史地位的表述', textbookRef: '导论 P9-P10' },
      { code: 'XI-03', name: '中国特色社会主义、四个自信与新时代社会主要矛盾', chapterHint: '第1章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['四个自信', '道路自信', '理论自信', '制度自信', '文化自信', '新时代', '社会主要矛盾', '美好生活需要', '不平衡不充分', '邓小平'], summary: '中国特色社会主义由邓小平提出；文化自信是更基础、更广泛、更深厚的自信；主要矛盾变化但基本国情没变', textbookRef: '第1章 P20-P25' },
      { code: 'XI-04', name: '“五位一体”总体布局与“四个全面”战略布局', chapterHint: '第1章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['五位一体', '四个全面', '总体布局', '战略布局', '经济建设', '政治建设', '文化建设', '社会建设', '生态文明建设', '全面建设社会主义现代化国家', '全面深化改革', '全面依法治国', '全面从严治党'], summary: '简答高频：明确“五位一体”的有机整体关系，以及“四个全面”中目标（全面建设社会主义现代化国家）与三大战略举措的关系', textbookRef: '第1章 P31' },
      { code: 'XI-05', name: '中国梦本质与两步走战略安排', chapterHint: '第2章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['中国梦', '国家富强', '民族振兴', '人民幸福', '两步走', '2035', '本世纪中叶', '战略安排', '中华民族伟大复兴'], summary: '中国梦本质是国家富强、民族振兴、人民幸福；2020-2035基本实现社会主义现代化，2035-本世纪中叶建成现代化强国', textbookRef: '第2章 P37-P40' },
      { code: 'XI-06', name: '中国式现代化的中国特色、本质要求与重大原则', chapterHint: '第2章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['中国式现代化', '五个中国特色', '人口规模巨大', '全体人民共同富裕', '物质文明和精神文明相协调', '人与自然和谐共生', '走和平发展道路', '本质要求', '重大原则'], summary: '特级必背简答/材料分析题！熟背五大中国特色、九条本质要求和五项重大原则', textbookRef: '第2章 P44-P51' },
      { code: 'XI-07', name: '坚持党的全面领导', chapterHint: '第3章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['党的领导', '最本质的特征', '最大优势', '最高政治领导力量', '全面的系统的整体的', '四个意识', '两个维护', '把方向谋大局定政策促改革'], summary: '最本质特征+最大优势=中国共产党领导；理解全面、系统、整体的内涵与“两个维护”', textbookRef: '第3章 P57-P69' },
      { code: 'XI-08', name: '坚持以人民为中心与全体人民共同富裕', chapterHint: '第4章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['以人民为中心', '江山就是人民', '人民立场', '根本政治立场', '共同富裕', '人的全面发展', '四个原则', '人民至上'], summary: '人民立场是根本政治立场；共同富裕是中国特色社会主义的本质要求，不是同时富裕/平均主义', textbookRef: '第4章 P78-P88' },
      { code: 'XI-09', name: '全面深化改革开放', chapterHint: '第5章', importance: 'high', scopeStatus: 'high_freq', category: 'concept', aliases: ['改革开放', '关键一招', '全面深化改革', '总目标', '国家治理体系和治理能力现代化', '方法论', '高水平对外开放', '一带一路', '十八届三中全会'], summary: '总目标：完善和发展中国特色社会主义制度、推进国家治理体系和治理能力现代化；掌握改革方法论', textbookRef: '第5章 P93-P105' },
      { code: 'XI-10', name: '新发展理念、基本经济制度与新发展格局', chapterHint: '第6章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['高质量发展', '首要任务', '新发展理念', '创新协调绿色开放共享', '社会主义基本经济制度', '公有制', '非公有制', '按劳分配', '社会主义市场经济', '新发展格局', '双循环', '现代化经济体系', '供给侧结构性改革'], summary: '高质量发展是首要任务；五大新发展理念各自解决的问题（创新-动力/协调-不平衡/绿色-人与自然/开放-内外联动/共享-社会公平）；公有制与非公有制组成', textbookRef: '第6章 P115-P130' },
      { code: 'XI-11', name: '教育、科技、人才战略（科教兴国）', chapterHint: '第7章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['科教兴国', '人才强国', '创新驱动发展', '教育强国', '科技强国', '立德树人', '育人根本', '基础性战略性支撑', '新型举国体制', '第一生产力', '第一资源', '第一动力'], summary: '教育、科技、人才是全面建设社会主义现代化国家的基础性、战略性支撑；科技是第一生产力、人才是第一资源、创新是第一动力；育人根本在于立德', textbookRef: '第7章 P138-P142' },
      { code: 'XI-12', name: '全过程人民民主与人民当家作主制度', chapterHint: '第8章', importance: 'high', scopeStatus: 'high_freq', category: 'concept', aliases: ['全过程人民民主', '全链条', '全方位', '全覆盖', '最广泛', '最真实', '最管用', '人民当家作主', '人民代表大会制度', '多党合作', '民族区域自治', '基层群众自治', '协商民主', '统一战线'], summary: '掌握全过程人民民主“三全”“三最”“四相统一”及根本政治制度+三项基本政治制度', textbookRef: '第8章 P165-P170' },
      { code: 'XI-13', name: '全面依法治国与法治中国建设', chapterHint: '第9章', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['全面依法治国', '法治中国', '中国特色社会主义法治体系', '核心要义', '科学立法', '严格执法', '公正司法', '全民守法', '依法治国', '依法执政', '依法行政', '宪法'], summary: '总目标：建设中国特色社会主义法治体系、建设社会主义法治国家；牢记核心要义与建设法治中国时间目标', textbookRef: '第9章 P185-P195' },
      { code: 'XI-14', name: '社会主义文化强国与文化自信', chapterHint: '第10章', importance: 'high', scopeStatus: 'high_freq', category: 'concept', aliases: ['文化强国', '文化自信', '三大来源', '中华优秀传统文化', '革命文化', '社会主义先进文化', '意识形态', '社会主义核心价值观', '双创', '创造性转化', '创新性发展'], summary: '文化自信三大来源、现实基础、社会主义核心价值观24字内涵、“双创”方针', textbookRef: '第10章 P202-P219' },
      { code: 'XI-15', name: '民生建设与社会治理体系', chapterHint: '第11章', importance: 'medium', scopeStatus: 'high_freq', category: 'concept', aliases: ['民生', '民生和发展', '获得感幸福感安全感', '社会治理', '共建共治共享', '三共', '自治法治德治', '脱贫攻坚', '社会保障'], summary: '增进民生福祉是发展的根本目的；理解民生与发展的辩证关系，完善共建共治共享的社会治理制度', textbookRef: '第11章 P228-P237' },
      { code: 'XI-16', name: '社会主义生态文明与绿水青山就是金山银山', chapterHint: '第12章', importance: 'high', scopeStatus: 'high_freq', category: 'concept', aliases: ['生态文明', '绿水青山就是金山银山', '两山论', '人与自然和谐共生', '山水林田湖草沙', '生命共同体', '美丽中国', '碳达峰', '碳中和', '双碳'], summary: '理解“绿水青山就是金山银山”的深刻内涵（经济发展与生态保护的辩证统一）与美丽中国建设路径', textbookRef: '第12章 P244' },
      { code: 'XI-17', name: '总体国家安全观、国防军队、一国两制、人类命运共同体与全面从严治党【仅客观题】', chapterHint: '第13-17章', importance: 'medium', scopeStatus: 'objective_only', allowedTypes: ['single_choice', 'multiple_choice', 'true_false'], category: 'concept', aliases: ['总体国家安全观', '人民安全', '政治安全', '强军目标', '听党指挥', '能打胜仗', '作风优良', '一国两制', '人类命运共同体', '全球发展倡议', '全球安全倡议', '全球文明倡议', '三大倡议', '全面从严治党', '自我革命', '跳出历史周期率'], summary: '【13-17章不出大题，仅考客观题】掌握总体国家安全观宗旨/根本/基础、强军目标、人类命运共同体内涵与三大全球倡议、自我革命是跳出历史周期率第二个答案', textbookRef: '第13-17章 P262-P362' },
    ],
  },

  optimization: {
    key: 'optimization',
    displayName: '最优化理论与方法',
    defaultExamDate: '2027-01-04',
    scopeSummary: '紧扣26页复习课件与Lecture 01～08五大核心模块：01凸性与最优性、02梯度下降与光滑性、03约束与复合优化(投影/近端/Frank-Wolfe)、04随机梯度(无偏/小批量方差)、05二阶方法与预条件(牛顿/拟牛顿/变量替换)及Muon/动量/Adam概念；非凸优化与Adam收敛证明不考',
    recommendedBlueprint: {
      durationMinutes: 120,
      sections: [
        { type: 'short_answer', label: '简答题', count: 5, scorePerQuestion: 6, notes: '概念辨析、一阶/二阶判据、最优性条件、算法流程、假设检验与反例（每题6分，共30分）' },
        { type: 'calculation', label: '计算题', count: 5, scorePerQuestion: 10, notes: '梯度下降步长与迭代、投影轨迹、次微分、Frank-Wolfe L1球LMO、牛顿/拟牛顿、预条件矩阵（每题10分，共50分）' },
        { type: 'proof', label: '证明题', count: 2, scorePerQuestion: 10, notes: '局部极小即全局极小、Jensen不等式、凸性/凸集定义证明、充分下降引理、欧氏投影钝角不等式、小批量方差上界、二次型牛顿一步收敛（每题10分，共20分）' },
      ],
      difficultyDistribution: { easy: 25, medium: 50, hard: 25 },
      extraInstructions: '严格紧扣《最优化复习课件（26页）》、老师逐页讲解稿、第1/2次作业与Lecture 01-08重点；所有数学公式使用标准 LaTeX，推导与证明必须交代前提条件（凸性/光滑性/对称正定/独立同分布等），不考非凸优化收敛证明与Adam收敛证明。',
    },
    defaultScopeRules: [
      { targetType: 'chapter', targetLabel: 'Lecture 00 线性代数基础（工具预备）', matchPattern: 'lecture\\s*00|linear algebra|线性代数', scopeStatus: 'know_only', sourcePriority: 2, sourceLabel: '老师提供的重点资料', notes: '内积、范数、对称矩阵特征值、半正定/正定判定作为后续推导工具，不单独命题' },
      { targetType: 'chapter', targetLabel: 'Lecture 01 导论与凸性（模块01）', matchPattern: 'lecture\\s*01|\\bconvex|凸性|凸函数|最优性', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '必考核心：凸集/凸函数定义、Jensen不等式、一阶/二阶判据、局部极小即全局极小、无约束与约束一阶最优性条件、作业1全部3题' },
      { targetType: 'chapter', targetLabel: '教材 Ch6 非凸函数（不考）', matchPattern: 'nonconvex|非凸函数', scopeStatus: 'excluded', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '老师课堂复习明确说明非凸优化部分不作考试要求，默认排除在组卷与刷题之外' },
      { targetType: 'chapter', targetLabel: 'Lecture 02 梯度下降与光滑性（模块02）', matchPattern: 'lecture\\s*02|gradient descent|梯度下降', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '必考核心：GD迭代计算、正定二次型稳定步长 0<γ<2/λ_max、L-光滑二次上界与梯度Lipschitz等价、充分下降引理与平均误差/梯度范数上界、作业2第1题' },
      { targetType: 'chapter', targetLabel: 'Lecture 03 投影梯度下降（模块03上）', matchPattern: 'lecture\\s*03|projected|投影梯度', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '必考核心：欧氏投影优化定义、钝角不等式与强投影平方不等式证明、区间投影迭代轨迹与不可达判断、作业2第2题' },
      { targetType: 'chapter', targetLabel: 'Lecture 04 近端梯度与次梯度（模块03中）', matchPattern: 'lecture\\s*04|proximal|subgradient|近端|次梯度', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '必考核心：复合优化f=g+h与近端算子定义、h=0与示性函数特例退化、次梯度与次微分定义、|x|次微分计算与0∈∂f(x*)最优性' },
      { targetType: 'chapter', targetLabel: 'Lecture 05 随机梯度下降（模块04，非凸不考）', matchPattern: 'lecture\\s*05|stochastic|随机梯度|sgd', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '重点掌握均匀抽样无偏性、小批量i.i.d.均方误差上界B²/m；老师明确非凸优化部分不作考试要求' },
      { targetType: 'chapter', targetLabel: 'Lecture 06 牛顿法与拟牛顿法（模块05）', matchPattern: 'lecture\\s*06|newton|牛顿', scopeStatus: 'must_exam', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '必考核心：二阶泰勒局部模型、牛顿方向Hd=-g、二次函数一步到达驻点及反例、一维牛顿法x³\/3-x与AM-GM收敛分析(作业2第3题)、拟牛顿割线条件Hs=y与By=s' },
      { targetType: 'chapter', targetLabel: 'Lecture 07 Frank-Wolfe与Muon算法（模块03下）', matchPattern: 'lecture\\s*07|frank-wolfe|muon', scopeStatus: 'high_freq', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '掌握FW两步迭代(LMO+凸组合保可行)、L1单位球LMO求解、对偶间隔停机准则、Muon动量+SVD/Newton-Schulz正交化流程' },
      { targetType: 'chapter', targetLabel: 'Lecture 08 零阶优化、预条件与自适应方法', matchPattern: 'lecture\\s*08|gradient-free|adaptive|预条件|自适应', scopeStatus: 'high_freq', sourcePriority: 1, sourceLabel: '老师最新明确考纲', notes: '重点：变量替换x=Ry推导预条件矩阵P=RRᵀ、零阶单点估计无偏性、Polyak vs Nesterov动量差异、Adam原理与优缺点（Adam收敛证明不考）' },
    ],
    canonicalKPs: [
      { code: 'OPT-01', name: '凸集与凸函数定义及典型证明（一范数与二次型）', chapterHint: 'Lecture 01 / 模块01', importance: 'high', scopeStatus: 'must_exam', category: 'proof', aliases: ['凸集', '凸函数', '下水平集', '一范数', '二次型', '半正定', '正定', '作业1'], summary: '掌握凸集、凸函数定义，能用定义直接证明 ||x||_1 凸性及二次不等式解集（含超平面交集 A+λggᵀ⪰0）的凸性', formulas: '$$f(tx+(1-t)y) \\le t f(x)+(1-t)f(y),\\ \\forall t\\in[0,1]$$', textbookRef: 'Lecture 01 / 复习PPT P6 / 作业1(2,3)' },
      { code: 'OPT-02', name: '凸函数的局部极小即全局极小（反证法）', chapterHint: 'Lecture 01 / 模块01', importance: 'high', scopeStatus: 'must_exam', category: 'proof', aliases: ['局部极小', '全局极小', '反证法', '邻域'], summary: '明确局部极小与全局极小的 ε-球定义，熟练用连线 z=(1-t)x*+ty 构造反证法证明', formulas: '$$f((1-t)x^*+ty) \\le (1-t)f(x^*)+tf(y) < f(x^*)$$', textbookRef: 'Lecture 01 / 复习PPT P2' },
      { code: 'OPT-03', name: '凸函数的一阶与二阶判定条件', chapterHint: 'Lecture 01 / 模块01', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['一阶判据', '二阶判据', '切平面', '全局下界', 'Hessian', '黑森矩阵', '半正定'], summary: '开凸集上二阶连续可微函数：一阶等价于切平面为全局下界，二阶等价于每点 Hessian 半正定', formulas: '$$f(y)\\ge f(x)+\\nabla f(x)^\\top(y-x),\\quad \\nabla^2 f(x)\\succeq 0$$', textbookRef: 'Lecture 01 / 复习PPT P3' },
      { code: 'OPT-04', name: '无约束与凸集约束一阶最优性条件', chapterHint: 'Lecture 01 / 模块01', importance: 'high', scopeStatus: 'must_exam', category: 'concept', aliases: ['最优性条件', '一阶最优性', '可行位移', '边界最优点', '驻点', '下降方向'], summary: '无约束可微凸函数 ∇f(x*)=0；约束于非空凸集 X 时 ∇f(x*)ᵀ(x-x*)≥0 (∀x∈X)，几何意义为梯度与可行位移夹角≤90°', formulas: '$$\\nabla f(x^*)^\\top(x-x^*)\\ge 0,\\ \\forall x\\in\\mathcal{X}$$', textbookRef: 'Lecture 01 / 复习PPT P4' },
      { code: 'OPT-05', name: 'Jensen 不等式及其数学归纳法证明', chapterHint: 'Lecture 01 / 模块01', importance: 'high', scopeStatus: 'must_exam', category: 'proof', aliases: ['Jensen', '琴生不等式', '归纳法', '凸组合'], summary: '推广两点凸性到 m 点凸组合，归纳法合并前 m-1 项时须显式讨论 s=1-α=0 的边界情形', formulas: '$$f\\!\\left(\\sum_{i=1}^m \\lambda_i x_i\\right) \\le \\sum_{i=1}^m \\lambda_i f(x_i),\\ \\lambda_i\\ge 0,\\ \\sum\\lambda_i=1$$', textbookRef: 'Lecture 01 / 复习PPT P5 / 作业1(1)' },
      { code: 'OPT-06', name: '次梯度、次微分与不可微最优性条件', chapterHint: 'Lecture 04 / 模块01', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['次梯度', '次微分', '不可微', '绝对值', '仿射下界', 'subgradient'], summary: 'g∈∂f(x) 当且仅当 f(y)≥f(x)+gᵀ(y-x)；会求 |x| 与 ||x||_1 的次微分；全局极小充要条件 0∈∂f(x*)', formulas: '$$f(y)\\ge f(x)+g^\\top(y-x)\\ (\\forall y),\\quad 0\\in\\partial f(x^*)$$', textbookRef: 'Lecture 04 / 复习PPT P7' },
      { code: 'OPT-07', name: 'L-光滑性、二次上界与梯度 Lipschitz 连续', chapterHint: 'Lecture 02 / 模块02', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['光滑性', 'L-光滑', '二次上界', 'Lipschitz', '利普希茨'], summary: '理解光滑性给出全局二次上界（抛物线压在上方），在 ℝ^d 可微凸函数上与 ||∇f(y)-∇f(x)||≤L||y-x|| 等价', formulas: '$$f(y)\\le f(x)+\\nabla f(x)^\\top(y-x)+\\frac{L}{2}\\|y-x\\|^2$$', textbookRef: 'Lecture 02 / 复习PPT P8' },
      { code: 'OPT-08', name: '梯度下降迭代计算与正定二次型步长稳定域', chapterHint: 'Lecture 02 / 模块02', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['梯度下降', '固定步长', '最大特征值', '压缩映射', '发散', '步长范围', '作业2'], summary: '对 f(x)=½xᵀQx (Q≻0)，特征方向放大因子为 1-γλ_i，全初值收敛充要条件 0<γ<2/λ_max；边界 γ=2/λ_max 振荡，γ>2/λ_max 发散', formulas: '$$x_{k+1}=(I-\\gamma Q)x_k,\\quad 0<\\gamma<\\frac{2}{\\lambda_{\\max}}$$', textbookRef: 'Lecture 02 / 复习PPT P9-10 / 作业2(1)' },
      { code: 'OPT-09', name: '充分下降引理与梯度下降收敛界分析', chapterHint: 'Lecture 02 / 模块02', importance: 'high', scopeStatus: 'must_exam', category: 'proof', aliases: ['充分下降', '收敛界', '望远镜求和', '平均误差', '光滑收敛'], summary: '充分下降不要求凸性，仅需 L-光滑取 γ=1/L 得每步至少下降 ||∇f||²/(2L)；求和消项得前 T 步最小梯度范数平方界 O(1/T)', formulas: '$$f(x_{k+1})\\le f(x_k)-\\frac{1}{2L}\\|\\nabla f(x_k)\\|^2,\\quad \\sum_{k=0}^{T-1}\\|\\nabla f(x_k)\\|^2\\le 2L(f(x_0)-f(x^*))$$', textbookRef: 'Lecture 02 / 复习PPT P11' },
      { code: 'OPT-10', name: '欧氏投影、钝角不等式与区间投影轨迹', chapterHint: 'Lecture 03 / 模块03', importance: 'high', scopeStatus: 'must_exam', category: 'proof', aliases: ['欧氏投影', '钝角不等式', '投影梯度下降', '区间投影', '不可达', '作业2'], summary: '掌握投影优化定义、由约束一阶最优性证 (x-p)ᵀ(y-p)≤0 与平方不等式 ||x-p||²+||y-p||²≤||x-y||²，会分析 [1,3] 上投影轨迹可行性', formulas: '$$(x-p)^\\top(y-p)\\le 0,\\quad \\|x-p\\|^2+\\|y-p\\|^2\\le\\|x-y\\|^2$$', textbookRef: 'Lecture 03 / 复习PPT P12,14-15 / 作业2(2)' },
      { code: 'OPT-11', name: '复合优化与近端梯度下降（近端算子）', chapterHint: 'Lecture 04 / 模块03', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['近端映射', '近端算子', '近端梯度下降', '复合优化', '示性函数', 'prox'], summary: '求解 min g(x)+h(x)，先对光滑项做梯度步再做 prox_{γh}；掌握 h≡0 退化为 GD、h=I_X 退化为投影 GD', formulas: '$$\\operatorname{prox}_{\\gamma h}(z)=\\arg\\min_u\\left\\{h(u)+\\frac{1}{2\\gamma}\\|u-z\\|^2\\right\\}$$', textbookRef: 'Lecture 04 / 复习PPT P13' },
      { code: 'OPT-12', name: 'Frank-Wolfe 算法、L1 球 LMO 与对偶间隔', chapterHint: 'Lecture 07 / 模块03', importance: 'high', scopeStatus: 'high_freq', category: 'formula', aliases: ['Frank-Wolfe', '条件梯度', 'LMO', '线性最小化', '一范数单位球', '对偶间隔', 'duality gap'], summary: '每步解线性子问题 s∈argmin gᵀu 再做凸组合 x+=(1-γ)x+γs 省去投影；必会 L1 球上 s*=-sign(g_j)e_j 与对偶间隔停机准则', formulas: '$$s_k\\in\\arg\\min_{u\\in\\mathcal{X}}\\nabla f(x_k)^\\top u,\\quad x_{k+1}=(1-\\gamma_k)x_k+\\gamma_k s_k$$', textbookRef: 'Lecture 07 / 复习PPT P16-17' },
      { code: 'OPT-13', name: 'SGD 均匀抽样无偏性与小批量方差缩减', chapterHint: 'Lecture 05 / 模块04', importance: 'high', scopeStatus: 'must_exam', category: 'proof', aliases: ['随机梯度', 'SGD', '无偏估计', '小批量', 'mini-batch', '均方误差', '方差', '独立同分布'], summary: '掌握 E[g|x]=∇f(x) 证明（单步未必下降），掌握 i.i.d. 小批量平均展开交叉项为零并利用二阶矩证 E||G-μ||²≤B²/m', formulas: '$$\\mathbb{E}[\\nabla f_i(x)\\mid x]=\\nabla f(x),\\quad \\mathbb{E}\\|G-\\mu\\|^2 = \\frac{\\mathbb{E}\\|g_1\\|^2-\\|\\mu\\|^2}{m}\\le\\frac{B^2}{m}$$', textbookRef: 'Lecture 05 / 复习PPT P18-19' },
      { code: 'OPT-14', name: '牛顿法局部二次模型与二次函数一步到达驻点', chapterHint: 'Lecture 06 / 模块05', importance: 'high', scopeStatus: 'must_exam', category: 'proof', aliases: ['牛顿法', '牛顿方向', '局部二次模型', '一步收敛', '驻点', 'Hessian'], summary: '二阶泰勒模型极小化得 Hd=-g；对可逆对称二次型任意初值一步到达唯一驻点 M⁻¹q（正定为极小，负定如 -x² 为极大）', formulas: '$$\\nabla^2 f(x_k) d_k = -\\nabla f(x_k),\\quad x_{k+1}=x_k-[\\nabla^2 f(x_k)]^{-1}\\nabla f(x_k)$$', textbookRef: 'Lecture 06 / 复习PPT P20-21' },
      { code: 'OPT-15', name: '一维牛顿迭代极限分析（三次函数与开平方）', chapterHint: 'Lecture 06 / 模块05', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['一维牛顿', '三次函数', 'AM-GM', '算术几何平均', '收敛域', '作业2'], summary: '掌握 x³/3-rx 对应牛顿迭代 x+=(x+r/x)/2 的保号性、AM-GM 证 |x_1|≥√r 后单调递减收敛及至多一次落入 (-√r,√r)', formulas: '$$x_{k+1}=\\frac{1}{2}\\left(x_k+\\frac{r}{x_k}\\right),\\quad |x_{k+1}|\\ge\\sqrt{r}$$', textbookRef: 'Lecture 06 / 复习PPT P22 / 作业2(3)' },
      { code: 'OPT-16', name: '拟牛顿法与割线条件', chapterHint: 'Lecture 06 / 模块05', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['拟牛顿法', '割线条件', 'BFGS', '差分', '逆Hessian'], summary: '用梯度差 y=∇f(x_k)-∇f(x_{k-1}) 与位移 s=x_k-x_{k-1} 近似曲率：近似 Hessian 为 Hs=y, Hd=-g；近似逆 Hessian 为 By=s, d=-Bg', formulas: '$$H_k s_k = y_k\\ (\\text{或 } B_k y_k = s_k),\\quad s_k=x_k-x_{k-1},\\ y_k=\\nabla f(x_k)-\\nabla f(x_{k-1})$$', textbookRef: 'Lecture 06 / 复习PPT P23' },
      { code: 'OPT-17', name: '变量替换与预条件梯度下降', chapterHint: 'Lecture 08 / 模块05', importance: 'high', scopeStatus: 'must_exam', category: 'formula', aliases: ['变量替换', '预条件', '预条件矩阵', '条件数', '椭圆等高线'], summary: '令 x=Ry, g(y)=f(Ry)，在 y 空间做 GD 经链式法则与左乘 R 得 x+=x-η(RRᵀ)∇f(x)，预条件矩阵 P=RRᵀ 改善病态椭圆等高线', formulas: '$$\\nabla g(y)=R^\\top\\nabla f(Ry),\\quad x_{k+1}=x_k-\\eta P\\nabla f(x_k),\\ P=RR^\\top$$', textbookRef: 'Lecture 08 / 复习PPT P24' },
      { code: 'OPT-18', name: '动量法、Adam、Muon 与零阶优化核心概念', chapterHint: 'Lecture 07-08', importance: 'medium', scopeStatus: 'high_freq', category: 'concept', aliases: ['动量', 'Polyak', 'Nesterov', 'NAG', 'Adam', 'Muon', '零阶优化', '梯度裁剪', 'SignSGD'], summary: '掌握 Polyak vs Nesterov 先外推再求梯度区别、Adam 一/二阶矩与偏差修正及优缺点、Muon 动量+正交化(仅2D权重)、零阶两点前向差分无偏估计', formulas: '$$g_\\alpha(x)=\\frac{f(x+\\alpha u)-f(x)}{\\alpha}u,\\quad M_t\\approx U V^\\top$$', textbookRef: 'Lecture 07-08 / 老师课堂复习语音稿' },
    ],
  },
};
