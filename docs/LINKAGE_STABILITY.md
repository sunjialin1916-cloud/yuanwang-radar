# 主题联动稳定性（20日 / 60日）落地记录

**结论：隔夜外围主题与 A 股映射板块的「联动」主要是跳空传导，不是日内同步。**
2026-12-24 首次全量实算（27 个主题、2165 行观测）：**隔夜通道 19/27 个主题 20 日与 60 日双窗口显著同向**，其余 8 个样本不足或相关性不达标。

## 三条通道的实证区别

同一对标的用三种口径算相关性，差异极大（以 `BK1134` vs 泊飞/NVDA/^SOX/^NDX 为例）：

| 口径 | 定义 | 典型 r | 解读 |
|---|---|---|---|
| **隔夜传导 overnight** | 昨日外围涨跌 → 今日 A 股开盘跳空（open/prevClose−1） | 0.59 ~ 0.80（p≈0） | 昨夜外盘决定今日开盘缺口，**这是唯一该用来判断「能不能跟随」的通道** |
| **日内兑现 intraday** | 开盘 → 收盘（close/open−1） | 0.01 ~ −0.29（弱负） | 开盘之后系统性回吐；负相关越强越要防「高开兑现」，不能追高 |
| **同日共振 daily** | 两地当日收盘涨跌 | 0.17 ~ 0.40（弱） | 时区错位（A 股 15:00 收盘早于美股 T+1 04:00）混了信息，仅作背景 |

因此：**判定「联动是否达标」必须用隔夜口径**；用日收益算出来的弱相关是口径错误，不是真的不联动。这正是用户直觉「昨日美股涨完今天反而跌」的统计证据。

## 判定规则（`v2.2-evidence-gate-slot-idempotent+linkage-v1`）

| 口径 | 窗口 | 最少样本 | 最小 |r| | 最大 p | 是否要求同向 |
|---|---|---|---|---|
| overnight | 20 日 | 15 | 0.50 | 0.05 | 是 |
| overnight | 60 日 | 45 | 0.45 | 0.05 | 是 |
| intraday | 20 日 | 15 | 0.30 | 0.10 | 否（只看强度，另标 fade） |
| intraday | 60 日 | 45 | 0.25 | 0.10 | 否 |
| daily | 20 日 | 15 | 0.45 | 0.10 | 是 |
| daily | 60 日 | 45 | 0.40 | 0.10 | 是 |

- **稳定（stable）**：20 日与 60 日**都**通过；**观察（observe-only）**：只有一个窗口通过；**样本不足**：n 没到；**未达标**：都不显著；**翻转（unstable-flip）**：两窗口都够大但方向相反。
- 每个「主题 × A股板块 × 外围标的」只有两个窗口各一行，共 4 行/口径；p 值用 t 检验双尾，`r=0.5, n=20 → p=0.0248` 已对表。
- 数据口径：东财 `push2his` 日线 `klt=101`，前复权 `fqt=1`；A 股 T 日对外围 T−1 日（`shiftPeer` 滞后一位），避免测成「A 股领先美股」。
- 无日线标的用代理并标注：费城半导体 SOX 无日线 → `SMH`；纳指期货 `NQ=F` → `^NDX`；标普/道指/恒指期货 → 对应现货指数；黄金/白银/原油/铜 → `GLD/SLV/USO/CPER`。

## 首跑结果（2026-12-24）

- 行数 2165（三口径：隔夜 735、日内、同日）；耗时 ~3.4s。
- **隔夜稳定 19 个主题**：ai_compute, cpo, server, storage, semicap, wafer, hbm, cowos, ai_power, ai_end, cpu, asic, ai_app, us_fin, gold, copper, oil, china_adr, eu_tech。
- 未稳定 8 个：apple_chain（最佳 `BK0666~AAPL` r=0.140）、battery（`BK0968~TSLA` r=0.567，只差 20 日窗口）、biotech（`BK0727~09926.HK` r=0.120）、china_proxy（`BK0474~HSI=F` r=−0.168）、defense（`BK0480~^N225` r=−0.289）、ev（`BK0481~TSLA` r=0.589，仅 60 日达标）、hk_platform（`BK0447~09988.HK` r=−0.169）、robot（`BK1237~TSLA` r=0.566，仅 60 日达标）。
- 解析/日线失败 4 项（配置未擅自改，待确认）：`server NVDA.D` 代码异常（not-found）、`storage/hbm 000660.KS`（东财返回 no-bars，SK海力士需换数据源或代理）、`china_proxy CHA50CFD`（富时A50期货，not-found）。
- 稳定对数 top5：ai_compute 16、cpu 12、semicap 12、cpo 10、server 9。

## 使用方式

```bash
npm run linkage -- --date 2026-12-24 --apply     # 计算并写入 linkage_observation
npm run linkage -- --summary                      # 读库打印每主题总结
```

- 服务每交易日 15:30 后自动跑一次（`state.lastLinkageDate` 防重复）；看板新增「**联动稳定性**」tab，三口径可切换。
- 接口：`GET /api/linkage?metric=overnight|intraday|daily&date=&theme=`，返回 `themes[]`（每主题 `stablePass/stableCount/pairs[].windows`）与 `briefs[]`。

## 注意（未做/限制）

- 东财 `push2his` 偶发 `fetch failed`（疑似限流），已在 `fetchDaily` 加 3 次退避重试；仍可能整批缺数据，失败时不会写库也不会记日期，下一轮重试。
- 联动只做观测与分类，**尚未接入评分引擎做加减分**；是否、以及怎么用它调整主题强度，等更多交易日样本（至少 20 个交易日）后再定，避免拿 1 天统计过拟合。
- 未覆盖港股/日股的跨时区映射评估，海外标的统一按 T−1 对齐。
