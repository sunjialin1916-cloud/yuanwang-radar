# 「远望」项目交接与后续计划（给 WorkBuddy）

> 交接时间：2026-12-21 18:12（周一收盘后）。项目位于 `E:\C盘搬家\Downloads\全天市场监控T+0`。
> 本文是给接手者的总览与开工顺序；详细设计在 `docs/plan-v2.md`、`docs/research-subsystem-plan.md`、`docs/execution-checklist.md`。请不要把“计划”当成已完成。

> **2026-12-24 16:20 更新（本文其余部分仍以 12-21 为快照，未逐条重写）**：
> 1. `.git` 已存在，最新提交 `97246ff`；测试已到 **36 项全过**（不是 20 项）。
> 2. `outcome` 已落地并在服务里自动跑：交易日 09:35 回填最近 4 个完整交易日的 `next_open`，当天 15:00 收盘后结算当天。口径与数字见 `docs/OUTCOME_BASELINE_2026-12-24.md`（v2 版，旧数字作废）。
> 3. 审计 WorkBuddy 的 7 个 commit 后修了 8 项缺陷：跨周末 `next_open` 丢失、`next_open` 的 `exit_price`/MFE/MAE 基准错、30m/60m 跨午休时长失真、汇总混规则版本且计入未收盘日、重复/额外 tick 污染序列、12-17 旧 `next_open` 用午后数据、B 级方向混算、今日新信号未自动落库。
> 4. `outcome` 表已重算：8,189 行 / 2,455 信号，仅 12-21~12-24 四个完整日进统计；修复前快照备份在 `runtime/research/research.db.bak-20261224-before-outcome-fix`。
> 5. 本文第 6 节“账本现状”与第 160、200、220 行提到的 `outcome=0`、`outcome 未算` 均为 12-21 历史描述，已过期。

## 0. 一句话交接

**已经有一个每天自动运行的本地市场监控台（Node.js，无第三方依赖），今天的 5 分钟盘中分析、时间锁和研究账本都已实测跑通；但策略仍处于 V2.1 雏形，只有开盘验证这一层，完整 V2、个股联动和研究结论还没做完。** 接手的第一优先级不是再堆指标，而是先读懂已有约束、保住线上可用性，然后按阶段 A→B→C→D→E 小步提交、每步有测试和留痕。

---

## 1. 项目目标

为 A 股交易时段做一个“外围市场 → A 股主题传导”的本地研究系统：

1. **早报（交易日 07:00–09:15）**：用隔夜外盘、盘前盘后、新闻，梳理受益/承压主题与开盘观察清单；只形成预期，不直接给买点。
2. **盘中（A 股交易时段每 5 分钟）**：用外围指数/期货/商品/重点个股 + A 股实时指数/映射板块，判断主题是否被承接；输出 A/B/C 等级、条件式观察清单、异动告警和逐周期变化。
3. **全天候**：60 秒轮询外围行情（周末降频），SSE 推送本地看板；Windows 登录自启。
4. **V2 方向**：隔夜只解释开盘；开盘后承接决定等级；后续下钻到具体 A 股的收入暴露、20/60 日海外联动，并由独立研究子系统验证可行性。

**不接券商、不自动下单；只做研究，不是投资建议。**

---

## 2. 当前运行环境

| 项目 | 现状（2026-12-21 18:12 核对） |
|---|---|
| 工作目录 | `E:\C盘搬家\Downloads\全天市场监控T+0`（未发现 `.git`，建议 WorkBuddy 先初始化版本管理，排除 `runtime/`、`data/`、日志与密钥） |
| 运行时 | Node `v24.22.1`；项目是 ESM、仅用 Node 内置模块（`node:sqlite`、`fetch`、`http` 等），**无需 `npm install`** |
| 看板 | http://127.0.0.1:8787 ，仅绑定本机回环，无登录鉴权 |
| 服务 | `node src/server.mjs`，当前健康 `ok:true`，PID 21688，`paused:false`（PID 随重启变化） |
| 自启 | Windows 登录计划任务 `OTC-Market-Radar`（State=Ready）；`npm run install-task` 重启/重装，`npm run uninstall-task` 移除且保留数据 |
| 日志 | `runtime/server.log`（UTF-8，>5MB 轮转） |
| 测试 | `node --test tests/unit.test.mjs`（或 `npm test`）当前 **20 项全过** |
| 同花顺 | CLI `0.2.9` 已登录（`auth_status.connected:true`，active_method=`api-key`，本机还保留可用 OAuth）；凭据在 `C:\Users\Administrator\.hithink-finance`，**不要读出/提交任何 Key/Token** |

### 最常用命令（PowerShell）

```powershell
Set-Location 'E:\C盘搬家\Downloads\全天市场监控T+0'
npm test                         # 20 项单元/集成规则测试
npm run doctor                   # 日历、板块字典、主题数、服务健康
npm run brief                    # 最新盘中结论摘要
npm run tick -- --force --quiet  # 手工生成一份盘中 tick（会写文件，盘中请谨慎勿与自动任务抢跑）
npm run morning                  # 手工生成/刷新早报（约 30–60 秒；会覆盖 morning-latest）
npm run research:init            # 幂等初始化/补录研究账本
npm run verify:ths               # 用最近真实快照 + 真实同花顺快照做备用链路诊断（不写 tick）
npm run install-task             # 重装登录自启并重启本项目服务（会先停止本项目的 8787 node）
```

常用接口：`GET /api/health`、`/api/state`、`/api/tick/latest`、`/api/morning/latest`、`/api/reports`、`/api/report?name=...`、`/api/stream`（SSE）；`POST /api/tick`、`/api/morning`、`/api/poll`、`/api/control {"paused":true}`。

重启服务最省事：`pwsh -NoProfile -File scripts\install-task.ps1`（约 5–20 秒；它会停止命令行含本项目 `src\server.mjs` 的旧 node 再启动任务）。不要直接杀掉不确认归属的 node。

---

## 3. 已完成的内容（含实测证据）

### 3.1 基础平台与数据采集

- `src/server.mjs`：本地 HTTP + SSE + 轮询 + 盘前/盘中调度；静态看板 `public/`。
- `src/cli.mjs`：`tick / morning / brief / collect / doctor / replay / check-session` 命令行。
- `src/lib/providers.mjs`：外围指数/期货/商品/个股、A 股指数/板块、新闻。
  - 新浪外盘期货 `hf_`（纳指/标普/道指期货、黄金/白银/原油/铜、A50、恒指夜盘），腾讯日/韩/台/港及美股兜底，新浪美股 `gb_`（含盘前/盘后字段），东方财富 push2 指数/板块，新浪 7×24、CNBC、NPR、华尔街见闻新闻。
  - **东财不稳定**：实测经常 `indices_em: fetch failed` / 板块全空；台股若干重点股 `tw fetch failed` 也常见。节目已做多源降级/数据问题展示，不要假设每个源都有数据。
  - 华尔街见闻分页 cursor 夜间会挂起：已限制单页 + 6 秒超时，失败自动跳过。
- 同花顺金融数据 API 已接入为 A 股备用源：`src/ths-map.mjs`（8 个主要指数 + 27 个主题 → 70 个去重 THS 指数代码）+ `fetchThsMarket()`（一次 `index snapshot --thscodes ...` 批量取数）。实测正常时 280–370ms 返回 70/70。
  - 主题验证优先级：东财板块（有涨跌幅/主力净流入/上涨下跌家数/领涨）→ 该主题没有东财数据时用同花顺映射指数（**只有价格/涨跌幅/开高低昨收，无主力资金与成分广度**）。这是当前最重要的数据质量限制之一。
- **同花顺 CLI 定位**：`providers.mjs` 会自动从环境变量 `HITHINK_FINANCE_CLI`/`HITHINK_FINANCE_BIN`、`%USERPROFILE%\.dsh\profiles\*\node_modules\@hithink-tech\hithink-finance-cli\dist\cli\main.js`、`%APPDATA%\npm\...` 查找。当前实际安装在 DSH profile 内；WorkBuddy 同一 Windows 用户下直接运行 `node "<该 main.js>" ... --format json` 也能用（`hithink-finance` 可能不在普通 PATH 里）。

### 3.2 已修复过的严重问题（不要回退）

1. **`shParts()` 缺 `minutes` 导致交易时段调度 NaN 空转**：固定为返回北京时间当日分钟数，调度改由导出的 `tickSchedule(now,cfg,session,lastTickSlot)` 计算；到点 1.2 秒后触发，下一档为下一 5 分钟边界 +1.5 秒；`tickOnce` 失败 30 秒后重试；非有限等待值兜底 59000ms。
2. **会话边界误判**：`runTick` 曾复用 60 秒内旧快照并沿用快照里的旧 `session`，导致 09:30/13:00 首拍被判“非交易时段”。现在 `analyzeTick/analyzeWithData` 均按 `now` 重新 `aSession`；`runTick` 返回带当前 session 的 snapshot。
3. **市场状态错判**：`marketState('US')` 按 `America/New_York` 本地时间（自动夏令时）；JP/KR/TW/HK/EU 依赖 `shParts.minutes`，有单测覆盖。
4. **新闻正文污染**：`classifyNews` 只按标题匹配；每个主主题最多 12 条入选样本；不要把“全文关键词命中”加回来，实盘曾把民企应用场景新闻误归机器人/原油。
5. **静态页 404**：`PUBLIC_DIR` 必须指向项目根的 `public/`（`path.dirname(server.mjs)/..`），不是 `src/public`。
6. **同花顺存储**：CLI 数据库已从 C 盘迁到 `E:\HithinkFinance\data\market.duckdb`（用户配置 `%APPDATA%\hithink-finance\config.json` 中 `dbPath`）；看板目录配置在 `C:\Users\Administrator\hithink-finance\.dsh-workbench\settings.json` 的 `directory` = `E:\HithinkFinance\dashboards`。当前看板为空；本地日线库为空/`uninitialized`（正常，只影响“本地数据”页，不影响实时远端接口）。凭据仍留在 C 盘用户目录，不应移动或提交。

### 3.3 V2 已上线的部分（2026-12-20 深夜至 2026-12-21 09:00）

- **OHLC 补齐**：`fetchBoards` 新增 `f15/f16/f17/f18` → `open/high/low/prevClose/price`；THS 指数也保存 `open_price/high_price/low_price/prev_price`；`compactBoard` 已带这些字段。
- **开盘验证指标**：导出 `summarizeOpening(rows)`；每个主题新增 `gapPct`（今开/昨收−1）、`fromOpenPct`（现价/今开−1）、`reaction`（unknown/insufficient/fade/stall/confirm/weak/flat）、`reactionTag`（高开兑现/高开滞涨/承接走强/低开高走/开盘后走弱/开盘后平盘）、`breadthRatio`、`mainNetPct`、`netTotal`、`aOpenCount`。
- **等级规则**（`config.thresholds.opening`，默认值见 `src/config.mjs`）：
  - 外盘偏多但 A 股实时数据缺失 → `预期偏多`（B 或 C，`aState` 非 live，仅预判，不进操作清单）。
  - A 股有实时数据但缺今开/昨收/现价 → `开盘验证数据不全·仅观察`（C，不出机会）。
  - **高开兑现**：`gapPct ≥ 0.8%` 且 `fromOpenPct ≤ -0.5%` → `高开兑现·回避`（C）。
  - 高开且 `fromOpenPct < 0.2%` → 高开滞涨；当日涨幅≥4%仍按过热“不追高·等回踩”（C）。
  - **A 级（强·承接确认）** 需方向偏多、`strength≥68`、`aPct≥1%` 且 <4%、`fromOpenPct≥0.4%`、且资金/广度不否决（主力净额或净占比为负则否决；广度低于 40% 则否决；THS 源无这些字段时不算否决）。A 级进入 `playbook.do`，可执行观察清单最多 5 个。
  - **B 级（偏强·仅观察等确认）** 是 watchlist：`playbook.watch`，**不进入 `playbook.do`/操作清单，不再写轻仓**。
- **09:30–09:45 时间锁**：`scoreThemes(..., { now })` 传入明确 `now` 时，09:30–09:45 内多头主题仅记录（`开盘观察期·仅记录` C 级），`playbook.openingLock` 为 true，`do/watch` 全空、不给仓位；09:45 起解除。**注意：原计划曾写“10:00 后才允许 A 级”，当前实现是 09:45 解除，WorkBuddy 应与用户确认采用 09:45 还是更严的 10:00。**
- **盘前/盘后时效**：只有 `q.ext.ts` 在 18 小时隔夜窗口内（且不早于当前 5 分钟）才采信美股 `ext`；否则只用常规收盘作上一交易日背景，并输出“盘前/盘后数据已过期”。有效时计算 `extRet`、`giveback`（回吐占常规涨幅比例，例：常规 +7.24%、盘后 −6.91% → 0.95）与 `overnightTotal`（常规+盘后复合，例：−0.17%）。页面卡片会显示 `常规收 +7.24% … 回吐 95% … 隔夜累计 -0.17%`；过期数据不再冒充盘前。
- **早报文案**：开盘观察清单已改成“仅候选/预先观察，不当日买入依据；高开跌破开盘/30分钟低点按兑现处理”。但早报仍用旧的隔夜驱动口径，不产生 A 级。
- **界面**：主题表增加“缺口/自开盘”、动作后的反应标签、卡片显示回吐/隔夜累计；B 级观察单列；图例更新为 V2；顶部图例已删“B 轻仓”。
- **关于 2026-12-18 历史回放**：昨日的单元测试用真实收盘数验证了存储芯片（SOX 大涨但 A 股开 +1.61%、收 −0.75%）判“高开兑现·回避”；用周五同花顺快照做事后结构回放，27 主题全部 THS 验证，18 个被判“高开兑现”，A 级 0、操作 0、观察 0。**这只是一日规则诊断，不是策略有效性的统计证明。**

### 3.4 今日（2026-12-21）自动运行实测

- 自动盘中 tick：09:30–11:25、13:00–14:55 每 5 分钟正常生成（另有 09:02 盘前手工/接口刷新、10:45 有一条相隔 57 秒的重复记录，共 50 条文件记录；重复原因待排查：可能人工刷新/并发触发）。
- **时间锁实测通过**：09:30、09:35、09:40 三个自动 tick 的 `playbook.openingLock=true`、stance=`开盘观察期（09:30–09:45 只记录，不出新机会）`、`do=0`、`watch=0`；09:45 开始解除，才出现 A 级和操作清单。
- 14:55 最新：27 个主题，A=3、B=3、C=21；A 主题为“人形机器人/执行器（强·承接确认）”“新能源车/智能驾驶（强·承接确认）”“军工/商业航天（强·不追高等回踩）”；`do=3`、`watch=1`；stance=`结构性进攻（A级主题分歧低吸）`。反应标签分布：承接走强 16、低开高走 5、开盘后走弱 4、开盘后平盘 2。**全部 27 个主题 `aSource='ths'`（东财板块当日不可用），即资金流与成分广度不参与验证；这类 A 级证据强度应弱于东财完整验证。**
- 这是 V2.1 上线首日，**只是一个交易日的运行观察，不能据此说策略赚钱或有效**；还没有 outcome 标签、基准对比、T+1 可交易性评估。

### 3.5 研究账本（阶段 A，已落第一版）

- 文件：`src/research/ledger.mjs`；初始化脚本 `scripts/research-init.mjs`；数据库 `runtime/research/research.db`（`node:sqlite`，WAL）。
- 已建表：`signal_ledger`、`linkage_observation`、`outcome`、`research_meta`、`evidence_index`。
- `signal_ledger`：每个 tick × 每个主题一行（包括未提示/降级/数据不足，不只记成功样本）。字段含 `signal_id`（`tickId:themeId:theme`）、`decision_at`、`trade_date`、`hhmm`、`theme_id/theme_name`、`phase`（premarket_observation/opening_lock/confirm/flat/weak/insufficient/fade…）、`grade`、`action`、`prompt`（actionable / watch_only / not_prompted）、`direction`、`strength`、`driver_avg`、`gap_pct`、`from_open_pct`、`reaction`、`reaction_tag`、`a_pct`、`a_source`、`features_json`（完整 drivers/boards/gap/breadth/mainNet 等）、`reasons_json`、`missing_fields`、`rule_version`（当前 `v2.1-opening-lock-freshness`）、`config_hash`、`snapshot_at`、`evidence_path`、`evidence_sha256`、`created_at`。重复写同 tick/theme 用 `ON CONFLICT` 更新，不新增一行。
- 证据：`recordTickSignals` 把每个 tick 的原始主题特征/情绪/playbook 写 `runtime/research/evidence/<date>/<tickId>.json`，数据库记相对路径+ SHA-256。`evidence_index` 索引历史 snapshot JSONL、tick JSON、`ths-tech-history.json`。
- 历史回填：35 个 tick → 945 行（12/17 81、12/18 756、12/19 54、12/20 54）；今天实时追加 50 tick × 27 = 1350 行 → **总 `signal_ledger` 2295 行**；今天 evidence 50 个文件；`outcome=0`、`linkage_observation=0`（C/D 尚未算）。
- `runTick(persist:true)` 在保存 tick 后调用 `recordTickSignals(tick)`，失败只写 `tick.researchLedger.error`，不阻断主流程。**注意：`tick.researchLedger` 是在 saveTick 之后才加到内存 tick 上，落盘的 `runtime/data/ticks/*.json` 里没有该字段；账本以 DB/evidence 为准。**
- `npm run research:init` 可重放历史 tick；`signal_ledger` 行数幂等，但 `research_meta` 是追加日志，每次运行会多 35 条记录，这属正常审计日志，不是重复信号。

---

## 4. 关键源码地图

| 路径 | 职责/要点 |
|---|---|
| `src/config.mjs` | 全部可调参数：`pollSeconds=60`、`tickAnalysisMinutes=5`、早报窗口 07:00–09:15、交易时段 09:30–11:30/13:00–15:00、阈值 `thresholds`（含 `opening`）、`indices/commodities/usStocks/asiaStocks/themes`、备注。改这里必须重跑测试并更新 `configHash`（自动哈希源文件）。 |
| `src/server.mjs` | HTTP/SSE/静态文件、`scheduleLoop`（tickSchedule）、`tickOnce/morningOnce/pollOnce`、暂停控制、路由。启动恢复早报幂等状态。 |
| `src/cli.mjs` | 命令行。`doctor` 里 `service` 检查 8787；`brief` 读最新 tick/早报。 |
| `src/lib/time.mjs` | `shParts`（必须含 `minutes`）、`aSession`、`tickSchedule`、`parseQuoteTime`、`prevTradingDay/nextTradingDay`、美股夏令时。 |
| `src/lib/providers.mjs` | 行情/新闻抓取解析、东财 `emJson`（fetch 失败降级系统 curl）、`fetchBoards`、`fetchCnIndices`、THS CLI 调用 `fetchThsMarket`（`HITHINK_FINANCE_CLI` 路径查找）。改字段先看 push2 字段映射。 |
| `src/lib/engine.mjs` | `marketState`、`buildMarketView`、`summarizeOpening`、`scoreThemes`（V2 核心）、`scoreCnSentiment`、`classifyNews`、`diffSignals`、`buildPlaybook`、`diffTick` 的依赖字段。**改规则先写/改 `tests/unit.test.mjs`。** |
| `src/lib/orchestrator.mjs` | `collectSnapshot`（只存外围快照+50ETF）、`runTick`/`analyzeTick`/`analyzeWithData`（获取 A 股数据、THS 回退、合并、算分、保存 tick、写账本）、`runMorning`（早报）、`mergeCnIndices`、`buildThemeBoards`、`buildDataIssues/Notes`、`replaySnapshots`。 |
| `src/lib/reports.mjs` | 盘中/早报 Markdown 渲染。报告中心读 `runtime/reports`。 |
| `src/lib/store.mjs` | runtime 目录、tick/snapshot/alert/report 原子读写与保留策略。**snapshot 不含 cnBoards/cnIndices；它们只在 tick 文件中，复盘时注意数据边界。** |
| `src/ths-map.mjs` | 同花顺主要指数/主题代码映射。 |
| `src/research/ledger.mjs` | 研究账本建表/写入/证据索引。 |
| `public/app.js,index.html,style.css` | 原生 JS 看板，无构建步骤。用 `gradeBadge`、主题表、主题卡、操作判断、报告中心；SSE 重连。 |
| `scripts/*.ps1` | Windows 任务安装/卸载、隐藏启动器；`verify-ths-fallback.mjs` 诊断；`research-init.mjs` 账本；`refresh-catalog.mjs` 日历/板块字典刷新。 |
| `tests/unit.test.mjs` | 20 项测试：解析、交易时段、调度、V2 开盘验证/时间锁/时效/回吐、THS 备用与显示层。 |
| `runtime/data/` | `snapshots/`（外围逐分钟 JSONL）、`ticks/`（每 5 分钟/手工的完整分析 JSON、`latest.json`）、`alerts/`、`morning/`、`morning-latest.json`。 |
| `runtime/reports/` | `morning-YYYYMMDD-HHMM.md`、`morning-latest.md`、`tick-YYYYMMDD.md`（只留最近一份当日报告）。 |
| `runtime/research/` | `research.db`、`evidence/`、`reports/`（待建回放与日报）、`ths-tech-history.json`（之前抓的同花顺主题指数日线样例）。 |
| `docs/` | 详细设计/计划（见下）。 |

---

## 5. 数据、存储与安全边界

- **同花顺 CLI**：包在 `C:\Users\Administrator\.dsh\profiles\desktop\node_modules\@hithink-tech\hithink-finance-cli`（v0.2.9），bin `dist/cli/main.js`；命令用 `node "<...>\dist\cli\main.js" <cmd> --format json`。插件本地 DB 在 `E:\HithinkFinance\data\market.duckdb`，README 所说的迁移已做；它的数据为空是未初始化状态，不要把“本地数据待初始化”误判为故障。
- **环境变量**（可选，provider 自动发现失败时才需要）：`HITHINK_FINANCE_CLI` 指向 `dist/cli/main.js`（不是 .CMD）；服务进程读取环境变量。凭据不要放进任何脚本、仓库、日志、对话。
- **免费公开行情不可靠**：东财 push2 常间歇失败；同花顺备用覆盖指数和 27 个主题，但缺资金/广度；若两者都失败，主题只能标未验证，不要用假数据。测试里模拟数据只用于单测，不写入生产。
- **`runtime/` 和 `data/` 不入库**（`.gitignore` 当前是 `runtime/ data/ *.log .DS_Store`）。看板不设鉴权且只听 127.0.0.1；若给局域网访问需另加鉴权/防火墙，默认不要改 0.0.0.0。
- **隐私**：`runtime/research/evidence` 与 snapshots 含完整行情/新闻文本，没有账号密钥；不要把同花顺 auth 文件或配置中的敏感值复制进仓库。

---

## 6. 已知缺口、风险与待确认决策（WorkBuddy 先读）

1. **核心未完成：隔夜驱动仍混用基准**。`scoreThemes` 的方向/强度仍主要由 `driverAvg`（常规收盘涨幅、盘后边际涨幅、亚洲盘涨跌混合平均）决定；我们只额外显示 `overnightTotal/giveback`，**没有拆成独立对象，也没有用复合口径重算强度**。这是原计划的 B2，也是用户最初批评的核心。
2. **A 级证据强度不齐**：今日 27 主题全部靠同花顺映射指数（只有价格），没有主力资金/成分广度，但当缺省字段不算否决时仍能升 A。建议 WorkBuddy 与用户确认：THS-only 是否最高只给 B（观察）？或降低强度阈值/明确标“低证据等级”？
3. **09:45 vs 10:00**：计划表提过“09:30–09:45 只记录、09:45–10:00 检查、10:00 后才允许 A”，当前代码在 09:45 就解锁；与用户确认更严门槛并同步测试/文档。
4. **逐主题 β、分类化驱动缺失**：所有主题仍是固定正向线性映射；`defense` 用 `7011.T/^N225`、`us_fin` 只用 `JPM/^GSPC/^DJI` 却没有美债收益率/美元指数等真实因子，`cpu` 国产替代与美股芯片不是简单正相关。需要研究子系统校准，不可拍脑袋调权重。
5. **位置/拥挤度缺失**：没有 5/20 日涨幅、距 MA5、连续上涨、量比/换手等扣分；没有“该强不强/低开高走”独立状态（低开高走的 `reaction` 会归 confirm，但 A 级只看 `fromOpen` 与涨幅，对低开高走可能偏宽）。
6. **THS 过期/异常数据**：18h 隔夜窗口是启发式（`EXT_MAX_AGE_MS`）；盘前盘后是持续变化的，盘前 fresh 数据是否过早当“隔夜”需要再想；`quoteTs` 并非所有源都有，之前计划说 5 分钟，当前没有逐品种 5 分钟硬门槛。
7. **研究子系统只有账本**：`linkage_observation` 等表空，`outcome` 未算，`research_meta` 只是追加日志，没有研究页面、日报/周报、影子新旧对照、提案审批流。
8. **12/18 回放证据不完整**：`runtime/data/snapshots/*.jsonl` 是外围分钟快照，**不含 A 股 cnBoards/cnIndices**；09:30–11:20 当时又因调度 bug 没 tick，因此不能用本地文件直接重建 09:35 的板块开盘承接；需要从历史行情 API 补 5 分钟数据（东财 kline 可用性需验证）并标明来源，或在报告里明确该时段为“数据缺失/不可重建”。不要伪造历史。
9. **重复 tick**：2026-12-21 10:45 有两份（间隔 57 秒），可能是人工刷新并发；WorkBuddy 可检查 `/api/tick` 与定时器互斥（`tickOnce` 有 `state.ticking` 防同一 server 并发，但外部/重启或 CLI 同时执行无跨进程锁）。
10. **早报新闻仍规则化**：标题正则 + 固定词典，多空/主题分类不保证；TDX/THS 新闻权限、实时数据工具用法与来源署名需注意（同花顺数据用“同花顺金融数据 API”署名）。
11. **`researchLedger` 返回不落 tick JSON**：属设计小瑕疵；`runtime/research/research.db` 才是账本，不要只查 tick JSON 就以为没记录。
12. **窗口留痕定义**：`linkage_observation` 目前 UNIQUE(tradeDate,themeId,aCode,peerCode,peerMarket,windowLen,ruleVersion)，计划要求一次存 corr20/pass20/corr60/pass60/stablePass/observeOnly；实施时可保留宽表（每条记录一次写两窗口）或严格每个 windowLen 一行 + 查询聚合，**必须记录达到/未达到/样本不足/反向全部状态，并保留 `windowStart/windowEnd/n/state/ruleVersion/dataAsOf`**，不能只存通过的。

---

## 7. 后续修改完善计划（按执行顺序）

> 完整细节见 `docs/execution-checklist.md`（A–E 每一步与验收）与 `docs/research-subsystem-plan.md`；以下是给 WorkBuddy 的压缩版。

### 阶段 A：冻结基线、补齐证据（立即）

- **A1**：`git init`，提交当前源码与 docs（排除 runtime/data/日志/凭据）；给基线打标签或写 `docs/BASELINE.md`：Git SHA、configHash（当前 `fb4ce02773e6e65c`，会随配置变）、ruleVersion、node 版本、测试数 20、服务任务名。把三个 docs 和本交接纳入版本库。
- **A2**：检查 `runtime/research/research.db` 五张表、唯一键、写入幂等；备份数据库；后续所有记录必须带 `ruleVersion/configHash`。
- **A3**：证据索引已存在；补充对 `runtime/data/ticks/latest.json`、alerts、早报文件、research.db 的哈希/备份；确认任意 tick 可从 `evidence/`+tick JSON 重建“当时看到什么”。
- **A4**：生成 `runtime/research/reports/replay-2026-12-18.md`：用当时分钟外部快照 + 经允许能取到的历史 A 股板块 5 分钟数据（标明来源/缺失）重建 09:30–15:00；至少给出存储/CPO/算力在 09:35–10:30 的 gap/fromOpen/反应标签/等级与 V2 对照，说明 V1 调度 bug 期间无 tick。验收：这些主题不能给 A；高开兑现清晰显示。

### 阶段 B：把 V2 做完整（最高技术优先级）

- **B2 指标**：
  - 拆出每个主题的 `overnight = {closeAvg, extAvg, overnightTotal, freshCount, staleCount, asOf}`；`driverAvg` 不再混合不同基准，或至少显示两个分开的分量表并用 `overnightTotal` 做方向判断（先写单测/文档，再调等级）。
  - `gapReaction` 增加 `highSinceOpen/lowSinceOpen`、相对创业板/科创50的 `relStrength`、`breadth/mainNet`；用 30 分钟低点作为失效位（目前没有真正 30 分钟高低点，只是阈值）。
  - `position`：5 日/20 日涨幅、距 MA5、连涨、换手/量比，仅做扣分，不做加分；阈值待校准。
  - 数据证据对象：记录来源、asOf、缺失、过期原因；缺关键字段直接不可验证，不补分。
- **B3 决策**：与用户确认时间门（09:45 vs 10:00）；补“该强不强”（外盘强但 gap 明显弱/低开）、“弱转强”（仅 B 观察）状态；THS-only 是否降级；每一条状态都写测试。B 级文案与 do/watch 已在代码分开，别改回。
- **B4 展示**：主题表增加“隔夜常规/盘后”“今日缺口”“开盘后/相对强度”“结论标签”；主题卡显示原始驱动的常规/盘后/回吐/数据时间；报告固定展示“证据不足原因”；已经做了基础版，可继续补相对指数/位置。

### 阶段 C：个股穿透与 20/60 日联动（用户特别关心）

- **C1**：人工建 8 个重点主题（存储、CPO、AI算力、半导体、半导体设备、PCB、黄金、铜）的 3–5 只核心 A 股 + 2–5 个海外可比；明确业务依据，页面标“代表标的，仅用于验证联动，不是推荐池”。先抽检 20 组再扩大；不要用代码相似度猜映射。
- **C2**：东方财富 F10 `BusinessAnalysis/PageAjax?code=...` 取主营构成（已实测可用），报告期 `REPORT_DATE`、`MAINOP_TYPE`（行业/产品/地区分开）、收入占比/毛利率；缓存每周或财报季更新；例：中际旭创(300308) 2026H1 光通信收发模块及器件约 413.31 亿元/98.93%/毛利率46.58%（东方财富 F10，必须标截止日期）。
- **C3**：日收益相关性：A 股 T 日 ↔ 美股 T−1 日（其他市场同日），分别计算 `corr20`（至少 15 对有效）、`corr60`（至少 45 对）、`beta60`、样本数、数据截止日；标签：稳定强联动 `corr20>=0.40 且 corr60>=0.30`；近期升温 `corr20>=0.45 但 corr60<0.30` 仅观察；弱、反向等；**至少一个窗口达标不得进入提示池**。**每个交易日收盘后对每个“A股—海外标的”保存两条窗口（或合计宽表）全部状态，含未达到/样本不足/数据缺失**；`linkage_observation` 目前只是表，WorkBuddy 要把 writer/CLI 接上并演示今天记录。
- **C4**：业务暴露 × 稳定联动四象限；提示门槛要同时满足：业务占比达下限且报告期有效、20D+60D 双稳定、外围信号最新有效、A股开盘验证通过、无数据不提示。每提示可展开三行依据：收入占比(报告期)/联动(20D、60D、n)/A股验证(gap、fromOpen、广度、资金)。
- **C5**：数据源：东财 F10、同花顺金融数据 API（A股快照/历史）、东财（板块日线/分时/美股日线）。先验证接口与覆盖率，不承诺全自动。之前跑的试算：中际旭创 2026-12-18 与美光/COHR/LITE/FN 20日约 −0.22/−0.07/−0.18/+0.03，60日约 +0.07/+0.13/+0.12/+0.23（仅验证链路，不能据此判断个股）。

### 阶段 D：独立研究子系统（与 B/C 并行，第一阶段已开始）

- **D1 每日记录**：`signal_ledger` 已每个 tick 自动写；还需要每日收盘后计算 `outcome`（t0/entry/exit/horizon/raw/benchmark/excess/mfe/mae/tradable/costAssumption，至少 T+1 次日开盘/5日/10日等窗口，不虚构缺失数据）；生成每日研究日报：样本量、A/B/C 分布、高开兑现比例、哪些规则触发、数据缺失、次日待验证。
- **D2 周度评审与提案**：把主张变成可证伪假设（例：高开兑现规则降低追高回撤？盘后回吐比例是否预测次日？），统计检验/置信区间/分层；防止把 12/18 一个交易日当作规律；样本不足不给权重结论；研究结论只能写提案，经用户确认才改线上。
- **D3 记录所有观察**：linking（见 C3）、信号、结果、研究元数据；不通过/样本不足也留痕；关键事件状态变化写事件。
- **D4 影子运行**：新旧评分并行至少 5–10 交易日；新评分先只展示在研究报告/影子页，不影响主操作；每日盘后自动评估；上线阈值与回滚条件先写清。
- **D5 页面**：研究实验室页：数据覆盖、规则版本、联动表、每日/周报、提案列表/状态。当前无研究页面。

### 阶段 E：样本外验证与发布（至少 11 天以后）

- 样本外评估、对照基准、交易成本/T+1约束、回撤/稳定性；研究提案由用户批准；通过后切默认结论；保留旧版回滚。样本不足或未通过不得宣称有效。

---

## 8. 建议 WorkBuddy 的首次工作顺序（可直接照做）

1. `Set-Location` 到项目；`npm test`（确认 20/20）；`Invoke-RestMethod http://127.0.0.1:8787/api/health`；读本文件 + `docs/execution-checklist.md` 的 A/B/C/D/E 全段。
2. 建 git 基线（忽略 runtime/data/日志/密钥），记录 `ruleVersion=v2.1-opening-lock-freshness`、`configHash=fb4ce02773e6e65c`（若改配置会变）、node v24.22.1、测试数。
3. 检查 `runtime/research/research.db` 行数/最新 signal_ledger；备份 DB；跑 `npm run research:init` 验证不重复增加信号（`research_meta` 会追加）。
4. 做阶段 A4：生成 12/18 回放报告（先校验历史 5 分钟数据能否取得；不能就明确写数据缺口，不造数据）。
5. 做阶段 B2：把 `driverAvg` 拆为多口径（先与用户确认对现有等级的影响范围；新增字段先不改变线上，或按小版本开关影子评估）；补单测；若改线上，更新 ruleVersion/configHash 并重启 `install-task.ps1`。
6. 做阶段 C3：先接 8 主题股票池的 20D+60D 记录器（只读数据 API + 写 `linkage_observation` + CLI 报告），再做提示门槛/页面；不要跳过“失败/样本不足也写记录”。
7. 做阶段 D1：从今天的 tick 账本计算 outcome 和首份日报；把结果交用户复核；再谈调权重。
8. 每次代码更改：先读文件再改、先写/改测试再跑 `npm test`，改服务后 `install-task.ps1`，确认 `/api/health`；不要删除 `runtime/` 历史证据或伪造行情。

---

## 9. 可直接复制给 WorkBuddy 的开场提示（简版）

```text
请接手 Windows 本机项目「远望」：工作目录
E:\C盘搬家\Downloads\全天市场监控T+0。
先读同目录的 WORKBUDDY_HANDOFF.md（总览/现状/风险/计划）和 docs/execution-checklist.md。
这是纯 Node 24 ESM 本地项目，无第三方依赖；看板在 http://127.0.0.1:8787；
先运行 node --test tests/unit.test.mjs 与 npm run doctor，确认基线（应为 20 项测试通过）。
线上规则版本 v2.1-opening-lock-freshness，当前只完成「开盘验证/高开兑现 + 时间锁 + 盘后时效/回吐显示 + 研究账本」；
完整 V2（隔夜口径拆分、主题β/位置扣分）、个股20/60日联动记录、研究子系统 outcome/日报/影子验证都未完成。
请按计划先做阶段 A 基线/回放，再 B2、C3、D1；每次改动先读文件、写测试、跑 npm test，服务改动用
pwsh -NoProfile -File scripts\install-task.ps1 重启并验 /api/health。
不要输出或提交任何同花顺 Key/Token，不要伪造缺失行情，不要把单日表现当策略已有效；
20D 和 60D 联动必须两个窗口都稳定达标才可进提示池，所有通过/未通过/样本不足/反向都要写入 linkage_observation。
同花顺 CLI 在 C:\Users\Administrator\.dsh\profiles\desktop\node_modules\@hithink-tech\hithink-finance-cli\dist\cli\main.js，
本机已登录并有可用 API Key（凭据不要碰）。
```

---

## 10. 相关文档

- `README.md`：使用、定时、接口、数据源、故障排查。
- `docs/plan-v2.md`：V2 三层时间结构、指标、规则、股票穿透、验收标准与实施进度。
- `docs/research-subsystem-plan.md`：研究账本四类记录（linkage/signal/outcome/meta）、可证伪假设、统计/防过拟合、研究组件/产物/修改门槛、运行节奏。
- `docs/execution-checklist.md`：A–E 阶段逐项清单、每日时间表、风险依赖。
- `tests/unit.test.mjs`：当前 20 项测试，改规则必须同步改/加测试。

最后提醒：**当前一切只是研究工具，不是已验证能盈利的策略；首日 V2 的 A 级结果没有经过后验统计，不能据此重仓或承诺收益。**
