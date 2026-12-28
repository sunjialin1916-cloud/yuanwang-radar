# 架构设计原则与数据质量红线

> 整理自项目演进记录（2026-12-18 至 2026-12-24 的计划、评审、交接与基线文档）。本文只保留仍然成立的通用架构原则、口径约定与运维边界，不含本机路径、私有配置或凭据位置。
>
> 历史状态、基线数字与逐项评审结论见：[BASELINE.md](BASELINE.md)、[OUTCOME_BASELINE_2026-12-24.md](OUTCOME_BASELINE_2026-12-24.md)、[CODE_REVIEW_2026-12-21.md](CODE_REVIEW_2026-12-21.md)、[STRATEGY_OPTIMIZATION_2026-12-23.md](STRATEGY_OPTIMIZATION_2026-12-23.md)、[LINKAGE_STABILITY.md](LINKAGE_STABILITY.md)、[plan-v2.md](plan-v2.md)、[execution-checklist.md](execution-checklist.md)、[research-subsystem-plan.md](research-subsystem-plan.md)。

## 0. 一页速查

| 主题 | 必须守住的规则 |
|---|---|
| 系统定位 | 本地研究工具，不接券商、不自动下单，不构成投资建议；先度量、再调参、后发布 |
| 证据门 | 主力资金（`mainNetPct`）与成分广度（`breadthRatio`）缺失时，**最高只给 B（仅观察）**，不得升 A |
| 追高降级 | 主题或任一映射板块涨幅达到追高阈值（默认 4.0%）即降 C 并移出操作清单，`action` 与 `grade` 不得自相矛盾 |
| 高开兑现 | 高开（缺口 ≥ 0.8%）后跌破开盘（自开盘 ≤ −0.5%）判“高开兑现·回避”（C），不追高 |
| 时间锁 | 09:30–09:45 只记录、不出新机会；09:45 后按规则解锁（09:45 与 10:00 的取舍仍是待确认参数） |
| 账本幂等 | `tickId` 按 `slot-{日期}-{5 分钟档位}` 生成，完整 `signal_id = {tickId}:{themeId}:theme`；同档重复写入按 `signal_id` upsert 覆盖；非交易时段/日历未覆盖不写账本 |
| 规则隔离 | 每次统计按 `rule_version` 分层；`configHash` 覆盖所有影响评级的源码；新旧口径不可混合比较 |
| 完整日 | 只统计“已收盘 + 规范 5 分钟槽位 ≥ 48”的完整交易日；未收盘日、半日不进 headline。**没有独立的“手工日”标识**，手工日若凑满 48 个规范槽位同样会被计入 |
| 事件化 | 统计以“同主题同日首次出现该等级”（`is_first=1`）为事件，不按 5 分钟行数重复计数 |
| 联动口径 | 用“隔夜传导”（昨日外围 → 今日 A 股开盘缺口）判断联动；20 日与 60 日双窗口都达标才算稳定 |
| 凭据红线 | 凭据绝不入库、入仓库、入日志、入对话；项目只通过 CLI 间接使用数据服务 |
| 服务边界 | 看板只绑定 `127.0.0.1:8787`；默认无鉴权，不改为 `0.0.0.0`，开放局域网前必须先加鉴权与来源校验 |

## 1. 系统定位与分层边界

- **定位**：为 A 股交易时段提供“外围市场 → A 股主题传导”的本地研究系统。早报只形成隔夜预期，盘中用开盘验证决定等级，研究子系统负责留痕与证伪；不接券商、不自动下单，不构成投资建议。
- **技术选型**：Node.js 纯 ESM，仅用内置模块（`node:sqlite`、`fetch`、`http` 等），**零第三方依赖、无前端构建步骤、无需 `npm install`**。这是刻意保持的低运维成本，新增依赖需要充分理由。
- **模块分层**（职责单向、便于单测）：

  | 层 | 模块 | 职责 |
  |---|---|---|
  | 采集 | `src/lib/providers.mjs`、`src/ths-map.mjs` | 外围指数/期货/商品/个股、A 股指数与板块、新闻、同花顺 CLI 调用与代码映射 |
  | 时间 | `src/lib/time.mjs` | 交易时段、交易日历、调度档位、美股夏令时、时间解析 |
  | 引擎 | `src/lib/engine.mjs` | 市场状态、开盘验证、主题评分、新闻分类、playbook、逐周期 diff（纯函数优先） |
  | 编排 | `src/lib/orchestrator.mjs` | 取数、合并、算分、保存 tick、写研究账本、早报、回放 |
  | 存储 | `src/lib/store.mjs` | `runtime/` 目录与 tick/snapshot/alert/report 的原子读写与保留 |
  | 渲染 | `src/lib/reports.mjs`、`public/` | Markdown 报告与本地看板（原生 JS） |
  | 研究 | `src/research/ledger.mjs`、`outcome.mjs`、`linkage.mjs`、`kline.mjs` | 账本、结果标签、联动观测、日线缓存 |
  | 入口 | `src/server.mjs`、`src/cli.mjs` | HTTP/SSE/定时调度、命令行 |

- **研究不直接改线上**：研究子系统只写 `runtime/research/**`，不能直接修改线上配置或评分规则；线上变更必须走“影子运行 → 提案 → 人工确认 → 版本化发布 → 可回滚”。
- **数据边界**：`runtime/` 与 `data/` 不入库（`.gitignore` 至少排除 `runtime/ data/ *.log .DS_Store`，另含 `node_modules/`、`.env*`（`.env.example` 除外）、`*.key`、`*.pem`、`.idea/`、`.vscode/` 等）；仓库只保留源码、测试、脚本与文档。

## 2. 三层时间结构与隔夜口径

以 A 股交易日 T 为基准，三层时间各司其职：

| 层 | 时间窗 | 作用 |
|---|---|---|
| 隔夜事实 | T−1 收盘 → T 开盘（美股常规、盘前/盘后、亚太、期货） | 解释今天为何高开/低开，**只形成预期，不直接产生机会** |
| 开盘验证 | T 09:30 → 现在（缺口、自开盘、相对强度、广度、主力资金） | 判断预期被承接还是兑现，**决定等级** |
| 位置/拥挤 | 近 5/20 日 | **规划中，代码当前尚未实现**；设计上只做扣分项，防止追逐已拥挤主题（5/20 日涨幅、距 MA5、连涨、换手/量比等阈值待校准） |

隔夜指标的硬约定：

- **常规收盘与盘前/盘后分开**：`closeRet`（前收 → 常规收盘）与 `extRet`（常规收盘 → 盘前/盘后）基准不同，不能直接平均成一个 `driverAvg`。
- **复合口径**：`overnightTotal = (1 + closeRet) × (1 + extRet) − 1`；`giveback = −extRet / closeRet` 仅在 `closeRet > 0` 且 `extRet < 0` 时计算，并以 `Math.min(1, …)` 封顶 100%。例：常规 +7.24%、盘后 −6.91% → 回吐约 95%、隔夜累计约 −0.17%。
- **时效门槛**：只有 `ext` 在 18 小时隔夜窗口内（`EXT_MAX_AGE_MS`）且 `extAge >= -5 分钟`（即时间戳**不晚于当前时刻 5 分钟**，允许未来 5 分钟的时钟漂移）才采信；该条件**并不要求 ext 必须“5 分钟内新鲜”**，18 小时内均有效。过期数据只作常规收盘背景，并明确标注“盘前/盘后数据已过期”，**不能用上周五盘后冒充周一盘前**。
- **缺口与自开盘**：`gapPct = 今开 / 昨收 − 1`；`fromOpenPct = 现价 / 今开 − 1`。`aPct` 含开盘缺口，不能替代自开盘承接判断。
- **时区**：A 股用 `Asia/Shanghai` + 交易日历；美股状态按 `America/New_York` 本地时间（自动夏令时）；日/韩/台/港/欧按各自常规时段近似，不保证覆盖临时休市。

## 3. 数据质量红线

### 3.1 证据缺失不得升 A

- A 级要求 `evidenceComplete`：A 股处于实时交易状态，且**主力资金（`mainNetPct`）与成分广度（`breadthRatio`）两者齐全**。
- 任一缺失时，即使强度、涨幅、自开盘都达标，也只能给 `偏强·证据不全·仅观察`（B），标注 `evidenceMissing`，不进入操作清单。
- 资金/广度只有在有数据时才参与否决：`flowVeto = flowPct != null ? flowPct < 0 : (netTotal != null && netTotal < 0)`——有主力净占比时只看净占比（即使净额为负也不否决），仅净占比缺失时才回退看净额；两者都缺失时 `flowVeto=false`，但 `evidenceComplete=false` 仍会挡住 A。广度低于 40% 则否决；**`null` 不得被当作“没有否决理由”**（由证据门兜底）。
- 同花顺映射指数备用源只有价格/涨跌幅/OHLC，没有主力资金与成分广度，因此只能走“证据不全 → 最高 B”的路径，不能凭涨幅单独升 A。
- 东财板块优先（含涨跌幅、主力净流入、上涨下跌家数、领涨）；只有某主题缺东财数据时才回退同花顺映射指数。备用源覆盖有限，不要假设每个源都有数据。
- `aSource` 必须按实际映射板块来源标注（全东财 `eastmoney` / 全同花顺 `ths` / 混合 `mixed`），不得按代码分支硬编码（历史事故：东财数据被系统性误标为 `ths`，导致归因与展示失真）。

### 3.2 数据缺失不补分、不伪造

- 缺今开/昨收/现价 → `开盘验证数据不全·仅观察`（C，不出机会）：该降级只在**全部映射板块**的 `open/prevClose/price` 均无效（`summarizeOpening` 返回 `count=0`，gap/fromOpen 为 null）时触发；若仅部分板块缺 OHLC，代码只用有效子集计算 `gapPct/fromOpenPct`（`aPct` 仍含所有有涨跌幅的板块，`aOpenCount` 仅记录不参与门禁），仍可能给 A/B。缺关键字段标“不可验证”，不用昨日涨幅补分。
- 免费公开行情不稳定（东财 push2 间歇失败、台股个别标的失败、新闻分页挂起等），必须做多源降级与数据问题展示；**不得用假数据、模拟数据或过期数据冒充已验证**。
- 单测里的模拟数据只用于测试，不写入生产。
- 历史回放材料不足时，明确写“数据缺失/不可重建”，不要伪造历史。

### 3.3 不追高与高开兑现

- **追高降级**：`aPct >= aBoardChase`（默认 4.0%）或任一映射板块涨幅 `>= aBoardChase`，即降为 C 并移出 `opportunities` / `playbook.do`。不能只改 `action` 不改 `grade`。
- **高开兑现**：`gapPct >= 0.8%` 且 `fromOpenPct <= −0.5%` → `高开兑现·回避`（C）；高开且 `fromOpenPct < 0.2%` → 高开滞涨。
- **A 级（强·承接确认）** 需同时满足：方向偏多、`strength >= 68`、`aPct >= 1%` 且 `< 4%`、`fromOpenPct >= 0.4%`、证据完整且资金/广度不否决。
- **B 级（偏强·仅观察）** 是观察名单（`playbook.watch`），**不进入 `playbook.do`/操作清单，不写“轻仓”**；操作观察清单最多 5 个。注意 `analysis.opportunities` 数组仍包含 B（`engine.mjs:242` 取 bullish、strength≥55、grade A/B），只有 `playbook.do` 严格只放 A。
- **时间锁**：`scoreThemes(..., { now })` 在 09:30–09:45 内对多头主题只记录（`开盘观察期·仅记录` C），`playbook.openingLock=true`，`do/watch` 全空；09:45 起解除。计划曾写“10:00 后才允许 A”，当前实现是 09:45 解锁，**该参数仍需确认后再固化**。
- **早报文案**：只给“候选/预先观察，不当日买入依据”；高开跌破开盘/30 分钟低点按兑现处理。早报不产生 A 级。

### 3.4 新闻分类与文本边界

- 新闻分类以**标题**为主，不把全文关键词命中加回来（历史事故：正文举例把民企应用场景新闻误归机器人/原油）。**例外**：`title` 为空时，主题分类回退 `text.slice(0,180)`、多空判断回退 `s.slice(0,80)`；有标题时不使用正文。
- 每个主主题最多 12 条入选样本，控制长尾噪声。
- 看板对远端文本统一 `esc()` 转义；`/api/report` 文件名走白名单；静态文件拒绝 `..` 与反斜杠。

## 4. 账本、规则版本与可追溯性

### 4.1 研究账本记录什么

- 表：`signal_ledger`、`linkage_observation`、`outcome`、`research_meta`、`evidence_index`；数据库 `runtime/research/research.db`（`node:sqlite`，WAL）。
- `signal_ledger` 每个 tick × 每个主题一行，**包括未提示、降级、数据不足**，不只记成功样本。字段含 `signal_id`、`decision_at`、`trade_date`、`hhmm`、`theme_id/theme_name`、`phase`、`grade`、`action`、`prompt`、`direction`、`strength`、`driver_avg`、`gap_pct`、`from_open_pct`、`reaction`、`reaction_tag`、`a_pct`、`a_source`、`features_json`、`reasons_json`、`missing_fields`、`rule_version`、`config_hash`、`snapshot_at`、`evidence_path`、`evidence_sha256`、`created_at`。
- 原始证据写入 `runtime/research/evidence/<date>/<tickId>.json`，数据库记相对路径 + SHA-256；`evidence_index` 索引历史 snapshot JSONL、tick JSON 与主题历史样例。注意 evidence JSON 只是该 tick 的分析摘要（`themes/alerts/playbook` 等），**不含完整原始行情/新闻原文**；要重建“当时看到什么”需配合 tick JSON（`cnBoards/cnIndices`）与 snapshots JSONL（仅外围行情）。

### 4.2 槽位幂等与写入门控

- `tickId = slot-{日期}-{5 分钟档位}`（`slotKey` 的分钟数，如 `slot-2026-12-23-645`）；完整 `signal_id = {tickId}:{themeId}:theme`。同一档位重复执行按 `signal_id` upsert 覆盖，不新增行；不能用毫秒时间戳做主键（历史缺陷：同档重复产生 2 套行）。
- 非交易时段（`session.isTrading !== true`）与日历未覆盖（`session.analysisAllowed === false`）**直接跳过账本写入**；手工 tick 可落 tick 文件便于排查，但不污染账本。
- `runTick(persist:true)` 保存 tick 后调用 `recordTickSignals(tick)`，账本失败只写 `tick.researchLedger.error`，不阻断主流程。
- `tick.researchLedger` 是保存之后才加到内存对象上的，落盘 tick JSON 里没有该字段；**账本以 DB/evidence 为准**。
- `research_meta` 当前只写 `kind='tick_record'` 一种记录：同一档位重跑会先删除该 `job_run` 的旧行再插入一条，**同档幂等、不会新增行**；只有新档位才会增加行。它不是只增不改的流水，不要把它当作重复信号。
- 跨进程并发（外部 API/CLI 同时触发与定时器）没有跨进程锁，`state.ticking` 只防同一 server 并发；手工 tick 需谨慎勿与自动任务抢跑。

### 4.3 规则版本隔离

- `rule_version` 是手写常量（当前 `v2.2-evidence-gate-slot-idempotent`），`configHash` 由源码内容计算。**`configHash` 必须覆盖所有会改变评级的文件**：`src/config.mjs` + `src/lib/engine.mjs` + `src/lib/time.mjs`（改 `ths-map.mjs` 等映射也应纳入）。
- 只哈希 `config.mjs` 的旧实现会导致改了 `engine.mjs` 阈值但账本标签不变；v2.1 与 v2.2 的 `configHash` 覆盖范围不同，**不可直接比较**。
- 统计必须**按 `rule_version` 分层**，不同规则版本的行不可混合汇总；改阈值、改映射、改口径后，要么升级 `ruleVersion`，要么通过影子模式与旧版并行、不覆盖旧值。
- 历史无效样本**只标记不删除**：`scripts/mark-invalid-signals.mjs` 置 `valid=0` 与 `invalid_reason`，原始行与数值不改；统计带 `WHERE valid=1`。回滚语句：`UPDATE signal_ledger SET valid=1, invalid_reason=NULL;`
- `configHash` 冻结值见 [BASELINE.md](BASELINE.md)；配置/代码变更后该值会变化，不要把它当永久常量。

### 4.4 改动流程

1. 先读文件、先写/改测试，再改实现；`npm test` 必须全过（测试数随演进增加，历史文档中的“20 项/24 项/36 项”按当时快照理解）。
2. 改规则需同步 `ruleVersion`、必要时更新 `docs/BASELINE.md`；改服务后用 `npm run install-task` 重启并验证 `/api/health`。
3. 不删除 `runtime/` 历史证据，不伪造行情；小步提交、每步有测试与留痕。

## 5. 结果评估（outcome）口径

结果标签写在 `src/research/outcome.mjs` 中，可复核；口径摘要：

| 项 | 约定 |
|---|---|
| 信号来源 | `signal_ledger` 中 `valid=1` 且 `grade IN ('A','B')` |
| 入场 | 信号后**下一个** tick 的板块价格，不用信号当刻价，避免前视 |
| 收益 | `raw_return = (1 + aPct_exit/100) / (1 + aPct_entry/100) − 1`（复合口径） |
| 价格自洽 | `entry_price = round(100 × (1 + aPct_entry/100), 3)`；`exit_price = entry_price × (1 + raw_return/100)` |
| 基准 | 同刻**其他主题**等权均值（剔除自身）；`excess_return = raw_return − benchmark_return` |
| horizon | `30m`、`60m`（只允许比目标晚 6 分钟；跨午休额外放宽 95 分钟）、`close`（当日最后一个 tick）、`next_open`（次一**真实交易日**首个 tick，须 ≤09:45；实现按日期键升序找下一个非空 tick 文件日，不校验交易日历） |
| T+1 | `30m/60m/close` → `tradable=0`（研究标签，当日不可卖）；`next_open` → `tradable=1` |
| 成本 | `cost_assumption` 记“双边约 0.15%”，**不从 `raw_return` 扣减**，单独展示 |
| 事件化 | `is_first=1` = 同主题同日首次出现该等级；**统计只看事件**，不按 5 分钟行数 |
| 完整日 | `isClosedTradingDate()` 且规范 5 分钟槽位 `>= 48`（`FULL_DAY_MIN_SLOTS`）；未收盘/半日自然不满足。**没有独立的“手工日”标识**：手工日若凑满 48 个规范槽位同样会进入 headline |
| 槽位规范化 | 同一 5 分钟槽位有重复/额外 tick 时保留时间最晚的一条，再升序；`duplicatesOrExtras` 仅在 `scripts/outcome.mjs` 的 CLI 输出中计算，**不写入 DB** |
| 跨午休 | `lunch_crossed=1` + `actual_minutes` 记真实分钟；默认主口径剔除、单列 |
| 分层 | 默认按 `rule_version` 分层；B 级主口径只看 `bullish`（偏多·仅观察），`bearish`（弱·回避）单列 |

为什么这样定：

- **事件化**：12-21 账本里 219 条 A 级行只来自 12 个主题，按行数统计会把同一机会重复计 18 次。
- **完整日**：12-17 只有 3 个手工 tick、12-18 缺上午、12-19/20 是周末空文件，都不计入 headline；12-21 ~ 12-24 才是完整日。
- **跨周末 `next_open`**：必须找下一个有非空 tick 的日期（实现按日期键升序取下一非空 tick 文件日），不能只看“第二天”文件；否则周五信号会丢失 T+1 样本。当前实现未用交易日历校验。
- **跨午休**：按 30/60 分钟硬取会丢午盘样本或造成时长失真；允许跨午休但要标注并单列。
- **单日/小样本不结论**：A 级事件集中在两个强势日、n 很小；按事件级 sd≈0.65 估算，检测 0.2% 超额约需 43 个独立事件。**当前是 baseline，不是策略有效证据**；v2.2 的 A 级事件更少，任何 v2.2 结论都不成立。
- 服务节奏：交易日 09:35 后回填最近 4 个完整交易日的 `next_open`；当天 15:00 收盘后再结算当天；成功才记日期，失败下轮重试。

## 6. 研究纪律与联动口径

### 6.1 研究流程与防过拟合

- 研究子系统独立于实时监控；研究结论只能写提案，经确认才改线上；每次最多改一个变量，写清证据、预期影响、风险、回滚条件；**没有提案也是合法结论**。
- 先登记假设与评价标准（样本区间、主指标、分组、停止条件、支持/反驳标准），不能看到结果再改指标。
- 数据切分用**时间序列**训练/验证/锁定测试，不可随机打乱；测试集只用一次；单日行情只用于提出假设与回放演示，不当验证集。
- 最小样本：日线级至少 60 个有效交易日；事件型至少 20 个独立信号日、50 个信号；达不到只写“证据不足”，不写“可行”。
- 统计：按交易日 block bootstrap；重叠持有期用 Newey–West 或按日聚合；多假设用 BH-FDR 或置换检验；区分“预测有效”和“按 T+1 可交易”。
- 对抗评审检查样本量、选择偏差、多重检验、幸存者偏差、口径改变、数据泄漏与市场状态依赖；研究员只引用证据包数字，不自造统计。
- 影子运行：新旧评分并行至少 5–10 个交易日，新评分只展示在研究报告/影子页，不影响主操作；期满再评审是否继续/修改/暂停。

### 6.2 联动观测

- 三条通道实证不同，**判断“联动是否达标”必须用隔夜口径**：
  - **隔夜传导 overnight**：昨日外围涨跌 → 今日 A 股开盘跳空（`open/prevClose − 1`）；典型 r 0.59–0.80，是判断“能否跟随”的唯一通道。
  - **日内兑现 intraday**：开盘 → 收盘（`close/open − 1`）；典型弱负（0.01 ~ −0.29），越负越要防“高开兑现”，不能追高。
  - **同日共振 daily**：两地当日收盘涨跌；典型弱相关，受时区错位污染，仅作背景。
- 对齐：`overnight`/`intraday` 用 A 股 T 日 ↔ 外围 T−1 日（`shiftPeer` 滞后一位，`lag=1`），避免测成“A 股领先美股”；`daily` 为同日共振（`lag=0`，不滞后）。日线用东财 `push2his` 日线 `klt=101`、前复权 `fqt=1`。
- 阈值（`LINKAGE_RULE_VERSION = ruleVersion + "+linkage-v1"`）：

  | 口径 | 窗口 | 最少样本 | 最小 \|r\| | 最大 p | 要求同向 |
  |---|---|---:|---:|---:|---|
  | overnight | 20 日 | 15 | 0.50 | 0.05 | 是 |
  | overnight | 60 日 | 45 | 0.45 | 0.05 | 是 |
  | intraday | 20 日 | 15 | 0.30 | 0.10 | 否（fade 按 60 日窗口另判） |
  | intraday | 60 日 | 45 | 0.25 | 0.10 | 否 |
  | daily | 20 日 | 15 | 0.45 | 0.10 | 是 |
  | daily | 60 日 | 45 | 0.40 | 0.10 | 是 |

  其中 `fade` 仅对 `intraday` 且用 **60 日窗口**（`wins[1]`）判定：`corr <= -0.2` 且 `p <= 0.10`，与 20 日窗口无关。

- 状态：**稳定（stable）** = 20 日与 60 日都通过；**仅观察（observe-only）** = 只有一个窗口通过；**样本不足（insufficient）** = 两个窗口都样本不足；**未达标（not-linked）** = 其余情况，包含弱相关（weak-link）、不显著（not-significant）、方向冲突（sign-conflict）或仅一个窗口不足且另一窗口未通过；**翻转（unstable-flip）** = 20/60 日两窗口相关系数均有限、乘积 < 0 且 |r20|、|r60| 均 ≥ 0.3（不要求样本量达到 minN，n≥3 可算 corr 即可能触发；若同时 stable 则仍为 stable）。
- 每个交易日收盘后对每个“主题 × A 股板块 × 外围标的”正常写 **3 口径 × 2 窗口 = 6 行**；缺 panel/peer 数据时只写 **1 行**（`metric=metrics[0]`、`lag=1`、`windowLen=第一窗口`、`state=no-panel-data/no-peer-data`、`n=0`）。**达到、未达到、样本不足、反向、数据缺失全部要记录**，不能只存通过项；DB 列保留 `start_date/end_date/n/state/rule_version/data_as_of`（代码行内为 `startDate/endDate/dataAsOf`；没有 `windowStart/windowEnd`）。**状态变化写事件当前尚未实现**（代码无 linkage 事件表/写入）。
- 联动目前**只做观测与分类，尚未接入评分引擎做加减分**；至少积累 20 个交易日样本后再讨论是否、以及如何调整主题强度，避免拿 1 天统计过拟合。
- 无日线标的用代理并标注（如费半 SOX 用 `SMH`、纳指期货 `NQ=F` 用 `^NDX`、商品用 `GLD/SLV/USO/CPER`）；**代理 note 当前只存在于 `computeLinkage` 内存行，落库与 `summarizeLinkage` 会丢弃，代码尚未实现“代理”持久化标注与报告注明**；缺失状态通过 `state/reason` 展示。

### 6.3 个股穿透（规划中的第二期）

- 每个主题 3–5 只核心 A 股 + 2–5 只海外可比；业务映射由人工确认并写明依据，**不用代码相似度猜映射**；页面注明“代表标的，仅用于验证联动，不是推荐池”。
- 主营业务构成来自东方财富 F10，必须标明报告期与来源（如“数据截止 2026-06-30”），报告期滞后不能当实时基本面；`MAINOP_TYPE` 按行业/产品/地区分开展示，不混加。
- “是否提示”的完整门槛：业务收入占比达下限且报告期有效 + 20D 与 60D 双窗口稳定联动且不反向 + 外围信号最新有效 + A 股开盘验证通过 + 无数据不提示。**只有一个窗口达标不得进入提示池**。
- 每个提示可展开三行依据：收入占比（报告期）/ 联动（20D、60D、样本数）/ A 股验证（gap、fromOpen、广度、资金）。

## 7. 运维与部署注意事项

- **服务与入口**：`node src/server.mjs`；看板 `http://127.0.0.1:8787`（仅绑定本机回环，无登录鉴权）；Windows 登录计划任务 `OTC-Market-Radar`；`npm run install-task` 重装登录自启并重启本项目服务（会先停止本项目的 8787 node），`npm run uninstall-task` 移除自启且保留数据；**不要直接杀不确认归属的 node 进程**。
- **常用命令**：`npm test`、`npm run doctor`、`npm run brief`、`npm run tick -- --force`、`npm run morning`、`npm run research:init`、`npm run verify:ths`、`npm run linkage -- --summary`、`npm run outcome`。
- **调度**：5 分钟档位（`tickAnalysisMinutes=5`）；`tickSchedule(now, cfg, session, lastTickSlot)` 计算等待时间，到点后约 1.2 秒触发，下一档为下一 5 分钟边界 +1.5 秒；`tickOnce` 失败 30 秒后重试；非有限等待值兜底 59000ms。`shParts` 必须返回 `minutes`（历史事故：缺该字段导致交易时段调度 NaN 空转）。
- **会话边界**：`analyzeTick/analyzeWithData` 必须按 `now` 重新判定 `aSession`，不能沿用 60 秒内快照里的旧 `session`（否则 09:30/13:00 首拍被误判为非交易时段）。`runTick` 返回带当前 session 的 snapshot。
- **早报**：交易日 07:00–09:15（含 09:15 端点）窗口内，首次满足“当日未生成且距上次尝试 >5 分钟”即自动生成一次；早报用旧隔夜驱动口径，不产生 A 级。**代码没有 08:00 截止限制**：只要 07:00–09:15 内服务在跑/重启且当日未生成，就会自动补生成；也可手工重算。
- **交易日历**：`data/catalog/a_trade_dates.json` 部署时应覆盖至 2026-12-31（`data/` 不入库，仅凭仓库无法核验实际覆盖范围，需在运行环境确认）。降级只在**已加载交易日历且日期超出其覆盖范围**时发生：`aSession` 返回 `calendarKnown=false` / `analysisAllowed=false`，系统自动降级为“只采集不分析”（不出机会、不写账本），报告显式标注；若日历文件缺失（`hasTradeCal=false`），则 `analysisAllowed=true`，退化为“工作日 + 已知节假日”规则，不会阻断分析。**必须在 2026-12-31 前更新日历**，否则 2027 年首个交易日起不再产出盘中结论。`holidays.json` 缺失时 `known=false`，在无交易日历兜底时无法识别法定休市日。
- **存储与日志**：日志 `runtime/server.log`（UTF-8，>5MB 轮转）；注意 PowerShell 5.1 管道写日志可能变成 UTF-16LE，建议由 Node 用 `fs.appendFile` 写 UTF-8。`runtime/data/snapshots/*.jsonl` 只有外围分钟快照，**不含 A 股 `cnBoards/cnIndices`**，后者只在 tick 文件里；复盘注意数据边界。
- **性能与容量已知问题**：`saveTick` 每次重写整日 JSON（O(n²)）、`lastSnapshots` 全量读整日快照、`runtime/` 无总量上限、`config.storage.maxSnapshots` 与 `config.stale` 未被引用；完整清单见 [CODE_REVIEW_2026-12-21.md](CODE_REVIEW_2026-12-21.md) 的 P1 项。改存储/保留策略前先评估这些边界。
- **前端**：`public/app.js` 原生 JS，无构建；主题表展示缺口/自开盘/反应标签，卡片显示回吐/隔夜累计；SSE 重连；B 级观察单列。

## 8. 安全与凭据红线

- **凭据绝不入库/入仓库/入日志/入对话**：同花顺的 Key/Token、OAuth 凭证、auth 文件、用户配置中的敏感值只由 CLI 自己管理；项目不读取、不记录、不复制。即使需要说明凭据所在位置，也只写通用描述，不读文件内容、不写入仓库。
- 服务进程需要调用 CLI 时，通过环境变量（如 `HITHINK_FINANCE_CLI` / `HITHINK_FINANCE_BIN` 指向 CLI 入口）或自动发现定位；**凭据不要放进任何脚本、仓库、日志或对话**。
- `runtime/research/evidence`、tick JSON 与 snapshots 含行情分析摘要与运行数据（snapshots 仅外围行情，evidence 不含完整新闻原文），无账号密钥，但仍属运行数据，不应提交。
- 本地服务无鉴权：默认只绑定 `127.0.0.1`；**不要改为 `0.0.0.0`**。若给局域网访问，必须另加 token 鉴权、防火墙规则，并对 POST 做 `Content-Type: application/json` + `Origin`/`Referer` 同源校验（防本机浏览器 CSRF）。
- `providers.thsCliMain()` 会枚举用户目录下的工具 profile 并执行其中的 `main.js`，属于本地信任边界；建议固定路径或校验文件签名（见评审 P3）。
- 依赖第三方数据源时遵守其接口条款与署名要求（如同花顺数据署“同花顺金融数据 API”、东方财富 F10 标来源）。

## 9. 截至 2026-12-24 的落地状态与待办

已落地（有测试或实测证据）：

- 开盘验证（OHLC、`gapPct`/`fromOpenPct`/`reaction`）、高开兑现/滞涨、B 级仅观察、09:30–09:45 时间锁、盘前/盘后 18 小时时效与回吐/隔夜累计展示。
- v2.2 证据门（缺失主力资金/广度最高 B）、追高降级（单板块也降 C）、槽位幂等账本、非交易时段不写账本、日历优先判定。
- 研究账本与证据索引；`outcome` 已落地并自动运行（09:35 回填最近 4 个完整交易日 `next_open`，15:00 后结算当天），口径与数字见 [OUTCOME_BASELINE_2026-12-24.md](OUTCOME_BASELINE_2026-12-24.md)。
- 20/60 日联动观测（隔夜/日内/同日三口径）已接入：首跑 2165 行、27 主题中 19 个隔夜双窗口稳定，见 [LINKAGE_STABILITY.md](LINKAGE_STABILITY.md)。

仍未完成 / 待确认：

- 隔夜驱动仍混用基准：`driverAvg` 仍把常规收盘、盘后边际、亚太涨跌混平均，`overnightTotal/giveback` 仅展示，尚未拆成独立 `overnight` 对象并重算强度（B2 核心缺口）。
- 逐主题 β 与分类化驱动、位置/拥挤度扣分（5/20 日涨幅、距 MA5、连涨、换手/量比）、“该强不强 / 弱转强”独立状态均未实现。
- 09:45 vs 10:00 时间门待确认；THS-only 已按“最高 B”落地。
- 研究页面、每日/周度研究报告、影子新旧对照、提案审批流尚未实现；`linkage_observation` 已接入 writer，但联动尚未接入评分。
- 早报新闻仍为标题正则 + 固定词典，不保证多空/主题分类准确。
- 评审 P1 未修项：本地 CSRF、`readBody` 超限连接泄漏、`saveTick` O(n²)、`lastSnapshots` 全量读、`maxSnapshots`/`stale` 零引用、磁盘总量无上限；P2 配置悬空引用等见 [CODE_REVIEW_2026-12-21.md](CODE_REVIEW_2026-12-21.md)。

## 10. 相关文档

- [README.md](../README.md)：使用方式、定时、接口、数据源与故障排查。
- [plan-v2.md](plan-v2.md)：V2 三层时间结构、指标、规则、个股穿透、验收标准与实施进度。
- [research-subsystem-plan.md](research-subsystem-plan.md)：研究账本四类记录、可证伪假设、统计与防过拟合、研究产物与修改门槛。
- [execution-checklist.md](execution-checklist.md)：A–E 阶段逐项清单、每日时间表、风险依赖。
- [BASELINE.md](BASELINE.md)：规则版本、源码/数据指纹、账本状态与 P0 修复记录。
- [CODE_REVIEW_2026-12-21.md](CODE_REVIEW_2026-12-21.md)：代码与架构评审（P0–P3 清单）。
- [STRATEGY_OPTIMIZATION_2026-12-23.md](STRATEGY_OPTIMIZATION_2026-12-23.md)：基于三日实测的策略优化方向。
- [OUTCOME_BASELINE_2026-12-24.md](OUTCOME_BASELINE_2026-12-24.md)：outcome 口径 v2 与基线数字。
- [LINKAGE_STABILITY.md](LINKAGE_STABILITY.md)：20/60 日联动稳定性落地记录。

最后提醒：**当前一切只是研究工具，不是已验证能盈利的策略；首日或数日的 A 级结果没有经过后验统计，不能据此重仓或承诺收益。**
