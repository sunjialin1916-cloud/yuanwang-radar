// 主题传导引擎：行情快照 → 主题强度 → A股验证 → 可操作机会/风险。
// 设计原则：规则可解释、可回测，不用 LLM 临时猜数；LLM 只负责把结构化结果写成简明文字。
import { shParts } from './time.mjs';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const round = (v, d = 2) => v == null ? null : Math.round(v * 10 ** d) / 10 ** d;
const pct = (v) => v == null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
// V2 开盘验证默认阈值；可在 cfg.thresholds.opening 覆盖。隔夜只解释开盘，开盘后承接才决定机会等级。
const OPENING_DEFAULTS = { fadeGapPct: 0.8, fadeFromOpenPct: -0.5, stallFromOpenPct: 0.2, confirmFromOpenPct: 0.4, confirmMinDayPct: 1.0, watchFromOpenPct: 0.2, watchMinDayPct: 0.5 };
const openingRules = (cfg) => ({ ...OPENING_DEFAULTS, ...(cfg?.thresholds?.opening || {}) });
// 将 A 股映射板块的“今开/昨收/现价”折算为平均缺口和开盘后涨跌。缺少 OHLC 的旧数据返回 null，绝不冒充已验证。
export function summarizeOpening(rows) {
  const valid = (rows || []).filter((b) => [b?.open, b?.prevClose, b?.price].every((v) => v != null && Number.isFinite(v)) && b.open > 0 && b.prevClose > 0 && b.price > 0);
  if (!valid.length) return { gapPct: null, fromOpenPct: null, count: 0 };
  const gap = valid.reduce((s, b) => s + (b.open / b.prevClose - 1) * 100, 0) / valid.length;
  const fromOpen = valid.reduce((s, b) => s + (b.price / b.open - 1) * 100, 0) / valid.length;
  return { gapPct: round(gap, 2), fromOpenPct: round(fromOpen, 2), count: valid.length };
}

export function marketState(region, now = new Date()) {
  const p = shParts(now); const m = p.minutes; const wd = p.weekday; const weekend = wd === 'Sat' || wd === 'Sun';
  // 各市场本地开盘区间换算为北京时间（近似，节假日不单独判断，仅用于提示）
  const ranges = {
    JP: [[8 * 60, 10 * 60 + 30], [11 * 60 + 30, 15 * 60]],      // 夏令时 09:00-11:30/12:30-15:00
    KR: [[8 * 60, 14 * 60 + 30]],                                 // 夏令时 09:00-15:30
    TW: [[9 * 60, 13 * 60 + 30]],
    HK: [[9 * 60 + 30, 12 * 60], [13 * 60, 16 * 60]],
  };
  if (region === 'US') {
    // 美股时段必须按美东本地时间判断。否则北京时间周六 05:00（美东周五 16:00 盘后）
    // 会被误判为“周末休市”；旧区间还把冬令收盘写成 06:00、夏令收盘写成 05:00 并与盘后重叠。
    const etParts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).filter((x) => x.type !== 'literal').map((x) => [x.type, x.value]));
    const etWeekday = etParts.weekday; const etMin = (+etParts.hour) * 60 + (+etParts.minute);
    if (etWeekday === 'Sat' || etWeekday === 'Sun') return '周末休市';
    if (etMin >= 9 * 60 + 30 && etMin < 16 * 60) return '常规交易';
    if (etMin >= 4 * 60 && etMin < 9 * 60 + 30) return '盘前';
    if (etMin >= 16 * 60 && etMin < 20 * 60) return '盘后';
    return '休市';
  }
  if (region === 'EU') return weekend ? '周末休市' : (m >= 15 * 60 && m < 23 * 60 + 30 ? '交易中' : '休市');
  if (region === 'AP' || region === 'US_INDEX') return weekend ? '周末休市' : '参考';
  const r = ranges[region]; if (!r || weekend) return '周末休市';
  return r.some(([a, b]) => m >= a && m < b) ? '交易中' : '休市/非交易时段';
}

export function buildMarketView(snapshot, cfg) {
  const out = { indices: [], commodities: [], stocks: [], groups: {}, notes: [] };
  const now = new Date(snapshot.at);
  const idxById = new Map((snapshot.quotes.indices || []).map((q) => [q.id, q]));
  for (const def of cfg.indices) {
    const q = idxById.get(def.id); if (!q) continue;
    const state = marketState(def.region, now);
    out.indices.push({ ...def, ...q, state });
    out.groups[def.group] ||= []; out.groups[def.group].push({ ...q, state });
  }
  const comById = new Map((snapshot.quotes.commodities || []).map((q) => [q.id, q]));
  for (const def of cfg.commodities) { const q = comById.get(def.id); if (q) out.commodities.push({ ...def, ...q }); }
  const stockBySym = new Map((snapshot.quotes.stocks || []).map((q) => [q.symbol, q]));
  for (const def of [...cfg.usStocks.map((s) => ({ ...s, market: 'US' })), ...cfg.asiaStocks]) {
    const q = stockBySym.get(def.symbol); if (!q) { out.stocks.push({ ...def, market: def.market, missing: true }); continue; }
    const state = marketState(def.market, now);
    out.stocks.push({ ...q, themes: def.themes || q.themes || [], state, isStale: q.quoteTs ? (now.getTime() - q.quoteTs) / 1000 : null });
  }
  for (const [g, list] of Object.entries(out.groups)) {
    const active = list.filter((q) => q.pct != null); if (!active.length) continue;
    const avg = active.reduce((s, q) => s + q.pct, 0) / active.length;
    out.groups[g] = list.map((q) => ({ ...q, groupAvgPct: round(avg, 2) }));
  }
  // 美股情绪：优先常规指数涨跌；盘前/盘后另用 NQ/ES/YM 期货说明
  const us = out.indices.filter((q) => q.group === 'us' && q.pct != null);
  out.regime = {
    usCloseAvg: us.length ? round(us.reduce((s, q) => s + q.pct, 0) / us.length, 2) : null,
    usRiskOn: us.some((q) => q.pct >= 1.0) && !us.some((q) => q.pct <= -1.0),
    usRiskOff: us.some((q) => q.pct <= -1.0) && !us.some((q) => q.pct >= 1.0),
    asiaAvg: avgPct(out.groups.jp || []),
    euAvg: avgPct(out.groups.eu || []),
    hkChina: out.indices.filter((q) => q.group === 'hk').map((q) => ({ id: q.id, name: q.name, pct: q.pct, price: q.price })),
  };
  return out;
}
function avgPct(list) { const v = list.map((q) => q.pct).filter((x) => x != null); return v.length ? round(v.reduce((a, b) => a + b, 0) / v.length, 2) : null; }

// 展示用：海外 / 逐股 行（强调 ext 字段为盘前盘后阶段）
export function deriveRows(snapshot) {
  const q = snapshot.quotes; return { indices: q.indices || [], commodities: q.commodities || [], stocks: q.stocks || [] };
}

// 核心：计算主题分。返回每个主题的驱动变量明细。
// aBoards: 实时 A 股板块 map（code -> quote），可为 null（盘前/早报阶段没有实时数据时，方向判断降级为“预期”）。
export function scoreThemes(marketView, cfg, { aBoards = null, themeBoards = null, prevSnapshot = null, prevScore = null, now = null } = {}) {
  const explicitNow = Number.isFinite(now);
  const nowMs = explicitNow ? now : Date.now();
  const shNow = shParts(new Date(nowMs));
  // V2 时间纪律：09:30–09:45 只记录开盘与承接，不发布新的 A/B 机会。
  const openingLock = explicitNow && shNow.minutes >= 570 && shNow.minutes < 585;
  const EXT_MAX_AGE_MS = 18 * 3600e3; // 盘前/盘后仅在本轮隔夜窗口内有效；周一早上不能用上周五盘后冒充盘前
  const indexById = new Map(marketView.indices.map((q) => [q.id, q]));
  // stock lookup: 常规 symbol 与主题里可能出现的别名（NVDA.D 是误写保护，不存在就跳过）
  const stockBySym = new Map(marketView.stocks.filter((s) => !s.missing).map((s) => [s.symbol, s]));
  const commodityById = new Map(marketView.commodities.map((q) => [q.id, q]));
  const boardsMap = aBoards || new Map();
  const prevRows = new Map();
  if (prevSnapshot?.quotes) {
    for (const q of [...prevSnapshot.quotes.indices, ...prevSnapshot.quotes.commodities, ...prevSnapshot.quotes.stocks]) prevRows.set(q.id || q.symbol, q);
  }
  const results = [];
  for (const theme of cfg.themes) {
    const drivers = [];
    for (const key of theme.trigger) {
      let q = indexById.get(key) || stockBySym.get(key) || commodityById.get(key);
      if (!q) continue;
      let pctUsed = q.pct; let label = q.name; let basis = '收盘/最新涨跌';
      let extFresh = false; let extRet = null; let giveback = null; let overnightTotal = q.pct != null ? round(q.pct, 2) : null;
      // 美股盘前盘后：若 ext 有效，给出阶段涨幅，且同时保留常规收盘
      if (q.market === 'US' && q.ext && q.ext.pctVsClose != null) {
        const extTs = Number.isFinite(q.ext.ts) ? q.ext.ts : null;
        const extAge = extTs != null ? nowMs - extTs : null;
        extFresh = extAge != null && extAge >= -5 * 60e3 && extAge <= EXT_MAX_AGE_MS;
        if (extFresh) {
          pctUsed = q.ext.pctVsClose; extRet = round(pctUsed, 2); basis = `盘前/盘后 ${pct(pctUsed)}（常规收盘 ${pct(q.pct)}）`; label += '·盘后';
          if (q.pct != null) {
            overnightTotal = round(((1 + q.pct / 100) * (1 + pctUsed / 100) - 1) * 100, 2);
            if (q.pct > 0 && pctUsed < 0) giveback = round(Math.min(1, -pctUsed / q.pct), 2);
          }
        } else {
          basis = `常规收盘 ${pct(q.pct)}（盘前/盘后数据已过期，仅作上一交易日背景）`;
        }
      }
      if (pctUsed == null) continue;
      const prev = prevRows.get(q.id || q.symbol); const prevPct = prev?.ext?.pctVsClose ?? prev?.pct; const delta = prevPct != null ? round(pctUsed - prevPct, 2) : null;
      drivers.push({ key, name: label, pct: round(pctUsed, 2), closePct: q.market === 'US' ? q.pct : null, extFresh, extRet, giveback, overnightTotal, basis, delta, region: q.region || q.market, state: q.state || marketState(q.market || 'US') });
    }
    if (!drivers.length) continue;
    // 方向性：驱动为正向（A股同向映射）还是反向（如美元/VIX 走强对A股偏空）
    let raw = 0; let weightSum = 0;
    for (const d of drivers) {
      let w = 1; if (d.key.startsWith('^')) w = ['^N225', '^KS11', '^HSI', '^HSTECH', '^NDX', '^GSPC', '^SOX', '^TWII'].includes(d.key) ? 1.2 : 0.6; else if (['NQ=F', 'ES=F', 'YM=F'].includes(d.key)) w = 0.9; else if (['GC=F', 'CL=F', 'HG=F', 'SI=F'].includes(d.key)) w = 1.0; else if (d.key.endsWith('HK')) w = 0.8;
      let sign = theme.direction === 'positive' ? 1 : -1;
      if (['DX=F'].includes(d.key)) sign *= -1;
      raw += sign * clamp(d.pct, -6, 6) * w; weightSum += w;
    }
    const driverAvg = round(raw / Math.max(1, weightSum), 2);
    // 强度 0..100：对数饱和（tanh），避免大量主题顶到 100；这里只是排序刻度，不是上涨概率。
    const strength = round(clamp(50 + 30 * Math.tanh(driverAvg / 2.5), 0, 100), 1);
    // A股验证：板块涨跌幅 + 主力净流入占比 + 上涨家数占比 + 领涨股幅度
    let aState = 'unknown'; let aPct = null; let corroborated = null; let boardRows = []; let aSource = null;
    let gapPct = null; let fromOpenPct = null; let reaction = 'unknown'; let reactionTag = null; let breadthRatio = null; let flowPct = null; let netTotal = null; let aOpenCount = 0;
    const thsRows = themeBoards instanceof Map ? themeBoards.get(theme.id) : themeBoards?.[theme.id];
    if (Array.isArray(thsRows) && thsRows.length) {
      // themeBoards 里既可能是东财板块（buildThemeBoards 已标 source:'eastmoney'），也可能是同花顺映射指数；
      // 逐行保留各自 source，下面再按实际来源汇总 aSource（旧实现无条件写 'ths'，导致账本 a_source 全错）。
      for (const b of thsRows) boardRows.push({ code: b.code || b.thscode, name: b.name || b.code, price: b.price ?? null, open: b.open ?? null, high: b.high ?? null, low: b.low ?? null, prevClose: b.prevClose ?? null, pct: b.pct, mainNet: b.mainNet ?? null, mainNetPct: b.mainNetPct ?? null, turnover: b.turnover ?? null, up: b.up ?? null, down: b.down ?? null, leadName: b.leadName ?? null, leadPct: b.leadPct ?? null, quoteTs: b.quoteTs ?? b.boardTs ?? null, source: b.source || 'ths' });
    } else if (aBoards) {
      for (const code of theme.boards) {
        const b = boardsMap.get(code); if (!b) continue;
        boardRows.push({ code, name: b.name || code, price: b.price ?? null, open: b.open ?? null, high: b.high ?? null, low: b.low ?? null, prevClose: b.prevClose ?? null, pct: b.pct, mainNet: b.mainNet, mainNetPct: b.mainNetPct, turnover: b.turnover, up: b.up, down: b.down, leadName: b.leadName, leadPct: b.leadPct, quoteTs: b.boardTs ?? b.quoteTs ?? null, source: 'eastmoney' });
      }
    } else if (theme.boards?.length) {
      // 盘前/早报没有A股实时数据：仍保留候选板块的中文名与代码，但明确标记 pct 为空，不能当作已验证。
      for (const code of theme.boards) boardRows.push({ code, name: cfg._boardName?.(code) || code, price: null, open: null, high: null, low: null, prevClose: null, pct: null, mainNet: null, mainNetPct: null, turnover: null, up: null, down: null, leadName: null, leadPct: null });
    }
    // aSource 由映射板块的实际来源决定（全部东财 → eastmoney；全部同花顺 → ths；混合 → mixed）
    if (boardRows.length) {
      const srcs = [...new Set(boardRows.map((b) => b.source).filter(Boolean))];
      aSource = srcs.length === 1 ? srcs[0] : srcs.length > 1 ? 'mixed' : null;
    }
    if (boardRows.length) {
      const priced = boardRows.filter((b) => b.pct != null && Number.isFinite(b.pct));
      if (priced.length) {
        aPct = round(priced.reduce((s, b) => s + b.pct, 0) / priced.length, 2);
        aState = 'live';
        corroborated = Math.sign(aPct) === Math.sign(driverAvg) && Math.abs(aPct) >= 0.25;
        const opening = summarizeOpening(boardRows);
        gapPct = opening.gapPct; fromOpenPct = opening.fromOpenPct; aOpenCount = opening.count;
        const br = boardRows.filter((b) => b.up != null && b.down != null && b.up + b.down > 0);
        if (br.length) breadthRatio = round(br.reduce((s, b) => s + b.up, 0) / br.reduce((s, b) => s + b.up + b.down, 0), 3);
        const flows = boardRows.map((b) => b.mainNetPct).filter((v) => v != null && Number.isFinite(v));
        if (flows.length) flowPct = round(flows.reduce((s, v) => s + v, 0) / flows.length, 2);
        const nets = boardRows.map((b) => b.mainNet).filter((v) => v != null && Number.isFinite(v));
        netTotal = nets.length ? round(nets.reduce((s, v) => s + v, 0), 2) : null;
      }
    }
    // 开盘验证：高开兑现 / 高开滞涨 / 承接走强 / 低开高走 / 走弱 / 平盘 / 数据不全。
    const or = openingRules(cfg);
    if (aState === 'live') {
      if (gapPct == null || fromOpenPct == null) reaction = 'insufficient';
      else if (gapPct >= or.fadeGapPct && fromOpenPct <= or.fadeFromOpenPct) { reaction = 'fade'; reactionTag = '高开兑现'; }
      else if (gapPct >= or.fadeGapPct && fromOpenPct < or.stallFromOpenPct) { reaction = 'stall'; reactionTag = '高开滞涨'; }
      else if (fromOpenPct >= or.confirmFromOpenPct) { reaction = 'confirm'; reactionTag = gapPct >= 0 ? '承接走强' : '低开高走'; }
      else if (fromOpenPct < 0) { reaction = 'weak'; reactionTag = '开盘后走弱'; }
      else { reaction = 'flat'; reactionTag = '开盘后平盘'; }
    }
    // 外盘驱动方向；若驱动均值接近 0，不给方向
    let direction = driverAvg >= cfg.thresholds.signFlipPct ? 'bullish' : driverAvg <= -cfg.thresholds.signFlipPct ? 'bearish' : 'neutral';
    // 证据完整性：主力资金与成分广度是 A 级的必要证据。
    // 旧实现把 null 当作「没有否决理由」，等于「没数据」=「证据通过」，同花顺源因此能凭涨幅单独升 A。
    const evidenceMissing = [];
    if (aState === 'live') { if (flowPct == null) evidenceMissing.push('mainNetPct'); if (breadthRatio == null) evidenceMissing.push('breadthRatio'); }
    const evidenceComplete = aState === 'live' && evidenceMissing.length === 0;
    // A股已大涨且外盘利好 → 不追高，等回踩；外盘利好但A股板块走弱 → “背离/待验证”，只在盘中暴露机会但不追。
    let action = '观察'; let grade = 'C'; let risk = [];
    const th = cfg.thresholds;
    const flowVeto = flowPct != null ? flowPct < 0 : (netTotal != null && netTotal < 0);
    const breadthVeto = breadthRatio != null && breadthRatio < 0.4;
    // 单板块追高：任一映射板块已达追高阈值即视为过热（均值可能仍低于阈值）
    const boardChase = boardRows.some((b) => b.pct != null && Number.isFinite(b.pct) && b.pct >= th.aBoardChase);
    if (direction === 'bullish') {
      if (aState !== 'live') { action = '预期偏多'; grade = strength >= 66 ? 'B' : 'C'; risk.push('A股尚未开盘/未取到实时板块，需开盘后用板块承接确认'); }
      else if (reaction === 'insufficient') { action = '开盘验证数据不全·仅观察'; grade = 'C'; risk.push('缺少板块今开/昨收/现价，无法验证高开兑现；不生成机会'); }
      else if (reaction === 'fade') { action = '高开兑现·回避'; grade = 'C'; risk.push(`高开 ${pct(gapPct)} 后自开盘 ${pct(fromOpenPct)}，开盘承接失败；不追、不补`); }
      else if (openingLock) { action = '开盘观察期·仅记录'; grade = 'C'; risk.push('09:30–09:45 只记录开盘与承接，不出新机会；09:45 后再评估'); }
      else if (aPct >= th.aBoardChase || boardChase) { action = '不追高·等回踩'; grade = 'C'; risk.push(`A股对应板块已涨 ${pct(aPct)}${boardChase && aPct < th.aBoardChase ? '（其中单个映射板块已达追高阈值）' : ''}，利好可能已部分定价`); }
      else if (strength >= 68 && aPct >= or.confirmMinDayPct && fromOpenPct >= or.confirmFromOpenPct && evidenceComplete && !flowVeto && !breadthVeto) { action = '强·承接确认'; grade = 'A'; risk.push('仅当分歧回踩不破开盘价/分时均线时小仓试错；不追高，不重仓'); }
      else if (strength >= 68 && aPct >= or.confirmMinDayPct && fromOpenPct >= or.confirmFromOpenPct && !evidenceComplete) { action = '偏强·证据不全·仅观察'; grade = 'B'; risk.push(`缺少 ${evidenceMissing.join('、')}，无法确认资金与广度承接；仅观察，不进入操作清单`); }
      else if (strength >= 68 && aPct >= or.watchMinDayPct && fromOpenPct >= or.watchFromOpenPct) { action = '偏强·仅观察等确认'; grade = 'B'; risk.push('A股有承接但未达A级确认；仅观察，不进入操作清单'); }
      else if (aPct >= 1.0) { action = reaction === 'stall' ? '高开滞涨·观察' : '冲高未承接·观察'; grade = 'C'; risk.push('A股涨幅主要来自开盘缺口，开盘后承接不足；不追'); }
      else if (aPct >= 0.25 && corroborated) { action = '偏多·观察'; grade = 'C'; risk.push('A股映射涨幅温和，尚未形成可确认的承接'); }
      else if (aPct <= -0.25) { action = '背离·观察不追'; grade = 'C'; risk.push('外盘走强但A股映射板块走弱，传导暂未被资金认可'); }
      else { action = '信号弱·观察'; grade = 'C'; risk.push('A股映射板块几乎平盘，方向不明确'); }
    } else if (direction === 'bearish') {
      if (aState !== 'live') { action = '预期偏空/防回调'; grade = 'C'; }
      else if (aPct <= -th.aBoardChase) { action = '回避·不抄底'; grade = 'B'; risk.push('A股板块跌幅已大，左侧接刀风险高'); }
      else if (aPct <= -th.aBoardWeak) { action = '弱·回避'; grade = 'B'; risk.push('风险已开始释放'); }
      else { action = '观察·减仓回避'; grade = 'C'; risk.push('外盘已转弱但A股尚抗跌，警惕补跌'); }
    } else {
      if (aState === 'live' && Math.abs(aPct) >= 1.2) { action = aPct > 0 ? 'A股独立走强·按内部逻辑' : 'A股走弱·按内部逻辑'; grade = 'C'; }
    }
    if (aState === 'live' && boardRows.length && Math.abs(aPct) >= 2 && direction !== 'neutral') risk.push('板块日内波动较大，注意仓位与止盈');
    // 变化量（较上次分析）
    let scoreDelta = null; if (prevScore != null) scoreDelta = round(strength - prevScore, 1);
    results.push({
      id: theme.id, name: theme.name, direction, driverAvg, strength, scoreDelta, grade, action, aState, aPct, corroborated,
      gapPct, fromOpenPct, reaction, reactionTag, breadthRatio, mainNetPct: flowPct, netTotal, aOpenCount,
      evidenceComplete, evidenceMissing,
      boards: boardRows, aSource: aState === 'live' ? aSource : null, drivers: drivers.map((d) => ({ ...d, pctText: pct(d.pct), closeText: d.closePct != null ? pct(d.closePct) : null, givebackText: d.giveback != null ? `${Math.round(d.giveback * 100)}%` : null, overnightText: d.overnightTotal != null ? pct(d.overnightTotal) : null, deltaText: d.delta != null ? (d.delta > 0 ? '+' : '') + d.delta.toFixed(2) + 'pp' : null })),
      logic: theme.logic, counter: theme.counter, risks: risk, trigger: theme.trigger,
    });
  }
  results.sort((a, b) => Math.abs(b.strength - 50) - Math.abs(a.strength - 50));
  // 排名：机会按强度、风险按弱势
  // 只有达到 A/B 级的主题才进入“可操作机会”；C 级只留在观察表，避免把噪音包装成建议。
  const opportunities = results.filter((t) => t.direction === 'bullish' && t.strength >= 55 && ['A', 'B'].includes(t.grade)).sort((a, b) => rankBull(b) - rankBull(a));
  const risks = results.filter((t) => t.direction === 'bearish' && t.strength <= 45).sort((a, b) => rankBear(a) - rankBear(b));
  return { themes: results, opportunities, risks, openingLock };
}
function rankBull(t) {
  const map = { A: 3, B: 2, C: 1 }; const a = map[t.grade] || 0;
  const boardOk = t.aState === 'live' && t.corroborated && t.aPct != null ? t.aPct : 0;
  return a * 100 + boardOk * 5 + t.strength;
}
function rankBear(t) { const map = { A: 3, B: 2, C: 1 }; return (map[t.grade] || 0) * 100 - (t.aPct ?? 0) * 3 + (100 - t.strength); }

// A股整体情绪：指数涨跌 + 涨跌家数比 + 成交额
export function scoreCnSentiment(cnIndices, cfg) {
  if (!cnIndices?.length) return null;
  const sh = cnIndices.find((x) => x.code === '000001'); const cyb = cnIndices.find((x) => x.code === '399006'); const zz1000 = cnIndices.find((x) => x.code === '000852');
  // 只用真正带涨跌家数的指数（同花顺备用源不提供）；避免把缺失当 0 拉偏广度。
  const breadth = cnIndices.filter((x) => x.up != null && x.down != null && Number.isFinite(x.up) && Number.isFinite(x.down));
  const totalUp = breadth.length ? breadth.reduce((s, x) => s + x.up, 0) : null;
  const totalDown = breadth.length ? breadth.reduce((s, x) => s + x.down, 0) : null;
  const ratio = totalUp + totalDown > 0 ? totalUp / (totalUp + totalDown) : null;
  let score = 50; if (sh?.pct != null) score += sh.pct * 8; if (cyb?.pct != null) score += cyb.pct * 7; if (ratio != null) score += (ratio - 0.5) * 80;
  score = clamp(Math.round(score), 0, 100);
  const state = score >= 62 ? '偏强' : score <= 38 ? '偏弱' : '震荡/分化';
  return { score, state, totalUp, totalDown, ratio: round(ratio, 3), breadthCount: breadth.length, totalCount: cnIndices.length, indices: cnIndices, small: zz1000 };
}

// 早报：新闻 → 受益/承压/待确认板块（词典 + A股板块映射；不调用 LLM）
// 每个规则带优先级：一条新闻命中多个主题时，只保留最具体的主题（例如“固态电池”不应同时被归入“消费电子/机器人”）；
// 规则偏向精确主题词，避免“苹果智能家居配件/泛AI词汇”把无关板块带入偏多榜。
const NEWS_RULES = [
  { theme: 'storage', re: /(美光|海力士|闪存|闪迪|NAND|DRAM|高带宽内存|HBM|(存储|内存).{0,6}(涨价|缺货|合约价|需求)|存储芯片|SSD)/i, tags: ['受益候选'], p: 8 },
  { theme: 'semicap', re: /(阿斯麦|ASML|应用材料|泛林|科磊|东京电子|半导体设备|光刻机|刻蚀设备|晶圆设备|台积电.{0,16}(资本开支|扩产|先进制程|营收|业绩)|(先进制程|晶圆厂).{0,12}(投资|扩产|建设))/i, tags: ['受益候选', '需看消息方向'], p: 9 },
  { theme: 'robot', re: /(人形机器人|Optimus|减速器|机器人执行器|丝杠|谐波|具身智能|Figure\s*\d|宇树|智元机器人|工业机器人|机器换人)/i, tags: ['受益候选'], p: 9 },
  { theme: 'ev', re: /(新能源车|新能源汽车|电动车|智能驾驶|自动驾驶|Robotaxi|蔚来|小鹏|理想汽车|比亚迪|特斯拉.{0,12}(交付|涨价|降价|销量|毛利|财报)|锂电|动力电池)/i, tags: ['受益候选'], p: 7 },
  { theme: 'gold', re: /(现货黄金|黄金价格|金价|现货白银|白银价格|贵金属|COMEX黄金|金矿)/i, tags: ['受益候选', '商品价格直接相关'], p: 8 },
  { theme: 'oil', re: /(原油|油价|布伦特|WTI|OPEC|欧佩克|成品油|炼化|天然气价格|LNG)/i, tags: ['受益候选', '地缘风险'], p: 8 },
  { theme: 'copper', re: /(铜价|铜矿|COMEX铜|沪铜|LME铜|工业金属|电解铝|氧化铝|稀土价格|碳酸锂价格)/i, tags: ['受益候选'], p: 8 },
  { theme: 'biotech', re: /(创新药|生物科技|生物制药|ADC|双抗|GLP-?1|减重药|减肥药|礼来|诺和诺德|FDA.{0,12}(批准|受理)|上市许可|license|授权交易)/i, tags: ['受益候选'], p: 8 },
  { theme: 'ai_power', re: /(数据中心.{0,12}(缺电|用电|电力)|燃气轮机|小型模块化|SMR|核电|变压器|HVDC|服务器电源|储能.{0,8}(订单|中标|招标))/i, tags: ['受益候选'], p: 7 },
  { theme: 'ai_power', re: /(电网.{0,12}(投资|负荷|建设)|特高压|新型电力系统)/i, tags: ['关联主题', '国内景气'], p: 5 },
  { theme: 'ai_power', re: /(固态电池|钠离子电池|储能电池)/i, tags: ['受益候选'], p: 9 },
  { theme: 'battery', re: /(固态电池|钠离子电池|电解液|隔膜|磷酸铁锂|三元电池|麒麟电池|电池回收|锂电.{0,8}(扩产|投资|出海)|碳酸锂)/i, tags: ['受益候选'], p: 9 },
  { theme: 'apple_chain', re: /(苹果.{0,20}(发布会|新品|备货|订单|供应链|指引|财报|产线)|iPhone|AirPods|Apple Watch|果链)/i, tags: ['受益候选'], p: 7 },
  { theme: 'ai_end', re: /(AI手机|AI眼镜|智能眼镜|折叠屏|端侧AI|AI PC|AIPC|消费电子.{0,8}(出货|销量|涨价|备货)|可穿戴|高通骁龙|联发科.{0,8}(天玑|发布)|Meta.{0,8}智能眼镜)/i, tags: ['受益候选'], p: 7 },
  { theme: 'cpo', re: /(800G|1\.6T|3\.2T|CPO|光模块|高速铜连接|光芯片|硅光|硅光模块|光通信)/i, tags: ['受益候选'], p: 8 },
  { theme: 'ai_compute', re: /(英伟达|NVIDIA|GPU|算力|数据中心|AI\s?(服务器|芯片|模型|基础设施)|OpenAI|微软.{0,10}(Azure|云|资本开支|AI)|谷歌.{0,10}(Gemini|TPU|云)|甲骨文.{0,10}(云|协议|订单)|云厂商.{0,8}(资本开支|capex)|超大规模|CoreWeave|博通.{0,10}(AI|定制芯片))/i, tags: ['受益候选'], p: 6 },
  { theme: 'us_fin', re: /(美联储|鲍威尔|联邦基金利率|非农就业|CPI|PCE|美债收益率|10年期美债|美元指数|欧洲央行|日本央行|英国央行|韩国央行|日本国债收益率|韩国.{0,6}加息|韩国.{0,6}降息)/i, tags: ['宏观·影响全局'], p: 10 },
  { theme: 'hk_platform', re: /(恒生科技|恒生指数|港股.{0,8}(收涨|收跌|走强|走弱|午盘|开盘|反弹)|南向资金|港股通|腾讯控股|阿里巴巴-W|美团-W)/i, tags: ['情绪参考'], p: 10 },
  { theme: 'china_adr', re: /(中概股|纳斯达克中国金龙|热门中概|阿里ADR|拼多多ADR|京东ADR|富途|理想汽车美股|蔚来美股|小鹏汽车美股)/i, tags: ['中国资产情绪'], p: 9 },
  { theme: 'china_proxy', re: /(富时中国A50|A50期货|A50指数|北向资金|人民币汇率|离岸人民币|在岸人民币|中央经济工作会议|国常会|政治局会议)/i, tags: ['中国资产情绪'], p: 10 },
  { theme: 'defense', re: /(军工电子|国防军工|军贸订单|军工订单|商业航天|卫星互联网|卫星发射|火箭发射|航天装备)/i, tags: ['受益候选'], p: 9 },
  { theme: 'defense', re: /(地缘冲突|军事冲突|空袭|导弹袭击|俄乌停火|中东局势|红海.{0,8}(袭击|航运))/i, tags: ['地缘风险', '情绪事件'], p: 6 },
];
// 补充：这些主题的候选板块名称从 themes 取；测试用
export const NEWS_THEME_IDS = [...new Set(NEWS_RULES.map((r) => r.theme))];
const STOCK_RULES = [
  [/英伟达|Nvidia/i, ['NVDA', '算力', 'CPO']], [/微软/i, ['MSFT']], [/谷歌|Gemini/i, ['GOOGL']], [/亚马逊/i, ['AMZN']], [/Meta/i, ['META']], [/甲骨文|Oracle/i, ['ORCL']],
  [/苹果|iPhone|AAPL/i, ['AAPL']], [/台积电|TSMC/i, ['TSM', '^TWII']], [/阿斯麦|ASML/i, ['ASML']], [/东京电子/i, ['8035.T']], [/三星电子/i, ['005930.KS']], [/海力士/i, ['000660.KS']],
  [/特斯拉|Tesla/i, ['TSLA']], [/美光/i, ['MU']], [/博通|Broadcom/i, ['AVGO']], [/AMD|超威/i, ['AMD']], [/英特尔|Intel/i, ['INTC']], [/高通/i, ['QCOM']],
  [/比特币|加密货币/i, ['^NDX']], [/英伟达/i, ['NQ=F']], [/美联储|降息|加息/i, ['ES=F', 'DX=F']], [/日经/i, ['^N225']], [/恒生|恒指/i, ['^HSI']], [/油价|原油/i, ['CL=F']], [/黄金|金价/i, ['GC=F']],
];
const POLARITY_ZH = { positive: '偏多', negative: '偏空/风险', mixed: '分歧/需看细节', unknown: '方向待确认' };
// 优先级：命中多个主题时按 p 从高到低分组，只有最高档主题保留（最多 2 个同档），减少泛化词带偏。
// 偏向判定只使用标题（新闻正文常含“利好兑现/风险提示”等反向表述），正文仅做辅助证据；不依赖远端 LLM 分类。
export function classifyNews(items, cfg, { max = 140, since = 0 } = {}) {
  const out = []; const themeSet = new Map(cfg.themes.map((t) => [t.id, t])); const boardName = (code) => cfg._boardName?.(code) || code;
  const seen = new Set();
  for (const it of items) {
    if (!it.text || it.publishedAt < since) continue;
    // 只按标题归类。新浪快讯正文常把标题扩写成一大段，夹带“机器人/原油/数据中心”等举例词；
    // 全文匹配会把一条民企应用场景发布会误归给机器人或油气，造成主题新闻数量和偏向严重放大。
    const title = it.title || ''; const s = title || it.text.slice(0, 180); if (seen.has(it.id)) continue; seen.add(it.id);
    const tags = []; const hits = [];
    for (const r of NEWS_RULES) if (r.re.test(s)) hits.push(r);
    if (!hits.length && !STOCK_RULES.some(([re]) => re.test(title))) continue;
    hits.sort((a, b) => b.p - a.p); const topP = hits[0]?.p ?? 0; const chosen = [];
    for (const h of hits) { if (h.p < topP - 1) continue; if (hits.indexOf(h) >= 0 && chosen.filter((c) => c.p === h.p).length >= 2) continue; chosen.push(h); if (!tags.includes(h.tags[0])) tags.push(h.tags[0]); }
    const themeIds = new Set(chosen.map((h) => h.theme)); const stocks = new Set();
    for (const [re, syms] of STOCK_RULES) if (re.test(s)) for (const x of syms) stocks.add(x);
    let polarity = 0; let impact = '方向待确认';
    if (themeIds.size) {
      // 标题优先，标题无信号再看正文首句
      const t = title || s.slice(0, 80);
      const negative = /(暴跌|重挫|大跌|下挫|跌超|跌逾|收跌|走低|转跌|熔断|下修|下调|削减|减产|利空|制裁|出口管制|禁令|限制措施|调查|处罚|罚款|反垄断|起诉|违约|破产|退市|召回|事故|失窃|被盗|否决|衰退|熊市|疲软|不及预期|低于预期|不及|裁员|停摆|警告)/i;
      const positive = /(暴涨|大涨|飙升|上扬|走高|收涨|涨超|涨逾|涨停|突破|创新高|上调|上修|超预期|利好|扩产|涨价|提价|提货|增长|强劲|中标|签约|大单|订单|获批|批准|上市许可|量产|供不应求|短缺|紧缺|复苏|反弹|合作)/i;
      // 政策文件中的“支持/发布/推进”不等于股价利好；没有明确市场方向词时保留待确认。
      if (positive.test(t) && !negative.test(t)) { polarity = 1; impact = '偏多'; }
      else if (negative.test(t) && !positive.test(t)) { polarity = -1; impact = '偏空/风险'; }
      else if (positive.test(t) && negative.test(t)) { polarity = 0; impact = '分歧/需看细节'; }
      else { polarity = 0; impact = '方向待确认'; }
    }
    if (themeIds.size) {
      out.push({ id: it.id, source: it.source, title: it.title, text: it.text, textShort: it.text.length > 190 ? it.text.slice(0, 190) + '…' : it.text, url: it.url, publishedAt: it.publishedAt, tags, themeIds: [...themeIds], themes: [...themeIds].map((id) => themeSet.get(id)?.name).filter(Boolean), boards: [...themeIds].flatMap((id) => (themeSet.get(id)?.boards || []).map((c) => boardName(c))), stocks: [...stocks], impact, polarity, priority: topP, important: it.important, textLen: it.text.length });
    }
  }
  // 按优先级 → 有方向 → 时间排序
  out.sort((a, b) => (b.priority - a.priority) || ((b.impact === '偏多' || b.impact === '偏空/风险') - (a.impact === '偏多' || a.impact === '偏空/风险')) || (b.publishedAt || 0) - (a.publishedAt || 0));
  // 同一主题最多保留 12 条代表新闻。否则“全球央行”这类 p=10 的高频快讯会占满 max 配额，
  // 把存储、半导体、机器人等真正可用于A股映射的产业新闻挤掉；主题汇总仍基于这 12 条样本。
  const perTheme = new Map(); const diversified = [];
  for (const n of out) {
    const primaryTheme = n.themeIds[0]; const count = perTheme.get(primaryTheme) || 0;
    if (count >= 12) continue;
    perTheme.set(primaryTheme, count + 1); diversified.push(n);
  }
  return diversified.slice(0, max);
}
export function themeTagSummary(news, themes) {
  const map = new Map();
  for (const n of news) for (const t of n.themeIds || []) {
    if (!map.has(t)) map.set(t, { themeId: t, name: themes.find((x) => x.id === t)?.name || t, bullish: 0, bearish: 0, neutral: 0, hits: 0, samples: [] });
    const e = map.get(t); e.hits++; if (n.polarity > 0) e.bullish++; else if (n.polarity < 0) e.bearish++; else e.neutral++;
    if (e.samples.length < 3) e.samples.push(n.title.slice(0, 46));
  }
  return [...map.values()].sort((a, b) => (b.bullish - b.bearish) - (a.bullish - a.bearish));
}

// 快照差分告警：重点指数/期货/个股较上次超过阈值跳变，或方向翻转。
export function diffSignals(prev, cur, cfg) {
  const alerts = []; if (!prev?.quotes || !cur?.quotes) return alerts;
  const pm = new Map(); for (const q of [...prev.quotes.indices, ...prev.quotes.commodities, ...prev.quotes.stocks]) pm.set(q.id || q.symbol, q);
  const items = [...cur.quotes.indices.map((q) => ['index', q]), ...cur.quotes.commodities.map((q) => ['commodity', q]), ...cur.quotes.stocks.map((q) => ['stock', q])];
  for (const [kind, q] of items) {
    const p = pm.get(q.id || q.symbol); if (!p) continue;
    const curPct = q.market === 'US' && q.ext ? q.ext.pctVsClose : q.pct; const prevPct = p.market === 'US' && p.ext ? p.ext.pctVsClose : p.pct;
    if (curPct == null || prevPct == null) continue;
    const diff = curPct - prevPct; const key = q.id || q.symbol;
    let th = kind === 'stock' && q.market === 'US' ? cfg.thresholds.usPremove : kind === 'stock' ? 2.2 : kind === 'commodity' ? 0.9 : q.region === 'HK' || q.region === 'CN' ? 0.9 : 1.1;
    if (['GC=F', 'SI=F', 'CL=F', 'HG=F', 'CHA50CFD', 'HSI=F', 'DX=F'].includes(key)) th = key === 'SI=F' || key === 'HG=F' ? 1.4 : 0.8;
    let type = null;
    if (Math.abs(diff) >= th) type = diff > 0 ? 'jump_up' : 'jump_down';
    else if (prevPct > 0.25 && curPct < -0.2) type = 'flip_down'; else if (prevPct < -0.25 && curPct > 0.2) type = 'flip_up';
    if (type) alerts.push({ type, key, name: q.name, kind, market: q.market || q.region || '', pctNow: round(curPct, 2), pctPrev: round(prevPct, 2), deltaPp: round(diff, 2), at: cur.quotes.at || Date.now() });
  }
  return alerts;
}

// 盘中操作建议：用主题机会 + A股情绪拼出清晰的结构化建议；不构成个人投资建议。
export function buildPlaybook(snapshot, marketView, themeView, cnSentiment, cfg) {
  const th = cfg.thresholds; const now = snapshot.at;
  const state = marketStateCN(now, cfg, snapshot);
  const isTrading = !!state?.isTrading;
  // 交易日历未覆盖该日期时，只采集不分析：不出机会、不出观察名单、不给仓位建议。
  const calendarBlocked = state?.analysisAllowed === false;
  // 只有 A 股交易时段且映射板块已实时验证的机会，才进入可操作清单。
  // 盘前/午休/收盘后或板块行情缺失时，只保留主题预判，不给仓位与执行动作。
  const verified = (t) => t.aState === 'live';
  // V2：只有 A 级进入可执行清单；B 级只做观察名单，不再写“轻仓试错”。
  const locked = !!themeView.openingLock;
  const pos = isTrading && !locked && !calendarBlocked ? themeView.opportunities.filter((t) => verified(t) && t.grade === 'A').slice(0, 5) : [];
  const watch = isTrading && !locked && !calendarBlocked ? themeView.opportunities.filter((t) => verified(t) && t.grade === 'B').slice(0, 5) : [];
  const neg = isTrading && !calendarBlocked ? themeView.risks.filter(verified).slice(0, 4) : [];
  const fading = isTrading && !calendarBlocked ? themeView.themes.filter((t) => verified(t) && t.direction === 'bullish' && t.reaction === 'fade').slice(0, 4) : [];
  const riskLevel = cnSentiment ? cnSentiment.score : null;
  let stance = isTrading ? '中性/等待信号' : '非交易时段·仅作预判（等待A股实时验证）';
  if (calendarBlocked) stance = '交易日历未覆盖该日期·仅采集不分析（请更新 a_trade_dates.json）';
  else if (locked) stance = '开盘观察期（09:30–09:45 只记录，不出新机会）';
  else if (isTrading && pos.some((t) => t.grade === 'A') && (!cnSentiment || cnSentiment.score >= 45)) stance = '结构性进攻（A级主题分歧低吸）';
  else if (isTrading && neg.length >= 2 && neg.some((t) => t.grade === 'B')) stance = '防守优先（回避弱势映射）';
  else if (isTrading && pos.length && !neg.length) stance = '偏多·轻仓试错';
  else if (isTrading && neg.length && !pos.length) stance = '偏空·控制仓位';
  return {
    at: now, sessionState: state, stance, openingLock: locked, calendarBlocked,
    positionSuggestion: !isTrading ? { maxPos: '未生成仓位建议；等待A股交易时段实时验证', singleMax: '—' } : calendarBlocked ? { maxPos: '未生成仓位建议；交易日历未覆盖该日期，仅采集外围行情', singleMax: '—' } : locked ? { maxPos: '未生成仓位建议；09:30–09:45 只记录开盘与承接，09:45 后再评估', singleMax: '—' } : stance.startsWith('结构性进攻') ? { maxPos: '建议研究仓位上限 50%-60%（按个人风险承受能力自行下调）', singleMax: '单一主题≤20%，单只个股不做重仓' } : stance.startsWith('防守') || stance.startsWith('偏空') ? { maxPos: '建议总仓位≤30%，优先降暴露而非补仓', singleMax: '不新增弱势映射方向' } : { maxPos: '建议总仓位 30%-50%，以回踩低吸为主，不追高', singleMax: '单一主题≤15%' },
    do: pos.length ? pos.map((t) => ({ id: t.id, name: t.name, grade: t.grade, action: t.action, strength: t.strength, aPct: t.aPct, gapPct: t.gapPct, fromOpenPct: t.fromOpenPct, reactionTag: t.reactionTag, boards: t.boards.slice(0, 3).map((b) => b.name), trigger: t.drivers.slice(0, 3).map((d) => `${d.name} ${d.pctText}`), condition: `${t.aSource === 'ths' ? '同花顺映射指数' : t.aSource === 'mixed' ? 'A股板块（东财+同花顺混合）' : 'A股板块'}开盘后承接已确认（自开盘 ${pct(t.fromOpenPct)}，涨幅未过热）；只在分歧回踩不破开盘价/分时均线时考虑小仓试错，不追高，不重仓；主力资金与成分广度缺失时需另行确认` })) : [],
    watch: watch.length ? watch.map((t) => ({ id: t.id, name: t.name, grade: t.grade, action: t.action, strength: t.strength, aPct: t.aPct, gapPct: t.gapPct, fromOpenPct: t.fromOpenPct, reactionTag: t.reactionTag, boards: t.boards.slice(0, 3).map((b) => b.name), trigger: t.drivers.slice(0, 3).map((d) => `${d.name} ${d.pctText}`), condition: '仅观察，不进入操作清单；等后续 5 分钟档位出现承接确认再评估' })) : [],
    dont: [
      ...neg.map((t) => ({ id: t.id, name: t.name, action: t.action, reason: t.drivers.slice(0, 2).map((d) => `${d.name} ${d.pctText}`).join('、'), boards: t.boards.slice(0, 3).map((b) => b.name) })),
      ...fading.map((t) => ({ id: t.id, name: t.name, action: t.action, reason: `缺口 ${pct(t.gapPct)} → 自开盘 ${pct(t.fromOpenPct)}，开盘承接失败`, boards: t.boards.slice(0, 3).map((b) => b.name) })),
      { id: 'discipline', name: '纪律', action: '禁止追高', reason: `A股映射板块当前涨幅≥${th.aBoardChase}% 时，即使外盘利好也不追；买入前设定可承受的止损位与时间止损` },
      { id: 'opening', name: '开盘验证', action: '高开兑现不追', reason: '隔夜强势只解释开盘；开盘后跌破开盘价/30分钟低点一律按兑现处理，不补仓、不抄底' },
    ],
    stopLoss: '参考：单笔最大亏损不超过总资金 1%-2%；主题跌破今日分时前低/关键均线则减仓；T+1 制度下当日买入不能当日卖出，需预留隔夜风险。',
    invalidation: '失效条件：外盘驱动回落至中性区、A股板块由强转绿、北向/主力资金持续流出、出现相反政策或公司公告。',
    disclaimer: '仅为信息研究与辅助决策，不构成投资建议；不预测确定收益，不保证数据无误。',
    calendarNotes: cfg.calendarNotes.filter((x) => x.month === +shParts(new Date(now)).date.slice(5, 7)),
  };
}
// 简化 A 股交易状态（不依赖外部日历也能跑；有日历则更准确）
function marketStateCN(now, cfg, snapshot) { return snapshot.session || null; }
