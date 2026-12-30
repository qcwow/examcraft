<div align="center">

<h1>🚀 期末突击舱 · ExamCraft Studio</h1>

<p><strong>面向多名大学生共同使用的多账号智能期末复习系统</strong></p>

<p>
  <a href="https://github.com/qcwow/examcraft/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/qcwow/examcraft/ci.yml?branch=main&label=build&style=flat" alt="Build Status" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/qcwow/examcraft?style=flat&color=blue" alt="License" /></a>
  <a href="https://github.com/qcwow/examcraft/stargazers"><img src="https://img.shields.io/github/stars/qcwow/examcraft?style=flat&color=brightgreen" alt="GitHub Stars" /></a>
  <a href="https://github.com/qcwow/examcraft/commits/main"><img src="https://img.shields.io/github/last-commit/qcwow/examcraft?style=flat&color=blue" alt="Last Commit" /></a>
  <img src="https://img.shields.io/badge/tests-87%20passed-brightgreen?style=flat" alt="Tests" />
  <img src="https://img.shields.io/badge/docker-ready-2496ED?style=flat&logo=docker&logoColor=white" alt="Docker Ready" />
</p>

<p>
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat&logo=react&logoColor=black" alt="React 19" />
  <img src="https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat&logo=typescript&logoColor=white" alt="TypeScript 5.8" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat&logo=node.js&logoColor=white" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?style=flat&logo=sqlite&logoColor=white" alt="SQLite" />
  <img src="https://img.shields.io/badge/AI-DeepSeek%20%7C%20Gemini-blueviolet?style=flat" alt="DeepSeek and Gemini" />
</p>

<p>
  <a href="#界面预览">界面预览</a> ·
  <a href="#核心架构与数据模型">核心架构</a> ·
  <a href="#核心功能">核心功能</a> ·
  <a href="#本地开发与运行">本地开发</a> ·
  <a href="#生产部署docker">Docker 部署</a> ·
  <a href="#ai-接口与多币种配置">AI 配置</a>
</p>

<br />

<p>
  <img src="./docs/screenshots/dashboard.png" alt="ExamCraft 复习总览与今日提分作战图" width="88%" />
</p>

</div>

---

ExamCraft 采用「**公共复习资源共享、个人学习数据严格隔离**」模式，基于 React 19 + TypeScript + Vite + Express 5 + Node 内置 SQLite (`node:sqlite`) 构建，采用模块化单体（Modular Monolith）架构，支持本地运行与 Docker 容器化部署。

## 界面预览

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/screenshots/dashboard.png" alt="复习总览与今日提分作战图" width="100%" /><br />
      <strong>复习总览与每日计划</strong><br />
      <sub>个人独立进度、考试倒计时、今日可执行任务与续学入口</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/screenshots/ai-teacher.png" alt="双模型全局 AI 老师浮窗" width="100%" /><br />
      <strong>双模型全局 AI 老师</strong><br />
      <sub>支持 DeepSeek / Gemini 切换、页面上下文感知与历史会话恢复</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/screenshots/drill.png" alt="专项题型刷题与公式渲染" width="100%" /><br />
      <strong>专项题型刷题与统一阅卷</strong><br />
      <sub>LaTeX 数学公式渲染、轮次隔离持久化、个人笔记与变式题生成</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/screenshots/mock-exam.png" alt="全真限时模拟考试" width="100%" /><br />
      <strong>全真限时模拟考试</strong><br />
      <sub>服务端持久化倒计时、防抖自动保存、三方草稿合并与共享卷审核</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./docs/screenshots/knowledge-map.png" alt="考点图谱与多维掌握度" width="100%" /><br />
      <strong>考点地图与掌握度体检</strong><br />
      <sub>覆盖率 / 正确率 / 掌握度多维追踪、必考范围与直达刷题</sub>
    </td>
    <td width="50%" align="center">
      <img src="./docs/screenshots/ai-usage.png" alt="多币种 AI 用量与费用中心" width="100%" /><br />
      <strong>多币种 AI 用量与配额中心</strong><br />
      <sub>DeepSeek (CNY) 与 Gemini (USD) 独立分币种计费、额度与趋势图</sub>
    </td>
  </tr>
</table>

## 核心架构与数据模型

- **共享公共资源（超管统一维护与审核）**：多校课程库、教材讲义（PDF/PPTX/DOCX/MD/TXT，支持 OCR 扫描解析）、章节结构、老师划定重点与考试范围规则、公共题库、标准答案/解析、公共知识点图谱、考试蓝图与经审核发布的共享模拟试卷模板。
- **个人学习数据（按账号严格隔离）**：个人课架与自定义考试日期/目标分数、个人答题记录与历史答案、刷题轮次与批量草稿、刷题数/正确率/连续学习天数（统一按 `Asia/Shanghai` 北京时间口径）、错题本与间隔复测状态、知识点掌握度、模拟试卷与持久化计时/三方合并草稿、每日计划、背诵卡片、私人题库与私人课程、章节/单题/全局 AI 老师对话、个人多币种 AI 用量与配额。
- **两级角色权限体系**：
  - `admin`（超级管理员）：负责全站用户、学校/公共课程、公共教材/题库/考纲、共享资源审核、AI 模型与多币种配额及安全审计管理；支持 TOTP 双因素认证、15 分钟闲置重认证、多设备会话管理；其个人复习界面同样只展示本人学习数据。
  - `student`（普通学生）：可加入有权访问的公共课程并设置个人考试日期与目标分数，拥有完全独立的个人学习数据与私有课程/题库；私人题目仅在学生明确授权且经超管审核通过后才生成不含任何个人数据的公共副本。

## 核心功能

1. **复习总览与每日计划（`Asia/Shanghai` 北京时间统一口径）**：
   - 自动汇总各科个人考试倒计时（个人考试日期优先、课程日期兜底）、个人累计/今日刷题数、总正确率（未作答时显示「暂无数据」）、连续学习天数、未攻克错题与每日待办任务，支持一键直达对应章节、错题或专项刷题。
2. **多校课程库、资料中心与考试蓝图**：
   - 支持按学校浏览公共课程并加入个人课架，移除后重新加入仍完整保留个人考试日期与历史学习进度。
   - 支持拖拽上传 PDF / PPTX / DOCX / Markdown / TXT 或粘贴文本；自动拆章并支持 PDF OCR 与真题入库。
   - 可视化配置考试蓝图（题型、题量、单题分值、限时时长）与考试范围规则（必考/高频/普通/不考）。
3. **课本精讲与双模型全局 AI 老师**：
   - 按章节流式生成带 LaTeX 数学公式、代码高亮与 Mermaid 知识脉络图的精讲讲义。
   - 接入 DeepSeek 与 Gemini 双模型，支持全局 AI 老师页面上下文锁定、流式中断恢复、可控工具调用与权限严格继承。
4. **专项题型刷题与统一阅卷**：
   - 支持单选、多选、判断、填空、简答、计算/推导、代码阅读、代码补全、编程、建模及**材料分析分问作答**。
   - 轮次严格隔离与防截断分批自动保存；严格区分真实零分与 AI 异常/图片无法识别（异常自动进入 `pending_grade` 待批改，不污染正确率与错题本）；支持动态满分人工自评与幂等重批。
5. **整套期末模拟考试与共享试卷模板**：
   - 支持限时模考 / 自由练习模式，持久化服务端剩余时间与暂停/恢复，防抖自动保存与多设备三方冲突合并，幂等交卷、服务重启后阅卷恢复与底层 `AbortController` 超时取消。
   - 发布共享模拟卷前自动执行可见性预检，保护私人题目不未经授权进入公共题库，支持同题型公共题替换或显式授权提交超管审核。
6. **错题攻坚、知识图谱与间隔背诵**：
   - 错题本记录错误分类、教材出处与间隔复测计划，连续间隔通过自动毕业、再次答错自动重新激活。
   - 多维度知识点掌握度防刷单题虚高（单题覆盖率封顶），并与错题本、专项训练、首页统一统计口径。

## 本地开发与运行

环境要求：**Node.js >= 24**（使用内置 `node:sqlite`）。

```bash
# 安装依赖
npm install

# 开发模式（前端 Vite 5173 热更新 + 后端 Express 3001）
npm run dev

# 生产构建与启动（单端口 3001，前后端合一）
npm run build
npm start
```

常用工程与运维脚本：

```bash
# 类型检查
npm run typecheck

# 运行隔离临时库自动化回归测试（87 项，不触碰 data/review.db，不调用真实付费 AI）
npm test

# 数据库备份 / 幂等迁移 / 完整性检查
npm run db:backup
npm run db:migrate
npm run db:check
```

## 生产部署（Docker）

生产环境通过 `Dockerfile` + `docker-compose.yml`（或 `deploy-stardew.sh`）以 `node:24-alpine` 容器运行，监听端口 `3001`，数据目录挂载为 `./data:/app/data`；反向代理 HTTPS 示例配置见 `deploy/` 目录：

```bash
# 本地构建前后端产物
npm run build

# 启动/更新 Docker 服务（需提前配置 ADMIN_PASSWORD 等环境变量）
docker compose up -d --build
```

> 建议在生产部署或升级数据库前先执行 `npm run db:backup`（迁移程序也会在变更前自动在 `data/backups/` 生成一致性 SQLite 备份）。

## AI 接口与多币种配置

超级管理员登录后进入 **「AI 接口配置」**，支持 DeepSeek、Gemini 及任意 OpenAI 兼容接口（内置通义千问 DashScope、硅基流动 SiliconFlow、OpenAI、本地 Ollama 预设）：

- 人民币（CNY）与美元（USD）费用与额度完全分币种独立统计展示，避免跨币种混算。
- API Key 仅在受保护后端使用，管理员界面脱敏展示，普通学生完全不可见。
