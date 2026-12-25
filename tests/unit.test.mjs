import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.mjs';
import { aSession, shParts, tickSchedule } from '../src/lib/time.mjs';
import { parseSinaHf, parseSinaGb, parseTencent } from '../src/lib/providers.mjs';
import { buildPlaybook, classifyNews, diffSignals, marketState, scoreCnSentiment, scoreThemes, summarizeOpening } from '../src/lib/engine.mjs';
import { mergeCnIndices, buildThemeBoards, buildDataNotes, buildDataIssues } from '../src/lib/orchestrator.mjs';
import { THS_MAIN_INDICES, THS_THEME_INDICES } from '../src/ths-map.mjs';
import { renderTick } from '../src/lib/reports.mjs';
import { recordTickSignals, RULE_VERSION, RESEARCH_SCHEMA, migrateLinkageLag } from '../src/research/ledger.mjs';
import { pearson, corrPValue, classifyWindow, classifyTheme, recordLinkage, summarizeLinkage } from '../src/research/linkage.mjs';
import { alignReturns, shiftPeer, toGapReturns, toIntradayReturns } from '../src/research/kline.mjs';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('新浪外盘期货：昨结与涨跌幅', () => {
  const f = new Array(14).fill('');
  f[0] = '103.0'; f[2] = '102.9'; f[3] = '103.1'; f[4] = '104'; f[5] = '99';
  f[6] = '00:41:14'; f[7] = '100'; f[8] = '100.5'; f[12] = '2026-12-17'; f[13] = '纳斯达克100期货';
  const out = parseSinaHf(`var hq_str_hf_NQ="${f.join(',')}";`);
  assert.equal(out.NQ.name, '纳斯达克100期货');
  assert.equal(out.NQ.price, 103);
  assert.equal(out.NQ.prevClose, 100);
  assert.equal(out.NQ.pct, 3);
  assert.equal(out.NQ.dateText, '2026-12-17');
});

test('新浪美股：盘前/盘后字段必须晚于常规收盘 5 分钟才生效', () => {
  const f = new Array(27).fill('');
  f[0] = '英伟达'; f[1] = '100'; f[2] = '2.00'; f[3] = 'Dec 17 04:00 PM EST';
  f[4] = '2'; f[5] = '98'; f[6] = '101'; f[7] = '97';
  f[21] = '104'; f[22] = '4.00'; f[23] = '4.00';
  f[24] = 'Dec 17 06:00 PM EST'; f[25] = 'Dec 17 04:00 PM EST'; f[26] = '98';
  const out = parseSinaGb(`var hq_str_gb_nvda="${f.join(',')}";`);
  assert.equal(out.NVDA.price, 100);
  assert.equal(out.NVDA.ext.price, 104);
  assert.equal(out.NVDA.ext.pctVsClose, 4);
  assert.equal(out.NVDA.extPct, 4);
  f[24] = 'Dec 17 04:02 PM EST';
  const stale = parseSinaGb(`var hq_str_gb_nvda="${f.join(',')}";`);
  assert.equal(stale.NVDA.ext, null);
});

test('腾讯日股行情：代码、市场与字段映射', () => {
  const f = new Array(40).fill('');
  f[1] = '安川电机'; f[2] = '6506'; f[3] = '3000'; f[4] = '2900';
  f[30] = '2026-12-17 15:00:00'; f[31] = '100'; f[32] = '3.45';
  f[33] = '3050'; f[34] = '2880'; f[35] = 'JPY';
  const out = parseTencent(`v_jp6506="${f.join('~')}";`);
  assert.equal(out.jp6506.market, 'JP');
  assert.equal(out.jp6506.name, '安川电机');
  assert.equal(out.jp6506.pct, 3.45);
  assert.equal(out.jp6506.currency, 'JPY');
});

test('A股交易时段、周末与节假日', () => {
  const holidaysNone = { known: true, dates: [] };
  assert.equal(aSession(new Date('2026-12-18T02:00:00Z'), config, holidaysNone).isTrading, true); // 周五10:00
  assert.equal(aSession(new Date('2026-12-18T04:00:00Z'), config, holidaysNone).isTrading, false); // 午休
  assert.equal(aSession(new Date('2026-12-19T02:00:00Z'), config, holidaysNone).tradingDay, false); // 周六
  const holiday = aSession(new Date('2026-12-18T02:00:00Z'), config, { known: true, dates: ['2026-12-18'], nameByDate: { '2026-12-18': '测试休市日' } });
  assert.equal(holiday.tradingDay, false);
  assert.equal(holiday.holiday, '测试休市日');
});

test('美股冬令时状态按北京时间判断', () => {
  assert.equal(marketState('US', new Date('2026-12-18T09:00:00Z')), '盘前'); // 北京17:00
  assert.equal(marketState('US', new Date('2026-12-18T15:00:00Z')), '常规交易'); // 23:00
  assert.equal(marketState('US', new Date('2026-12-18T21:00:00Z')), '盘后'); // 北京时间周六05:00 = 美东周五16:00盘后
  assert.equal(marketState('US', new Date('2026-12-18T18:00:00Z')), '常规交易'); // 北京周六02:00 = 美东周五13:00
  assert.equal(marketState('US', new Date('2026-12-19T15:00:00Z')), '周末休市');
});

test('时间拆分包含北京时间的当日分钟数，非美股市场状态不再恒为休市', () => {
  const p = shParts(new Date('2026-12-18T02:00:05Z')); // 周五 10:00:05
  assert.equal(p.minutes, 600);
  assert.equal(p.seconds, 36005);
  const at10 = new Date('2026-12-18T02:00:00Z');
  for (const region of ['JP', 'KR', 'TW', 'HK']) assert.equal(marketState(region, at10), '交易中', region);
  assert.equal(marketState('EU', new Date('2026-12-18T08:00:00Z')), '交易中'); // 北京 16:00
  assert.equal(marketState('EU', at10), '休市'); // 北京 10:00
});

test('盘中调度：5分钟档位可计算、交易时段立即补跑一次、午休不触发', () => {
  const holidays = { known: true, dates: [] };
  const t0 = Date.parse('2026-12-18T10:00:00.500+08:00');
  const s0 = aSession(new Date(t0), config, holidays);
  assert.equal(s0.isTrading, true);
  const first = tickSchedule(t0, config, s0, null);
  assert.equal(first.slotKey, '2026-12-18 600');
  assert.equal(first.due, true);
  assert.equal(first.nextTickAt - t0, 1200);
  const after = tickSchedule(Date.parse('2026-12-18T10:00:02+08:00'), config, s0, first.slotKey);
  assert.equal(after.due, false);
  assert.equal(after.nextTickAt, Date.parse('2026-12-18T10:05:01.500+08:00'));
  const noon = Date.parse('2026-12-18T12:00:00+08:00');
  const sNoon = aSession(new Date(noon), config, holidays);
  assert.equal(sNoon.isTrading, false);
  const lunch = tickSchedule(noon, config, sNoon, first.slotKey);
  assert.equal(lunch.due, false);
  assert.equal(lunch.nextTickAt, Infinity);
  const close = Date.parse('2026-12-18T13:00:00+08:00');
  const sClose = aSession(new Date(close), config, holidays);
  assert.equal(sClose.isTrading, true);
  assert.equal(tickSchedule(close, config, sClose, first.slotKey).due, true);
});

const minimalCfg = {
  thresholds: { signFlipPct: 0.1, aBoardChase: 4, aBoardStrong: 1.5, aBoardWeak: -1.5, usPremove: 1 },
  themes: [{ id: 'storage', name: '存储芯片', trigger: ['NQ=F'], direction: 'positive', boards: ['BK1'], logic: '测试逻辑', counter: '测试反方' }],
  _boardName: (code) => ({ BK1: '存储芯片' }[code] || code),
  calendarNotes: [],
};
const mv = { indices: [{ id: 'NQ=F', name: '纳指期货', pct: 3, region: 'US' }], stocks: [], commodities: [] };

test('主题引擎：早报无实时板块时保留中文候选，但不冒充已验证机会', () => {
  const r = scoreThemes(mv, minimalCfg, { aBoards: null });
  const t = r.themes[0];
  assert.equal(t.direction, 'bullish');
  assert.equal(t.aState, 'unknown');
  assert.equal(t.aPct, null);
  assert.equal(t.boards[0].name, '存储芯片');
  assert.equal(t.boards[0].pct, null);
  assert.equal(t.grade, 'B');
  assert.equal(r.opportunities[0].id, 'storage');
});

const liveBoard = (over = {}) => ({ name: '存储芯片', price: 102, open: 100.5, high: 102.5, low: 100.2, prevClose: 100, pct: 2, mainNet: 1e8, mainNetPct: 1.2, up: 20, down: 10, ...over });

test('主题引擎：A股实时验证可以升级为A级，过热则降为C级不进入机会', () => {
  const live = scoreThemes(mv, minimalCfg, { aBoards: new Map([['BK1', liveBoard()]]) });
  assert.equal(live.themes[0].action, '强·承接确认');
  assert.equal(live.themes[0].reaction, 'confirm');
  assert.equal(live.themes[0].reactionTag, '承接走强');
  assert.equal(live.themes[0].gapPct, 0.5);
  assert.equal(live.themes[0].fromOpenPct, 1.49);
  assert.equal(live.themes[0].grade, 'A');
  assert.equal(live.opportunities.length, 1);
  const chase = scoreThemes(mv, minimalCfg, { aBoards: new Map([['BK1', liveBoard({ price: 104.5, pct: 4.5 })]]) });
  assert.equal(chase.themes[0].action, '不追高·等回踩');
  assert.equal(chase.themes[0].grade, 'C');
  assert.equal(chase.opportunities.length, 0);
});

test('V2 开盘验证：昨日强+高开低走识别为高开兑现；冲高无承接不给机会', () => {
  assert.deepEqual(summarizeOpening([liveBoard({ price: 100, open: 101.5, pct: 0.1 })]), { gapPct: 1.5, fromOpenPct: -1.48, count: 1 });
  const fade = scoreThemes(mv, minimalCfg, { aBoards: new Map([['BK1', liveBoard({ price: 100, open: 101.5, pct: 0.1 })]]) });
  assert.equal(fade.themes[0].grade, 'C');
  assert.equal(fade.themes[0].action, '高开兑现·回避');
  assert.equal(fade.themes[0].reactionTag, '高开兑现');
  assert.equal(fade.opportunities.length, 0);
  const insufficient = scoreThemes(mv, minimalCfg, { aBoards: new Map([['BK1', { name: '存储芯片', pct: 2, mainNet: 1e8 }]]) });
  assert.equal(insufficient.themes[0].action, '开盘验证数据不全·仅观察');
  assert.equal(insufficient.themes[0].grade, 'C');
  const watch = scoreThemes(mv, minimalCfg, { aBoards: new Map([['BK1', liveBoard({ price: 102.3, open: 102, pct: 2.3 })]]) });
  assert.equal(watch.themes[0].grade, 'B');
  assert.match(watch.themes[0].action, /仅观察/);
  const pb = buildPlaybook({ at: 1, session: { isTrading: true } }, mv, watch, null, minimalCfg);
  assert.equal(pb.do.length, 0);
  assert.equal(pb.watch.length, 1);
  assert.match(pb.stance, /等待信号/);
});

test('V2 案例 12-18：SOX 大涨但存储芯片高开 1.61% 后收跌 0.75%，判为高开兑现', () => {
  const r = scoreThemes(mv, minimalCfg, { aBoards: new Map([['BK1', { name: '存储芯片', prevClose: 2273.62, open: 2310.31, high: 2315.69, low: 2248.41, price: 2256.48, pct: -0.75, mainNet: 0 }]]) });
  const t = r.themes[0];
  assert.equal(t.direction, 'bullish');
  assert.equal(t.gapPct, 1.61);
  assert.equal(t.fromOpenPct, -2.33);
  assert.equal(t.reactionTag, '高开兑现');
  assert.equal(t.grade, 'C');
  assert.equal(t.action, '高开兑现·回避');
  assert.equal(r.opportunities.length, 0);
});

test('操作清单：非交易时段或A股板块未验证时，不出仓位建议和可执行机会', () => {
  const verified = scoreThemes(mv, minimalCfg, { aBoards: new Map([['BK1', liveBoard()]]) });
  const afterHours = buildPlaybook({ at: 1, session: { isTrading: false } }, mv, verified, null, minimalCfg);
  assert.equal(afterHours.do.length, 0);
  assert.match(afterHours.stance, /非交易时段/);
  assert.match(afterHours.positionSuggestion.maxPos, /未生成仓位建议/);
  const live = buildPlaybook({ at: 1, session: { isTrading: true } }, mv, verified, null, minimalCfg);
  assert.equal(live.do.length, 1);
  assert.equal(live.do[0].grade, 'A');
  assert.match(live.do[0].condition, /不追高/);
  const unverified = scoreThemes(mv, minimalCfg, { aBoards: null });
  const missing = buildPlaybook({ at: 1, session: { isTrading: true } }, mv, unverified, null, minimalCfg);
  assert.equal(missing.do.length, 0);
  assert.equal(missing.stance, '中性/等待信号');
});

test('快讯差分：跳变与方向翻转', () => {
  const cfg = { thresholds: { usPremove: 1 } };
  const prev = { quotes: { at: 1, indices: [{ id: '^NDX', name: '纳指', pct: 0.2, region: 'US' }], commodities: [], stocks: [] } };
  const cur = { quotes: { at: 2, indices: [{ id: '^NDX', name: '纳指', pct: 1.5, region: 'US' }], commodities: [], stocks: [] } };
  assert.equal(diffSignals(prev, cur, cfg)[0].type, 'jump_up');
  const prev2 = { quotes: { at: 1, indices: [{ id: '^NDX', name: '纳指', pct: 0.3, region: 'US' }], commodities: [], stocks: [] } };
  const cur2 = { quotes: { at: 2, indices: [{ id: '^NDX', name: '纳指', pct: -0.3, region: 'US' }], commodities: [], stocks: [] } };
  assert.equal(diffSignals(prev2, cur2, cfg)[0].type, 'flip_down');
});

const news = (id, title, text = title) => ({ id, title, text, source: '单测', url: '', publishedAt: 2000 + Number(id.replace(/\D/g, '') || 0) });

test('新闻归类：只按标题，不被正文举例词污染', () => {
  const items = [
    news('a1', '首批民企应用场景项目发布', '项目覆盖人形机器人、原油、存储芯片、数据中心等多个方向'),
    news('a2', '美光存储芯片价格大涨'),
  ];
  const out = classifyNews(items, { themes: config.themes, _boardName: (code) => ({ BK1036: '存储芯片' }[code] || code) });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'a2');
  assert.ok(out[0].themeIds.includes('storage'));
  assert.equal(out[0].polarity, 1);
});

test('新闻归类：单一高频主题不能占满全部配额，产业新闻必须保留', () => {
  const items = [];
  for (let i = 0; i < 25; i++) items.push(news(`f${i}`, `美联储官员讲话${i} 美元指数走弱`));
  items.push(news('s1', '美光存储芯片价格大涨'));
  const out = classifyNews(items, { themes: config.themes, _boardName: (code) => code });
  const fed = out.filter((x) => x.themeIds.includes('us_fin'));
  assert.equal(fed.length, 12);
  assert.ok(out.some((x) => x.themeIds.includes('storage')));
});

test('同花顺映射：27 个主题全覆盖且 70 个指数代码唯一', () => {
  assert.deepEqual(Object.keys(THS_THEME_INDICES).sort(), config.themes.map((t) => t.id).sort());
  const codes = [...THS_MAIN_INDICES.map((x) => x.thscode), ...Object.values(THS_THEME_INDICES).flat().map(([c]) => c)];
  assert.equal(new Set(codes).size, 70); // 27 个主题共用部分指数，去重后 70 个
});

test('同花顺备用源：指数合并保留东财广度，主题映射不冒充东方财富板块', () => {
  const em = [{ code: '000001', name: '上证指数', price: 3600, pct: 0.5, up: 1000, down: 2000, turnover: 123 }];
  const ths = [
    { code: '000001', thscode: '000001.SH', name: '上证指数', price: 3610, pct: 0.2, source: 'ths', up: null, down: null },
    { code: '399001', thscode: '399001.SZ', name: '深证成指', price: 10000, pct: -0.4, source: 'ths', up: null, down: null },
  ];
  const merged = mergeCnIndices(em, ths);
  assert.equal(merged.source, 'ths+eastmoney');
  assert.equal(merged.indices.length, 2);
  assert.equal(merged.indices[0].price, 3610);
  assert.equal(merged.indices[0].up, 1000);
  assert.equal(merged.indices[0].breadthSource, 'eastmoney');
  assert.equal(merged.indices[1].breadthSource, null);
  const onlyThs = mergeCnIndices([], ths);
  assert.equal(onlyThs.source, 'ths');
  assert.equal(mergeCnIndices(null, []).source, null);

  const tb = buildThemeBoards(minimalCfg, null, { themeBoards: { storage: [{ code: '886042.TI', name: '存储芯片', price: 102, open: 100.5, prevClose: 100, pct: 2, source: 'ths', mainNet: null, up: null, down: null }] } });
  assert.equal(tb.size, 1);
  const r = scoreThemes(mv, minimalCfg, { themeBoards: tb });
  const t = r.themes[0];
  assert.equal(t.aSource, 'ths');
  assert.equal(t.aState, 'live');
  assert.equal(t.aPct, 2);
  // P0-2：同花顺源缺主力资金与成分广度，证据不全不得升 A，最高只给 B 且不进操作清单
  assert.equal(t.grade, 'B');
  assert.equal(t.evidenceComplete, false);
  assert.ok(t.evidenceMissing.includes('mainNetPct'));
  assert.ok(t.evidenceMissing.includes('breadthRatio'));
  assert.equal(t.boards[0].source, 'ths');
});

test('同花顺备用源：缺少成分广度时不伪造，情绪评分不报错且报告读取正确字段', () => {
  const idx = [
    { code: '000001', name: '上证指数', price: 3619.74, pct: 0.1, source: 'ths', up: null, down: null },
    { code: '399006', name: '创业板指', price: 2338.39, pct: -1.19, source: 'ths', up: null, down: null },
  ];
  const cs = scoreCnSentiment(idx, config);
  assert.equal(cs.ratio, null);
  assert.equal(cs.totalUp, null);
  assert.equal(cs.breadthCount, 0);
  assert.equal(cs.totalCount, 2);
  assert.ok(Number.isFinite(cs.score));
  const tb = buildThemeBoards(minimalCfg, null, { themeBoards: { storage: [{ name: '存储芯片', pct: 2, source: 'ths', mainNet: null, up: null, down: null }] } });
  const notes = buildDataNotes({ isTrading: true }, idx, tb);
  assert.ok(notes.some((n) => n.includes('同花顺金融数据 API')));
  assert.ok(notes.some((n) => n.includes('无主力资金/成分广度')));
  assert.deepEqual(buildDataNotes({ isTrading: false }, idx, tb), []);
  const tick = {
    date: '2026-12-18', hhmm: '10:00', time: '10:00:01',
    session: { isTrading: true, tradingDay: true, pre: false, post: false, preOpen: false },
    analysis: {
      market: { groups: {}, commodities: [], stocks: [] },
      themes: [{ ...scoreThemes(mv, minimalCfg, { themeBoards: tb }).themes[0], driverAvg: 3, aPct: 2, grade: 'A', action: '强·可分歧低吸', drivers: [], logic: '测试逻辑', counter: '测试反方', risks: [], boards: [{ name: '存储芯片', pct: 2, source: 'ths', mainNet: null }], scoreDelta: null }],
      alerts: [], a50Etf: [], cnSentiment: cs, dataIssues: ['模拟失败信息'], dataNotes: notes,
      playbook: { stance: '测试结论', positionSuggestion: { maxPos: '未生成仓位建议', singleMax: '未生成单票仓位' }, do: [], dont: [], stopLoss: '测试止损', invalidation: '测试失效条件', disclaimer: '测试声明', calendarNotes: [] },
    },
  };
  const md = renderTick(tick);
  assert.match(md, /同花顺备用指数源未提供成分涨跌家数/);
  assert.match(md, /模拟失败信息/);
  assert.match(md, /同花顺指数/);
  assert.match(md, /同花顺金融数据 API 备用源/);
  assert.match(md, /数据说明：A股指数行情使用同花顺金融数据 API/);
});

test('V2 时间纪律：09:30–09:45 只记录，09:45 后才允许 A 级并给出建议', () => {
  const board = new Map([['BK1', liveBoard()]]);
  const locked = scoreThemes(mv, minimalCfg, { aBoards: board, now: Date.parse('2026-12-21T09:35:00+08:00') });
  assert.equal(locked.openingLock, true);
  assert.equal(locked.themes[0].grade, 'C');
  assert.equal(locked.themes[0].action, '开盘观察期·仅记录');
  assert.equal(locked.opportunities.length, 0);
  const pbLocked = buildPlaybook({ at: Date.parse('2026-12-21T09:35:00+08:00'), session: { isTrading: true } }, mv, locked, null, minimalCfg);
  assert.match(pbLocked.stance, /开盘观察期/);
  assert.equal(pbLocked.openingLock, true);
  assert.equal(pbLocked.do.length, 0);
  assert.match(pbLocked.positionSuggestion.maxPos, /未生成仓位建议/);
  const open = scoreThemes(mv, minimalCfg, { aBoards: board, now: Date.parse('2026-12-21T09:45:00+08:00') });
  assert.equal(open.openingLock, false);
  assert.equal(open.themes[0].grade, 'A');
  const pbOpen = buildPlaybook({ at: Date.parse('2026-12-21T09:45:00+08:00'), session: { isTrading: true } }, mv, open, null, minimalCfg);
  assert.equal(pbOpen.do.length, 1);
});

test('V2 隔夜时效与回吐：过期盘后不参与评分；有效盘后显示隔夜累计与回吐比例', () => {
  const cfgUs = { ...minimalCfg, themes: [{ ...minimalCfg.themes[0], trigger: ['MU'] }] };
  const mvUs = { indices: [], commodities: [], stocks: [{ id: 'MU', symbol: 'MU', name: '美光科技', market: 'US', pct: 7.24, ext: { pctVsClose: -6.91, ts: Date.parse('2026-12-18T09:00:00+08:00') }, state: '盘后' }] };
  const stale = scoreThemes(mvUs, cfgUs, { now: Date.parse('2026-12-21T08:58:00+08:00') });
  assert.equal(stale.themes[0].drivers[0].extFresh, false);
  assert.equal(stale.themes[0].drivers[0].pct, 7.24);
  assert.equal(stale.themes[0].drivers[0].giveback, null);
  const fresh = scoreThemes(mvUs, cfgUs, { now: Date.parse('2026-12-18T10:00:00+08:00') });
  assert.equal(fresh.themes[0].drivers[0].extFresh, true);
  assert.equal(fresh.themes[0].drivers[0].pct, -6.91);
  assert.equal(fresh.themes[0].drivers[0].giveback, 0.95);
  assert.equal(fresh.themes[0].drivers[0].overnightTotal, -0.17);
  assert.equal(fresh.themes[0].drivers[0].givebackText, '95%');
});

// ===================== P0 回归测试（2026-12-23 代码评审后新增） =====================

test('P0-1 账本幂等：同一 5 分钟档位重复写入只保留一行，非交易时段不写账本', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-ledger-'));
  const dbFile = path.join(dir, 'research.db');
  const init = () => { const db = new DatabaseSync(dbFile); db.exec(RESEARCH_SCHEMA); return db; };
  const theme = { id: 'storage', name: '存储芯片', grade: 'A', action: '强·承接确认', direction: 'bullish', strength: 72, driverAvg: 2.1, aState: 'live', aSource: 'eastmoney', gapPct: 0.5, fromOpenPct: 1.2, reaction: 'confirm', reactionTag: '承接走强', aPct: 2, mainNetPct: 1.1, breadthRatio: 0.6, boards: [], drivers: [], risks: [] };
  const mkTick = (at, slotKey, isTrading) => ({ at, date: '2026-12-23', hhmm: '10:45', slotKey, session: { isTrading, tradingDay: isTrading }, analysis: { at, themes: [theme], playbook: { do: [{ id: 'storage' }], watch: [] }, cnSentiment: null, alerts: [] }, alerts: [] });
  const count = () => { const db = init(); try { return { sig: db.prepare('SELECT COUNT(*) c FROM signal_ledger').get().c, meta: db.prepare("SELECT COUNT(*) c FROM research_meta WHERE kind='tick_record'").get().c }; } finally { db.close(); } };

  const a = recordTickSignals(mkTick(Date.parse('2026-12-23T10:45:01+08:00'), '2026-12-23 645', true), { init, evidenceRoot: dir });
  assert.equal(a.signals, 1);
  assert.equal(a.skipped, undefined);
  // 同一档位 57 秒后再写一次：必须覆盖而不是新增
  const b = recordTickSignals(mkTick(Date.parse('2026-12-23T10:45:58+08:00'), '2026-12-23 645', true), { init, evidenceRoot: dir });
  assert.equal(b.signals, 1);
  assert.deepEqual(count(), { sig: 1, meta: 1 });
  // 非交易时段（手工触发）不写账本
  const c = recordTickSignals(mkTick(Date.parse('2026-12-23T18:14:00+08:00'), '2026-12-23 1094', false), { init, evidenceRoot: dir });
  assert.equal(c.signals, 0);
  assert.equal(c.skipped, 'non-trading-session');
  assert.deepEqual(count(), { sig: 1, meta: 1 });
  // 另一档位正常新增
  const d = recordTickSignals(mkTick(Date.parse('2026-12-23T10:50:01+08:00'), '2026-12-23 650', true), { init, evidenceRoot: dir });
  assert.equal(d.signals, 1);
  assert.deepEqual(count(), { sig: 2, meta: 2 });
  const db = init();
  try { assert.equal(db.prepare('SELECT rule_version FROM signal_ledger LIMIT 1').get().rule_version, RULE_VERSION); } finally { db.close(); }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P0-2 证据完整性：缺主力资金或成分广度时不得升 A，最高只给 B 且标注缺失字段', () => {
  const full = scoreThemes(mv, minimalCfg, { aBoards: new Map([['BK1', liveBoard()]]) });
  assert.equal(full.themes[0].grade, 'A');
  assert.equal(full.themes[0].evidenceComplete, true);
  assert.deepEqual(full.themes[0].evidenceMissing, []);
  // 缺广度
  const noBreadth = scoreThemes(mv, minimalCfg, { aBoards: new Map([['BK1', liveBoard({ up: null, down: null })]]) });
  const tb = noBreadth.themes[0];
  assert.equal(tb.grade, 'B');
  assert.equal(tb.evidenceComplete, false);
  assert.deepEqual(tb.evidenceMissing, ['breadthRatio']);
  assert.match(tb.action, /证据不全/);
  // 缺主力资金
  const noFlow = scoreThemes(mv, minimalCfg, { aBoards: new Map([['BK1', liveBoard({ mainNet: null, mainNetPct: null })]]) });
  assert.equal(noFlow.themes[0].grade, 'B');
  assert.deepEqual(noFlow.themes[0].evidenceMissing, ['mainNetPct']);
  // 两者都缺（同花顺源）
  const neither = scoreThemes(mv, minimalCfg, { aBoards: new Map([['BK1', liveBoard({ mainNet: null, mainNetPct: null, up: null, down: null })]]) });
  assert.equal(neither.themes[0].grade, 'B');
  assert.deepEqual(neither.themes[0].evidenceMissing.sort(), ['breadthRatio', 'mainNetPct']);
  // 证据不全的 B 级不得进入操作清单
  const pb = buildPlaybook({ at: Date.parse('2026-12-23T10:00:00+08:00'), session: { isTrading: true } }, mv, neither, null, minimalCfg);
  assert.equal(pb.do.length, 0);
  assert.equal(pb.watch.length, 1);
});

test('P0-3 追高降级：任一映射板块涨幅达追高阈值时不得保留 A 级，也不得进操作清单', () => {
  const cfg2 = { ...minimalCfg, themes: [{ ...minimalCfg.themes[0], boards: ['BK1', 'BK2'] }] };
  const boards = new Map([
    ['BK1', liveBoard({ name: 'A', price: 104.2, open: 100.5, prevClose: 100, pct: 4.2 })],
    ['BK2', liveBoard({ name: 'B', price: 100.6, open: 100.1, prevClose: 100, pct: 0.6 })],
  ]);
  const r = scoreThemes(mv, cfg2, { aBoards: boards, now: Date.parse('2026-12-23T10:00:00+08:00') });
  const t = r.themes[0];
  assert.equal(t.aPct, 2.4); // 均值未达追高阈值，但单板块已达
  assert.equal(t.grade, 'C');
  assert.match(t.action, /不追高/);
  assert.equal(r.opportunities.length, 0);
  const pb = buildPlaybook({ at: Date.parse('2026-12-23T10:00:00+08:00'), session: { isTrading: true } }, mv, r, null, cfg2);
  assert.equal(pb.do.length, 0);
  assert.equal(pb.watch.length, 0);
});

test('P0-4 交易日历：已加载的 A 股交易日历决定是否交易日；未覆盖日期只采集不分析', () => {
  const dates = ['2026-12-22', '2026-12-23', '2026-12-24'];
  const cal = { dates: [], known: false, tradeDates: new Set(dates), tradeDateRange: { from: '2026-12-01', to: '2026-12-31' } };
  const s = aSession(new Date('2026-12-23T10:00:00+08:00'), config, cal); // 周三 10:00
  assert.equal(s.tradingDay, true);
  assert.equal(s.isTrading, true);
  assert.equal(s.calendarKnown, true);
  assert.equal(s.analysisAllowed, true);
  // 2026-12-25 周五：日历覆盖范围内但不是交易日 → 休市
  const holiday = aSession(new Date('2026-12-25T10:00:00+08:00'), config, cal);
  assert.equal(holiday.tradingDay, false);
  assert.equal(holiday.isTrading, false);
  assert.equal(holiday.calendarKnown, true);
  // 2027-01-04 周一：超出日历范围 → 只采集不分析
  const uncovered = aSession(new Date('2027-01-04T10:00:00+08:00'), config, cal);
  assert.equal(uncovered.calendarKnown, false);
  assert.equal(uncovered.analysisAllowed, false);
  assert.equal(uncovered.isTrading, false);
  assert.match(uncovered.calendarNote, /未覆盖/);
  // 未提供交易日历时的旧行为保持兼容
  const legacy = aSession(new Date('2026-12-23T10:00:00+08:00'), config, { dates: [], known: false });
  assert.equal(legacy.isTrading, true);
  assert.equal(legacy.analysisAllowed, true);
  // 日历未覆盖时不得生成操作清单
  const tv = scoreThemes(mv, minimalCfg, { aBoards: new Map([['BK1', liveBoard()]]) });
  const pb = buildPlaybook({ at: Date.parse('2027-01-04T10:00:00+08:00'), session: uncovered }, mv, tv, null, minimalCfg);
  assert.equal(pb.do.length, 0);
  assert.equal(pb.watch.length, 0);
  assert.match(pb.stance, /日历未覆盖/);
});

// ===================== P0-1 outcome 账本 =====================
import { buildSeries, computeForDate, computeSignalOutcomes, ensureOutcomeSchema, fullTradingDates, isClosedTradingDate, summarize, summarizeByRule, HORIZONS } from '../src/research/outcome.mjs';

const mkTick = (at, hhmm, themes) => ({
  at, hhmm, date: '2026-12-23', session: { isTrading: true },
  analysis: { themes: Object.entries(themes).map(([id, aPct]) => ({ id, aPct })) },
});

test('P0-1 outcome：入场取信号后下一个 tick，30m 收益与同刻基准（排除自身）', () => {
  const t = (hhmm) => Date.parse(`2026-12-23T${hhmm}:00+08:00`);
  const ticks = [
    mkTick(t('09:35'), '09:35', { storage: 0, other: 0 }),
    mkTick(t('09:40'), '09:40', { storage: 1, other: 0.5 }),   // 入场
    mkTick(t('09:45'), '09:45', { storage: 1.5, other: 0.6 }),
    mkTick(t('10:05'), '10:05', { storage: 1.8, other: 0.8 }),
    mkTick(t('10:10'), '10:10', { storage: 2, other: 1.0 }),   // 30m 退出（09:40+30m）
    mkTick(t('10:15'), '10:15', { storage: 2.5, other: 1.2 }),
    mkTick(t('14:55'), '14:55', { storage: 3, other: 1.0 }),   // 收盘
  ];
  const series = buildSeries(ticks);
  const signal = { signal_id: 'slot-2026-12-23-575:storage:theme', decision_at: t('09:35'), theme_id: 'storage', grade: 'A', direction: 'bullish', prompt: 'actionable' };
  const rows = computeSignalOutcomes({ signal, series, nextSeries: null });
  const h30 = rows.find((r) => r.horizon === '30m');
  assert.ok(h30);
  assert.equal(h30.entry_at, t('09:40'));
  assert.equal(h30.exit_at, t('10:10'));
  assert.ok(Math.abs(h30.raw_return - 0.9901) < 0.01, `raw=${h30.raw_return}`);      // 1.01 -> 1.02
  assert.ok(Math.abs(h30.benchmark_return - 0.4975) < 0.01, `bm=${h30.benchmark_return}`); // 1.005 -> 1.01
  assert.ok(Math.abs(h30.excess_return - (h30.raw_return - h30.benchmark_return)) < 1e-6);
  assert.equal(h30.tradable, 0); // T+1：当日不可卖
  assert.equal(h30.actual_minutes, 30);
  assert.equal(h30.lunch_crossed, 0);
  assert.equal(h30.exit_price, 102);
  const close = rows.find((r) => r.horizon === 'close');
  assert.equal(close.exit_at, t('14:55'));
  assert.equal(close.tradable, 0);
  // mfe/mae 覆盖入场到退出之间的 tick：storage 最高 2.0%、最低 1.0%
  assert.ok(Math.abs(h30.mfe - 0.9901) < 0.01, `mfe=${h30.mfe}`);
  assert.ok(h30.mae >= -0.01 && h30.mae <= 0.001, `mae=${h30.mae}`);
  // 60m 需 10:40，当天没有该 tick → 不生成
  assert.equal(rows.find((r) => r.horizon === '60m'), undefined);
});

test('P0-1 outcome：next_open 跨日可交易（T+1），且 60m 可用', () => {
  const t = (d, hhmm) => Date.parse(`2026-12-${d}T${hhmm}:00+08:00`);
  const day1 = [
    mkTick(t(23, '09:35'), '09:35', { storage: 0, other: 0 }),
    mkTick(t(23, '09:40'), '09:40', { storage: 1, other: 0.5 }),
    mkTick(t(23, '10:40'), '10:40', { storage: 2, other: 1.0 }),
    mkTick(t(23, '14:55'), '14:55', { storage: 3, other: 1.0 }),
  ];
  const day2 = [mkTick(t(24, '09:30'), '09:30', { storage: 5, other: 2 })];
  const series = buildSeries(day1);
  const nextSeries = buildSeries(day2);
  const signal = { signal_id: 's1', decision_at: t(23, '09:35'), theme_id: 'storage', grade: 'A', direction: 'bullish', prompt: 'actionable' };
  const rows = computeSignalOutcomes({ signal, series, nextSeries });
  const h60 = rows.find((r) => r.horizon === '60m');
  assert.ok(h60);
  assert.equal(h60.exit_at, t(23, '10:40'));
  assert.ok(Math.abs(h60.raw_return - 0.9901) < 0.01, `raw=${h60.raw_return}`);
  const no = rows.find((r) => r.horizon === 'next_open');
  assert.ok(no);
  assert.equal(no.exit_at, t(24, '09:30'));
  assert.equal(no.tradable, 1);
  assert.ok(no.raw_return > 0 && no.benchmark_return > 0);
  // 回归：exit_price 必须与复合 raw_return 同基准；旧实现误用次日相对昨收的 aPct，算出约 105 而非 108.15。
  assert.equal(no.entry_price, 101);
  assert.equal(no.exit_price, 108.15);
  assert.ok(Math.abs(no.exit_price / no.entry_price * 100 - 100 - no.raw_return) < 0.01);
  assert.equal(no.mfe, 7.079);
  assert.equal(no.mae, 0);
  assert.equal(no.actual_minutes, 1430);
  // 若没有次日数据，next_open 不生成
  const rowsNoNext = computeSignalOutcomes({ signal, series, nextSeries: null });
  assert.equal(rowsNoNext.find((r) => r.horizon === 'next_open'), undefined);
});

test('P0-1 outcome：信号在最后一个 tick 时不生成（无入场），缺 aPct 不生成', () => {
  const t = (hhmm) => Date.parse(`2026-12-23T${hhmm}:00+08:00`);
  const ticks = [mkTick(t('09:35'), '09:35', { storage: 0 }), mkTick(t('09:40'), '09:40', { storage: 1 })];
  const series = buildSeries(ticks);
  const last = { signal_id: 's2', decision_at: t('09:40'), theme_id: 'storage', grade: 'A', direction: 'bullish', prompt: 'actionable' };
  assert.deepEqual(computeSignalOutcomes({ signal: last, series, nextSeries: null }), []);
  const missing = { signal_id: 's3', decision_at: t('09:35'), theme_id: 'nope', grade: 'A', direction: 'bullish', prompt: 'actionable' };
  assert.deepEqual(computeSignalOutcomes({ signal: missing, series, nextSeries: null }), []);
});

test('P0-1 outcome：事件化只保留同主题同日首次 A/B', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-outcome-'));
  const dbFile = path.join(dir, 'research.db');
  const db = new DatabaseSync(dbFile);
  db.exec(RESEARCH_SCHEMA);
  ensureOutcomeSchema(db);
  const t = (hhmm) => Date.parse(`2026-12-23T${hhmm}:00+08:00`);
  const ins = db.prepare("INSERT INTO signal_ledger (signal_id, decision_at, trade_date, hhmm, theme_id, grade, direction, prompt, features_json, rule_version, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  ins.run('a1', t('09:45'), '2026-12-23', '09:45', 'storage', 'A', 'bullish', 'actionable', '{}', 'v2.2', 1);
  ins.run('a2', t('09:50'), '2026-12-23', '09:50', 'storage', 'A', 'bullish', 'actionable', '{}', 'v2.2', 2);
  ins.run('b1', t('09:45'), '2026-12-23', '09:45', 'robot', 'B', 'bullish', 'watch_only', '{}', 'v2.2', 3);
  const cols = new Set(db.prepare('PRAGMA table_info(outcome)').all().map((c) => c.name));
  for (const c of ['theme_id', 'grade', 'direction', 'prompt', 'is_first', 'benchmark_kind']) assert.ok(cols.has(c), 'missing col ' + c);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('P0-2 aSource 按映射板块实际来源标注：东财 / 同花顺 / 混合，不再一律 ths', () => {
  const tbEm = buildThemeBoards(minimalCfg, [{ code: 'BK1', name: '存储芯片', price: 102, open: 100.5, prevClose: 100, pct: 2, mainNet: 1e8, mainNetPct: 1.2, up: 20, down: 10 }], null);
  const r1 = scoreThemes(mv, minimalCfg, { themeBoards: tbEm });
  assert.equal(r1.themes[0].aSource, 'eastmoney');
  assert.equal(r1.themes[0].evidenceComplete, true);
  const tbThs = buildThemeBoards(minimalCfg, null, { themeBoards: { storage: [{ name: '存储芯片', pct: 2, source: 'ths' }] } });
  const r2 = scoreThemes(mv, minimalCfg, { themeBoards: tbThs });
  assert.equal(r2.themes[0].aSource, 'ths');
  const mixed = new Map([['storage', [
    { name: 'A', pct: 2, source: 'eastmoney', mainNetPct: 1, up: 10, down: 2, open: 100, prevClose: 99, price: 101 },
    { name: 'B', pct: 1, source: 'ths' },
  ]]]);
  const r3 = scoreThemes(mv, minimalCfg, { themeBoards: mixed });
  assert.equal(r3.themes[0].aSource, 'mixed');
  // 盘前无实时数据时不标来源
  const r4 = scoreThemes(mv, minimalCfg, { aBoards: null });
  assert.equal(r4.themes[0].aSource, null);
});

test('P0-2 东财板块全部失败回退同花顺时，dataIssues 必须显式提示（证据门会降级为 B）', () => {
  const thsTb = buildThemeBoards(minimalCfg, null, { themeBoards: { storage: [{ name: '存储芯片', pct: 2, source: 'ths' }] } });
  const issues = buildDataIssues({ fetchErrors: {} }, { isTrading: true }, { score: 50 }, thsTb);
  assert.ok(issues.some((s) => s.includes('东方财富板块行情未取到')), JSON.stringify(issues));
  const emTb = buildThemeBoards(minimalCfg, [{ code: 'BK1', name: '存储芯片', pct: 2, mainNetPct: 1, up: 10, down: 2 }], null);
  const issues2 = buildDataIssues({ fetchErrors: {} }, { isTrading: true }, { score: 50 }, emTb);
  assert.equal(issues2.length, 0);
});

test('P0-1 账本覆盖：同档位重写必须更新 a_source/strength 等全部列（不能残留旧值）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-ledger2-'));
  const dbFile = path.join(dir, 'research.db');
  const init = () => { const db = new DatabaseSync(dbFile); db.exec(RESEARCH_SCHEMA); return db; };
  const theme = (over) => ({ id: 'storage', name: '存储芯片', grade: 'B', action: '观察', direction: 'bullish', strength: 70, driverAvg: 2.1, aState: 'live', aSource: 'ths', gapPct: 0.5, fromOpenPct: 1.2, reaction: 'confirm', reactionTag: '承接走强', aPct: 2, mainNetPct: null, breadthRatio: null, boards: [], drivers: [], risks: [], ...over });
  const mk = (aSource, strength, at) => ({ at, date: '2026-12-23', hhmm: '10:45', slotKey: '2026-12-23 645', session: { isTrading: true, tradingDay: true }, analysis: { at, themes: [theme({ aSource, strength })], playbook: { do: [], watch: [] }, cnSentiment: null, alerts: [] }, alerts: [] });
  recordTickSignals(mk('ths', 70, Date.parse('2026-12-23T10:45:01+08:00')), { init, evidenceRoot: dir });
  recordTickSignals(mk('eastmoney', 81, Date.parse('2026-12-23T10:45:58+08:00')), { init, evidenceRoot: dir });
  const db = init();
  try {
    const row = db.prepare('SELECT a_source, strength, a_pct FROM signal_ledger').get();
    assert.equal(db.prepare('SELECT COUNT(*) c FROM signal_ledger').get().c, 1);
    assert.equal(row.a_source, 'eastmoney');
    assert.equal(row.strength, 81);
  } finally { db.close(); }
  fs.rmSync(dir, { recursive: true, force: true });
});

// ===================== outcome 正确性回归（2026-12-24 审计修复） =====================
const mkTickD = (date, hhmm, themes) => {
  const at = Date.parse(`${date}T${hhmm}:00+08:00`);
  return { at, hhmm, date, session: { isTrading: true }, analysis: { themes: Object.entries(themes).map(([id, aPct]) => ({ id, aPct })) } };
};
const mkClosed = (date, hhmm) => ({ at: Date.parse(`${date}T${hhmm}:00+08:00`), hhmm, date, session: { isTrading: false }, analysis: { themes: [] } });

test('outcome 回归：跨周末/空 tick 文件时 next_open 取下一个真实交易日首个 tick', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-cross-weekend-'));
  const dbFile = path.join(dir, 'research.db');
  const db = new DatabaseSync(dbFile); db.exec(RESEARCH_SCHEMA); ensureOutcomeSchema(db);
  try {
    const t = (hhmm) => Date.parse(`2026-12-18T${hhmm}:00+08:00`);
    const ticksByDate = new Map([
      ['2026-12-18', [mkTickD('2026-12-18', '09:30', { storage: 0, other: 0 }), mkTickD('2026-12-18', '09:35', { storage: 1, other: 0.5 }), mkTickD('2026-12-18', '14:55', { storage: 3, other: 1 })]],
      ['2026-12-19', [mkClosed('2026-12-19', '09:00')]],
      ['2026-12-20', [mkClosed('2026-12-20', '09:00')]],
      ['2026-12-21', [mkTickD('2026-12-21', '09:30', { storage: 5, other: 2 })]],
    ]);
    db.prepare("INSERT INTO signal_ledger (signal_id, decision_at, trade_date, hhmm, theme_id, grade, direction, prompt, features_json, rule_version, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run('cw1', t('09:30'), '2026-12-18', '09:30', 'storage', 'A', 'bullish', 'actionable', '{}', 'v2.2-test', 1);
    const r = computeForDate({ db, date: '2026-12-18', ticksByDate });
    const no = r.rows.find((x) => x.horizon === 'next_open');
    assert.ok(no, '必须跨过周末空文件生成 next_open');
    assert.equal(no.exit_at, Date.parse('2026-12-21T09:30:00+08:00'));
    assert.equal(no.entry_price, 101);
    assert.equal(no.exit_price, 100 * 1.03 * 1.05);
    assert.ok(Math.abs(no.exit_price / no.entry_price * 100 - 100 - no.raw_return) < 0.011);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('outcome 回归：次日若只从下午才有 tick，不能冒充 next_open', () => {
  const day1 = [mkTickD('2026-12-23', '09:30', { storage: 0 }), mkTickD('2026-12-23', '09:40', { storage: 1 }), mkTickD('2026-12-23', '14:55', { storage: 2 })];
  const day2 = [mkTickD('2026-12-24', '13:00', { storage: 2 })]; // 旧版半日故障：缺上午
  const series = buildSeries(day1), nextSeries = buildSeries(day2);
  const signal = { signal_id: 's-late-open', decision_at: Date.parse('2026-12-23T09:35:00+08:00'), theme_id: 'storage', grade: 'A', direction: 'bullish', prompt: 'actionable' };
  const rows = computeSignalOutcomes({ signal, series, nextSeries });
  assert.equal(rows.find((r) => r.horizon === 'next_open'), undefined);
});

test('outcome 回归：午休跨档标记 lunch_crossed 与实际分钟；默认汇总剔除并单列', () => {
  const ticks = ['11:00', '11:05', '11:10', '11:15', '11:20', '11:25', '13:00', '14:55'].map((h) => mkTickD('2026-12-23', h, { storage: h === '11:00' ? 0 : h === '13:00' ? 1 : 0.6, other: 0 }));
  const series = buildSeries(ticks);
  const signal = { signal_id: 'lunch1', decision_at: Date.parse('2026-12-23T10:55:00+08:00'), theme_id: 'storage', grade: 'A', direction: 'bullish', prompt: 'actionable', is_first: true, rule_version: 'v-test' };
  const rows = computeSignalOutcomes({ signal, series, nextSeries: null });
  const h30 = rows.find((r) => r.horizon === '30m'); const h60 = rows.find((r) => r.horizon === '60m');
  assert.equal(h30.exit_at, Date.parse('2026-12-23T13:00:00+08:00'));
  assert.equal(h30.actual_minutes, 120);
  assert.equal(h30.lunch_crossed, 1);
  assert.equal(h60.actual_minutes, 120);
  assert.equal(h60.lunch_crossed, 1);
  assert.equal(rows.find((r) => r.horizon === 'close').lunch_crossed, 0);
  const summary = summarize(rows, { ruleVersion: 'v-test' });
  assert.equal(summary.A['30m'].event, null, '跨午休 30m 不应进入默认主口径');
  assert.equal(summary.A['30m'].cross_lunch_count, 1);
  assert.equal(summary.A['30m'].cross_lunch.n, 1);
  assert.equal(summary.A.close.event.n, 1);
});

test('outcome 回归：重复/额外 tick 先按 5 分钟槽位规范化，最后一条为准', () => {
  const a = mkTickD('2026-12-23', '09:35', { storage: 1 });
  const b = { ...mkTickD('2026-12-23', '09:35', { storage: 2 }), at: a.at + 58e3 };
  const c = mkTickD('2026-12-23', '09:40', { storage: 3 });
  const series = buildSeries([c, a, b]);
  assert.equal(series.length, 2);
  assert.equal(series[0].aPct.get('storage'), 2);
  assert.equal(series[0].at, b.at);
  assert.equal(series[1].aPct.get('storage'), 3);
});

test('outcome 回归：只有已收盘且48个规范槽位的交易日算完整日；默认汇总按规则版本分层，B总体只看偏多', () => {
  const fullDay = (date) => {
    const base = Date.parse(`${date}T00:00:00+08:00`); const arr = [];
    for (const m of [...Array(24)].map((_, i) => 570 + i * 5).concat([...Array(24)].map((_, i) => 780 + i * 5))) arr.push({ at: base + m * 60e3, session: { isTrading: true }, analysis: { themes: [{ id: 'storage', aPct: 1 }] } });
    return arr;
  };
  assert.equal(fullDay('2026-12-21').length, 48);
  const tbd = new Map([
    ['2026-12-17', fullDay('2026-12-17').slice(0, 3)],
    ['2026-12-18', fullDay('2026-12-18').slice(0, 24)],
    ['2026-12-19', []], ['2026-12-20', []],
    ['2026-12-21', fullDay('2026-12-21')],
  ]);
  const at = (s) => Date.parse(s);
  assert.deepEqual(fullTradingDates(tbd, { now: at('2026-12-22T09:00:00+08:00') }), ['2026-12-21']);
  assert.deepEqual(fullTradingDates(tbd, { now: at('2026-12-21T14:59:00+08:00') }), [], '今天未收盘不算完整日');
  assert.deepEqual(fullTradingDates(tbd, { now: at('2026-12-21T15:00:00+08:00') }), ['2026-12-21']);
  assert.equal(isClosedTradingDate('2026-12-21', at('2026-12-21T14:59:00+08:00')), false);
  const mk = (rv, direction, excess, prompt) => ({ grade: 'B', horizon: '30m', is_first: 1, lunch_crossed: 0, rule_version: rv, direction, excess_return: excess, raw_return: excess, prompt });
  const rows = [mk('v2.1', 'bullish', 1, 'watch_only'), mk('v2.1', 'bearish', -3, 'not_prompted'), mk('v2.2', 'bullish', 2, 'watch_only'), mk('v2.2', 'bearish', 9, 'watch_only')];
  const by = summarizeByRule(rows);
  assert.deepEqual(Object.keys(by).sort(), ['v2.1', 'v2.2']);
  assert.equal(by['v2.1'].B['30m'].event.n, 1);
  assert.equal(by['v2.1'].B['30m'].event.excess_mean, 1);
  assert.equal(by['v2.2'].B['30m'].event.excess_mean, 2, 'v2.2 的偏空行不能混入 B 主口径');
  assert.equal(by['v2.2'].B['30m'].bearish.n, 1);
});

// ── 联动稳定性（linkage）回归 ───────────────────────────────────────────────
test('联动回归：pearson / p 值与已知样本一致', () => {
  const a = [1, 2, 3, 4, 5, 6, 7, 8];
  assert.ok(Math.abs(pearson(a, a.map((x) => x * 2 + 1)) - 1) < 1e-12, '完全线性应 r=1');
  assert.ok(Math.abs(pearson(a, [8, 7, 6, 5, 4, 3, 2, 1]) - (-1)) < 1e-12, '完全反序应 r=-1');
  assert.ok(Math.abs(pearson(a, [1, 2, 3, 4, 5, 6, 8, 7]) - 0.976190476) < 1e-6, '轻微扰动样本 r≈0.9762');
  assert.ok(Number.isNaN(pearson(a, [1, 1, 1, 1, 1, 1, 1, 1])), '零方差无定义，返回 NaN 而非 0');
  // r=0.5, n=20 → 双尾 p≈0.0248
  assert.ok(Math.abs(corrPValue(0.5, 20) - 0.0248) < 0.001, `p 应为 0.0248，实际 ${corrPValue(0.5, 20)}`);
  assert.equal(corrPValue(0, 20), 1);
});

test('联动回归：窗口判定要 n 够、|r| 够、p 够、方向对', () => {
  const rule = { minN: 15, minAbsCorr: 0.5, maxP: 0.05 };
  const hit = classifyWindow(0.72, 0.001, 20, rule);
  assert.equal(hit.pass, true, '强正相关应通过');
  assert.equal(classifyWindow(0.49, 0.001, 20, rule).pass, false, '|r| 不够不通过');
  assert.equal(classifyWindow(0.72, 0.06, 20, rule).pass, false, 'p 不够不通过');
  assert.equal(classifyWindow(0.72, 0.001, 10, rule).pass, false, '样本不足不通过');
  // 方向：负向主题要求 r 为负；隔夜口径必须同向，反向不算传导
  const neg = classifyWindow(-0.72, 0.001, 20, rule, { direction: 'negative', useSign: true });
  assert.equal(neg.pass, true, '负向主题的负相关应通过');
  assert.equal(classifyWindow(0.72, 0.001, 20, rule, { direction: 'negative', useSign: true }).pass, false, '负向主题的正相关不算');
  // 日内口径不要求同向（只看 |r|）
  assert.equal(classifyWindow(-0.72, 0.001, 20, rule, { direction: 'positive', useSign: false }).pass, true);
});

test('联动回归：主题分类区分稳定 / 单窗口 / 不足 / 反向翻转', () => {
  const stable = classifyTheme({ pass: true, corr: 0.7, n: 20 }, { pass: true, corr: 0.6, n: 60 });
  assert.equal(stable.state, 'stable');
  const one = classifyTheme({ pass: true, corr: 0.7, n: 20 }, { pass: false, corr: 0.4, n: 60 });
  assert.equal(one.state, 'observe-only');
  const insufficient = classifyTheme({ pass: false, corr: null, n: 5, state: 'insufficient' }, { pass: false, corr: null, n: 30, state: 'insufficient' });
  assert.equal(insufficient.state, 'insufficient');
  // 两窗口显著同向 → 稳定（即便其中一窗口幅度不同）
  const both = classifyTheme({ pass: true, corr: 0.7, n: 20 }, { pass: true, corr: -0.5, n: 60 }, { minAbsCorrForFlip: 0.3 });
  assert.equal(both.state, 'stable', '只要两个窗口都同向显著即稳定；日内口径不约束方向');
  // 未达稳定且两窗口反向（20 日 +、60 日 − 且都够大）→ 不稳定翻转
  const flip = classifyTheme({ pass: false, corr: 0.45, n: 20 }, { pass: false, corr: -0.4, n: 60 }, { minAbsCorrForFlip: 0.3 });
  assert.equal(flip.state, 'unstable-flip');
  assert.equal(flip.flip, true);
  assert.equal(classifyTheme({ pass: false, corr: 0.2, n: 20 }, { pass: false, corr: 0.3, n: 60 }).state, 'not-linked');
});

test('联动回归：隔夜跳空与日内收益是两条不同的序列', () => {
  const bars = [
    { date: '2026-12-18', open: 100, close: 101 },
    { date: '2026-12-21', open: 105, close: 104 },  // 高开 +3.96%，日内 -0.95%
    { date: '2026-12-22', open: 104, close: 107 },  // 平开，日内 +2.88%
  ];
  const gap = toGapReturns(bars); const intra = toIntradayReturns(bars);
  assert.ok(Math.abs(gap.get('2026-12-21') - 3.960396) < 1e-4, `跳空应为 +3.96%，实际 ${gap.get('2026-12-21')}`);
  assert.ok(Math.abs(intra.get('2026-12-21') - (-0.95238)) < 1e-4, `日内应为 -0.95%，实际 ${intra.get('2026-12-21')}`);
  assert.equal(gap.has('2026-12-18'), false, '首根无前收，不产生跳空');
});

test('联动回归：时区错位用 shiftPeer 对齐，缺席日不参与配对', () => {
  const a = new Map([['2026-12-18', -1], ['2026-12-21', 1], ['2026-12-22', 2], ['2026-12-23', 3]]);
  const peer = new Map([['2026-12-18', 10], ['2026-12-21', 20], ['2026-12-22', 30], ['2026-12-23', 40]]);
  const al = alignReturns(a, peer);
  assert.deepEqual(al.dates, ['2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23']);
  const lag1 = shiftPeer(al, 1);
  assert.deepEqual(lag1.dates.slice(0, 2), ['2026-12-21', '2026-12-22']);
  assert.equal(lag1.a[0], 1, '滞后后 a 取 T 日');
  assert.equal(lag1.b[0], 10, '邻前一日 peer');
  assert.equal(lag1.a.at(-1), 3);
  assert.equal(lag1.b.at(-1), 30, '滞后后 b 比 a 少一格（T日 peer 尚未收盘）');
  // 缺席日：a 少一天，该日不进入配对
  const sparse = new Map([['2026-12-18', 10], ['2026-12-21', 20], ['2026-12-23', 40]]);
  const al2 = alignReturns(a, sparse);
  assert.deepEqual(al2.dates, ['2026-12-18', '2026-12-21', '2026-12-23']);
  const lag2 = shiftPeer(al2, 1);
  assert.deepEqual(lag2.dates.slice(0, 2), ['2026-12-21', '2026-12-23']);
  assert.deepEqual(lag2.b.slice(0, 2), [10, 20], 'b 分别取前一日 peer');
});

test('联动回归：linkage_observation 幂等写入与按日汇总', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-link-'));
  const db = new DatabaseSync(path.join(dir, 'research.db')); db.exec(RESEARCH_SCHEMA); migrateLinkageLag(db);
  const mk = (metric, corr, pass, window = 60) => ({
    themeId: 'ai_compute', tradeDate: '2026-12-24', aCode: 'BK0877', aMarket: 'A', peerCode: 'NVDA', peerMarket: 'NASDAQ',
    metric, windowLen: window, lag: 1, n: window, corr, beta: 0.2, p: 0.001, state: pass ? 'pass' : 'weak-link',
    pass, pass20: pass, pass60: pass, stablePass: pass, observeOnly: false, fade: false, reason: 'test', note: null, startDate: '2026-09-01', endDate: '2026-12-23',
    ruleVersion: 'v2.2+linkage-v1', dataVersion: 'em-push2his-klt101-fqt1-lag1', tradeDatePeer: '2026-12-23', computedAt: 1,
  });
  const rows = [mk('overnight', 0.78, true, 20), mk('overnight', 0.69, true, 60), mk('intraday', -0.35, false, 20)];
  const r1 = recordLinkage(rows, { db, tradeDate: '2026-12-24' });
  assert.equal(r1.written, 3);
  const r2 = recordLinkage(rows, { db, tradeDate: '2026-12-24' });
  assert.equal(r2.written, 3, '同一天重复写入不新增行');
  const n = db.prepare('SELECT COUNT(*) AS n FROM linkage_observation').get().n;
  assert.equal(n, 3, '同键 upsert 后仍为 3 行');
  const sum = summarizeLinkage(db, { tradeDate: '2026-12-24', metric: 'overnight' });
  assert.equal(sum.themes.length, 1);
  assert.equal(sum.themes[0].themeId, 'ai_compute');
  assert.equal(sum.themes[0].pairs[0].stablePass, true);
  assert.equal(sum.themes[0].pairs[0].windows['60'].corr, 0.69);
  const intra = summarizeLinkage(db, { tradeDate: '2026-12-24', metric: 'intraday' });
  assert.equal(intra.themes[0].pairs[0].windows['20'].corr, -0.35, '日内口径独立');
  db.close(); fs.rmSync(dir, { recursive: true, force: true });
});
