# 远望 · 代码与架构全面评审

评审日期：2026-12-21
评审范围：`src/`（9 个模块，约 1900 行）、`public/`、`scripts/`、`tests/`、`data/catalog/`、`runtime/`（只读检查）
验证方式：通读全部源码；`npm test`（20/20 通过）；`npm run doctor`；`/api/health`；对可疑缺陷逐条写脚本复现；查询 `runtime/research/research.db`；检查 `runtime/data/ticks`、`snapshots`、`server.log` 实际产物。

## 0. 结论摘要

工程基础是扎实的：零依赖、纯 ESM、模块边界清晰（采集 / 引擎 / 编排 / 存储 / 渲染 / 账本分离）、多源降级做得比多数个人项目扎实、20 项单测覆盖了时段判定与开盘验证的关键分支、看板对远端文本统一转义。**但当前系统存在 4 个会直接影响研究结论可信度的缺陷，优先级高于一切功能扩展。**

核心判断：**系统目前"能跑、能出结论"，但产出的研究账本已被污染，且 A 级判定的证据门槛在备用源下等于失效。** 在修完 P0 之前，不建议把任何统计结果当作策略有效性的依据。

按优先级：

| 级别 | 数量 | 性质 |
|---|---|---|
| P0 阻断 | 4 | 研究口径污染、判定逻辑自相矛盾、跨年日历失效 |
| P1 高 | 7 | 安全（本地 CSRF）、请求泄漏、存储 O(n²)、磁盘无上限、陈旧度未门控、无版本基线 |
| P2 中 | 8 | 重复代码路径、死代码与未用配置、配置数据错误、前端死元素、规则不可追溯 |
| P3 低 | 8 | 冗余表达式、覆盖缺口、编码与文案 |

## 1. P0 — 阻断级（先修这些，再谈 B/C/D 阶段）

### P0-1 研究账本被非交易时段与重复档位污染

实测证据（`runtime/data/ticks/2026-12-21.json`）：

- 当日 51 条 tick 中，`09:02` 与 `18:14` 两条 `session.isTrading=false`（手动触发），各写入 27 行账本。
- `10:45` 档位存在两条 tick（`10:45:01` 与 `10:45:58`，相隔 57 秒），账本中该档位 54 行 = 2 × 27。
- `signal_ledger` 今日 1377 行，其中至少 108 行属于上述无效样本。

成因：

- `src/lib/orchestrator.mjs` `runTick()` 的 `persist` 分支无条件写 ticks 与账本，不区分是否交易时段、是否 `force`。
- `src/research/ledger.mjs` 的 `signal_id = ${tickId}:${themeId}:theme`，而 `tickId = tick-${now}`（毫秒级）。同一 5 分钟档位的两次执行产生不同主键，幂等失效。
- 服务侧 `state.lastTickSlot` 只在调度循环成功时更新；`POST /api/tick`（`tickOnce(true)`）与 `npm run tick` 都不更新该槽位，也不做槽位去重。

影响：未来计算 outcome 时，同一决策时点会被重复计数；非交易时段的"信号"会进入样本池。这不是精度问题，是样本有效性问题。

建议：

1. 账本主键改为槽位级：`${trade_date} ${slot}:${theme_id}`，重复写入即幂等覆盖。
2. 账本增加 `slot_key`、`session_is_trading`、`forced`、`source_trigger`（scheduler / api / cli）字段。
3. 非交易时段的手动 tick 仍可落 ticks 便于排查，但账本 `phase='out_of_session'`，统计口径默认排除。
4. `POST /api/tick` 与 CLI 走同一套槽位去重逻辑；`force` 只影响"是否复用 60 秒内快照"，不应绕过槽位唯一性。

### P0-2 THS-only 时"证据缺失"被当作"证据通过"

实测：`signal_ledger` 中 `grade='A' AND prompt='actionable'` 共 211 行，其中 205 行 `a_source='ths'`、`missing_fields=["mainNetPct","breadthRatio"]`。即**约 97% 的 A 级可操作信号是在缺少主力资金与成分广度的情况下给出的**。

成因（`src/lib/engine.mjs` 194–202 行）：

```js
const flowVeto = flowPct != null ? flowPct < 0 : (netTotal != null && netTotal < 0);
const breadthVeto = breadthRatio != null && breadthRatio < 0.4;
...
else if (strength >= 68 && aPct >= or.confirmMinDayPct && fromOpenPct >= or.confirmFromOpenPct && !flowVeto && !breadthVeto) { grade = 'A' }
```

两个 veto 在字段为 `null` 时都求值为 `false`，于是"没数据"等价于"没有否决理由"。同花顺映射指数不提供这两个字段，因此走备用源时 A 级门槛实际只剩"涨幅 + 自开盘涨幅"。

建议：把证据完整度作为独立维度，不要用 `null` 参与布尔否决。

1. 引入 `evidenceLevel`：`full`（东财板块，有资金与广度）/ `price_only`（仅价格）/ `none`。
2. 规则上明确：`price_only` 最高给 B（仅观察），或在给 A 时强制 `prompt='watch_only'` 且不进 `playbook.do`。
3. 账本写入 `evidence_level`，让后续统计能分层评估"有资金验证的 A"与"仅价格的 A"。
4. 这一条对应 [ARCHITECTURE_PRINCIPLES.md](ARCHITECTURE_PRINCIPLES.md) 中“证据缺失不得升 A”的数据质量红线；建议直接采用"最高 B"，因为它与"研究优先、不宣称有效"的定位一致。

### P0-3 判定为"不追高"的主题仍以 A 级进入可操作清单

复现（我构造的最小用例）：主题映射两个板块，+4.2% 与 +0.6%，均值 2.4% < `aBoardChase=4.0`。

```
grade A  action 强·不追高等回踩  aPct 2.4  inOpportunities true
playbook.do [ 'T:强·不追高等回踩' ]  watch 0
```

成因：`src/lib/engine.mjs` 216 行只改写 `action`，不改 `grade`：

```js
if (grade === 'A' && aBoardRowsParse(boardRows)?.chase) action = '强·不追高等回踩';
```

而 230 行 `opportunities` 与 `buildPlaybook` 378 行 `do` 都按 `grade==='A'` 过滤。结果是一条同时写着"不追高"和"进入操作清单"的记录，自相矛盾。

建议：单板块已达追高阈值时降为 C（或至少从 `opportunities` 中剔除），保持 `action` 与 `grade` 语义一致。顺便把 `aBoardRowsParse` 这个命名不当的辅助函数改成语义明确的 `hasChasedBoard`。

### P0-4 交易日判定没有使用已加载的交易日历，法定节假日可能误触发

实测：

- `data/catalog/holidays.json` 不存在；`npm run doctor` 返回 `holidaysKnown=false`、`calendarKnown=false`。
- `data/catalog/a_trade_dates.json` 有 8797 条交易日（1990-12-19 → 2026-12-31），但 `aSession()` 只读取 `holidays.dates`，从不查 `datesSet`。
- 换言之：**加载了 30 多年交易日历，却只用它算早报窗口（`prevTradingDay` / `nextTradingDay`），不用它判定"今天是否交易日"。**
- 交易日历止于 2026-12-31。2027 年起 `prevTradingDay` 退化为工作日规则，且节假日一律未知。

风险：2027 年春节、国庆等法定休市日若落在工作日，会被判为交易日，触发 5 分钟 tick、A 股实时采集、账本写入，甚至生成"盘中分析"。看板会显示 `calendarKnown=false` 提示，但自动调度不会停。

建议：

1. `aSession()` 增加 `datesSet` 参数：`tradingDay = datesSet.has(date) || (!weekend && !holiday && !datesSet)`，即有日历以日历为准。
2. 尽快补 2027 年交易日历与 `holidays.json`；`scripts/refresh-catalog.mjs` 应把"日历覆盖到年底之后 N 天"作为 doctor 的告警项。
3. 日历未覆盖当前日期时，自动 tick 降级为"只采集不分析、不写账本"，而不是照常出 A/B/C。

## 2. P1 — 高优先（安全、可靠性、性能）

### P1-1 本地接口存在 CSRF：任意网页可暂停监控或触发重计算

`src/server.mjs` 的 `readBody()` 不校验 `Content-Type`、`Origin`、`Referer`；`/api/control`、`/api/tick`、`/api/morning`、`/api/poll` 均无任何来源校验。

浏览器从任意网站发起 `fetch('http://127.0.0.1:8787/api/control', { method:'POST', body:'{"paused":true}' })` 时，默认 `Content-Type: text/plain;charset=UTF-8` 属于"简单请求"，**不触发 CORS 预检**，服务端 `JSON.parse` 成功即可暂停监控。同理可反复触发 `/api/morning`（每次数十秒、多源翻页）与 `/api/tick`。

服务只监听 127.0.0.1 只能防外部主机，**不能防本机浏览器发起的跨站请求**。这是"无鉴权 + 无来源校验"的组合风险。

建议（按成本从低到高）：

1. 所有 POST 强制 `Content-Type: application/json`（非简单请求，浏览器必须预检，服务端不返回 CORS 头即被拦）。
2. 校验 `Origin` / `Referer` 为空或同源（`http://127.0.0.1:8787`）。
3. 若将来要开放局域网访问，必须先加 token 鉴权与防火墙规则（见 [ARCHITECTURE_PRINCIPLES.md](ARCHITECTURE_PRINCIPLES.md) 的“安全与凭据红线”）。

### P1-2 请求体超限后 Promise 永不 settle，连接与内存泄漏

`src/server.mjs` 124 行：

```js
req.on('data', (c) => { s += c; if (s.length > 200000) req.destroy(); });
```

`req.destroy()` 之后既不 `resolve` 也不 `reject`，`await readBody(req)` 永久挂起，handler 永不返回。应在超限时 `reject(new Error('body too large'))` 并返回 413。

### P1-3 tick 存储 O(n²)：每次重写整日 JSON

实测：`runtime/data/ticks/2026-12-21.json` 已 12.5MB / 51 条，单条 tick 均值约 141KB，`store.saveTick` 上限 300 条 → 单日最坏约 42MB。而 `saveTick` 的实现是"读整文件 → 过滤 → push → 原子重写"，每 5 分钟一次，读写量随 tick 数线性增长，总 I/O 为 O(n²)。

建议：改为 append-only JSONL（与 snapshots 一致），`latest.json` 单独维护；或精简 tick 内容——`boards` / `drivers` 明细已在 evidence 中，tick 只保留结论与引用。

### P1-4 `lastSnapshots` 每次读整日快照文件

实测：`2026-12-21.jsonl` 26.8MB、`2026-12-18.jsonl` 36.7MB。`store.lastSnapshots()` 用 `readFile` 全量读入再 `split('\n')` 取尾部 N 行。调用点至少三处：`runTick`、`analyzeWithData`、服务启动。启动即读 26MB+。

建议：尾部读取（`fs.open` + `read` 最后 256KB）或维护 `snapshots/latest.json` 指针文件。

### P1-5 磁盘增长没有总量上限

实测：`runtime/` 117MB / 5 天（snapshots 81MB、ticks 19MB、research 14MB）。`config.storage.maxSnapshots = 40000` 在代码中**从未被引用**；`pruneOldSnapshots` 只按天数删 snapshots，不覆盖 ticks、reports、evidence、research.db。按当前速率，180 天保留期约 4–5GB。

建议：实现总量上限（条数或字节），把 evidence 与 ticks 纳入同一保留策略，并在 doctor 中输出当前占用与预计月增长。

### P1-6 数据陈旧度门控完全未实现

`config.stale = { eqSeconds: 180, indexSeconds: 180, usAfterHoursSeconds: 300, newsHours: 12 }` 在 `src/` 中零引用（仅注释提到 `stale` 字段）。目前休市品种的最后成交价会照常参与驱动均值与方向判定，只靠 `marketState()` 做展示标注。

建议：实现 `stale` 标记，在 `scoreThemes` 中对陈旧驱动降权或排除，并在账本记录 `driver_stale_count`，让"用陈旧数据得出的结论"可被识别。

### P1-7 没有版本基线，规则改动不可回滚

项目根目录无 `.git`（`.gitignore` 已写好，排除 `runtime/`、`data/`、`*.log`）。[execution-checklist.md](execution-checklist.md) 的 A1 阶段要求的"初始化 git + `docs/BASELINE.md`"尚未完成。在没有基线的情况下改规则、切换数据源，无法回滚，也无法证明"改动前后是同一套规则"。

## 3. P2 — 中优先（可维护性、可追溯性）

### P2-1 两套几乎重复的分析路径

`src/lib/orchestrator.mjs` 中 `analyzeTick()`（仅 `scripts/verify-ths-fallback.mjs` 使用）与 `analyzeWithData()`（`runTick` 使用）逻辑高度重叠但独立维护，已经出现漂移：

- `analyzeTick` 中 `prevThemes` 赋值后未使用；参数 `prevScoreMap` 被 `store.latestTick()` 覆盖，实际无效。
- `fetchBoardSet(cfg, snapshot, cat)` 的 `snapshot`、`cat` 参数未使用。

建议合并为单一路径，验证脚本复用同一函数，避免"线上跑的规则"与"验证脚本跑的规则"不一致。

### P2-2 死代码与未使用配置

未使用的导出：`engine.deriveRows`（orchestrator 导入未用）、`providers.fetchTencentUs`、`providers.fetchSinaIndexFallback`、`time.usDst`（providers 导入未用）、`store.getState` / `store.saveState`。

未使用的配置：`themeWeights`、`thresholds.aBoardStrong`、`stale`、`storage.maxSnapshots`、`newsLookbackHours`、`newsMinLookbackHours`、`tickCron`、`morningCron`。

硬编码在 `engine.mjs` 而非 `config.mjs` 的阈值：强度门槛 68 / 66 / 55 / 45、`tanh(driverAvg / 2.5)`、驱动权重表（137 行）。这些直接决定 A/B/C 等级，却无法通过配置调整、也不在 `configHash` 覆盖范围内。

建议：删除死代码；把等级门槛与驱动权重外置到 config，并为它们单独记录版本号。

### P2-3 配置数据存在实际错误

我用脚本逐条校验了 `src/config.mjs` 与 `src/ths-map.mjs`：

- 悬空触发器：`server → 'NVDA.D'`、`asic → 'MRVL'`。两者不在 indices / commodities / usStocks 中，被静默跳过——`server` 与 `asic` 主题实际少一个驱动，但没有任何提示。
- `asiaStocks` 的 `themes` 引用了不存在的主题 id：`'ate'`、`'materials'`、`'foundry'`。
- `{ symbol: '09881.HK', name: '中芯国际', probe: 'hk00981' }` —— symbol 与 probe 不一致，取数用 probe、展示用 symbol，需核对哪个正确。
- `marketState()` 对 `region: 'AU'` / `'SG'` 返回"周末休市"：`ranges` 里没有这两项，且代码判断的是 `'AP'`。**澳洲标普 200 与新加坡海峡时报在交易日也会显示休市**（已实测：周一 10:00 返回"周末休市"）。
- `renderTick` / `renderMorning` 遍历 `group 'risk'`，但配置中没有任何 `risk` 分组。

建议：加一个配置自检（可放进 `npm run doctor` 或单测）：悬空触发器、未知主题 id、未知 group、symbol/probe 一致性、THS 映射覆盖，全部显式报错而不是静默跳过。

### P2-4 前端死元素与文案问题

- `public/index.html` 的 `#sentScore` / `#sentMeta`（"A股全市场情绪"卡片）在 `public/app.js` 中**从未被赋值**，该卡片恒显示"—"。要么补上渲染，要么移除。
- 告警页标题"近年异动告警"应为"近日"。
- `README.md` 称输出"支撑/失效位"，但 `buildPlaybook` 只有文字化的 `stopLoss` / `invalidation`，没有任何价位。文档与实现不符。

### P2-5 `configHash` 不覆盖规则代码，账本无法区分规则版本

`src/research/ledger.mjs` 的 `configHash()` 只对 `src/config.mjs` 求 SHA-256；`RULE_VERSION` 是手写常量。这意味着改 `engine.mjs` 的阈值、改 `ths-map.mjs` 的映射，账本里的 `rule_version` 与 `config_hash` 都不变。当前 2322 行全部标记为 `v2.1-opening-lock-freshness` / `fb4ce02773e6e65c`，但其中包含 12-17、12-18 等早期规则下产生的历史回填行——**标签与实际规则不一致**。

建议：`configHash` 覆盖 `config.mjs + engine.mjs + ths-map.mjs`；账本增加 `code_version`（git commit 或文件哈希）；历史回填行单独标注 `backfilled=1` 与原始规则版本。

### P2-6 证据双写与冗余

每条 tick 同时写：ticks JSON（含全量 themes + playbook）、evidence JSON（含全量 themes + playbook）、`signal_ledger.features_json`（含 drivers + boards）。三份内容高度重叠，DB 已 8MB / 2322 行。

建议：evidence 只存"引用 + 哈希"，明细保留单一权威来源；`features_json` 精简为标量特征，明细通过 `evidence_path` 回溯。

### P2-7 告警读取含无效循环

`src/lib/store.mjs` `alerts()`：

```js
for (const name of await listDir(DIRS.alerts)) { if (name < `${...}`) continue; }
```

循环体只有 `continue`，没有任何副作用，随后又 `slice(-3)`。属于无效代码，且 `slice(-3)` 的语义（按文件名排序取最近 3 天）在跨月时可能漏数据。

### P2-8 服务日志是 UTF-16LE，无法 grep

实测 `runtime/server.log` 首字节为 `fffe`（UTF-16LE BOM），`tail` / `grep` 输出为乱码。`scripts/run-server.ps1` 声明 `Add-Content -Encoding UTF8`，但 Windows PowerShell 5.1 管道下的实际产物是 UTF-16。排查 10:45 重复 tick 这类问题因此变得困难。

建议：改由 Node 自身用 `fs.appendFile`（UTF-8）写日志，PS 只负责启动；或 PS 侧显式使用 `Out-File -Encoding utf8`。

## 4. P3 — 低优先（清理项）

- `orchestrator.diffTick`：`level: al.kind === 'stock' && al.market === 'US' ? 1 : 1` 两个分支相同。
- `buildPlaybook`：`pos.some((t) => t.grade === 'A')` 冗余，`pos` 已按 A 级过滤。
- `fading` 与 `neg` 可能包含同一主题，`dont` 列表出现重复条目。
- 开盘时间锁只作用于 `bullish` 分支；`bearish` 在 09:30–09:45 仍可给 B 级。
- `scoreThemes` 的 `openingLock` 只看分钟数，不校验是否交易日。
- `classifyNews` 中 `if (hits.indexOf(h) >= 0 && ...)` 的前半条件恒真。
- `ledger.dayOf()` 用本地时区 `getFullYear()`，应统一 `Asia/Shanghai`。
- 测试缺口：`server.mjs` 路由、`store`、`ledger`、`renderMorning`、`diffTick` 均无单测；`marketState` 只测了 US/EU/JP/KR/TW/HK，恰好漏掉出错的 AU/SG。
- `providers.thsCliMain()` 会枚举用户目录下的工具 profile 并执行其中的 `main.js`，属于本地信任边界；建议固定路径或校验文件签名。

## 5. 做得好的地方（建议保持）

- 零第三方依赖、纯 ESM、无构建步骤，`npm test` 即跑通，运维成本极低。
- 多源降级与"缺失就标未验证"的取向正确：`summarizeOpening` 缺 OHLC 时返回 `null` 而不冒充已验证；`buildDataNotes` 明确写出"同花顺备用源无主力资金与成分广度"。
- 时段判定按美东本地时间处理美股（避免北京时间周六凌晨误判为周末休市），并有单测固化。
- 开盘验证引入 `gapPct` / `fromOpenPct` / `reaction`，把"隔夜只解释开盘、承接决定等级"落到了可测试的规则上。
- 前端对所有远端文本统一 `esc()` 后再渲染，`/api/report` 文件名有白名单正则，静态文件拒绝 `..` 与反斜杠。
- 研究账本 schema 预留了 `outcome` / `linkage_observation` / `research_meta` / `evidence_index`，方向正确，只差 writer。
- 计划任务安装脚本在端口被他人占用时中止而不误杀进程，细节到位。

## 6. 建议执行顺序

严格按 A→E 小步提交、每步带测试与留痕（沿用 [execution-checklist.md](execution-checklist.md) 的阶段治理规则）：

1. **先做 A1（git 基线）**——没有基线，后面所有改动都不可回滚。
2. **P0-1 / P0-2 / P0-3**——这三条决定研究账本是否可用。修完应能回答："今天有多少条 A 级信号，其中多少有资金与广度验证。"
3. **P0-4**——在 2026-12-31 日历到期前补齐，避免跨年后第一个节假日就误触发。
4. **P1-1 / P1-2**——安全与泄漏，成本极低（几十行）。
5. **P1-3 / P1-4 / P1-5**——存储与性能，趁数据量还小（117MB）改成本最低。
6. **P2-5 / P2-2**——规则可追溯与阈值外置，为 B2 拆分 `overnight` 口径铺路。
7. **P2-3**——配置自检，把静默跳过变成显式报错。
8. 其余 P2 / P3 随相关模块改动顺手清理。

在 P0 全部修完、且 D 阶段影子运行满 5–10 个交易日之前，不建议推进 C 阶段（个股穿透与 20/60 日联动）——现在扩样本，只会扩大被污染的账本。

## 7. 待确认的决策事项（评审时点）

1. **P0-2 的口径**：THS-only（无资金、无广度）时，是"最高只给 B"，还是"给 A 但标低证据、不进操作清单"？我建议前者。
2. **P0-1 的历史处理**：已写入账本的 108 行无效样本，是删除、标记 `invalid=1`，还是保留并在统计时排除？我建议标记而非删除（保留留痕）。
3. **P0-4 的降级策略**：日历未覆盖时，是"只采集不分析"，还是"照常分析但全部标未验证"？
4. **P1-1 的范围**：是否接受"仅本机 + 强制 JSON Content-Type + Origin 校验"这一最小方案？
5. **是否需要独立的工程评审**：本次评审对应的市场研究团队（宏观、盘面、个股、估值、产业、资金、风险）均为市场研究与分析角色，不具备代码审查与架构评审能力；本报告的工程部分由评审者完成。如需独立的架构评审、SRE 稳定性把关与代码逐行审查，建议另行安排工程评审。
