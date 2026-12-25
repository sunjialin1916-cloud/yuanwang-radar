// C 阶段：A股板块 × 海外标的的中长周期联动观测。
// 目的：回答「20日/60日联动里至少有一个窗口稳定达标，这些你记录吗」——把相关性做成可查询、可复核的表，
// 而不是靠盘中一两根 K 线的直觉。本模块只做观测与归档，不参与当日评级打分。
//
// 三个口径（同一对标的、同一窗口各算一次；分别落库，不混在一列里）：
//  - overnight：A股 T 日开盘跳空 vs 海外 T-1 日收益。这才是「昨夜外围 → 今日A股」的传导通道。
//  - intraday ：A股 T 日 开→收 收益 vs 海外 T-1 日收益。检验高开是延续还是回吐（负值=兑现回吐）。
//  - daily    ：A股 T 日 收→收 收益 vs 海外 T 日 收益（同日共振；注意时间上 A股 领先美股约 14 小时）。
//
// 口径细节：
//  - 收益一律为百分比；两边取同一交易日交集，不插值、不补齐。
//  - 相关性 = Pearson r；显著性用双尾 t 检验，t = r*sqrt((n-2)/(1-r^2))。
//  - beta = cov(A股, 海外) / var(海外)：海外动 1%，A股 同向期望动 beta%。
//  - stable_pass 只由 overnight 决定：隔夜通道达标才算「这对映射真的联动」。
//    intraday 显著为负只是「高开回吐」的证据，不算联动失败，单独标记 fade。
import { config as defaultConfig } from '../config.mjs';
import { RULE_VERSION, initResearchDb } from './ledger.mjs';
import {
  boardSecid, resolvePeer, fetchDaily, toReturns, toGapReturns, toIntradayReturns,
  alignReturns, shiftPeer, flattenInstruments,
} from './kline.mjs';

export const LINKAGE_RULE_VERSION = `${RULE_VERSION}+linkage-v1`;

// 每个口径自己的门槛：隔夜通道最稳，门槛最高；日内噪声大，门槛放低只看方向。
export const LINKAGE_DEFAULTS = {
  metrics: [
    { key: 'overnight', label: '隔夜传导', useSign: true, windows: [{ len: 20, minN: 15, minAbsCorr: 0.5, maxP: 0.05 }, { len: 60, minN: 45, minAbsCorr: 0.45, maxP: 0.05 }] },
    { key: 'intraday', label: '日内延续/回吐', useSign: false, windows: [{ len: 20, minN: 15, minAbsCorr: 0.3, maxP: 0.1 }, { len: 60, minN: 45, minAbsCorr: 0.25, maxP: 0.1 }] },
    { key: 'daily', label: '同日共振', useSign: true, windows: [{ len: 20, minN: 15, minAbsCorr: 0.45, maxP: 0.1 }, { len: 60, minN: 45, minAbsCorr: 0.4, maxP: 0.1 }] },
  ],
  fadeCorrThreshold: -0.2, // intraday r 低于此值且有显著性 → 标记「高开回吐」
  minAbsCorrForFlip: 0.3,
  dataVersion: 'em-push2his-klt101-fqt1-lag1',
};

// ---------- 纯统计函数（可单测，不碰网络） ----------
export function mean(xs) {
  if (!xs.length) return NaN;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function stdev(xs) {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}

export function pearson(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return NaN;
  const ma = mean(a.slice(0, n)); const mb = mean(b.slice(0, n));
  let cov = 0; let va = 0; let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - ma; const db = b[i] - mb;
    cov += da * db; va += da * da; vb += db * db;
  }
  if (!(va > 0) || !(vb > 0)) return NaN;
  return cov / Math.sqrt(va * vb);
}

export function betaOf(a, b) {
  const n = Math.min(a.length, b.length);
  if (n < 3) return NaN;
  const ma = mean(a.slice(0, n)); const mb = mean(b.slice(0, n));
  let cov = 0; let vb = 0;
  for (let i = 0; i < n; i++) { const db = b[i] - mb; cov += (a[i] - ma) * db; vb += db * db; }
  return vb > 0 ? cov / vb : NaN;
}

function lgamma(z) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let x = z; let y = z; let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < 6; j++) ser += c[j] / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

// 不完全 beta 函数（Numerical Recipes 连分式），只为把 t 统计量换成双尾 p 值。
function betacf(a, b, x) {
  const FPMIN = 1e-300; const EPS = 3e-16;
  const qab = a + b; const qap = a + 1; const qam = a - 1;
  let c = 1; let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d; let h = d;
  for (let m = 1; m <= 200; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; const del = d * c; h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

export function betai(a, b, x) {
  if (!(x > 0)) return 0;
  if (x >= 1) return 1;
  const lbeta = lgamma(a) + lgamma(b) - lgamma(a + b);
  const bt = Math.exp(a * Math.log(x) + b * Math.log(1 - x) - lbeta);
  if (x < (a + 1) / (a + b + 2)) return (bt * betacf(a, b, x)) / a;
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

// 双尾 p 值：自由度为 n-2 的 t 分布。
export function corrPValue(r, n) {
  if (!Number.isFinite(r) || n < 3) return NaN;
  if (Math.abs(r) >= 1) return 0;
  const df = n - 2;
  const t2 = (r * r * df) / (1 - r * r);
  return betai(df / 2, 0.5, df / (df + t2));
}

// ---------- 单窗口判定 ----------
// useSign=true 时要求相关方向与主题 direction 一致；useSign=false 时只要求强度（两尾）。
export function classifyWindow(corr, p, n, rule, { direction = 'positive', useSign = true } = {}) {
  const { minN, minAbsCorr, maxP } = rule;
  if (!Number.isFinite(corr) || n < minN) return { state: 'insufficient', pass: false, reason: `样本不足 n=${n}<${minN}` };
  if (Math.abs(corr) < minAbsCorr) return { state: 'weak-link', pass: false, reason: `|r|=${Math.abs(corr).toFixed(3)}<${minAbsCorr}` };
  if (!Number.isFinite(p) || p > maxP) return { state: 'not-significant', pass: false, reason: `p=${Number.isFinite(p) ? p.toFixed(4) : 'NaN'}>${maxP}` };
  if (useSign) {
    const wantSign = direction === 'negative' ? -1 : 1;
    if (Math.sign(corr) !== wantSign) return { state: 'sign-conflict', pass: false, reason: `方向与主题相反 r=${corr.toFixed(3)}` };
  }
  return { state: 'pass', pass: true, reason: `n=${n} r=${corr.toFixed(3)} p=${p.toFixed(4)}` };
}

// 两个窗口 → 该口径下的结论
export function classifyTheme(w20, w60, { minAbsCorrForFlip = 0.3 } = {}) {
  const pass20 = !!w20?.pass; const pass60 = !!w60?.pass;
  let state;
  if (pass20 && pass60) state = 'stable';
  else if (pass20 || pass60) state = 'observe-only';
  else if (w20?.state === 'insufficient' && w60?.state === 'insufficient') state = 'insufficient';
  else state = 'not-linked';
  const r20 = w20?.corr; const r60 = w60?.corr;
  const flip = Number.isFinite(r20) && Number.isFinite(r60) && r20 * r60 < 0
    && Math.abs(r20) >= minAbsCorrForFlip && Math.abs(r60) >= minAbsCorrForFlip;
  if (flip && state !== 'stable') state = 'unstable-flip';
  return { state, pass20, pass60, stablePass: pass20 && pass60, observeOnly: (pass20 || pass60) && !(pass20 && pass60), flip };
}

// ---------- 取数 + 计算 ----------
function tailWindow(aligned, len) {
  const n = aligned.dates.length;
  if (n < 3) return { dates: [], a: [], b: [] };
  const take = Math.min(len, n);
  return { dates: aligned.dates.slice(n - take), a: aligned.a.slice(n - take), b: aligned.b.slice(n - take) };
}

const percents = (met) => ({
  overnight: toGapReturns, intraday: toIntradayReturns, daily: toReturns,
}[met] || toReturns);

export async function computeLinkage({ cfg = defaultConfig, asOf = Date.now(), themes = null, fetchImpl = fetch, days = 200 } = {}) {
  const opts = { ...LINKAGE_DEFAULTS, ...(cfg.linkage || {}) };
  const metrics = opts.metrics || LINKAGE_DEFAULTS.metrics;
  const instruments = flattenInstruments(cfg);
  const list = themes ? (Array.isArray(themes) ? themes : [themes]) : cfg.themes || [];
  const rows = [];
  const peerCache = new Map();

  async function peerSeries(code) {
    if (peerCache.has(code)) return peerCache.get(code);
    const res = await resolvePeer(code, { instruments, fetchImpl });
    const out = { code, secid: res.secid, note: res.note || null, market: res.market || null, name: res.name || null, returns: null, reason: res.reason || null, endDate: null };
    if (res.secid) {
      const daily = await fetchDaily(res.secid, { days, now: asOf, fetchImpl });
      if (daily && daily.bars?.length > 1) { out.returns = toReturns(daily.bars); out.name = daily.name || out.name; out.endDate = daily.bars.at(-1).date; }
      else out.reason = daily?.reason || 'no-bars';
    }
    peerCache.set(code, out);
    return out;
  }

  for (const theme of list) {
    const direction = theme.direction === 'negative' ? 'negative' : 'positive';
    for (const board of theme.boards || []) {
      const secid = boardSecid(board);
      const daily = secid ? await fetchDaily(secid, { days, now: asOf, fetchImpl }) : null;
      const havePanel = !!daily && daily.bars?.length > 1;
      const panel = havePanel ? Object.fromEntries(metrics.map((m) => [m.key, percents(m.key)(daily.bars)])) : {};
      for (const code of theme.trigger || []) {
        const peer = await peerSeries(code);
        const base = {
          themeId: theme.id, aCode: board, peerCode: code, peerMarket: peer.market || null,
          dataAsOf: peer.endDate || null, dataVersion: opts.dataVersion, ruleVersion: LINKAGE_RULE_VERSION, note: peer.note,
        };
        if (!havePanel || !peer.returns) {
          const metric = metrics[0];
          rows.push({
            ...base, metric: metric.key, lag: 1, windowLen: metric.windows[0].len, startDate: null, endDate: null, n: 0,
            corr: null, beta: null, p: null, state: !havePanel ? 'no-panel-data' : 'no-peer-data', pass: 0,
            pass20: 0, pass60: 0, stablePass: 0, observeOnly: 0, fade: 0,
            reason: !havePanel ? `板块日线缺失:${daily?.reason || 'empty'}` : `标的解析/日线缺失:${peer.reason || 'empty'}`,
          });
          continue;
        }
        for (const metric of metrics) {
          const lag = metric.key === 'daily' ? 0 : 1;
          const aligned = shiftPeer(alignReturns(panel[metric.key], peer.returns), lag);
          const wins = metric.windows.map((w) => {
            const tw = tailWindow(aligned, w.len);
            const corr = pearson(tw.a, tw.b);
            const p = corrPValue(corr, tw.a.length);
            const cls = classifyWindow(corr, p, tw.a.length, w, { direction, useSign: metric.useSign });
            return { ...w, corr, p, n: tw.a.length, beta: betaOf(tw.a, tw.b), start: tw.dates[0] || null, end: tw.dates.at(-1) || null, ...cls };
          });
          const agg = classifyTheme(wins[0], wins[1], opts);
          const fade = metric.key === 'intraday' && Number.isFinite(wins[1]?.corr)
            && wins[1].corr <= (opts.fadeCorrThreshold ?? -0.2) && Number.isFinite(wins[1]?.p) && wins[1].p <= 0.1 ? 1 : 0;
          for (const w of wins) {
            rows.push({
              ...base, metric: metric.key, lag, windowLen: w.len, startDate: w.start, endDate: w.end, n: w.n,
              corr: Number.isFinite(w.corr) ? w.corr : null, beta: Number.isFinite(w.beta) ? w.beta : null,
              p: Number.isFinite(w.p) ? w.p : null, state: w.state, pass: w.pass ? 1 : 0,
              pass20: agg.pass20 ? 1 : 0, pass60: agg.pass60 ? 1 : 0, stablePass: agg.stablePass ? 1 : 0,
              observeOnly: agg.observeOnly ? 1 : 0, fade,
              reason: `${w.reason}${agg.flip ? '；两窗口方向相反' : ''}`,
            });
          }
        }
      }
    }
  }
  return { asOf, ruleVersion: LINKAGE_RULE_VERSION, dataVersion: opts.dataVersion, rows };
}

// ---------- 落库 ----------
export function recordLinkage(rows, { db = null, tradeDate, init = initResearchDb } = {}) {
  const d = db || init();
  const date = tradeDate || new Date().toISOString().slice(0, 10);
  const stmt = d.prepare(`INSERT INTO linkage_observation (trade_date, theme_id, a_code, peer_code, peer_market, window_len, lag,
    metric, start_date, end_date, n, corr, beta, p_value, state, pass, pass20, pass60, stable_pass, observe_only, fade, reason,
    data_as_of, data_version, rule_version, computed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(trade_date, theme_id, a_code, peer_code, peer_market, window_len, lag, metric, rule_version) DO UPDATE SET
      start_date=excluded.start_date, end_date=excluded.end_date, n=excluded.n, corr=excluded.corr, beta=excluded.beta,
      p_value=excluded.p_value, state=excluded.state, pass=excluded.pass, pass20=excluded.pass20, pass60=excluded.pass60,
      stable_pass=excluded.stable_pass, observe_only=excluded.observe_only, fade=excluded.fade, reason=excluded.reason,
      data_as_of=excluded.data_as_of, data_version=excluded.data_version, computed_at=excluded.computed_at`);
  const now = Date.now();
  let written = 0;
  for (const r of rows) {
    stmt.run(date, r.themeId, r.aCode, r.peerCode, r.peerMarket ?? null, r.windowLen, r.lag ?? 1, r.metric || 'daily',
      r.startDate ?? null, r.endDate ?? null, r.n ?? null, r.corr ?? null, r.beta ?? null, r.p ?? null, r.state ?? null,
      r.pass ?? 0, r.pass20 ?? 0, r.pass60 ?? 0, r.stablePass ?? 0, r.observeOnly ?? 0, r.fade ?? 0, r.reason ?? null,
      r.dataAsOf ?? null, r.dataVersion ?? null, r.ruleVersion || LINKAGE_RULE_VERSION, now);
    written += 1;
  }
  return { date, written, ruleVersion: LINKAGE_RULE_VERSION };
}

// ---------- 查询（给 CLI / API 用） ----------
// 默认只看 overnight：它是「这对映射到底联不联动」的判定口径。
export function summarizeLinkage(db, { tradeDate, themeId = null, metric = 'overnight' } = {}) {
  const date = tradeDate || db.prepare('SELECT MAX(trade_date) d FROM linkage_observation').get()?.d;
  if (!date) return { tradeDate: null, metric, themes: [] };
  const params = [date, metric];
  let sql = 'SELECT * FROM linkage_observation WHERE trade_date = ? AND metric = ?';
  if (themeId) { sql += ' AND theme_id = ?'; params.push(themeId); }
  sql += ' ORDER BY theme_id, a_code, peer_code, window_len DESC';
  const rows = db.prepare(sql).all(...params);
  const byTheme = new Map();
  for (const r of rows) {
    if (!byTheme.has(r.theme_id)) byTheme.set(r.theme_id, new Map());
    const pairs = byTheme.get(r.theme_id);
    const key = `${r.a_code}|${r.peer_code}`;
    if (!pairs.has(key)) {
      pairs.set(key, {
        aCode: r.a_code, peerCode: r.peer_code, peerMarket: r.peer_market, state: r.state,
        stablePass: false, observeOnly: false, windows: {}, note: null,
      });
    }
    const p = pairs.get(key);
    p.windows[r.window_len] = { n: r.n, corr: r.corr, beta: r.beta, p: r.p_value, state: r.state, pass: !!r.pass, reason: r.reason };
    if (r.stable_pass) { p.stablePass = true; p.state = 'stable'; }
    else if (r.observe_only) { p.observeOnly = true; p.state = r.state || p.state; }
  }
  const themes = [...byTheme.entries()].map(([id, pairs]) => {
    const list = [...pairs.values()];
    return {
      themeId: id, pairs: list,
      stablePass: list.some((p) => p.stablePass),
      stableCount: list.filter((p) => p.stablePass).length,
      observeCount: list.filter((p) => !p.stablePass && p.observeOnly).length,
    };
  }).sort((a, b) => Number(b.stablePass) - Number(a.stablePass) || b.stableCount - a.stableCount);
  return { tradeDate: date, metric, themes };
}

// 跨口径速览：某主题的隔夜传导、日内回吐、同日共振三行摘要（给报告用）。
export function linkageBrief(db, { themeId, tradeDate } = {}) {
  const date = tradeDate || db.prepare('SELECT MAX(trade_date) d FROM linkage_observation').get()?.d;
  if (!date || !themeId) return null;
  const rows = db.prepare('SELECT * FROM linkage_observation WHERE trade_date = ? AND theme_id = ?').all(date, themeId);
  if (!rows.length) return null;
  const pick = (metric) => {
    const rs = rows.filter((r) => r.metric === metric && r.window_len === 60 && r.corr !== null);
    if (!rs.length) return { metric, n: 0, corr: null };
    // 取强度最高的一对做代表，避免把 6 对均值当结论。
    const best = rs.reduce((a, b) => (Math.abs(b.corr) > Math.abs(a.corr) ? b : a));
    return { metric, aCode: best.a_code, peerCode: best.peer_code, corr: best.corr, beta: best.beta, p: best.p_value, state: best.state, stable: !!best.stable_pass, fade: !!best.fade };
  };
  const overnight = pick('overnight'); const intraday = pick('intraday'); const daily = pick('daily');
  return {
    themeId, tradeDate: date, overnight, intraday, daily,
    stableCount: rows.filter((r) => r.metric === 'overnight' && r.window_len === 60 && r.stable_pass).length,
    fadeCount: rows.filter((r) => r.metric === 'intraday' && r.fade).length,
  };
}
