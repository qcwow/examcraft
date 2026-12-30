import { db, uid, nowIso, DEFAULT_BLUEPRINT } from '../db.ts';

export function createDemoCourse(): string {
  const courseId = uid();
  const now = nowIso();
  const examDate = new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString().slice(0, 10);

  db.prepare(`
    INSERT INTO courses (id, name, description, exam_date, exam_blueprint, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    courseId,
    '数据结构与算法（示例课程）',
    '计算机专业核心课示例：内置课本章节、老师划重点、往年真题风格、题型模板与示范题库，可直接体验全部功能。',
    examDate,
    JSON.stringify(DEFAULT_BLUEPRINT),
    now,
    now
  );

  // 1. Textbook material
  const textbookMatId = uid();
  const ch1Content = `# 第一章 绪论与算法复杂度分析

## 1.1 时间复杂度与渐近记号
算法的时间复杂度衡量算法运行时间随输入规模 $n$ 增长的趋势。常用渐近记号包括：
- 上界记号 $O(f(n))$：存在正常数 $c, n_0$，使得当 $n \\ge n_0$ 时，$0 \\le T(n) \\le c \\cdot f(n)$。
- 下界记号 $\\Omega(f(n))$：算法运行的最好/下界阶。
- 紧确界记号 $\\Theta(f(n))$：同时满足上界与下界。

## 1.2 递推式求解与主定理 (Master Theorem)
对于分治递推式 $T(n) = aT(n/b) + f(n)$（其中 $a \\ge 1, b > 1$），设 $c_{crit} = \\log_b a$：
1. 若 $f(n) = O(n^{c_{crit} - \\epsilon})$，则 $T(n) = \\Theta(n^{\\log_b a})$。
2. 若 $f(n) = \\Theta(n^{c_{crit}} \\log^k n)$（$k \\ge 0$），则 $T(n) = \\Theta(n^{\\log_b a} \\log^{k+1} n)$。
3. 若 $f(n) = \\Omega(n^{c_{crit} + \\epsilon})$ 且满足正则条件 $af(n/b) \\le cf(n)$（$c < 1$），则 $T(n) = \\Theta(f(n))$。

典型例子：
- 二分查找：$T(n) = T(n/2) + O(1) \\Rightarrow T(n) = \\Theta(\\log n)$。
- 归并排序：$T(n) = 2T(n/2) + O(n) \\Rightarrow T(n) = \\Theta(n \\log n)$。`;

  const ch2Content = `# 第二章 树与二叉树、平衡树 (AVL) 与堆

## 2.1 二叉树的性质与遍历
- 任意非空二叉树中，度为 0 的叶子结点数 $n_0$ 与度为 2 的结点数 $n_2$ 满足：$n_0 = n_2 + 1$。
- 已知【中序遍历】+【前序遍历】或【中序遍历】+【后序遍历】可以唯一确定一棵二叉树；仅凭前序与后序无法唯一确定。

## 2.2 二叉搜索树 (BST) 与 AVL 平衡旋转
AVL 树要求任意结点的平衡因子 $BF = h(L) - h(R) \\in \\{-1, 0, 1\\}$。
插入导致失衡时分为四种旋转：LL（右单旋）、RR（左单旋）、LR（先左旋后右旋）、RL（先右旋后左旋）。
高度为 $h$ 的 AVL 树最少结点数满足递推关系 $N(h) = N(h-1) + N(h-2) + 1$，因此 $h = O(\\log n)$。

## 2.3 二叉堆与建堆复杂度
最大堆用数组表示时，结点 $i$（从 0 开始）的左孩子为 $2i+1$，右孩子为 $2i+2$，父结点为 $\\lfloor (i-1)/2 \\rfloor$。
Floyd 自底向上建堆的时间复杂度为 $O(n)$（而非 $O(n \\log n)$），单次插入或删除堆顶为 $O(\\log n)$。`;

  const ch3Content = `# 第三章 图论基础：最短路径与最小生成树

## 3.1 图的存储与遍历
- 邻接矩阵空间复杂度 $O(|V|^2)$，适合稠密图；邻接表空间复杂度 $O(|V| + |E|)$，适合稀疏图。
- BFS 使用队列，可求无权图单源最短路径；DFS 使用栈/递归，可用于拓扑排序与求强连通分量。

## 3.2 最短路径算法
1. **Dijkstra 算法**：适用于**非负权图**单源最短路。使用二叉堆优化时时间复杂度为 $O((|V|+|E|)\\log|V|)$。注意：存在负权边时贪心失效！
2. **Bellman-Ford 算法**：支持负权边并可检测负权环，时间复杂度 $O(|V||E|)$。
3. **Floyd-Warshall 算法**：多源最短路径，基于动态规划 $d^{(k)}[i][j] = \\min(d^{(k-1)}[i][j], d^{(k-1)}[i][k] + d^{(k-1)}[k][j])$，时间复杂度 $O(|V|^3)$。

## 3.3 最小生成树 (MST)
- **Prim 算法**：逐点扩张，适合稠密图，堆优化复杂度 $O(|E|\\log|V|)$。
- **Kruskal 算法**：按边权排序 + 并查集判环，适合稀疏图，复杂度 $O(|E|\\log|E|)$。`;

  const fullTextbook = `${ch1Content}\n\n${ch2Content}\n\n${ch3Content}`;

  db.prepare(`
    INSERT INTO materials (id, course_id, title, category, file_name, file_type, raw_text, char_count, chapter_count, created_at)
    VALUES (?, ?, ?, 'textbook', ?, 'md', ?, ?, 3, ?)
  `).run(textbookMatId, courseId, '数据结构核心精要讲义.md', '数据结构核心精要讲义.md', fullTextbook, fullTextbook.length, now);

  const ch1Id = uid();
  const ch2Id = uid();
  const ch3Id = uid();

  const ch1Guide = `## 核心知识脉络

\`\`\`mermaid
graph LR
  A[算法复杂度分析] --> B[渐近记号 O / Ω / Θ]
  A --> C[递推式求解]
  C --> D[主定理 Master Theorem]
  C --> E[递归树展开法]
  A --> F[空间复杂度与递归栈]
\`\`\`

## 逐节深度精讲

### 1. 渐近记号怎么考？
期末考试最爱考的是**阶的比较**与**代码段复杂度计算**：
- 常见增长阶排序：$O(1) < O(\\log n) < O(\\sqrt{n}) < O(n) < O(n\\log n) < O(n^2) < O(2^n) < O(n!)$。
- **高频易错坑**：看到双重循环不要盲目写 $O(n^2)$！如果内层循环变量每次乘以 $2$（例如 \`for (int j = 1; j < n; j *= 2)\`），内层执行 $\\log_2 n$ 次，总复杂度为 $O(n \\log n)$。

### 2. 主定理三板斧 🔥必考
遇到分治递推式 $T(n) = aT(n/b) + f(n)$，立刻算临界指数 $c_{crit} = \\log_b a$，再拿 $f(n)$ 与 $n^{c_{crit}}$ 对比：
- **叶子主导**（$f(n)$ 多项式小于 $n^{\\log_b a}$）：$T(n) = \\Theta(n^{\\log_b a})$。
- **层层均衡**（$f(n) = \\Theta(n^{\\log_b a} \\log^k n)$）：多乘一个 $\\log n$，即 $\\Theta(n^{\\log_b a} \\log^{k+1} n)$。
- **根节点主导**（$f(n)$ 多项式大于 $n^{\\log_b a}$ 且满足正则条件）：$T(n) = \\Theta(f(n))$。

### 典型例题拆解
**例题**：求解递推式 $T(n) = 2T(n/2) + n \\log n$。
- **解析**：$a=2, b=2 \\Rightarrow n^{\\log_2 2} = n^1$。这里 $f(n) = n \\log^1 n = \\Theta(n^1 \\log^1 n)$，属于主定理情况 2（$k=1$）。
- **结论**：$T(n) = \\Theta(n \\log^2 n)$。`;

  db.prepare(`
    INSERT INTO chapters (id, course_id, material_id, idx, title, content, summary, guide_markdown, mastery_score, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(ch1Id, courseId, textbookMatId, 0, '第一章 绪论与算法复杂度分析', ch1Content, '渐近记号 O/Ω/Θ、主定理求解分治递推式与代码复杂度分析', ch1Guide, 65, now);

  db.prepare(`
    INSERT INTO chapters (id, course_id, material_id, idx, title, content, summary, guide_markdown, mastery_score, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(ch2Id, courseId, textbookMatId, 1, '第二章 树与二叉树、平衡树 (AVL) 与堆', ch2Content, '二叉树性质与遍历重构、AVL四种旋转、二叉堆与O(n)建堆证明', '', 35, now);

  db.prepare(`
    INSERT INTO chapters (id, course_id, material_id, idx, title, content, summary, guide_markdown, mastery_score, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(ch3Id, courseId, textbookMatId, 2, '第三章 图论基础：最短路径与最小生成树', ch3Content, '图存储与BFS/DFS、Dijkstra/Bellman-Ford/Floyd最短路、Prim与Kruskal算法', '', 20, now);

  // 2. Key points material
  const kpText = `期末老师划重点清单：
1. 【必考计算】主定理求解递推式（尤其注意 Case 2 带 log^k n 的情况，如 T(n)=2T(n/2)+n log n）。
2. 【必考画图/综合】AVL 树依次插入序列后的 LR/RL 双旋调整过程，以及删除结点后的再平衡。
3. 【高频选择/填空】Floyd 建堆复杂度为 O(n) 而非 O(n log n)；二叉树叶子数 n0 = n2 + 1。
4. 【必考大题】Dijkstra 算法手动执行过程表格（dist 数组与 path 演化），以及为什么不能处理负权边。
5. 【必考算法设计】基于 BFS/DFS 或堆解决 Top-K / 拓扑排序 / 判环问题，并分析时间与空间复杂度。`;

  db.prepare(`
    INSERT INTO materials (id, course_id, title, category, file_name, file_type, raw_text, char_count, chapter_count, created_at)
    VALUES (?, ?, ?, 'key_points', '', 'text', ?, ?, 0, ?)
  `).run(uid(), courseId, '老师期末划重点与高频考点.txt', kpText, kpText.length, now);

  // 3. Past exam material
  const pastExamText = `2025年春季期末真题节选：
一、选择题
1. 对含有 n 个元素的无序数组使用自底向上建堆（Floyd 建堆法），最坏情况时间复杂度为（ ）
A. O(log n)  B. O(n)  C. O(n log n)  D. O(n^2)
二、大题
1. 给定带权有向图 G=(V,E)，请写出从源点 s 出发执行 Dijkstra 算法的每一步 dist 更新表，并说明若将某条边权改为负数为何会导致算法给出错误答案。`;

  db.prepare(`
    INSERT INTO materials (id, course_id, title, category, file_name, file_type, raw_text, char_count, chapter_count, created_at)
    VALUES (?, ?, ?, 'past_exam', '', 'text', ?, ?, 0, ?)
  `).run(uid(), courseId, '2025往年期末真题样卷.txt', pastExamText, pastExamText.length, now);

  // 4. Knowledge points
  const kps = [
    { chId: ch1Id, name: '主定理 (Master Theorem) 求解递推式', importance: 'high', category: 'formula', summary: '判断 f(n) 与 n^(log_b a) 的相对增长阶，区分三种情况。', formulas: '$T(n) = aT(n/b) + f(n)$', mastery: 70, practiced: 3, wrong: 1 },
    { chId: ch2Id, name: 'AVL 树四种旋转 (LL/RR/LR/RL)', importance: 'high', category: 'algorithm', summary: '定位最小不平衡子树，根据插入路径确定单旋或双旋。', formulas: '$|h(L) - h(R)| \\le 1$', mastery: 40, practiced: 2, wrong: 1 },
    { chId: ch2Id, name: 'Floyd 自底向上建堆复杂度 O(n)', importance: 'high', category: 'proof', summary: '高层节点少、底层节点多，求和级数收敛于 O(n)。', formulas: '$\\sum_{h=0}^{\\lfloor \\log n \\rfloor} \\frac{n}{2^{h+1}} O(h) = O(n)$', mastery: 85, practiced: 4, wrong: 0 },
    { chId: ch3Id, name: 'Dijkstra 最短路径算法及非负权前提', importance: 'high', category: 'algorithm', summary: '贪心确定最近未访问节点，负权边会破坏已确定节点的最优性。', formulas: '$O((|V|+|E|)\\log|V|)$', mastery: 30, practiced: 2, wrong: 2 },
    { chId: ch3Id, name: 'Prim 与 Kruskal 最小生成树对比', importance: 'medium', category: 'concept', summary: 'Prim 按点扩张适合稠密图，Kruskal 按边排序+并查集适合稀疏图。', formulas: '$O(|E|\\log|E|)$', mastery: 50, practiced: 1, wrong: 0 },
  ];

  const insertKp = db.prepare(`
    INSERT INTO knowledge_points (id, course_id, chapter_id, name, importance, category, summary, formulas, mastery_level, practiced_count, wrong_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const kp of kps) {
    insertKp.run(uid(), courseId, kp.chId, kp.name, kp.importance, kp.category, kp.summary, kp.formulas, kp.mastery, kp.practiced, kp.wrong, now);
  }

  // 5. Starter Question Bank covering multiple question types
  const starterQuestions = [
    {
      chId: ch1Id,
      type: 'single_choice',
      difficulty: 'medium',
      stem: '已知分治算法的时间复杂度满足递推关系 $T(n) = 2T(n/2) + n\\log n$，则 $T(n)$ 的紧确渐近界为（ ）。',
      options: [
        'A. $\\Theta(n \\log n)$',
        'B. $\\Theta(n \\log^2 n)$',
        'C. $\\Theta(n^2)$',
        'D. $\\Theta(n^2 \\log n)$',
      ],
      answer: 'B',
      rubric: ['选对 B 得满分'],
      explanation: '由主定理，$a=2, b=2 \\Rightarrow n^{\\log_b a} = n^1$。因为 $f(n) = n\\log^1 n = \\Theta(n^{\\log_2 2}\\log^1 n)$，符合扩展主定理情形 2（$k=1$），因此 $T(n) = \\Theta(n \\log^{k+1} n) = \\Theta(n \\log^2 n)$。',
      kps: ['主定理 (Master Theorem) 求解递推式'],
    },
    {
      chId: ch2Id,
      type: 'single_choice',
      difficulty: 'easy',
      stem: '一棵完全二叉树共有 $100$ 个结点，其中度为 $0$ 的叶子结点个数为（ ）。',
      options: ['A. $49$', 'B. $50$', 'C. $51$', 'D. $52$'],
      answer: 'B',
      rubric: ['选对 B 得满分'],
      explanation: '对于 $n$ 个结点的完全二叉树，叶子结点数为 $\\lceil n/2 \\rceil = \\lceil 100/2 \\rceil = 50$。也可通过 $n_0 + n_1 + n_2 = 100$，$n_0 = n_2 + 1$ 及完全二叉树 $n_1 \\in \\{0, 1\\}$ 推得 $2n_0 + n_1 = 101 \\Rightarrow n_1=1, n_0=50$。',
      kps: ['二叉树的性质与遍历'],
    },
    {
      chId: ch3Id,
      type: 'multiple_choice',
      difficulty: 'medium',
      stem: '关于图的最短路径与最小生成树算法，下列说法**正确**的有（ ）。（多选）',
      options: [
        'A. 当图中存在负权边时，Dijkstra 算法可能无法求出正确最短路径',
        'B. Bellman-Ford 算法可以在 $O(|V||E|)$ 时间内检测出源点可达的负权环',
        'C. Kruskal 算法通过并查集维护连通分量，适合稀疏图',
        'D. Floyd-Warshall 算法无法处理带负权边的图',
      ],
      answer: 'ABC',
      rubric: ['全选对得满分，漏选或错选不得分'],
      explanation: 'A、B、C 均正确。D 错误：Floyd-Warshall 算法可以正确处理带负权边的图，只要图中不存在**负权环**即可。',
      kps: ['Dijkstra 最短路径算法及非负权前提', 'Prim 与 Kruskal 最小生成树对比'],
    },
    {
      chId: ch2Id,
      type: 'true_false',
      difficulty: 'easy',
      stem: '对包含 $n$ 个元素的无序数组使用自底向上的 Floyd 建堆算法构造最大堆，最坏情况时间复杂度为 $O(n \\log n)$。',
      options: ['正确', '错误'],
      answer: '错误',
      rubric: ['判断正确得满分'],
      explanation: '错误。自底向上建堆时，绝大多数结点处于树底层，向下调整高度极小，总代价 $\\sum_{h=0}^{\\lfloor\\log n\\rfloor} \\lceil n/2^{h+1}\\rceil O(h) = O(n)$。只有逐个调用插入建堆才是 $O(n\\log n)$。',
      kps: ['Floyd 自底向上建堆复杂度 O(n)'],
    },
    {
      chId: ch2Id,
      type: 'fill_blank',
      difficulty: 'medium',
      stem: '在空 AVL 树中依次插入关键字序列 `10, 30, 20`，首次触发失衡时需要进行的是 ______ 旋转（填 LL / RR / LR / RL），调整后树的根结点关键字为 ______。',
      options: [],
      answer: 'RL；20',
      rubric: ['答对 RL 旋转得一半分数', '答对新根结点为 20 得一半分数'],
      explanation: '插入 10 -> 右子树插 30 -> 30 的左子树插 20，失衡点 10 的右子树左偏，属于 **RL 型**，先对 30 右旋、再对 10 左旋，最终 20 上升成为新的根结点。',
      kps: ['AVL 树四种旋转 (LL/RR/LR/RL)'],
    },
    {
      chId: ch3Id,
      type: 'short_answer',
      difficulty: 'medium',
      stem: '请简述为什么 Dijkstra 算法不能正确处理含**负权边**的图，并举出一个包含 3 个顶点的反例说明。',
      options: [],
      answer: 'Dijkstra 算法依赖贪心不变式：每次从未确定集合中选出当前 dist 最小的顶点 u 时，认定 dist[u] 已是最终最短距离。若存在负权边，后续从其他当前 dist 更大的顶点出发经过负权边可能得到比 dist[u] 更小的路径，从而打破贪心不变式。反例：顶点 A, B, C，边 A->B 权 2，A->C 权 5，C->B 权 -4。Dijkstra 先确定 B(dist=2)，后续即使访问 C(dist=5) 发现 A->C->B 路径长为 1，B 已被锁定而无法更新。',
      rubric: [
        '准确指出 Dijkstra 依赖贪心不变式（已出队/已确定集合顶点距离不再更新）(4分)',
        '解释负权边会导致绕远路再走负边总长更短，破坏单调性 (2分)',
        '给出有效的 3 顶点反例并说明错误结果 (2分)',
      ],
      explanation: '核心在于松弛的单调性：非负权保证了所有后续路径长度都不会小于当前最小 dist[u]。',
      kps: ['Dijkstra 最短路径算法及非负权前提'],
    },
    {
      chId: ch1Id,
      type: 'programming',
      difficulty: 'hard',
      stem: '请设计一个算法，在未排序的整数数组 `nums`（长度为 $n$）中找出第 $k$ 大的元素（$1 \\le k \\le n$）。要求：\n1. 写出核心代码（C++ 或 Python 均可）；\n2. 给出该算法的时间复杂度与空间复杂度分析（期望达到 $O(n \\log k)$ 或平均 $O(n)$）。',
      options: [],
      answer: '可使用大小为 k 的最小堆（时间 $O(n\\log k)$，空间 $O(k)$）或快速选择 Quickselect（平均时间 $O(n)$，最坏 $O(n^2)$，空间 $O(1)$）。\n```python\nimport heapq\ndef findKthLargest(nums: list[int], k: int) -> int:\n    heap = nums[:k]\n    heapq.heapify(heap)\n    for x in nums[k:]:\n        if x > heap[0]:\n            heapq.heapreplace(heap, x)\n    return heap[0]\n```',
      rubric: [
        '算法思路正确（最小堆维护前 k 大或 Quickselect 分治划分）(5分)',
        '代码逻辑完整、无明显边界 bug（如 k=1 或 k=n）(8分)',
        '准确分析时间复杂度与空间复杂度 (5分)',
      ],
      explanation: '最小堆法每次只需和堆顶比较，最多进行 $n-k$ 次 $O(\\log k)$ 的堆调整，总时间 $O(n \\log k)$，非常适合大数据流场景。',
      kps: ['Floyd 自底向上建堆复杂度 O(n)', '主定理 (Master Theorem) 求解递推式'],
    },
  ];

  const insertQ = db.prepare(`
    INSERT INTO questions (id, course_id, chapter_id, source, type, difficulty, stem, options_json, answer, rubric_json, explanation, knowledge_points_json, tags_json, created_at)
    VALUES (?, ?, ?, 'generated', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const q of starterQuestions) {
    insertQ.run(
      uid(),
      courseId,
      q.chId,
      q.type,
      q.difficulty,
      q.stem,
      JSON.stringify(q.options),
      q.answer,
      JSON.stringify(q.rubric),
      q.explanation,
      JSON.stringify(q.kps),
      JSON.stringify(['示例题库', '期末高频']),
      now
    );
  }

  return courseId;
}
