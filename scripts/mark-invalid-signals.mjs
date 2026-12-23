#!/usr/bin/env node
// 标记历史无效账本样本（只标记，不删除、不改数值）。
// 判定依据（可复核）：
//   1) 非 A 股交易时段（09:30-11:30 / 13:00-15:00 之外）—— 手工触发或调度 bug 产生的行
//   2) 该日期不在已加载的 A 股交易日历中（周末/法定假日）
//   3) 同一 (trade_date, 5分钟档位, theme_id) 重复行 —— 只保留 decision_at 最早的一条
// 用法：node scripts/mark-invalid-signals.mjs [--apply]
//   默认 dry-run，只输出统计；加 --apply 才写库。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { shParts } from '../src/lib/time.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB = path.join(ROOT, 'runtime', 'research', 'research.db');
const CAL = path.join(ROOT, 'data', 'catalog', 'a_trade_dates.json');
const APPLY = process.argv.includes('--apply');

if (!fs.existsSync(DB)) { console.error('research.db 不存在'); process.exit(1); }
const cal = JSON.parse(fs.readFileSync(CAL, 'utf8')).dates || [];
const tradeDates = new Set(cal);
const range = cal.length ? { from: cal[0], to: cal[cal.length - 1] } : null;

const inSession = (hhmm) => {
  if (!hhmm || !/^\d{2}:\d{2}$/.test(hhmm)) return false;
  const [h, m] = hhmm.split(':').map(Number); const t = h * 60 + m;
  return (t >= 570 && t < 690) || (t >= 780 && t < 900);
};
const slotOf = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return Math.floor((h * 60 + m) / 5) * 5; };

const db = new DatabaseSync(DB);
try {
  const cols = new Set(db.prepare('PRAGMA table_info(signal_ledger)').all().map((c) => c.name));
  if (!cols.has('valid')) db.exec('ALTER TABLE signal_ledger ADD COLUMN valid INTEGER NOT NULL DEFAULT 1');
  if (!cols.has('invalid_reason')) db.exec('ALTER TABLE signal_ledger ADD COLUMN invalid_reason TEXT');
  if (!cols.has('slot_key')) db.exec('ALTER TABLE signal_ledger ADD COLUMN slot_key TEXT');

  const rows = db.prepare('SELECT signal_id, trade_date, hhmm, theme_id, decision_at, rule_version FROM signal_ledger').all();
  const reasons = new Map(); // signal_id -> reason
  const bySlot = new Map();
  for (const r of rows) {
    const slotKey = r.trade_date && r.hhmm ? `${r.trade_date} ${slotOf(r.hhmm)}` : null;
    if (slotKey) { const k = `${slotKey}|${r.theme_id}`; if (!bySlot.has(k)) bySlot.set(k, []); bySlot.get(k).push(r); }
  }
  for (const r of rows) {
    const rs = [];
    if (!inSession(r.hhmm)) rs.push('non-trading-session');
    if (range && r.trade_date && r.trade_date >= range.from && r.trade_date <= range.to && !tradeDates.has(r.trade_date)) rs.push('not-a-trade-date');
    if (range && r.trade_date && r.trade_date > range.to) rs.push('calendar-uncovered');
    if (rs.length) reasons.set(r.signal_id, rs.join(';'));
  }
  // 同一档位去重：优先保留新规则版本（slot 主键 / 更高 ruleVersion），其次保留最早的一条。
  // 旧实现按时间保留最早行，会把新规则写的行误标为重复，反而留下旧规则结论。
  const rank = (r) => (String(r.signal_id).startsWith('slot-') ? 1 : 0);
  const versionRank = (v) => { const m = /^v(\d+)\.(\d+)/.exec(String(v || '')); return m ? (+m[1]) * 1000 + (+m[2]) : 0; };
  for (const [k, list] of bySlot) {
    if (list.length <= 1) continue;
    const sorted = [...list].sort((a, b) => (versionRank(b.rule_version) - versionRank(a.rule_version)) || (rank(b) - rank(a)) || ((a.decision_at || 0) - (b.decision_at || 0)));
    for (const r of sorted.slice(1)) {
      const prev = reasons.get(r.signal_id);
      reasons.set(r.signal_id, prev ? `${prev};duplicate-slot` : 'duplicate-slot');
    }
  }

  const tally = {};
  for (const v of reasons.values()) tally[v] = (tally[v] || 0) + 1;
  console.log(JSON.stringify({ mode: APPLY ? 'apply' : 'dry-run', total: rows.length, toMarkInvalid: reasons.size, byReason: tally, calendarRange: range }, null, 1));

  if (APPLY) {
    // 两段式：先全部置为有效，再把本次判定为无效的置 0。
    // 不能用「NOT IN (SELECT ... WHERE valid=0)」回滚——那会依赖上一轮遗留状态，
    // 把上一轮误标、这一轮已判定为有效的行继续留在 invalid。
    const clear = db.prepare('UPDATE signal_ledger SET valid=1, invalid_reason=NULL');
    const upd = db.prepare('UPDATE signal_ledger SET valid=0, invalid_reason=?, slot_key=? WHERE signal_id=?');
    const slotStmt = db.prepare('UPDATE signal_ledger SET slot_key=? WHERE signal_id=?');
    db.exec('BEGIN');
    clear.run();
    for (const r of rows) {
      const slotKey = r.trade_date && r.hhmm ? `${r.trade_date} ${slotOf(r.hhmm)}` : null;
      if (slotKey) slotStmt.run(slotKey, r.signal_id);
      const reason = reasons.get(r.signal_id);
      if (reason) upd.run(reason, slotKey, r.signal_id);
    }
    db.exec('COMMIT');
    const after = db.prepare('SELECT valid, COUNT(*) c FROM signal_ledger GROUP BY valid').all();
    console.log('已写入：', JSON.stringify(after));
    console.log('提示：原始行与数值均未删除，只是打了 valid=0 标记；如需回滚执行 UPDATE signal_ledger SET valid=1, invalid_reason=NULL;');
  } else {
    console.log('这是 dry-run，未写库。确认无误后加 --apply 执行。');
  }
} finally { db.close(); }
