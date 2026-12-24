#!/usr/bin/env node
// 回填/增量计算 outcome：把 signal_ledger 里的 A/B 信号落成可验证的收益标签。
// 用法：
//   node scripts/outcome.mjs                     # dry-run，打印事件级统计（仅完整交易日）
//   node scripts/outcome.mjs --apply             # 写入 research.db 的 outcome 表
//   node scripts/outcome.mjs --dates 2026-12-21  # 只处理指定日期（逗号分隔）
//   node scripts/outcome.mjs --all-days          # 统计时包含不完整交易日（12-17/12-18/进行中的今天）
//   node scripts/outcome.mjs --json              # 输出 JSON
import { initResearchDb } from '../src/research/ledger.mjs';
import { computeForDate, ensureOutcomeSchema, loadTicksByDate, summarize, writeOutcomes, HORIZONS } from '../src/research/outcome.mjs';

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const JSON_OUT = argv.includes('--json');
const ALL_DAYS = argv.includes('--all-days');
const datesArg = (() => { const i = argv.indexOf('--dates'); return i >= 0 ? (argv[i + 1] || '').split(',').map((s) => s.trim()).filter(Boolean) : null; })();

// 一个完整交易日应有 48 个 5 分钟档位（09:30-11:30、13:00-15:00）；>=40 视为完整。
// 12-17 只有 3 个手工调试 tick、12-18 缺上午、今天在进行中，都不算完整交易日。
const FULL_DAY_MIN_TICKS = 40;

const db = initResearchDb();
try {
  ensureOutcomeSchema(db);
  const ticksByDate = loadTicksByDate();
  const allDates = [...ticksByDate.keys()].sort();
  const targets = datesArg && datesArg.length ? datesArg : allDates;
  const perDate = {}; const rowsByDate = new Map();
  for (const date of targets) {
    if (!ticksByDate.has(date)) { perDate[date] = { skipped: 'no-tick-file' }; continue; }
    const tradingTicks = (ticksByDate.get(date) || []).filter((t) => t.session && t.session.isTrading === true).length;
    const r = computeForDate({ db, date, ticksByDate });
    const rows = r.rows || [];
    perDate[date] = { signals: r.signals ?? 0, rows: rows.length, tradingTicks, fullDay: tradingTicks >= FULL_DAY_MIN_TICKS, skipped: r.skipped || null };
    rowsByDate.set(date, rows);
    if (APPLY && rows.length) writeOutcomes(db, rows);
  }
  const fullDates = targets.filter((d) => perDate[d].fullDay);
  const statDates = ALL_DAYS ? targets : fullDates;
  const allRows = statDates.flatMap((d) => rowsByDate.get(d) || []);
  const summary = summarize(allRows);
  const perDateSummary = {};
  for (const d of targets) { if (rowsByDate.has(d)) perDateSummary[d] = summarize(rowsByDate.get(d) || []); }

  if (JSON_OUT) {
    console.log(JSON.stringify({ mode: APPLY ? 'apply' : 'dry-run', fullDayMinTicks: FULL_DAY_MIN_TICKS, perDate, summaryDates: statDates, summary, perDateSummary }, null, 1));
  } else {
    console.log(`[outcome] mode=${APPLY ? 'apply' : 'dry-run'}  dates=${targets.length}  rows=${[...rowsByDate.values()].reduce((s, r) => s + r.length, 0)}`);
    for (const d of targets) console.log(' ', d, JSON.stringify(perDate[d]));
    console.log(`\n事件级（is_first=1，同主题同日首次）— 仅完整交易日：${statDates.join(', ') || '无'}`);
    console.log('excess_return 相对同刻其他主题等权均值（已剔除自身）：');
    const fmt = (s) => s ? `n=${String(s.n).padStart(3)}  excess=${s.excess_mean >= 0 ? '+' : ''}${s.excess_mean}%  win=${s.win}%  raw=${s.raw_mean >= 0 ? '+' : ''}${s.raw_mean}%` : '—';
    for (const grade of ['A', 'B']) {
      for (const h of HORIZONS) {
        const s = summary[grade]?.[h];
        if (!s || !s.event) continue;
        console.log(`  ${grade} ${h.padEnd(10)} ${fmt(s.event)}`);
        if (grade === 'B' && (s.bullish || s.bearish)) {
          if (s.bullish) console.log(`     · 偏多(仅观察)  ${fmt(s.bullish)}`);
          if (s.bearish) console.log(`     · 偏空(弱·回避) ${fmt(s.bearish)}`);
        }
      }
    }
    if (!APPLY) console.log('\n这是 dry-run，未写库。确认后加 --apply。');
  }
} finally { db.close(); }
