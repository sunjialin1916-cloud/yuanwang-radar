// 编排引擎：tick（盘中周期）/ morning（早报）/ collect（仅采集）——供后台服务、CLI、DSH 调用、回测共用。
import { config } from '../config.mjs';
import { shParts, aSession, prevTradingDay, nextTradingDay, WEEKDAY_ZH, dayKey, fromMin, toMin } from './time.mjs';
import { fetchAllQuotes, collectNews, fetchCnIndices, fetchBoards, fetchThsMarket, fetchA50Etf, loadCatalog, loadHolidays } from './providers.mjs';
import { buildMarketView, scoreThemes, scoreCnSentiment, buildPlaybook, diffSignals, classifyNews, themeTagSummary, deriveRows } from './engine.mjs';
import { store, ensureDirs, pruneOldSnapshots } from './store.mjs';
import { renderTick, renderMorning } from './reports.mjs';
import { recordTickSignals } from '../research/ledger.mjs';

const round = (v, d = 2) => v == null ? null : Math.round(v * 10 ** d) / 10 ** d;
const ALERT_ZH = { jump_up: '急升', jump_down: '急跌', flip_up: '由跌转涨', flip_down: '由涨转跌' };
const GRADE_ORDER = { A: 3, B: 2, C: 1 };

export function loadRuntimeCatalog() { return { ...loadCatalog(), holidaysData: loadHolidays() }; }

// 传给 aSession 的日历：优先使用已导出的 A 股交易日历（唯一权威，覆盖调休与法定假日）。
export function sessionCalendar(cat) {
  const h = cat?.holidaysData || { dates: [], known: false };
  const dates = cat?.dates || [];
  const hasCal = dates.length > 0 && !!cat?.datesSet;
  return {
    dates: h.dates || [], nameByDate: h.nameByDate || {}, known: !!h.known, year: h.year ?? null,
    tradeDates: hasCal ? cat.datesSet : null,
    tradeDateRange: hasCal ? { from: dates[0], to: dates[dates.length - 1] } : null,
  };
}

export async function collectSnapshot(cfg = config, runtimeCatalog = null) {
  const cat = runtimeCatalog || loadRuntimeCatalog();
  const [q, a50] = await Promise.all([fetchAllQuotes(cfg), fetchA50Etf(cfg)]);
  const at = Date.now();
  const session = aSession(new Date(at), cfg, sessionCalendar(cat));
  const snapshot = { at, quoteAtMs: q.at, fetchedAt: at, session, quotes: q.quotes, fetchErrors: q.errors, a50Etf: a50 || [] };
  await ensureDirs(); await store.saveSnapshot(snapshot);
  return snapshot;
}

function boardMap(cnBoards) { return new Map((cnBoards || []).map((b) => [b.code, b])); }

// 合并东财与同花顺 A 股指数：价格/涨跌幅优先同花顺快照，东财只补涨跌家数等广度字段。
// 返回 {indices, source}；没有同花顺数据时原样返回东财数据。
export function mergeCnIndices(em, ths) {
  const emRows = Array.isArray(em) ? em : [];
  const thsRows = Array.isArray(ths) ? ths : [];
  if (!thsRows.length) return { indices: emRows, source: emRows.length ? 'eastmoney' : null };
  const emBy = new Map(emRows.map((x) => [x.code, x]));
  const out = thsRows.map((t) => {
    const e = emBy.get(t.code);
    return { ...t, up: e?.up ?? null, down: e?.down ?? null, flat: e?.flat ?? null, turnover: e?.turnover ?? null, breadthSource: e && e.up != null && e.down != null ? 'eastmoney' : null };
  });
  for (const e of emRows) if (!out.some((x) => x.code === e.code)) out.push({ ...e, source: 'eastmoney' });
  return { indices: out, source: emRows.length ? 'ths+eastmoney' : 'ths' };
}

// 主题 → 实际用于验证的行：优先东财板块（有资金/广度字段），该主题没有任何东财板块时用同花顺映射指数。
export function buildThemeBoards(cfg, cnBoards, thsMarket) {
  const emMap = boardMap(cnBoards); const map = new Map();
  for (const theme of cfg.themes) {
    const emRows = theme.boards.map((code) => emMap.get(code)).filter(Boolean).map((b) => ({ ...b, source: 'eastmoney' }));
    if (emRows.length) { map.set(theme.id, emRows); continue; }
    const thsRows = thsMarket?.themeBoards?.[theme.id];
    if (Array.isArray(thsRows) && thsRows.length) map.set(theme.id, thsRows);
  }
  return map;
}

export function buildDataIssues(snapshot, session, cnSentiment, themeBoards) {
  const issues = Object.entries(snapshot.fetchErrors || {}).map(([k, v]) => `${k}: ${v}`).slice(0, 12);
  if (session.isTrading && !cnSentiment) issues.push('A股指数实时数据未取到（东方财富、同花顺均失败或未登录）');
  if (session.isTrading && !themeBoards.size) issues.push('A股板块/映射指数实时数据未取到（东方财富、同花顺均失败），主题验证降级为纯外盘驱动');
  // 东财板块全部失败、只剩同花顺映射指数时，证据门会把 A 级压成 B，必须在 dataIssues 显式提示（不能只写在 dataNotes）
  if (session.isTrading && themeBoards.size && ![...themeBoards.values()].some((rows) => rows.some((b) => b.source === 'eastmoney'))) {
    issues.push('东方财富板块行情未取到（全部回退同花顺映射指数）：缺主力资金与成分广度，A 级证据不完整，最高只能给 B');
  }
  return issues;
}

export function buildDataNotes(session, cnIndices, themeBoards) {
  if (!session.isTrading) return [];
  const notes = [];
  if ((cnIndices || []).some((x) => x.source === 'ths')) {
    const hasBreadth = (cnIndices || []).some((x) => x.up != null && x.down != null);
    notes.push(`A股指数行情使用同花顺金融数据 API 指数快照${hasBreadth ? '；成分涨跌家数来自东方财富' : '；同花顺备用源不提供成分涨跌家数，广度未计入情绪分'}`);
  }
  let emThemes = 0; let thsThemes = 0;
  for (const rows of themeBoards.values()) { if (rows.some((b) => b.source === 'ths')) thsThemes++; else emThemes++; }
  if (thsThemes) notes.push(`${thsThemes} 个主题的 A 股验证使用同花顺映射指数涨跌幅（无主力资金/成分广度）；${emThemes} 个主题使用东方财富板块`);
  return notes;
}

// 盘中分析：输入最新快照（若未传则实时采集）、实时 A 股数据。
export async function analyzeTick({ snapshot = null, cnIndices = null, cnBoards = null, thsMarket = null, alerts = [], cfg = config, prevScoreMap = null, now = Date.now(), a50Etf = null, runtimeCatalog = null } = {}) {
  const cat = runtimeCatalog || loadRuntimeCatalog();
  if (!snapshot) {
    // 单次 CLI 调用：从最新快照读取或采集
    const last = (await store.lastSnapshots(1))[0]; snapshot = last && now - last.at < 90000 ? last : await collectSnapshot(cfg, cat);
  }
  if (cnIndices === null) { try { cnIndices = await fetchCnIndices(cfg); } catch { cnIndices = null; } }
  if (cnBoards === null) { try { cnBoards = await fetchBoardSet(cfg, snapshot, cat); } catch { cnBoards = null; } }
  // 以“分析时刻”的北京时间为准，不信任快照内嵌的旧 session：
  // 60 秒内的盘前/午休快照会在 09:30/13:00 首个 tick 被复用，旧 session 会把交易时段误判为休市。
  const session = aSession(new Date(now), cfg, sessionCalendar(cat));
  if (session.isTrading && (cnIndices === null || cnBoards === null) && !thsMarket) {
    try { thsMarket = await fetchThsMarket(); } catch { thsMarket = null; }
  }
  if (thsMarket?.indices?.length) cnIndices = mergeCnIndices(cnIndices, thsMarket.indices).indices;
  const market = buildMarketView(snapshot, cfg);
  const aBoardsMap = boardMap(cnBoards);
  const themeBoards = buildThemeBoards(cfg, cnBoards, thsMarket);
  const prevSnaps = await store.lastSnapshots(2); const prevSnap = prevSnaps.find((s) => s.at < snapshot.at);
  const prevThemes = prevScoreMap || (await store.latestTick(() => true).catch(() => null));
  // 上一周期主题分（仅用于展示变化）
  const prevScore = {}; try { const prevTick = await store.latestTick(); if (prevTick?.analysis?.themes) for (const t of prevTick.analysis.themes) prevScore[t.id] = t.strength; } catch { /* ignore */ }
  const themeView = scoreThemes(market, cfg, { aBoards: aBoardsMap.size ? aBoardsMap : null, themeBoards, prevSnapshot: prevSnap, now });
  for (const t of themeView.themes) { if (prevScore[t.id] != null) t.scoreDelta = round(t.strength - prevScore[t.id], 1); }
  const cnSentiment = scoreCnSentiment(cnIndices, cfg);
  const playbook = buildPlaybook({ at: snapshot.at, session }, market, themeView, cnSentiment, cfg);
  const al = (alerts || []).map((a) => ({ ...a, alertText: `${ALERT_ZH[a.type] || '异动'}：${a.name} ${a.pctPrev > 0 ? '+' : ''}${a.pctPrev}% → ${a.pctNow > 0 ? '+' : ''}${a.pctNow}%（${a.deltaPp > 0 ? '+' : ''}${a.deltaPp}pp）` }));
  const dataIssues = buildDataIssues(snapshot, session, cnSentiment, themeBoards);
  const dataNotes = buildDataNotes(session, cnIndices, themeBoards);
  const analysis = { at: snapshot.at, generatedAt: now, market, themes: themeView.themes, opportunities: themeView.opportunities, risks: themeView.risks, cnSentiment, playbook, a50Etf: a50Etf || snapshot.a50Etf || [], alerts: al, dataIssues, dataNotes };
  return { analysis, snapshot, cnIndices, cnBoards, thsMarket, marketView: market, themeView, cnSentiment };
}

async function fetchBoardSet(cfg, snapshot, cat) {
  const codes = [...new Set(cfg.themes.flatMap((t) => t.boards))];
  return fetchBoards(codes);
}

export async function runTick({ cfg = config, now = Date.now(), force = false, persist = true, notify = true } = {}) {
  await ensureDirs();
  const cat = loadRuntimeCatalog();
  const cal = sessionCalendar(cat);
  const session = aSession(new Date(now), cfg, cal);
  const part = shParts(new Date(now));
  const step = cfg.tickAnalysisMinutes || 5;
  const slot = Math.floor(part.minutes / step) * step;
  const slotKey = `${part.date} ${slot}`;
  // 采集：60 秒内的快照直接复用，避免重复打接口
  const prevs = await store.lastSnapshots(3); const lastSnap = prevs[0];
  let latest = null; let prevSnap = null;
  if (!force && lastSnap && now - lastSnap.at < 60e3) { latest = lastSnap; prevSnap = prevs[1] || null; }
  else { latest = await collectSnapshot(cfg, { ...cat }); prevSnap = lastSnap && lastSnap.at < latest.at ? lastSnap : (prevs[1] || null); }
  const alerts = diffSignals(prevSnap, latest, cfg);
  if (alerts.length) await store.appendAlerts(alerts);
  // 仅在 A 股交易时段取 A 股实时数据；其他时段给 null
  let cnIndices = null; let cnBoards = null; let thsMarket = null;
  if (session.isTrading) {
    const [ciS, cbS, thsS] = await Promise.allSettled([fetchCnIndices(cfg), fetchBoardSet(cfg, latest, cat), fetchThsMarket()]);
    const ci = ciS.status === 'fulfilled' ? ciS.value : null;
    cnBoards = cbS.status === 'fulfilled' ? cbS.value : null;
    thsMarket = thsS.status === 'fulfilled' ? thsS.value : null;
    cnIndices = mergeCnIndices(ci, thsMarket?.indices).indices;
  }
  const result = await analyzeWithData({ snapshot: latest, cnIndices, cnBoards, thsMarket, alerts, cfg, now, cat, cal });
  const { analysis: a } = result;
  const tick = { id: `slot-${slotKey.replace(/[^\w]/g, '-')}`, slotKey, at: now, date: part.date, hhmm: part.hhmm, time: part.hhmmss, session, analysis: a, cnIndices, cnBoards: cnBoards?.map(compactBoard), thsMeta: thsMarket ? { fetchedAt: thsMarket.fetchedAt, timestamp: thsMarket.timestamp, returnedCount: thsMarket.returnedCount, requestedCount: thsMarket.requestedCount, missingCodes: thsMarket.missingCodes } : null, alerts, changed: [], kind: 'tick' };
  // 相对上一周期的变化
  const prevTick = await store.latestTick(); if (prevTick?.analysis) tick.changed = diffTick(prevTick, tick);
  tick.markdown = renderTick(tick);
  if (persist) {
    tick.reportFile = await store.saveReport(`tick-${part.date.replace(/-/g, '')}.md`, tick.markdown);
    await store.saveTick(part.date, tick);
    await pruneOldSnapshots(cfg);
    // 研究账本：只在 A 股交易时段且日历已覆盖时写入；同一 5 分钟档位幂等覆盖。
    // 失败只记在返回结果，不阻断主流程。
    try { const led = await recordTickSignals(tick, { stepMinutes: step }); tick.researchLedger = { signals: led.signals, skipped: led.skipped, slotKey: led.slotKey, ruleVersion: led.ruleVersion, evidenceSha256: led.evidenceSha256 }; }
    catch (e) { tick.researchLedger = { error: String(e?.message || e).slice(0, 200) }; }
  }
  tick.notify = notify && (force || tick.changed.some((c) => c.level >= 1 || c.type === 'graded'));
  return { tick, snapshot: { ...latest, session }, prevSnapshot: prevSnap };
}

async function analyzeWithData({ snapshot, cnIndices, cnBoards, thsMarket = null, alerts, cfg, now, cat, cal = null }) {
  const marketView = buildMarketView(snapshot, cfg);
  const aBoardsMap = boardMap(cnBoards);
  const themeBoards = buildThemeBoards(cfg, cnBoards, thsMarket);
  const prevs = await store.lastSnapshots(3); const prevSnap = prevs.find((s) => s.at < snapshot.at) || null;
  const prevTick = await store.latestTick();
  const prevScore = {}; for (const t of prevTick?.analysis?.themes || []) prevScore[t.id] = t.strength;
  const themeCfg = { ...cfg, _boardName: (code) => aBoardsMap.get(code)?.name || cat?.boardByCode?.get(code)?.name || code };
  const themeView = scoreThemes(marketView, themeCfg, { aBoards: aBoardsMap.size ? aBoardsMap : null, themeBoards, prevSnapshot: prevSnap, now });
  // scoreThemes 内已按 prevSnapshot 算驱动变化；主题分变化用上一条 tick
  for (const t of themeView.themes) if (prevScore[t.id] != null) t.scoreDelta = round(t.strength - prevScore[t.id], 1);
  const cnSentiment = scoreCnSentiment(cnIndices, cfg);
  const session = aSession(new Date(now), cfg, cal || sessionCalendar(cat));
  const playbook = buildPlaybook({ at: snapshot.at, session }, marketView, themeView, cnSentiment, cfg);
  const al = (alerts || []).map((a) => ({ ...a, alertText: `${ALERT_ZH[a.type] || '异动'}：${a.name} ${a.pctPrev > 0 ? '+' : ''}${a.pctPrev}% → ${a.pctNow > 0 ? '+' : ''}${a.pctNow}%（${a.deltaPp > 0 ? '+' : ''}${a.deltaPp}pp）` }));
  const dataIssues = buildDataIssues(snapshot, session, cnSentiment, themeBoards);
  const dataNotes = buildDataNotes(session, cnIndices, themeBoards);
  const analysis = { at: snapshot.at, generatedAt: now, market: marketView, themes: themeView.themes, opportunities: themeView.opportunities, risks: themeView.risks, cnSentiment, playbook, a50Etf: snapshot.a50Etf || [], alerts: al, dataIssues, dataNotes };
  return { analysis, marketView, themeView, cnSentiment };
}

function compactBoard(b) { return { code: b.code, name: b.name, price: b.price, open: b.open, high: b.high, low: b.low, prevClose: b.prevClose, pct: b.pct, mainNet: b.mainNet, mainNetPct: b.mainNetPct, turnover: b.turnover, up: b.up, down: b.down, leadName: b.leadName, leadPct: b.leadPct, quoteTs: b.quoteTs ?? b.boardTs ?? null }; }

// 判断是否需要提醒用户：新A/B级机会、A/B级降级、大盘急变、主题分跳变≥12、情绪转弱/转强。
export function diffTick(prev, cur) {
  const changes = []; const p = prev.analysis; const c = cur.analysis;
  const prevThemes = new Map(p.themes.map((t) => [t.id, t]));
  for (const t of c.themes) {
    const old = prevThemes.get(t.id); if (!old) continue;
    const og = GRADE_ORDER[old.grade] || 0; const ng = GRADE_ORDER[t.grade] || 0;
    if (ng > og && ['A', 'B'].includes(t.grade)) changes.push({ type: 'graded', level: 2, text: `新增${t.grade}级机会：${t.name}（${old.action} → ${t.action}，强度 ${old.strength}→${t.strength}）`, id: t.id });
    else if (og > ng && ['A', 'B'].includes(old.grade)) changes.push({ type: 'downgraded', level: 2, text: `机会降级/需谨慎：${t.name}（${old.grade}级 ${old.action} → ${t.grade}级 ${t.action}）`, id: t.id });
    else if (t.grade !== old.grade) changes.push({ type: 'graded', level: 1, text: `主题级别变化：${t.name} ${old.grade}→${t.grade}（${t.action}）`, id: t.id });
    if (Math.abs(t.scoreDelta ?? 0) >= 12) changes.push({ type: 'score_jump', level: 1, text: `主题强度显著变化：${t.name} ${old.strength}→${t.strength}（${t.scoreDelta > 0 ? '+' : ''}${t.scoreDelta}），当前 ${t.action}`, id: t.id });
    if (old.direction !== t.direction && t.direction !== 'neutral') changes.push({ type: 'reversal', level: 1, text: `主题方向反转：${t.name} → ${t.direction === 'bullish' ? '偏多' : '偏空'}（${t.action}）`, id: t.id });
  }
  for (const al of cur.alerts || []) changes.push({ type: 'price_alert', level: al.kind === 'stock' && al.market === 'US' ? 1 : 1, text: al.alertText, id: al.key });
  if (p.cnSentiment && c.cnSentiment) {
    const ds = c.cnSentiment.score - p.cnSentiment.score;
    if (Math.abs(ds) >= 8) changes.push({ type: 'sentiment', level: 1, text: `A股情绪 ${p.cnSentiment.state}(${p.cnSentiment.score}) → ${c.cnSentiment.state}(${c.cnSentiment.score})`, id: 'cn_sentiment' });
  }
  if (p.playbook?.stance !== c.playbook?.stance) changes.push({ type: 'stance', level: 1, text: `总策略由「${p.playbook?.stance}」调整为「${c.playbook?.stance}」`, id: 'stance' });
  return changes;
}

// 早间汇总：默认 07:00-09:15 窗口内任意时刻可跑；每次重算 [上一A股交易日15:00, 现在] 的消息+隔夜行情。
export async function runMorning({ cfg = config, now = Date.now(), reportTime = null } = {}) {
  await ensureDirs();
  const cat = loadRuntimeCatalog();
  const at = reportTime || now; const p = shParts(new Date(at));
  const date = p.date; const weekdayZh = WEEKDAY_ZH[p.weekday] || '';
  // 新闻窗口：若现在是周一早上，往前找到上周五 15:00；否则看昨天/之前最近交易日 15:00。若当前时间早于 15:00，仍回溯到上个交易日 15:00。
  const snap = await collectSnapshot(cfg, cat);
  let cnIndices = null; let cnBoards = null; const session = aSession(new Date(at), cfg, sessionCalendar(cat));
  // 若刚好在盘前/开盘前，A 股实时数据仅在 09:15 以后有意义；早报不依赖 A 股实时。
  const prevDayStr = prevTradingDay(date, cat.datesSet?.size ? cat.dates : null);
  let fromTs = Date.parse(`${prevDayStr}T15:00:00+08:00`); let windowNote = `${prevDayStr} 15:00 → ${date} ${p.hhmm}`;
  // 节后首个交易日（如国庆后）：从最近一个实际A股交易日15:00开始
  const [y, m, d] = date.split('-').map(Number); const month = m;
  const earliestReasonable = now - 24 * 14 * 3600e3; if (fromTs < earliestReasonable) fromTs = Date.parse(`${date}T00:00:00+08:00`) - 24 * 3600e3;
  const news = await collectNews(cfg, { since: fromTs, maxAgeHours: 24 * 10, now });
  // 只保留真正在窗口内的（包括略晚于 now 的服务器时间漂移容差 120s）
  const windowNews = news.items.filter((n) => n.publishedAt == null || (n.publishedAt >= fromTs && n.publishedAt <= at + 120e3));
  const newsStats = { rawCount: news.rawCount, uniqueCount: windowNews.length, dupRemoved: news.dupRemoved, sourcesOk: Object.entries(news.status).filter(([, v]) => v.ok).map(([k]) => k), sourcesFail: Object.entries(news.status).filter(([, v]) => !v.ok).map(([k, v]) => `${k}(${v.error})`) };
  const marketView = buildMarketView(snap, cfg);
  // 早报的隔夜行情：此时 A 股尚未开盘，不传 aBoards（即使取到了也会是上一交易日收盘数据，不能用于“实时验证”）
  const cfgForNews = { ...cfg, _boardName: (code) => cat.boardByCode?.get(code)?.name || code };
  const themeView = scoreThemes(marketView, cfgForNews, { aBoards: null });
  const classified = classifyNews(windowNews, cfgForNews, { max: 140, since: fromTs });
  const tagSummary = themeTagSummary(classified, cfg.themes);
  const newsBoost = {}; for (const n of classified) for (const id of n.themeIds) newsBoost[id] = (newsBoost[id] || 0) + n.polarity * 0.9;
  // 新闻 + 隔夜行情综合预判：行情强度偏离 50 为主，新闻方向为辅助（权重有限，不追热点）
  for (const t of themeView.themes) {
    const nb = newsBoost[t.id] || 0; t.newsBias = round(nb, 2); t.newsNet = { bullish: 0, bearish: 0, neutral: 0 }; t.combined = round((t.strength - 50) * 0.8 + nb * 2.2, 1);
    t.premarketView = t.combined >= 6 ? '偏多' : t.combined <= -6 ? '偏空' : '中性';
  }
  for (const tag of tagSummary) { const t = themeView.themes.find((x) => x.id === tag.themeId); if (t) t.newsNet = { bullish: tag.bullish, bearish: tag.bearish, neutral: tag.neutral }; }
  // 隔夜未形成驱动/新闻一致性的主题，明确标为中性而不是硬凑受益榜
  const ranked = [...themeView.themes].sort((a, b) => b.combined - a.combined);
  const bullishTop = ranked.filter((t) => t.combined >= 6).slice(0, 5);
  const bearishTop = ranked.filter((t) => t.combined <= -6).sort((a, b) => a.combined - b.combined).slice(0, 4);
  // 一句话结论：由外盘主要指数 + 最强/最弱主题与新闻综合
  const usAvg = marketView.regime.usCloseAvg; const dominant = bullishTop[0] || ranked[0]; const weak = bearishTop[0] || ranked[ranked.length - 1];
  let bias = '中性'; if (usAvg != null) bias = usAvg >= 0.6 ? '外盘偏暖' : usAvg <= -0.6 ? '外盘偏冷' : '外盘分化';
  const headline = `${bias}，相对占优主题为「${dominant?.name || '待确认'}」${weak && weak.combined <= -6 ? `，「${weak.name}」偏承压` : ''}${!bullishTop.length ? '（新闻与隔夜行情尚未形成强共振，倾向观察）' : ''}；开盘不追高，等A股映射板块用资金与广度验证。`;
  // 开盘观察清单（带板块中文名）
  const preMarketPlan = [...ranked.filter((t) => t.combined >= 6 && t.direction !== 'bearish').slice(0, 4)].map((t) => ({ name: t.name, direction: 'bullish', strength: t.strength, boards: t.boards.map((b) => b.name), aPct: null }));
  const morning = {
    at: now, reportAt: at, date, hhmm: p.hhmm, weekdayZh, month, headline, window: { from: new Date(fromTs).toISOString(), to: new Date(at).toISOString(), label: windowNote },
    newsStats, news: classified, tagSummary, marketView, themeView, regime: marketView.regime, preMarketPlan, ranked,
    cfg: { thresholds: cfg.thresholds, calendarNotes: cfg.calendarNotes },
  };
  morning.markdown = renderMorning(morning);
  const stamp = `${date.replace(/-/g, '')}-${p.hhmm.replace(':', '')}`;
  morning.file = await store.saveReport(`morning-${stamp}.md`, morning.markdown, { ...morning, markdown: undefined });
  // 固定文件名最近一份，便于引用
  await store.saveReport(`morning-latest.md`, morning.markdown, null);
  await store.writeJsonAtomic(`${store.dataRoot()}/morning-latest.json`, { date, hhmm: p.hhmm, at: now, headline, file: morning.file, report: { ...morning, markdown: undefined } });
  return morning;
}

// 回测/离线校验：只支持 replay 已存快照（不做伪造历史）。
export async function replaySnapshots({ sinceHours = 24, cfg = config } = {}) {
  const snaps = await store.recentSnaps(sinceHours); if (!snaps.length) return { empty: true, rows: [] };
  const cat = loadRuntimeCatalog(); const rows = [];
  let prev = null;
  for (const s of snaps.sort((a, b) => a.at - b.at)) {
    const mv = buildMarketView(s, cfg);
    const tv = scoreThemes(mv, cfg, { aBoards: null, prevSnapshot: prev });
    rows.push({ at: s.at, time: new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(s.at)), top: tv.opportunities.slice(0, 3).map((t) => `${t.name}(${t.strength}${t.direction === 'bullish' ? '多' : ''})`), risks: tv.risks.slice(0, 2).map((t) => `${t.name}(${t.strength})`), alerts: [] });
    prev = s;
  }
  return { empty: false, rows };
}
