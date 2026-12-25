#!/usr/bin/env node
// 本地后台服务：全天候行情轮询 + A股交易时段行情分析 + SSE 推送 + REST API + 静态仪表盘。
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.mjs';
import { runTick, runMorning, collectSnapshot, loadRuntimeCatalog, sessionCalendar } from './lib/orchestrator.mjs';
import { buildMarketView, diffSignals } from './lib/engine.mjs';
import { shParts, aSession, fmtAge, WEEKDAY_ZH, tickSchedule, shDate, toMin } from './lib/time.mjs';
import { store, ensureDirs } from './lib/store.mjs';
import { initResearchDb } from './research/ledger.mjs';
import { computeForDate, ensureOutcomeSchema, fullTradingDates, isClosedTradingDate, loadTicksByDate, writeOutcomes } from './research/outcome.mjs';
import { computeLinkage, recordLinkage, summarizeLinkage, linkageBrief, LINKAGE_RULE_VERSION } from './research/linkage.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = +(process.env.MARKET_PORT || config.server.port);
const HOST = config.server.host;
const state = { startedAt: Date.now(), lastPollAt: null, lastPollOk: null, lastPollError: null, lastTickAt: null, lastTickSlot: null, lastTickRetryAt: 0, lastMorningAt: null, lastMorningDate: null, lastMorningScheduledDate: null, lastMorningAttemptAt: 0, lastOutcomeDate: null, lastOutcomeFinalizedDate: null, polling: false, ticking: false, morningRunning: false, paused: false, clients: new Set(), logs: [], lastSnapshot: null, lastMarket: null, lastTickId: null };
const log = (msg) => { const line = `${shParts().hhmmss} ${msg}`; state.logs.push(line); if (state.logs.length > 200) state.logs.shift(); console.log(line); };

try { state.lastSnapshot = (await store.lastSnapshots(1))[0] || null; } catch { /* 首次启动无历史 */ }
if (state.lastSnapshot) state.lastMarket = buildMarketView(state.lastSnapshot, config);
try { const latestMorning = await store.readJson(path.join(store.dataRoot(), 'morning-latest.json')); state.lastMorningAt = latestMorning?.at || null; state.lastMorningDate = latestMorning?.date || null; } catch { /* ignore */ }
// 00:xx 手工生成的早报不能占用 07:00 的正式时段：只有 07:00-09:15 内生成的才记为“本交易日已自动完成”。
try {
  const latestMorning = await store.readJson(path.join(store.dataRoot(), 'morning-latest.json'));
  if (latestMorning?.at && latestMorning?.date && shParts(new Date(latestMorning.at)).date === latestMorning.date) {
    const mm = shParts(new Date(latestMorning.at)).minutes;
    if (mm >= 7 * 60 && mm <= 9 * 60 + 15) state.lastMorningScheduledDate = latestMorning.date;
  }
} catch { /* ignore */ }

function sendJson(res, code, obj) { const body = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) }); res.end(body); }
function broadcast(event, data) { const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; for (const res of state.clients) { try { res.write(msg); } catch { state.clients.delete(res); } } }

async function publicSummary() {
  const t = state.lastSnapshot; const now = Date.now();
  return {
    now, serverTime: shParts(new Date(now)), startedAt: state.startedAt,
    config: { port: PORT, pollSeconds: config.pollSeconds, tickAnalysisMinutes: config.tickAnalysisMinutes, timezone: config.timezone, version: config.version, thresholds: config.thresholds },
    status: { paused: state.paused, polling: state.polling, ticking: state.ticking, morningRunning: state.morningRunning, lastPollAt: state.lastPollAt || t?.at || null, lastPollOk: state.lastPollOk, lastPollError: state.lastPollError, lastTickAt: state.lastTickAt, lastMorningAt: state.lastMorningAt },
    session: t?.session || aSession(new Date(now), config, sessionCalendar(loadRuntimeCatalog())),
    fetchErrors: t?.fetchErrors || {},
    market: state.lastMarket ? { indices: state.lastMarket.indices, groups: state.lastMarket.groups, commodities: state.lastMarket.commodities, stocks: state.lastMarket.stocks, regime: state.lastMarket.regime, at: state.lastMarket.indices[0]?.quoteTs ?? null } : null,
    snapshotAt: t?.at || null, a50Etf: t?.a50Etf || [],
    events: (await store.alerts(24)).slice(0, 30),
  };
}

async function pollOnce(force = false) {
  if (state.polling || state.paused) return { skipped: true };
  state.polling = true;
  try {
    const prev = state.lastSnapshot; const wasPausedOrRecent = prev && Date.now() - prev.at < config.pollSeconds * 1000 && !force;
    const snap = wasPausedOrRecent ? prev : await collectSnapshot(config);
    if (snap !== prev) { const alerts = diffSignals(prev, snap, config); if (alerts.length) { await store.appendAlerts(alerts); broadcast('alerts', alerts); } }
    state.lastSnapshot = snap; state.lastMarket = buildMarketView(snap, config); state.lastPollAt = snap.at; state.lastPollOk = Date.now(); state.lastPollError = null;
    const summary = await publicSummarySafe(); broadcast('update', summary);
    return { ok: true };
  } catch (e) { state.lastPollError = String(e.message || e).slice(0, 200); state.lastPollOk = null; log(`采集失败 ${state.lastPollError}`); broadcast('poll_error', { error: state.lastPollError, at: Date.now() }); return { ok: false, error: state.lastPollError }; }
  finally { state.polling = false; }
}
async function publicSummarySafe() { const s = await publicSummary(); return s; }

async function tickOnce(force = false) {
  if (state.ticking || state.paused) return { skipped: true };
  state.ticking = true;
  try {
    const r = await runTick({ cfg: config, now: Date.now(), force, persist: true, notify: true });
    state.lastTickAt = r.tick.at; state.lastSnapshot = r.snapshot; state.lastMarket = buildMarketView(r.snapshot, config);
    const s = await publicSummarySafe(); broadcast('tick', { tick: { at: r.tick.at, date: r.tick.date, hhmm: r.tick.hhmm, changed: r.tick.changed, notify: r.tick.notify, analysis: r.tick.analysis, markdown: r.tick.markdown, reportFile: r.tick.reportFile } }); broadcast('update', s);
    log(`盘中分析完成：${r.tick.analysis.playbook.stance}｜${r.tick.analysis.themes[0]?.name || ''} ${r.tick.analysis.themes[0]?.grade || ''}｜变化${r.tick.changed.length}项`);
    return { ok: true, tick: r.tick };
  } catch (e) { log(`分析失败 ${String(e.message || e).slice(0, 200)}`); broadcast('tick_error', { error: String(e.message || e).slice(0, 200), at: Date.now() }); return { ok: false, error: String(e.message || e) }; }
  finally { state.ticking = false; }
}
async function morningOnce() {
  if (state.morningRunning) return { skipped: true };
  state.morningRunning = true;
  try { const m = await runMorning({ cfg: config, now: Date.now() }); state.lastMorningAt = m.at; state.lastMorningDate = m.date; log(`早间汇总完成：${m.headline}`); broadcast('morning', { at: m.at, date: m.date, hhmm: m.hhmm, headline: m.headline, file: m.file }); return { ok: true, file: m.file, headline: m.headline }; }
  catch (e) { log(`早报失败 ${String(e.message || e).slice(0, 200)}`); return { ok: false, error: String(e.message || e) }; }
  finally { state.morningRunning = false; }
}

// outcome 回填：每个交易日 09:35 后补以前缺失的 next_open；收盘后 15:00 起再结算当天。
// 只处理「已收盘 + 规范 5 分钟槽位>=48」的完整交易日；周末空 tick 文件、半日数据不会进入统计。
// 幂等 upsert，重启重跑无副作用。
async function outcomeOnce(today) {
  try {
    const db = initResearchDb(); ensureOutcomeSchema(db);
    try {
      const tbd = loadTicksByDate();
      const dates = fullTradingDates(tbd).slice(-4);
      let written = 0;
      for (const d of dates) { const r = computeForDate({ db, date: d, ticksByDate: tbd }); if (r.rows?.length) written += writeOutcomes(db, r.rows); }
      state.lastOutcomeDate = today;
      if (written) log(`outcome 回填完成：${written} 行（${dates.join(',')}）`);
      return { ok: true, written };
    } finally { db.close(); }
  } catch (e) { log(`outcome 回填失败 ${String(e.message || e).slice(0, 160)}`); return { ok: false, error: String(e.message || e) }; }
}

// 联动观测：收盘后每天跑一次，算「隔夜传导 / 日内回吐 / 同日共振」三口径的 20/60 日相关性并落库。
// 幂等 upsert；失败不记日期，下一轮重试。
async function linkageOnce(date) {
  if (state.linkageRunning) return { skipped: true };
  state.linkageRunning = true;
  try {
    const { rows } = await computeLinkage({ cfg: config });
    const res = recordLinkage(rows, { tradeDate: date });
    const stable = new Set(rows.filter((r) => r.metric === 'overnight' && r.stablePass).map((r) => r.themeId));
    state.lastLinkageDate = date; state.lastLinkageAt = Date.now();
    log(`联动观测完成：${res.written} 行，隔夜通道稳定 ${stable.size} 个主题（${LINKAGE_RULE_VERSION}）`);
    return { ok: true, written: res.written, stableThemes: [...stable] };
  } catch (e) { log(`联动观测失败 ${String(e.message || e).slice(0, 160)}`); return { ok: false, error: String(e.message || e) }; }
  finally { state.linkageRunning = false; }
}

let loopTimer = null;
function scheduleLoop() {
  clearTimeout(loopTimer);
  const now = Date.now();
  // 全天轮询外围行情（包括周末观察不到更新的报价，休市时降低到 5 分钟；A股时段 60 秒）
  const cat = loadRuntimeCatalog(); const session = aSession(new Date(now), config, sessionCalendar(cat));
  const pollGap = state.paused ? 15000 : session.isTrading || session.pre || session.post || (session.weekday !== 'Sat' && session.weekday !== 'Sun') ? config.pollSeconds * 1000 : 300 * 1000;
  const nextPollAt = (state.lastPollAt || state.startedAt) + pollGap;
  // 每 5 分钟分析：A股交易时段，对齐到 0/5/10... 分钟；避开刚收盘边界。
  let nextTickAt = Infinity;
  if (!state.paused && session.isTrading) {
    nextTickAt = tickSchedule(now, config, session, state.lastTickSlot).nextTickAt;
    if (state.lastTickRetryAt > now) nextTickAt = Math.max(nextTickAt, state.lastTickRetryAt);
  }
  const pollWait = Number.isFinite(nextPollAt - now) ? nextPollAt - now : 59000;
  const tickWait = Number.isFinite(nextTickAt - now) ? nextTickAt - now : 59000;
  const wait = Math.max(1000, Math.min(59000, Math.max(800, pollWait), tickWait));
  loopTimer = setTimeout(async () => {
    try {
      if (!state.paused) { if (!state.lastSnapshot || Date.now() - state.lastSnapshot.at >= pollGap) await pollOnce(); }
      const cat2 = loadRuntimeCatalog(); const s2 = aSession(new Date(), config, sessionCalendar(cat2));
      const plan = tickSchedule(Date.now(), config, s2, state.lastTickSlot);
      if (!state.paused && s2.isTrading && plan.due && Date.now() >= (state.lastTickRetryAt || 0)) {
        const r = await tickOnce();
        if (r?.ok) { state.lastTickSlot = plan.slotKey; state.lastTickRetryAt = 0; }
        else state.lastTickRetryAt = Date.now() + 30000;
      }
      // 每个交易日进入早间窗口只自动生成一次（曾误写为 lastMorningAt == null，会导致服务启动后永远不自动生成次日早报）。
      if (!state.paused && s2.morningBrief && state.lastMorningScheduledDate !== s2.date && !state.morningRunning && Date.now() - state.lastMorningAttemptAt > 5 * 60e3) {
        state.lastMorningAttemptAt = Date.now();
        morningOnce().then((r) => { if (r?.ok) state.lastMorningScheduledDate = s2.date; }).catch(() => {});
      }
      // outcome：交易日 09:35 后补历史；收盘 15:00 后结算本周期的当天。二者成功后才记日期，失败下轮重试。
      const outcomeDaily = s2.tradingDay && s2.minutes >= 575 && state.lastOutcomeDate !== s2.date;
      const outcomeFinal = s2.tradingDay && isClosedTradingDate(s2.date, Date.now()) && state.lastOutcomeFinalizedDate !== s2.date;
      // 联动观测：A股收盘 15:30 之后跑当天一次。
      const linkageDue = s2.tradingDay && isClosedTradingDate(s2.date, Date.now()) && s2.minutes >= 930 && state.lastLinkageDate !== s2.date;
      if (!state.paused && linkageDue) linkageOnce(s2.date).catch(() => {});
      if (!state.paused && (outcomeDaily || outcomeFinal)) {
        outcomeOnce(s2.date).then((r) => {
          if (!r?.ok) return;
          if (outcomeDaily) state.lastOutcomeDate = s2.date;
          if (outcomeFinal) state.lastOutcomeFinalizedDate = s2.date;
        }).catch(() => {});
      }
    } catch (e) { log(`循环异常 ${String(e.message || e).slice(0, 160)}`); }
    scheduleLoop();
  }, wait);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.md': 'text/markdown; charset=utf-8' };

async function readBody(req) { return new Promise((resolve) => { let s = ''; req.on('data', (c) => { s += c; if (s.length > 200000) req.destroy(); }); req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve({}); } }); }); }

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`); const p = u.pathname;
    if (p === '/api/health') return sendJson(res, 200, { ok: true, up: true, version: config.version, startedAt: state.startedAt, pid: process.pid, lastPollOk: state.lastPollOk, paused: state.paused });
    if (p === '/api/state') return sendJson(res, 200, await publicSummary());
    if (p === '/api/tick/latest') { const t = await store.latestTick(); return sendJson(res, 200, t || null); }
    if (p === '/api/alerts') return sendJson(res, 200, await store.alerts(48));
    if (p === '/api/linkage') {
      try {
        const db = initResearchDb();
        try {
          const out = summarizeLinkage(db, { tradeDate: u.searchParams.get('date') || undefined, themeId: u.searchParams.get('theme') || null, metric: u.searchParams.get('metric') || 'overnight' });
          const briefs = u.searchParams.get('theme') ? [linkageBrief(db, { themeId: u.searchParams.get('theme'), tradeDate: out.tradeDate })].filter(Boolean) : out.themes.slice(0, 6).map((t) => linkageBrief(db, { themeId: t.themeId, tradeDate: out.tradeDate })).filter(Boolean);
          return sendJson(res, 200, { ...out, briefs, ruleVersion: LINKAGE_RULE_VERSION, lastRunAt: state.lastLinkageAt || null });
        } finally { db.close(); }
      } catch (e) { return sendJson(res, 200, { error: String(e.message || e).slice(0, 160), themes: [] }); }
    }
    if (p === '/api/linkage/run' && req.method === 'POST') {
      // 收盘前手动重算：当天日线还没收，标签仍用「最近一个已收盘交易日」，避免把未完成日写成观测日。
      const nowSh = shParts(new Date());
      let d = nowSh.date;
      if (toMin(nowSh.hhmm) < 905) {
        const db0 = initResearchDb();
        try { d = summarizeLinkage(db0, { metric: 'overnight' }).tradeDate || d; } catch { /* 库里还没有历史就用今天 */ } finally { db0.close(); }
      }
      const r = await linkageOnce(d);
      return sendJson(res, 200, { ...r, tradeDate: d });
    }
    if (p === '/api/morning/latest') { const m = await store.readJson(path.join(store.dataRoot(), 'morning-latest.json')); return sendJson(res, 200, m || null); }
    if (p === '/api/reports') { const names = await store.listReports(); return sendJson(res, 200, names.filter((n) => n.endsWith('.md')).map((n) => ({ name: n }))); }
    if (p === '/api/report') { const name = u.searchParams.get('name') || ''; const text = await store.readReport(name); if (text == null) return sendJson(res, 404, { error: 'not found' }); res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' }); return res.end(text); }
    if (p === '/api/stream') { res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); res.write('retry: 3000\n\n'); state.clients.add(res); const s = await publicSummarySafe(); res.write(`event: update\ndata: ${JSON.stringify(s)}\n\n`); req.on('close', () => state.clients.delete(res)); return; }
    if (p === '/api/tick' && req.method === 'POST') { const r = await tickOnce(true); return sendJson(res, 200, { ok: r.ok, error: r.error }); }
    if (p === '/api/morning' && req.method === 'POST') { const r = await morningOnce(); return sendJson(res, 200, r); }
    if (p === '/api/poll' && req.method === 'POST') { const r = await pollOnce(true); return sendJson(res, 200, r); }
    if (p === '/api/control' && req.method === 'POST') { const b = await readBody(req); state.paused = !!b.paused; log(state.paused ? '已暂停自动监控' : '已恢复自动监控'); broadcast('update', await publicSummarySafe()); return sendJson(res, 200, { ok: true, paused: state.paused }); }
    // 静态文件
    if (req.method === 'GET') {
      let file = p === '/' ? 'index.html' : p.replace(/^\/+/, ''); if (file.includes('..') || file.includes('\\')) return sendJson(res, 400, { error: 'bad path' });
      const full = path.join(PUBLIC_DIR, file);
      try { const stat = await fsp.stat(full); if (stat.isFile()) { const buf = await fsp.readFile(full); res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' }); return res.end(buf); } } catch { /* 404 */ }
    }
    sendJson(res, 404, { error: 'not found' });
  } catch (e) { try { sendJson(res, 500, { error: String(e.message || e) }); } catch { /* ignore */ } }
});

await ensureDirs();
server.on('error', (e) => { console.error('服务启动失败：', e.code === 'EADDRINUSE' ? `端口 ${PORT} 已被占用` : e.message); process.exit(1); });
server.listen(PORT, HOST, () => { log(`外围监控服务已启动 http://${HOST}:${PORT} ｜ 轮询 ${config.pollSeconds}s ｜ 盘中分析每 ${config.tickAnalysisMinutes} 分钟（A股交易时段）`); scheduleLoop(); setTimeout(() => pollOnce(true).catch(() => {}), 300); });
const heartbeat = setInterval(() => { for (const res of state.clients) { try { res.write(': ping\n\n'); } catch { state.clients.delete(res); } } }, 20000);
async function shutdown() { clearTimeout(loopTimer); clearInterval(heartbeat); for (const c of state.clients) { try { c.end(); } catch { /* ignore */ } } state.clients.clear(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
