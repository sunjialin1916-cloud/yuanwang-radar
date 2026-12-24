#!/usr/bin/env node
// 回填/增量计算 outcome：把 signal_ledger 里的 A/B 信号落成可验证的收益标签。
// 用法：
//   node scripts/outcome.mjs                     # dry-run，按规则版本分层打印事件级统计（仅完整且已收盘交易日）
//   node scripts/outcome.mjs --apply             # 写入 research.db 的 outcome 表（只写完整且已收盘交易日）
//   node scripts/outcome.mjs --dates 2026-12-21  # 只处理指定日期（逗号分隔）
//   node scripts/outcome.mjs --all-days          # 统计时包含不完整/未收盘交易日（只用于诊断，不用于结论）
//   node scripts/outcome.mjs --json              # 输出 JSON
// 口径：30m/60m 跨午休样本在表中保留并标 lunch_crossed=1，但默认汇总只统计 lunch_crossed=0；
//       B 级主口径只统计偏多 watch，偏空 risk 单列；不同 rule_version 不混合。
import { initResearchDb } from '../src/research/ledger.mjs';
import { buildSeries, computeForDate, ensureOutcomeSchema, isClosedTradingDate, loadTicksByDate, summarizeByRule, writeOutcomes, HORIZONS, FULL_DAY_MIN_SLOTS } from '../src/research/outcome.mjs';

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const JSON_OUT = argv.includes('--json');
const ALL_DAYS = argv.includes('--all-days');
const datesArg = (() => { const i = argv.indexOf('--dates'); return i >= 0 ? (argv[i + 1] || '').split(',').map((s) => s.trim()).filter(Boolean) : null; })();

// 完整交易日 = 已收盘 + 规范 5 分钟槽位 >=48（09:30–11:25、13:00–14:55）。重复/额外手工 tick 先按槽位归并。
const FULL_DAY_MIN_TICKS = FULL_DAY_MIN_SLOTS;
const now = Date.now();

const db = initResearchDb();
try {
  ensureOutcomeSchema(db);
  const ticksByDate = loadTicksByDate();
  const allDates = [...ticksByDate.keys()].sort();
  const targets = datesArg && datesArg.length ? datesArg : allDates;
  const perDate = {}; const rowsByDate = new Map();
  for (const date of targets) {
    if (!ticksByDate.has(date)) { perDate[date] = { skipped: 'no-tick-file' }; continue; }
    const rawTicks = ticksByDate.get(date) || [];
    const rawTradingTicks = rawTicks.filter((t) => t.session && t.session.isTrading === true).length;
    const canonicalTicks = buildSeries(rawTicks).length;
    const closed = isClosedTradingDate(date, now);
    const r = computeForDate({ db, date, ticksByDate });
    const rows = r.rows || [];
    const fullDay = closed && canonicalTicks >= FULL_DAY_MIN_TICKS;
    perDate[date] = { signals: r.signals ?? 0, rows: rows.length, rawTradingTicks, tradingTicks: canonicalTicks, duplicatesOrExtras: Math.max(0, rawTradingTicks - canonicalTicks), closed, fullDay, skipped: r.skipped || null };
    rowsByDate.set(date, rows);
    if (APPLY && rows.length && fullDay) writeOutcomes(db, rows);
  }
  const fullDates = targets.filter((d) => perDate[d].fullDay);
  const statDates = ALL_DAYS ? targets.filter((d) => rowsByDate.has(d)) : fullDates;
  const summaryByRule = summarizeByRule(statDates.flatMap((d) => rowsByDate.get(d) || []));
  const perDateSummary = {};
  for (const d of targets) { if (rowsByDate.has(d)) perDateSummary[d] = summarizeByRule(rowsByDate.get(d) || []); }

  if (JSON_OUT) {
    console.log(JSON.stringify({ mode: APPLY ? 'apply' : 'dry-run', fullDayMinTicks: FULL_DAY_MIN_TICKS, now, perDate, summaryDates: statDates, summaryByRule, perDateSummary }, null, 1));
  } else {
    console.log(`[outcome] mode=${APPLY ? 'apply' : 'dry-run'}  dates=${targets.length}  rows=${[...rowsByDate.values()].reduce((s, r) => s + r.length, 0)}`);
    for (const d of targets) console.log(' ', d, JSON.stringify(perDate[d]));
    console.log(`\n事件级（is_first=1，同主题同日首次该级别）— 仅已收盘完整交易日：${statDates.join(', ') || '无'}`);
    console.log('口径：按 rule_version 分层；默认剔除 30m/60m 跨午休；B 级主口径只看偏多 watch；excess 相对同刻其他主题等权均值（剔除自身）。');
    const fmt = (s) => s ? `n=${String(s.n).padStart(3)}  excess=${s.excess_mean >= 0 ? '+' : ''}${s.excess_mean}%  win=${s.win}%  raw=${s.raw_mean >= 0 ? '+' : ''}${s.raw_mean}%` : '—';
    for (const [rv, summary] of Object.entries(summaryByRule)) {
      console.log(`\n规则版本 ${rv}`);
      for (const grade of ['A', 'B']) {
        for (const h of HORIZONS) {
          const s = summary[grade]?.[h];
          if (!s || !s.event) continue;
          console.log(`  ${grade} ${h.padEnd(10)} ${fmt(s.event)}`);
          if (grade === 'B' && (s.bullish || s.bearish)) {
            if (s.bullish) console.log(`     · 偏多(仅观察)  ${fmt(s.bullish)}`);
            if (s.bearish) console.log(`     · 偏空(弱·回避) ${fmt(s.bearish)}`);
          }
          if (s.cross_lunch_count) console.log(`     · 跨午休${h}已从主口径剔除：rows=${s.cross_lunch_count}，事件样本=${s.cross_lunch?.n ?? 0}`);
        }
      }
    }
    if (!APPLY) console.log('\n这是 dry-run，未写库。确认后加 --apply。');
  }
} finally { db.close(); }