// 时间与日历工具：全部按 Asia/Shanghai 判断；休市判定基于交易日历，不把周末/节假日算成交易日。
export const TZ = 'Asia/Shanghai';
const partsFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, weekday: 'short' });
export function shParts(date = new Date()) {
  const p = Object.fromEntries(partsFmt.formatToParts(date).filter((x) => x.type !== 'literal').map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour}:${p.minute}`, hhmmss: `${p.hour}:${p.minute}:${p.second}`, weekday: p.weekday, seconds: +p.hour * 3600 + +p.minute * 60 + +p.second, minutes: +p.hour * 60 + +p.minute, ms: date.getTime() };
}
export const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
export const fromMin = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
export const WEEKDAY_CN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const WEEKDAY_ZH = { Mon: '周一', Tue: '周二', Wed: '周三', Thu: '周四', Fri: '周五', Sat: '周六', Sun: '周日' };

export function isWeekday(now) { return !['Sat', 'Sun'].includes(shParts(now).weekday); }

// cal: { dates, nameByDate, known, year, tradeDates:Set, tradeDateRange:{from,to} }
// 判定优先级：已加载的 A 股交易日历（唯一权威） > holiday-cn 法定节假日 > 工作日规则（显式标注未覆盖）。
export function aSession(now, cfg, cal = {}) {
  const p = shParts(now);
  const year = +p.date.slice(0, 4);
  const holiday = cal.dates?.includes(p.date) ? (cal.nameByDate?.[p.date] || p.date) : null;
  const weekend = !isWeekday(now);
  const range = cal.tradeDateRange || null;
  const hasTradeCal = cal.tradeDates instanceof Set && !!range;
  const covered = hasTradeCal && p.date >= range.from && p.date <= range.to;
  const holidayCovered = cal.known !== false && (cal.year == null || cal.year === year);
  // 未提供交易日历（老调用方/单测）时保持旧行为：按工作日 + 已知节假日判断，不阻断分析
  const calendarKnown = hasTradeCal ? covered : holidayCovered;
  // 日历覆盖范围内：以交易日历为准（能识别调休与法定假日）；否则退化到「周一至周五 + 已知节假日」
  const tradingDay = covered ? cal.tradeDates.has(p.date) : (!weekend && !holiday);
  const m = Math.floor(p.seconds / 60);
  const s = cfg.tradingSession;
  const inSession = (m >= toMin(s.morning[0]) && m < toMin(s.morning[1])) || (m >= toMin(s.afternoon[0]) && m < toMin(s.afternoon[1]));
  // 已加载交易日历但该日期超出覆盖范围：宁可只采集不分析，也不把未知日期当交易日写账本、出机会。
  const analysisAllowed = hasTradeCal ? covered : true;
  const isTrading = tradingDay && inSession && analysisAllowed;
  const pre = tradingDay && m >= toMin(cfg.previewSession.start) && m < toMin(cfg.previewSession.end);
  const post = tradingDay && m >= toMin(s.afternoon[1]) && m < toMin(s.afternoon[1]) + 30;
  const preOpen = tradingDay && m >= toMin(cfg.previewSession.start) - 45 && !isTrading && !pre;
  const morningBrief = tradingDay && m >= toMin(cfg.morningWindow.start) && m <= toMin(cfg.morningWindow.end);
  const calendarNote = calendarKnown ? null : (range && p.date > range.to ? `交易日历仅覆盖到 ${range.to}，${p.date} 未覆盖：本次只采集外围行情，不做A股验证、不生成机会、不写研究账本；请更新 data/catalog/a_trade_dates.json` : '该年度法定节假日日历未加载，仅按工作日规则判断；请以交易所公告为准');
  return { ...p, holiday: holiday || null, weekend, tradingDay, isTrading, pre, post, preOpen, morningBrief, calendarKnown, analysisAllowed, calendarSource: covered ? 'a_trade_dates' : holidayCovered ? 'holiday-cn' : 'weekday-rule', calendarNote, minutes: m };
}

// 盘中分析节拍：交易时段内，当前 5 分钟档未分析则 1.2s 后触发；已分析则对齐到下一档 +1.5s。
// 同样用于后台服务定时器和单测，避免直接在调用方手算 minutes 造成 NaN 空转。
export function tickSchedule(now, cfg, session, lastTickSlot = null) {
  if (!session?.isTrading) return { slot: null, slotKey: null, due: false, nextTickAt: Infinity };
  const step = cfg.tickAnalysisMinutes || 5;
  const p = shParts(new Date(now));
  const slot = Math.floor(p.minutes / step) * step;
  const slotKey = `${p.date} ${slot}`;
  const due = lastTickSlot !== slotKey;
  const nextTickAt = due ? now + 1200 : now + ((slot + step) * 60 - p.seconds) * 1000 + 1500;
  return { slot, slotKey, due, nextTickAt };
}

export function parseQuoteTime(text, fallbackTzOffsetHours = 8) {
  if (text == null) return null;
  let s = String(text).trim();
  // 2026-12-16 16:00:01 / 2026/12/17 11:59:59 / 20261217120500（按北京时间）
  if (/^\d{14}$/.test(s)) return Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}+08:00`);
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}(:\d{2})?$/.test(s)) {
    const [d, t] = s.replace(/\//g, '-').split(/[ T]/);
    const [y, mo, da] = d.split('-').map(Number); const [h, mi, se = 0] = t.split(':').map(Number);
    return Date.UTC(y, mo - 1, da, h, mi, se) - fallbackTzOffsetHours * 3600e3;
  }
  // Dec 16 04:00 PM EST（ET）；Sina gb_ 的美东时间
  const m = s.match(/^([A-Z][a-z]{2}) (\d{1,2}) (\d{2}:\d{2})\s?(AM|PM) (EST|EDT|CST|CDT|PST|PDT)$/);
  if (m) {
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(m[1]);
    let h = +m[3].split(':')[0] % 12 + (m[4] === 'PM' ? 12 : 0); const mi = +m[3].split(':')[1];
    const off = { EST: -5, EDT: -4, CST: -6, CDT: -5, PST: -8, PDT: -7 }[m[5]];
    const nowY = new Date().getUTCFullYear(); // 粗略年份：取当前年，跨年附近用月接近12而当前为1的处理
    const curP = shParts();
    let y = +curP.date.slice(0, 4); if (mon === 11 && +curP.date.slice(5, 7) <= 1) y -= 1;
    return Date.UTC(y, mon, +m[2], h + (-off), mi) ;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

export function ageSeconds(ts, now = Date.now()) { return ts == null ? null : Math.max(0, Math.round((now - ts) / 1000)); }
export function fmtAge(sec) {
  if (sec == null) return '无时间';
  if (sec < 60) return `${sec}秒前`;
  if (sec < 3600) return `${Math.floor(sec / 60)}分钟前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}小时前`;
  return `${Math.floor(sec / 86400)}天前`;
}
export function shTime(ts, withDate = false) {
  if (ts == null) return '—';
  const p = shParts(new Date(ts));
  return withDate ? `${p.date} ${p.hhmm}` : p.hhmm;
}
export function shDate(ts) { return ts == null ? '—' : shParts(new Date(ts)).date; }

export function dayKey(dateOrTs, offsetDays = 0) {
  const p = typeof dateOrTs === 'string' ? dateOrTs : shParts(new Date(dateOrTs)).date;
  const [y, m, d] = p.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return dt.toISOString().slice(0, 10);
}
export function weekdayOfDate(dateStr) { return new Date(`${dateStr}T00:00:00Z`).getUTCDay(); }

// 返回上一个 A 股交易日（用已导出的交易日历；未知日期保守退化到工作日规则）
export function prevTradingDay(dateStr, calendarDates) {
  if (calendarDates?.length) {
    const set = new Set(calendarDates);
    for (let i = 1; i <= 40; i++) { const k = dayKey(dateStr, -i); if (set.has(k)) return k; }
    return dayKey(dateStr, -1);
  }
  for (let i = 1; i <= 15; i++) { const k = dayKey(dateStr, -i); if (![0, 6].includes(weekdayOfDate(k))) return k; }
  return dayKey(dateStr, -1);
}
export function nextTradingDay(dateStr, calendarDates) {
  if (calendarDates?.length) {
    const set = new Set(calendarDates);
    for (let i = 1; i <= 40; i++) { const k = dayKey(dateStr, i); if (set.has(k)) return k; }
  }
  for (let i = 1; i <= 15; i++) { const k = dayKey(dateStr, i); if (![0, 6].includes(weekdayOfDate(k))) return k; }
  return dayKey(dateStr, 1);
}

// 美股是否在夏令时：3月第二个周日 02:00 ET 至 11月第一个周日。近似用 UTC 日期计算，足够做时段 gating。
export function usDst(date = new Date()) {
  const y = +shParts(date).date.slice(0, 4);
  const march = new Date(Date.UTC(y, 2, 1)); const secondSun = 1 + ((7 - march.getUTCDay()) % 7) + 7;
  const start = Date.UTC(y, 2, secondSun, 7); // 02:00 EST = 07:00 UTC
  const nov = new Date(Date.UTC(y, 10, 1)); const firstSun = 1 + ((7 - nov.getUTCDay()) % 7);
  const end = Date.UTC(y, 10, firstSun, 6); // 02:00 EDT = 06:00 UTC
  const t = date.getTime();
  return t >= start && t < end;
}

// 各市场本地交易时段说明（用于展示/新鲜度，不做行情计算）
export const MARKET_STATUS_HINT = {
  US: '美股常规 22:30-05:00(夏令) / 23:30-06:00(冬令) 北京时间；盘前盘后见 ext 字段',
  JP: '日股 08:00-10:30 / 11:30-14:30（夏令时）；冬令时各推后1小时',
  KR: '韩股 08:00-14:30（夏令时）；冬令时 09:00-15:30',
  TW: '台股 09:00-13:30',
  HK: '港股 09:30-12:00 / 13:00-16:00',
  EU: '欧洲 15:00-23:30（夏令时）',
};
