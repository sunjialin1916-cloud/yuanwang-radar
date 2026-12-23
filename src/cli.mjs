#!/usr/bin/env node
// CLI：供手动执行、Windows 计划任务和 DSH 定时任务调用。
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.mjs';
import { runTick, runMorning, collectSnapshot, replaySnapshots, loadRuntimeCatalog, sessionCalendar } from './lib/orchestrator.mjs';
import { shParts, aSession } from './lib/time.mjs';
import { store } from './lib/store.mjs';

const args = process.argv.slice(2); const cmd = args[0] || 'help';
const flag = (name, def = null) => { const i = args.indexOf(`--${name}`); return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true) : def; };
function out(s) { process.stdout.write(s.endsWith('\n') ? s : s + '\n'); }

try {
  if (cmd === 'tick') {
    const force = !!flag('force', false);
    const res = await runTick({ cfg: config, now: Date.now(), force: !!force, persist: true, notify: true });
    const t = res.tick;
    if (flag('json', false)) out(JSON.stringify({ at: t.at, date: t.date, hhmm: t.hhmm, notify: t.notify, session: t.session, changed: t.changed, analysis: t.analysis, reportFile: t.reportFile }, null, 2));
    else if (flag('quiet', false)) out(JSON.stringify({ at: t.date + ' ' + t.hhmm, notify: t.notify, changed: t.changed.length, stance: t.analysis.playbook.stance, reportFile: t.reportFile }));
    else out(t.markdown + '\n\n--- 周期变化 ---\n' + (t.changed.length ? t.changed.map((c) => `- [L${c.level}] ${c.text}`).join('\n') : '- 无级别/方向/告警级变化'));
  } else if (cmd === 'morning') {
    const m = await runMorning({ cfg: config, now: Date.now() });
    if (flag('json', false)) out(JSON.stringify({ date: m.date, hhmm: m.hhmm, headline: m.headline, file: m.file, newsStats: m.newsStats, tagSummary: m.tagSummary }, null, 2));
    else out(m.markdown + `\n\n（完整报告文件：${m.file}）`);
  } else if (cmd === 'brief') {
    const t = await store.latestTick(); const m = await store.readJson(path.join(store.dataRoot(), 'morning-latest.json'));
    if (!t) { out('尚无盘中分析结果。请确认后台服务正在运行（npm start）且已抓取过快照。'); process.exitCode = 1; }
    else {
      out(`【截至 ${t.date} ${t.hhmm}】${t.analysis.playbook.stance}`);
      out('宏观外围：' + t.analysis.market.indices.filter((q) => ['us', 'jp', 'kr', 'eu', 'hk'].includes(q.group) && q.pct != null).slice(0, 12).map((q) => `${q.name}${q.pct > 0 ? '+' : ''}${q.pct}%`).join('，'));
      const o = t.analysis.themes.slice(0, 4).map((x) => `${x.name}(${x.grade}:${x.action}; A股${x.aPct != null ? x.aPct + '%' : '未开盘'})`).join('；'); out('主题：' + o);
      out('建议：' + (t.analysis.playbook.do[0] ? `${t.analysis.playbook.do[0].name}—${t.analysis.playbook.do[0].action}，${t.analysis.playbook.do[0].condition}` : '暂无B级以上机会，观望'));
      if (t.changed?.length) out('变化：' + t.changed.slice(0, 5).map((c) => c.text).join(' ｜ '));
    }
    if (m) out(`早报：${m.date} ${m.hhmm} ${m.headline}（${m.file}）`);
  } else if (cmd === 'collect') {
    const s = await collectSnapshot(config); out(JSON.stringify({ at: s.at, session: s.session, indices: s.quotes.indices.length, commodities: s.quotes.commodities.length, stocks: s.quotes.stocks.length, errors: s.fetchErrors }, null, 2));
  } else if (cmd === 'doctor') {
    const cat = loadRuntimeCatalog(); const now = Date.now(); const session = aSession(new Date(now), config, sessionCalendar(cat));
    out(JSON.stringify({ time: new Date(now).toISOString(), shanghai: session, holidaysKnown: cat.holidaysData?.known, tradeDatesLoaded: cat.datesSet.size, boardCatalog: cat.boardByCode.size, themeCount: config.themes.length, missingBoards: config.themes.flatMap((t) => t.boards.filter((b) => !cat.boardByCode.has(b)).map((b) => `${t.id}:${b}`)), usStocks: config.usStocks.length, asiaStocks: config.asiaStocks.length, service: await checkService() }, null, 2));
  } else if (cmd === 'replay') {
    const r = await replaySnapshots({ sinceHours: +(flag('hours', 12)) || 12, cfg: config });
    if (r.empty) out('最近无已存快照，无法回放。'); else out(r.rows.map((x) => `${x.time}  强:${x.top.join('/') || '-'}  弱:${x.risks.join('/') || '-'}`).join('\n'));
  } else if (cmd === 'check-session') {
    const cat = loadRuntimeCatalog(); const s = aSession(new Date(), config, sessionCalendar(cat)); out(JSON.stringify({ tradingDay: s.tradingDay, isTrading: s.isTrading, pre: s.pre, holiday: s.holiday, day: s.date, weekday: s.weekday, calendarKnown: s.calendarKnown, calendarSource: s.calendarSource, analysisAllowed: s.analysisAllowed, calendarNote: s.calendarNote }));
  } else {
    out(['用法：node src/cli.mjs <命令>', '  tick [--force] [--json|--quiet]  生成盘中分析并保存（默认使用60秒内快照）', '  morning [--json]  生成早间汇总', '  brief  简短摘要（读取最新结果）', '  collect  仅采集一份行情快照', '  doctor  检查日历、板块映射和服务状态', '  replay [--hours 12]  回放盘中主题分', '  check-session  输出当前A股交易状态'].join('\n'));
  }
} catch (e) { process.stderr.write(`[market-radar] ${cmd} 失败：${e.stack || e.message}\n`); process.exitCode = 1; }

async function checkService() { try { const r = await fetch(`http://127.0.0.1:${config.server.port}/api/health`, { signal: AbortSignal.timeout(1500) }); return r.ok ? await r.json() : { up: false }; } catch { return { up: false }; } }
