# X-Auto-Echo ｜ 个人开发者的 X 创作与复盘助手

用一句大白话记下灵感，保留自己的语气，挑一版满意的发出去。每周用真实数据回答三个问题：哪类帖子更容易火？哪些内容让人愿意收藏或关注？下周值得再试什么？

---

## 1. 当前交付阶段（M0.1 + M0.2）

- **安全基线**：本阶段始终保持 `config/settings.json` 中 `dry_run=true`，禁用真实 X API 发帖、付费自动调用、OAuth 授权与 n8n 激活；配置为 `false`、参数冲突或未知发布参数时直接报错退出。
- **M0.1（沙盒隔离、个人文风与审稿）**：
  - 干跑与模拟时钟（`--simulate-hours`）完全在 `data/sandbox/` 内运行，绝不修改正式 [data/ideas.json](data/ideas.json)。
  - 统一注入 [config/persona.md](config/persona.md) 与本人认可样例 [config/writing_examples.json](config/writing_examples.json)，一次生成「原味 / 吐槽 / 技术」三版候选稿。
  - 独立审稿状态机（`pending_review → approved → recorded` / `needs_revision`），修改获批正文后批准哈希立即失效。
  - 增强风控：先提取外链（HTTP/S、Markdown 链接、`www.`、裸域名，避开 `src/run.js` / `ideas.json` / `127.0.0.1`）再清理格式；去 `#Tag` 同时保留 `C#`；基于 `Intl.Segmenter` 的字素安全截断（不切碎组合 emoji）；历史与在审稿去重；套话提示不强行删梗；文件互斥锁、原子写回、旧模拟历史迁移与崩溃日志恢复。
- **M0.2（离线数据分析、爆款归因与经验反馈）**：
  - RFC 4180 CSV（兼容 BOM、引号、逗号、换行、19 位长数字字符串 ID）与 JSON 导入，行级校验、重复幂等、同键冲突提示、正式登记需 `--confirm`。
  - 严格无未来泄漏的 48h 基准计算（最近 30 条已取得 48h 快照的同账号自然原创帖中位数，最少 10 条且 > 0，爆款门槛 `>= 3x`）、95% Wilson 置信区间排行、去最高帖/异常帖对照、同观点重写配对、缺失关注严格留 `null` 不输出 `0`。
  - 自动生成每周复盘 Markdown（`YYYY-Www.md`）与零 CDN、严格防 XSS 转义的离线单页看板（`dashboard.html`）。
  - 经验候选仅以 `proposed` 生成且必须附真实样本证据，经作者批准后方可注入同分类提示词，支持到期自动失效与随时撤销。

---

## 2. 目录结构

```text
config/
  settings.json                   # 节奏、模式、上限与分析参数
  persona.md                      # 作者口吻与事实红线
  writing_examples.json           # 本人认可的脱敏文风样例
  banned_phrases.json             # 套话检查（仅提示，不强行删梗）
  prompts/{polish_new,deepen_old,review,weekly_analysis}.md
  schemas/{candidates_output,weekly_analysis}.schema.json
src/
  run.js  selector.js  rewriter.js  guardrails.js  publisher.js  store.js
  codex.js                        # 官方 Codex CLI 只读沙盒封装、超时/并发/额度熔断与登录检查
  gemini_reviewer.js              # Gemini 交叉审核 GPT/Codex 三版候选稿
  viral_analyzer.js               # 高流量爆款拆解（支持直接填 X 链接）与自动经验吸收
  x_api.js                        # M1 X API v2 发帖、OAuth 2.0 刷新、403/429 与预算熔断、可选指标采样
  notify.js                       # 候选稿推送提醒（本地摘要 + 可选 Discord / Webhook）
  studio.js                       # 本地 127.0.0.1 随手记（支持拖拽配图）& 三版可视化选稿工作台
  review.js                       # 选稿、编辑、批准、退回、显式文风学习
  analytics.js                    # 导入、快照、无泄漏基准、Wilson 排行、周报与离线看板
  insights.js                     # 经验候选、证据校验、批准、撤销与过期检查
scripts/
  create_shortcuts.ps1            # 一键在 Windows 桌面创建“X-Auto-Echo 随手记”快捷方式
X-Auto-Echo-随手记.cmd            # 双击启动本地放素材 & 选稿工作台
快速记一条.cmd                    # 双击 3 秒终端速记一条大白话观点
data/
  ideas.json                      # 正式观点和真实发布历史（干跑永不改动）
  drafts/                         # 正式候选稿（gitignored）
  sandbox/                        # 沙盒观点、草稿、分析与报表（gitignored）
  analytics/                      # 正式分析库与经验库（gitignored）
  media/                          # 本地原创素材
workflows/x_auto_publisher.json   # n8n 模板（只导入，不激活）
tests/
  verify_m0.js                    # M0 + M0.1 离线自动化测试
  verify_analytics.js             # M0.2 离线分析与经验测试
  fixtures/                       # 合成测试夹具与导入模板
logs/                             # dry_run_preview.md / errors.log（gitignored）
reports/                          # 正式周报与 dashboard.html（gitignored）
```

---

## 3. 常用命令（Windows PowerShell / Node.js 18+）

### 离线验收与沙盒演练（不改正式库）

```powershell
npm test
node src/run.js --dry-run --mock-llm
node src/run.js --dry-run --mock-llm --simulate-hours 50
node src/run.js --dry-run --mock-llm --simulate-hours 170
node src/run.js --review
node src/analytics.js import tests/fixtures/metrics.csv --sandbox
node src/analytics.js report --sandbox --as-of 2026-12-25T12:00:00+08:00
```

### 日常创作、正式导入与经验管理

```powershell
# 录入新观点（支持 --draft 存半成品）
node src/run.js --add "今天俩 AI 又改了同一个文件" --category "踩坑避雷"

# 检查本机官方 Codex CLI 安装与 ChatGPT 订阅登录状态（Windows PowerShell）
node src/codex.js check
# 或
node src/run.js --check-codex

# 按 config/settings.json 的 llm.provider 干跑预览（默认 codex；可选 openai-compatible / mock）
node src/run.js --dry-run
node src/run.js --dry-run --provider codex
node src/run.js --dry-run --provider openai-compatible

# 每周基于真实运营数据调用 Codex 深度归因并提炼待审经验（只读沙盒，不自动生效）
node src/analytics.js report --with-codex

# 编译生成 Windows 原生桌面软件 X-Auto-Echo.exe（零黑框 + 独立窗口 + 系统托盘 + 手机局域网）
npm run build:app

# 双击或命令行启动桌面 + 手机双端自适应前端（支持 PWA 添加到手机主屏幕）
npm run studio       # 仅本机 127.0.0.1:3847
npm run studio:lan   # 同一 Wi-Fi 手机局域网安全访问（自动生成访问口令）
# 重新生成 Windows 桌面快捷方式（随手记 / 手机局域网访问 / 快速记一条）
powershell -ExecutionPolicy Bypass -File scripts\create_shortcuts.ps1

# M1 半自动工作流（先推给你挑选，绝不自动发帖）
node src/run.js --prepare                                # 生成正式三版候选并推送提醒（不发帖）
node src/run.js --review --approve <draft_id>            # 批准你挑中的版本并锁定内容哈希
node src/run.js --publish-approved <draft_id>            # 发布前安全预检（不发帖）
node src/run.js --publish-approved <draft_id> --confirm  # 二次确认后通过 X API v2 发布此条
node src/run.js --check-x                                # 检查 X OAuth 2.0 鉴权、熔断与预算
node src/analytics.js sync-x                             # 按权限可选同步 X 推文指标快照

# 审稿操作（切换候选、修改、批准、退回、显式学习文风）
node src/run.js --review
node src/run.js --review --select <draft_id> banter
node src/run.js --review --edit <draft_id> "手改后的正文"
node src/run.js --review --approve <draft_id>
node src/run.js --review --learn-style <draft_id>

# 旧库模拟记录迁移（先预检，再加 --confirm 备份分离）
node src/run.js --migrate
node src/run.js --migrate --confirm

# 正式数据导入与周报（先预检，再 --confirm 写入）
node src/analytics.js import data/inbox/metrics.csv
node src/analytics.js import data/inbox/metrics.csv --confirm
node src/analytics.js report

# 经验管理（仅已批准、有证据、未过期的经验进入同分类提示词）
node src/insights.js list
node src/insights.js approve <rule_id>
node src/insights.js revoke <rule_id> --reason "后续复盘收藏率下降"
```

---

## 4. 路线图

- **M0.1（已完成）**：沙盒隔离、三版候选、个人文风、审稿与哈希失效、增强风控、互斥锁、迁移与恢复。
- **M0.2（已完成）**：手动数据导入、无泄漏基准、Wilson 区间排行、周报 Markdown、离线单页看板与经验闭环。
- **M1（后续）**：独立授权后接入 X API v2、OAuth 刷新与 n8n，仅发已批准且内容哈希一致的稿件，按权限自动采样并保留手动导入。
- **M2（后续）**：GitHub 提交转草稿、ECHO 桌面随手记、原创录屏/截图与 Discord/QQ 通知。
- **M3（后续）**：跨周期验证、选题建议与个人风格偏好迭代。
