# 远望 · 外围市场监控与 A 股传导研究（yuanwang-radar）

> 一个在本地运行的**外围市场监控 + A 股主题传导验证与研究账本回测**系统：交易日早间从公开新闻和隔夜行情里梳理受益/承压主题；A 股盘中每 5 分钟用外围期货、亚太/欧美指数、盘前盘后重点个股，以及 A 股指数和板块实时表现做交叉验证，输出带证据等级的条件式观察结论；每次信号落进本地研究账本，用可复现的收益标签（outcome）和 20/60 日主题联动稳定性（linkage）做检验。
>
> 只做本地研究：不接券商、不自动下单，不构成任何投资建议。包名为 `otc-market-radar`，GitHub 仓库名为 `yuanwang-radar`。

**English**: Yuanwang Radar (`otc-market-radar`) is a local, read-only research system for overnight global-market monitoring and A-share theme-transmission validation. Built with zero npm dependencies on Node.js >= 22.12.0, it records every signal in a local SQLite ledger and evaluates them with reproducible outcome labels and 20/60-day linkage statistics. It never connects to a brokerage or places orders, and nothing in this repository is investment advice.

仓库地址：<https://github.com/sunjialin1916-cloud/yuanwang-radar>（私有研究仓库）

## 目录

- [核心特性](#核心特性)
- [快速开始](#快速开始)
- [常用命令](#常用命令)
- [自动调度：什么时候做什么](#自动调度什么时候做什么)
- [判断逻辑与证据分级](#判断逻辑与证据分级)
- [研究账本与验证口径](#研究账本与验证口径)
- [数据源与可选依赖](#数据源与可选依赖)
- [报告、数据与本地 API](#报告数据与本地-api)
- [Windows 登录自启（计划任务）](#windows-登录自启计划任务)
- [目录结构](#目录结构)
- [文档索引](#文档索引)
- [故障排查](#故障排查)
- [开发与贡献](#开发与贡献)
- [免责声明](#免责声明)
- [许可证](#许可证)

## 核心特性

- **早报**：交易日 07:00–09:15 窗口内首次满足时生成一次，汇总上一 A 股交易日 15:00 至今的新浪 7×24、华尔街见闻、CNBC、NPR 商业新闻，以及隔夜/盘前外围行情，给出主题多空新闻数、综合分与开盘观察清单。
- **盘中验证**：A 股 09:30–11:30、13:00–15:00 对齐每 5 分钟档位分析一次，外围期货、亚太/欧美指数、盘前盘后重点个股与 A 股指数、候选板块涨跌/主力净流入交叉验证，输出 A/B/C 分级、条件式判断（可试错/等确认/背离观察/回避）、支撑/失效位与逐周期变化。
- **证据缺失降级**：东财指数或板块缺失时，自动用同花顺映射指数兜底（若本机有可用的 `hithink-finance` CLI）；同花顺没有主力资金与成分广度，A 级证据不完整时最高只给 B；两者都失败则明确标注数据问题，主题验证降级为纯外盘驱动，不伪造数据。
- **研究账本**：`signal_ledger` 记录每个 tick × 每个主题（包括未提示的），同一 5 分钟档位幂等覆盖；`outcome` 回填 30m/60m/close/next_open 收益标签与同刻其他主题等权基准的超额；`linkage_observation` 记录 20/60 日隔夜/日内/同日三口径联动稳定性。原始证据落盘并记 SHA-256。
- **Web 看板与报告**：本地仪表板（SSE 实时刷新、报告中心、Markdown 复制）、Markdown 报告落盘；全部由原生 `node:http` 提供，无前端构建步骤。
- **零 npm 依赖**：仅用 Node.js 内置模块（`node:http`、全局 `fetch`、`node:sqlite` 的 `DatabaseSync`、`node:test`），无需 `npm install`。

## 快速开始

**环境要求**

- Node.js **>= 22.12.0**（`package.json` 的 `engines`；开发与实测使用 Node 24.22.1）
- npm（随 Node 分发，仅用于 `npm run` 快捷方式；也可直接用 `node` 调用）
- 操作系统：核心服务跨平台（纯 Node.js 内置模块）；Windows 登录自启脚本需要 Windows + PowerShell 7（`pwsh`），可选

仓库没有第三方依赖，克隆后无需 `npm install`：

```powershell
# 1. 克隆仓库（私有仓库需本机 Git 使用有访问权限的 GitHub 账号）
git clone https://github.com/sunjialin1916-cloud/yuanwang-radar.git
cd yuanwang-radar

# 2. 启动本地看板：默认 http://127.0.0.1:8787（仅绑定本机回环地址）
npm start
# 等价：node src/server.mjs

# 3. 如需换端口（示例 8788）
$env:MARKET_PORT = '8788'; npm start

# 4. 另开终端运行单元测试（纯本地、不联网）
npm test
```

启动后在浏览器打开 `http://127.0.0.1:8787`。首次启动会自动创建 `runtime/` 目录并立即采集一次快照；后台每 60 秒轮询外围行情（周末降到约 5 分钟），A 股交易时段每 5 分钟档位分析一次。首次使用前可先执行 `npm run doctor` 查看交易日历、板块字典与服务状态。

> 交易日历与板块名称来自可选的 `data/catalog/`（已被 `.gitignore` 忽略，仓库默认不带）。缺少时系统仍可运行：日历退化为工作日规则、板块名回退为代码，详见[报告、数据与本地 API](#报告数据与本地-api)。

## 常用命令

以下命令均在项目根目录执行。`npm run <script> -- <参数>` 会把参数原样传给脚本。

| 命令 | 说明 |
|---|---|
| `npm start` / `node src/server.mjs` | 启动本地后台服务与 Web 看板（默认 `127.0.0.1:8787`） |
| `npm test` | 运行 `tests/unit.test.mjs`（Node 内置 `node:test`，纯本地、不联网、不写 `runtime/`） |
| `npm run tick -- [--force] [--json\|--quiet]` | 立即生成一份盘中分析并保存；默认复用 60 秒内的快照，`--force` 强制新采；`--json` 输出结构化摘要，`--quiet` 输出单行摘要 |
| `npm run morning -- [--json]` | 立即生成一份早间汇总，并覆盖“最新早报” |
| `npm run brief` | 读取最新 tick 与早报，输出当前结论摘要；尚无 tick 时退出码为 1 |
| `npm run doctor` | 输出交易日历、板块映射、主题数、缺失板块与服务健康 JSON |
| `npm run research:init` | 幂等初始化 `runtime/research/research.db`，回放 `runtime/data/ticks/*.json` 并索引原始证据 |
| `npm run outcome` | 计算 outcome 收益标签，默认 dry-run，不写库 |
| `npm run outcome:apply` | 计算并写入 `outcome` 表（`node scripts/outcome.mjs --apply`）；可用 `--dates 2026-12-21` 指定日期、`--all-days` 含不完整日仅作诊断、`--json` 输出 JSON |
| `npm run linkage` | 计算 20/60 日主题联动稳定性，默认 dry-run，不写库；`--apply` 才写 `linkage_observation`，另支持 `--summary`、`--metric overnight\|intraday\|daily`、`--themes a,b`、`--date YYYY-MM-DD`、`--json` |
| `npm run verify:ths` | 同花顺备用链路冒烟诊断（需联网、已登录 CLI 与历史快照；不写 tick、不生成报告） |
| `npm run backtest` | 当前为占位脚本：`src/cli.mjs` 没有 `backtest` 分支，执行后仅打印用法说明；收益回填与统计请用 `outcome`、`linkage` |

另有未列入 `package.json` scripts 的 CLI 子命令，直接用 `node` 调用：

| 命令 | 说明 |
|---|---|
| `node src/cli.mjs collect` | 仅采集一份行情快照，输出指数/商品/个股数量与失败源 |
| `node src/cli.mjs replay [--hours 12]` | 回放最近 N 小时已存快照的主题强弱 |
| `node src/cli.mjs check-session` | 输出当前 A 股交易状态 JSON（`tradingDay`、`isTrading`、`pre`、`holiday`、`calendarKnown`、`calendarSource`、`analysisAllowed`、`calendarNote`） |

维护脚本（默认 dry-run，仅在明确需要时使用）：

- `node scripts/refresh-catalog.mjs`：通过东财接口（Windows 下用系统自带 `curl.exe`）抓取行业/概念板块目录，重建 `data/catalog/boards.json`；需联网。
- `node scripts/backfill-a-source.mjs [--apply]`：从 `features_json` 重新推导历史账本的 `a_source` 与 `missing_fields` 派生列，不改原始证据。
- `node scripts/mark-invalid-signals.mjs [--apply]`：标记历史无效账本样本（非交易时段、非交易日、同档位重复行），只标记不删除。

## 自动调度：什么时候做什么

调度在后台服务内部完成，不依赖外部会话或模型，不会每 5 分钟消耗一次模型额度。

| 层 | 触发 | 行为 |
|---|---|---|
| 后台服务 | 登录自启（Windows 计划任务）或手动 `npm start`，持续运行 | 每 60 秒轮询外围（周末自动降到约 5 分钟）；SSE 推给页面 |
| 早报 | 交易日的 **07:00–09:15**，窗口内首次满足时生成一次 | 汇总上一 A 股交易日 15:00 → 现在的新浪 7×24、CNBC、NPR 商业、华尔街见闻新闻，以及隔夜/盘前外围行情；给出主题多空新闻数、综合分和开盘观察清单 |
| 盘中分析 | A 股 **09:30–11:30、13:00–15:00**，对齐每 5 分钟整点 | 拉最新外围与重点个股，再取 A 股指数、候选板块实时涨跌/主力净流入；主题分级 A/B/C，生成条件式判断、支撑/失效位和逐周期变化 |
| 研究账本自动回填 | 交易日 **09:35** 后补历史、**15:00** 收盘后结算当天 | `outcome` 只处理已收盘且规范 5 分钟槽位 ≥ 48 的完整交易日，幂等 upsert；`linkage` 观测在 **15:30** 后每天自动跑一次并落库 |
| 页面手动按钮 | 随时 | “生成早报”“立即刷新”“暂停监控”；报告中心和 Markdown 复制 |

说明：

- 需要 Windows 已登录且电脑未休眠；睡眠会暂停进程。若在 07:00–09:15 之间唤醒/登录会补生成早报；超过 09:15 后不会补当天的自动早报，可在页面手工重算。
- 早晨 07:00 **之前**手工生成的早报不会占用当天 07:00 的自动时段：07:00 后会重新取数并覆盖“最新早报”。
- 07:00 自动取数时，美股可能仍在交易（冬令时到北京时间 05:00，夏令时到 04:00），并非等到收盘；之后早间会继续有新闻，因此开盘前可在 09:15 前手动再生成一次。
- 晚间/周末看最新快照时，报价可能仍是上一交易时段的最后成交；界面会标状态和新鲜度，不应当作实时涨跌。
- 盘中每个 5 分钟档位分析一次（新档位首个 tick 约 1.2 秒后触发，已分析过则对齐到下一档后约 1.5 秒），午休不触发；分析时会用当前时刻重新判定 A 股交易状态，不沿用快照采集时可能还是盘前/午休的旧会话。

## 判断逻辑与证据分级

1. **外围驱动**：按主题汇总相关海外指数/期货、商品、重点个股和风险偏好的涨跌；离岸中国资产（A50、恒指、中概）作为独立确认。
2. **A 股开盘验证**：隔夜外盘只解释开盘，不直接产生“今日机会”。有 A 股实时数据时，计算“缺口 = 今开/昨收 − 1”和“自开盘 = 现价/今开 − 1”：
   - 外盘偏多但高开（≥ 0.8%）后自开盘跌破 −0.5% → **高开兑现·回避**；
   - 高开后自开盘不足 0.2% → 高开滞涨；
   - 只有自开盘 ≥ 0.4%、当日涨幅在 1%～4% 之间，且主力资金/成分广度不背离，才升 A（强·承接确认）；
   - **B 级仅进观察名单**，不进入操作判断，不再写轻仓建议；C 级不参与；
   - 缺少今开/昨收/现价时标“开盘验证数据不全·仅观察”，不冒充已验证；非交易时段可展示“预期偏多”B 级，但操作清单为空且不给仓位建议；
   - 09:30–09:45 只记录开盘与承接，不出新机会；过期盘前/盘后数据不参与评分（仅在本轮 18 小时隔夜窗口内有效），过期时按常规收盘计并注明“仅作上一交易日背景”。
3. **早报新闻**：只按新闻标题归类（避免正文举例词污染分类）；单一主题有配额上限，保留产业新闻；新闻多空只做有限权重，不硬凑“受益榜”。
4. **变化而非刷屏**：跟踪分级、方向、主题分跳变、A 股情绪和外围急拉/跳水/翻面；通知只给有意义的级别变化。
5. 具体阈值、主题候选板块、重点个股清单都在 `src/config.mjs`。默认阈值是研究起点，不是经回测证明的最优参数，也未接入实时券商数据或自动风控。

## 研究账本与验证口径

研究子系统把“每天按规则运行”和“用样本外数据检验规则”分开：账本只记录与度量，不自动修改线上评分。

- **账本**：`runtime/research/research.db`，通过 Node 内置 `node:sqlite` 的 `DatabaseSync` 访问，无第三方依赖。核心表：`signal_ledger`（每个 tick × 每个主题）、`outcome`（收益标签）、`linkage_observation`（联动观测）、`research_meta`、`evidence_index`。同一 5 分钟档位幂等覆盖，按 `rule_version` 分层（当前 `v2.2-evidence-gate-slot-idempotent`）；原始证据写 `runtime/research/evidence/` 并记 SHA-256。
- **outcome（收益标签）**：`HORIZONS = ['30m', '60m', 'close', 'next_open']`，信号后下一个 tick 入场，事件化 `is_first=1`（同主题同日首次该级别）；基准为同刻其他主题等权均值（剔除自身），`excess_return = raw_return − benchmark`；只统计已收盘且规范 5 分钟槽位 ≥ 48 的完整交易日；30m/60m 跨午休默认从主口径剔除（`lunch_crossed=1` 单列）；B 级偏多 watch 为主口径、偏空单列；成本假设双边约 0.15% 未从 `raw_return` 扣减，30m/60m/close 为 T+1 当日不可卖的研究标签（`tradable=0`）。历史基线与口径细节见 [docs/OUTCOME_BASELINE_2026-12-24.md](docs/OUTCOME_BASELINE_2026-12-24.md)。
- **linkage（主题联动稳定性）**：三条通道 `overnight`（昨日外围 → 今日 A 股开盘跳空）、`intraday`（开盘 → 收盘）、`daily`（同日收盘），各看 20 日与 60 日窗口。`stablePass = pass20 && pass60`，仅单窗口通过为 `observe-only`。隔夜通道 20 日要求 `n ≥ 15、|r| ≥ 0.50、p ≤ 0.05` 且同向，60 日要求 `n ≥ 45、|r| ≥ 0.45、p ≤ 0.05` 且同向；日内与同日通道阈值见 `src/research/linkage.mjs`。当前只做观测分类，尚未接入评分引擎加减分。方法与首次实测见 [docs/LINKAGE_STABILITY.md](docs/LINKAGE_STABILITY.md)。

> 历史统计只代表过去样本，样本量有限，且存在口径变更风险；不能把任何基线数字理解为策略已经过验证或未来收益承诺。

## 数据源与可选依赖

**默认公开数据源（无需 API Key）**

- **指数/期货**：东方财富 push2（美股、日韩台欧等指数）、腾讯港股指数、新浪美股指数、新浪外盘期货（纳指/标普/道指期货与黄金/白银/原油/铜）；A50、恒指期货作中国资产代理。
- **重点个股**：新浪美股（含盘前/盘后，要求盘前盘后字段晚于常规收盘 5 分钟才采信）、腾讯日/韩/港股、东方财富台股；清单见 `src/config.mjs` 的 `usStocks`、`asiaStocks`、`twStocks`。
- **新闻**：新浪财经 7×24、华尔街见闻三个频道（`global-channel`、`us-stock-channel`、`hk-stock-channel`，只取首页 50 条）、CNBC 三个 RSS、NPR 商业 RSS。单源 30 秒超时，失败记入 `sourcesFail`，不用模拟数据替代。
- **A 股（主源）**：东方财富指数/板块/主力净流入的公开接口；主力净流入比例取字段 `f184`（`f66` 是净流入金额，不是百分比）。东财 `fetch` 失败时会降级调用系统 `curl.exe`。
- **时间**：A 股按 `Asia/Shanghai` + 节假日日历判断；美股状态按 `America/New_York` 本地时间（自动处理夏令时），其他市场用其常规当地时段近似；不保证覆盖所有临时休市。免费公开接口可能延迟、限流或变更字段，不保证 SLA。

**可选增强：同花顺金融数据 CLI（`hithink-finance`）**

同花顺不是运行前提：不安装、未登录或调用失败时，系统仍可用东财主源运行。它的作用是在东财指数/板块缺失时提供交叉验证与兜底。

- 调用方式：`fetchThsMarket()` 通过 `index snapshot --thscodes ... --format json` 一次批量取回 8 个主要指数 + 27 个主题映射指数（共 70 个去重代码，映射见 `src/ths-map.mjs`）。凭据只由 CLI 自己管理，项目不读取或记录 Key/Token。
- CLI 定位顺序：环境变量 `HITHINK_FINANCE_CLI` / `HITHINK_FINANCE_BIN`（指向 `dist/cli/main.js` 入口）→ `~/.dsh/profiles/*/node_modules/@hithink-tech/hithink-finance-cli/dist/cli/main.js` → `%APPDATA%\npm\node_modules\@hithink-tech\hithink-finance-cli\dist\cli\main.js`。都找不到时抛 `未找到 hithink-finance CLI（请安装并登录同花顺金融数据）`，由编排层捕获并忽略。
- 降级行为（全部在报告/看板的 `dataIssues`、`dataNotes` 中显式提示）：
  - **东财板块缺失、同花顺可用**：逐主题回退同花顺映射指数涨跌幅；同花顺不提供板块主力资金与成分涨跌家数，提示“东方财富板块行情未取到（全部回退同花顺映射指数）：缺主力资金与成分广度，A 级证据不完整，最高只能给 B”。
  - **东财指数缺失、同花顺可用**：A 股指数使用同花顺快照，并提示“同花顺备用源不提供成分涨跌家数，广度未计入情绪分”。
  - **东财与同花顺都失败**：提示“A股指数实时数据未取到（东方财富、同花顺均失败或未登录）”/“A股板块/映射指数实时数据未取到（东方财富、同花顺均失败），主题验证降级为纯外盘驱动”，保留外盘预判，不伪造验证结果。
  - **非交易时段**：不取 A 股实时数据，也不会输出“可试错”级实时机会。
- 手动检查：`hithink-finance auth status --format json`；`npm run verify:ths` 会联网并需要已登录 CLI 与历史快照，因此不在 CI 中运行。

**环境变量**

| 变量 | 默认 | 作用 |
|---|---|---|
| `MARKET_PORT` | `8787` | 服务监听端口（`src/server.mjs`）；手动 `npm start` 时用它换端口；计划任务通过 `install-task.ps1 -Port` 透传（见下节） |
| `HITHINK_FINANCE_CLI` / `HITHINK_FINANCE_BIN` | 未设置 | 指向 `hithink-finance` CLI 的 `dist/cli/main.js` 入口；仅在同花顺备用源启用时需要 |

服务主机固定为 `127.0.0.1`（仅本机回环访问），不提供修改 host 的环境变量。项目不读取、不记录任何行情/模型 API Key。

## 报告、数据与本地 API

`runtime/` 与 `data/` 都在 `.gitignore` 中，不随仓库分发；`runtime/` 在首次运行或安装计划任务时自动创建。

| 路径 | 内容 |
|---|---|
| `runtime/reports/morning-*.md` | 每次早报的 Markdown（含新闻窗口、来源统计、主题预期、隔夜行情表、风险/局限） |
| `runtime/reports/morning-latest.md` | 最新早报 |
| `runtime/reports/tick-YYYYMMDD.md` | 当天最新盘中报告（每次分析覆盖成当天文件；历史结构化结果在 `runtime/data/ticks/`） |
| `runtime/data/morning-latest.json` | 最新早报结构化数据（供仪表盘/接口） |
| `runtime/data/ticks/YYYY-MM-DD.json`、`latest.json` | 5 分钟档位结构化结果与最新 tick |
| `runtime/data/snapshots/` | 原始行情快照（按保留策略清理，默认保留 180 天、最多 40000 份） |
| `runtime/data/alerts/YYYY-MM-DD.jsonl` | 告警事件流水 |
| `runtime/research/research.db`、`runtime/research/evidence/` | 研究账本数据库与原始证据（SHA-256 索引） |
| `runtime/server.log`（> 5MB 轮转 `server.log.1`） | 计划任务方式启动时的后台日志 |
| `data/catalog/boards.json` | 可选：东财板块目录（代码 → 名称）；缺失时板块名回退为代码，`doctor` 的 `missingBoards` 会列出缺失映射 |
| `data/catalog/a_trade_dates.json` | 可选：A 股交易日历覆盖范围；缺失时按工作日 + 已加载节假日规则判断（`calendarSource='weekday-rule'`、`calendarKnown=false`），仍可分析并附提示；提供了但当前日期超出范围时只采集不分析 |
| `data/catalog/holidays.json` | 可选：年度法定节假日；缺失时仅按工作日规则 |

`data/catalog/` 中的文件需要自行准备或重建（仓库不包含）；`node scripts/refresh-catalog.mjs` 可抓取东财板块目录生成 `boards.json`。日历类文件需按交易所公告自行维护。

**本地 HTTP 接口**

- `GET /`：本地仪表板（`public/index.html`）
- `GET /api/health`：`{ ok, up, version, startedAt, pid, lastPollOk, paused }`
- `GET /api/state`、`/api/tick/latest`、`/api/alerts`、`/api/morning/latest`、`/api/reports`、`/api/report?name=...`
- `GET /api/linkage?metric=overnight|intraday|daily&date=&theme=`：联动观测查询
- `GET /api/stream`：SSE 实时推送
- `POST /api/tick`、`/api/morning`、`/api/poll`：手动触发
- `POST /api/linkage/run`：立即重算联动观测
- `POST /api/control`，body `{"paused":true}`：暂停/恢复自动监控

## Windows 登录自启（计划任务）

仅在 Windows 上可用，需要 PowerShell 7（`pwsh`）。安装脚本会生成隐藏启动器 `runtime/launch-server.vbs` 与 `runtime/node-path.txt`，注册登录（AtLogOn）触发的计划任务，后台运行 `src/server.mjs`；`scripts/run-server.ps1` 兼容 Windows PowerShell 5.1，日志写入 `runtime/server.log`（超过 5MB 轮转到 `server.log.1`）。

```powershell
# 默认安装：任务名 OTC-Market-Radar、端口 8787
npm run install-task
# 等价：pwsh -NoProfile -File scripts/install-task.ps1
```

`scripts/install-task.ps1` 的完整参数：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `-Port <int>` | `8787` | 计划任务实际监听的端口：安装脚本把 `-Port` 透传给 `run-server.ps1`，后者设置 `MARKET_PORT` 再启动 `src/server.mjs`；同时用于健康检查（`http://127.0.0.1:<Port>/api/health`）与旧服务识别 |
| `-TaskName <string>` | `OTC-Market-Radar` | 计划任务名称；不能为空。多仓库/多实例共存时用不同名称 |
| `-NoStart` | 关 | 只注册任务、不立即启动；之后可手动 `Start-ScheduledTask -TaskName <名称>` |
| `-Force` | 关 | 同名任务已存在且**未指向当前仓库**时，必须显式加 `-Force` 才允许覆盖；不加会报错中止，避免误覆盖其他安装实例。同名任务已指向当前仓库的 `runtime\launch-server.vbs` 时可直接重装 |

安装第二实例（不影响已有生产实例）的示例：

```powershell
# 任务名 MyRadar、端口 8788、只注册不启动（确认无误后再 Start-ScheduledTask -TaskName MyRadar）
pwsh -NoProfile -File scripts/install-task.ps1 -TaskName MyRadar -Port 8788 -NoStart

# 或注册后立即启动并等待健康检查（最长 30 秒）
pwsh -NoProfile -File scripts/install-task.ps1 -TaskName MyRadar -Port 8788
```

> **重要提醒**：如果本机已有一个同名计划任务（默认 `OTC-Market-Radar`）正在跑生产实例，**不要直接重复安装**。请为另一个实例同时指定不同的 `-TaskName` 与 `-Port`（例如 `-TaskName MyRadar -Port 8788`），或者不要安装、直接复用现有实例。默认同名同端口重装会先停掉本仓库占该端口的旧服务并重启（仅停止命令行精确匹配本仓库 `src\server.mjs` 绝对路径的进程；若端口被其他程序占用会报错中止，不会终止别人的进程）。若同名任务指向其他安装路径，不带 `-Force` 会直接报错保护。

卸载：

```powershell
npm run uninstall-task
# 等价：pwsh -NoProfile -File scripts/uninstall-task.ps1
# 指定任务名（非默认端口实例会自动从该任务的 VBS 读取端口）：npm run uninstall-task -- -TaskName MyRadar
# 或显式指定端口：npm run uninstall-task -- -TaskName MyRadar -Port 8788
```

`uninstall-task.ps1` 的完整参数：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `-TaskName <string>` | `OTC-Market-Radar` | 要卸载的计划任务名称；不能为空 |
| `-Port <int>` | `8787` | 端口。未显式传入且目标任务存在时，会从该任务 `runtime\launch-server.vbs` 中记录的 `-Port N` 自动读取（解析不到才回退 8787），因此 `npm run uninstall-task` 也能定位非默认端口的同名实例 |
| `-Force` | 关 | 强制清理端口监听进程（见下方安全规则） |

卸载安全规则（避免误伤生产实例或其他安装目录）：

- 注销目标任务；若任务不存在则只提示“未发现计划任务”。
- 只有“任务安装根目录等于当前仓库”或“显式加了 `-Force`”才清理端口监听进程；若任务指向其他安装目录（例如迁移前的旧任务），默认只注销任务、不终止任何进程。
- 任务不存在时，只有显式传入 `-Port` 或 `-Force` 才清理对应端口，不会用默认 8787 去误停仍在运行的生产服务。
- 显式 `-Port` 与任务 VBS 记录的端口不一致且未加 `-Force` 时，会跳过进程清理并提示；确认要清理该端口上属于本仓库的进程时再加 `-Force`。
- 任何情况下都只终止命令行精确匹配当前仓库 `src\server.mjs` 绝对路径的进程；端口上不是本项目启动的进程不会被终止。
- 采集数据、报告与历史快照保留在 `runtime\` 中，不做删除。

## 目录结构

```
yuanwang-radar/
├─ .github/workflows/ci.yml     GitHub Actions：Node 22/24 单元测试
├─ public/                      本地仪表板（原生 HTML/CSS/JS，无构建步骤）
├─ scripts/
│  ├─ install-task.ps1          Windows 登录自启安装（-Port/-NoStart/-TaskName/-Force）
│  ├─ uninstall-task.ps1        卸载任务并停止本项目服务（-TaskName/-Port/-Force）
│  ├─ run-server.ps1            计划任务隐藏启动器（接收 -Port 并设 MARKET_PORT）
│  ├─ outcome.mjs               outcome 收益标签回填（默认 dry-run）
│  ├─ linkage.mjs               20/60 日主题联动稳定性计算（默认 dry-run）
│  ├─ research-init.mjs         研究库幂等初始化 + 历史 tick 回放
│  ├─ verify-ths-fallback.mjs   同花顺备用链路冒烟诊断
│  ├─ refresh-catalog.mjs       抓取东财板块目录重建 data/catalog/boards.json
│  ├─ backfill-a-source.mjs     历史账本 a_source/missing_fields 派生列回填
│  └─ mark-invalid-signals.mjs  历史无效账本样本标记
├─ src/
│  ├─ config.mjs                主题、候选板块、个股、阈值、时段
│  ├─ ths-map.mjs               主题 → 同花顺映射指数（8 主指数 + 27 主题，70 个去重代码）
│  ├─ server.mjs                本地 HTTP / SSE / 定时调度 / 研究自动回填
│  ├─ cli.mjs                   命令行入口
│  ├─ lib/
│  │  ├─ providers.mjs          东财/新浪/腾讯/同花顺 CLI/新闻抓取与解析
│  │  ├─ engine.mjs             主题评分、新闻分类、策略与告警
│  │  ├─ orchestrator.mjs       早报/盘中编排、降级与持久化
│  │  ├─ reports.mjs            Markdown 渲染
│  │  ├─ time.mjs               交易时段、节假日、时间工具
│  │  └─ store.mjs              快照/报告/告警文件存储
│  └─ research/
│     ├─ ledger.mjs             research.db 结构、证据索引（node:sqlite）
│     ├─ outcome.mjs            收益标签与基准
│     ├─ linkage.mjs            20/60 日联动稳定性
│     └─ kline.mjs              日线缓存（东财 push2his，按 secid 缓存 6 小时）
├─ tests/unit.test.mjs          单元测试（node:test，纯本地）
├─ docs/                        架构原则、设计、评审与实测记录
├─ data/                        可选本地目录（gitignore）：catalog 日历/板块字典
├─ runtime/                     运行时产物（gitignore，自动创建）
├─ LICENSE                      MIT
└─ README.md
```

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/ARCHITECTURE_PRINCIPLES.md](docs/ARCHITECTURE_PRINCIPLES.md) | 架构设计原则、证据门与数据质量红线、口径约定与运维边界 |
| [docs/LINKAGE_STABILITY.md](docs/LINKAGE_STABILITY.md) | 主题联动稳定性（20 日/60 日）方法、口径与首次实测记录 |
| [docs/OUTCOME_BASELINE_2026-12-24.md](docs/OUTCOME_BASELINE_2026-12-24.md) | outcome 收益标签口径（v2）与基线数据 |
| [docs/STRATEGY_OPTIMIZATION_2026-12-23.md](docs/STRATEGY_OPTIMIZATION_2026-12-23.md) | 基于实测数据的策略优化方向 |
| [docs/BASELINE.md](docs/BASELINE.md) | 基线冻结记录（含测试与代码基线） |
| [docs/plan-v2.md](docs/plan-v2.md) | V2 改造计划：主题预期差 + 个股穿透（含实施进度说明） |
| [docs/research-subsystem-plan.md](docs/research-subsystem-plan.md) | 研究子系统计划：策略记录、可行性验证与修改提案 |
| [docs/execution-checklist.md](docs/execution-checklist.md) | V2 与研究工作台执行清单 |
| [docs/CODE_REVIEW_2026-12-21.md](docs/CODE_REVIEW_2026-12-21.md) | 代码与架构全面评审记录 |

> 文档中的历史日期、基线与进度记录反映当时状态；当前行为以 `src/` 代码和本 README 为准。

## 故障排查

```powershell
Invoke-RestMethod http://127.0.0.1:8787/api/health
Get-ScheduledTask -TaskName OTC-Market-Radar | Get-ScheduledTaskInfo
Get-Content runtime/server.log -Encoding UTF8 -Tail 40
npm run doctor
```

- **页面打不开**：先看健康接口；若用计划任务启动，可重新执行 `npm run install-task`（会重启本仓库占该端口的服务并等待健康检查）。若任务存在但启动失败，看 `runtime/server.log` 是否 `EADDRINUSE`（端口被占用）。
- **没有推送**：浏览器需保持打开；服务默认只绑定 `127.0.0.1`，其他设备不可达。
- **某源超时/缺数据**：报告和看板均显示失败源及降级提示；A 股指数/主题在东财失败时会尝试用同花顺指数快照兜底，但同花顺备用源没有主力资金和成分广度；若同花顺也不可用，不伪造验证结果，主题验证降级为纯外盘驱动。不要让单一免费源决定真实交易。
- **服务是否加载了新代码**：`npm run install-task` 会重启并加载当前 `src/`；看 `runtime/server.log` 最后一条“外围监控服务已启动”的时间。调度采用北京时间，盘中每个 5 分钟档位分析一次，午休不触发。
- **非交易时段手工刷新显示“非交易时段”**：此时不会取 A 股实时板块冒充验证，也不会输出“可试错”级实时机会；以盘中自动报告为准。
- **同花顺相关报错**：先 `hithink-finance auth status --format json` 检查登录；CLI 不在默认位置时设置 `HITHINK_FINANCE_CLI` 指向 `dist/cli/main.js`；不装 CLI 不影响东财主链路。

## 开发与贡献

- 单元测试：`npm test`（Node 内置 `node:test`，使用临时目录中的 SQLite，不访问网络、不依赖本机 CLI，可在 CI 安全运行）。
- CI：`.github/workflows/ci.yml` 在 push / pull request 到 `master` 或 `main` 时触发，`ubuntu-latest` 上以 Node `22`、`24` 矩阵运行 `node --test tests/unit.test.mjs`；不运行需要联网或本机 `hithink-finance` 的脚本（`verify:ths`、`outcome:apply`、`linkage --apply` 等）。
- 无 lint/构建步骤；修改 `src/` 后重启服务生效（手动 `npm start` 重启，或 `npm run install-task` 重启计划任务）。
- 提交前请确认不包含 `runtime/`、`data/`、`.env`、密钥或本机路径（`.gitignore` 已覆盖常见项）；数据源字段可能变动，改 `src/lib/providers.mjs` 时请保持“失败显式记录、不伪造数据、不阻断主流程”的约定。
- 欢迎通过 Issue / Pull Request 反馈问题或提交改进；较大的策略或口径变更请先写清假设、验证方法与基线对比。

## 免责声明

- 本项目仅供学习与研究，**不构成任何投资建议或收益承诺**；历史统计不代表未来收益。
- 不接券商、不自动下单；所有“机会/分级/操作判断/仓位提示”均为条件式研究输出，不是交易指令。
- 第三方行情、新闻数据的版权归原提供方所有；本项目仅做本地抓取与展示，请遵守各数据源的使用条款，不要高频抓取或用于商业分发。
- 公开免费接口可能延迟、限流或变更字段，重要交易决策请以券商终端为准。
- 研究账本、outcome、linkage 均为历史/样本内统计，存在样本不足、口径变更与幸存者偏差风险，不能把任何基线数字理解为策略已验证。

## 许可证

本项目以 [MIT License](LICENSE) 发布，版权归 `yuanwang-radar contributors` 所有。仓库目前为私有研究仓库；后续如转为公开，可直接沿用本 README、LICENSE 与 CI 配置。
