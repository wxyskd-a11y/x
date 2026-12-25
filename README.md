# X-Auto-Echo：X 增长运营基线 & 观点润色与忙时深化自动发帖引擎

一个面向个人开发者的本地半自动 X（Twitter）内容发布与增长引擎。  
作者只需在有空时往本地 `data/ideas.json` 扔几句大白话观点，系统会在活跃时段按固定节奏自动完成：  
**新观点优先润色 → 忙碌断更时自动捞取 48 小时前的老帖深化重写 → 算法与费用风控校验 → 干跑预览或 X API v2 发布 → 原子写回历史存档**。

---

## 1. 账号定位与主页配置（运营基线）

- **核心定位**：分享用 GPT + Gemini 协同手搓 **Project ECHO**（Windows 离线优先 Live2D 桌面陪伴助手）的真实开发进展、多模型分工方法与踩坑避雷实录。
- **在线试玩地址**（仅放主页与推文首楼自评，严禁塞入主帖正文）：`https://project-echo-254.pages.dev`
- **主页推荐配置**：
  - **Bio 参考**：`大一折腾党，用 GPT + Gemini + Claude 手搓实用工具。正在做离线桌面 Live2D 陪伴助手 Project ECHO 📻 分享真实 AI 工作流、多模型分工与防踩坑实录，只发跑通的方案 👇`
  - **Location**：`127.0.0.1` 或 `本地离线运行中 · 暮色电台`
  - **Website**：`https://project-echo-254.pages.dev`
  - **Header**：Project ECHO「暮色电台」宽屏实机截图（配简短项目标题）

---

## 2. X 算法红线与内容准则

1. **交互权重导向（写给人收藏和转发的内容）**：
   - 复制链接分享（`20`）与互关好友回复（`20`）远高于引用（`7`）、普通回复（`5`）和点赞（`0.7`）。
   - 推文必须提供**当场可抄走的清单、步骤或避坑原则**，而非泛泛感慨。
2. **陌生人优先与冷启动窗口**：
   - 陌生人推荐池基础分折损为 75%，禁止“大家好 / 官宣”类寒暄开头，第一句必须直接抛痛点、结论或反差。
   - 小号原创帖的冷启动助推仅在前 **2 小时且曝光 < 200** 时生效，必须在读者活跃时段错峰发布（默认 `9:00 / 12:00 / 15:00 / 18:00 / 21:00`，间隔 3 小时），深夜自动休眠。
3. **48 小时生命周期与老帖复用**：
   - 推文在 For You 推荐流存活约 48 小时；好观点应在冷却满 48 小时后换新角度写细重发，避免浪费优质素材。
4. **绝对风控红线**：
   - **主帖禁外链**：防止外链降权、隐性限流及 X API 带链高额计费；需贴演示链接时人工在首楼自评补充。
   - **禁 `#Tag` 堆砌**：正文保持干净，避免触发营销号限流。
   - **仅用原创素材**：配图/录屏必须为本地原创实机画面。
   - **拒绝互赞群与刷屏回复**：每天先发主帖，再人工认真回复约 10 位同级别开发者，逐步积累互关圈。
   - **定期自检账号标签**：发现陌生人曝光异常时访问 `x.com/i/jf/under_the_hood`。

---

## 3. 系统架构与目录结构

```text
x-auto-echo/
├── README.md
├── .env.example                 # 环境变量模板（LLM 与 X API 密钥）
├── .gitignore                   # 严格忽略 .env、node_modules、logs/、*.tmp
├── package.json                 # Node.js 18+ 配置与 npm test 脚本
├── config/
│   ├── settings.json            # 全局开关（dry_run、字数上限、冷却小时数等）
│   └── prompts/
│       ├── polish_new.md        # 新观点润色 System Prompt
│       └── deepen_old.md        # 老帖深化重写 System Prompt
├── data/
│   ├── ideas.json               # 核心观点库与发布历史（单一数据源）
│   └── media/                   # （M2 预留）本地原创截图/短录屏
├── src/
│   ├── selector.js              # 调度选题模块（新观点优先 / 忙时捞老帖）
│   ├── rewriter.js              # OpenAI 兼容 LLM 封装（支持 --mock-llm）
│   ├── guardrails.js            # 风控闸门（去外链、去标签、加权字数、去重）
│   ├── publisher.js             # 发布执行器（dry_run 预览 / M1 接 X API v2）
│   ├── store.js                 # BOM 兼容读取与原子写回
│   └── run.js                   # 主入口 CLI（供手动测试与 n8n 调用）
├── workflows/
│   └── x_auto_publisher.json    # 可一键导入本地 n8n 的定时工作流文件
├── tests/
│   └── verify_m0.js             # M0 端到端自动化验证脚本
└── logs/
    ├── dry_run_preview.md       # 干跑预览输出（人工审语气）
    └── errors.log               # 熔断与报错日志
```

---

## 4. 快速开始（M0 干跑闭环）

要求：**Node.js 18+**（零第三方依赖，Windows PowerShell 开箱即用）。

### 1. 运行自动化验收测试

```powershell
npm test
```

### 2. 离线干跑预览（免 API Key）

```powershell
node src/run.js --dry-run --mock-llm
```

查看生成的预览文件：`logs/dry_run_preview.md`。

### 3. 模拟 48 小时后忙时捞老帖深化

```powershell
node src/run.js --dry-run --mock-llm --simulate-hours 50
```

### 4. 使用真实 LLM 润色干跑预览（不发真实推文）

复制 `.env.example` 为 `.env` 并填入 `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`，然后运行：

```powershell
node src/run.js --dry-run
```

---

## 5. 分阶段路线（M0 → M3）

- **M0 · 骨架搭建与干跑闭环（当前阶段）**：完整目录、Prompt 模板、`src/` 六大核心模块、n8n 工作流模板与 `tests/verify_m0.js`。
- **M1 · X API v2 真实发帖闭环**：接入 `POST /2/tweets`、OAuth 2.0 Token 刷新与 `429`/`403` 熔断保护。
- **M2 · 通知与原创媒体增强**：接入 Discord / QQ 通知与 `data/media/` 本地截图/录屏上传。
- **M3 · 数据反哺**：结合 `starred` 爆款权重与可选 GitHub Commit 自动生成 `draft` 灵感草稿。
