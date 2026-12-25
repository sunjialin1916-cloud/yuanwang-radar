// 日线数据层：为「A股板块 × 海外标的」联动计算提供日线收盘价。
// 数据源：东方财富 push2his kline（不需要 Key）。板块用 `90.BKxxxx`，海外指数/个股用 `100.*`/`105.*`/`106.*`。
// 设计约束：
//  1) 只缓存原始收盘价，不在缓存里做任何计算，便于事后复核与重算。
//  2) 缓存按 secid 一个文件，带 fetchedAt；默认 6 小时内复用，避免重复请求被限流。
//  3) 拉不到就返回 null 并带上 reason，不猜数、不用别的标的冒充。
import fs from 'node:fs';
import { shParts, toMin } from '../lib/time.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const KLINE_ROOT = path.join(ROOT, 'runtime', 'data', 'kline');
const CACHE_HOURS = 6;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const EM_UT = 'fa5fd1943c7b386f172d6893dbfba10b';

// 明确的口径替代表。东财没有这些指数的日线，或代码形态对不上，就用可交易代理并留下 note。
// 只要用了代理就必须在库里留下 trace（note），不能静默替换。
export const SECID_ALIASES = {
  '^SOX': { secid: '105.SMH', note: '费城半导体无日线，代理 VanEck 半导体 ETF(SMH)' },
  '^NDX': { secid: '100.NDX' },
  '^DJI': { secid: '100.DJIA' },
  '^GSPC': { secid: '100.SPX' },
  '^N225': { secid: '100.N225' },
  '^KS11': { secid: '100.KS11' },
  '^TWII': { secid: '100.TWII' },
  '^HSI': { secid: '100.HSI' },
  '^HSCEI': { secid: '100.HSCEI' },
  '^HSTECH': { secid: '124.HSTECH' },
  '^FTSE': { secid: '100.FTSE' },
  '^GDAXI': { secid: '100.GDAXI' },
  '^FCHI': { secid: '100.FCHI' },
  // 期货没有日线：用对应现货指数或 ETF 代理，note 里必须写清。
  'NQ=F': { secid: '100.NDX', note: '纳指期货无日线，代理纳斯达克100指数' },
  'ES=F': { secid: '100.SPX', note: '标普期货无日线，代理标普500指数' },
  'YM=F': { secid: '100.DJIA', note: '道指期货无日线，代理道琼斯工业指数' },
  'HSI=F': { secid: '100.HSI', note: '恒指期货无日线，代理恒生指数' },
  'DX=F': { secid: '100.UDI', note: '美元指数' },
  'GC=F': { secid: '107.GLD', note: 'COMEX黄金无日线，代理黄金 ETF(GLD)' },
  'SI=F': { secid: '107.SLV', note: 'COMEX白银无日线，代理白银 ETF(SLV)' },
  'CL=F': { secid: '107.USO', note: 'NYMEX原油无日线，代理原油 ETF(USO)' },
  'HG=F': { secid: '107.CPER', note: 'COMEX铜无日线，代理铜 ETF(CPER)' },
};

// 配置里标的分散在多个数组，这里统一摊平，供 resolvePeer 查 probe。
export function flattenInstruments(cfg) {
  const keys = ['indices', 'commodities', 'usStocks', 'asiaStocks', 'twStocks', 'hkStocks', 'euStocks'];
  const out = [];
  for (const k of keys) for (const it of cfg?.[k] || []) out.push(it);
  return out;
}

const memo = new Map();

function cachePath(secid) {
  return path.join(KLINE_ROOT, `${String(secid).replace(/[^\w.-]/g, '_')}.json`);
}

export function readCache(secid, { now = Date.now(), cacheHours = CACHE_HOURS } = {}) {
  try {
    const j = JSON.parse(fs.readFileSync(cachePath(secid), 'utf8'));
    if (!j || !Array.isArray(j.bars) || !j.bars.length) return null;
    if (!Number.isFinite(j.bars[0].open)) return null; // 旧缓存没有开盘价，视为未命中
    if (now - (j.fetchedAt || 0) > cacheHours * 3600e3) return null;
    return j;
  } catch { return null; }
}

function writeCache(secid, payload) {
  fs.mkdirSync(KLINE_ROOT, { recursive: true });
  fs.writeFileSync(cachePath(secid), JSON.stringify(payload));
}

// 板块代码 → 东财 secid。BKxxxx 属于市场 90。
export function boardSecid(code) {
  const c = String(code || '').trim();
  if (!c) return null;
  if (/^\d+\./.test(c)) return c;
  return /^BK\d+$/i.test(c) ? `90.${c.toUpperCase()}` : null;
}

// 把配置里的标的代码（NVDA / ^NDX / 005930.KS …）解析成东财 secid。
// 顺序：别名表 → 配置 probe（`100.xxx` 直接可用）→ 东财搜索接口。
export async function resolvePeer(code, { instruments = [], fetchImpl = fetch } = {}) {
  const key = String(code || '').trim();
  if (!key) return { code: key, secid: null, reason: 'empty-code' };
  if (memo.has(key)) return memo.get(key);
  let out;
  const alias = SECID_ALIASES[key];
  if (alias) out = { code: key, secid: alias.secid, note: alias.note || null, resolvedBy: 'alias' };
  else {
    const inst = instruments.find((i) => i.id === key);
    const probe = inst?.probe;
    if (probe && /^\d{2,3}\.[\w.]+$/.test(probe)) out = { code: key, secid: probe, name: inst.name, resolvedBy: 'config' };
    else if (probe && /^gb:/i.test(probe)) out = await searchSecid(probe.slice(3), fetchImpl).then((r) => ({ ...r, code: key }));
    else out = await searchSecid(key, fetchImpl);
  }
  memo.set(key, out);
  return out;
}

async function searchSecid(code, fetchImpl = fetch) {
  const bare = code.replace(/\.(KS|TW|T|HK|L|PA|DE|SW)$/i, '');
  const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(bare)}&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=20`;
  try {
    const r = await fetchImpl(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const rows = j?.QuotationCodeTable?.Data || [];
    const want = (code.match(/\.(KS|TW|T)$/i) || [])[1]?.toUpperCase();
    // 同名标的多市场：优先精确匹配代码，再按后缀对应的市场过滤，最后取美股。
    const exact = rows.filter((x) => String(x.Code).toUpperCase() === bare.toUpperCase());
    const pool = exact.length ? exact : rows;
    const pick = want
      ? pool.find((x) => String(x.MktNum) === ({ KS: '105', TW: '104', T: '101' }[want] || '')) || pool[0]
      : pool.find((x) => ['105', '106', '107'].includes(String(x.MktNum))) || pool[0];
    if (!pick?.QuoteID) return { code, secid: null, reason: 'not-found' };
    return { code, secid: pick.QuoteID, name: pick.Name, market: pick.JYS, resolvedBy: 'suggest' };
  } catch (e) {
    return { code, secid: null, reason: `suggest-failed:${String(e.message || e).slice(0, 80)}` };
  }
}

// 拉日线收盘（前复权）。返回 { secid, name, bars:[{date:'YYYY-MM-DD', close}], fetchedAt, note }
export async function fetchDaily(secid, { days = 160, now = Date.now(), cacheHours = CACHE_HOURS, force = false, fetchImpl = fetch } = {}) {
  if (!secid) return null;
  if (!force) {
    const hit = readCache(secid, { now, cacheHours });
    if (hit) return hit;
  }
  const end = new Date(now);
  const beg = new Date(now - Math.max(days, 120) * 24 * 3600e3);
  const fmt = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  // 盘中调用（如手动「立即重算」）时今天的日线还没收盘，close 是现价；
  // 把它喂进相关性会把未完成的当天当成完成日，所以 15:05（A股收盘后）之前剔除当天 bar。
  const { date: shToday, hhmm: shHhmm } = shParts(new Date(now));
  const todayFinal = toMin(shHhmm) >= 905;
  const trimPartial = (list) => list.filter((b) => b.date < shToday || (b.date === shToday && todayFinal));
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?ut=${EM_UT}&secid=${encodeURIComponent(secid)}`
    + `&klt=101&fqt=1&beg=${fmt(beg)}&end=${fmt(end)}&fields1=f1,f2,f3&fields2=f51,f52,f53`;
  // 东财偶发限流/连接重置：只对网络层错误与 5xx 重试，rc 类业务错误（无此标的）不重试。
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 400 * attempt));
    try {
      const r = await fetchImpl(url, { headers: { 'user-agent': UA, referer: 'https://quote.eastmoney.com/' }, signal: AbortSignal.timeout(12000) });
      if (r.status >= 500) { lastErr = new Error(`http-${r.status}`); continue; }
      const j = await r.json();
      const klines = j?.data?.klines;
    if (!Array.isArray(klines) || !klines.length) return { secid, name: j?.data?.name || null, bars: [], fetchedAt: now, reason: `no-bars:rc=${j?.rc}` };
    const parsed = klines.map((s) => { const [date, open, close] = String(s).split(','); return { date, open: Number(open), close: Number(close) }; })
      .filter((b) => b.date && Number.isFinite(b.close) && b.close > 0)
      .sort((a, b) => (a.date < b.date ? -1 : 1));
    const bars = trimPartial(parsed);
    const payload = { secid, name: j?.data?.name || null, bars, fetchedAt: now };
    if (bars.length) writeCache(secid, payload);
    return payload;
    } catch (e) { lastErr = e; }
  }
  return { secid, name: null, bars: [], fetchedAt: now, reason: `fetch-failed:${String(lastErr?.message || lastErr || 'unknown').slice(0, 80)}` };
}

// 开盘跳空序列（%）：open(T) / close(T-1) - 1。这才是「昨夜外围 → 今日A股」的传导通道。
export function toGapReturns(bars) {
  const out = new Map();
  for (let i = 1; i < (bars || []).length; i++) {
    const prev = bars[i - 1].close; const o = bars[i].open;
    if (!(prev > 0) || !(o > 0)) continue;
    out.set(bars[i].date, ((o / prev) - 1) * 100);
  }
  return out;
}

// 日内收益序列（%）：close(T) / open(T) - 1。用来检验「高开之后是延续还是回吐」。
export function toIntradayReturns(bars) {
  const out = new Map();
  for (const b of bars || []) {
    if (!(b.open > 0) || !(b.close > 0)) continue;
    out.set(b.date, ((b.close / b.open) - 1) * 100);
  }
  return out;
}

// 收盘价序列 → 日收益率序列（%）。首日没有收益率，直接跳过。
export function toReturns(bars) {
  const out = new Map();
  for (let i = 1; i < (bars || []).length; i++) {
    const p0 = bars[i - 1].close; const p1 = bars[i].close;
    if (!(p0 > 0) || !(p1 > 0)) continue;
    out.set(bars[i].date, ((p1 / p0) - 1) * 100);
  }
  return out;
}

// 对齐两条收益率序列的交集日期（升序）。只取同时有数据的日期，不做插值、不做补齐。
export function alignReturns(aMap, bMap) {
  const dates = [...aMap.keys()].filter((d) => bMap.has(d)).sort();
  return { dates, a: dates.map((d) => aMap.get(d)), b: dates.map((d) => bMap.get(d)) };
}

// 时区错配修正：A股 T 日收盘（北京 15:00）早于美股 T 日收盘（北京 T+1 04:00/05:00），
// 所以「昨夜外围 → 今日A股」的传导在数据上应表达为 A股(T) 对 peer(T-1)，把 peer 序列整体后移一位。
// 不做这一步，同日对齐测到的是「A股领先美股」，方向是反的。
export function shiftPeer(aligned, lag = 1) {
  if (!lag) return aligned;
  const n = aligned.dates.length;
  if (n <= lag) return { dates: [], a: [], b: [] };
  return {
    dates: aligned.dates.slice(lag),
    a: aligned.a.slice(lag),
    b: aligned.b.slice(0, n - lag),
  };
}
