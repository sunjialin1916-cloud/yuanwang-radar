// 研究账本（阶段 D1）：把 signal_ledger 里的信号落成可验证的 outcome。
// 原则：
//  1) 只用已落盘的 tick 数据，不补数、不猜数；缺 tick 就不生成该 horizon。
//  2) 入场取「信号后下一个 tick」，避免用信号当刻价格（那是决策时刻，不可成交）。
//  3) 基准 = 同刻其他主题等权均值（剔除自身），衡量的是"选主题"而不是"赌大盘"。
//  4) A 股 T+1：30m/60m/close 是研究标签（tradable=0），next_open 才是可交易收益。
//  5) 事件化：同主题同日首次 A/B 记 is_first=1；统计必须按事件聚合，不能按 5 分钟行数。
import fs from 'node:fs';
import path from 'node:path';
import { RESEARCH_DB, RESEARCH_ROOT, initResearchDb } from './ledger.mjs';

export const HORIZONS = ['30m', '60m', 'close', 'next_open'];
export const COST_ASSUMPTION = '双边约0.15%（佣金+印花税+滑点），未从 raw_return 扣减；30m/60m/close 为研究标签（T+1 当日不可卖，tradable=0）';
export const BENCHMARK_KIND = 'cross_section_other_themes';

const round = (v, d = 4) => v == null ? null : Math.round(v * 10 ** d) / 10 ** d;
const retOf = (p0, p1) => ((1 + p1 / 100) / (1 + p0 / 100) - 1) * 100;

// 从 tick 数组构建时间序列：只保留交易时段 tick，按时间升序；每个点保存 themeId -> aPct。
export function buildSeries(ticks) {
  return (ticks || [])
    .filter((t) => t && t.session && t.session.isTrading === true && Number.isFinite(t.at))
    .sort((a, b) => a.at - b.at)
    .map((t) => {
      const m = new Map();
      for (const th of t.analysis?.themes || []) if (th && th.id && th.aPct != null && Number.isFinite(th.aPct)) m.set(th.id, th.aPct);
      return { at: t.at, hhmm: t.hhmm, date: t.date, aPct: m };
    });
}

function pathMfeMae(points, p0, themeId) {
  let mfe = -Infinity; let mae = Infinity;
  for (const p of points) { const v = p.aPct.get(themeId); if (v == null) continue; const r = retOf(p0, v); if (r > mfe) mfe = r; if (r < mae) mae = r; }
  return { mfe: Number.isFinite(mfe) ? round(mfe, 3) : null, mae: Number.isFinite(mae) ? round(mae, 3) : null };
}

// 计算单个信号在各 horizon 的 outcome。返回数组（可能为空）。
// signal: { signal_id, decision_at, theme_id, grade, direction, prompt }
export function computeSignalOutcomes({ signal, series, nextSeries = null }) {
  if (!Array.isArray(series) || !series.length) return [];
  const entryIdx = series.findIndex((s) => s.at > signal.decision_at);
  if (entryIdx < 0) return [];
  const entry = series[entryIdx];
  const p0 = entry.aPct.get(signal.theme_id);
  if (p0 == null) return [];

  const out = [];
  const emit = (horizon, exitIdx, exitPoint, raw, bm, path, tradable) => {
    const { mfe, mae } = pathMfeMae(path, p0, signal.theme_id);
    const rawR = round(raw, 3); const bmR = bm == null ? null : round(bm, 3);
    out.push({
      signal_id: signal.signal_id, horizon, t0: signal.decision_at,
      entry_rule: 'next_tick_after_signal', entry_at: entry.at, entry_price: round(100 * (1 + p0 / 100), 3),
      exit_at: exitPoint.at, exit_price: round(100 * (1 + exitPoint.aPct.get(signal.theme_id) / 100), 3),
      raw_return: rawR, benchmark_return: bmR,
      excess_return: bmR == null ? null : round(rawR - bmR, 3),
      mfe, mae, tradable, cost_assumption: COST_ASSUMPTION,
      data_as_of: exitPoint.at, rule_version: signal.rule_version || null,
      theme_id: signal.theme_id, grade: signal.grade, direction: signal.direction || null,
      prompt: signal.prompt || null, is_first: signal.is_first ? 1 : 0, benchmark_kind: BENCHMARK_KIND,
      computed_at: Date.now(),
    });
  };
  // 同日退出：同刻其他主题等权均值（剔除自身）
  const crossBench = (exitPoint) => {
    const arr = [];
    for (const [id, ep] of entry.aPct) { if (id === signal.theme_id) continue; const xp = exitPoint.aPct.get(id); if (xp != null) arr.push(retOf(ep, xp)); }
    return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
  };

  for (const [horizon, minutes] of [['30m', 30], ['60m', 60]]) {
    const target = entry.at + minutes * 60e3;
    let j = -1; for (let i = entryIdx + 1; i < series.length; i++) { if (series[i].at >= target) { j = i; break; } }
    if (j < 0) continue;
    // 容差 95 分钟：覆盖午休（11:30–13:00）造成的缺口；超过则视为数据缺失，不生成该 horizon
    if (series[j].at - target > 95 * 60e3) continue;
    const exitPoint = series[j];
    if (exitPoint.aPct.get(signal.theme_id) == null) continue;
    emit(horizon, j, exitPoint, retOf(p0, exitPoint.aPct.get(signal.theme_id)), crossBench(exitPoint), series.slice(entryIdx, j + 1), 0);
  }
  // 收盘
  const lastIdx = series.length - 1;
  if (lastIdx > entryIdx && series[lastIdx].aPct.get(signal.theme_id) != null) {
    const exitPoint = series[lastIdx];
    emit('close', lastIdx, exitPoint, retOf(p0, exitPoint.aPct.get(signal.theme_id)), crossBench(exitPoint), series.slice(entryIdx, lastIdx + 1), 0);
  }
  // 次日开盘：aPct 以当日收盘为基准，需乘上收盘涨幅还原成相对昨收
  if (nextSeries && nextSeries.length) {
    const exitPoint = nextSeries[0];
    const closePoint = series[lastIdx];
    const closePct = closePoint.aPct.get(signal.theme_id);
    const nextPct = exitPoint.aPct.get(signal.theme_id);
    if (closePct != null && nextPct != null) {
      const raw = (((1 + nextPct / 100) * (1 + closePct / 100)) / (1 + p0 / 100) - 1) * 100;
      const bms = [];
      for (const [id, ep] of entry.aPct) {
        if (id === signal.theme_id) continue;
        const cp = closePoint.aPct.get(id); const np = exitPoint.aPct.get(id);
        if (cp == null || np == null) continue;
        bms.push((((1 + np / 100) * (1 + cp / 100)) / (1 + ep / 100) - 1) * 100);
      }
      const bm = bms.length ? bms.reduce((a, b) => a + b, 0) / bms.length : null;
      emit('next_open', lastIdx, exitPoint, raw, bm, [...series.slice(entryIdx), exitPoint], 1);
    }
  }
  return out;
}

// 给已存在的 outcome 表补列（CREATE TABLE IF NOT EXISTS 不会加列）。
export function ensureOutcomeSchema(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(outcome)').all().map((c) => c.name));
  const add = (name, type) => { if (!cols.has(name)) db.exec(`ALTER TABLE outcome ADD COLUMN ${name} ${type}`); };
  add('theme_id', 'TEXT'); add('grade', 'TEXT'); add('direction', 'TEXT'); add('prompt', 'TEXT');
  add('is_first', 'INTEGER'); add('benchmark_kind', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_outcome_theme ON outcome(theme_id, horizon)');
}

export function writeOutcomes(db, rows) {
  if (!rows.length) return 0;
  const stmt = db.prepare(`INSERT INTO outcome (signal_id, horizon, t0, entry_rule, entry_at, entry_price, exit_at, exit_price, raw_return, benchmark_return, excess_return, mfe, mae, tradable, cost_assumption, data_as_of, rule_version, computed_at, theme_id, grade, direction, prompt, is_first, benchmark_kind)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(signal_id, horizon) DO UPDATE SET t0=excluded.t0, entry_rule=excluded.entry_rule, entry_at=excluded.entry_at, entry_price=excluded.entry_price, exit_at=excluded.exit_at, exit_price=excluded.exit_price, raw_return=excluded.raw_return, benchmark_return=excluded.benchmark_return, excess_return=excluded.excess_return, mfe=excluded.mfe, mae=excluded.mae, tradable=excluded.tradable, cost_assumption=excluded.cost_assumption, data_as_of=excluded.data_as_of, rule_version=excluded.rule_version, computed_at=excluded.computed_at, theme_id=excluded.theme_id, grade=excluded.grade, direction=excluded.direction, prompt=excluded.prompt, is_first=excluded.is_first, benchmark_kind=excluded.benchmark_kind`);
  let n = 0;
  for (const r of rows) {
    stmt.run(r.signal_id, r.horizon, r.t0, r.entry_rule, r.entry_at, r.entry_price, r.exit_at, r.exit_price, r.raw_return, r.benchmark_return, r.excess_return, r.mfe, r.mae, r.tradable, r.cost_assumption, r.data_as_of, r.rule_version, r.computed_at, r.theme_id, r.grade, r.direction, r.prompt, r.is_first, r.benchmark_kind);
    n++;
  }
  return n;
}

// 读 tick 文件目录，返回 date -> ticks
export function loadTicksByDate(ticksDir = path.join(RESEARCH_ROOT, '..', 'data', 'ticks')) {
  const out = new Map();
  let files = [];
  try { files = fs.readdirSync(ticksDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort(); } catch { return out; }
  for (const f of files) {
    try { const j = JSON.parse(fs.readFileSync(path.join(ticksDir, f), 'utf8')); out.set(f.slice(0, 10), j.ticks || []); } catch { /* skip corrupted */ }
  }
  return out;
}

// 计算指定日期的 outcome 行（不写库）。is_first 按 (theme, grade) 取当日最早一条。
export function computeForDate({ db, date, ticksByDate }) {
  const series = buildSeries(ticksByDate.get(date));
  if (!series.length) return { rows: [], skipped: 'no-trading-ticks' };
  const dates = [...ticksByDate.keys()].sort();
  const nextDate = dates.find((d) => d > date);
  const nextSeries = nextDate ? buildSeries(ticksByDate.get(nextDate)) : null;
  const signals = db.prepare("SELECT signal_id, decision_at, theme_id, grade, direction, prompt, rule_version FROM signal_ledger WHERE trade_date=? AND valid=1 AND grade IN ('A','B') ORDER BY decision_at, signal_id").all(date);
  const seen = new Set();
  const rows = [];
  for (const s of signals) {
    const key = `${s.theme_id}|${s.grade}`;
    const is_first = !seen.has(key); if (is_first) seen.add(key);
    const sig = { ...s, is_first };
    rows.push(...computeSignalOutcomes({ signal: sig, series, nextSeries }));
  }
  return { rows, signals: signals.length };
}

export function summarize(rows) {
  const out = {};
  for (const grade of ['A', 'B']) {
    out[grade] = {};
    for (const h of HORIZONS) {
      const ev = rows.filter((r) => r.grade === grade && r.horizon === h && r.is_first === 1);
      const all = rows.filter((r) => r.grade === grade && r.horizon === h);
      const stat = (arr) => {
        const v = arr.map((r) => r.excess_return).filter((x) => x != null);
        if (!v.length) return null;
        const mean = v.reduce((a, b) => a + b, 0) / v.length;
        return { n: arr.length, excess_mean: +mean.toFixed(3), win: +(v.filter((x) => x > 0).length / v.length * 100).toFixed(1), raw_mean: +(arr.reduce((a, r) => a + (r.raw_return ?? 0), 0) / arr.length).toFixed(3) };
      };
      // 方向拆分：B 级里「偏强·仅观察」与「弱·回避」含义相反，必须分开统计
      out[grade][h] = {
        event: stat(ev), rows: stat(all),
        bullish: stat(ev.filter((r) => r.direction === 'bullish')),
        bearish: stat(ev.filter((r) => r.direction === 'bearish')),
      };
    }
  }
  return out;
}

export { RESEARCH_DB, RESEARCH_ROOT };
