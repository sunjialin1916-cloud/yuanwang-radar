/* 远望看板前端：原生 JS，无构建步骤。SSE 实时刷新 + 首次 REST 拉取。
   所有远端文本一律 escapeHtml 后再渲染，防止新闻/名称里的标记注入。 */
'use strict';
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (v, d = 2) => v == null || Number.isNaN(+v) ? '—' : `${+v > 0 ? '+' : ''}${(+v).toFixed(d)}%`;
const num = (v, d = 2) => v == null || Number.isNaN(+v) ? '—' : (+v).toFixed(d);
const pctCls = (v) => v == null ? 'flat' : +v > 0 ? 'up' : +v < 0 ? 'down' : 'flat';
const arrow = (v) => v == null ? '' : +v > 0 ? '▲' : +v < 0 ? '▼' : '■';
const fmtAge = (sec) => sec == null ? '—' : sec < 60 ? `${Math.round(sec)}秒前` : sec < 3600 ? `${Math.floor(sec / 60)}分钟前` : sec < 86400 ? `${Math.floor(sec / 3600)}小时前` : `${Math.floor(sec / 86400)}天前`;
const state = { summary: null, tick: null, subStock: 'US', tab: 'board', alerts: [], reports: [], currentReport: '', morning: null, guides: null, linkMetric: 'overnight', linkage: {} };
const GROUP_ZH = { us_futures: '美股期货（盘前情绪先行）', us: '美股常规指数（最近收盘/盘中）', jp: '日本', kr: '韩国', tw: '台湾', hk: '港股指数', eu: '欧洲', ap: '亚太其他', fx: '汇率', risk: '风险指标' };
const GROUP_ORDER = ['us_futures', 'us', 'jp', 'kr', 'tw', 'hk', 'eu', 'ap', 'fx', 'risk'];

function fmtAgeLocal(p) { return p || '—'; }
function sessionLabel(s) {
  if (!s) return '未知'; if (s.holiday) return `休市 · ${s.holiday}`; if (s.weekend) return '周末休市'; if (!s.tradingDay) return '休市'; if (s.isTrading) return `A股交易中 · ${s.date}`; if (s.pre) return '集合竞价 09:15-09:30'; if (s.post) return '已收盘 · 盘后复盘'; if (s.preOpen) return '盘前准备'; return `非交易时段 · ${s.date}`;
}
function setConn(kind, text) { const el = $('#connPill .dot'); el.className = 'dot ' + (kind || ''); $('#connText').textContent = text; }

// ---------- 轻量 Markdown 渲染（适配报告结构，不引入外部库） ----------
function mdToHtml(md) {
  const lines = String(md || '').replace(/\r/g, '').split('\n'); const out = []; let i = 0;
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) { const code = []; i++; while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]); i++; out.push(`<pre>${esc(code.join('\n'))}</pre>`); continue; }
    if (/^\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const head = line.split('|').slice(1, -1).map((c) => `<th>${inline(c.trim())}</th>`).join(''); i += 2; const rows = [];
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i])) { rows.push('<tr>' + lines[i].split('|').slice(1, -1).map((c) => `<td>${inline(c.trim())}</td>`).join('') + '</tr>'); i++; }
      out.push(`<div class="mdtable"><table><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`); continue;
    }
    let m = line.match(/^(#{1,4})\s+(.*)$/); if (m) { out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); i++; continue; }
    if (/^>\s?/.test(line)) { out.push(`<blockquote>${inline(line.replace(/^>\s?/, ''))}</blockquote>`); i++; continue; }
    if (/^\s*[-*]\s+/.test(line)) { const items = []; while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) items.push(`<li>${inline(lines[i++].replace(/^\s*[-*]\s+/, ''))}</li>`); out.push(`<ul>${items.join('')}</ul>`); continue; }
    if (/^\s*\d+[.)]\s+/.test(line)) { const items = []; while (i < lines.length && (/^\s*\d+[.)]\s+/.test(lines[i]) || /^\s{2,}\S/.test(lines[i]))) { if (/^\s*\d+[.)]\s+/.test(lines[i])) items.push(`<li>${inline(lines[i++].replace(/^\s*\d+[.)]\s+/, ''))}</li>`); else { items[items.length - 1] = items[items.length - 1].replace(/<\/li>$/, ' ' + inline(lines[i++].trim()) + '</li>'); } } out.push(`<ol>${items.join('')}</ol>`); continue; }
    if (!line.trim()) { i++; continue; }
    const para = [line]; i++; while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|\||>\s?|\s*[-*]\s+|\s*\d+[.)]\s+|```)/.test(lines[i])) para.push(lines[i++]);
    out.push(`<p>${inline(para.join(' '))}</p>`);
  }
  return out.join('\n');
}

// ---------- 渲染 ----------
function renderSummary(s) {
  state.summary = s;
  const sess = s.session; const t = s.status;
  $('#sessionPill').textContent = sessionLabel(sess);
  const age = t.lastPollAt ? Math.round((Date.now() - t.lastPollAt) / 1000) : null;
  $('#updatedAt').textContent = t.lastPollAt ? `行情采集 ${fmtAge(age)}` : '尚未采集';
  $('#btnPause').textContent = s.status.paused ? '恢复监控' : '暂停监控';
  const holiday = $('#holidayBanner');
  if (sess.holiday || sess.weekend || !sess.tradingDay || sess.calendarKnown === false) {
    holiday.classList.remove('hidden');
    holiday.textContent = `${sess.holiday ? '今日A股法定休市：' + sess.holiday + '。' : sess.weekend ? '周末休市，行情为最近成交。' : ''}${sess.calendarKnown === false ? ' ' + (sess.calendarNote || '法定节假日日历未加载，交易时段仅按工作日判断，请以交易所公告为准。') : ''}`;
  } else holiday.classList.add('hidden');

  // 错误条
  const issues = [];
  for (const [k, v] of Object.entries(s.fetchErrors || {})) issues.push(`${k}：${v}`);
  if (t.lastPollError) issues.unshift(`最近一次采集失败（${new Date(t.lastPollAt || Date.now()).toLocaleTimeString('zh-CN')}）：${t.lastPollError}`);
  if (issues.length) { $('#errBar').textContent = '数据源部分不可用（其余模块照常运行）：' + issues.slice(0, 8).join('；'); $('#errBar').classList.remove('hidden'); } else $('#errBar').classList.add('hidden');

  const m = s.market;
  if (m) {
    renderIndices(m); renderCommodities(m); renderStocks(m); renderHero(s);
  }
}

function renderHero(s) {
  const m = s.market; const tick = state.tick;
  if (tick?.analysis?.playbook) {
    const pb = tick.analysis.playbook; const st = $('#stance'); st.textContent = pb.stance; st.className = 'stance ' + (/进攻|偏多/.test(pb.stance) ? 'bull' : /防守|偏空/.test(pb.stance) ? 'bear' : 'neu');
    $('#stanceMeta').textContent = `${tick.analysis.cnSentiment ? '全市场情绪 ' + tick.analysis.cnSentiment.score + '/100 · ' + tick.analysis.cnSentiment.state + ' · ' : ''}最近分析 ${tick.date} ${tick.hhmm} · 仓位倾向：${pb.positionSuggestion?.maxPos || '—'}`;
  } else { $('#stance').textContent = '等待盘中分析…'; $('#stanceMeta').textContent = s.status.lastTickAt ? '已有历史分析，可切换报告查看' : 'A股交易时段每 5 分钟自动分析；也可点右上角「立即刷新」手动生成'; }
  const cs = s.session;
  const us = (m.groups.us || []).map((q) => `<span class="${pctCls(q.pct)}">${esc(q.name)} ${pct(q.pct)}</span>`).join(' &nbsp;·&nbsp; ');
  const fut = (m.groups.us_futures || []).map((q) => `<span class="${pctCls(q.pct)}">${esc(q.name)} ${pct(q.pct)}</span>`).join(' &nbsp;·&nbsp; ');
  const asia = ['hk', 'jp', 'kr'].flatMap((g) => (m.groups[g] || []).slice(0, g === 'hk' ? 2 : 1)).map((q) => `<span class="${pctCls(q.pct)}">${esc(q.name)} ${pct(q.pct)}</span>`).join(' &nbsp;·&nbsp; ');
  $('#heroIndices').innerHTML = `<div><span class="muted">美股（最近常规）</span><span>${us || '—'}</span></div><div><span class="muted">美股期货</span><span>${fut || '—'}</span></div><div><span class="muted">亚太/港股</span><span>${asia || '—'}</span></div>`;
}

function renderIndices(m) {
  const parts = [];
  for (const g of GROUP_ORDER) {
    const rows = (m.groups[g] || []).map((q) => {
      let phase = q.state || '—';
      if (g === 'us' && q.ext && q.ext.pctVsClose != null) phase += ` ｜ 盘前/盘后 ${pct(q.ext.pctVsClose)} @ ${esc(q.ext.timeText || '')}`;
      return `<tr><td>${esc(q.name)}</td><td class="num">${num(q.price)}</td><td class="num ${pctCls(q.pct)}">${arrow(q.pct)} ${pct(q.pct)}</td><td><span class="badge">${esc(phase)}</span></td></tr>`;
    }).join('');
    if (rows) parts.push(`<div class="grp-title">${esc(GROUP_ZH[g] || g)}</div><table class="tbl-mini"><thead><tr><th>品种</th><th style="text-align:right">最新</th><th style="text-align:right">涨跌幅</th><th>状态</th></tr></thead><tbody>${rows}</tbody></table>`);
  }
  $('#idxTables').innerHTML = parts.join('') || '<div class="empty">指数数据暂缺</div>';
}
function renderCommodities(m) {
  $('#commodities').innerHTML = (m.commodities || []).map((q) => `<div class="kv"><div class="n">${esc(q.name)}<span class="hint"> ${esc(q.unit || '')}</span></div><div class="p"><span class="v">${num(q.price)}</span><span class="${pctCls(q.pct)} num">${arrow(q.pct)} ${pct(q.pct)}</span></div><div class="hint">${esc(q.timeText || '')} ${esc(q.dateText || '')}</div></div>`).join('') || '<div class="empty">商品数据暂缺</div>';
}
function renderStocks(m) {
  const set = state.tick?.analysis?.a50Etf || state.a50Etf || [];
  $('#a50etf').innerHTML = set.map((q) => `<div class="kv"><div class="n">${esc(q.name)}</div><div class="p"><span class="v">${num(q.price, 3)}</span><span class="${pctCls(q.pct)} num">${pct(q.pct)}</span></div></div>`).join('') || '<div class="empty">—</div>';
  // 子标签：如果当前子集无数据，仍显示提示
  const sub = state.subStock; let rows = [];
  if (sub === 'US') rows = (m.stocks || []).filter((q) => q.market === 'US').map((q) => {
    const hasExt = q.ext && q.ext.pctVsClose != null;
    return `<tr><td>${esc(q.symbol)}</td><td>${esc(q.name)}</td><td class="num">${num(q.price)}<div class="hint ${pctCls(q.pct)}">${pct(q.pct)}</div></td><td class="num ${pctCls(hasExt ? q.ext.pctVsClose : null)}">${hasExt ? `${arrow(q.ext.pctVsClose)} ${pct(q.ext.pctVsClose)}<div class="hint">${esc(q.ext.timeText || '')}</div>` : '<span class="hint">无（新浪未给盘前/盘后）</span>'}</td><td class="num">${hasExt ? num(q.ext.price) : '—'}</td><td>${esc(q.themes?.slice(0, 3).join(' / ') || '')}</td></tr>`;
  });
  else rows = (m.stocks || []).filter((q) => q.market === sub && !q.missing).map((q) => `<tr><td>${esc(q.symbol)}</td><td>${esc(q.name)}</td><td class="num ${pctCls(q.pct)}">${pct(q.pct)}</td><td class="num">${num(q.price)}</td><td>${esc(q.timeText || '')}</td><td>${esc(q.themes?.slice(0, 3).join(' / ') || '')}</td></tr>`);
  if (sub === 'US') $('#stockTable').innerHTML = `<table class="tbl-mini"><thead><tr><th>代码</th><th>名称</th><th style="text-align:right">常规收盘/最新</th><th style="text-align:right">盘前/盘后阶段涨幅</th><th style="text-align:right">阶段价</th><th>映射主题</th></tr></thead><tbody>${rows.join('')}</tbody></table>${rows.length ? '' : '<div class="empty">暂无美股重点个股数据</div>'}`;
  else $('#stockTable').innerHTML = `<table class="tbl-mini"><thead><tr><th>代码</th><th>名称</th><th style="text-align:right">涨跌幅</th><th style="text-align:right">最新/收盘</th><th>行情时间</th><th>映射主题</th></tr></thead><tbody>${rows.join('')}</tbody></table>${rows.length ? '' : '<div class="empty">该市场暂无重点个股数据（休市时显示上一交易日收盘，仍应有值）</div>'}`;
}

function renderTick(tick) {
  if (!tick) return; state.tick = tick; const a = tick.analysis;
  const td = (v) => `<span class="${pctCls(v)}">${pct(v)}</span>`;
  const gradeBadge = (t) => `<span class="g ${esc(t.grade)}${t.aState === 'live' ? '' : ' unverified'}" title="${t.aState === 'live' ? '已经A股实时验证（' + (t.aSource === 'ths' ? '同花顺金融数据 API 映射指数' : '东方财富板块') + '）' : '尚未A股实时验证，仅作预判'}">${esc(t.grade)}${t.aState === 'live' ? '' : '·待验证'}</span>`;
  // 主题表
  const themes = a.themes || [];
  $('#cntThemes').textContent = themes.filter((t) => t.grade === 'A' && t.aState === 'live').length;
  $('#themeTable').innerHTML = `<table class="tbl-mini"><thead><tr><th>主题</th><th style="text-align:right">A股映射实时 / 开盘验证</th><th style="text-align:right">驱动涨幅（映射均值）</th><th>强度（非概率）</th><th>级别</th><th>动作</th><th>触发要点</th></tr></thead><tbody>${themes.map((t) => `<tr><td><b>${esc(t.name)}</b>${t.scoreDelta != null ? ` <span class="hint">较上次 ${t.scoreDelta > 0 ? '+' : ''}${t.scoreDelta}</span>` : ''}</td><td class="num">${t.aPct != null ? td(t.aPct) + (t.aSource === 'ths' ? ' <span class="hint">同花顺指数</span>' : '') + (t.gapPct != null ? `<div class="hint">缺口 ${pct(t.gapPct)} · 自开盘 ${pct(t.fromOpenPct)}</div>` : '<div class="hint">缺开盘验证数据</div>') : '<span class="hint">未开盘/无数据</span>'}</td><td class="num ${pctCls(t.driverAvg)}">${pct(t.driverAvg)}</td><td><span class="strength"><span class="bar ${t.direction === 'bearish' ? 'bearish' : ''}"><i style="width:${Math.max(0, Math.min(100, t.strength))}%"></i></span>${num(t.strength, 1)}</span></td><td>${gradeBadge(t)}</td><td><b>${esc(t.action)}</b>${t.reactionTag ? ` <span class="hint">· ${esc(t.reactionTag)}</span>` : ''}</td><td>${t.drivers.slice(0, 3).map((d) => `${esc(d.name)} <span class="${pctCls(d.closePct ?? d.pct)}">${pct(d.closePct ?? d.pct)}</span>${d.closePct != null && d.closePct !== d.pct ? ` <span class="hint">(盘前/盘后 ${d.pctText})</span>` : ''}`).join('、')}</td></tr>`).join('')}</tbody></table>`;
  $('#themeCards').innerHTML = themes.slice(0, 18).map((t) => `<div class="tc"><h4><span>${esc(t.name)}</span><span>${gradeBadge(t)} <b>${esc(t.action)}</b></span></h4><div class="row">驱动：${t.drivers.map((d) => `${esc(d.name)} <span class="${pctCls(d.pct)}">${pct(d.pct)}</span>${d.delta != null ? `<span class="hint"> (${d.delta > 0 ? '+' : ''}${d.delta}pp)</span>` : ''}${d.closePct != null && d.closePct !== d.pct ? `<span class="hint">[常规收 ${d.closeText}${d.givebackText ? '，回吐 ' + d.givebackText : ''}${d.overnightText ? '，隔夜累计 ' + d.overnightText : ''}]</span>` : ''}`).join('；')}</div>${t.aState === 'live' && t.boards.length ? `<div class="row">A股映射${t.aSource === 'ths' ? '（同花顺指数）' : ''}：${t.boards.map((b) => `<span class="${pctCls(b.pct)}">${esc(b.name)} ${pct(b.pct)}</span>${b.mainNet != null ? `<span class="hint">(主力 ${(b.mainNet / 1e8).toFixed(2)}亿)</span>` : ''}`).join('；')}</div>` : '<div class="row">A股映射：未开盘或无实时数据，当前仅外盘预期。</div>'}${t.aState === 'live' && t.gapPct != null ? `<div class="row">开盘验证：缺口 ${pct(t.gapPct)} → 自开盘 ${pct(t.fromOpenPct)}${t.reactionTag ? `（${esc(t.reactionTag)}）` : ''}${t.breadthRatio != null ? ` ｜ 上涨占比 ${(t.breadthRatio * 100).toFixed(1)}%` : ''}</div>` : ''}<div class="row">逻辑：${esc(t.logic)}</div><div class="row">反方/风险：${esc(t.counter)}</div>${t.risks.length ? `<div class="row" style="color:#e0b16f">注意：${t.risks.map(esc).join('；')}</div>` : ''}</div>`).join('');

  // 操作判断
  const pb = a.playbook; const cs = a.cnSentiment;
  $('#cntPlay').textContent = (pb.do || []).length;
  const doHtml = (pb.do || []).length ? pb.do.map((t, i) => `<li><b>${esc(t.name)}</b> <span class="badge">${esc(t.grade)}级</span> <b>${esc(t.action)}</b> <span class="hint">强度 ${num(t.strength, 1)} ｜ A股映射 ${t.aPct != null ? pct(t.aPct) : '未开盘'}${t.fromOpenPct != null ? ` ｜ 自开盘 ${pct(t.fromOpenPct)}` : ''}</span><div class="cond">触发：${t.trigger.map(esc).join('、')} ｜ 映射：${esc(t.boards.join(' / ') || '—')}</div><div class="cond">执行条件：${esc(t.condition)}</div></li>`).join('') : '<li>暂无达到 A 级确认的机会；B 级仅观察，不为交易而交易。</li>';
  const watchHtml = (pb.watch || []).length ? `<div class="cond" style="margin-top:10px"><b>仅观察（B级，不进入操作清单）：</b>${pb.watch.map((t) => `${esc(t.name)}（${esc(t.action)}${t.fromOpenPct != null ? `｜自开盘 ${pct(t.fromOpenPct)}` : ''}）`).join('；')}</div>` : '';
  const dontHtml = (pb.dont || []).map((t) => `<li><b>${esc(t.name)}</b>：${esc(t.action)}${t.reason ? `（${esc(t.reason)}）` : ''}${t.boards?.length ? `<span class="hint"> → ${esc(t.boards.join(' / '))}</span>` : ''}</li>`).join('');
  let idxHtml = '';
  if (cs) {
    const srcHint = cs.indices.some((x) => x.source === 'ths') ? ' ｜ 指数行情：同花顺金融数据 API 备用源' : '';
    const breadthHint = cs.ratio != null
      ? `成分涨跌家数合计 ${cs.totalUp} / ${cs.totalDown}（${cs.breadthCount ?? '—'}/${cs.totalCount ?? cs.indices.length} 个指数口径），上涨占比 ${(cs.ratio * 100).toFixed(1)}%`
      : '同花顺备用源未提供成分涨跌家数，上涨占比不参与情绪评分';
    idxHtml = `<div class="card"><h3>A股指数与广度 <span class="hint">${esc(breadthHint)}${srcHint}</span></h3><div class="idx-chips">${cs.indices.map((x) => `<div class="kv"><div class="n">${esc(x.name)}</div><div class="p"><span class="v">${num(x.price)}</span><span class="num ${pctCls(x.pct)}">${arrow(x.pct)} ${pct(x.pct)}</span></div></div>`).join('')}</div></div>`;
  }
  const alertsHtml = (a.alerts || []).length ? `<div class="card"><h3>本周期切线异动</h3>${a.alerts.map((al) => `<div class="alert"><span class="tb">${esc(tick.hhmm)}</span><span class="sev-1">${esc(al.alertText)}</span></div>`).join('')}</div>` : '';
  $('#playbook').innerHTML = `
    <div class="card"><div class="stance-b">${esc(pb.stance)}</div><div class="meta">${esc(tick.date)} ${esc(tick.hhmm)} ｜ ${esc(sessionLabel(tick.session))} ｜ 全市场情绪 ${cs ? cs.score + '/100（' + esc(cs.state) + '）' : '未取到'} ｜ 本次变化 ${tick.changed?.length || 0} 项${tick.notify ? ' · 触发推送' : ''}</div></div>
    <div class="grid two">
      <div class="pb"><div class="opp"><h3>可研究的机会（A级，条件式，不追高）</h3><ol>${doHtml}</ol>${watchHtml}</div></div>
      <div class="pb"><div class="risk"><h3>回避 / 风控 / 失效条件</h3><ul>${dontHtml}</ul><div class="cond"><b>止损参考：</b>${esc(pb.stopLoss)}</div><div class="cond"><b>失效条件：</b>${esc(pb.invalidation)}</div><div class="cond"><b>仓位倾向：</b>${esc(pb.positionSuggestion.maxPos)}；${esc(pb.positionSuggestion.singleMax)}</div></div></div>
    </div>
    ${alertsHtml}
    ${idxHtml}
    <div class="card" style="margin-top:12px"><div class="note">${esc(pb.disclaimer)} ｜ 行情采集 ${esc(tick.time)}，数据问题：${a.dataIssues?.length ? esc(a.dataIssues.join('；')) : '无'}${a.dataNotes?.length ? ` ｜ 数据说明：${esc(a.dataNotes.join('；'))}` : ''}</div></div>`;
  // 顶部 hero 若已有新 tick 更新
  renderHero(state.summary);
}

function renderAlerts(list) {
  state.alerts = list || [];
  $('#cntAlerts').textContent = state.alerts.length;
  const ev = state.alerts || [];
  if (!ev.length) { $('#alertsList').innerHTML = '<div class="empty">24小时内暂无级别/方向/价格跳变告警。外围急变时会在这里出现。</div>'; return; }
  $('#alertsList').innerHTML = ev.slice(0, 120).map((a) => `<div class="alert"><span class="t">${esc(new Date(a.at).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }))}</span><span>${esc(a.alertText || JSON.stringify(a))}</span></div>`).join('');
}

async function loadReports() {
  const r = await fetch('/api/reports'); const list = await r.json(); state.reports = (list || []).map((x) => x.name).filter((n) => !/^morning-latest$/.test(n));
  const groups = { m: [], t: [] };
  for (const n of state.reports) (n.startsWith('morning') ? groups.m : groups.t).push(n);
  const btn = (n) => `<button data-name="${esc(n)}" class="${state.currentReport === n ? 'active' : ''}">${esc(n.replace(/\.md$/, '').replace('morning-', '早报 ').replace('tick-', '盘中 '))}</button>`;
  $('#reportList').innerHTML = `${state.morning ? `<div class="sec">最新早报（卡片视图）</div><button data-name="__morning__" class="${state.currentReport === '__morning__' ? 'active' : ''}">早间汇总 ${esc(state.morning.date)} ${esc(state.morning.hhmm)}</button>` : ''}<div class="sec">盘中分析（每日覆盖更新为当日最新）</div>${groups.t.map(btn).join('') || '<div class="empty">暂无</div>'}<div class="sec">早报历史</div>${groups.m.map(btn).join('') || '<div class="empty">暂无</div>'}`;
  $('#reportList').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => showReport(b.dataset.name)));
}
async function showReport(name) {
  state.currentReport = name;
  $('#reportList').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.name === name));
  if (name === '__morning__') { $('#reportTitle').textContent = `早间汇总 ${state.morning?.date || ''} ${state.morning?.hhmm || ''}`; $('#reportBody').innerHTML = mdToHtml(state.morning?.markdown || ''); return; }
  const r = await fetch('/api/report?name=' + encodeURIComponent(name)); const text = r.ok ? await r.text() : '报告不存在';
  $('#reportTitle').textContent = name.replace(/\.md$/, '').replace('morning-', '早间汇总 ').replace('tick-', '盘中分析 '); if (name.startsWith('morning')) state.morningMarkdown = text; $('#reportBody').innerHTML = mdToHtml(text);
}

// 联动稳定性：三口径（隔夜/日内/同日）各拉一次并缓存，切换口径只重绘不重拉。
const LINK_METRIC_ZH = { overnight: '隔夜传导', intraday: '日内兑现', daily: '同日共振' };
const LINK_STATE_ZH = { stable: '稳定达标', 'observe-only': '仅单窗口达标', insufficient: '样本不足', 'not-linked': '未达标', 'unstable-flip': '反向不稳定' };
function linkBestPair(t) {
  const ps = (t.pairs || []).filter((p) => p.stablePass);
  const pool = ps.length ? ps : (t.pairs || []);
  return pool.slice().sort((a, b) => Math.abs(b.windows['60']?.corr || 0) - Math.abs(a.windows['60']?.corr || 0))[0] || null;
}
function renderLinkage(data) {
  const box = $('#linkTable');
  if (!data || data.error) { box.innerHTML = '<div class="empty">联动数据不可用：' + esc(data?.error || '未知错误') + '</div>'; return; }
  const themes = data.themes || [];
  if (!themes.length) { box.innerHTML = '<div class="empty">暂无联动观测（收盘 15:30 后自动计算，或点「立即刷新」后查看）</div>'; $('#linkMeta').textContent = '—'; return; }
  const nameOf = new Map((state.summary?.themes || []).map((t) => [t.id, t.name]));
  const rows = themes.map((t) => {
    const bp = linkBestPair(t);
    const w20 = bp?.windows?.['20'] || {}; const w60 = bp?.windows?.['60'] || {};
    const st = LINK_STATE_ZH[t.state || bp?.state] || (t.stablePass ? '稳定达标' : '未达标');
    const cls = t.stablePass ? 'A' : (String(t.state || bp?.state).includes('insufficient') ? 'C' : 'B');
    const note = bp?.note ? '（代理）' : '';
    return '<tr><td><b>' + esc(nameOf.get(t.themeId) || t.themeId) + '</b><div class="muted small">' + esc(t.themeId) + '</div></td>' +
      '<td>' + (t.stablePass ? '稳定 ' + esc(t.stableCount ?? '') + ' 对' : '—') + '</td>' +
      '<td>' + (bp ? esc(bp.aCode) + '~' + esc(bp.peerCode) + note : '—') + '</td>' +
      '<td class="' + pctCls(w20.corr) + '">' + (Number.isFinite(w20.corr) ? num(w20.corr, 3) : '—') + '<div class="muted small">n=' + (w20.n ?? '—') + (Number.isFinite(w20.p) ? ' p=' + (w20.p < 0.001 ? '<0.001' : num(w20.p, 3)) : '') + '</div></td>' +
      '<td class="' + pctCls(w60.corr) + '">' + (Number.isFinite(w60.corr) ? num(w60.corr, 3) : '—') + '<div class="muted small">n=' + (w60.n ?? '—') + (Number.isFinite(w60.p) ? ' p=' + (w60.p < 0.001 ? '<0.001' : num(w60.p, 3)) : '') + '</div></td>' +
      '<td><b class="g ' + cls + '">' + esc(st) + '</b></td>' +
      '<td class="muted small">' + esc(w60.reason || w20.reason || '—') + '</td></tr>';
  }).join('');
  box.innerHTML = '<table class="tbl t-themes"><thead><tr><th>主题</th><th>同向显著对</th><th>代表对（按60日|r|）</th><th>20日 r</th><th>60日 r</th><th>状态</th><th>判定依据</th></tr></thead><tbody>' + rows + '</tbody></table>';
  const stableN = themes.filter((t) => t.stablePass).length;
  $('#linkMeta').textContent = LINK_METRIC_ZH[data.metric] + ' · 交易日 ' + (data.tradeDate || '—') + ' · 稳定 ' + stableN + '/' + themes.length + ' 个主题 · 规则 ' + (data.ruleVersion || '—') + (data.lastRunAt ? ' · 上次计算 ' + new Date(data.lastRunAt).toLocaleString() : '');
}
async function loadLinkage(metric, force) {
  if (!force && state.linkage[metric]) { renderLinkage(state.linkage[metric]); return; }
  $('#linkTable').innerHTML = '<div class="empty">计算/读取中…</div>';
  try { const r = await fetch('/api/linkage?metric=' + encodeURIComponent(metric)); const d = await r.json(); state.linkage[metric] = d; renderLinkage(d); }
  catch { $('#linkTable').innerHTML = '<div class="empty">联动数据拉取失败</div>'; }
}

async function boot() {
  bindUi(); setConn('warn', '连接中…');
  try {
    const s = await (await fetch('/api/state')).json(); renderSummary(s);
    const tr = await fetch('/api/tick/latest'); const raw = await tr.text(); let t = null; try { t = raw && raw !== 'null' ? JSON.parse(raw) : null; } catch { t = null; }
    if (t?.analysis) renderTick(t);
    const ar = await (await fetch('/api/alerts')).json(); renderAlerts(ar);
    try {
      const mr = await fetch('/api/morning/latest'); const m = await mr.json();
      if (m && m.file) { const mdRes = await fetch('/api/report?name=' + encodeURIComponent(m.file.split(/[\\/]/).pop())); const md = mdRes.ok ? await mdRes.text() : ''; state.morning = { date: m.date, hhmm: m.hhmm, headline: m.headline, markdown: md }; } else state.morning = null;
    } catch { state.morning = null; }
    await loadReports();
    if (state.morning) { state.currentReport = '__morning__'; await showReport('__morning__'); }
    if (state.tick?.analysis?.playbook) renderHero(s);
    connectSse();
  } catch (e) { setConn('bad', '连接失败，3 秒后重试'); setTimeout(boot, 3000); }
}

let es = null; let reconnectTimer = null;
function connectSse() {
  if (es) { try { es.close(); } catch { /* ignore */ } } es = new EventSource('/api/stream'); setConn('warn', 'SSE 连接中…');
  es.onopen = () => { setConn('ok', '实时连接中'); };
  es.addEventListener('update', (ev) => { try { renderSummary(JSON.parse(ev.data)); } catch (e) { /* ignore */ } });
  es.addEventListener('tick', (ev) => { try { const d = JSON.parse(ev.data); renderTick(d.tick); loadReports(); } catch (e) { /* ignore */ } });
  es.addEventListener('alerts', () => { fetch('/api/alerts').then((r) => r.json()).then(renderAlerts).catch(() => {}); });
  es.addEventListener('morning', (ev) => { try { const m = JSON.parse(ev.data); state.currentReport = '__morning__'; location.reload(); } catch (e) { /* ignore */ } });
  es.addEventListener('poll_error', () => { setConn('warn', '部分失败/重试中'); });
  es.onerror = () => { setConn('bad', 'SSE 断开，重连中…'); };
}

function bindUi() {
  $('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (!b) return; switchTab(b.dataset.tab); });
  $('#subStockTabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-sub]'); if (!b) return; state.subStock = b.dataset.sub; $('#subStockTabs').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b)); if (state.summary?.market) renderStocks(state.summary.market); });
  $('#btnPause').addEventListener('click', async () => { const paused = !(state.summary?.status?.paused); await fetch('/api/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paused }) }); });
  $('#btnTick').addEventListener('click', async (e) => { e.target.disabled = true; e.target.textContent = '刷新中…'; try { const r = await (await fetch('/api/tick', { method: 'POST' })).json(); if (r.ok) { const t = await (await fetch('/api/tick/latest')).json(); if (t?.analysis) { renderTick(t); loadReports(); } } else { setConn('warn', '本次刷新失败，使用最近快照'); } } finally { e.target.disabled = false; e.target.textContent = '立即刷新'; } });
  $('#btnMorning').addEventListener('click', async (e) => { e.target.disabled = true; e.target.textContent = '生成中（新闻较多，约10-30秒）…'; try { const r = await (await fetch('/api/morning', { method: 'POST' })).json(); if (r.ok) { const md = await (await fetch('/api/report?name=morning-latest.md')).text(); state.morning = { date: r.date, hhmm: r.hhmm, headline: r.headline, markdown: md }; await loadReports(); await showReport('__morning__'); switchTab('reports'); } else alert('早报生成失败：' + (r.error || '未知')); } finally { e.target.disabled = false; e.target.textContent = '生成早报'; } });
  $('#btnLinkRun').addEventListener('click', async (e) => {
    e.stopPropagation();
    e.target.disabled = true; const label = e.target.textContent; e.target.textContent = '计算中…';
    try {
      const r = await (await fetch('/api/linkage/run', { method: 'POST' })).json();
      if (!r?.ok) alert('联动重算失败：' + (r?.error || '未知错误'));
      state.linkage = {};
      await loadLinkage(state.linkMetric, true);
    } catch (err) { alert('联动重算失败：' + (err?.message || err)); }
    finally { e.target.disabled = false; e.target.textContent = label; }
  });
  $('#linkMetricTabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-metric]'); if (!b) return; state.linkMetric = b.dataset.metric; $('#linkMetricTabs').querySelectorAll('button[data-metric]').forEach((x) => x.classList.toggle('active', x === b)); loadLinkage(state.linkMetric); });
  $('#btnCopyReport').addEventListener('click', async () => { const text = state.currentReport === '__morning__' ? state.morning?.markdown : (await (await fetch('/api/report?name=' + encodeURIComponent(state.currentReport))).text()); try { await navigator.clipboard.writeText(text); $('#btnCopyReport').textContent = '已复制'; setTimeout(() => { $('#btnCopyReport').textContent = '复制 Markdown'; }, 1500); } catch { $('#btnCopyReport').textContent = '复制失败，请手动选择'; } });
  setInterval(() => { if (state.summary?.status?.lastPollAt) { const age = Math.round((Date.now() - state.summary.status.lastPollAt) / 1000); $('#updatedAt').textContent = `行情采集 ${fmtAge(age)}`; } }, 5000);
}
function switchTab(tab) {
  state.tab = tab; $('#tabs').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab)); document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('show', p.id === 'panel-' + tab));
  if (tab === 'linkage') loadLinkage(state.linkMetric);
  if (tab === 'alerts') fetch('/api/alerts').then((r) => r.json()).then(renderAlerts).catch(() => {});
  if (tab === 'reports') { loadReports(); if (!state.currentReport && state.morning) showReport('__morning__'); }
}
boot();
