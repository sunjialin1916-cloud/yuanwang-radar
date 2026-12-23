// 数据源采集层。每个源独立 try/catch，失败不影响其他源；返回带 asOf/fetchedAt/source/stale 的统一结构。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { parseQuoteTime, shParts, usDst } from './time.mjs';
import { THS_MAIN_INDICES, THS_THEME_INDICES } from '../ths-map.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36';
const num = (v) => { const n = Number(v); return v === undefined || v === null || v === '' || v === '-' || v === '--' || !Number.isFinite(n) ? null : n; };
const round = (v, d = 2) => v == null ? null : Math.round(v * 10 ** d) / 10 ** d;

async function text(url, { enc = 'utf-8', ref = 'https://finance.sina.com.cn/', timeoutMs = 9000, tries = 2, curl = false } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      if (curl) {
        const { execFile } = await import('node:child_process');
        const out = await new Promise((resolve, reject) => execFile('curl.exe', ['-s', '-S', '--compressed', '--max-time', String(Math.ceil(timeoutMs / 1000)), '-A', UA, '-e', ref, url], { maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: timeoutMs + 2000 }, (e, so, se) => e ? reject(new Error(String(se || e.message).slice(0, 200))) : resolve(so)));
        return out;
      }
      // 使用 AbortSignal.timeout 保证 stall 时终止；首次使用需求 UA，失败的重试换短 UA，避免某些源对长 UA 或复用连接异常。
      const ua = i === 0 ? UA : 'Mozilla/5.0';
      const r = await fetch(url, { headers: { 'User-Agent': ua, Referer: ref, Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' }, signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const buf = await r.arrayBuffer();
      return new TextDecoder(enc).decode(buf);
    } catch (e) { last = e; if (i + 1 < tries) await new Promise((r) => setTimeout(r, 350)); }
  }
  throw last;
}
export async function fetchJson(url, opts = {}) {
  const t = await text(url, opts);
  return JSON.parse(t);
}

// ---------- 腾讯行情（日/韩/台/港 + 美股正股兜底） ----------
export function parseTencent(t) {
  const out = {};
  for (const line of t.split(';').map((s) => s.trim()).filter(Boolean)) {
    const m = line.match(/^v_([^=]+)="([^"]*)"/);
    if (!m) continue;
    const code = m[1]; const f = m[2].split('~');
    if (f.length < 35 || !num(f[3])) continue;
    const market = code.slice(0, 2) === 'jp' ? 'JP' : code.slice(0, 2) === 'kr' ? 'KR' : code.startsWith('hk') || code.startsWith('r_hk') ? 'HK' : code.startsWith('us') ? 'US' : 'OTHER';
    out[code] = { code, market, name: f[1], symbol: f[2], price: num(f[3]), prevClose: num(f[4]), open: num(f[5]), chg: num(f[31]), pct: num(f[32]), high: num(f[33]), low: num(f[34]), currency: f[35] || (market === 'JP' ? 'JPY' : market === 'KR' ? 'KRW' : market === 'HK' ? 'HKD' : 'USD'), timeText: f[30] || '', volume: num(f[36]), amount: num(f[37]), turnover: num(f[38]), pe: num(f[39]), rawCount: f.length };
  }
  return out;
}

// ---------- 新浪 gb_（美股：含盘前/盘后或夜盘） ----------
export function parseSinaGb(t) {
  const out = {};
  for (const line of t.split('\n')) {
    const m = line.trim().match(/^var hq_str_gb_(\w+)="(.*?)";?$/);
    if (!m) continue;
    const f = m[2].split(','); if (f.length < 27) continue;
    const price = num(f[1]); if (price == null) continue;
    const extPx = num(f[21]); const extPctVsClose = num(f[22]); const extPctVsNow = num(f[23]);
    const extTime = parseQuoteTime(f[24]); const closeTime = parseQuoteTime(f[25]);
    const isExtended = extPx != null && extTime != null && extTime - (closeTime ?? 0) > 300e3;
    out[m[1].toUpperCase()] = {
      symbol: m[1].toUpperCase(), name: f[0], price, pct: num(f[2]), timeText: f[3], chg: num(f[4]), open: num(f[5]), high: num(f[6]), low: num(f[7]), prevClose: num(f[26]),
      quoteTs: parseQuoteTime(f[3]),
      // 原始扩展字段：在常规收盘后大幅波动时 ext 字段有值
      ext: isExtended ? { price: extPx, chg: num(f[23]), pctVsClose: extPctVsClose, pctVsNow: extPctVsNow, timeText: f[24], ts: extTime } : null,
      extPct: isExtended ? extPctVsClose : null,
    };
  }
  return out;
}

// 腾讯美股 usXXXX 没有盘前盘后；仅作新浪的兜底（用 previousClose 计算涨跌）
export function normalizeTencentUs(t, symbols) {
  const parsed = parseTencent(t); const out = {};
  for (const s of symbols) {
    const q = parsed[`us${s}`]; if (!q) continue;
    const pct = q.prevClose ? round(((q.price - q.prevClose) / q.prevClose) * 100, 2) : null;
    out[s.toUpperCase()] = { symbol: s.toUpperCase(), name: q.name, price: q.price, pct, chg: q.prevClose ? round(q.price - q.prevClose, 2) : null, timeText: q.timeText, quoteTs: parseQuoteTime(q.timeText), ext: null, extPct: null, source: 'tencent' };
  }
  return out;
}

// ---------- 新浪外盘期货/商品/夜盘 ----------
export function parseSinaHf(t) {
  const out = {};
  for (const line of t.split('\n')) {
    const m = line.trim().match(/^var hq_str_hf_([^=]+)="(.*?)";?$/);
    if (!m) continue;
    const f = m[2].split(','); if (f.length < 14 || !num(f[0])) continue;
    const price = num(f[0]); const prevClose = num(f[7]); const open = num(f[8]);
    // A50 等合约字段8为当日结算/前收参考；基准优先取 7 字段（昨结算），缺省再用开盘
    const ref = prevClose || open;
    out[m[1].toUpperCase()] = { id: m[1].toUpperCase(), name: f[13], price, chg: num(f[2]) ?? (ref ? round(price - ref, 3) : null), pct: ref ? round(((price - ref) / ref) * 100, 2) : null, high: num(f[4]), low: num(f[5]), bid: num(f[2]), ask: num(f[3]), timeText: f[6] || '', dateText: f[12] || '', prevClose: ref, open, raw: f };
  }
  return out;
}

export async function fetchAllQuotes(cfg) {
  const at = Date.now();
  const emIndices = cfg.indices.filter((i) => /^\d+\./.test(i.probe));
  const sinaIdx = cfg.indices.filter((i) => /^gb:/.test(i.probe));
  const txIdx = cfg.indices.filter((i) => /^tx:/.test(i.probe));
  const hfIdx = cfg.indices.filter((i) => /^hf_/.test(i.probe));
  const [tencentR, sinaGbR, emIndicesR, sinaHfR, sinaIdxR, txIdxR] = await Promise.allSettled([
    // 重点个股：JP/KR/HK
    text('https://qt.gtimg.cn/q=' + cfg.asiaStocks.filter((s) => !cfg.twStocks?.some((t) => t.symbol === s.symbol)).map((s) => s.probe).join(','), { enc: 'gbk', ref: 'https://gu.qq.com/', timeoutMs: 9000, tries: 2 }),
    // 美股重点：新浪 gb_（含盘后/夜盘）
    text('https://hq.sinajs.cn/list=' + cfg.usStocks.map((s) => 'gb_' + s.symbol.toLowerCase()).join(','), { enc: 'gbk', timeoutMs: 9000, tries: 3, ref: 'https://finance.sina.com.cn/' }),
    // 全球指数：东方财富批量
    emIndices.length ? fetchJson('https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=f2,f3,f4,f12,f14,f18,f124,f152&secids=' + emIndices.map((i) => i.probe).join(','), { ref: 'https://quote.eastmoney.com/', timeoutMs: 9000 }) : Promise.resolve(null),
    // 外盘期货/商品/A50/恒指夜盘
    text('https://hq.sinajs.cn/list=' + [...cfg.commodities, ...hfIdx].map((c) => 'hf_' + c.probe.replace(/^hf_/, '')).join(','), { enc: 'gbk', timeoutMs: 9000, tries: 2, ref: 'https://finance.sina.com.cn/' }),
    // 新浪全球指数（费半等）
    sinaIdx.length ? text('https://hq.sinajs.cn/list=' + sinaIdx.map((i) => i.probe.replace(/^gb:/, 'gb_')).join(','), { enc: 'gbk', timeoutMs: 9000, tries: 3, ref: 'https://finance.sina.com.cn/' }) : Promise.resolve(''),
    // 腾讯港股指数
    txIdx.length ? text('https://qt.gtimg.cn/q=' + txIdx.map((i) => i.probe.replace(/^tx:/, '')).join(','), { enc: 'gbk', ref: 'https://gu.qq.com/', timeoutMs: 9000, tries: 2 }) : Promise.resolve(''),
  ]);
  // 东财台股单独请求（失败不影响其他）
  let twMap = new Map(); let twErr = null;
  if (cfg.twStocks?.length) {
    try { const r = await fetchJson('https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=f2,f3,f4,f12,f14,f18,f124,f128&secids=' + cfg.twStocks.map((t) => t.secid).join(','), { ref: 'https://quote.eastmoney.com/', timeoutMs: 9000, tries: 2 }); twMap = new Map((r.data?.diff || []).map((d) => [d.f12, d])); } catch (e) { twErr = String(e.message).slice(0, 120); }
  }

  const errors = {};
  const quotes = { indices: [], commodities: [], stocks: [] };
  const urlTs = at;

  // 指数：东财
  if (emIndicesR.status === 'fulfilled') {
    const byCode = new Map((emIndicesR.value?.data?.diff || []).map((d) => [d.f12, d]));
    for (const def of emIndices) {
      const d = byCode.get(def.probe.split('.')[1]);
      if (!d) { errors[`index:${def.id}`] = '未返回'; continue; }
      quotes.indices.push({ id: def.id, name: def.name, group: def.group, region: def.region, price: num(d.f2), pct: num(d.f3), chg: num(d.f4), prevClose: num(d.f18), quoteTs: d.f124 ? d.f124 * 1000 : null, source: 'eastmoney', currency: '点' });
    }
  } else errors['indices_em'] = String(emIndicesR.reason?.message || emIndicesR.reason).slice(0, 160);
  // 指数：新浪 gb_（费半：pct 在 f2；报价 f1 为最新、f4 为涨跌额）
  if (sinaIdx.length) {
    if (sinaIdxR.status === 'fulfilled') {
      const p = parseSinaGb(sinaIdxR.value);
      for (const def of sinaIdx) { const s = p[def.probe.replace(/^gb:/, '').toUpperCase()]; if (!s) { errors[`index:${def.id}`] = '未返回'; continue; } quotes.indices.push({ id: def.id, name: def.name, group: def.group, region: def.region, price: s.price, pct: s.pct, chg: s.chg, prevClose: s.prevClose, quoteTs: s.quoteTs, source: 'sina_gb', currency: '点' }); }
    } else errors['indices_sina'] = String(sinaIdxR.reason?.message || sinaIdxR.reason).slice(0, 160);
  }
  // 指数：腾讯港股（r_hkHSI/HSTECH）→ 供港股指数的实时映射
  if (txIdx.length) {
    if (txIdxR.status === 'fulfilled') {
      const ttp = parseTencent(txIdxR.value);
      for (const def of txIdx) { const q = ttp[def.probe.replace(/^tx:/, '')]; if (!q) { errors[`index:${def.id}`] = '未返回'; continue; } quotes.indices.push({ id: def.id, name: def.name, group: def.group, region: def.region, price: q.price, pct: q.pct, chg: q.chg, prevClose: q.prevClose, quoteTs: parseQuoteTime(q.timeText), source: 'tencent', currency: '点' }); }
    } else errors['indices_hk'] = String(txIdxR.reason?.message || txIdxR.reason).slice(0, 160);
  }

  // 商品/期货/夜盘
  if (sinaHfR.status === 'fulfilled') {
    const hf = parseSinaHf(sinaHfR.value);
    for (const def of cfg.commodities) {
      const q = hf[def.probe.replace(/^hf_/, '').toUpperCase()];
      if (!q) { errors[`commodity:${def.id}`] = '未返回'; continue; }
      quotes.commodities.push({ id: def.id, name: def.name, theme: def.theme, unit: def.unit, price: q.price, pct: q.pct, chg: q.chg, high: q.high, low: q.low, prevClose: q.prevClose, timeText: q.timeText, quoteTs: parseQuoteTime(`${q.dateText} ${q.timeText}`, 8), source: 'sina_hf' });
    }
    // 美股期货也来自新浪 hf_，必须并入 indices 才能进入 groups.us_futures / 主题驱动。
    for (const def of hfIdx) {
      const q = hf[def.probe.replace(/^hf_/, '').toUpperCase()];
      if (!q) { errors[`index:${def.id}`] = '未返回'; continue; }
      quotes.indices.push({ id: def.id, name: def.name, group: def.group, region: def.region, price: q.price, pct: q.pct, chg: q.chg, prevClose: q.prevClose, high: q.high, low: q.low, timeText: q.timeText, quoteTs: parseQuoteTime(`${q.dateText} ${q.timeText}`, 8), source: 'sina_hf', currency: '点' });
    }
  } else errors['commodities'] = String(sinaHfR.reason?.message || sinaHfR.reason).slice(0, 160);

  // 亚太重点个股
  if (tencentR.status === 'fulfilled') {
    const tt = parseTencent(tencentR.value);
    for (const def of cfg.asiaStocks) {
      if (twMap.size && cfg.twStocks?.some((t) => t.symbol === def.symbol)) continue; // 台股统一后面用东财
      const q = tt[def.probe];
      if (!q) { errors[`stock:${def.symbol}`] = '未返回'; continue; }
      quotes.stocks.push({ symbol: def.symbol, name: def.name || q.name, market: def.market, themes: def.themes, price: q.price, prevClose: q.prevClose, open: q.open, high: q.high, low: q.low, chg: q.chg, pct: q.pct, currency: q.currency, timeText: q.timeText, quoteTs: parseQuoteTime(q.timeText), ext: null, extPct: null, source: 'tencent' });
    }
  } else errors['asia_stocks'] = String(tencentR.reason?.message || tencentR.reason).slice(0, 160);
  // 台股：东财 secid（仅当腾讯没有时），quoteTs 来自 f124
  for (const def of cfg.twStocks || []) {
    if (!twMap.size) { errors[`stock:${def.symbol}`] = twErr ? `tw ${twErr}` : '东财台股未返回'; continue; }
    const d = twMap.get(def.symbol.split('.')[0]); if (!d || num(d.f2) == null) { errors[`stock:${def.symbol}`] = '未返回'; continue; }
    quotes.stocks.push({ symbol: def.symbol, name: def.name || d.f14, market: def.market, themes: def.themes, price: num(d.f2), prevClose: num(d.f18), open: null, high: null, low: null, chg: num(d.f4), pct: num(d.f3), currency: 'TWD', timeText: d.f124 ? new Date(d.f124 * 1000).toISOString() : '', quoteTs: d.f124 ? d.f124 * 1000 : null, ext: null, extPct: null, source: 'eastmoney' });
  }

  // 美股重点：新浪优先（含盘前盘后），缺失用腾讯兜底；并单独请求腾讯小批作交叉校验
  let gb = {}; let sinaFail = null;
  if (sinaGbR.status === 'fulfilled') gb = parseSinaGb(sinaGbR.value);
  else { sinaFail = String(sinaGbR.reason?.message || sinaGbR.reason).slice(0, 160); errors['us_stocks_sina'] = sinaFail; }
  const missingUs = cfg.usStocks.filter((s) => !gb[s.symbol]);
  let fbT = {};
  if (missingUs.length) {
    try { fbT = normalizeTencentUs(await text('https://qt.gtimg.cn/q=' + missingUs.map((s) => 'us' + s.symbol).join(','), { enc: 'gbk', ref: 'https://gu.qq.com/', timeoutMs: 8000, tries: 3 }), missingUs.map((s) => s.symbol)); } catch (e) { errors['us_stocks_fallback'] = String(e.message).slice(0, 120); }
  }
  const allUs = [];
  for (const def of cfg.usStocks) {
    const s = gb[def.symbol] || fbT[def.symbol];
    if (!s) { errors[`stock:${def.symbol}`] = '新浪/腾讯均未返回'; continue; }
    allUs.push({ symbol: def.symbol, name: def.name || s.name, market: 'US', themes: def.themes || [], price: s.price, prevClose: s.prevClose ?? null, open: s.open ?? null, high: s.high ?? null, low: s.low ?? null, chg: s.chg ?? null, pct: s.pct, currency: 'USD', timeText: s.timeText || s.timeText, quoteTs: s.quoteTs ?? parseQuoteTime(s.timeText), ext: s.ext || null, extPct: s.ext != null ? s.ext.pctVsClose : (s.extPct ?? null), extPctVsNow: s.ext?.pctVsNow ?? null, source: s.source || 'sina_gb' });
  }
  // 把重点美股放在 stocks 里，并打上 market=US
  quotes.stocks.push(...allUs);
  return { at, quotes, errors };
}

// 腾讯美股兜底/校验（仅在需要时同步调用；由服务单独维护）
export async function fetchTencentUs(cfg) { return normalizeTencentUs(await text('https://qt.gtimg.cn/q=' + cfg.usStocks.map((s) => 'us' + s.symbol).join(','), { enc: 'gbk', ref: 'https://gu.qq.com/', timeoutMs: 9000 }), cfg.usStocks.map((s) => s.symbol)); }

// ---------- 全球指数补充：新浪外盘关键行情（作为东财不可用时的兜底） ----------
export async function fetchSinaIndexFallback() {
  try {
    const t = await text('https://hq.sinajs.cn/list=gb_ixic,gb_dji,gb_inx,gb_sox,gb_vix,rt_hkHSI,hkHSCEI,hkHSTECH', { enc: 'gbk', timeoutMs: 9000 });
    const out = {};
    for (const line of t.split('\n').filter(Boolean)) {
      const m = line.match(/^var hq_str_([^=]+)="(.*?)";?$/); if (!m || !m[2]) continue;
      const f = m[2].split(','); if (!num(f[1])) continue;
      out[m[1]] = { price: num(f[1]), pct: num(f[2]) ?? num(f[32]), timeText: f[3] ?? f[30], source: 'sina_index' };
    }
    return out;
  } catch { return {}; }
}

// ---------- 东财 A股指数 + 板块 ----------
// 由于 push2 在 Node fetch 下易被断连：用 undici 失败后自动降级到系统 curl.exe（Win10+ 自带）。两者都失败则返回 null。
async function emJson(url) {
  try { return await fetchJson(url, { ref: 'https://quote.eastmoney.com/', timeoutMs: 8000, tries: 1 }); } catch (e1) {
    try { return JSON.parse(await text(url, { ref: 'https://quote.eastmoney.com/', timeoutMs: 10000, tries: 2, curl: true })); } catch (e2) { return null; }
  }
}

const SOUTHBOUND_FIELDS = 'f2,f3,f4,f6,f8,f12,f14,f15,f16,f17,f18,f62,f104,f105,f106,f128,f136,f140,f141,f124';
export async function fetchCnIndices(cfg) {
  const ids = '1.000001,0.399001,0.399006,1.000688,0.899050,1.000300,1.000905,1.000852';
  const j = await emJson('https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=' + SOUTHBOUND_FIELDS + '&secids=' + ids);
  if (!j?.data?.diff) return null;
  return j.data.diff.map((d) => ({ code: d.f12, name: d.f14, price: num(d.f2), pct: num(d.f3), chg: num(d.f4), open: num(d.f17), high: num(d.f15), low: num(d.f16), prevClose: num(d.f18), amount: num(d.f6), turnover: num(d.f8), up: num(d.f104), down: num(d.f105), flat: num(d.f106), quoteTs: d.f124 ? d.f124 * 1000 : null }));
}

const BOARD_FIELDS = 'f2,f3,f4,f5,f6,f7,f8,f10,f12,f13,f14,f15,f16,f17,f18,f20,f62,f66,f184,f104,f105,f128,f136,f140,f141,f222,f124';
export async function fetchBoards(codes) {
  if (!codes.length) return null;
  const j = await emJson('https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=' + BOARD_FIELDS + '&secids=' + codes.map((c) => '90.' + c).join(','));
  if (!j?.data?.diff) return null;
  return j.data.diff.map((d) => ({ code: d.f12, name: d.f14, price: num(d.f2), pct: num(d.f3), chg: num(d.f4), open: num(d.f17), high: num(d.f15), low: num(d.f16), prevClose: num(d.f18), turnover: num(d.f8), amount: num(d.f6), mainNet: num(d.f62), mainNetPct: num(d.f184), up: num(d.f104), down: num(d.f105), leadName: d.f128 === '-' ? null : d.f128, leadCode: d.f140 === '-' ? null : d.f140, leadPct: num(d.f136), boardTs: d.f124 ? d.f124 * 1000 : null }));
}

// ---------- 同花顺金融数据 API（hithink-finance CLI）：A股指数 + 主题映射指数（备用/交叉验证） ----------
let thsCliMainCache;
function thsCliMain() {
  if (thsCliMainCache !== undefined) return thsCliMainCache;
  const candidates = [];
  for (const key of ['HITHINK_FINANCE_CLI', 'HITHINK_FINANCE_BIN']) if (process.env[key]) candidates.push(process.env[key]);
  try {
    const profiles = path.join(os.homedir(), '.dsh', 'profiles');
    for (const profile of fs.readdirSync(profiles)) candidates.push(path.join(profiles, profile, 'node_modules', '@hithink-tech', 'hithink-finance-cli', 'dist', 'cli', 'main.js'));
  } catch { /* DSH profiles 目录不存在时忽略 */ }
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@hithink-tech', 'hithink-finance-cli', 'dist', 'cli', 'main.js'));
  thsCliMainCache = candidates.find((p) => { try { return !!p && fs.statSync(p).isFile(); } catch { return false; } }) || null;
  return thsCliMainCache;
}

function runThsCli(args, { timeoutMs = 12000 } = {}) {
  const main = thsCliMain();
  if (!main) return Promise.reject(new Error('未找到 hithink-finance CLI（请安装并登录同花顺金融数据）'));
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [main, ...args, '--format', 'json'], {
      timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    }, (err, stdout, stderr) => {
      if (err) { reject(new Error(String(stderr || err.message).replace(/\s+/g, ' ').trim().slice(0, 300) || 'hithink-finance 调用失败')); return; }
      let j; try { j = JSON.parse(String(stdout)); } catch { reject(new Error('hithink-finance 返回非 JSON')); return; }
      if (!j?.ok) { reject(new Error(j?.error?.message || j?.error?.code || 'hithink-finance 业务失败')); return; }
      resolve(j);
    });
  });
}

export function thsAllCodes() {
  return [...new Set([...THS_MAIN_INDICES.map((x) => x.thscode), ...Object.values(THS_THEME_INDICES).flat().map(([code]) => code)])];
}

// 一次 index snapshot 取回 8 个主要指数与全部主题映射指数。失败时抛错，由调用方回退东财。
export async function fetchThsMarket() {
  const j = await runThsCli(['index', 'snapshot', '--thscodes', thsAllCodes().join(',')]);
  const items = Array.isArray(j?.data?.item) ? j.data.item : [];
  const byCode = new Map(items.map((it) => [String(it.thscode || '').toUpperCase(), it]));
  const quoteTs = num(j?.data?.timestamp);
  const quoteOf = (it) => {
    const pct = num(it?.price_change_ratio_pct); if (pct == null) return null;
    return { price: num(it.last_price), pct: round(pct, 2), chg: round(num(it.price_change), 3), open: num(it.open_price), high: num(it.high_price), low: num(it.low_price), prevClose: num(it.prev_price), volume: num(it.volume), amount: num(it.turnover) };
  };
  const indices = [];
  for (const def of THS_MAIN_INDICES) {
    const q = quoteOf(byCode.get(def.thscode)); if (!q) continue;
    indices.push({ ...q, code: def.code, thscode: def.thscode, name: def.name, source: 'ths', quoteTs, turnover: null, up: null, down: null, flat: null });
  }
  const themeBoards = {}; const missingCodes = [];
  for (const [themeId, defs] of Object.entries(THS_THEME_INDICES)) {
    const rows = [];
    for (const [thscode, name] of defs) {
      const q = quoteOf(byCode.get(thscode)); if (!q) { missingCodes.push(thscode); continue; }
      rows.push({ code: thscode, thscode, name, pct: q.pct, chg: q.chg, price: q.price, open: q.open, high: q.high, low: q.low, prevClose: q.prevClose, amount: q.amount, turnover: null, mainNet: null, mainNetPct: null, up: null, down: null, leadName: null, leadCode: null, leadPct: null, source: 'ths', quoteTs });
    }
    themeBoards[themeId] = rows;
  }
  return { indices, themeBoards, missingCodes, timestamp: quoteTs, fetchedAt: Date.now(), requestedCount: thsAllCodes().length, returnedCount: items.length };
}

export async function fetchA50Etf(cfg, targetDate) {
  try {
    // 511380? 不要乱用。选港股相关 ETF 无意义。A500 ETF 不实时。改为恒生ETF 159920 + 恒生科技ETF 513180 作为A股映射情绪辅助。
    const t = await text('https://qt.gtimg.cn/q=sz159920,sh513180,sh513050,sh588000', { enc: 'gbk', timeoutMs: 8000 });
    const tt = parseTencent(t); const map = { sz159920: '恒生ETF', sh513180: '恒生科技ETF', sh513050: '中概互联网ETF', sh588000: '科创50ETF' }; const out = [];
    for (const [k, name] of Object.entries(map)) { const q = tt[k]; if (!q) continue; out.push({ id: k, name, price: q.price, prevClose: q.prevClose, pct: q.prevClose ? round(((q.price - q.prevClose) / q.prevClose) * 100, 2) : q.pct, quoteTs: parseQuoteTime(q.timeText), timeText: q.timeText }); }
    return out.length ? out : null;
  } catch { return null; }
}

// ---------- 新闻源 ----------
const stripHtml = (s) => String(s || '').replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/\s+/g, ' ').trim();
const truncate = (s, n) => s.length > n ? s.slice(0, n) + '…' : s;

function parseRssItems(xml, limit) {
  const items = [];
  for (const raw of xml.match(/<item>[\s\S]*?<\/item>/g) || []) {
    const pick = (tag) => { const m = raw.match(new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))<\\/${tag}>`)); return m ? (m[1] ?? m[2] ?? '').trim() : ''; };
    const title = stripHtml(pick('title')); const link = stripHtml(pick('link')); const pub = Date.parse(pick('pubDate')); if (!title) continue;
    items.push({ title, summary: stripHtml(pick('description')), url: link, publishedAt: Number.isFinite(pub) ? pub : null });
    if (items.length >= limit) break;
  }
  return items;
}

export async function fetchSinaFeed(id, { pages = 14, since, maxItems = 1200, tag = '7x24' }) {
  const out = []; let page = 1; let lastOldest = null;
  while (page <= pages) {
    const j = await fetchJson(`https://zhibo.sina.com.cn/api/zhibo/feed?page=${page}&page_size=100&zhibo_id=${id}&tag_id=0&dire=f&dpc=1`, { ref: 'https://finance.sina.com.cn/7x24/', timeoutMs: 10000 });
    const list = j?.result?.data?.feed?.list || []; if (!list.length) break;
    let reached = false;
    for (const it of list) {
      const text = stripHtml(it.rich_text || it.text || it.content || it.title || '');
      if (!text) continue;
      const ts = Date.parse(String(it.create_time || '').replace(' ', 'T') + '+08:00');
      const info = it.info || {}; const tags = (it.tag || []).map((x) => x.name || '').filter(Boolean);
      out.push({ id: `${tag}:${it.id}`, source: tag === '7x24' ? '新浪财经7×24' : '新浪国际财经', channel: tag, title: truncate(text.split(/[。！？]/)[0], 56), text: truncate(text, 320), url: it.docurl || it.url || `https://finance.sina.com.cn/7x24/?id=${it.id}`, publishedAt: Number.isFinite(ts) ? ts : null, tags, important: +(it.is_focus || 0) > 0 });
      if (Number.isFinite(ts) && ts < since) reached = true;
    }
    const oldest = Date.parse(String(list[list.length - 1].create_time || '').replace(' ', 'T') + '+08:00');
    if (out.length >= maxItems || reached || !Number.isFinite(oldest) || (lastOldest != null && oldest >= lastOldest)) break;
    lastOldest = oldest; page++;
  }
  return out;
}

export async function fetchWscn(channel, label, { pages = 1, since, maxItems = 500 }) {
  const out = []; let cursor = null;
  for (let page = 0; page < pages; page++) {
    const url = `https://api-one.wscn.awtmt.com/apiv1/content/lives?channel=${channel}&client=pc&limit=50&first_page=${page === 0 ? 'true' : 'false'}${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`;
    const j = await fetchJson(url, { ref: 'https://wallstreetcn.com/', timeoutMs: 6000, tries: 1 });
    if (j?.code !== 20000) throw new Error(`wscn code ${j?.code}`);
    const items = j.data?.items || []; if (!items.length) break;
    let reached = false;
    for (const it of items) {
      const text = stripHtml(it.content_text || it.content || ''); if (!text) continue;
      const ts = it.display_time ? it.display_time * 1000 : null;
      out.push({ id: `wscn:${channel}:${it.id}`, source: label, channel, title: truncate(stripHtml(it.title || '') || text.split(/[。！？]/)[0], 62), text: truncate(text, 320), url: it.uri || `https://wallstreetcn.com/livenews/${it.id}`, publishedAt: ts, tags: [it.symbols?.[0] || ''].filter(Boolean), important: !!it.important || !!it.score > 1 });
      if (ts && ts < since) reached = true;
    }
    if (out.length >= maxItems || reached || !j.data?.next_cursor || j.data.next_cursor === cursor) break;
    cursor = j.data.next_cursor;
  }
  return out;
}

export async function fetchRss(url, label, channel) {
  const xml = await text(url, { ref: 'https://www.npr.org/', timeoutMs: 10000, tries: 2 });
  return parseRssItems(xml, 15).map((it) => ({ id: `${channel}:${it.url || it.title}`, source: label, channel, title: it.title, text: truncate(it.summary ? `${it.title}. ${it.summary}` : it.title, 320), url: it.url, publishedAt: it.publishedAt, tags: [], important: false }));
}
export async function fetchCnbc() {
  const feeds = [
    ['https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114', 'CNBC全球头条'],
    ['https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100727362', 'CNBC国际'],
    ['https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258', 'CNBC市场'],
  ];
  const out = [];
  for (const [url, label] of feeds) {
    const xml = await text(url, { ref: 'https://www.cnbc.com/', timeoutMs: 10000 });
    for (const it of parseRssItems(xml, 25)) out.push({ id: `cnbc:${it.url || it.title}`, source: label, channel: 'cnbc', title: it.title, text: truncate(it.summary ? `${it.title}. ${it.summary}` : it.title, 320), url: it.url, publishedAt: it.publishedAt, tags: [], important: false });
  }
  return out;
}

export async function collectNews(cfg, { since, maxAgeHours = 72, now = Date.now() } = {}) {
  const sinceTs = since ?? now - maxAgeHours * 3600e3;
  const sources = [
    ['新浪7x24', () => fetchSinaFeed(152, { pages: 36, since: sinceTs, maxItems: 4000, tag: '7x24' })],
    // 华尔街见闻的下一页 cursor 在夜间会挂起；只取各频道第一页（快照最近约50条），避免拖垮整轮早报。
    ['华尔街见闻全球', () => fetchWscn('global-channel', '华尔街见闻·全球', { pages: 1, since: sinceTs, maxItems: 50 })],
    ['华尔街见闻美股', () => fetchWscn('us-stock-channel', '华尔街见闻·美股', { pages: 1, since: sinceTs, maxItems: 50 })],
    ['华尔街见闻港股', () => fetchWscn('hk-stock-channel', '华尔街见闻·港股', { pages: 1, since: sinceTs, maxItems: 50 })],
    ['CNBC', () => fetchCnbc().then((items) => items.map((it) => ({ ...it, channel: 'cnbc' })))],
    ['NPR商业', () => fetchRss('https://feeds.npr.org/1006/rss.xml', 'NPR商业', 'npr')],
  ];
  // 单个新闻源慢/超时不影响整体；新浪需要顺序翻36页，故给30秒预算。
  async function guarded(fn) { return Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('源超时 30s')), 30000))]); }
  const results = await Promise.allSettled(sources.map(async ([name, fn]) => ({ name, items: await guarded(fn) })));
  const items = []; const status = {};
  for (let i = 0; i < sources.length; i++) {
    const r = results[i]; if (r.status === 'fulfilled') { status[r.value.name] = { ok: true, count: r.value.items.length }; items.push(...r.value.items); }
    else status[sources[i][0]] = { ok: false, error: String(r.reason?.message || r.reason).slice(0, 120) };
  }
  // 去重（同源 id 或标题相似）
  const seenIds = new Set(); const seenTitles = new Set(); const unique = []; let dup = 0;
  for (const it of items) {
    const key = (it.title || it.text || '').replace(/[【】\s，。,:：!！?？"“”「」]/g, '').slice(0, 30);
    if (seenIds.has(it.id) || (key && seenTitles.has(key))) { dup++; continue; }
    seenIds.add(it.id); if (key) seenTitles.add(key); unique.push(it);
  }
  unique.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
  return { fetchedAt: now, items: unique, rawCount: items.length, dupRemoved: items.length - unique.length, status };
}

export function loadCatalog() {
  const p = path.join(ROOT, 'data', 'catalog', 'boards.json');
  const cal = path.join(ROOT, 'data', 'catalog', 'a_trade_dates.json');
  let boards = []; let dates = [];
  try { boards = JSON.parse(fs.readFileSync(p, 'utf8')).boards || []; } catch { /* 目录可选 */ }
  try { dates = JSON.parse(fs.readFileSync(cal, 'utf8')).dates || []; } catch { /* 日历可选 */ }
  return { boards, boardByCode: new Map(boards.map((b) => [b.code, b])), dates, datesSet: new Set(dates) };
}

export function loadHolidays() {
  // holiday-cn 的 JSON（NateScarlet/holiday-cn 维护，含调休）自动下载后存放于此。未知则 known=false。
  const p = path.join(ROOT, 'data', 'catalog', 'holidays.json');
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const offDays = (j.days || []).filter((d) => d.isOffDay && ![0, 6].includes(new Date(`${d.date}T00:00:00Z`).getUTCDay())).map((d) => d.date);
    // 新版 holiday-cn 可能同时给出 holiday 与 workday；周一至周五的休市日足够做 A 股 holiday 判定
    const nameByDate = {};
    for (const d of j.days || []) if (d.name) nameByDate[d.date] = d.name;
    return { dates: [...new Set(offDays)], nameByDate, known: true, year: j.year ?? null };
  } catch { /* 可选 */ }
  return { dates: [], known: false };
}
