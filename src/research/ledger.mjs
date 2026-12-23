// 研究账本（阶段 A）：用 Node 内置 node:sqlite 记录每个 tick × 每个主题的信号快照。
// 只追加客观特征与当时结论；不改变交易逻辑。重复写同一个 tick/theme 幂等覆盖。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const RESEARCH_ROOT = path.join(ROOT, 'runtime', 'research');
export const RESEARCH_DB = path.join(RESEARCH_ROOT, 'research.db');
export const RULE_VERSION = 'v2.1-opening-lock-freshness';

export function configHash() {
  try { return crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'src', 'config.mjs'))).digest('hex').slice(0, 16); } catch { return null; }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS signal_ledger (
  signal_id TEXT PRIMARY KEY, decision_at INTEGER, trade_date TEXT, hhmm TEXT, theme_id TEXT, theme_name TEXT,
  phase TEXT, grade TEXT, action TEXT, prompt TEXT, direction TEXT, strength REAL, driver_avg REAL,
  gap_pct REAL, from_open_pct REAL, reaction TEXT, reaction_tag TEXT, a_pct REAL, a_source TEXT,
  features_json TEXT NOT NULL, reasons_json TEXT, missing_fields TEXT, rule_version TEXT NOT NULL,
  config_hash TEXT, snapshot_at INTEGER, evidence_path TEXT, evidence_sha256 TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_signal_date_theme ON signal_ledger(trade_date, theme_id);
CREATE TABLE IF NOT EXISTS linkage_observation (
  id INTEGER PRIMARY KEY AUTOINCREMENT, trade_date TEXT NOT NULL, theme_id TEXT NOT NULL, a_code TEXT NOT NULL,
  peer_code TEXT NOT NULL, peer_market TEXT, window_len INTEGER NOT NULL, start_date TEXT, end_date TEXT,
  n INTEGER, corr REAL, beta REAL, p_value REAL, state TEXT, pass INTEGER, pass20 INTEGER, pass60 INTEGER,
  stable_pass INTEGER, observe_only INTEGER, reason TEXT, data_as_of TEXT, data_version TEXT,
  rule_version TEXT NOT NULL, computed_at INTEGER NOT NULL,
  UNIQUE(trade_date, theme_id, a_code, peer_code, peer_market, window_len, rule_version)
);
CREATE TABLE IF NOT EXISTS outcome (
  signal_id TEXT NOT NULL, horizon TEXT NOT NULL, t0 INTEGER, entry_rule TEXT, entry_at INTEGER, entry_price REAL,
  exit_at INTEGER, exit_price REAL, raw_return REAL, benchmark_return REAL, excess_return REAL, mfe REAL, mae REAL,
  tradable INTEGER, cost_assumption TEXT, data_as_of INTEGER, rule_version TEXT, computed_at INTEGER,
  PRIMARY KEY(signal_id, horizon)
);
CREATE TABLE IF NOT EXISTS research_meta (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, rule_version TEXT, config_hash TEXT, job_run TEXT, experiment_id TEXT,
  proposal_id TEXT, dataset_split TEXT, status TEXT, reviewer TEXT, artifact_path TEXT, artifact_sha256 TEXT,
  note TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS evidence_index (
  path TEXT PRIMARY KEY, kind TEXT, bytes INTEGER, sha256 TEXT NOT NULL, trade_date TEXT, indexed_at INTEGER NOT NULL, note TEXT
);
`;

export function initResearchDb() {
  fs.mkdirSync(RESEARCH_ROOT, { recursive: true });
  const db = new DatabaseSync(RESEARCH_DB);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA);
  return db;
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function safeName(s) { return String(s || 'unknown').replace(/[^\w.-]/g, '_').slice(0, 120); }

// 记录一个已生成的 tick：先落原始特征证据，再为每个主题写一条账本（不提示的也写）。
export function recordTickSignals(tick, { init = initResearchDb } = {}) {
  const now = Date.now(); const ruleVersion = RULE_VERSION; const cfgHash = configHash();
  const date = tick.date || dayOf(tick.at); const tickId = tick.id || `tick-${tick.at}`;
  const evidenceRel = path.join('evidence', date, `${safeName(tickId)}.json`);
  const evidenceAbs = path.join(RESEARCH_ROOT, evidenceRel);
  fs.mkdirSync(path.dirname(evidenceAbs), { recursive: true });
  const summary = {
    tickId, date, hhmm: tick.hhmm, at: tick.at, generatedAt: tick.analysis?.generatedAt, session: tick.session,
    snapshotAt: tick.analysis?.at, thsMeta: tick.thsMeta || null, alerts: tick.alerts || [],
    thesis: { themes: tick.analysis?.themes || [], cnSentiment: tick.analysis?.cnSentiment || null, playbook: tick.analysis?.playbook || null },
  };
  const json = JSON.stringify(summary);
  fs.writeFileSync(evidenceAbs, json, 'utf8');
  const evHash = sha256(json);
  const db = init();
  try {
    const pb = tick.analysis?.playbook || {}; const doIds = new Set((pb.do || []).map((x) => x.id)); const watchIds = new Set((pb.watch || []).map((x) => x.id));
    const stmt = db.prepare(`INSERT INTO signal_ledger (signal_id, decision_at, trade_date, hhmm, theme_id, theme_name, phase, grade, action, prompt, direction, strength, driver_avg, gap_pct, from_open_pct, reaction, reaction_tag, a_pct, a_source, features_json, reasons_json, missing_fields, rule_version, config_hash, snapshot_at, evidence_path, evidence_sha256, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(signal_id) DO UPDATE SET decision_at=excluded.decision_at, grade=excluded.grade, action=excluded.action, prompt=excluded.prompt, phase=excluded.phase, features_json=excluded.features_json, reasons_json=excluded.reasons_json, missing_fields=excluded.missing_fields, rule_version=excluded.rule_version, config_hash=excluded.config_hash, evidence_path=excluded.evidence_path, evidence_sha256=excluded.evidence_sha256, created_at=excluded.created_at`);
    let rows = 0;
    for (const t of tick.analysis?.themes || []) {
      const missing = [];
      if (t.aState !== 'live') missing.push('aBoardData'); else { if (t.gapPct == null) missing.push('gapPct'); if (t.fromOpenPct == null) missing.push('fromOpenPct'); }
      if (t.aState === 'live' && t.aSource === 'ths') missing.push('mainNetPct', 'breadthRatio');
      const prompt = doIds.has(t.id) ? 'actionable' : watchIds.has(t.id) ? 'watch_only' : 'not_prompted';
      const phase = tick.analysis?.playbook?.openingLock ? 'opening_lock' : (t.reaction && t.reaction !== 'unknown' ? t.reaction : t.aState === 'live' ? 'live_unclassified' : 'premarket_observation');
      const features = {
        direction: t.direction, driverAvg: t.driverAvg, strength: t.strength, aState: t.aState, aPct: t.aPct, aSource: t.aSource,
        gapPct: t.gapPct ?? null, fromOpenPct: t.fromOpenPct ?? null, reaction: t.reaction ?? 'unknown', reactionTag: t.reactionTag ?? null,
        breadthRatio: t.breadthRatio ?? null, mainNetPct: t.mainNetPct ?? null, netTotal: t.netTotal ?? null, aOpenCount: t.aOpenCount ?? 0,
        drivers: t.drivers || [], boards: t.boards || [], source: 'tick.analysis',
      };
      stmt.run(`${tickId}:${t.id}:theme`, tick.at || now, date, tick.hhmm || null, t.id, t.name || null, phase, t.grade || null, t.action || null, prompt,
        t.direction || null, t.strength ?? null, t.driverAvg ?? null, t.gapPct ?? null, t.fromOpenPct ?? null, t.reaction ?? null, t.reactionTag ?? null,
        t.aPct ?? null, t.aSource ?? null, JSON.stringify(features), JSON.stringify(t.risks || []), JSON.stringify(missing), ruleVersion, cfgHash,
        tick.analysis?.at ?? tick.at ?? null, path.relative(ROOT, evidenceAbs).replaceAll('\\', '/'), evHash, now);
      rows++;
    }
    db.prepare('INSERT INTO research_meta (kind, rule_version, config_hash, job_run, status, artifact_path, artifact_sha256, note, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('tick_record', ruleVersion, cfgHash, tickId, 'recorded', path.relative(ROOT, evidenceAbs).replaceAll('\\', '/'), evHash, `signals=${rows}; tickDate=${date} ${tick.hhmm || ''}`, now);
    return { signals: rows, evidence: evidenceRel, evidenceSha256: evHash, ruleVersion, configHash: cfgHash };
  } finally { db.close(); }
}

function dayOf(ms) { const d = new Date(ms || Date.now()); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }

export function indexEvidence(kind, absFile, tradeDate = null) {
  const buf = fs.readFileSync(absFile); const rel = path.relative(ROOT, absFile).replaceAll('\\', '/');
  const db = initResearchDb();
  try {
    db.prepare('INSERT INTO evidence_index (path, kind, bytes, sha256, trade_date, indexed_at, note) VALUES (?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET kind=excluded.kind, bytes=excluded.bytes, sha256=excluded.sha256, trade_date=excluded.trade_date, indexed_at=excluded.indexed_at, note=excluded.note')
      .run(rel, kind, buf.length, sha256(buf), tradeDate, Date.now(), 'stage-A baseline evidence');
    return { path: rel, bytes: buf.length };
  } finally { db.close(); }
}
