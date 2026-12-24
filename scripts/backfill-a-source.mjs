#!/usr/bin/env node
// 从 features_json 重新推导 a_source 与 missing_fields（只修派生列，不改原始证据）。
// 背景：旧版 scoreThemes 把 themeBoards 命中的主题一律标成 aSource='ths'，
// 导致 v2.1 账本 a_source 全部为 ths、missing_fields 把已有 mainNetPct/breadthRatio 的行也标成缺失。
// 原始字段都在 features_json 里（boards[].source / mainNetPct / breadthRatio / gapPct / fromOpenPct），可无损重算。
// 用法：node scripts/backfill-a-source.mjs [--apply]   默认 dry-run
import { initResearchDb } from '../src/research/ledger.mjs';

const APPLY = process.argv.includes('--apply');
const db = initResearchDb();
try {
  const rows = db.prepare('SELECT signal_id, features_json, a_source, missing_fields, trade_date FROM signal_ledger').all();
  const changes = { aSource: 0, missing: 0, both: 0 }; const samples = [];
  const upd = db.prepare('UPDATE signal_ledger SET a_source=?, missing_fields=? WHERE signal_id=?');
  db.exec('BEGIN');
  for (const r of rows) {
    let f; try { f = JSON.parse(r.features_json); } catch { continue; }
    const boards = f.boards || [];
    const srcs = [...new Set(boards.map((b) => b.source).filter(Boolean))];
    const newSource = f.aState !== 'live' || !srcs.length ? null : (srcs.length === 1 ? srcs[0] : 'mixed');
    let newMissing;
    if (f.aState !== 'live') newMissing = ['aBoardData'];
    else {
      newMissing = [];
      if (f.gapPct == null) newMissing.push('gapPct');
      if (f.fromOpenPct == null) newMissing.push('fromOpenPct');
      if (f.mainNetPct == null) newMissing.push('mainNetPct');
      if (f.breadthRatio == null) newMissing.push('breadthRatio');
    }
    const curMissing = (() => { try { return JSON.parse(r.missing_fields || '[]'); } catch { return []; } })();
    const sameMissing = JSON.stringify(curMissing) === JSON.stringify(newMissing);
    const sameSource = (r.a_source ?? null) === newSource;
    if (sameSource && sameMissing) continue;
    if (!sameSource) changes.aSource++;
    if (!sameMissing) changes.missing++;
    if (!sameSource && !sameMissing) changes.both++;
    if (samples.length < 5) samples.push({ signal_id: r.signal_id, date: r.trade_date, from: { a_source: r.a_source, missing: r.missing_fields }, to: { a_source: newSource, missing: JSON.stringify(newMissing) } });
    if (APPLY) upd.run(newSource, JSON.stringify(newMissing), r.signal_id);
  }
  if (APPLY) db.exec('COMMIT'); else db.exec('ROLLBACK');
  console.log(JSON.stringify({ mode: APPLY ? 'apply' : 'dry-run', total: rows.length, changes, samples }, null, 1));
  if (APPLY) {
    const after = db.prepare('SELECT a_source, COUNT(*) c FROM signal_ledger GROUP BY a_source').all();
    console.log('after:', JSON.stringify(after));
  }
} finally { db.close(); }
