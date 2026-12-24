# BASELINE — 远望（外围市场监控 T+0）

**冻结时间**：2026-12-23 09:35（北京时间）
**Git 基线**：`5c3286b`（V2.1 评审前）→ `3615870`（P0 修复）→ `9aa423c`（历史样本标记）
**Node**：v24.22.1（服务由计划任务 `OTC-Market-Radar` 启动，PID 随重启变化；2026-12-24 16:33 重启后为 13144）
**测试**：`npm test` 36/36 通过

---

## 一、规则版本与配置指纹

| 项 | 值 |
|---|---|
| ruleVersion（当前） | `v2.2-evidence-gate-slot-idempotent` |
| ruleVersion（历史） | `v2.1-opening-lock-freshness`（3780 行，其中 486 行已标 `valid=0`） |
| configHash（当前） | `185cf3a96dcf2a20` |
| configHash（历史） | `fb4ce02773e6e65c`（仅覆盖 `src/config.mjs`） |

**configHash 覆盖范围已变更**：旧实现只哈希 `config.mjs`，改 `engine.mjs` 阈值账本标签不变。
现覆盖 `src/config.mjs` + `src/lib/engine.mjs` + `src/lib/time.mjs`。
因此**新旧 configHash 不可直接比较**，v2.1 与 v2.2 的账本行必须按 ruleVersion 分层统计。

---

## 二、源码指纹（sha256 前 16 位）

| 文件 | 指纹 |
|---|---|
| src/config.mjs | `fb4ce02773e6e65c` |
| src/lib/engine.mjs | `8234e268276c1759` |
| src/lib/time.mjs | `cb6d5f190df9cac2` |
| src/lib/orchestrator.mjs | `975e89274a79dccc` |
| src/lib/providers.mjs | `54d4a18be49824fc` |
| src/lib/store.mjs | `4618a2592b5dc041` |
| src/lib/reports.mjs | `08f5b84937de0509` |
| src/research/ledger.mjs | `c9d49dce4e1548c3` |
| src/server.mjs | `0802e2a27fe56a01` |
| src/cli.mjs | `23f9bbf240fe402b` |
| src/ths-map.mjs | `bd042a71133aa9c3` |
| tests/unit.test.mjs | `2d3b7b955b0269b8` |
| public/app.js | `3190110323aa7abb` |
| public/index.html | `be8f9e91a6ef9fa4` |

## 三、数据目录指纹（不入库，仅记录）

| 文件 | 指纹 | 说明 |
|---|---|---|
| data/catalog/a_trade_dates.json | `91e3b5b82de98ece` | 8797 条交易日，1990-12-19 → **2026-12-31** |
| data/catalog/boards.json | `df896ac389dde522` | 251 个东财板块 |

> ⚠️ **交易日历止于 2026-12-31**。2027 年起 `aSession` 会返回 `calendarKnown=false` / `analysisAllowed=false`，
> 系统自动降级为「只采集不分析」（不出机会、不写账本），并在报告中显式标注。
> **必须在 2026-12-31 前更新日历**，否则 2027 年首个交易日起系统不再产出盘中结论。

---

## 四、研究账本状态

- 库文件：`runtime/research/research.db`
- 备份：`runtime/research/backup/research-2026-12-23T01-20-58.db`（13.9 MB，修复前快照）
- `signal_ledger`：3807 行 = **有效 3321**（v2.1 3294 + v2.2 27）+ **无效 486**
- `linkage_observation`：仍为 0 行（C 阶段未开始）
- `outcome`：**8189 行 / 2455 信号**（2026-12-24 16:19 按修复后口径重算；旧 7161 行已删，修复前快照 `runtime/research/research.db.bak-20261224-before-outcome-fix`，28,770,304 字节）。服务交易日 09:35 回填最近 4 个完整日、当天 15:00 收盘后结算当天。事件级 baseline 见 `docs/OUTCOME_BASELINE_2026-12-24.md`（v2 口径，旧数字作废）

### 无效样本标记规则（`scripts/mark-invalid-signals.mjs`）

| 原因 | 行数 |
|---|---|
| non-trading-session | 189 |
| duplicate-slot | 135 |
| non-trading-session;duplicate-slot | 54 |
| non-trading-session;not-a-trade-date | 54 |
| non-trading-session;not-a-trade-date;duplicate-slot | 54 |

**只标记不删除**：原始行与数值未改动。回滚：`UPDATE signal_ledger SET valid=1, invalid_reason=NULL;`
统计时必须带 `WHERE valid=1`，且按 `rule_version` 分层。

---

## 五、本次修复的四个 P0

| 编号 | 问题 | 修复 | 验证 |
|---|---|---|---|
| P0-1 | `signal_id` 用毫秒 `tick-${now}`，同档位不幂等；非交易时段也写账本 | 主键改为 `slot-{date}-{5分钟档位}`；非交易时段/日历未覆盖直接跳过；`research_meta` 同档位去重 | 单测「P0-1 账本幂等」；今日 09:30 档位实测仅 1 套有效行 |
| P0-2 | `flowVeto`/`breadthVeto` 在 null 时求值为 false，「没数据」=「证据通过」 | A 级必须 `evidenceComplete`（主力资金 + 成分广度都在），否则最高 B 并标注 `evidenceMissing` | 单测「P0-2 证据完整性」；同花顺源不再能凭涨幅单独升 A |
| P0-3 | 单板块追高只改 `action` 不改 `grade`，仍以 A 级进 `playbook.do` | 任一映射板块达 `aBoardChase` 即降 C 并移出 opportunities | 单测「P0-3 追高降级」 |
| P0-4 | 交易日判定不用已加载日历；`holidays.json` 缺失；2027 年节假日会被误判为交易日 | `aSession` 优先用 `a_trade_dates`；超出覆盖范围时 `analysisAllowed=false` | 单测「P0-4 交易日日历」；`check-session` 返回 `calendarSource: a_trade_dates` |

---

## 六、运行验证

```
GET /api/health → {"ok":true,"pid":10696,"paused":false}
GET /api/state  → session.calendarSource = "a_trade_dates", analysisAllowed = true
node src/cli.mjs check-session → tradingDay=true, isTrading=true
npm test → 24/24 pass
```

---

## 七、未修项（见 docs/CODE_REVIEW_2026-12-21.md）

P1：本地 CSRF、`readBody` 连接泄漏、`saveTick` O(n²) 写入、`lastSnapshots` 全量读、`maxSnapshots` 零引用、`config.stale` 零引用。
P2：悬空触发器（`NVDA.D`/`MRVL`）、`asiaStocks` 引用不存在主题 id、`09881.HK` probe 不一致、`marketState()` 对 AU/SG 恒返回周末休市、前端 `#sentScore` 死元素。

**在 P0 修完且影子运行满 5–10 个交易日前，不建议推进 C 阶段个股穿透。**
