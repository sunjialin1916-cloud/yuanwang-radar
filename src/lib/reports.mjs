// 报告渲染：输出为可直接转发/阅读的简体中文 Markdown。
import { shParts, shTime, fmtAge, ageSeconds } from './time.mjs';

const pct = (v, d = 2) => v == null || Number.isNaN(v) ? '—' : `${v > 0 ? '+' : ''}${Number(v).toFixed(d)}%`;
const num = (v, d = 2) => v == null || Number.isNaN(v) ? '—' : Number(v).toFixed(d);
const vs = (v) => Number(v) > 0 ? '▲' : Number(v) < 0 ? '▼' : '■';
const round = (v, d = 2) => v == null ? null : Math.round(v * 10 ** d) / 10 ** d;

export function renderTick(tick) {
  const { analysis: a } = tick; const m = a.market; const pb = a.playbook; const state = tick.session;
  const L = [];
  L.push(`# 外围市场监控 · 盘中判断 ${tick.date} ${tick.hhmm}`);
  L.push('');
  L.push(`**结论：${pb.stance}** ｜ A股状态：${sessionLabel(state)} ｜ 全市场情绪：${a.cnSentiment ? `${a.cnSentiment.score}/100（${a.cnSentiment.state}）` : '未取到A股指数'}`);
  L.push('');
  L.push('## 一、外围盘中快照');
  L.push('| 市场 | 指数/品种 | 最新 | 涨跌 | 阶段 | 状态 |');
  L.push('|---|---|---:|---:|---|---|');
  for (const g of ['us_futures', 'jp', 'kr', 'tw', 'hk', 'eu', 'us', 'risk', 'fx']) {
    for (const q of m.groups[g] || []) L.push(`| ${groupName(g)} | ${q.name} | ${num(q.price)} | ${vs(q.pct)} ${pct(q.pct)} | ${extPctText(q)} | ${q.state || '—'} |`);
  }
  L.push('');
  L.push('重点商品/夜盘：' + m.commodities.map((c) => `${c.name} ${num(c.price)}（${pct(c.pct)}）`).join('；'));
  L.push('');
  const us = m.stocks.filter((s) => s.market === 'US' && !s.missing && s.ext && s.timeText);
  if (us.length) {
    L.push('**美股盘前/盘后异动（按阶段涨幅绝对值排序）**：');
    L.push('| 代码 | 名称 | 阶段 | 常规收盘 | 阶段涨幅 | 相对常规收盘 | 阶段说明 |');
    L.push('|---|---|---:|---:|---:|---:|---|'); 
    for (const s of [...us].sort((a, b) => Math.abs(b.ext.pctVsClose ?? 0) - Math.abs(a.ext.pctVsClose ?? 0)).slice(0, 12)) L.push(`| ${s.symbol} | ${s.name} | ${num(s.ext.price)} | ${num(s.price)} ${pct(s.closePct ?? s.pct)} | ${pct(s.ext.pctVsClose)} | ${pct(s.ext.pctVsNow)} | ${s.state || ''} |`);
    L.push('');
  }
  const asiaMovers = m.stocks.filter((s) => s.market !== 'US' && !s.missing && Math.abs(s.pct ?? 0) >= 2).sort((x, y) => Math.abs(y.pct) - Math.abs(x.pct)).slice(0, 10);
  if (asiaMovers.length) L.push('**亚太重点个股异动（|涨跌|≥2%）**：' + asiaMovers.map((s) => `${s.name}(${s.symbol}) ${pct(s.pct)}`).join('；'));
  L.push('');
  if (a.alerts?.length) { L.push('**本周期切线告警**：'); for (const al of a.alerts.slice(0, 8)) L.push(`- ${al.alertText}`); L.push(''); }
  L.push('## 二、主题传导与A股验证');
  if (a.themes.length) {
    L.push('| 主题 | 海外驱动均涨跌 | 强度/100 | 级别 | 动作 | A股映射实时涨幅 | 开盘验证 | 依据 |');
    L.push('|---|---:|---:|:---:|---|---:|---|---|');
    for (const t of a.themes.slice(0, 12)) L.push(`| ${t.name} | ${pct(t.driverAvg)} | ${t.strength}${t.scoreDelta != null ? ` (${t.scoreDelta > 0 ? '+' : ''}${t.scoreDelta})` : ''} | ${t.grade} | **${t.action}**${t.reactionTag ? ` [${t.reactionTag}]` : ''} | ${t.aPct != null ? `${pct(t.aPct)}${t.aSource === 'ths' ? '（同花顺指数）' : t.aSource === 'mixed' ? '（东财+同花顺混合）' : ''}` : '盘前未开盘'} | ${t.gapPct != null ? `缺口 ${pct(t.gapPct)} / 自开盘 ${pct(t.fromOpenPct)}` : '—'} | ${t.drivers.slice(0, 3).map((d) => `${d.name}${d.closePct != null && d.closePct !== d.pct ? `[收${d.closeText}→阶段${d.pctText}]` : ` ${d.pctText}`}`).join('、')} |`);
    L.push('');
    for (const t of a.themes.slice(0, 6)) {
      if (t.aState !== 'live' || !t.boards.length) continue;
      L.push(`- **${t.name}** 映射：${t.boards.map((b) => `${b.name} ${pct(b.pct)}${b.source === 'ths' ? '（同花顺映射指数；暂无主力资金与成分广度）' : `（主力${b.mainNet != null ? fmtMoney(b.mainNet) : '—'}，领涨${b.leadName || '—'} ${pct(b.leadPct)}）`}`).join('；')}。逻辑：${t.logic}。反方：${t.counter}。`);
    }
    L.push('');
  }
  L.push('## 三、A股指数与情绪');
  if (a.cnSentiment) {
    L.push(a.cnSentiment.indices.map((i) => `${i.name} ${num(i.price)} ${pct(i.pct)}${i.pct != null && i.pct < 0 ? ' 🔻' : i.pct > 0 ? ' 🔺' : ''}`).join(' ｜ ') + (a.cnSentiment.indices.some((i) => i.source === 'ths') ? '（指数行情：同花顺金融数据 API 备用源）' : ''));
    if (a.cnSentiment.ratio != null) L.push(`- 指数成分涨/跌家数合计：${a.cnSentiment.totalUp} / ${a.cnSentiment.totalDown}，上涨占比 ${(a.cnSentiment.ratio * 100).toFixed(1)}%。`);
    else L.push('- 同花顺备用指数源未提供成分涨跌家数；上涨占比与广度不参与本次情绪评分。');
  } else L.push('- 未取到A股指数（可能处于非交易时段或接口失败），情绪判断以海外映射为主。');
  if (a.a50Etf?.length) L.push('- A股相关跨境ETF（仅映射情绪，受溢价影响不能当A50）：' + a.a50Etf.map((x) => `${x.name} ${pct(x.pct)}`).join('；'));
  L.push('');
  L.push('## 四、当下可操作判断');
  if (state.tradingDay === false) L.push('> 今日A股休市：以下仅为外围跟踪与下一交易日预判，不构成当日操作。');
  L.push(`- **总体**：${pb.stance}；${pb.positionSuggestion.maxPos}；${pb.positionSuggestion.singleMax}。`);
  if (pb.do.length) { L.push('- **机会（仅A级；按优先级，不在开盘即追）**：'); pb.do.forEach((t, i) => L.push(`  ${i + 1}. **${t.name}**（${t.grade}级｜${t.action}｜强度${t.strength}，${t.aSource === 'ths' ? '同花顺映射指数' : t.aSource === 'mixed' ? 'A股映射（混合）' : 'A股映射'}${t.aPct != null ? ' ' + pct(t.aPct) : '未开盘'}${t.fromOpenPct != null ? '，自开盘 ' + pct(t.fromOpenPct) : ''}）— 触发：${t.trigger.join('、')}。执行条件：${t.condition}。`)); } else L.push('- **机会**：当前没有达到A级确认的机会；B级仅观察、不进入操作清单，不为交易而交易。');
  if (pb.watch?.length) { L.push('- **仅观察（B级，不进入操作清单）**：' + pb.watch.map((t) => `${t.name}（${t.action}${t.fromOpenPct != null ? '，自开盘 ' + pct(t.fromOpenPct) : ''}）`).join('；') + '。'); }
  L.push('- **回避/风险**：');
  pb.dont.slice(0, 6).forEach((t) => L.push(`  - ${t.name}：${t.action}${t.reason ? `（${t.reason}）` : ''}${t.boards?.length ? `；映射：${t.boards.join('、')}` : ''}`));
  L.push(`- **止损/风控**：${pb.stopLoss}`);
  L.push(`- **失效条件**：${pb.invalidation}`);
  if (pb.calendarNotes?.length) L.push(`- **月份日历提示**：${pb.calendarNotes.map((x) => x.hint).join('；')}（仅为季节性提示，不代表当日必然发生）。`);
  L.push('');
  L.push('## 五、数据质量与声明');
  const hasThs = a.cnSentiment?.indices?.some((i) => i.source === 'ths') || a.themes?.some((t) => t.aSource === 'ths' || t.aSource === 'mixed' || (t.boards || []).some((b) => b.source === 'ths'));
  L.push(`- 采集时间 ${tick.time}；行情源：东方财富（指数/板块）、新浪（美股盘前盘后/外盘期货）、腾讯（日韩台港个股）${hasThs ? '、同花顺金融数据 API（A股指数/主题映射备用源；无主力资金与成分广度）' : ''}。行情时间以各品种字段为准；部分市场非交易时段显示最近成交/午休价，已按时间与状态标注。`);
  L.push(`- 缺失/失败：${a.dataIssues?.length ? a.dataIssues.join('；') : '无'}。`);
  if (a.dataNotes?.length) L.push(`- 数据说明：${a.dataNotes.join('；')}。`);
  L.push(`- ${pb.disclaimer}`);
  return L.join('\n');
}
function extPctText(q) { if (q.ext && q.ext.pctVsClose != null) return `盘前/盘后 ${pct(q.ext.pctVsClose)}`; return q.state || '—'; }
function groupName(g) { return { us_futures: '美股期货', us: '美股常规', jp: '日本', kr: '韩国', tw: '台湾', hk: '港股', eu: '欧洲', ap: '亚太其他', risk: '风险', fx: '汇率' }[g] || g; }
function sessionLabel(s) { if (!s) return '未知'; if (s.holiday) return `休市·${s.holiday}`; if (s.weekend) return '周末休市'; if (!s.tradingDay) return '休市'; if (s.isTrading) return 'A股交易中'; if (s.pre) return '集合竞价'; if (s.post) return '已收盘·盘后复盘'; if (s.preOpen) return '盘前准备'; return '非交易时段'; }
function fmtMoney(v) { const a = Math.abs(v); if (a >= 1e8) return `${(v / 1e8).toFixed(2)}亿`; if (a >= 1e4) return `${(v / 1e4).toFixed(0)}万`; return `${v}`; }
function fmtPct(v) { return v == null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`; }
function vsSymbol(v) { return v > 0 ? '▲' : v < 0 ? '▼' : '■'; }

export function renderMorning(m) {
  const L = []; const d = m; const mv = d.marketView; const tv = d.themeView; const news = d.news || []; const sum = d.tagSummary || [];
  L.push(`# 每日早间全球市场与A股主题早报｜${d.date}（${d.weekdayZh}）`);
  L.push('');
  L.push(`**一句话结论：${d.headline}**`);
  L.push('');
  L.push(`> 生成时间 ${d.hhmm}（北京时间）｜新闻统计窗口：${d.window.label}｜抓取 ${d.newsStats.rawCount} 条，去重后 ${d.newsStats.uniqueCount} 条，主题相关 ${newsCount(d)} 条｜来源：${d.newsStats.sourcesOk.join('、') || '无可用源'}${d.newsStats.sourcesFail.length ? `；失败：${d.newsStats.sourcesFail.join('、')}` : ''}`);
  L.push('');
  L.push('## 一、隔夜外围收盘/最新');
  L.push('| 品种 | 最新 | 涨跌 | 备注 |'); L.push('|---|---:|---:|---|');
  for (const g of ['us', 'eu', 'us_futures', 'jp', 'kr', 'tw', 'hk', 'risk', 'fx']) for (const q of mv.groups[g] || []) {
    let note = q.state || ''; if (g === 'us' && q.ext && q.ext.pctVsClose != null) note = `常规收盘；盘前/盘后 ${pct(q.ext.pctVsClose)}`;
    L.push(`| ${q.name}（${groupName(g)}） | ${num(q.price)} | ${vsSymbol(q.pct)} ${pct(q.pct)} | ${note} |`);
  }
  for (const c of mv.commodities) L.push(`| ${c.name} | ${num(c.price)} ${c.unit || ''} | ${pct(c.pct)} | 外盘期货/夜盘 |`);
  L.push('');
  const usExt = mv.stocks.filter((s) => s.market === 'US' && !s.missing && s.ext && s.timeText).sort((a, b) => Math.abs(b.ext.pctVsClose ?? 0) - Math.abs(a.ext.pctVsClose ?? 0)).slice(0, 10);
  if (usExt.length) { L.push('**美股重点个股盘前/盘后表现**：' + usExt.map((s) => `${s.name}(${s.symbol}) 阶段${pct(s.ext.pctVsClose)}／常规${pct(s.closePct ?? s.pct)}`).join('；') + '。'); L.push(''); }
  const asia = mv.stocks.filter((s) => !['US'].includes(s.market) && !s.missing && s.pct != null).sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct)).slice(0, 12);
  if (asia.length) { L.push('**亚洲重点个股最新（部分为上一交易日收盘或午休快照）**：' + asia.map((s) => `${s.name}(${s.symbol}) ${pct(s.pct)}`).join('；') + '。'); L.push(''); }

  L.push('## 二、窗口内要闻（按主题归类）');
  if (!news.length) L.push('> 窗口内未抓取到可解析的主题相关新闻；请检查网络或数据源状态，不要将“无新闻”当作“无事件”。');
  else {
    for (const tag of sum.slice(0, 8)) {
      const items = news.filter((n) => n.themeIds.includes(tag.themeId) && n.polarity !== 0).slice(0, 4);
      const neutral = news.filter((n) => n.themeIds.includes(tag.themeId) && n.polarity === 0).slice(0, 2);
      L.push(`### ${tag.name}（偏多 ${tag.bullish} · 偏空/风险 ${tag.bearish} · 中性 ${tag.neutral}）`);
      for (const n of [...items, ...neutral].slice(0, 4)) L.push(`- [${n.impact}] ${n.title}（${n.source} ${shTime(n.publishedAt)}）`);
      L.push('');
    }
  }
  L.push('> 新闻偏向由关键词规则在标题上自动标注（偏多/偏空/分歧/待确认），规则化分类会有漏判与误判；请点开原文核实，不等于股价必然涨跌。');
  L.push('');
  L.push('## 三、受益与预期板块（新闻 + 隔夜行情交叉验证）');
  L.push('| 优先级 | 主题 | 新闻偏向 | 隔夜海外驱动 | A股候选板块（来自主题映射） | 预判 | 关键前提/风险 |');
  L.push('|:---:|---|---:|---|---|---|---|');
  const merged = [...tv.themes].sort((a, b) => (b.strength + newsBoost(b, news)) - (a.strength + newsBoost(a, news)));
  merged.slice(0, 10).forEach((t, i) => {
    const tag = sum.find((s) => s.themeId === t.id);
    const newsBias = tag ? `多${tag.bullish}/空${tag.bearish}/待确认${tag.neutral}` : '窗口内未直接命中';
    const biasZh = t.direction === 'bullish' ? '偏多' : t.direction === 'bearish' ? '偏空' : '中性';
    L.push(`| ${i + 1} | ${t.name} | ${newsBias} | ${pct(t.driverAvg)}（${biasZh}·强度${t.strength}） | ${t.boards.map((b) => b.name).join('、') || t.id} | ${t.premarketView === '偏多' ? '预期偏多' : t.premarketView === '偏空' ? '预期偏空' : '中性·待确认'} | ${t.counter} |`);
  });
  L.push('');
  const bear = merged.filter((t) => t.direction === 'bearish').slice(0, 4);
  if (bear.length) L.push('**预期承压/回避主题**：' + bear.map((t) => `${t.name}（${t.drivers.slice(0, 2).map((d) => `${d.name} ${d.pctText}`).join('、')}）→ ${t.boards.slice(0, 3).map((b) => b.name).join('/')}`).join('；') + '。');
  L.push('');
  L.push('## 四、开盘观察清单与条件式计划');
  const plan = d.preMarketPlan || [];
  if (!plan.length) L.push('- 隔夜没有形成清晰主线；开盘先看A股自身量价与涨跌家数，不预设方向。');
  const planText = (t, i) => `${i + 1}. **${t.name}**（候选/预先观察，隔夜强度 ${t.strength}）：隔夜外盘只解释开盘，不能直接作为今日买入依据。开盘后依次核对 A股映射板块（${t.boards.slice(0, 3).join('、')}）的缺口、自开盘涨跌、资金与广度；若高开/冲高 ≥ ${d.cfg.thresholds.aBoardChase}% 则不追，若高开后跌破开盘价/30分钟低点按“高开兑现”处理并放弃；只有开盘后承接确认且不过热，才进入盘中 A 级观察。`;
  plan.forEach((t, i) => L.push(planText(t, i)));
  L.push(`- **总体纪律**：早报只能给出“预期”，不能在开盘前确认资金是否认可；09:30 后以每 5 分钟监控的 A股实时板块/资金验证为准。${d.preMarketPlan?.length ? '' : ''}`);
  L.push(`- **风险声明**：${'仅为信息研究，不构成投资建议；规则化判断可能误判，数据源可能延迟或缺失。'}`);
  if (d.cfg.calendarNotes.filter((x) => x.month === d.month).length) L.push(`- **本月日历提示**：${d.cfg.calendarNotes.filter((x) => x.month === d.month).map((x) => x.hint).join('；')}（仅为季节性提示，不代表当日必然发生）。`);
  return L.join('\n');
}
function newsBoost(t, news) { let b = 0; for (const n of news) if (n.themeIds.includes(t.id)) b += n.polarity * 0.9; return b; }
function newsCount(d) { return d.news?.length || 0; }
